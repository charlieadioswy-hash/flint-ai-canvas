package app

import (
	"errors"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"
)

var dramaShotImageToken = regexp.MustCompile(`@\[shot-image:([^\]\r\n]+)\]`)

func dramaShotUsesVideoReferences(kind, operation string) bool {
	return kind == "video" && (operation == "reference_to_video" || operation == "text_to_video")
}

func (s *Service) resolveDramaShotMediaReferences(repo *repository.Repository, userID string, shot model.DramaShot, p model.DramaProduction, kind string, config DramaShotMediaConfig) (DramaShotMediaConfig, string, error) {
	if !dramaShotUsesVideoReferences(kind, config.Operation) {
		return config, "", nil
	}
	if config.CustomReferenceSelection == nil {
		custom := len(config.ReferenceResourceIDs) > 0
		config.CustomReferenceSelection = &custom
	}
	if *config.CustomReferenceSelection {
		return resolveDramaShotReferenceImages(repo, userID, shot.ProjectID, kind, config)
	}
	episode, err := repo.DramaEpisode(shot.ProjectID, shot.EpisodeID)
	if err != nil {
		return config, "", err
	}
	settings := dramaEpisodeSettings(parseDramaSettings(p.SettingsJSON), *episode)
	profile, _ := s.dramaVideoProfileFor(repo, config.Model)
	previous := config
	config.ReferenceResourceIDs, config.ReferenceNames, config.ReferenceSubjects = []string{}, nil, nil
	config, err = s.defaultDramaShotVideoReferences(repo, shot, p, settings, profile.video, config)
	if err != nil {
		return config, "", err
	}
	bySubject := make(map[string]string, len(config.ReferenceSubjects))
	for id, subject := range config.ReferenceSubjects {
		bySubject[subject] = id
	}
	remapped := map[string]string{}
	for oldID, subject := range previous.ReferenceSubjects {
		if id := bySubject[subject]; id != "" && id != oldID {
			remapped[oldID] = id
		}
	}
	var previousIDs []string
	if !slices.Equal(previous.ReferenceResourceIDs, config.ReferenceResourceIDs) {
		previousIDs = previous.ReferenceResourceIDs
	}
	return remapDramaShotReferencePrompt(config, remapped, previousIDs), "", nil
}

// Subject references follow the adopted asset across both video modes.
// Keep the original config editable if a binding cannot be resolved.
func resolveDramaShotReferenceImages(repo *repository.Repository, userID, projectID, kind string, config DramaShotMediaConfig) (DramaShotMediaConfig, string, error) {
	if !dramaShotUsesVideoReferences(kind, config.Operation) || len(config.ReferenceSubjects) == 0 {
		return config, "", nil
	}
	remapped, origins := map[string]string{}, map[string]string{}
	for _, resourceID := range config.ReferenceResourceIDs {
		id := strings.TrimSpace(resourceID)
		if id == "" {
			continue
		}
		current := id
		if castID := strings.TrimSpace(config.ReferenceSubjects[id]); castID != "" {
			cast, err := repo.DramaCast(projectID, castID)
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return config, "参考图片关联的主体不存在或不属于当前作品", nil
			}
			if err != nil {
				return config, "", err
			}
			current = cast.ImageResourceID
			missing := fmt.Sprintf("主体「%s」当前没有可用的采用图，请先在资产中采用图片或移除此引用", firstNonEmpty(cast.LookName, cast.Name, "未命名主体"))
			if current == "" {
				return config, missing, nil
			}
			resource, err := repo.ResourceForUser(userID, current)
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return config, missing, nil
			}
			if err != nil {
				return config, "", err
			}
			if resource.Status != model.ResourceStatusReady || resource.Kind != "image" || !strings.HasPrefix(resource.MimeType, "image/") {
				return config, missing, nil
			}
			if id != current {
				remapped[id] = current
			}
		}
		if previous, ok := origins[current]; ok && previous != id {
			return config, "多张参考图当前指向同一张主体图片，请移除重复引用后再生成", nil
		}
		origins[current] = id
	}
	if len(remapped) == 0 {
		return config, "", nil
	}

	config.ReferenceResourceIDs = slices.Clone(config.ReferenceResourceIDs)
	names, subjects := maps.Clone(config.ReferenceNames), maps.Clone(config.ReferenceSubjects)
	for oldID := range remapped {
		delete(names, oldID)
		delete(subjects, oldID)
	}
	for index, resourceID := range config.ReferenceResourceIDs {
		id := strings.TrimSpace(resourceID)
		if current := remapped[id]; current != "" {
			config.ReferenceResourceIDs[index] = current
			subjects[current] = config.ReferenceSubjects[id]
		}
	}
	config.ReferenceNames, config.ReferenceSubjects = names, subjects
	return remapDramaShotReferencePrompt(config, remapped, nil), "", nil
}

