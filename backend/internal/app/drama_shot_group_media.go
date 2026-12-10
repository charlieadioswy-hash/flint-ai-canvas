package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"
)

type DramaShotGroupMediaRequest struct {
	DramaShotMediaActionRequest
	ShotIDs []string              `json:"shotIds"`
	Config  *DramaShotMediaConfig `json:"config,omitempty"`
}

type DramaShotGroupMediaView struct {
	DramaShotMediaView
	ShotIDs          []string `json:"shotIds"`
	Reason           string   `json:"reason,omitempty"`
	DurationMs       int64    `json:"durationMs"`
	NextBeforeTakeID string   `json:"nextBeforeTakeId,omitempty"`
}

type dramaShotGroupCompilation struct {
	row        model.DramaShotMedia
	config     DramaShotMediaConfig
	shotIDs    []string
	shots      []model.DramaShot
	durationMs int64
	sourceHash string
	reason     string
	audios     []any
	captions   []dramaShotGroupCaption
}

type dramaShotGroupCaption struct {
	DurationMs int64  `json:"durationMs"`
	Dialogue   string `json:"dialogue,omitempty"`
	Verified   bool   `json:"verified,omitempty"`
}

func selectDramaShotGroup(shots []model.DramaShot, selection []string) ([]model.DramaShot, error) {
	if len(selection) < 2 {
		return nil, BadAuthRequest("请选择至少两个连续的镜头")
	}
	selected := make(map[string]bool, len(selection))
	for _, id := range selection {
		if id == "" || selected[id] {
			return nil, BadAuthRequest("所选镜头不能为空或重复")
		}
		selected[id] = true
	}
	result := make([]model.DramaShot, 0, len(selection))
	for position, shot := range shots {
		if !selected[shot.ID] {
			continue
		}
		// Adjacency is defined by the episode timeline and can cross story segments.
		if len(result) > 0 && shots[position-1].ID != result[len(result)-1].ID {
			return nil, BadAuthRequest("只能一起生成本集中连续的镜头")
		}
		result = append(result, shot)
	}
	if len(result) != len(selected) {
		return nil, BadAuthRequest("所选镜头必须全部属于本集")
	}
	return result, nil
}

func (s *Service) compileDramaShotGroup(repo *repository.Repository, userID string, p *model.DramaProduction, episodeID string, selection []string, draft *DramaShotMediaConfig) (dramaShotGroupCompilation, error) {
	var group dramaShotGroupCompilation
	episode, err := repo.DramaEpisode(p.ProjectID, episodeID)
	if err != nil {
		return group, dramaLookupError(err)
	}
	shots, err := repo.DramaShots(episode.ID)
	if err != nil {
		return group, err
	}
	group.shots, err = selectDramaShotGroup(shots, selection)
	if err != nil {
		return group, err
	}
	for _, shot := range group.shots {
		group.shotIDs = append(group.shotIDs, shot.ID)
		group.durationMs += shot.DurationMs
	}
	encodedIDs, _ := json.Marshal(group.shotIDs)
	groupID := "group-" + dramaShotMediaDigest([]any{p.ProjectID, episode.ID, group.shotIDs})[:30]
	settings, _ := dramaEpisodeStyleSettings(parseDramaSettings(p.SettingsJSON), parseDramaBibleMeta(p.BibleJSON), *episode)
	options := DramaShotMediaConfig{
		Model: settings.Models.Video, Operation: dramaShotVideoOperation(settings.Storyboard.GenerationMode), AspectRatio: settings.AspectRatio,
	}
	row, err := repo.DramaShotMedia(p.ProjectID, groupID, "video")
	if errors.Is(err, gorm.ErrRecordNotFound) {
		row = &model.DramaShotMedia{ID: groupID, ShotID: groupID, ProjectID: p.ProjectID, EpisodeID: episode.ID, Kind: "video", Status: "idle", GroupShotIDsJSON: string(encodedIDs)}
	} else if err != nil {
		return group, err
	} else if row.GroupShotIDsJSON != string(encodedIDs) {
		return group, errors.New("多镜头媒体的成员数据不一致")
	} else if err := json.Unmarshal([]byte(row.ConfigJSON), &options); err != nil {
		return group, errors.New("多镜头媒体配置损坏")
	}

	if draft != nil {
		options = *draft
	}
	config := DramaShotMediaConfig{
		Model: options.Model, Operation: options.Operation, AspectRatio: options.AspectRatio, Resolution: options.Resolution,
		Seconds: options.Seconds, GenerateAudio: options.GenerateAudio, ReferenceResourceIDs: []string{},
	}
	if config.Seconds == 0 {
		config.Seconds = max(1, int((group.durationMs+999)/1000))
	}
	if missingDramaShotAspectRatio(config.AspectRatio) {
		config.AspectRatio = settings.AspectRatio
	}
	profile, _ := s.dramaVideoProfileFor(repo, config.Model)
	if row.Revision == 0 && draft == nil {
		config.Resolution = dramaShotEpisodeResolution(settings, profile)
	}
	if profile.video != nil && profile.video.FixedScreenSpec == nil && len(profile.video.Resolutions) == 0 && isAutomaticVideoResolution(config.Resolution) {
		config.Resolution = ""
	}
	group.row, group.config = *row, config
	if err := s.withRepo(repo).composeDramaShotGroupPrompt(repo, userID, p, settings, &group, row.Revision == 0 && draft == nil, profile); err != nil {
		return group, err
	}
	group.sourceHash = dramaShotMediaDigest([]any{group.shotIDs, group.config, group.audios})
	return group, nil
}

