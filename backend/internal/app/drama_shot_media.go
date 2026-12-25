package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/protocol"
	"yingce/backend/internal/repository"
)

type DramaShotMediaConfig struct {
	Model                    DramaModelChoice                    `json:"model"`
	Prompt                   string                              `json:"prompt"`
	PromptSourceHash         *string                             `json:"promptSourceHash,omitempty"`
	CameraIntent             string                              `json:"cameraIntent,omitempty"`
	Operation                string                              `json:"operation"`
	AspectRatio              string                              `json:"aspectRatio"`
	Resolution               string                              `json:"resolution"`
	Seconds                  int                                 `json:"seconds,omitempty"`
	GenerateAudio            bool                                `json:"generateAudio"`
	ReferenceResourceIDs     []string                            `json:"referenceResourceIds"`
	ReferenceSlots           []DramaShotReferenceSlot            `json:"referenceSlots,omitempty"`
	ReferenceNames           map[string]string                   `json:"referenceNames,omitempty"`
	ReferenceSubjects        map[string]string                   `json:"referenceSubjects,omitempty"`
	CustomReferenceSelection *bool                               `json:"customReferenceSelection,omitempty"`
	FirstFrameResourceID     string                              `json:"firstFrameResourceId,omitempty"`
	LastFrameResourceID      string                              `json:"lastFrameResourceId,omitempty"`
	GroupReferences          map[string]DramaShotGroupReferences `json:"groupReferences,omitempty"`
	AudioVoice               string                              `json:"audioVoice,omitempty"`
	AudioInstructions        string                              `json:"audioInstructions,omitempty"`
	visualDirection          string
	unwrittenSegmentKey      string
}

type DramaShotMediaSaveRequest struct {
	ExpectedRevision *int64               `json:"expectedRevision"`
	Config           DramaShotMediaConfig `json:"config"`
}

type DramaShotVideoPromptRequest struct {
	ExpectedRevision *int64  `json:"expectedRevision"`
	Prompt           *string `json:"prompt"`
}

type DramaShotMediaActionRequest struct {
	ExpectedRevision  *int64 `json:"expectedRevision"`
	BaseRevision      *int64 `json:"baseRevision,omitempty"`
	ConfirmationToken string `json:"confirmationToken,omitempty"`
	ClientOperationID string `json:"clientOperationId,omitempty"`
}

type DramaShotMediaAdoptRequest struct {
	ExpectedRevision *int64 `json:"expectedRevision"`
	TakeID           string `json:"takeId"`
}

type DramaShotMediaTakeView struct {
	model.DramaTake
	Status  string `json:"status"`
	Current bool   `json:"current"`
	Error   string `json:"error,omitempty"`
	Model   string `json:"model,omitempty"`
}

type DramaShotMediaView struct {
	model.DramaShotMedia
	Config     DramaShotMediaConfig     `json:"config"`
	Takes      []DramaShotMediaTakeView `json:"takes"`
	TotalTakes int                      `json:"totalTakes"`
	Error      string                   `json:"error,omitempty"`
}

type DramaShotMediaPreflight struct {
	ShotID             string               `json:"shotId"`
	Kind               string               `json:"kind"`
	Revision           int64                `json:"revision"`
	BaseRevision       int64                `json:"baseRevision"`
	Ready              bool                 `json:"ready"`
	Reason             string               `json:"reason,omitempty"`
	AmountMicrocredits int64                `json:"amountMicrocredits"`
	Priced             bool                 `json:"priced"`
	Estimated          bool                 `json:"estimated"`
	ConfirmationToken  string               `json:"confirmationToken"`
	ScopeHash          string               `json:"scopeHash"`
	Config             DramaShotMediaConfig `json:"config"`
}

type dramaShotMediaPlan struct {
	view            DramaShotMediaPreflight
	row             model.DramaShotMedia
	shot            model.DramaShot
	production      model.DramaProduction
	request         CreateTaskRequest
	groupSourceHash string
}

func validDramaShotMediaKind(kind string) bool {
	return kind == "image" || kind == "video" || kind == "audio"
}

func dramaShotScriptHash(shot model.DramaShot) string {
	// Display name, order and timestamps aren't generation inputs.
	shot.CreatedAt, shot.UpdatedAt = time.Time{}, time.Time{}
	shot.Position = 0
	shot.Name = ""
	return dramaShotMediaDigest(shot)
}

func dramaShotMediaDigest(value any) string {
	encoded, _ := json.Marshal(value)
	digest := sha256.Sum256(encoded)
	return hex.EncodeToString(digest[:])
}

func (s *Service) dramaShotMediaScope(userID, projectID, shotID, kind string) (*model.DramaShot, *model.DramaProduction, error) {
	if !validDramaShotMediaKind(kind) {
		return nil, nil, BadAuthRequest("镜头媒体类型无效")
	}
	_, production, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return nil, nil, err
	}
	shot, err := s.repo.DramaShot(projectID, shotID)
	return shot, production, err
}

func defaultDramaShotMediaConfig(shot model.DramaShot, settings DramaSettings, kind string) DramaShotMediaConfig {
	if kind == "audio" {
		return DramaShotMediaConfig{Prompt: shot.Dialogue, Operation: "audio", ReferenceResourceIDs: []string{}}
	}
	config := DramaShotMediaConfig{Model: settings.Models.Image, Prompt: shot.ImagePrompt, Operation: "text_to_image", AspectRatio: settings.AspectRatio, Resolution: "1K", ReferenceResourceIDs: []string{}}
	if kind == "video" {
		config.Model, config.Prompt, config.Operation = settings.Models.Video, shot.VideoPrompt, dramaShotVideoOperation(settings.Storyboard.GenerationMode)
		config.Seconds = max(1, int((shot.DurationMs+999)/1000))
	}
	return config
}

func dramaShotVideoOperation(generationMode string) string {
	switch generationMode {
	case "reference_video", "smart_director":
		return "reference_to_video"
	case "grid_image", "storyboard":
		return "image_to_video"
	default:
		return "text_to_video"
	}
}

