package app

import (
	"errors"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"
)

var dramaShotImageToken = regexp.MustCompile(`@\[shot-image:([^\]\r\n]+)\]`)

type DramaShotReferenceSlot = model.DramaShotReferenceSlot

func dramaShotUsesVideoReferences(kind, operation string) bool {
	return kind == "video" && (operation == "reference_to_video" || operation == "text_to_video")
}

func dramaShotSupportsReferenceSlots(kind, operation string) bool {
	return dramaShotUsesVideoReferences(kind, operation) || kind == "image" && operation == "image_to_image" || kind == "video" && operation == "image_to_video"
}

func validateDramaShotReferenceSlotInput(kind string, config DramaShotMediaConfig) error {
	dynamicSubjects := dramaShotUsesVideoReferences(kind, config.Operation)
	if config.ReferenceSlots == nil || !dramaShotSupportsReferenceSlots(kind, config.Operation) ||
		dynamicSubjects && config.CustomReferenceSelection != nil && !*config.CustomReferenceSelection {
		return nil
	}
	if len(config.ReferenceSlots) > dramaMaxReferenceLimit {
		return BadAuthRequest("参考图最多 20 张")
	}
	// A legacy resource can still name its old slot when another slot has
	// since adopted that image. Each binding must match one of those slots.
	subjects := make(map[string][]string, len(config.ReferenceSlots))
	for _, slot := range config.ReferenceSlots {
		assetID := strings.TrimSpace(slot.AssetID)
		for _, id := range []string{slot.ResourceID, slot.PreviousResourceID} {
			if id = strings.TrimSpace(id); id != "" {
				subjects[id] = append(subjects[id], assetID)
			}
		}
	}
	for _, id := range config.ReferenceResourceIDs {
		if id = strings.TrimSpace(id); id != "" {
			if _, exists := subjects[id]; !exists {
				return BadAuthRequest("参考图选择与槽位不一致，请重新选择")
			}
		}
	}
	for id, assetID := range config.ReferenceSubjects {
		boundSubjects := subjects[strings.TrimSpace(id)]
		if len(boundSubjects) == 0 || slices.Contains(boundSubjects, strings.TrimSpace(assetID)) || !dynamicSubjects && slices.Contains(boundSubjects, "") {
			continue
		}
		return BadAuthRequest("参考图关联的主体与槽位不一致，请重新选择")
	}
	return nil
}