func (s *Service) composeDramaShotGroupPrompt(repo *repository.Repository, userID string, p *model.DramaProduction, settings DramaSettings, group *dramaShotGroupCompilation, defaultAudio bool, profile dramaVideoProfile) error {
	config := &group.config
	textVideo := config.Operation == "text_to_video"
	referenceVideo := config.Operation == "reference_to_video"
	imageVideo := config.Operation == "image_to_video"
	shotConfigs := make([]DramaShotMediaConfig, len(group.shots))
	needsSubjectNames := false
	for index, shot := range group.shots {
		_, shotConfig, err := s.loadDramaShotMedia(repo, shot, *p, "video")
		if err != nil {
			return err
		}
		references, overridden := shotConfig.GroupReferences[config.Operation]
		if referenceVideo && overridden {
			original := shotConfig
			if references.Prompt == nil {
				// Without a group draft, shared ordinals still refer to single-shot attachments.
				shotConfig = remapDramaShotReferencePrompt(shotConfig, nil, shotConfig.ReferenceResourceIDs)
			}
			shotConfig = references.applyTo(shotConfig)
			shotConfig.Operation, shotConfig.Model = config.Operation, config.Model
			var issue string
			shotConfig, issue, err = s.resolveDramaShotMediaReferences(repo, userID, shot, *p, "video", shotConfig)
			if err != nil {
				return err
			}
			if issue != "" && group.reason == "" {
				group.reason = fmt.Sprintf("镜头 %d：%s", shot.Position+1, issue)
			}
			shotConfig, err = s.enrichDramaShotMediaPrompt(repo, shot, *p, "video", shotConfig, "")
			if err != nil {
				return err
			}
			if references.Prompt == nil {
				shotConfig.Prompt = dramaShotGroupRemovedReferenceNames(shotConfig, original)
			}
		}
		shotConfigs[index] = shotConfig
		needsSubjectNames = needsSubjectNames || (textVideo || imageVideo) && len(shotConfig.ReferenceResourceIDs) > 0
	}
	subjectByID, subjectByImage := map[string]model.DramaCast{}, map[string]model.DramaCast{}
	if needsSubjectNames {
		casts, err := repo.DramaCasts(p.ProjectID)
		if err != nil {
			return err
		}
		for _, cast := range casts {
			subjectByID[cast.ID] = cast
			if cast.ImageResourceID != "" {
				subjectByImage[cast.ImageResourceID] = cast
			}
		}
	}
	config.ReferenceNames, config.ReferenceSubjects = map[string]string{}, map[string]string{}
	if imageVideo {
		lastIndex := len(group.shots) - 1
		first, last := shotConfigs[0], shotConfigs[lastIndex]
		firstOverride, lastOverride := first.GroupReferences[config.Operation], last.GroupReferences[config.Operation]
		inferredTail := false
		for _, boundary := range []struct {
			index    int
			id       string
			dest     *string
			override *string
			refs     DramaShotGroupReferences
		}{
			{0, first.FirstFrameResourceID, &config.FirstFrameResourceID, firstOverride.FirstFrameResourceID, firstOverride},
			{lastIndex, last.LastFrameResourceID, &config.LastFrameResourceID, lastOverride.LastFrameResourceID, lastOverride},
		} {
			id := boundary.id
			names, subjects := shotConfigs[boundary.index].ReferenceNames, shotConfigs[boundary.index].ReferenceSubjects
			switch {
			case boundary.override != nil:
				id = *boundary.override
				names, subjects = boundary.refs.ReferenceNames, boundary.refs.ReferenceSubjects
			case id == "":
				fallback, err := s.defaultDramaShotVideoReferences(repo, group.shots[boundary.index], *p, settings, profile.video, DramaShotMediaConfig{Operation: "image_to_video"})
				if err != nil {
					return err
				}
				id = fallback.FirstFrameResourceID
				names, subjects = fallback.ReferenceNames, fallback.ReferenceSubjects
				inferredTail = boundary.index == lastIndex && id != ""
			}
			*boundary.dest = id
			if id == "" {
				continue
			}
			if name := names[id]; name != "" && config.ReferenceNames[id] == "" {
				config.ReferenceNames[id] = name
			}
			if castID := subjects[id]; castID != "" {
				if current := config.ReferenceSubjects[id]; current != "" && current != castID {
					group.reason = "同一张首尾帧图片关联了不同主体，请统一图片的主体关联"
				} else {
					config.ReferenceSubjects[id] = castID
				}
			}
		}
		if inferredTail {
			candidate := *config
			if defaultAudio {
				var err error
				candidate.GenerateAudio, err = s.defaultDramaShotVideoAudio(userID, candidate, profile)
				if err != nil {
					return err
				}
			}
			supported, err := s.canInferDramaShotGroupTail(userID, candidate, profile)
			if err != nil {
				return err
			}
			if supported {
				config.GenerateAudio, defaultAudio = candidate.GenerateAudio, false
			} else {
				if config.LastFrameResourceID != config.FirstFrameResourceID {
					delete(config.ReferenceNames, config.LastFrameResourceID)
					delete(config.ReferenceSubjects, config.LastFrameResourceID)
				}
				config.LastFrameResourceID = ""
			}
		}
	}
	parts := make([]string, 0, len(group.shots)+1)
	parts = append(parts, fmt.Sprintf("按下列时间顺序生成一条 %d 秒的连续视频，共 %d 个镜头。各镜头按自己的场景、动作、对白和运镜执行，衔接处保持人物与道具状态一致。", max(config.Seconds, 1), len(group.shots)))
	labels, missingSlots := map[string]string{}, map[string]bool{}
	var missing, conflicts []string
	noteMissing := func(name string) {
		if !missingSlots[name] {
			missingSlots[name] = true
			missing = append(missing, name)
		}
	}
	var elapsedMs int64
	timeScale := float64(max(config.Seconds, 1)) * 1000 / float64(max(group.durationMs, 1))
	for index, shot := range group.shots {
		shotConfig := shotConfigs[index]
		// Automatic single-shot text may identify assets by an ordinal. Rebase
		// that ordinal on its own attachments before any group deduplication.
		body := stripDramaVisualDirection(shotConfig.Prompt)
		shotConfig.Prompt = body
		shotConfig = remapDramaShotReferencePrompt(shotConfig, nil, shotConfig.ReferenceResourceIDs)
		names := map[string]string{}
		localResources := map[string]bool{}
		for _, slot := range shotConfig.ReferenceSlots {
			if slot.ResourceID != "" {
				names[slot.ResourceID] = slot.Name
			}
			if slot.PreviousResourceID != "" {
				names[slot.PreviousResourceID] = slot.Name
			}
			if referenceVideo && slot.ResourceID == "" {
				noteMissing(slot.Name)
			}
		}
		for _, id := range shotConfig.ReferenceResourceIDs {
			localResources[id] = true
			if !referenceVideo {
				subject, ok := subjectByID[shotConfig.ReferenceSubjects[id]]
				if !ok {
					subject, ok = subjectByImage[id]
				}
				if ok {
					names[id] = firstNonEmpty(dramaShotSubjectReference(subject, subjectByID).Name, names[id])
				}
				continue
			}
			name := firstNonEmpty(names[id], shotConfig.ReferenceNames[id])
			if castID := shotConfig.ReferenceSubjects[id]; castID != "" {
				if previous := config.ReferenceSubjects[id]; previous != "" && previous != castID {
					conflicts = append(conflicts, firstNonEmpty(config.ReferenceNames[id], name, labels[id]))
				} else {
					config.ReferenceSubjects[id] = castID
				}
			}
			if labels[id] != "" {
				config.ReferenceNames[id] = firstNonEmpty(config.ReferenceNames[id], name)
				continue
			}
			ready, err := dramaShotReferenceImageReady(repo, userID, id)
			if err != nil {
				return err
			}
			if !ready {
				noteMissing(firstNonEmpty(name, "镜头参考图"))
				continue
			}
			config.ReferenceResourceIDs = append(config.ReferenceResourceIDs, id)
			config.ReferenceNames[id] = name
			labels[id] = fmt.Sprintf("参考图%d", len(config.ReferenceResourceIDs))
		}
		body = dramaShotImageToken.ReplaceAllStringFunc(shotConfig.Prompt, func(token string) string {
			id := dramaShotImageToken.FindStringSubmatch(token)[1]
			name := firstNonEmpty(names[id], shotConfig.ReferenceNames[id])
			switch {
			case referenceVideo && localResources[id] && labels[id] != "":
				return labels[id]
			case textVideo && localResources[id]:
				return firstNonEmpty(name, "相关素材")
			case imageVideo && localResources[id]:
				switch id {
				case config.FirstFrameResourceID:
					return "首帧"
				case config.LastFrameResourceID:
					return "尾帧"
				}
				if name != "" {
					return name
				}
			}
			name = firstNonEmpty(name, "镜头参考图")
			noteMissing(name)
			return "〔缺少" + name + "〕"
		})
		// Any ordinal left over did not index this shot, even if the group
		// happens to have that many attachments. The preceding replacement
		// writes valid group ordinals, so check the precompiled text instead.
		for _, token := range production.UnknownReferenceTokens(shotConfig.Prompt, 0) {
			noteMissing(fmt.Sprintf("镜头 %d 的%s", shot.Position+1, token))
		}
		for _, frame := range []struct {
			mark string
			keep bool
		}{
			{"【首帧约束】", index == 0 && config.FirstFrameResourceID != ""},
			{"【尾帧约束】", index == len(group.shots)-1 && config.LastFrameResourceID != ""},
		} {
			if !frame.keep {
				// A per-shot frame constraint only applies to a request that
				// actually attaches that frame in the corresponding role.
				lines := strings.Split(body, "\n")
				for i, line := range lines {
					if strings.HasPrefix(line, frame.mark) {
						lines[i] = ""
					}
				}
				body = strings.Join(lines, "\n")
			}
		}
		body = production.ShotVideoCameraPrompt(strings.TrimSpace(body), shot.ShotSize, shot.Camera, shotConfig.CameraIntent)
		start := int64(math.Round(float64(elapsedMs) * timeScale))
		elapsedMs += shot.DurationMs
		end := int64(math.Round(float64(elapsedMs) * timeScale))
		body = production.ShotVideoGroupBody(body, start, end)
		caption := dramaShotGroupCaption{DurationMs: shot.DurationMs}
		generated := shotConfig.PromptSourceHash != nil && *shotConfig.PromptSourceHash != ""
		if production.ShotVideoPromptConfirmsDialogue(body, shot.Speaker, shot.Dialogue, generated) {
			caption.Dialogue, caption.Verified = shot.Dialogue, true
		}
		group.captions = append(group.captions, caption)
		parts = append(parts, fmt.Sprintf("【镜头 %d｜%.2f—%.2f 秒】\n%s", shot.Position+1, float64(start)/1000, float64(end)/1000, body))
	}
	if len(missing) > 0 {
		group.reason = "以下镜头参考图未就绪或未附带：" + strings.Join(missing, "、")
	}
	if len(conflicts) > 0 {
		group.reason = "以下参考图在不同镜头绑定了不同主体，请统一参考图的主体关联：" + strings.Join(conflicts, "、")
	}
	if profile.video != nil {
		if defaultAudio {
			audioOptions := *config
			// Use a supported duration for the default-audio probe. The draft
			// retains its actual total even when that total needs adjustment.
			audioOptions.Seconds, _ = dramaShotVideoSeconds(config.Seconds, profile)
			audio, err := s.defaultDramaShotVideoAudio(userID, audioOptions, profile)
			if err != nil {
				return err
			}
			config.GenerateAudio = audio
		}
		instructions, audios, err := s.dramaVideoAssetInstructions(repo, userID, group.shots, *config)
		if err != nil {
			return err
		}
		if instructions != "" {
			parts = append([]string{instructions}, parts...)
		}
		group.audios = audios
	}
	body := strings.Join(parts, "\n\n")
	direction := dramaVideoVisualDirection(dramaVisualDirection(settings, "", ""), profile.PromptMaxChars, utf8.RuneCountInString(body)+2)
	config.Prompt = withDramaVisualDirection(body, direction)
	return nil
}