func (s *Service) loadDramaShotMedia(repo *repository.Repository, shot model.DramaShot, p model.DramaProduction, kind string) (model.DramaShotMedia, DramaShotMediaConfig, error) {
	row, err := repo.DramaShotMedia(shot.ProjectID, shot.ID, kind)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		episode, episodeErr := repo.DramaEpisode(shot.ProjectID, shot.EpisodeID)
		if episodeErr != nil {
			return model.DramaShotMedia{}, DramaShotMediaConfig{}, episodeErr
		}
		settings := dramaEpisodeSettings(parseDramaSettings(p.SettingsJSON), *episode)
		config := defaultDramaShotMediaConfig(shot, settings, kind)
		var configErr error
		var profile dramaVideoProfile
		if kind == "video" {
			profile, _ = s.dramaVideoProfileFor(repo, config.Model)
			config.Seconds, _ = dramaShotVideoSeconds(config.Seconds, profile)
			config.Resolution = dramaShotEpisodeResolution(settings, profile)
			if config.Operation == "image_to_video" {
				config, configErr = s.defaultDramaShotVideoReferences(repo, shot, p, settings, profile.video, config)
			}
		}
		if configErr == nil {
			config, configErr = s.readDramaShotMediaConfig(repo, shot, p, kind, config)
		}
		if configErr == nil && kind == "video" {
			config.GenerateAudio, configErr = s.withRepo(repo).defaultDramaShotVideoAudio(p.UserID, config, profile)
		}
		return model.DramaShotMedia{ProjectID: shot.ProjectID, EpisodeID: shot.EpisodeID, ShotID: shot.ID, Kind: kind, Status: "idle"}, config, configErr
	}
	if err != nil {
		return model.DramaShotMedia{}, DramaShotMediaConfig{}, err
	}
	var config DramaShotMediaConfig
	if err := json.Unmarshal([]byte(row.ConfigJSON), &config); err != nil {
		return *row, config, errors.New("镜头媒体配置损坏，请重新保存")
	}
	// Recover legacy slots that stored a model default instead of a concrete
	// screen setting without refreshing any of their media.
	if kind == "video" {
		var settings DramaSettings
		var settingsLoaded bool
		if missingDramaShotAspectRatio(config.AspectRatio) || isAutomaticVideoResolution(config.Resolution) {
			episode, err := repo.DramaEpisode(shot.ProjectID, shot.EpisodeID)
			if err != nil {
				return *row, config, err
			}
			settings = dramaEpisodeSettings(parseDramaSettings(p.SettingsJSON), *episode)
			settingsLoaded = true
			if missingDramaShotAspectRatio(config.AspectRatio) {
				config.AspectRatio = settings.AspectRatio
			}
		}
		modelChoice := config.Model
		if modelChoice.Empty() && settingsLoaded {
			modelChoice = settings.Models.Video
		}
		profile, _ := s.dramaVideoProfileFor(repo, modelChoice)
		if settingsLoaded && isAutomaticVideoResolution(config.Resolution) {
			config.Resolution = dramaShotEpisodeResolution(settings, profile)
		}
		config.Seconds, _ = dramaShotVideoSeconds(config.Seconds, profile)
	}
	config, err = s.readDramaShotMediaConfig(repo, shot, p, kind, config)
	return *row, config, err
}

func (s *Service) defaultDramaShotVideoAudio(userID string, config DramaShotMediaConfig, profile dramaVideoProfile) (bool, error) {
	if !profile.shotAudioSupported {
		return false, nil
	}
	intent := ModelRequestIntent{
		Capability:     "video",
		Operation:      config.Operation,
		Options:        map[string]any{"videoSeconds": strconv.Itoa(config.Seconds)},
		videoTailFrame: config.LastFrameResourceID != "",
	}
	dramaShotVideoRequestScreen(profile, config).apply(intent.Options)
	if config.Operation != "text_to_video" {
		images := len(config.ReferenceResourceIDs)
		for _, frame := range []string{config.FirstFrameResourceID, config.LastFrameResourceID} {
			if frame != "" {
				images++
			}
		}
		// Drafts can be opened before a reference image is ready.
		if images == 0 {
			images = max(1, profile.MinImages)
		}
		intent.Inputs = map[string]int{"image": images}
	}
	if config.Model.LogicalModelID == "" {
		audio, _, _ := s.quoteDramaChannelVideoWithDefaultAudio(userID, config.Model, profile, intent)
		return audio, nil
	}
	access, err := s.userGroupAccess(userID)
	if err != nil {
		return false, err
	}
	snapshot, err := s.routeCatalogSnapshot()
	if err != nil {
		return false, err
	}
	cached, ok := snapshot.Models[strings.TrimSpace(config.Model.LogicalModelID)]
	if !ok {
		return false, nil
	}
	resolved, _, err := s.dramaVideoRoutesWithDefaultAudio(access, cached, intent)
	return err == nil && resolved.Options["videoGenerateAudio"] == "true", nil
}

func (s *Service) readDramaShotMediaConfig(repo *repository.Repository, shot model.DramaShot, p model.DramaProduction, kind string, config DramaShotMediaConfig) (DramaShotMediaConfig, error) {
	config, issue, err := s.resolveDramaShotMediaReferences(repo, p.UserID, shot, p, kind, config)
	if err != nil {
		return config, err
	}
	if config.ReferenceSlots == nil && len(config.ReferenceResourceIDs) > 0 && dramaShotSupportsReferenceSlots(kind, config.Operation) {
		dynamicSubjects := dramaShotUsesVideoReferences(kind, config.Operation)
		for _, id := range config.ReferenceResourceIDs {
			if issue != "" {
				break
			}
			if dynamicSubjects && config.ReferenceSubjects[id] != "" {
				continue // The legacy subject resolver already checked the adopted image.
			}
			ready, err := dramaShotReferenceImageReady(repo, p.UserID, id)
			if err != nil {
				return config, err
			}
			if !ready {
				issue = "已有参考图片不可用"
			}
		}
		if issue != "" {
			legacy := config
			for _, id := range config.ReferenceResourceIDs {
				slot := DramaShotReferenceSlot{ResourceID: id, Name: config.ReferenceNames[id]}
				if dynamicSubjects {
					slot.AssetID = config.ReferenceSubjects[id]
				}
				legacy.ReferenceSlots = append(legacy.ReferenceSlots, slot)
			}
			resolved, _, err := resolveDramaShotReferenceSlots(repo, p.UserID, shot.ProjectID, legacy)
			if err != nil {
				return config, err
			}
			// Retain legacy resource keys for saved display bindings and prompt tokens.
			for i, slot := range resolved.ReferenceSlots {
				if oldID := legacy.ReferenceSlots[i].ResourceID; slot.ResourceID != "" && oldID != slot.ResourceID {
					resolved.ReferenceSlots[i].PreviousResourceID = oldID
				}
			}
			config.ReferenceSlots = resolved.ReferenceSlots
		}
	}
	return s.enrichDramaShotMediaPrompt(repo, shot, p, kind, config, "")
}

func missingDramaShotAspectRatio(ratio string) bool {
	ratio = strings.TrimSpace(ratio)
	return ratio == "" || strings.EqualFold(ratio, "auto") || strings.EqualFold(ratio, "default")
}

func dramaShotVideoSeconds(seconds int, profile dramaVideoProfile) (int, bool) {
	if !profile.durationSupported {
		return seconds, false
	}
	return profile.Durations.SnapSeconds(seconds)
}