func remapDramaShotReferencePrompt(config DramaShotMediaConfig, remapped map[string]string, previousIDs []string) DramaShotMediaConfig {
	if len(remapped) == 0 && len(previousIDs) == 0 {
		return config
	}
	before := strings.TrimSpace(config.Prompt)
	if len(previousIDs) > 0 {
		config.Prompt = production.ReplaceReferenceTokens(config.Prompt, func(label string) string {
			ordinal, _ := strconv.Atoi(strings.TrimPrefix(label, "参考图"))
			if ordinal >= 1 && ordinal <= len(previousIDs) {
				return "@[shot-image:" + previousIDs[ordinal-1] + "]"
			}
			return label
		})
	}
	config.Prompt = dramaShotImageToken.ReplaceAllStringFunc(config.Prompt, func(token string) string {
		if current := remapped[dramaShotImageToken.FindStringSubmatch(token)[1]]; current != "" {
			return "@[shot-image:" + current + "]"
		}
		return token
	})
	if config.PromptSourceHash != nil && *config.PromptSourceHash == dramaShotMediaDigest(before) {
		hash := dramaShotMediaDigest(strings.TrimSpace(config.Prompt))
		config.PromptSourceHash = &hash
	}
	return config
}

func lockDramaShotReferenceSubjects(repo *repository.Repository, projectID, kind string, config DramaShotMediaConfig) error {
	if !dramaShotUsesVideoReferences(kind, config.Operation) {
		return nil
	}
	castIDs := []string{}
	for _, resourceID := range config.ReferenceResourceIDs {
		if castID := strings.TrimSpace(config.ReferenceSubjects[strings.TrimSpace(resourceID)]); castID != "" {
			castIDs = append(castIDs, castID)
		}
	}
	slices.Sort(castIDs)
	for _, castID := range slices.Compact(castIDs) {
		if _, err := repo.DramaCastForUpdate(projectID, castID); err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return BadAuthRequest("参考图片关联的主体已移除，请重新选择")
			}
			return err
		}
	}
	return nil
}

// Drafts keep resource identity; the provider receives only this request's image order.
func compileDramaShotReferencePrompt(config DramaShotMediaConfig) (string, error) {
	labels := make(map[string]string, len(config.ReferenceResourceIDs))
	for index, id := range config.ReferenceResourceIDs {
		labels[id] = fmt.Sprintf("参考图%d", index+1)
	}
	missing := false
	prompt := dramaShotImageToken.ReplaceAllStringFunc(config.Prompt, func(token string) string {
		id := dramaShotImageToken.FindStringSubmatch(token)[1]
		if label := labels[id]; label != "" {
			return label
		}
		missing = true
		return token
	})
	if missing {
		return "", BadAuthRequest("提示词引用的参考图片已被移除，请重新选择引用")
	}
	if unknown := production.UnknownReferenceTokens(prompt, len(config.ReferenceResourceIDs)); len(unknown) > 0 {
		return "", BadAuthRequest("提示词引用了未附带的图片：" + strings.Join(unknown, "、"))
	}
	return prompt, nil
}