func (s *Service) canInferDramaShotGroupTail(userID string, config DramaShotMediaConfig, profile dramaVideoProfile) (bool, error) {
	images := len(dramaShotMediaReferenceIDs(config))
	access, err := s.userGroupAccess(userID)
	if err != nil {
		return false, err
	}
	intent := ModelRequestIntent{
		Capability: "video", Operation: config.Operation, videoTailFrame: true, Inputs: map[string]int{"image": images},
		Options: map[string]any{"videoSeconds": strconv.Itoa(config.Seconds), "videoGenerateAudio": strconv.FormatBool(config.GenerateAudio)},
	}
	dramaShotVideoRequestScreen(profile, config).apply(intent.Options)
	if config.Model.LogicalModelID == "" {
		if profile.video == nil {
			return true, nil
		}
		input := quoteInput(intent, config.Model.ModelKey)
		input["config"].(map[string]any)["channelId"] = config.Model.ChannelID
		resolved, err := s.resolveSystemChannelModelSelection(access, input, "canvas_video", intent.Operation)
		if err != nil {
			var modelErr *ModelError
			var requestErr *AppError
			if errors.As(err, &modelErr) || errors.As(err, &requestErr) && requestErr.Status < http.StatusInternalServerError {
				return false, nil
			}
			return false, err
		}
		return profile.video.acceptsTailFrame(intent.Operation, stringValue(inputConfigValue(resolved, "providerModelKey")), images), nil
	}
	snapshot, err := s.routeCatalogSnapshot()
	if err != nil {
		return false, err
	}
	cached, ok := snapshot.Models[strings.TrimSpace(config.Model.LogicalModelID)]
	if !ok {
		return false, nil
	}
	// The optional tail is inferred only when this user's actual request can be routed.
	_, routes, _ := s.logicalModelRoutesForIntent(access, cached, intent)
	return len(routes) > 0, nil
}