func dramaShotEpisodeResolution(settings DramaSettings, profile dramaVideoProfile) string {
	video := profile.video
	if video != nil && video.FixedScreenSpec == nil && len(video.Resolutions) == 0 {
		return ""
	}
	if !isAutomaticVideoResolution(settings.VideoResolution) {
		// Keep an explicit episode choice visible even after a model change;
		// the shot editor requires a compatible selection before saving.
		return firstNonEmpty(dramaShotVideoResolutionOption(profile, settings.AspectRatio, settings.VideoResolution), settings.VideoResolution)
	}
	if video == nil {
		return ""
	}
	if video.FixedScreenSpec != nil {
		screen := profile.screen(settings.AspectRatio, "")
		return dramaShotVideoResolutionOption(profile, settings.AspectRatio, screen.Resolution)
	}
	resolution := dramaShotVideoResolutionOption(profile, settings.AspectRatio, video.DefaultResolution)
	if resolution == "" && profile.mixedScreen {
		resolution = profile.screen(settings.AspectRatio, "").Resolution
	}
	return resolution
}

// The shot editor uses the same resolution options as episode settings. Fixed
// screen models need the orientation-specific label only at the task boundary.
func dramaShotVideoResolutionOption(profile dramaVideoProfile, ratio, resolution string) string {
	video := profile.video
	if video == nil || isAutomaticVideoResolution(resolution) {
		return ""
	}
	if video.FixedScreenSpec != nil || profile.mixedScreen {
		screen := profile.screen(ratio, resolution)
		if screen.Issue != "" {
			return ""
		}
		if video.FixedScreenSpec != nil {
			if tier := dramaResolutionTier(screen.Resolution); tier != "" {
				return tier + "p"
			}
		}
		return screen.Resolution
	}
	if len(video.Ratios) > 0 && !videoRatioAllowed(video.Ratios, ratio) {
		return ""
	}
	key := dramaVideoResolutionKey(resolution)
	for _, option := range video.Resolutions {
		if dramaVideoResolutionKey(option) == key {
			return option
		}
	}
	return ""
}

func (s *Service) validateDramaShotVideoScreen(repo *repository.Repository, config DramaShotMediaConfig) error {
	if missingDramaShotAspectRatio(config.AspectRatio) {
		return BadAuthRequest("请选择镜头视频画幅")
	}
	profile, err := s.dramaVideoProfileFor(repo, config.Model)
	if profile.video == nil {
		return BadAuthRequest(fmt.Sprintf("请选择可用的镜头视频模型：%v", err))
	}
	if profile.video.FixedScreenSpec != nil || profile.mixedScreen {
		if isAutomaticVideoResolution(config.Resolution) {
			return BadAuthRequest("请选择镜头视频分辨率")
		}
		if screen := profile.screen(config.AspectRatio, config.Resolution); screen.Issue != "" {
			return BadAuthRequest(screen.Issue)
		}
		return nil
	}
	if len(profile.video.Ratios) > 0 && !videoRatioAllowed(profile.video.Ratios, config.AspectRatio) {
		return BadAuthRequest(fmt.Sprintf("当前视频模型不支持 %s 画幅，请选择可用画幅", config.AspectRatio))
	}
	if len(profile.video.Resolutions) == 0 {
		if isAutomaticVideoResolution(config.Resolution) {
			return nil
		}
		return BadAuthRequest("当前视频模型使用默认分辨率，请改用默认分辨率")
	}
	if isAutomaticVideoResolution(config.Resolution) {
		return BadAuthRequest("请选择镜头视频分辨率")
	}
	if dramaShotVideoResolutionOption(profile, config.AspectRatio, config.Resolution) == "" {
		return BadAuthRequest(fmt.Sprintf("当前视频模型不支持 %s 分辨率，请选择可用分辨率", config.Resolution))
	}
	return nil
}

func inheritDramaShotCustomReferenceSelection(config, existing DramaShotMediaConfig) DramaShotMediaConfig {
	if config.CustomReferenceSelection == nil && config.Operation == existing.Operation && len(config.ReferenceResourceIDs) == 0 && existing.CustomReferenceSelection != nil && *existing.CustomReferenceSelection {
		config.CustomReferenceSelection = existing.CustomReferenceSelection
	}
	return config
}

func (s *Service) defaultDramaShotVideoReferences(repo *repository.Repository, shot model.DramaShot, p model.DramaProduction, settings DramaSettings, video *VideoCapabilityConfig, config DramaShotMediaConfig) (DramaShotMediaConfig, error) {
	switch config.Operation {
	case "reference_to_video", "text_to_video":
		casts, err := repo.DramaCasts(shot.ProjectID)
		if err != nil {
			return config, err
		}
		castByID := make(map[string]model.DramaCast, len(casts))
		for _, cast := range casts {
			castByID[cast.ID] = cast
		}
		limit := dramaMaxReferenceLimit
		if settings.ReferenceLimit > 0 {
			limit = min(limit, settings.ReferenceLimit)
		}
		if video != nil && config.Operation == "reference_to_video" {
			limit = min(limit, max(video.maxImagesFor(config.Operation), 0))
		}
		seen := map[string]bool{}
		for _, castID := range dramaSegmentImageCastIDs([]model.DramaShot{shot}, castByID, "") {
			if len(config.ReferenceSlots) >= limit {
				break
			}
			cast := castByID[castID]
			id := cast.ImageResourceID
			if seen[id] {
				continue
			}
			// Image status also tracks regeneration; the adopted resource stays
			// usable while a replacement is queued, running or has failed.
			valid, err := dramaShotReferenceImageReady(repo, p.UserID, id)
			if err != nil {
				return config, err
			}
			slot := DramaShotReferenceSlot{AssetID: castID, Name: dramaShotReferenceSlotName(cast)}
			if valid {
				seen[id] = true
				slot.ResourceID = id
				config.ReferenceResourceIDs = append(config.ReferenceResourceIDs, id)
				if config.ReferenceSubjects == nil {
					config.ReferenceSubjects = map[string]string{}
				}
				config.ReferenceSubjects[id] = cast.ID
			}
			config.ReferenceSlots = append(config.ReferenceSlots, slot)
		}
	case "image_to_video":
		image, err := repo.DramaShotMedia(shot.ProjectID, shot.ID, "image")
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return config, nil
		}
		if err != nil {
			return config, err
		}
		if image.ResourceID == "" || image.Status == "stale" || image.ScriptHash != "" && image.ScriptHash != dramaShotScriptHash(shot) {
			return config, nil
		}
		valid, err := dramaShotReferenceImageReady(repo, p.UserID, image.ResourceID)
		if err != nil {
			return config, err
		}
		if valid {
			config.FirstFrameResourceID = image.ResourceID
		}
	}
	return config, nil
}

// Config saves are separate from generation. They never reserve credits or
// release the existing segment pipeline.
func (s *Service) SaveDramaShotMedia(userID, projectID, shotID, kind string, req DramaShotMediaSaveRequest) (DramaShotMediaView, error) {
	return s.saveDramaShotMedia(userID, projectID, shotID, kind, req, nil, nil)
}

func (s *Service) SaveDramaShotVideoPrompt(userID, projectID, shotID string, req DramaShotVideoPromptRequest) (DramaShotMediaView, error) {
	if req.Prompt == nil {
		return DramaShotMediaView{}, BadAuthRequest("请提供镜头提示词")
	}
	return s.saveDramaShotMedia(userID, projectID, shotID, "video", DramaShotMediaSaveRequest{ExpectedRevision: req.ExpectedRevision}, req.Prompt, nil)
}