func (s *Service) resolveDramaShotMediaReferences(repo *repository.Repository, userID string, shot model.DramaShot, p model.DramaProduction, kind string, config DramaShotMediaConfig) (DramaShotMediaConfig, string, error) {
	if !dramaShotUsesVideoReferences(kind, config.Operation) {
		if config.ReferenceSlots != nil && dramaShotSupportsReferenceSlots(kind, config.Operation) {
			return resolveDramaShotReferenceSlots(repo, userID, shot.ProjectID, config)
		}
		config.ReferenceSlots = nil
		return config, "", nil
	}
	if config.CustomReferenceSelection == nil {
		custom := len(config.ReferenceResourceIDs) > 0 || len(config.ReferenceSlots) > 0
		config.CustomReferenceSelection = &custom
	}
	if *config.CustomReferenceSelection {
		if config.ReferenceSlots != nil {
			return resolveDramaShotReferenceSlots(repo, userID, shot.ProjectID, config)
		}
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
	config.ReferenceSlots = nil
	config, err = s.defaultDramaShotVideoReferences(repo, shot, p, settings, profile.video, config)
	if err != nil {
		return config, "", err
	}
	previousBySubject := make(map[string]string, len(previous.ReferenceSubjects)+len(previous.ReferenceSlots))
	for oldID, subject := range previous.ReferenceSubjects {
		previousBySubject[subject] = oldID
	}
	for _, slot := range previous.ReferenceSlots {
		if oldID := firstNonEmpty(slot.ResourceID, slot.PreviousResourceID); oldID != "" {
			previousBySubject[slot.AssetID] = oldID
		}
	}
	remapped := map[string]string{}
	for i, slot := range config.ReferenceSlots {
		oldID := previousBySubject[slot.AssetID]
		if slot.ResourceID == "" {
			config.ReferenceSlots[i].PreviousResourceID = oldID
		} else if oldID != "" && oldID != slot.ResourceID {
			remapped[oldID] = slot.ResourceID
		}
	}
	var previousIDs []string
	if !slices.Equal(previous.ReferenceResourceIDs, config.ReferenceResourceIDs) {
		previousIDs = previous.ReferenceResourceIDs
	}
	return remapDramaShotReferencePrompt(config, remapped, previousIDs), "", nil
}

func dramaShotReferenceImageReady(repo *repository.Repository, userID, id string) (bool, error) {
	if id == "" {
		return false, nil
	}
	resource, err := repo.ResourceForUser(userID, id)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return resource.Status == model.ResourceStatusReady && resource.Kind == "image" && strings.HasPrefix(resource.MimeType, "image/"), nil
}

func dramaShotReferenceSlotName(cast model.DramaCast) string {
	name := firstNonEmpty(cast.Name, "未命名资产")
	if cast.LookName != "" {
		name += "·" + cast.LookName
	}
	return name
}

func dramaShotReferenceSlotKey(slot DramaShotReferenceSlot) string {
	if assetID := strings.TrimSpace(slot.AssetID); assetID != "" {
		return "asset:" + assetID
	}
	return "resource:" + strings.TrimSpace(firstNonEmpty(slot.ResourceID, slot.PreviousResourceID))
}

func dramaShotMissingReferenceNames(kind string, config DramaShotMediaConfig) []string {
	if dramaShotTextWithoutImageMentions(kind, config) {
		return nil
	}
	textVideo := kind == "video" && config.Operation == "text_to_video"
	missing := []string{}
	for _, slot := range config.ReferenceSlots {
		if slot.ResourceID != "" {
			continue
		}
		if !textVideo || slot.PreviousResourceID != "" && strings.Contains(config.Prompt, "@[shot-image:"+slot.PreviousResourceID+"]") {
			missing = append(missing, slot.Name)
		}
	}
	return missing
}

func resolveDramaShotReferenceSlots(repo *repository.Repository, userID, projectID string, config DramaShotMediaConfig) (DramaShotMediaConfig, string, error) {
	previousIDs, previousNames, previousSubjects := config.ReferenceResourceIDs, config.ReferenceNames, config.ReferenceSubjects
	config.ReferenceSlots = slices.Clone(config.ReferenceSlots)
	config.ReferenceResourceIDs, config.ReferenceNames, config.ReferenceSubjects = []string{}, map[string]string{}, map[string]string{}
	for _, frameID := range []string{config.FirstFrameResourceID, config.LastFrameResourceID} {
		if name := previousNames[frameID]; frameID != "" && name != "" {
			config.ReferenceNames[frameID] = name
		}
		if subject := previousSubjects[frameID]; frameID != "" && subject != "" {
			config.ReferenceSubjects[frameID] = subject
		}
	}
	seenAssets, seenResources := map[string]bool{}, map[string]bool{}
	remapped := map[string]string{}
	var issue string
	dynamicSubjects := dramaShotUsesVideoReferences("video", config.Operation)
	for index, slot := range config.ReferenceSlots {
		slot.AssetID, slot.Name = strings.TrimSpace(slot.AssetID), strings.TrimSpace(slot.Name)
		oldID := strings.TrimSpace(firstNonEmpty(slot.PreviousResourceID, slot.ResourceID))
		currentID := strings.TrimSpace(firstNonEmpty(slot.ResourceID, oldID))
		if slot.AssetID != "" {
			if dynamicSubjects && seenAssets[slot.AssetID] {
				return config, "同一主体只能选择一次", nil
			}
			seenAssets[slot.AssetID] = true
			cast, err := repo.DramaCast(projectID, slot.AssetID)
			switch {
			case errors.Is(err, gorm.ErrRecordNotFound):
				slot.Name = firstNonEmpty(slot.Name, "已移除的主体")
				currentID = ""
				issue = firstNonEmpty(issue, "参考图片关联的主体不存在或不属于当前作品")
			case err != nil:
				return config, "", err
			default:
				slot.Name = dramaShotReferenceSlotName(*cast)
				if dynamicSubjects {
					currentID = cast.ImageResourceID
				}
			}
		} else {
			if currentID == "" {
				return config, "请选择参考图片或关联的主体", nil
			}
			slot.Name = firstNonEmpty(slot.Name, previousNames[oldID], "补充图片")
			if utf8.RuneCountInString(slot.Name) > 120 {
				return config, "参考图片名称不超过 120 字", nil
			}
		}
		ready, err := dramaShotReferenceImageReady(repo, userID, currentID)
		if err != nil {
			return config, "", err
		}
		if !ready {
			slot.ResourceID, slot.PreviousResourceID = "", oldID
			config.ReferenceSlots[index] = slot
			if slot.AssetID == "" {
				issue = firstNonEmpty(issue, "参考图「"+slot.Name+"」不存在、未就绪或不属于当前账号")
			}
			continue
		}
		if seenResources[currentID] {
			slot.ResourceID, slot.PreviousResourceID = "", oldID
			config.ReferenceSlots[index] = slot
			issue = firstNonEmpty(issue, "多张参考图当前指向同一张主体图片，请移除重复引用后再生成")
			continue
		}
		slot.ResourceID, slot.PreviousResourceID = currentID, ""
		config.ReferenceSlots[index] = slot
		seenResources[currentID] = true
		config.ReferenceResourceIDs = append(config.ReferenceResourceIDs, currentID)
		if slot.AssetID != "" {
			config.ReferenceSubjects[currentID] = slot.AssetID
		} else if subject := previousSubjects[oldID]; subject != "" {
			config.ReferenceSubjects[currentID] = subject
		}
		name := previousNames[oldID]
		if slot.AssetID == "" {
			name = slot.Name
		}
		if name != "" && name != "补充图片" {
			config.ReferenceNames[currentID] = name
		}
		if oldID != "" && oldID != currentID {
			remapped[oldID] = currentID
		}
	}
	if slices.Equal(previousIDs, config.ReferenceResourceIDs) {
		previousIDs = nil
	}
	return remapDramaShotReferencePrompt(config, remapped, previousIDs), issue, nil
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
	castIDs := []string{}
	if len(config.ReferenceSlots) > 0 {
		for _, slot := range config.ReferenceSlots {
			if castID := strings.TrimSpace(slot.AssetID); castID != "" {
				castIDs = append(castIDs, castID)
			}
		}
	} else if dramaShotUsesVideoReferences(kind, config.Operation) {
		for _, resourceID := range config.ReferenceResourceIDs {
			castID := strings.TrimSpace(config.ReferenceSubjects[strings.TrimSpace(resourceID)])
			if castID == "" {
				continue
			}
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