// A removed group attachment cannot resolve to an image number, but the
// shared single-shot prompt still refers to it by resource identity.
func dramaShotGroupRemovedReferenceNames(selected, original DramaShotMediaConfig) string {
	if !dramaShotImageToken.MatchString(selected.Prompt) {
		return selected.Prompt
	}
	names := make(map[string]string, len(original.ReferenceResourceIDs))
	for _, id := range original.ReferenceResourceIDs {
		names[id] = firstNonEmpty(original.ReferenceNames[id], "相关素材")
	}
	for _, slot := range original.ReferenceSlots {
		for _, id := range []string{slot.ResourceID, slot.PreviousResourceID} {
			if id != "" {
				names[id] = firstNonEmpty(slot.Name, names[id], "相关素材")
			}
		}
	}
	return dramaShotImageToken.ReplaceAllStringFunc(selected.Prompt, func(token string) string {
		id := dramaShotImageToken.FindStringSubmatch(token)[1]
		if name := names[id]; name != "" && !slices.Contains(selected.ReferenceResourceIDs, id) {
			return name
		}
		return token
	})
}

func (s *Service) DramaShotGroupMedia(userID, projectID, episodeID string, shotIDs []string, beforeTakeID string) (DramaShotGroupMediaView, error) {
	_, p, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return DramaShotGroupMediaView{}, err
	}
	group, err := s.compileDramaShotGroup(s.repo, userID, p, episodeID, shotIDs, nil)
	if err != nil {
		return DramaShotGroupMediaView{}, err
	}
	takes, total, nextBeforeTakeID, err := s.dramaShotGroupHistory(userID, projectID, group.row.ShotID, beforeTakeID)
	if err != nil {
		return DramaShotGroupMediaView{}, err
	}
	if group.row.Revision > 0 {
		row, err := s.repo.DramaShotMedia(projectID, group.row.ShotID, "video")
		if err != nil {
			return DramaShotGroupMediaView{}, err
		}
		group.row = *row
	}
	return DramaShotGroupMediaView{
		DramaShotMediaView: dramaShotMediaView(group.row, group.config, takes, total, group.sourceHash),
		ShotIDs:            group.shotIDs, Reason: group.reason, DurationMs: group.durationMs, NextBeforeTakeID: nextBeforeTakeID,
	}, nil
}