func (s *Service) saveDramaShotMedia(userID, projectID, shotID, kind string, req DramaShotMediaSaveRequest, prompt *string, group *DramaShotGroupReferencesRequest) (DramaShotMediaView, error) {
	if prompt != nil {
		trimmed := strings.TrimSpace(*prompt)
		if utf8.RuneCountInString(trimmed) > 50000 {
			return DramaShotMediaView{}, BadAuthRequest("镜头提示词过长")
		}
		prompt = &trimmed
	}
	_, _, err := s.dramaShotMediaScope(userID, projectID, shotID, kind)
	if err != nil {
		return DramaShotMediaView{}, err
	}
	if req.ExpectedRevision == nil || *req.ExpectedRevision < 0 {
		return DramaShotMediaView{}, BadAuthRequest("请提供镜头媒体版本")
	}
	err = s.repo.Transaction(func(repo *repository.Repository) error {
		scoped := s.withRepo(repo)
		p, err := repo.DramaProductionForUpdate(projectID)
		if err != nil {
			return err
		}
		shot, err := repo.DramaShot(projectID, shotID)
		if err != nil {
			return err
		}
		row, existing, err := scoped.loadDramaShotMedia(repo, *shot, *p, kind)
		if err != nil {
			return err
		}
		if row.Revision != *req.ExpectedRevision {
			return repository.ErrDramaShotMediaChanged
		}
		config := existing
		if group != nil {
			refs, err := scoped.prepareDramaShotGroupReferences(repo, userID, *shot, *p, *group)
			if err != nil {
				return err
			}
			if config.GroupReferences == nil {
				config.GroupReferences = make(map[string]DramaShotGroupReferences, 2)
			}
			previous := config.GroupReferences[group.Mode]
			if refs.Prompt == nil {
				refs.Prompt = previous.Prompt
			}
			if group.Mode == "image_to_video" {
				refs.retainUnsuppliedFrames(previous)
			}
			config.GroupReferences[group.Mode] = refs
		} else if prompt == nil {
			config, err = scoped.prepareDramaShotMediaConfigSave(repo, userID, *shot, *p, kind, req.Config, existing)
			if err != nil {
				return err
			}
		}
		if prompt != nil {
			manual := ""
			config.Prompt, config.PromptSourceHash = *prompt, &manual
		}
		groupReferencesOnly := group != nil && prompt == nil
		if row.TaskID != "" {
			task, err := repo.TaskForUser(userID, row.TaskID)
			if err != nil {
				return err
			}
			if !dramaShotMediaTaskTerminal(task.Status) {
				return dramaGuideConflict("本镜头媒体正在排队或生成，请等待完成后修改配置")
			}
			if groupReferencesOnly && task.Status == model.TaskStatusSucceeded && row.PendingTakeID != "" {
				return dramaGuideConflict("本镜头媒体的生成结果正在更新，请稍后再保存")
			}
		}
		if row.ID == "" {
			row.ID, row.CreatedAt = newID(), time.Now()
		}
		encoded, _ := json.Marshal(config)
		row.ConfigJSON, row.Revision, row.UpdatedAt = string(encoded), row.Revision+1, time.Now()
		if groupReferencesOnly {
			return repo.SaveDramaShotMediaGroupReferences(&row, *req.ExpectedRevision)
		}
		row.TaskID = ""
		// 生成配置只影响下一次提交，保留已采用视频的脚本指纹和过期状态。
		if kind != "video" || row.CurrentTakeID == "" || row.ResourceID == "" {
			row.Status, row.ScriptHash = "idle", dramaShotScriptHash(*shot)
			if row.ResourceID != "" {
				row.Status = model.DramaMediaStale
			}
		} else if row.Status == model.DramaMediaQueued || row.Status == model.DramaMediaRunning {
			// 失败、取消或尚未回写的重做仍绑定任务，解除绑定前按合成规则核对原版本。
			slot, err := repo.DramaShotVideoSlot(projectID, userID, shotID)
			if err != nil {
				return err
			}
			row.Status, row.ScriptHash = model.DramaMediaStale, slot.AdoptedScriptHash
			if slot.HasTake && row.ScriptHash == dramaShotScriptHash(*shot) {
				row.Status = model.DramaMediaReady
			}
		}
		return repo.SaveDramaShotMediaConfig(&row, *req.ExpectedRevision)
	})
	if err != nil {
		return DramaShotMediaView{}, dramaShotMediaError(err)
	}
	return s.DramaShotMedia(userID, projectID, shotID, kind)
}

func (s *Service) prepareDramaShotMediaConfigSave(repo *repository.Repository, userID string, shot model.DramaShot, p model.DramaProduction, kind string, proposed, existing DramaShotMediaConfig) (DramaShotMediaConfig, error) {
	config := inheritDramaShotCustomReferenceSelection(proposed, existing)
	config.GroupReferences = existing.GroupReferences
	if err := validateDramaShotReferenceSlotInput(kind, config); err != nil {
		return config, err
	}
	retainDisplayReferences := retainsDramaShotTextReferences(kind, config, existing)
	automaticReferences := dramaShotUsesVideoReferences(kind, config.Operation) && config.CustomReferenceSelection != nil && !*config.CustomReferenceSelection
	if !retainDisplayReferences && !automaticReferences {
		if err := lockDramaShotReferenceSubjects(repo, shot.ProjectID, kind, config); err != nil {
			return config, err
		}
	}
	config, issue, err := s.resolveDramaShotMediaReferences(repo, userID, shot, p, kind, config)
	if err != nil {
		return config, err
	}
	if issue != "" && !retainDisplayReferences {
		return config, BadAuthRequest(issue)
	}
	config, err = s.normalizeDramaShotMediaConfigWithReferences(repo, userID, shot.ProjectID, kind, config, retainDisplayReferences)
	if err != nil {
		return config, err
	}
	if kind == "video" {
		if err := s.validateDramaShotVideoScreen(repo, config); err != nil {
			return config, err
		}
	}
	if !retainDisplayReferences {
		if err := repo.LockDramaCastImageReferences(userID, dramaShotMediaReferenceIDs(config)); err != nil {
			return config, BadAuthRequest("参考图或首尾帧已变化，请重新选择")
		}
	}
	return s.enrichDramaShotMediaPrompt(repo, shot, p, kind, config, "")
}

func dramaShotMediaReferenceIDs(config DramaShotMediaConfig) []string {
	ids := append([]string{}, config.ReferenceResourceIDs...)
	for _, id := range []string{config.FirstFrameResourceID, config.LastFrameResourceID} {
		if id != "" {
			ids = append(ids, id)
		}
	}
	return ids
}