func compileDramaShotTextVideoPrompt(repo *repository.Repository, projectID string, config DramaShotMediaConfig) (string, error) {
	if !dramaShotImageToken.MatchString(config.Prompt) && len(production.UnknownReferenceTokens(config.Prompt, 0)) == 0 {
		return config.Prompt, nil
	}
	casts, err := repo.DramaCasts(projectID)
	if err != nil {
		return "", err
	}
	byID, byImage := map[string]model.DramaCast{}, map[string]model.DramaCast{}
	for _, cast := range casts {
		byID[cast.ID] = cast
		if cast.ImageResourceID != "" {
			byImage[cast.ImageResourceID] = cast
		}
	}
	names := make(map[string]string, len(config.ReferenceResourceIDs))
	for _, id := range config.ReferenceResourceIDs {
		cast, ok := byID[config.ReferenceSubjects[id]]
		if !ok {
			cast, ok = byImage[id]
		}
		if ok {
			names[id] = dramaShotSubjectReference(cast, byID).Name
		}
		names[id] = firstNonEmpty(names[id], config.ReferenceNames[id], "相关素材")
	}
	missing := false
	numberedName := func(label string) string {
		ordinal, _ := strconv.Atoi(strings.TrimPrefix(label, "参考图"))
		if ordinal >= 1 && ordinal <= len(config.ReferenceResourceIDs) {
			return names[config.ReferenceResourceIDs[ordinal-1]]
		}
		missing = true
		return label
	}
	var prompt strings.Builder
	end := 0
	for _, token := range dramaShotImageToken.FindAllStringSubmatchIndex(config.Prompt, -1) {
		prompt.WriteString(production.ReplaceReferenceTokens(config.Prompt[end:token[0]], numberedName))
		name := names[config.Prompt[token[2]:token[3]]]
		missing = missing || name == ""
		prompt.WriteString(name)
		end = token[1]
	}
	prompt.WriteString(production.ReplaceReferenceTokens(config.Prompt[end:], numberedName))
	if missing {
		return "", BadAuthRequest("提示词引用的参考图片已被移除，请重新选择引用")
	}
	return prompt.String(), nil
}

func dramaShotReferenceSubjectInstructions(repo *repository.Repository, projectID string, config DramaShotMediaConfig) (string, error) {
	if len(dramaShotMediaReferenceIDs(config)) == 0 {
		return "", nil
	}
	casts, err := repo.DramaCasts(projectID)
	if err != nil {
		return "", err
	}
	byID := make(map[string]model.DramaCast, len(casts))
	byResource := map[string][]model.DramaCast{}
	for _, cast := range casts {
		byID[cast.ID] = cast
		if cast.ImageResourceID != "" {
			byResource[cast.ImageResourceID] = append(byResource[cast.ImageResourceID], cast)
		}
	}
	lines := []string{}
	appendSubject := func(id, label string) {
		subjects := byResource[id]
		if explicit, ok := byID[config.ReferenceSubjects[id]]; ok {
			subjects = []model.DramaCast{explicit}
		}
		for _, subject := range subjects {
			reference := dramaShotSubjectReference(subject, byID)
			line := label + "对应" + reference.Name
			if reference.Detail != "" {
				line += "：" + reference.Detail
			}
			lines = append(lines, line)
		}
	}
	for index, id := range config.ReferenceResourceIDs {
		appendSubject(id, fmt.Sprintf("参考图%d", index+1))
	}
	for _, frame := range []struct{ id, label string }{{config.FirstFrameResourceID, "首帧"}, {config.LastFrameResourceID, "尾帧"}} {
		if frame.id != "" {
			appendSubject(frame.id, frame.label)
		}
	}
	if len(lines) == 0 {
		return "", nil
	}
	return "【本次图片与主体对应】\n" + strings.Join(lines, "\n"), nil
}