func (s *Service) dramaShotGroupHistory(userID, projectID, groupID, beforeTakeID string) ([]DramaShotMediaTakeView, int, string, error) {
	if beforeTakeID == "" {
		takes, total, err := s.dramaShotMediaTakeViews(userID, projectID, groupID, "video")
		next := ""
		if len(takes) > 0 && total > len(takes) {
			next = takes[len(takes)-1].ID
		}
		return takes, total, next, err
	}
	const pageSize = 50
	takes, err := s.repo.DramaTakesBefore(projectID, groupID, "shot_video", beforeTakeID, pageSize+1)
	if err != nil {
		return nil, 0, "", dramaLookupError(err)
	}
	total, err := s.repo.DramaTakeCount(projectID, groupID, "shot_video")
	if err != nil {
		return nil, 0, "", err
	}
	next := ""
	if len(takes) > pageSize {
		takes = takes[:pageSize]
		next = takes[len(takes)-1].ID
	}
	views, err := s.dramaShotMediaTakeViewsFor(userID, projectID, groupID, "video", takes)
	return views, total, next, err
}

func (s *Service) QuoteDramaShotGroupMedia(userID, projectID, episodeID string, req DramaShotGroupMediaRequest) (DramaShotMediaPreflight, error) {
	if _, _, err := s.dramaForUser(userID, projectID); err != nil {
		return DramaShotMediaPreflight{}, err
	}
	plan, err := s.prepareDramaShotGroupMedia(s.repo, userID, projectID, episodeID, req)
	return plan.view, dramaShotMediaError(err)
}