func dramaShotTextWithoutImageMentions(kind string, config DramaShotMediaConfig) bool {
	if kind != "video" || config.Operation != "text_to_video" || config.FirstFrameResourceID != "" || config.LastFrameResourceID != "" {
		return false
	}
	prompt := strings.TrimSpace(config.Prompt)
	if config.PromptSourceHash != nil && *config.PromptSourceHash == dramaShotMediaDigest(prompt) {
		// The automatic prompt is rebuilt for text generation.
		return true
	}
	return !dramaShotImageToken.MatchString(prompt) && len(production.UnknownReferenceTokens(prompt, 0)) == 0
}

// Previously saved display slots may outlive their pictures. The text prompt is
// still checked against the actual images used to resolve its image mentions.
func retainsDramaShotTextReferences(kind string, config, existing DramaShotMediaConfig) bool {
	if kind != "video" || config.Operation != "text_to_video" || config.FirstFrameResourceID != "" || config.LastFrameResourceID != "" {
		return false
	}
	if len(config.ReferenceSlots) > 0 && len(existing.ReferenceSlots) > 0 {
		stored := make(map[string]bool, len(existing.ReferenceSlots))
		for _, slot := range existing.ReferenceSlots {
			stored[dramaShotReferenceSlotKey(slot)] = true
		}
		for _, slot := range config.ReferenceSlots {
			if !stored[dramaShotReferenceSlotKey(slot)] {
				return false
			}
		}
		return true
	}
	if len(config.ReferenceResourceIDs) == 0 || !dramaShotTextWithoutImageMentions(kind, config) {
		return false
	}
	stored := make(map[string]string, len(existing.ReferenceResourceIDs))
	for _, id := range existing.ReferenceResourceIDs {
		stored[id] = existing.ReferenceSubjects[id]
	}
	for _, id := range config.ReferenceResourceIDs {
		subject, retained := stored[id]
		if !retained || subject != config.ReferenceSubjects[id] {
			return false
		}
	}
	// A differently spelled map key must not add an association during normalization.
	for id, subject := range config.ReferenceSubjects {
		if previous, exists := stored[strings.TrimSpace(id)]; exists && previous != strings.TrimSpace(subject) {
			return false
		}
	}
	return true
}

func (s *Service) normalizeDramaShotMediaConfig(repo *repository.Repository, userID, projectID, kind string, config DramaShotMediaConfig) (DramaShotMediaConfig, error) {
	return s.normalizeDramaShotMediaConfigWithReferences(repo, userID, projectID, kind, config, false)
}

func (s *Service) normalizeDramaShotMediaConfigWithReferences(repo *repository.Repository, userID, projectID, kind string, config DramaShotMediaConfig, retainDisplayReferences bool) (DramaShotMediaConfig, error) {
	if !dramaShotUsesVideoReferences(kind, config.Operation) {
		config.CustomReferenceSelection = nil
	}
	if config.CameraIntent = strings.TrimSpace(config.CameraIntent); config.CameraIntent != "" {
		if kind != "video" {
			return config, BadAuthRequest("运镜意图只用于镜头视频")
		}
		config.CameraIntent = production.NormalizeShotCameraIntent(config.CameraIntent)
		if config.CameraIntent == "" {
			return config, BadAuthRequest("镜头运镜意图无效")
		}
	}
	if kind == "audio" {
		config.ReferenceNames = nil
		config.ReferenceSubjects = nil
		return normalizeDramaShotAudioConfig(config)
	}
	if config.AudioVoice != "" || config.AudioInstructions != "" {
		return config, BadAuthRequest("音色与演绎要求只用于独立镜头音频")
	}
	config.Prompt = strings.TrimSpace(config.Prompt)
	config.FirstFrameResourceID = strings.TrimSpace(config.FirstFrameResourceID)
	config.LastFrameResourceID = strings.TrimSpace(config.LastFrameResourceID)
	if utf8.RuneCountInString(config.Prompt) > 50000 {
		return config, BadAuthRequest("镜头提示词过长")
	}
	if len(config.ReferenceResourceIDs) > 20 {
		return config, BadAuthRequest("参考图最多 20 张")
	}
	if kind == "image" && (config.FirstFrameResourceID != "" || config.LastFrameResourceID != "") {
		return config, BadAuthRequest("首尾帧只用于镜头视频")
	}
	validOperation := kind == "image" && (config.Operation == "text_to_image" || config.Operation == "image_to_image") || kind == "video" && (config.Operation == "text_to_video" || config.Operation == "image_to_video" || config.Operation == "reference_to_video")
	if !validOperation {
		return config, BadAuthRequest("镜头生成模式无效")
	}
	var declaredDuration bool
	if kind == "video" {
		profile, _ := s.dramaVideoProfileFor(repo, config.Model)
		config.Seconds, declaredDuration = dramaShotVideoSeconds(config.Seconds, profile)
		if profile.video != nil && profile.video.FixedScreenSpec == nil && len(profile.video.Resolutions) == 0 && isAutomaticVideoResolution(config.Resolution) {
			config.Resolution = ""
		}
	}
	if !declaredDuration && (config.Seconds < 0 || config.Seconds > 600) {
		return config, BadAuthRequest("镜头视频时长无效")
	}
	refs := make([]string, 0, len(config.ReferenceResourceIDs))
	seen := map[string]bool{}
	for _, id := range config.ReferenceResourceIDs {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		refs = append(refs, id)
	}
	config.ReferenceResourceIDs = refs
	boundIDs := make(map[string]bool, len(refs)+2)
	for _, id := range dramaShotMediaReferenceIDs(config) {
		boundIDs[id] = true
	}
	names := make(map[string]string, len(boundIDs))
	for id, name := range config.ReferenceNames {
		id, name = strings.TrimSpace(id), strings.TrimSpace(name)
		if !boundIDs[id] || name == "" {
			continue
		}
		if utf8.RuneCountInString(name) > 120 {
			return config, BadAuthRequest("参考图片名称不超过 120 字")
		}
		if previous, exists := names[id]; exists && previous != name {
			return config, BadAuthRequest("同一参考图片只能设置一个名称")
		}
		names[id] = name
	}
	config.ReferenceNames = nil
	if len(names) > 0 {
		config.ReferenceNames = names
	}
	subjects := make(map[string]string, len(config.ReferenceSubjects))
	for resourceID, castID := range config.ReferenceSubjects {
		resourceID, castID = strings.TrimSpace(resourceID), strings.TrimSpace(castID)
		if !boundIDs[resourceID] {
			continue
		}
		if previous, exists := subjects[resourceID]; exists && previous != castID {
			return config, BadAuthRequest("同一参考图片只能关联一个主体")
		}
		if castID == "" {
			return config, BadAuthRequest("请选择参考图片对应的主体")
		}
		if !retainDisplayReferences {
			if _, err := repo.DramaCast(projectID, castID); err != nil {
				if !errors.Is(err, gorm.ErrRecordNotFound) {
					return config, err
				}
				return config, BadAuthRequest("参考图片关联的主体不存在或不属于当前作品")
			}
		}
		subjects[resourceID] = castID
	}
	config.ReferenceSubjects = nil
	if len(subjects) > 0 {
		config.ReferenceSubjects = subjects
	}
	if !retainDisplayReferences {
		for _, id := range dramaShotMediaReferenceIDs(config) {
			resource, err := repo.ResourceForUser(userID, id)
			if err != nil || resource.Status != model.ResourceStatusReady || resource.Kind != "image" || !strings.HasPrefix(resource.MimeType, "image/") {
				return config, BadAuthRequest("参考图或首尾帧不存在、未就绪或不属于当前账号")
			}
		}
	}
	if kind == "video" {
		frames := config.FirstFrameResourceID != "" || config.LastFrameResourceID != ""
		if frames && config.Operation != "image_to_video" {
			return config, BadAuthRequest("首尾帧需要选择图生视频模式")
		}
	} else if config.Operation == "text_to_image" && len(refs) > 0 {
		return config, BadAuthRequest("文生图不能携带参考图，请选择参考图生图")
	}
	return config, nil
}

func (s *Service) PreflightDramaShotMedia(userID, projectID, shotID, kind string, req DramaShotMediaActionRequest) (DramaShotMediaPreflight, error) {
	if _, _, err := s.dramaShotMediaScope(userID, projectID, shotID, kind); err != nil {
		return DramaShotMediaPreflight{}, err
	}
	plan, err := s.prepareDramaShotMedia(s.repo, userID, projectID, shotID, kind, req)
	return plan.view, dramaShotMediaError(err)
}

func (s *Service) prepareDramaShotMedia(repo *repository.Repository, userID, projectID, shotID, kind string, req DramaShotMediaActionRequest) (dramaShotMediaPlan, error) {
	return s.prepareDramaShotMediaDraft(repo, userID, projectID, shotID, kind, req, nil)
}

// QuoteDramaShotMedia checks an unsaved visual draft without saving configuration or reserving credits.
func (s *Service) QuoteDramaShotMedia(userID, projectID, shotID, kind string, req DramaShotMediaSaveRequest) (DramaShotMediaPreflight, error) {
	if kind != "image" && kind != "video" {
		return DramaShotMediaPreflight{}, BadAuthRequest("草稿报价只用于镜头图片或视频")
	}
	if _, _, err := s.dramaShotMediaScope(userID, projectID, shotID, kind); err != nil {
		return DramaShotMediaPreflight{}, err
	}
	if req.ExpectedRevision == nil {
		return DramaShotMediaPreflight{}, BadAuthRequest("请提供镜头媒体版本")
	}
	plan, err := s.prepareDramaShotMediaDraft(s.repo, userID, projectID, shotID, kind, DramaShotMediaActionRequest{ExpectedRevision: req.ExpectedRevision}, &req.Config)
	plan.view.ConfirmationToken = ""
	return plan.view, dramaShotMediaError(err)
}

func (s *Service) prepareDramaShotMediaDraft(repo *repository.Repository, userID, projectID, shotID, kind string, req DramaShotMediaActionRequest, draft *DramaShotMediaConfig) (dramaShotMediaPlan, error) {
	s = s.withRepo(repo)
	plan := dramaShotMediaPlan{view: DramaShotMediaPreflight{ShotID: shotID, Kind: kind}}
	shot, err := repo.DramaShot(projectID, shotID)
	if err != nil {
		return plan, err
	}
	p, err := repo.DramaProduction(projectID)
	if err != nil {
		return plan, err
	}
	plan.shot, plan.production = *shot, *p
	row, config, err := s.loadDramaShotMedia(repo, *shot, *p, kind)
	if err != nil {
		return plan, err
	}
	existing := config
	plan.row, plan.view.Revision, plan.view.BaseRevision, plan.view.Config = row, row.Revision, p.Revision, config
	if req.ExpectedRevision != nil && *req.ExpectedRevision != row.Revision || req.BaseRevision != nil && *req.BaseRevision != p.Revision {
		return plan, repository.ErrDramaShotMediaChanged
	}
	blocked := func(reason string) (dramaShotMediaPlan, error) { plan.view.Reason = reason; return plan, nil }
	if draft != nil {
		config = inheritDramaShotCustomReferenceSelection(*draft, existing)
		plan.view.Config = config
		if err := validateDramaShotReferenceSlotInput(kind, config); err != nil {
			return plan, err
		}
	}
	if row.ID == "" && draft == nil {
		return blocked("请先保存本镜头的生成配置")
	}
	slotHashKnown := row.Status == model.DramaMediaReady || row.Status == model.DramaMediaStale
	if row.TaskID != "" {
		task, err := repo.TaskForUser(userID, row.TaskID)
		if err != nil {
			return plan, err
		}
		if !dramaShotMediaTaskTerminal(task.Status) {
			return blocked("本镜头媒体正在排队或生成")
		}
		if kind == "video" && row.CurrentTakeID != "" && !slotHashKnown {
			// 连续重试沿用上一轮的指纹来源，不能把旧版重做写入的指纹升级为采用依据。
			var previous struct{ Metadata map[string]any }
			if json.Unmarshal([]byte(task.InputJSON), &previous) == nil {
				slotHashKnown = previous.Metadata["dramaShotHashSource"] == "adopted"
			}
		}
	}
	retainDisplayReferences := retainsDramaShotTextReferences(kind, config, existing)
	config, issue, err := s.resolveDramaShotMediaReferences(repo, userID, *shot, *p, kind, config)
	plan.view.Config = config
	if err != nil {
		return plan, err
	}
	if issue != "" && !retainDisplayReferences {
		return blocked(issue)
	}
	config, err = s.normalizeDramaShotMediaConfigWithReferences(repo, userID, projectID, kind, config, retainDisplayReferences)
	plan.view.Config = config
	if err != nil {
		return blocked(err.Error())
	}
	if missing := dramaShotMissingReferenceNames(kind, config); len(missing) > 0 {
		return blocked("以下参考图未就绪：" + strings.Join(missing, "、") + "。请先采用参考图或移除引用")
	}
	// 切换模式或清空参考图时允许先保存草稿，缺图只阻止生成准入。
	if kind == "image" && config.Operation == "image_to_image" && len(config.ReferenceResourceIDs) == 0 {
		return blocked("参考图生图需要至少一张参考图片")
	}
	if kind == "video" && config.Operation != "text_to_video" && len(config.ReferenceResourceIDs) == 0 && config.FirstFrameResourceID == "" && config.LastFrameResourceID == "" {
		return blocked("所选视频模式需要参考图片或首尾帧")
	}
	config, err = s.enrichDramaShotMediaPrompt(repo, *shot, *p, kind, config, "")
	plan.view.Config = config
	if err != nil {
		return plan, err
	}
	if config.Model.Empty() || config.Prompt == "" {
		return blocked("请填写镜头提示词并选择模型")
	}
	if kind == "video" {
		if err := s.validateDramaShotVideoScreen(repo, config); err != nil {
			return blocked(err.Error())
		}
	}
	input, err := s.dramaShotMediaInput(repo, userID, *shot, kind, config)
	if err != nil {
		return plan, err
	}
	if kind == "video" && row.CurrentTakeID != "" && slotHashKnown {
		input["metadata"].(map[string]any)["dramaShotHashSource"] = "adopted"
	}
	return s.prepareDramaShotMediaSubmission(repo, userID, kind, plan, input, []any{projectID, shot, kind}, []any{projectID, shot, row})
}