func (s *Service) prepareDramaShotGroupMedia(repo *repository.Repository, userID, projectID, episodeID string, req DramaShotGroupMediaRequest) (dramaShotMediaPlan, error) {
	scoped := s.withRepo(repo)
	p, err := repo.DramaProduction(projectID)
	if err != nil {
		return dramaShotMediaPlan{}, err
	}
	group, err := scoped.compileDramaShotGroup(repo, userID, p, episodeID, req.ShotIDs, req.Config)
	if err != nil {
		return dramaShotMediaPlan{}, err
	}
	config, row := group.config, group.row
	plan := dramaShotMediaPlan{production: *p, row: row, groupSourceHash: group.sourceHash}
	plan.view = DramaShotMediaPreflight{ShotID: row.ShotID, Kind: "video", Revision: row.Revision, BaseRevision: p.Revision, Config: config}
	blocked := func(reason string) (dramaShotMediaPlan, error) { plan.view.Reason = reason; return plan, nil }
	if req.ExpectedRevision != nil && *req.ExpectedRevision != row.Revision || req.BaseRevision != nil && *req.BaseRevision != p.Revision {
		return plan, repository.ErrDramaShotMediaChanged
	}
	if row.TaskID != "" {
		task, err := repo.TaskForUser(userID, row.TaskID)
		if err != nil {
			return plan, err
		}
		if !dramaShotMediaTaskTerminal(task.Status) {
			return blocked("本组镜头正在排队或生成")
		}
	}
	if group.reason != "" {
		return blocked(group.reason)
	}
	if config.Model.Empty() {
		return blocked("请选择多镜头视频模型")
	}
	if err := scoped.validateDramaShotVideoScreen(repo, config); err != nil {
		return blocked(err.Error())
	}
	profile, _ := scoped.dramaVideoProfileFor(repo, config.Model)
	if snapped, supported := dramaShotVideoSeconds(config.Seconds, profile); supported && snapped != config.Seconds {
		minimum, maximum := profile.Durations.Bounds()
		if len(profile.Durations.Values) > 0 {
			return blocked(fmt.Sprintf("所选时长为 %d 秒，当前模型支持的档位为 %v 秒，请调整时长或更换模型", config.Seconds, profile.Durations.Values))
		}
		return blocked(fmt.Sprintf("所选时长为 %d 秒，当前模型支持 %d 至 %d 秒、步长 %d 秒，请调整时长或更换模型", config.Seconds, minimum, maximum, max(1, profile.Durations.Step)))
	}
	normalized, err := scoped.normalizeDramaShotMediaConfig(repo, userID, projectID, "video", config)
	if err != nil {
		return blocked(err.Error())
	}
	if normalized.Operation != "text_to_video" && len(normalized.ReferenceResourceIDs) == 0 && normalized.FirstFrameResourceID == "" && normalized.LastFrameResourceID == "" {
		return blocked("所选视频模式需要参考图片或首尾帧")
	}
	plan.view.Config = normalized
	encoded, err := json.Marshal(normalized)
	if err != nil {
		return plan, err
	}
	plan.row.ConfigJSON = string(encoded)
	input, err := scoped.dramaShotMediaInputWithGroup(repo, userID, group.shots[0], "video", normalized, dramaShotCameraPromptVersion, &group)
	if err != nil {
		return plan, err
	}
	input["metadata"].(map[string]any)["dramaShotGroupCaptions"] = group.captions
	scope := []any{projectID, row.ShotID, group.sourceHash, group.captions}
	confirmationScope := []any{projectID, row.ShotID, group.sourceHash, row.Revision, group.captions}
	return scoped.prepareDramaShotMediaSubmission(repo, userID, "video", plan, input, scope, confirmationScope)
}