func (s *Service) prepareDramaShotMediaSubmission(repo *repository.Repository, userID, kind string, plan dramaShotMediaPlan, input map[string]any, scope, confirmationScope []any) (dramaShotMediaPlan, error) {
	config, p := plan.view.Config, &plan.production
	blocked := func(reason string) (dramaShotMediaPlan, error) { plan.view.Reason = reason; return plan, nil }
	// Keep the logical choice unresolved for CreateTask. Passing the resolved
	// channel beside logicalModelId would turn it into a conflicting selection.
	requestInputJSON, _ := json.Marshal(input)
	var requestInput map[string]any
	_ = json.Unmarshal(requestInputJSON, &requestInput)
	frontendEnabled, err := s.FeatureEnabled(FeatureFrontendModels)
	if err != nil {
		return plan, err
	}
	routed, input, err := s.resolveTaskModelSelection(userID, input, config.Model.LogicalModelID, "canvas_"+kind, config.Operation, frontendEnabled)
	if err != nil {
		return blocked(err.Error())
	}
	if err := s.ValidateTaskCapability(input); err != nil {
		return blocked(err.Error())
	}
	if kind == "video" {
		if err := s.validateDramaShotMediaFrameProtocol(input); err != nil {
			return blocked(err.Error())
		}
	}
	intent := ModelRequestIntentFromTaskInput(input, "canvas_"+kind, config.Operation)
	var quote *LogicalModelQuote
	var routeSnapshot []any
	if routed != nil && (kind == "audio" || kind == "video") {
		quote, routeSnapshot, err = s.quoteDramaMediaRoute(userID, routed, intent)
	} else if config.Model.LogicalModelID != "" {
		quote, err = s.QuoteLogicalModel(userID, config.Model.LogicalModelID, intent)
	} else {
		quote, err = s.QuoteChannelModel(userID, ChannelModelQuoteRequest{ChannelID: config.Model.ChannelID, ModelKey: config.Model.ModelKey, Intent: intent})
	}
	if err != nil || quote == nil {
		return blocked("当前镜头参数无法取得有效报价")
	}
	quote, err = s.dramaChargeQuote(quote)
	if err != nil {
		return plan, err
	}
	plan.view.AmountMicrocredits, plan.view.Priced = quote.AmountMicrocredits, true
	plan.view.Estimated = quote.Estimated || (kind == "audio" && quote.BillingMode == "per_second")
	if quote.AmountMicrocredits > 0 && p.BudgetMicrocredits > 0 {
		totals, err := dramaBillingTotals(repo, p)
		if err != nil {
			return plan, err
		}
		if totals.ChargedMicrocredits()+totals.HeldMicrocredits()+quote.AmountMicrocredits > p.BudgetMicrocredits {
			return blocked("剩余制作预算不足")
		}
	}
	plan.view.Ready = true
	effectivePrompt := stringValue(requestInput["prompt"])
	plan.view.ScopeHash = dramaShotMediaDigest(append(scope, config, effectivePrompt, p.Revision, p.GuideStep, intent))
	// The digest never contains credentials or signed URLs. Resource identities
	// and normalized parameters are immutable inputs; the real request is private.
	plan.view.ConfirmationToken = dramaShotMediaDigest(append(confirmationScope, config, effectivePrompt, p.Revision, p.GuideStep, quote, intent, routeSnapshot))
	plan.request = CreateTaskRequest{ProjectID: plan.row.ProjectID, Type: "canvas_" + kind, Operation: config.Operation, Prompt: effectivePrompt, LogicalModelID: config.Model.LogicalModelID, Model: config.Model.ModelKey, Input: requestInput}
	if routeSnapshot != nil {
		plan.request.expectedRouteID = routed.Route.ID
	}
	return plan, nil
}

const dramaShotCameraPromptVersion = 1

func (s *Service) dramaShotMediaInput(repo *repository.Repository, userID string, shot model.DramaShot, kind string, config DramaShotMediaConfig) (map[string]any, error) {
	return s.dramaShotMediaInputForCameraVersion(repo, userID, shot, kind, config, dramaShotCameraPromptVersion)
}

func dramaShotVideoRequestScreen(profile dramaVideoProfile, config DramaShotMediaConfig) dramaVideoScreen {
	screen := dramaVideoScreen{Size: config.AspectRatio, Resolution: config.Resolution}
	if profile.video == nil {
		return screen
	}
	if profile.video.FixedScreenSpec != nil || profile.mixedScreen {
		if resolved := profile.screen(config.AspectRatio, config.Resolution); resolved.Issue == "" {
			return resolved
		}
		return screen
	}
	if option := dramaShotVideoResolutionOption(profile, config.AspectRatio, config.Resolution); option != "" {
		screen.Resolution = option
	}
	return screen
}

func (s *Service) dramaShotMediaInputForCameraVersion(repo *repository.Repository, userID string, shot model.DramaShot, kind string, config DramaShotMediaConfig, cameraVersion int) (map[string]any, error) {
	return s.dramaShotMediaInputWithGroup(repo, userID, shot, kind, config, cameraVersion, nil)
}

func (s *Service) dramaShotMediaInputWithGroup(repo *repository.Repository, userID string, shot model.DramaShot, kind string, config DramaShotMediaConfig, cameraVersion int, group *dramaShotGroupCompilation) (map[string]any, error) {
	if kind == "audio" {
		return dramaShotAudioInput(shot, config), nil
	}
	providerConfig := map[string]any{"size": config.AspectRatio, "count": "1"}
	if config.Model.ChannelID != "" {
		providerConfig["channelId"], providerConfig["model"], providerConfig["channelModelKey"] = config.Model.ChannelID, config.Model.ModelKey, config.Model.ModelKey
	}
	metadata := map[string]any{"source": "drama_shot_media", "domainProjectId": shot.ProjectID, "episodeId": shot.EpisodeID, "dramaShotId": shot.ID}
	input := map[string]any{"mode": kind, "config": providerConfig, "metadata": metadata}
	if kind == "image" {
		providerConfig["imageResolution"] = config.Resolution
	} else {
		profile, _ := s.dramaVideoProfileFor(repo, config.Model)
		screen := dramaShotVideoRequestScreen(profile, config)
		providerConfig["size"], providerConfig["vquality"] = screen.Size, screen.Resolution
		providerConfig["videoSeconds"], providerConfig["videoGenerateAudio"] = strconv.Itoa(config.Seconds), strconv.FormatBool(config.GenerateAudio)
		if config.Model.LogicalModelID != "" && screen.Size == "" && screen.Resolution != "" {
			options := capabilityOptionsFromConfig("video", providerConfig, nil)
			screen.apply(options)
			input["capabilityOptions"] = options
		}
		metadata["videoEditOperation"] = config.Operation
	}
	refs := []any{}
	add := func(id, role string) error {
		if id == "" {
			return nil
		}
		resource, err := repo.ResourceForUser(userID, id)
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		if err != nil || resource.Kind != "image" || resource.Status != model.ResourceStatusReady {
			return BadAuthRequest("参考图片不可用")
		}
		refs = append(refs, map[string]any{"id": id, "name": id, "type": resource.MimeType, "mimeType": resource.MimeType, "storageKey": "resource:" + id, "bytes": resource.Size, "width": resource.Width, "height": resource.Height, "role": role})
		return nil
	}
	textVideo := kind == "video" && config.Operation == "text_to_video"
	if !textVideo {
		for _, id := range config.ReferenceResourceIDs {
			if err := add(id, "reference_image"); err != nil {
				return nil, err
			}
		}
	}
	for _, frame := range []struct{ id, role, key string }{{config.FirstFrameResourceID, "first_frame", "videoStartFrameNodeId"}, {config.LastFrameResourceID, "last_frame", "videoEndFrameNodeId"}} {
		if err := add(frame.id, frame.role); err != nil {
			return nil, err
		}
		if frame.id != "" {
			metadata[frame.key] = frame.id
		}
	}
	if group != nil {
		metadata["dramaShotId"] = group.row.ShotID
		input["prompt"], input["referenceImages"] = config.Prompt, refs
		if config.Operation == "reference_to_video" && len(config.ReferenceResourceIDs) > 0 {
			bindings := make([]dramaReferenceBinding, len(config.ReferenceResourceIDs))
			for index, id := range config.ReferenceResourceIDs {
				bindings[index] = dramaReferenceBinding{Label: fmt.Sprintf("参考图%d", index+1), MediaID: id}
			}
			metadata[dramaReferenceBindingsKey] = bindings
		}
		if len(group.audios) > 0 {
			input["referenceAudios"] = group.audios
		}
		return input, nil
	}
	promptConfig := config
	if kind == "video" && config.visualDirection != "" {
		promptConfig.Prompt = stripDramaVisualDirection(config.Prompt)
	}
	var prompt string
	var err error
	if textVideo {
		prompt, err = compileDramaShotTextVideoPrompt(repo, shot.ProjectID, promptConfig)
	} else {
		prompt, err = compileDramaShotReferencePrompt(promptConfig)
	}
	if err != nil {
		return nil, err
	}
	if kind == "image" {
		instructions, err := dramaShotReferenceSubjectInstructions(repo, shot.ProjectID, config)
		if err != nil {
			return nil, err
		}
		if instructions != "" {
			prompt = instructions + "\n\n" + prompt
		}
	}
	var audios []any
	if kind == "video" {
		if cameraVersion == dramaShotCameraPromptVersion {
			prompt = production.ShotVideoCameraPrompt(prompt, shot.ShotSize, shot.Camera, config.CameraIntent)
		}
		if textVideo {
			config.ReferenceResourceIDs = nil
		}
		instructions, references, err := s.dramaShotVideoAssetInstructions(repo, userID, shot, config)
		if err != nil {
			return nil, err
		}
		if instructions != "" {
			prompt = instructions + "\n\n" + prompt
		}
		audios = references
		// Tasks already in flight were fingerprinted before camera intent compilation.
		if cameraVersion == 0 {
			if rule := production.CameraPresetRule(shot.Camera); rule != "" {
				prompt += "\n运镜要求：" + rule
			}
		}
	}
	if config.visualDirection != "" {
		direction := config.visualDirection
		if kind == "video" {
			profile, _ := s.dramaVideoProfileFor(repo, config.Model)
			reserved := 0
			if prompt != "" {
				reserved = utf8.RuneCountInString(prompt) + 2
			}
			direction = dramaVideoVisualDirection(direction, profile.PromptMaxChars, reserved)
		}
		prompt = withDramaVisualDirection(prompt, direction)
		metadata["dramaShotVisualDirection"] = true
	}
	input["prompt"], input["referenceImages"] = prompt, refs
	if len(audios) > 0 {
		input["referenceAudios"] = audios
	}
	return input, nil
}

// BuildCreate is a local protocol translation, not an upstream request. This
// catches providers that reject a last frame or frame/reference combinations
// before admission; it uses placeholders rather than reading media or signing URLs.
func (s *Service) validateDramaShotMediaFrameProtocol(input map[string]any) error {
	encoded, _ := json.Marshal(input)
	var generation canvasGenerationInput
	if err := json.Unmarshal(encoded, &generation); err != nil {
		return err
	}
	if metadataString(generation.Metadata, "videoStartFrameNodeId") == "" && metadataString(generation.Metadata, "videoEndFrameNodeId") == "" {
		return nil
	}
	release, err := selectModelRelease(s.protocolRegistry(), generation.Config.InterfaceType, stringValue(inputConfigValue(input, "protocolRelease")))
	if err != nil {
		return err
	}
	adapter, ok := release.Registry.Resolve(generation.Config.InterfaceType)
	if !ok {
		return BadAuthRequest("当前视频模型未提供可验证的首尾帧协议")
	}
	for index := range generation.ReferenceImages {
		generation.ReferenceImages[index].URL = fmt.Sprintf("https://shot-media.invalid/image/%d.png", index)
	}
	generation.Config.Model = firstNonEmpty(strings.TrimPrefix(strings.TrimSpace(generation.Config.ProviderModelKey), "models/"), generation.Config.Model)
	request := protocolRequestFromInput(generation)
	spec, err := adapter.BuildCreate(context.Background(), protocol.RequestContext{BaseURL: generation.Config.BaseURL, Request: request})
	if err != nil {
		return err
	}
	encodedSpec, _ := json.Marshal(spec)
	for index, image := range request.Images {
		if image.Role != "first_frame" && image.Role != "last_frame" {
			continue
		}
		// A successful translation that discards the image or treats it exactly
		// like an ordinary reference has not implemented frame semantics.
		if !strings.Contains(string(encodedSpec), image.URL) {
			return BadAuthRequest("当前模型协议不支持所选首尾帧组合")
		}
		probe := request
		probe.Images = append([]protocol.MediaReference{}, request.Images...)
		probe.Images[index].Role = "reference_image"
		probe.Inputs = append([]protocol.MediaReference{}, probe.Images...)
		changed, probeErr := adapter.BuildCreate(context.Background(), protocol.RequestContext{BaseURL: generation.Config.BaseURL, Request: probe})
		if probeErr == nil && dramaShotMediaDigest(changed) == dramaShotMediaDigest(spec) {
			return BadAuthRequest("当前模型协议未声明所选首帧或尾帧能力")
		}
	}
	return nil
}

func dramaShotMediaTaskTerminal(status model.TaskStatus) bool {
	return status == model.TaskStatusSucceeded || status == model.TaskStatusFailed || status == model.TaskStatusCancelled
}

func dramaShotMediaError(err error) error {
	if errors.Is(err, repository.ErrDramaShotMediaChanged) {
		return dramaGuideConflict(err.Error())
	}
	return err
}