func (s *Service) ExecuteDramaShotGroupMedia(userID, projectID, episodeID string, req DramaShotGroupMediaRequest) (*model.Task, error) {
	if _, _, err := s.dramaForUser(userID, projectID); err != nil {
		return nil, err
	}
	if req.ExpectedRevision == nil || req.BaseRevision == nil || req.ConfirmationToken == "" || req.ClientOperationID == "" {
		return nil, BadAuthRequest("请先预检并确认本次多镜头生成")
	}
	submission, err := newTaskSubmission(userID, req.ClientOperationID, "drama_shot_media", []any{projectID, episodeID, req})
	if err != nil {
		return nil, err
	}
	if replay, err := s.replayDramaShotMediaSubmission(userID, submission); replay != nil || err != nil {
		return replay, err
	}
	refresh := func(repo *repository.Repository) (dramaShotMediaPlan, error) {
		return s.prepareDramaShotGroupMedia(repo, userID, projectID, episodeID, req)
	}
	plan, err := refresh(s.repo)
	if err != nil {
		return nil, dramaShotMediaError(err)
	}
	return s.executePreparedDramaShotMedia(userID, projectID, "video", req.DramaShotMediaActionRequest, submission, plan, refresh)
}

func (s *Service) completeDramaShotGroupMedia(repo *repository.Repository, userID string, p *model.DramaProduction, take *model.DramaTake, row *model.DramaShotMedia, mediaID string, revision int64, sourceHash string) error {
	activate := row.ID == mediaID && row.Revision == revision && row.PendingTakeID == take.ID
	currentHash := ""
	if activate {
		var shotIDs []string
		if err := json.Unmarshal([]byte(row.GroupShotIDsJSON), &shotIDs); err != nil {
			return err
		}
		group, err := s.compileDramaShotGroup(repo, userID, p, row.EpisodeID, shotIDs, nil)
		var invalid *AppError
		if err != nil && (!errors.As(err, &invalid) || invalid.Status != http.StatusBadRequest) {
			return err
		}
		if err == nil && group.reason == "" {
			currentHash = group.sourceHash
		}
		activate = currentHash == sourceHash
	}
	adoptedHash := row.ScriptHash
	row.ScriptHash = sourceHash
	return repo.CompleteDramaShotMediaTask(take, row, revision, time.Time{}, activate, adoptedHash != "" && adoptedHash == currentHash, adoptedHash)
}
