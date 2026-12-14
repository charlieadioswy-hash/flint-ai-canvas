package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"

	"gorm.io/gorm"
)

// 用户操作只写自己负责的列：业务意图（文本、锁定、审阅）和把槽位重置为待生成。
// 调度循环的结果写入带状态条件，因此两边并发时以用户最新意图为准。

func (s *Service) UpdateDramaSettings(userID string, projectID string, req UpdateDramaSettingsRequest) (DramaSummary, error) {
	if req.GuideConversationID != nil {
		return DramaSummary{}, dramaAgentRetired()
	}
	if req.Generation != nil {
		return s.updateDramaGenerationSettings(userID, projectID, req)
	}
	_, productionRow, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return DramaSummary{}, err
	}
	fields := map[string]any{}
	if req.ExpectedRevision != nil && productionRow.Revision != *req.ExpectedRevision {
		return DramaSummary{}, dramaSettingsConflict()
	}
	if req.Settings != nil {
		next, err := s.prepareDramaSettings(userID, productionRow, *req.Settings)
		if err != nil {
			return DramaSummary{}, err
		}
		fields["settings_json"] = encodeDramaSettings(next)
	}
	if req.BudgetMicrocredits != nil {
		budget := *req.BudgetMicrocredits
		if budget < 0 {
			return DramaSummary{}, BadAuthRequest("预算不能为负数")
		}
		fields["budget_microcredits"] = budget
		if productionRow.PauseReason == dramaBudgetPauseReason {
			spent, err := s.dramaTotalSpent(productionRow)
			if err != nil {
				return DramaSummary{}, err
			}
			if budget == 0 || spent < budget {
				fields["pause_reason"] = ""
			}
		}
	}
	if len(fields) > 0 {
		err := s.repo.Transaction(func(tx *repository.Repository) error {
			current, err := tx.DramaProductionForUpdate(projectID)
			if err != nil {
				return err
			}
			if req.Settings != nil && req.ExpectedRevision != nil && *req.ExpectedRevision != current.Revision {
				return repository.ErrDramaGuideChanged
			}
			if req.BudgetMicrocredits != nil && *req.BudgetMicrocredits != current.BudgetMicrocredits {
				if err := tx.ClearDramaAssetExtractionWait(projectID, dramaBudgetPauseReason); err != nil {
					return err
				}
			}
			if dramaGuideActive(current) {
				if req.ExpectedRevision != nil && *req.ExpectedRevision != current.Revision || req.Settings != nil && req.ExpectedRevision == nil {
					return repository.ErrDramaGuideChanged
				}
				if req.Settings != nil {
					if current.GuideStep != model.DramaGuideConfiguring {
						return repository.ErrDramaGuideChanged
					}
					active, err := tx.DramaTextJobsActive(projectID)
					if err != nil {
						return err
					}
					if active {
						return dramaGuideConflict("文字任务正在进行，请稍候再修改")
					}
				}
				return tx.UpdateDramaGuideIf(projectID, current.Revision, current.GuideStep, fields)
			}
			if req.Settings != nil {
				if err := finalizeDramaInitialSettings(tx, current, parseDramaSettings(fields["settings_json"].(string)), fields); err != nil {
					return err
				}
				if req.ExpectedRevision != nil {
					return tx.UpdateDramaGuideIf(projectID, current.Revision, current.GuideStep, fields)
				}
			}
			return tx.UpdateDramaProduction(projectID, fields)
		})
		if err != nil {
			return DramaSummary{}, dramaGuideError(err)
		}
	}
	return s.DramaSummary(userID, projectID)
}

func dramaSettingsConflict() error {
	return &AppError{Status: 409, Code: 409, Reason: "drama_settings_revision_conflict", Message: "作品设置已变化，请重新读取后再保存"}
}

func (s *Service) prepareDramaSettings(userID string, row *model.DramaProduction, settings DramaSettings) (DramaSettings, error) {
	if err := settings.ValidateStylePrompt(); err != nil {
		return DramaSettings{}, BadAuthRequest(err.Error())
	}
	if err := settings.validateDramaType(); err != nil {
		return DramaSettings{}, err
	}
	if err := settings.Storyboard.ValidateDirector(); err != nil {
		return DramaSettings{}, BadAuthRequest(err.Error())
	}
	if dramaGuideActive(row) && row.GuideStep != model.DramaGuideConfiguring {
		return DramaSettings{}, BadAuthRequest("请在开始改编前确认制作方案；当前引导只允许调整文字成果")
	}
	if err := settings.validateBatchOptions(); err != nil {
		return DramaSettings{}, err
	}
	current, next := parseDramaSettings(row.SettingsJSON), settings.normalized()
	if row.GuideStep != model.DramaGuideConfiguring && next.DramaType != current.DramaType {
		return next, BadAuthRequest("剧集创建后不能修改类型")
	}
	if err := preserveDramaStyleSelection(&next, current); err != nil {
		return next, err
	}
	if dramaGuideActive(row) {
		next.MediaMode = DramaMediaManual
	}
	if next.SoundMode == "" {
		next.SoundMode = current.SoundMode
	}
	if next.NovelDialogueMode != production.NovelDialogueVerbatim && next.NovelDialogueMode != production.NovelDialogueAdapted {
		return next, BadAuthRequest("小说对白模式仅支持原文摘句或有出处的口语化改编")
	}
	if err := next.TextThinking.validate(); err != nil {
		return next, err
	}
	if !production.ValidAspectRatio(next.AspectRatio) {
		return next, BadAuthRequest("不支持的画幅：" + next.AspectRatio)
	}
	if problem := production.ValidateAssetPrompts(next.Assets); problem != "" {
		return next, BadAuthRequest(problem)
	}
	if err := s.validateDramaSkills(userID, next); err != nil {
		return next, err
	}
	if err := s.validateDramaModelOverrides(userID, next.Models); err != nil {
		return next, err
	}
	if row.Stage != model.DramaStageBible && next.AspectRatio != current.AspectRatio {
		return next, BadAuthRequest("制作开始后不能修改画幅")
	}
	if next.EpisodeMode != current.EpisodeMode || next.ChaptersPerEpisode != current.ChaptersPerEpisode {
		if row.PlanDone && row.GuideStep != model.DramaGuideConfiguring {
			return next, BadAuthRequest("已完成分集，不能再修改分集方式；之后可在制作台逐集追加新的一集")
		}
		if next.EpisodeMode == "" {
			next.EpisodeMode, next.ChaptersPerEpisode = current.EpisodeMode, current.ChaptersPerEpisode
		}
	}
	models, err := s.resolveDramaModels(userID, next)
	if err != nil {
		return next, err
	}
	if err := s.validateDramaImageSettings(models, next.Assets); err != nil {
		return next, err
	}
	next.Models = models
	return next, s.validateDramaVideoSettings(next)
}

func (s *Service) SetDramaRunning(userID string, projectID string, running bool) (DramaSummary, error) {
	_, productionRow, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return DramaSummary{}, err
	}
	if running && productionRow.GuideStep == model.DramaGuideConfiguring {
		return DramaSummary{}, BadAuthRequest("请先确认制作方案，再开始改编")
	}
	if running {
		if err := s.resumeDrama(productionRow); err != nil {
			return DramaSummary{}, err
		}
	} else if productionRow.Status == model.DramaStatusRunning {
		if err := s.repo.UpdateDramaProduction(productionRow.ProjectID, map[string]any{"status": model.DramaStatusPaused}); err != nil {
			return DramaSummary{}, err
		}
	}
	s.wakeDramaScheduler()
	return s.DramaSummary(userID, projectID)
}

func (s *Service) prepareDramaResume(productionRow *model.DramaProduction) (DramaSettings, map[string]any, error) {
	settings := parseDramaSettings(productionRow.SettingsJSON)
	models, err := s.resolveDramaModels(productionRow.UserID, settings)
	if err != nil {
		return settings, nil, err
	}
	if missing := missingDramaCapabilities(models); len(missing) > 0 {
		return settings, nil, BadAuthRequest("还没有可用的" + strings.Join(missing, "、") + "模型")
	}
	if exhausted, err := s.dramaBudgetExhausted(productionRow); err != nil {
		return settings, nil, err
	} else if exhausted {
		return settings, nil, BadAuthRequest("已达到预算上限（含画布精修花费），请先提高预算")
	}
	settings.Models = models
	// 开工后草稿表单不再使用，清掉避免长期保存第二份原文。
	fields := map[string]any{"status": model.DramaStatusRunning, "pause_reason": "", "settings_json": encodeDramaSettings(settings), "draft_json": ""}
	if productionRow.Status == model.DramaStatusCompleted {
		fields["stage"] = model.DramaStageProduce
	}
	return settings, fields, nil
}

// resumeDrama 校验模型与预算后把制作切回运行；“继续制作”和所有显式生成请求共用这一入口。
func (s *Service) resumeDrama(productionRow *model.DramaProduction) error {
	settings, fields, err := s.prepareDramaResume(productionRow)
	if err != nil {
		return err
	}
	if err := s.repo.Transaction(func(tx *repository.Repository) error {
		current, err := tx.DramaProductionForUpdate(productionRow.ProjectID)
		if err != nil {
			return err
		}
		if current.SettingsJSON != productionRow.SettingsJSON || current.GuideStep != productionRow.GuideStep {
			return repository.ErrDramaGuideChanged
		}
		if current.Status == model.DramaStatusDraft && current.GuideStep == "" && current.PlanDone && settings.EpisodeMode == DramaEpisodeModeChapter {
			project, err := tx.ProjectForUser(current.UserID, current.ProjectID)
			if err != nil {
				return err
			}
			if _, err := syncDramaEpisodeCatalog(tx, project, current, model.DramaEpisodeQueued); err != nil {
				return err
			}
		}
		if err := finalizeDramaInitialSettings(tx, current, settings, fields); err != nil {
			return err
		}
		return tx.UpdateDramaProduction(productionRow.ProjectID, fields)
	}); err != nil {
		return dramaGuideError(err)
	}
	productionRow.Status, productionRow.PauseReason = model.DramaStatusRunning, ""
	return nil
}

// reopenDrama 在用户修改已完成内容后让调度循环重新接手；只改内容不代表要开始花钱，暂停中的制作保持暂停。
func (s *Service) reopenDrama(productionRow *model.DramaProduction) error {
	if productionRow.Status == model.DramaStatusCompleted {
		if err := s.repo.UpdateDramaProduction(productionRow.ProjectID, map[string]any{"status": model.DramaStatusRunning, "stage": model.DramaStageProduce}); err != nil {
			return err
		}
	}
	s.wakeDramaScheduler()
	return nil
}

// requestDramaWork 用于用户显式要求产出的操作（重新改编、生成、重试、放行、确认）：
// 暂停或已完成的制作直接恢复运行，否则请求只会写进状态而没有调度循环接手。
func (s *Service) requestDramaWork(productionRow *model.DramaProduction) error {
	if productionRow.Status == model.DramaStatusPaused || productionRow.Status == model.DramaStatusCompleted {
		if err := s.resumeDrama(productionRow); err != nil {
			return err
		}
	}
	s.wakeDramaScheduler()
	return nil
}

var dramaStageOrder = map[string]int{model.DramaEpisodeDraft: -1, model.DramaEpisodeQueued: 0, model.DramaEpisodeScript: 1, model.DramaEpisodePrompts: 2, model.DramaEpisodeReview: 3, model.DramaEpisodeVideo: 4, model.DramaEpisodeRender: 5, model.DramaEpisodeDone: 6}

// episodeRewind 累积一次用户操作对多集的影响，最后统一写回并递增各集版本。
type episodeRewind struct {
	s        *Service
	project  string
	episodes map[string]*model.DramaEpisode
	targets  map[string]string
}

func (s *Service) newEpisodeRewind(projectID string) *episodeRewind {
	return &episodeRewind{s: s, project: projectID, episodes: map[string]*model.DramaEpisode{}, targets: map[string]string{}}
}

func (e *episodeRewind) to(episodeID string, stage string) error {
	if _, ok := e.episodes[episodeID]; !ok {
		episode, err := e.s.repo.DramaEpisode(e.project, episodeID)
		if err != nil {
			return err
		}
		e.episodes[episodeID] = episode
	}
	if current, ok := e.targets[episodeID]; !ok || dramaStageOrder[stage] < dramaStageOrder[current] {
		e.targets[episodeID] = stage
	}
	return nil
}

// commit 把集阶段回退到受影响的最早阶段；已有成片保留但标记过期。
func (e *episodeRewind) commit() error {
	for id, episode := range e.episodes {
		target := e.targets[id]
		fields := map[string]any{"error": ""}
		if dramaStageOrder[episode.Stage] > dramaStageOrder[target] {
			fields["stage"] = target
		}
		if episode.FinalResourceID != "" {
			fields["final_stale"] = true
		}
		if err := e.s.repo.UpdateDramaEpisodeUser(id, fields); err != nil {
			return err
		}
	}
	return nil
}

type ApproveDramaEpisodeRequest struct {
	UseExistingPrompts bool   `json:"useExistingPrompts"`
	Revision           *int64 `json:"revision"`
}

func (s *Service) ApproveDramaEpisode(userID, projectID, episodeID string, req ApproveDramaEpisodeRequest) (DramaEpisodeDetail, error) {
	project, p, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return DramaEpisodeDetail{}, err
	}
	if err := requireDramaGuideComplete(p); err != nil {
		return DramaEpisodeDetail{}, err
	}
	episode, err := s.repo.DramaEpisode(project.ID, episodeID)
	if err != nil {
		return DramaEpisodeDetail{}, err
	}
	if req.UseExistingPrompts {
		if req.Revision == nil || *req.Revision < 0 {
			return DramaEpisodeDetail{}, BadAuthRequest("需要本集当前版本")
		}
		if !episode.RewriteReviewRequired {
			return DramaEpisodeDetail{}, BadAuthRequest("本集当前无需处理重写失败")
		}
	}
	settings := parseDramaSettings(p.SettingsJSON)
	if episode.RewriteReviewRequired {
		if err := s.approveEpisodeRewrite(episode, req); err != nil {
			return DramaEpisodeDetail{}, err
		}
		s.wakeDramaScheduler()
		return s.DramaEpisodeDetail(userID, projectID, episodeID)
	} else if settings.ReviewMode == DramaReviewSample {
		if episode.Number != 1 || episode.Stage != model.DramaEpisodeDone || episode.FinalResourceID == "" || episode.FinalStale {
			return DramaEpisodeDetail{}, BadAuthRequest("样片完成后才能确认样片")
		}
		if err := s.repo.UpdateDramaProduction(project.ID, map[string]any{"sample_approved": true}); err != nil {
			return DramaEpisodeDetail{}, err
		}
	} else {
		if settings.ReviewMode != DramaReviewEvery || episode.Stage != model.DramaEpisodeReview || episode.Approved {
			return DramaEpisodeDetail{}, BadAuthRequest("本集当前不在等待审阅")
		}
		segments, err := s.repo.DramaSegments(episode.ID)
		if err != nil {
			return DramaEpisodeDetail{}, err
		}
		if len(segments) == 0 {
			return DramaEpisodeDetail{}, BadAuthRequest("尚无视频提示词")
		}
		for _, seg := range segments {
			if !dramaPromptReady(seg) {
				return DramaEpisodeDetail{}, BadAuthRequest("所有剧情段视频提示词就绪后才能确认")
			}
		}
		if err := s.repo.UpdateDramaEpisodeUser(episode.ID, map[string]any{"approved": true, "stage": model.DramaEpisodeVideo, "video_requests_only": false}); err != nil {
			return DramaEpisodeDetail{}, err
		}
	}
	if err := s.requestDramaWork(p); err != nil {
		return DramaEpisodeDetail{}, err
	}
	return s.DramaEpisodeDetail(userID, projectID, episodeID)
}

// RescriptDramaEpisode 重新改编一集；旧镜头的产物版本保留在版本库中。
func (s *Service) RescriptDramaEpisode(userID string, projectID string, episodeID string) (DramaEpisodeDetail, error) {
	return s.rescriptDramaEpisode(userID, projectID, episodeID, false)
}

func (s *Service) PreviewDramaEpisodeStoryboard(userID, projectID, episodeID string) (DramaEpisodeDetail, error) {
	return s.rescriptDramaEpisode(userID, projectID, episodeID, true)
}

func (s *Service) rescriptDramaEpisode(userID, projectID, episodeID string, preview bool) (DramaEpisodeDetail, error) {
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return DramaEpisodeDetail{}, err
	}
	release, err := s.lockDramaSchedule(projectID)
	if err != nil {
		return DramaEpisodeDetail{}, err
	}
	defer release()
	productionRow, err := s.repo.DramaProduction(projectID)
	if err != nil {
		return DramaEpisodeDetail{}, err
	}
	if dramaStoryboardConfigurationPending(productionRow) {
		return DramaEpisodeDetail{}, BadAuthRequest("制作配置或本集初次资产提取尚未完成")
	}
	episode, err := s.repo.DramaEpisode(project.ID, episodeID)
	if err != nil {
		return DramaEpisodeDetail{}, err
	}
	if episode.RewriteReviewRequired {
		return DramaEpisodeDetail{}, BadAuthRequest("请在本集重写面板重新选择分镜与提示词步骤")
	}
	var resumeFields map[string]any
	if productionRow.Status == model.DramaStatusPaused || productionRow.Status == model.DramaStatusCompleted {
		_, resumeFields, err = s.prepareDramaResume(productionRow)
		if err != nil {
			return DramaEpisodeDetail{}, err
		}
	}
	var expected *int64
	if dramaGuideActive(productionRow) {
		expected = &productionRow.Revision
	}
	if err := s.withDramaStoryboardEdit(projectID, expected, false, func(tx *repository.Repository) error {
		currentProduction, err := tx.DramaProductionForUpdate(projectID)
		if err != nil {
			return err
		}
		if currentProduction.Revision != productionRow.Revision || currentProduction.Status != productionRow.Status || currentProduction.SettingsJSON != productionRow.SettingsJSON || currentProduction.GuideStep != productionRow.GuideStep || currentProduction.BudgetMicrocredits != productionRow.BudgetMicrocredits {
			return repository.ErrDramaGuideChanged
		}
		current, err := tx.DramaEpisode(project.ID, episode.ID)
		if err != nil {
			return err
		}
		var source dramaStoryboardSource
		if current.Stage == model.DramaEpisodeDraft || preview || current.SourceWindowsJSON != "" || production.NormalizeSourceFormat(current.SourceFormat) == production.SourceStoryboard {
			source, err = validateDramaEpisodeStoryboardSource(tx, project.ID, current)
			if err != nil {
				return err
			}
		}
		if err := deferUnstartedDramaStoryboards(tx, currentProduction, episodeID); err != nil {
			return err
		}
		if preview && current.ShotCount > 0 {
			if err := queueDramaStoryboardDraft(tx, currentProduction, current, source); err != nil {
				return err
			}
		} else {
			if err := resetDramaEpisodeStoryboard(tx, current); err != nil {
				return err
			}
		}
		if resumeFields != nil {
			if dramaGuideActive(currentProduction) {
				return tx.UpdateDramaGuideDraftFields(projectID, resumeFields)
			}
			return tx.UpdateDramaProduction(projectID, resumeFields)
		}
		return nil
	}); err != nil {
		return DramaEpisodeDetail{}, err
	}
	s.wakeDramaScheduler()
	return s.DramaEpisodeDetail(userID, projectID, episodeID)
}

type SaveDramaFinalRequest struct {
	ResourceID string `json:"resourceId"`
	Revision   *int64 `json:"revision"`
}

func (s *Service) SaveDramaFinal(userID, projectID, episodeID string, req SaveDramaFinalRequest) (model.DramaEpisode, error) {
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return model.DramaEpisode{}, err
	}
	if req.Revision == nil || *req.Revision < 0 || strings.TrimSpace(req.ResourceID) == "" {
		return model.DramaEpisode{}, BadAuthRequest("需要本集版本与已上传的成片资源")
	}
	var saved model.DramaEpisode
	err = s.repo.Transaction(func(repo *repository.Repository) error {
		episode, err := repo.DramaEpisode(project.ID, episodeID)
		if err != nil {
			return err
		}
		if episode.Stage == model.DramaEpisodeDone && !episode.FinalStale && episode.Revision-1 == *req.Revision && episode.FinalResourceID == req.ResourceID {
			saved = *episode
			return nil
		}
		if episode.Revision != *req.Revision {
			return NewAppError(409, "本集已修改，请刷新后重新导出")
		}
		if episode.Stage != model.DramaEpisodeRender && episode.Stage != model.DramaEpisodeDone {
			return BadAuthRequest("本集视频就绪后可保存成片，当前剪辑可下载到本机")
		}
		resource, err := repo.ResourceForUser(userID, req.ResourceID)
		if err != nil {
			return err
		}
		if resource.Kind != "video" || resource.Status != model.ResourceStatusReady || resource.MimeType != "video/mp4" || resource.DurationMs <= 0 {
			return BadAuthRequest("成片必须是已就绪且带时长的 MP4 视频")
		}
		applied, err := repo.UpdateDramaEpisodeIfRevision(episode.ID, episode.Revision, map[string]any{
			"stage": model.DramaEpisodeDone, "final_resource_id": resource.ID, "duration_ms": resource.DurationMs,
			"subtitle_srt": "", "final_stale": false, "error": "", "revision": episode.Revision + 1,
		})
		if err != nil {
			return err
		}
		if !applied {
			return NewAppError(409, "本集已修改，请刷新后重新导出")
		}
		if err := repo.CreateDramaTake(&model.DramaTake{ID: newID(), ProjectID: project.ID, OwnerID: episode.ID, Kind: "final", ResourceID: resource.ID, DurationMs: resource.DurationMs, CreatedAt: time.Now()}); err != nil {
			return err
		}
		updated, err := repo.DramaEpisode(project.ID, episode.ID)
		if err == nil {
			saved = *updated
		}
		return err
	})
	if err == nil {
		s.wakeDramaScheduler()
	}
	return saved, err
}

type dramaRenderRevision struct {
	Revision                int64  `json:"revision"`
	Incomplete              bool   `json:"incomplete,omitempty"`
	PreviousFinalResourceID string `json:"previousFinalResourceId,omitempty"`
}

type dramaComposePayload struct {
	dramaRenderRevision
	Timeline renderProject `json:"timeline"`
	Source   string        `json:"source,omitempty"`
}

func checkDramaCompositionTextJobs(repo *repository.Repository, p *model.DramaProduction, episodeID string, jobs []model.DramaJob) error {
	if !dramaCompositionWaitsForText(p) {
		return nil
	}
	if jobs == nil {
		var err error
		jobs, err = repo.DramaJobsByStatus(p.ProjectID, model.DramaJobQueued, model.DramaJobRunning)
		if err != nil {
			return err
		}
	}
	for _, job := range jobs {
		changing, err := dramaEpisodeHasChangingText(job, episodeID)
		if err != nil {
			return err
		}
		if changing {
			return dramaGuideConflict("本集相关文字任务正在进行，请完成后再合成")
		}
	}
	return nil
}

// ComposeDramaEpisode 合成已选镜头，或在段视频模式下合成现有段视频。
func (s *Service) ComposeDramaEpisode(userID, projectID, episodeID string) (DramaEpisodeDetail, error) {
	if _, _, err := s.dramaForUser(userID, projectID); err != nil {
		return DramaEpisodeDetail{}, err
	}
	release, err := s.lockDramaSchedule(projectID)
	if err != nil {
		return DramaEpisodeDetail{}, err
	}
	defer release()
	err = s.repo.Transaction(func(tx *repository.Repository) error {
		productionRow, err := tx.DramaProductionForUpdate(projectID)
		if err != nil {
			return err
		}
		episode, err := tx.DramaEpisode(projectID, episodeID)
		if err != nil {
			return dramaLookupError(err)
		}
		if err := checkDramaCompositionTextJobs(tx, productionRow, episodeID, nil); err != nil {
			return err
		}
		aspect := dramaEpisodeSettings(parseDramaSettings(productionRow.SettingsJSON), *episode).AspectRatio
		videos, err := dramaEpisodeVideoTimeline(tx, userID, projectID, episodeID, aspect, true)
		if err != nil {
			return BadAuthRequest(err.Error())
		}
		incomplete := videos.Ready < videos.Total
		revision := dramaRenderRevision{Revision: episode.Revision, Incomplete: incomplete}
		if incomplete && episode.FinalStale {
			revision.PreviousFinalResourceID = episode.FinalResourceID
		}
		payload, err := json.Marshal(dramaComposePayload{revision, videos.Timeline, videos.Source})
		if err != nil {
			return err
		}
		job := model.DramaJob{ID: newID(), ProjectID: projectID, EpisodeID: episodeID, Kind: model.DramaJobCompose, Status: model.DramaJobQueued,
			Label: fmt.Sprintf("第 %d 集 合成成片（%d/%d）", episode.Number, len(videos.Timeline.Clips), videos.Total), Priority: episodePriority(dramaRankRender, episode.Number), PayloadJSON: string(payload)}
		return tx.QueueDramaComposition(&job, episode.Revision, !incomplete)
	})
	if errors.Is(err, repository.ErrDramaJobChanged) {
		return DramaEpisodeDetail{}, NewAppError(409, "本集已有合成任务或内容已修改，请刷新后重试")
	}
	if err != nil {
		return DramaEpisodeDetail{}, err
	}
	s.wakeDramaScheduler()
	return s.DramaEpisodeDetail(userID, projectID, episodeID)
}

// UpdateDramaShot 修改镜头名称或内容，并只把受影响的下游槽位标为过期。
func (s *Service) UpdateDramaShot(userID, projectID, shotID string, req UpdateDramaShotRequest) (model.DramaShot, error) {
	plan, err := s.prepareDramaShotUpdate(userID, projectID, shotID, req)
	if err != nil {
		return model.DramaShot{}, err
	}
	if len(plan.Fields) == 0 {
		if req.ExpectedRevision != nil || dramaGuideActive(plan.Production) {
			if err := s.withDramaTextEdit(projectID, req.ExpectedRevision, false, func(*repository.Repository) error { return nil }); err != nil {
				return model.DramaShot{}, err
			}
		}
		return plan.Shot, nil
	}
	if name, ok := plan.Fields["name"].(string); ok && len(plan.Fields) == 1 {
		err := s.withDramaTextEdit(projectID, req.ExpectedRevision, false, func(tx *repository.Repository) error {
			return tx.RenameDramaShot(projectID, plan.Shot.ID, name)
		})
		return plan.Shot, err
	}
	rows, err := s.repo.DramaSegments(plan.Shot.EpisodeID)
	if err != nil {
		return model.DramaShot{}, err
	}
	var segment *model.DramaSegment
	for i := range rows {
		if rows[i].SegmentIndex == plan.Shot.SegmentIndex {
			segment = &rows[i]
			break
		}
	}
	if segment == nil {
		return model.DramaShot{}, dramaSegmentChangedError()
	}
	detail, err := s.DramaEpisodeDetail(userID, projectID, plan.Shot.EpisodeID)
	if err != nil {
		return model.DramaShot{}, err
	}
	duplicates, maxChars, headerChars := 0, 0, 0
	for _, row := range detail.Shots {
		if row.SegmentIndex == plan.Shot.SegmentIndex && row.Dialogue == plan.Before.Dialogue {
			duplicates++
		}
	}
	for _, row := range detail.Segments {
		if row.ID == segment.ID {
			maxChars, headerChars = row.Request.PromptMaxChars, utf8.RuneCountInString(row.Request.Header)+2
		}
	}
	promptFields := dramaShotPromptEdit(*segment, plan.Before, plan.Fields, duplicates, maxChars, headerChars)
	if next, ok := promptFields["video_prompt_override"].(string); ok && dramaSegmentPromptHasReferences(next) {
		var snapshot dramaSegmentReferenceLabels
		_ = json.Unmarshal([]byte(segment.ReferenceLabelsJSON), &snapshot)
		if labels := snapshot[dramaSegmentOverrideLabelKey(segment.VideoPromptOverride)]; labels != nil {
			delete(snapshot, dramaSegmentOverrideLabelKey(segment.VideoPromptOverride))
			snapshot[dramaSegmentOverrideLabelKey(next)] = labels
			encoded, err := json.Marshal(snapshot)
			if err != nil {
				return model.DramaShot{}, err
			}
			promptFields["reference_labels_json"] = string(encoded)
		}
	}
	if next, ok := promptFields["video_prompt"].(string); ok && dramaSegmentPromptHasReferences(next) {
		var snapshot dramaSegmentReferenceLabels
		_ = json.Unmarshal([]byte(segment.ReferenceLabelsJSON), &snapshot)
		if labels := snapshot[dramaShotMediaDigest(segment.VideoPrompt)]; labels != nil {
			delete(snapshot, dramaShotMediaDigest(segment.VideoPrompt))
			snapshot[dramaShotMediaDigest(next)] = labels
			encoded, err := json.Marshal(snapshot)
			if err != nil {
				return model.DramaShot{}, err
			}
			promptFields["reference_labels_json"] = string(encoded)
		}
	}
	if err := s.withDramaTextEdit(projectID, req.ExpectedRevision, false, func(tx *repository.Repository) error {
		if next, ok := plan.Fields["duration_ms"].(int64); ok && plan.Before.StoryIndex > 0 {
			shots, err := tx.DramaShots(plan.Before.EpisodeID)
			if err != nil {
				return err
			}
			if err := checkDramaStoryEdit(shots, plan.Before.StoryIndex, next-plan.Before.DurationMs); err != nil {
				return err
			}
		}
		return tx.UpdateDramaShotScript(plan.Before, plan.Fields, *segment, promptFields)
	}); err != nil {
		if errors.Is(err, repository.ErrDramaSegmentChanged) {
			return model.DramaShot{}, dramaSegmentChangedError()
		}
		return model.DramaShot{}, err
	}
	return plan.Shot, s.reopenDrama(plan.Production)
}

type dramaShotUpdatePlan struct {
	Before     model.DramaShot
	Shot       model.DramaShot
	Production *model.DramaProduction
	Fields     map[string]any
}

// 人工保存和助手审批预览共用业务校验；此阶段不写库，也不唤醒制作调度。
func (s *Service) prepareDramaShotUpdate(userID, projectID, shotID string, req UpdateDramaShotRequest) (*dramaShotUpdatePlan, error) {
	project, p, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return nil, err
	}
	shot, err := s.repo.DramaShot(project.ID, shotID)
	if err != nil {
		return nil, err
	}
	before := *shot
	fields := map[string]any{}
	for _, f := range []struct {
		column string
		target *string
		value  *string
		limit  int
	}{
		{"speaker", &shot.Speaker, req.Speaker, 60}, {"dialogue", &shot.Dialogue, req.Dialogue, dramaMaxDialogueRunes}, {"action", &shot.Action, req.Action, 1000},
		{"shot_size", &shot.ShotSize, req.ShotSize, 30}, {"image_prompt", &shot.ImagePrompt, req.ImagePrompt, 2000}, {"camera", &shot.Camera, req.Camera, 60}, {"video_prompt", &shot.VideoPrompt, req.VideoPrompt, 2000},
	} {
		if f.value == nil {
			continue
		}
		value := strings.TrimSpace(*f.value)
		if utf8.RuneCountInString(value) > f.limit {
			return nil, BadAuthRequest("镜头内容过长")
		}
		if value != *f.target {
			*f.target = value
			fields[f.column] = value
		}
	}
	if req.Transition != nil {
		value := production.NormalizeTransition(*req.Transition)
		if value != shot.Transition {
			shot.Transition = value
			fields["transition"] = value
		}
	}
	if req.DurationSeconds != nil {
		value := *req.DurationSeconds
		if value < 1 || value > production.MaxStoryboardShotSeconds {
			return nil, BadAuthRequest("镜头时长超出范围")
		}
		duration := int64(value * 1000)
		if duration != shot.DurationMs {
			shot.DurationMs = duration
			fields["duration_ms"] = duration
		}
	}
	if req.Name != nil {
		name := strings.TrimSpace(*req.Name)
		if utf8.RuneCountInString(name) > 120 {
			return nil, BadAuthRequest("镜头名称不能超过 120 个字符")
		}
		if name != shot.Name {
			shot.Name = name
			fields["name"] = name
		}
	}
	return &dramaShotUpdatePlan{Shot: *shot, Before: before, Production: p, Fields: fields}, nil
}

func (s *Service) UpdateDramaCast(userID string, projectID string, castID string, req UpdateDramaCastRequest) (model.DramaCast, error) {
	if req.ImageOptions != nil || (req.ExpectedCastRevision != nil && req.ExpectedRevision != nil) {
		cast, _, err := s.saveDramaCastWorkspace(userID, projectID, castID, req, nil)
		return cast, err
	}
	project, p, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return model.DramaCast{}, err
	}
	cast, err := s.repo.DramaCast(project.ID, castID)
	if err != nil {
		return model.DramaCast{}, dramaLookupError(err)
	}
	if err := validateDramaCastPresetSelection(parseDramaSettings(p.SettingsJSON), cast.ImageStyleID, req.ImageStyleID); err != nil {
		return model.DramaCast{}, err
	}
	fields, err := applyDramaCastImageFields(cast, req.ImagePrompt, req.ImageStyleID, req.ImageStyleName, req.ImageStylePrompt)
	if err != nil {
		return model.DramaCast{}, err
	}
	if req.Category != nil {
		if cast.ParentID != "" {
			return model.DramaCast{}, BadAuthRequest("造型的创作分类由所属角色决定")
		}
		category := strings.TrimSpace(*req.Category)
		if err := validateDramaCastText(category, "创作分类", 32, false); err != nil {
			return model.DramaCast{}, err
		}
		if category != cast.Category {
			fields["category"] = category
		}
	}
	if req.Name != nil {
		name := strings.TrimSpace(*req.Name)
		if name == "" || utf8.RuneCountInString(name) > 60 {
			return model.DramaCast{}, BadAuthRequest("名称需为 1 到 60 字")
		}
		fields["name"] = name
	}
	if req.Aliases != nil {
		aliases := []string{}
		for _, alias := range *req.Aliases {
			if alias = strings.TrimSpace(alias); alias != "" && len(aliases) < 20 {
				aliases = append(aliases, truncateRunes(alias, 40))
			}
		}
		encoded, _ := json.Marshal(aliases)
		fields["aliases_json"] = string(encoded)
	}
	for _, field := range []struct {
		column  string
		value   *string
		current string
		limit   int
	}{{"appearance", req.Appearance, cast.Appearance, 1000}, {"description", req.Description, cast.Description, 1000}, {"voice_instructions", req.VoiceInstructions, cast.VoiceInstructions, 500}} {
		if field.value != nil && *field.value != field.current {
			value := strings.TrimSpace(*field.value)
			if err := validateDramaCastText(value, field.column, field.limit, field.column == "appearance"); err != nil {
				return model.DramaCast{}, err
			}
			fields[field.column] = value
		}
	}
	if req.Locked != nil {
		fields["locked"] = *req.Locked
	}
	if dramaGuideActive(p) && (req.Appearance != nil || req.Description != nil) && cast.ImageStatus != "" && len(fields) > 0 {
		fields["image_status"] = model.DramaMediaStale
	}
	if len(fields) > 0 || req.ExpectedRevision != nil || req.ExpectedCastRevision != nil || dramaGuideActive(p) {
		if err := s.withDramaTextEdit(projectID, req.ExpectedRevision, true, func(tx *repository.Repository) error {
			if req.ExpectedCastRevision != nil {
				current, err := tx.DramaCastForUpdate(project.ID, cast.ID)
				if err != nil {
					return dramaLookupError(err)
				}
				if current.Revision != *req.ExpectedCastRevision {
					return dramaGuideConflict("资产配置已改变，请刷新后重新编辑")
				}
				if len(fields) > 0 && mediaBusyStatus(current.ImageStatus) {
					return dramaGuideConflict("资产图片正在生成或排队，请完成后再修改")
				}
			}
			if len(fields) > 0 {
				if err := tx.UpdateDramaCastFields(cast.ID, fields); err != nil {
					return err
				}
			}
			// The generation UI uses this revision to undo its own unlock if no task was submitted.
			updated, err := tx.DramaCast(project.ID, cast.ID)
			if err != nil {
				return dramaLookupError(err)
			}
			cast = updated
			return nil
		}); err != nil {
			return model.DramaCast{}, err
		}
	}
	return *cast, nil
}

// AddDramaCastLook 为角色新增一套造型：造型是角色的子行，只承载这套造型的名称、外观与默认适用章节；
// 名称、别名与声音沿用所属角色。新造型只保存为草稿，用户单独请求生成后才进入调度。
func (s *Service) AddDramaCastLook(userID, projectID, castID string, req DramaCastLookRequest) (map[string]any, error) {
	project, productionRow, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return nil, err
	}
	if err := requireDramaGuideComplete(productionRow); err != nil {
		return nil, err
	}
	character, err := s.repo.DramaCast(project.ID, castID)
	if err != nil {
		return nil, dramaLookupError(err)
	}
	if character.Kind != "character" || character.ParentID != "" {
		return nil, BadAuthRequest("只能为角色添加造型")
	}
	name := strings.TrimSpace(req.LookName)
	appearance := strings.TrimSpace(req.Appearance)
	if name == "" || utf8.RuneCountInString(name) > 60 {
		return nil, BadAuthRequest("造型名需为 1 到 60 字")
	}
	if production.IsBaseLookName(name) {
		return nil, BadAuthRequest("造型名不能与基础造型重名")
	}
	if err := validateDramaCastText(appearance, "这套造型的外观描述", 1000, true); err != nil {
		return nil, err
	}
	from, to := dramaNormalizeLookRange(req.FromChapter, req.ToChapter)
	look := model.DramaCast{ID: newID(), ProjectID: project.ID, Kind: "character", ParentID: character.ID, LookName: truncateRunes(name, 60), Appearance: truncateRunes(appearance, 1000), LookFromChapter: from, LookToChapter: to, CreatedAt: time.Now(), UpdatedAt: time.Now()}
	look.ImageStatus = model.DramaMediaDraft
	if _, err := applyDramaCastImageFields(&look, req.ImagePrompt, req.ImageStyleID, req.ImageStyleName, req.ImageStylePrompt); err != nil {
		return nil, err
	}
	if err := setNewDramaCastStyleDraft(&look, req.StyleDraft); err != nil {
		return nil, err
	}
	if err := s.withDramaTextEdit(project.ID, req.ExpectedRevision, true, func(tx *repository.Repository) error {
		current, err := tx.DramaProduction(project.ID)
		if err != nil {
			return err
		}
		if err := requireDramaGuideComplete(current); err != nil {
			return err
		}
		settings, err := dramaCastContextSettings(tx, current, req.EpisodeID)
		if err != nil {
			return err
		}
		if err := validateDramaCastPresetSelection(settings, "", req.ImageStyleID); err != nil {
			return err
		}
		character, err := tx.DramaCast(project.ID, castID)
		if err != nil {
			return dramaLookupError(err)
		}
		if character.Kind != "character" || character.ParentID != "" {
			return BadAuthRequest("只能为角色添加造型")
		}
		if req.EpisodeID != "" {
			if _, err := tx.DramaEpisode(project.ID, req.EpisodeID); err != nil {
				return dramaLookupError(err)
			}
		}
		existing, err := tx.DramaCasts(project.ID)
		if err != nil {
			return err
		}
		looks := dramaLooksForCharacter(existing, character.ID)
		if len(looks) >= production.MaxCharacterLooks {
			return BadAuthRequest(fmt.Sprintf("每个角色最多 %d 套造型", production.MaxCharacterLooks))
		}
		look.Name, look.Position = character.Name, character.Position*100+len(looks)+1
		if err := tx.CreateDramaCasts([]model.DramaCast{look}); err != nil {
			return err
		}
		if req.EpisodeID == "" {
			return nil
		}
		return tx.MergeDramaEpisodeAssets(project.ID, []string{req.EpisodeID}, []string{look.ID})
	}); err != nil {
		return nil, err
	}
	return map[string]any{"look": look}, nil
}

// UpdateDramaCastLook 只保存造型设定；外观变化可按请求标记下游视频过期，图片始终由用户单独请求生成。
func (s *Service) UpdateDramaCastLook(userID, projectID, lookID string, req DramaCastLookRequest) (map[string]any, error) {
	if req.ImageOptions != nil || req.ExpectedCastRevision != nil {
		cast, affected, err := s.saveDramaCastWorkspace(userID, projectID, lookID, UpdateDramaCastRequest{EpisodeID: req.EpisodeID, ExpectedRevision: req.ExpectedRevision, ExpectedCastRevision: req.ExpectedCastRevision, ImageOptions: req.ImageOptions, ImagePrompt: req.ImagePrompt, ImageStyleID: req.ImageStyleID, ImageStyleName: req.ImageStyleName, ImageStylePrompt: req.ImageStylePrompt}, &req)
		if err != nil {
			return nil, err
		}
		return map[string]any{"look": cast, "affectedSegments": affected}, nil
	}
	project, p, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return nil, err
	}
	if err := requireDramaGuideComplete(p); err != nil {
		return nil, err
	}
	look, err := s.repo.DramaCast(project.ID, lookID)
	if err != nil {
		return nil, dramaLookupError(err)
	}
	if look.ParentID == "" {
		return nil, BadAuthRequest("只能修改造型")
	}
	if look.ImageStatus == model.DramaMediaQueued || look.ImageStatus == model.DramaMediaRunning {
		return nil, BadAuthRequest("造型正在生成，请完成后再修改")
	}
	if err := validateDramaCastPresetSelection(parseDramaSettings(p.SettingsJSON), look.ImageStyleID, req.ImageStyleID); err != nil {
		return nil, err
	}
	fields, err := applyDramaCastImageFields(look, req.ImagePrompt, req.ImageStyleID, req.ImageStyleName, req.ImageStylePrompt)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(req.LookName) != "" {
		name := strings.TrimSpace(req.LookName)
		if utf8.RuneCountInString(name) > 60 || production.IsBaseLookName(name) {
			return nil, BadAuthRequest("造型名无效")
		}
		fields["look_name"] = name
	}
	if req.Appearance != "" && strings.TrimSpace(req.Appearance) != look.Appearance {
		if err := validateDramaCastText(strings.TrimSpace(req.Appearance), "这套造型的外观描述", 1000, true); err != nil {
			return nil, err
		}
		fields["appearance"] = strings.TrimSpace(req.Appearance)
	}
	if req.FromChapter != nil || req.ToChapter != nil {
		from, to := dramaNormalizeLookRange(req.FromChapter, req.ToChapter)
		fields["look_from_chapter"], fields["look_to_chapter"] = from, to
	}
	if len(fields) == 0 {
		return map[string]any{"look": look}, nil
	}
	// 保存只更新设定；参考图保留到用户明确生成或替换图片。
	if err := s.repo.UpdateDramaCastFields(look.ID, fields); err != nil {
		return nil, err
	}
	affected := 0
	if _, ok := fields["appearance"]; ok && req.RestyleSegments {
		if affected, err = s.restyleDramaCastSegments(project.ID, look.ID); err != nil {
			return nil, err
		}
	}
	updated, err := s.repo.DramaCast(project.ID, lookID)
	if err != nil {
		return nil, dramaLookupError(err)
	}
	s.wakeDramaScheduler()
	return map[string]any{"look": updated, "affectedSegments": affected}, nil
}

// DeleteDramaCastLook 删除一套造型；引用它的镜头回退到角色本体，受影响的剧情段视频过期需重做。
func (s *Service) DeleteDramaCastLook(userID, projectID, lookID string, restyleSegments bool) (map[string]any, error) {
	project, p, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return nil, err
	}
	if err := requireDramaGuideComplete(p); err != nil {
		return nil, err
	}
	look, err := s.repo.DramaCast(project.ID, lookID)
	if err != nil {
		return nil, dramaLookupError(err)
	}
	if look.ParentID == "" {
		return nil, BadAuthRequest("只能删除造型")
	}
	affected := 0
	var beforeDelete func(*repository.Repository) error
	if restyleSegments {
		beforeDelete = func(tx *repository.Repository) error {
			var restyleErr error
			affected, restyleErr = restyleDramaCastWorkspaceSegments(tx, project.ID, look.ID)
			return restyleErr
		}
	}
	if err := s.repo.DeleteDramaCastLook(userID, project.ID, lookID, beforeDelete); err != nil {
		if errors.Is(err, repository.ErrDramaCastViewChanged) {
			return nil, dramaGuideConflict("该造型仍有独立视图，请先删除视图后再删除造型")
		}
		if errors.Is(err, repository.ErrDramaCastBusy) || errors.Is(err, repository.ErrDramaCastCanvasReference) {
			return nil, dramaGuideConflict(err.Error())
		}
		return nil, dramaLookupError(err)
	}
	s.wakeDramaScheduler()
	return map[string]any{"affectedSegments": affected}, nil
}

// dramaNormalizeLookRange 归一造型的默认适用章节：负数按 0（不限），起止颠倒时交换。
func dramaNormalizeLookRange(from, to *int) (int, int) {
	fromValue, toValue := 0, 0
	if from != nil {
		fromValue = max(*from, 0)
	}
	if to != nil {
		toValue = max(*to, 0)
	}
	if fromValue > 0 && toValue > 0 && fromValue > toValue {
		fromValue, toValue = toValue, fromValue
	}
	return fromValue, toValue
}

// SetDramaCastVoice 为角色指定声音：从声音库选一条带样本音频的声音，或用刚上传 / 录制的样本（自动登记到声音库）。
// clear=true 时清除，只按声线描述生成。视频模型支持参考音频时，该角色说话的剧情段会带上这段样本；
// restyleSegments=true 时让引用该角色的剧情段视频过期，需重新生成。造型沿用所属角色的声音，不能单独指定。
func (s *Service) SetDramaCastVoice(userID, projectID, castID string, req SetDramaCastVoiceRequest, clear bool) (map[string]any, error) {
	project, p, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return nil, err
	}
	if err := requireDramaGuideComplete(p); err != nil {
		return nil, err
	}
	cast, err := s.repo.DramaCast(project.ID, castID)
	if err != nil {
		return nil, err
	}
	if cast.Kind != "character" || cast.ParentID != "" {
		return nil, BadAuthRequest("只能为角色指定声音，造型沿用所属角色的声音")
	}
	profileID, sampleID := "", ""
	if !clear {
		profile, err := s.resolveVoiceProfile(userID, req.VoiceProfileID, req.SampleResourceID, firstNonEmpty(req.VoiceName, cast.Name+"的声音"))
		if err != nil {
			return nil, err
		}
		// 视频模型只能参考真实音频；声音库里只有音色名、没有样本的内置声音无法随视频请求发送。
		if strings.TrimSpace(profile.SampleResourceID) == "" {
			return nil, BadAuthRequest("这个声音没有样本音频，视频模型无法参考；请上传或录制一段角色的声音")
		}
		profileID, sampleID = profile.ID, profile.SampleResourceID
	}
	affected := 0
	if err := s.withDramaTextEdit(projectID, nil, false, func(tx *repository.Repository) error {
		current, err := tx.DramaProduction(projectID)
		if err != nil {
			return err
		}
		if current.UserID != userID {
			return BadAuthRequest("作品已变化，请重新打开")
		}
		if err := requireDramaGuideComplete(current); err != nil {
			return err
		}
		locked, err := tx.DramaCastForUpdate(projectID, castID)
		if err != nil {
			return err
		}
		if locked.Kind != "character" || locked.ParentID != "" {
			return BadAuthRequest("只能为角色指定声音，造型沿用所属角色的声音")
		}
		if err := tx.UpdateDramaCastVoice(projectID, castID, profileID, sampleID); err != nil {
			return err
		}
		if req.RestyleSegments {
			affected, err = restyleDramaCastWorkspaceSegments(tx, projectID, castID)
			return err
		}
		return nil
	}); err != nil {
		return nil, err
	}
	updated, err := s.repo.DramaCast(project.ID, castID)
	if err != nil {
		return nil, err
	}
	s.wakeDramaScheduler()
	return map[string]any{"cast": updated, "affectedSegments": affected}, nil
}

// RegenerateDramaCast 重做参考图；restyleSegments=true 时让引用该设定的剧情段视频过期，需重新生成。
// 段提示词只引用“参考图N”编号，不随图片内容变化，保持不变。
func (s *Service) RegenerateDramaCast(userID string, projectID string, castID string, restyleSegments bool, episodeIDs ...string) (map[string]any, error) {
	_, productionRow, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return nil, err
	}
	episodeID := ""
	if len(episodeIDs) > 0 {
		episodeID = strings.TrimSpace(episodeIDs[0])
	}
	release, err := s.lockDramaSchedule(projectID)
	if err != nil {
		return nil, err
	}
	defer release()
	affected := 0
	err = s.repo.Transaction(func(tx *repository.Repository) error {
		p, err := tx.DramaProductionForUpdate(projectID)
		if err != nil {
			return err
		}
		if p.GuideStep == model.DramaGuideConfiguring {
			return BadAuthRequest("请先确认制作方案并生成资产文字设定")
		}
		if episodeID != "" {
			if _, err := tx.DramaEpisode(projectID, episodeID); err != nil {
				return dramaLookupError(err)
			}
		}
		cast, err := tx.DramaCastForUpdate(projectID, castID)
		if err != nil {
			return dramaLookupError(err)
		}
		if cast.Locked {
			return BadAuthRequest("设定已锁定，请先解锁")
		}
		if !dramaCastHasImageDefinition(*cast) {
			return BadAuthRequest("请先补充资产描述或图片提示词，再生成参考图")
		}
		targets := []model.DramaCast{*cast}
		if cast.ParentID == "" {
			casts, err := tx.DramaCasts(projectID)
			if err != nil {
				return err
			}
			for _, look := range casts {
				if look.ParentID == cast.ID && look.ImageStatus == model.DramaMediaFailed {
					targets = append(targets, look)
				}
			}
		}
		jobs, err := tx.DramaJobsByStatus(projectID, model.DramaJobQueued, model.DramaJobRunning)
		if err != nil {
			return err
		}
		// 共享图片槽位已有作业时保留原配置来源，不能让新集请求被旧作业去重吞掉。
		for _, target := range targets {
			for _, job := range jobs {
				if job.Kind == model.DramaJobCastImage && job.CastID == target.ID {
					return dramaGuideConflict("资产图片正在排队或生成，请完成后再重新生成")
				}
			}
		}
		// queued 是明确请求；失败造型随角色本体一起重新排队，全部更新保持原子性。
		for _, target := range targets {
			if err := tx.UpdateDramaCastFields(target.ID, map[string]any{"image_status": model.DramaMediaQueued, "image_episode_id": episodeID}); err != nil {
				return err
			}
		}
		if restyleSegments {
			if affected, err = restyleDramaCastWorkspaceSegments(tx, projectID, castID); err != nil {
				return err
			}
		}
		productionRow = p
		return nil
	})
	if err != nil {
		return nil, dramaGuideError(err)
	}
	if err := s.requestDramaWork(productionRow); err != nil {
		return nil, err
	}
	return map[string]any{"affectedSegments": affected}, nil
}

// restyleDramaCastSegments 让引用该设定、已生成或生成中的剧情段视频过期，并把所在集退回视频阶段。返回过期的段数。
func (s *Service) restyleDramaCastSegments(projectID, castID string) (int, error) {
	shots, err := s.repo.DramaShotsReferencingCast(projectID, castID)
	if err != nil {
		return 0, err
	}
	rewind := s.newEpisodeRewind(projectID)
	marked := map[string]bool{}
	affected := 0
	for _, shot := range shots {
		key := shot.EpisodeID + "|" + itoa(shot.SegmentIndex)
		if marked[key] {
			continue
		}
		marked[key] = true
		changed, err := s.repo.MarkDramaSegmentVideoStale(shot.EpisodeID, shot.SegmentIndex)
		if err != nil {
			return 0, err
		}
		if !changed {
			continue
		}
		if err := rewind.to(shot.EpisodeID, model.DramaEpisodeVideo); err != nil {
			return 0, err
		}
		affected++
	}
	return affected, rewind.commit()
}

// DramaAssetSchemeCatalog 是参考图方案目录：内置方案的默认提示词与可用变量。
type DramaAssetSchemeCatalog struct {
	Schemes            []production.AssetScheme      `json:"schemes"`
	SceneSchemes       []production.SceneAssetScheme `json:"sceneSchemes"`
	ScenePrompt        string                        `json:"scenePrompt"`
	PropPrompt         string                        `json:"propPrompt"`
	PropVariables      []string                      `json:"propVariables"`
	CharacterVariables []string                      `json:"characterVariables"`
	SceneVariables     []string                      `json:"sceneVariables"`
}

func (s *Service) DramaAssetSchemes() DramaAssetSchemeCatalog {
	return DramaAssetSchemeCatalog{Schemes: production.AssetSchemes(), SceneSchemes: production.SceneAssetSchemes(), ScenePrompt: production.DefaultScenePrompt(), PropPrompt: production.DefaultPropPrompt(), PropVariables: production.PropAssetVariables, CharacterVariables: production.CharacterAssetVariables, SceneVariables: production.SceneAssetVariables}
}

type RegenerateDramaCastsRequest struct {
	Kind            string `json:"kind"`
	RestyleSegments bool   `json:"restyleSegments"`
}

// RegenerateDramaCasts 按当前参考图方案重做某一类（角色/道具/场景）全部未锁定的参考图（换方案后使用）。
func (s *Service) RegenerateDramaCasts(userID string, projectID string, req RegenerateDramaCastsRequest) (map[string]any, error) {
	if req.Kind != "character" && req.Kind != "prop" && req.Kind != "scene" {
		return nil, BadAuthRequest("请选择要重做的是角色、道具还是场景")
	}
	project, p, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return nil, err
	}
	if err := requireDramaGuideComplete(p); err != nil {
		return nil, err
	}
	casts, err := s.repo.DramaCasts(project.ID)
	if err != nil {
		return nil, err
	}
	casted, skipped, shots := 0, 0, 0
	for _, cast := range casts {
		if cast.Kind != req.Kind {
			continue
		}
		if cast.Locked || cast.ImageStatus == model.DramaMediaQueued || cast.ImageStatus == model.DramaMediaRunning {
			skipped++
			continue
		}
		result, err := s.RegenerateDramaCast(userID, projectID, cast.ID, req.RestyleSegments)
		if err != nil {
			return nil, err
		}
		if affected, ok := result["affectedSegments"].(int); ok {
			shots += affected
		}
		casted++
	}
	return map[string]any{"queued": casted, "skipped": skipped, "affectedSegments": shots}, nil
}

// DramaCastImpact 预览修改某个设定会影响多少集和镜头。
func (s *Service) DramaCastImpact(userID string, projectID string, castID string) (DramaWorkflowImpact, error) {
	if strings.TrimSpace(castID) == "" {
		return DramaWorkflowImpact{}, BadAuthRequest("请选择要查看影响范围的资产")
	}
	return s.dramaWorkflowImpact(userID, projectID, castID)
}

// RetryFailedDramaEpisode 仅恢复指定集当前失败的文字作业，不删除已保存镜头或重试媒体。
func (s *Service) RetryFailedDramaEpisode(userID, projectID, episodeID string) (map[string]any, error) {
	episodeID = strings.TrimSpace(episodeID)
	if episodeID == "" {
		return nil, BadAuthRequest("请选择要重试的剧集")
	}
	_, productionRow, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return nil, err
	}
	count := 0
	var runWhilePaused bool
	err = dramaGuideError(s.repo.Transaction(func(tx *repository.Repository) error {
		current, err := tx.DramaProductionForUpdate(projectID)
		if err != nil {
			return err
		}
		if dramaGuideActive(current) && current.GuideStep != model.DramaGuideStory {
			return BadAuthRequest("请在剧本与分镜阶段重试本集文字")
		}
		if dramaGuideActive(productionRow) && !dramaGuideActive(current) {
			return repository.ErrDramaGuideChanged
		}
		recoverableDrafts := 0
		count, runWhilePaused, err = tx.RetryDramaEpisodeText(projectID, episodeID, keepFailedDramaStoryboardDraft(tx, current, &recoverableDrafts))
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return NewAppError(http.StatusNotFound, "剧集不存在或不属于当前短剧")
		}
		if err != nil {
			return err
		}
		count += recoverableDrafts
		if count > 0 && dramaGuideActive(current) {
			return tx.UpdateDramaGuideIf(projectID, current.Revision, current.GuideStep, map[string]any{})
		}
		return nil
	}))
	if err != nil {
		return nil, err
	}
	if count > 0 && runWhilePaused {
		s.wakeDramaScheduler()
	} else if count > 0 {
		err = s.requestDramaWork(productionRow)
	}
	return map[string]any{"jobs": count}, err
}

// RetryFailedDramaEpisodeRender retries only assembly of the existing episode videos.
func (s *Service) RetryFailedDramaEpisodeRender(userID, projectID, episodeID string) (map[string]any, error) {
	episodeID = strings.TrimSpace(episodeID)
	if episodeID == "" {
		return nil, BadAuthRequest("请选择要重试成片的剧集")
	}
	if _, _, err := s.dramaForUser(userID, projectID); err != nil {
		return nil, err
	}
	var p *model.DramaProduction
	count := 0
	err := dramaGuideError(s.repo.Transaction(func(tx *repository.Repository) error {
		var err error
		p, err = tx.DramaProductionForUpdate(projectID)
		if err != nil {
			return err
		}
		if err := requireDramaGuideComplete(p); err != nil {
			return err
		}
		count, err = tx.RetryDramaEpisodeRender(projectID, episodeID)
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return NewAppError(http.StatusNotFound, "剧集不存在或不属于当前短剧")
		}
		if err != nil || count == 0 {
			return err
		}
		if err := tx.RestrictDramaImplicitMedia(projectID); err != nil {
			return err
		}
		p.MediaRequestsOnly = true
		return nil
	}))
	if err != nil {
		return nil, err
	}
	if count > 0 {
		err = s.requestDramaWork(p)
	}
	return map[string]any{"jobs": count}, err
}

// RetryFailedDrama 把失败槽位重置为待生成，由调度循环重新派发。
func (s *Service) RetryFailedDrama(userID, projectID string, scopes ...string) (map[string]any, error) {
	project, p, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return nil, err
	}
	release, err := s.lockDramaSchedule(projectID)
	if err != nil {
		return nil, err
	}
	defer release()
	scope := "all"
	if len(scopes) > 0 {
		scope = scopes[0]
	}
	var jobKind string
	switch scope {
	case "all":
		if err := s.requeueDramaJobsForChangedTextModel(projectID, parseDramaSettings(p.SettingsJSON)); err != nil {
			return nil, err
		}
	case "images":
		jobKind = model.DramaJobCastImage
	case "videos":
		jobKind = model.DramaJobSegmentVideo
	default:
		return nil, BadAuthRequest("未知的失败重试范围")
	}
	var segments, casts int
	err = s.repo.Transaction(func(tx *repository.Repository) error {
		p, err = tx.DramaProductionForUpdate(project.ID)
		if err != nil {
			return err
		}
		var timingEpisodes []string
		if scope == "all" {
			timingEpisodes, err = retryDramaScriptTiming(tx, userID, project.ID)
			if err != nil {
				return err
			}
			if err := retryInvalidDramaPlan(tx, p); err != nil {
				return err
			}
			if err := retryEpisodeRewriteJobs(tx, project.ID, timingEpisodes); err != nil {
				return err
			}
		}
		if err := tx.RetryScopedDramaResultJobs(project.ID, jobKind, timingEpisodes); err != nil {
			return err
		}
		if scope != "images" {
			segments, err = tx.RetryFailedDramaSegments(project.ID, scope == "all")
			if err != nil {
				return err
			}
		}
		if scope != "videos" {
			casts, err = s.retryFailedDramaCastImages(tx, project.ID)
			if err != nil {
				return err
			}
		}
		if scope == "all" {
			episodes, err := tx.DramaEpisodes(project.ID)
			if err != nil {
				return err
			}
			for _, episode := range episodes {
				if slices.Contains(timingEpisodes, episode.ID) || episode.Error == "" {
					continue
				}
				fields := map[string]any{"error": ""}
				failedDraft, err := failedFirstDramaStoryboardDraft(tx, &episode, nil)
				if err != nil {
					return err
				}
				if failedDraft != nil {
					keep, err := usableFailedDramaStoryboardDraft(tx, p, &episode, failedDraft)
					if err != nil {
						return err
					}
					if keep {
						continue
					}
					fields["storyboard_draft_json"] = ""
				}
				// Retry changes status only. Compatible results must still match the episode revision.
				if updated, err := tx.UpdateDramaEpisodeIfRevision(episode.ID, episode.Revision, fields); err != nil {
					return err
				} else if !updated {
					return repository.ErrDramaGuideChanged
				}
			}

		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	result := map[string]any{"segments": segments, "casts": casts}
	if scope != "all" && segments+casts == 0 {
		return result, nil
	}
	if casts > 0 {
		s.wakeTaskDispatcher()
	}
	return result, s.requestDramaWork(p)
}

// requeueDramaJobsForChangedTextModel preserves the no-duplicate-generation
// retry path when the selected model is unchanged. When a user changed the
// model after a text result failed during parsing or persistence, replaying the
// old successful task would keep using that old model, so the scheduler needs
// a fresh task instead.
func (s *Service) requeueDramaJobsForChangedTextModel(projectID string, settings DramaSettings) error {
	jobs, err := s.repo.DramaJobsByStatus(projectID, model.DramaJobFailed)
	if err != nil {
		return err
	}
	for _, job := range jobs {
		choice, ok := dramaTextChoiceForJob(settings.Models, job.Kind)
		if !ok || strings.TrimSpace(job.TaskID) == "" {
			continue
		}
		task, taskErr := s.repo.Task(job.TaskID)
		if taskErr != nil {
			if !errors.Is(taskErr, gorm.ErrRecordNotFound) {
				return taskErr
			}
			payload, payloadChanged, err := refreshDramaJobTextModel(job, choice)
			if err != nil {
				return err
			}
			if _, err := s.repo.RequeueDramaJobForNewTaskWithPayload(projectID, job.ID, job.TaskID, payload, payloadChanged); err != nil {
				return err
			}
			continue
		}
		if task.Status != model.TaskStatusSucceeded || dramaTextTaskUsesChoice(task, choice) {
			continue
		}
		payload, payloadChanged, err := refreshDramaJobTextModel(job, choice)
		if err != nil {
			return err
		}
		if _, err := s.repo.RequeueDramaJobForNewTaskWithPayload(projectID, job.ID, job.TaskID, payload, payloadChanged); err != nil {
			return err
		}
	}
	return nil
}

// refreshDramaJobTextModel drops a stale model embedded in a rewrite payload.
// Ordinary jobs resolve the current settings at submit time, while explicit
// rewrite jobs carry the originally selected model in their payload.
func refreshDramaJobTextModel(job model.DramaJob, choice DramaModelChoice) (string, bool, error) {
	if job.Kind != model.DramaJobScript && job.Kind != model.DramaJobSegmentPrompt {
		return job.PayloadJSON, false, nil
	}
	var payload dramaRevisionPayload
	if strings.TrimSpace(job.PayloadJSON) == "" {
		return job.PayloadJSON, false, nil
	}
	if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil {
		return "", false, err
	}
	if payload.Rewrite == nil {
		return job.PayloadJSON, false, nil
	}
	if job.Kind == model.DramaJobScript && payload.Rewrite.Script != nil {
		payload.Rewrite.Script.Model = choice
	} else if job.Kind == model.DramaJobSegmentPrompt && payload.Rewrite.Prompt != nil {
		payload.Rewrite.Prompt.Model = choice
	} else {
		return job.PayloadJSON, false, nil
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return "", false, err
	}
	return string(encoded), true, nil
}

func dramaTextChoiceForJob(models DramaModels, kind string) (DramaModelChoice, bool) {
	switch kind {
	case model.DramaJobBible:
		return models.textFor(DramaStepBible), true
	case model.DramaJobPlan:
		return models.textFor(DramaStepPlan), true
	case model.DramaJobScript:
		return models.textFor(DramaStepScript), true
	case model.DramaJobSegmentPrompt:
		return models.textFor(DramaStepPrompt), true
	default:
		return DramaModelChoice{}, false
	}
}

func dramaTextTaskUsesChoice(task *model.Task, choice DramaModelChoice) bool {
	if choice.LogicalModelID != "" {
		return task.LogicalModelID != "" && task.LogicalModelID == choice.LogicalModelID
	}
	// Very old tasks did not persist a model identity. Keep their replay behavior
	// because there is no reliable evidence that the model changed.
	if strings.TrimSpace(task.Model) == "" {
		return true
	}
	return dramaModelKeyMatches(strings.TrimSpace(task.Model), strings.TrimSpace(choice.ChannelID), strings.TrimSpace(choice.ModelKey))
}

// dramaModelKeyMatches accepts both the current channel model key and the
// historical CHANNEL_ID::MODEL_KEY value persisted by older task creators.
func dramaModelKeyMatches(actual, channelID, expected string) bool {
	actual = strings.TrimSpace(actual)
	channelID = strings.TrimSpace(channelID)
	expected = strings.TrimSpace(expected)
	if actual == expected {
		return true
	}
	if separator := strings.LastIndex(actual, "::"); separator >= 0 {
		prefix, modelKey := strings.TrimSpace(actual[:separator]), strings.TrimSpace(actual[separator+2:])
		return modelKey == expected && prefix == channelID
	}
	return false
}

func (s *Service) retryFailedDramaCastImages(tx *repository.Repository, projectID string) (int, error) {
	castIDs, err := tx.FailedDramaCastIDs(projectID)
	if err != nil {
		return 0, err
	}
	count := 0
	for _, castID := range castIDs {
		cast, err := tx.DramaCast(projectID, castID)
		if err != nil {
			return 0, err
		}
		// 上游已出图、仅本地保存失败：优先恢复下载，不重新生成。
		if recovered, err := s.recoverFailedDramaCastImage(tx, projectID, *cast); err != nil {
			return 0, err
		} else if recovered {
			count++
			continue
		}
		applied, err := tx.UpdateDramaCastIf(castID, []string{model.DramaMediaFailed}, map[string]any{"image_status": model.DramaMediaQueued})
		if err != nil {
			return 0, err
		}
		if applied {
			count++
		}
	}
	return count, nil
}

type GenerateDramaSegmentsRequest struct {
	Segments     []int             `json:"segments"`
	VideoModel   *DramaModelChoice `json:"videoModel"`
	OnlySelected bool              `json:"onlySelected,omitempty"`
}

func (req GenerateDramaSegmentsRequest) segmentIndexes() ([]int, error) {
	if len(req.Segments) == 0 || len(req.Segments) > production.MaxScriptShots {
		return nil, BadAuthRequest(fmt.Sprintf("请选择 1 至 %d 个剧情段", production.MaxScriptShots))
	}
	indexes := slices.Clone(req.Segments)
	slices.Sort(indexes)
	return slices.Compact(indexes), nil
}

// GenerateDramaSegments 已下线剧情段视频生成；视频仅支持逐镜生成后合成。
func (s *Service) GenerateDramaSegments(userID, projectID, episodeID string, req GenerateDramaSegmentsRequest) (map[string]any, error) {
	if _, _, err := s.dramaForUser(userID, projectID); err != nil {
		return nil, err
	}
	return nil, BadAuthRequest(dramaSegmentVideoRetiredMessage)
}

func mediaBusyStatus(status string) bool {
	return status == model.DramaMediaQueued || status == model.DramaMediaRunning
}

// requireDramaModelOption 只接受当前目录中可由服务端执行的模型，防止提交任意渠道标识。
func (s *Service) requireDramaModelOption(userID string, capability string, choice DramaModelChoice) error {
	_, err := s.lookupDramaModelOption(userID, capability, choice)
	return err
}

func (s *Service) lookupDramaModelOption(userID string, capability string, choice DramaModelChoice) (DramaModelOption, error) {
	options, unavailable, err := s.dramaModelOptions(userID, capability)
	if err != nil {
		return DramaModelOption{}, err
	}
	for _, item := range unavailable {
		if dramaSameChoice(item.Choice, choice) {
			return DramaModelOption{}, BadAuthRequest("所选模型不能用于短剧：" + item.Reason)
		}
	}
	for _, option := range options {
		if dramaSameChoice(option.Choice, choice) {
			return option, nil
		}
	}
	return DramaModelOption{}, BadAuthRequest("所选" + map[string]string{"text": "文本", "image": "图片", "video": "视频"}[capability] + "模型不可用，请重新选择")
}

func dramaSameChoice(a, b DramaModelChoice) bool {
	if a.LogicalModelID != "" || b.LogicalModelID != "" {
		return a.LogicalModelID == b.LogicalModelID
	}
	return a.ChannelID == b.ChannelID && a.ModelKey == b.ModelKey
}

func (s *Service) queueDramaSegmentPrompts(row *model.DramaProduction, episode *model.DramaEpisode, indexes []int) (map[string]any, error) {
	if row.Status == model.DramaStatusPaused || row.Status == model.DramaStatusCompleted {
		if exhausted, err := s.dramaBudgetExhausted(row); err != nil {
			return nil, err
		} else if exhausted {
			return nil, BadAuthRequest("已达到预算上限（含画布精修花费），请先提高预算")
		}
	}
	var queued int
	err := s.repo.WithDramaEpisodeRevision(row.ProjectID, episode.ID, episode.Revision, func(repo *repository.Repository) error {
		status, err := repo.DramaProductionStatusForUpdate(row.ProjectID)
		if err != nil {
			return err
		}
		row.Status = status
		if status == model.DramaStatusDraft {
			return BadAuthRequest("请先开始制作")
		}
		segments, err := repo.RequestDramaSegmentWork(row.ProjectID, episode.ID, indexes, model.DramaJobSegmentPrompt, nil)
		if err != nil {
			return err
		}
		queued = len(segments)
		now := time.Now()
		jobs := make([]model.DramaJob, 0, len(segments))
		for _, segment := range segments {
			previous := dramaPreviousSegmentWork{Status: segment.PromptStatus, Error: segment.PromptError}
			payload, _ := json.Marshal(dramaRevisionPayload{Revision: segment.Revision + 1, PreviousWork: &previous})
			jobs = append(jobs, model.DramaJob{
				ID: newID(), ProjectID: row.ProjectID, EpisodeID: episode.ID, ShotID: segment.ID, Kind: model.DramaJobSegmentPrompt,
				Status: model.DramaJobQueued, RunWhilePaused: status == model.DramaStatusPaused || status == model.DramaStatusCompleted, PayloadJSON: string(payload),
				Priority:  segmentPriority(dramaRankPrompt, episode.Number, segment.SegmentIndex),
				Label:     fmt.Sprintf("第 %d 集 第 %d 段视频提示词", episode.Number, segment.SegmentIndex+1),
				CreatedAt: now, UpdatedAt: now,
			})
		}
		return repo.CreateDramaJobs(jobs)
	})
	if errors.Is(err, repository.ErrDramaEpisodeRevisionConflict) || errors.Is(err, repository.ErrDramaSegmentChanged) {
		return nil, NewAppError(409, "本集剧情段已变化，请刷新后重新生成")
	}
	if err != nil {
		return nil, err
	}
	s.wakeDramaScheduler()
	return map[string]any{"queued": queued}, nil
}

// releaseDramaEpisodes 放行指定集的视频生成，并把这些集引用、尚未请求的参考图标记为待生成。
// 含镜头挂上的造型行；草稿造型一旦被本集引用也进入排队，避免出片只带文字外观。
func releaseDramaEpisodes(repo *repository.Repository, projectID string, episodeIDs []string) error {
	if len(episodeIDs) == 0 {
		return nil
	}
	casts := map[string]bool{}
	for _, id := range episodeIDs {
		episode, err := repo.DramaEpisode(projectID, id)
		if err != nil {
			return err
		}
		if episode.RewriteReviewRequired {
			return BadAuthRequest("请先确认本集重写后的全部提示词，再放行视频")
		}
		if !episode.MediaReleased || episode.VideoRequestsOnly {
			if err := repo.UpdateDramaEpisodeUser(episode.ID, map[string]any{"media_released": true, "video_requests_only": false}); err != nil {
				return err
			}
		}
		shots, err := repo.DramaShots(episode.ID)
		if err != nil {
			return err
		}
		collectDramaShotCasts(casts, shots, nil)
	}
	return queueDramaShotReferenceImages(repo, projectID, casts)
}

func collectDramaShotCasts(casts map[string]bool, shots []model.DramaShot, indexes []int) {
	for _, shot := range shots {
		if len(indexes) > 0 && !slices.Contains(indexes, shot.SegmentIndex) {
			continue
		}
		for _, castID := range dramaShotCastIDs(shot) {
			if castID != "" {
				casts[castID] = true
			}
		}
	}
}

func queueDramaShotReferenceImages(repo *repository.Repository, projectID string, casts map[string]bool) error {
	for castID := range casts {
		cast, err := repo.DramaCast(projectID, castID)
		if err != nil {
			return err
		}
		// 没有外貌或外形描述时不排队参考图，避免只凭名字和画风生成撞脸形象。
		if cast.Locked || !dramaCastHasImageDefinition(*cast) {
			continue
		}
		// 空串=从未请求，draft=造型已保存待生成；已生成、失败或锁定的保持原状。
		if _, err := repo.UpdateDramaCastIf(castID, []string{"", model.DramaMediaDraft}, map[string]any{"image_status": model.DramaMediaQueued}); err != nil {
			return err
		}
	}
	return nil
}

// queueUnrequestedDramaCastImages 把作品里尚未请求的参考图（含草稿造型）排进队列。
// 「生成全部参考图」走这里，避免造型一直停在 draft、只能手工逐个点。
func queueUnrequestedDramaCastImages(repo *repository.Repository, projectID string) error {
	casts, err := repo.DramaCasts(projectID)
	if err != nil {
		return err
	}
	for _, cast := range casts {
		if cast.Locked || !dramaCastHasImageDefinition(cast) {
			continue
		}
		if _, err := repo.UpdateDramaCastIf(cast.ID, []string{"", model.DramaMediaDraft}, map[string]any{"image_status": model.DramaMediaQueued}); err != nil {
			return err
		}
	}
	return nil
}

// recoverFailedDramaCastImage 若该设定最近一次失败作业对应的任务仍有作品恢复检查点，
// 则重新排队下载/保存并恢复作业与槽位为运行中，返回 true 表示已接管、无需重新生成。
func (s *Service) recoverFailedDramaCastImage(tx *repository.Repository, projectID string, cast model.DramaCast) (bool, error) {
	jobs, err := tx.DramaJobsByStatus(projectID, model.DramaJobFailed)
	if err != nil {
		return false, err
	}
	var job *model.DramaJob
	for i := range jobs {
		item := &jobs[i]
		if item.Kind != model.DramaJobCastImage || item.CastID != cast.ID || strings.TrimSpace(item.TaskID) == "" {
			continue
		}
		if job == nil || item.CreatedAt.After(job.CreatedAt) {
			job = item
		}
	}
	if job == nil {
		return false, nil
	}
	var expected dramaRevisionPayload
	if err := json.Unmarshal([]byte(job.PayloadJSON), &expected); err != nil || expected.Revision != cast.Revision {
		return false, nil
	}
	task, err := tx.Task(job.TaskID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if !s.dramaTaskMediaRecoveryRetryable(task) {
		return false, nil
	}
	if err := tx.RequeueTaskMediaRecovery(task, task.MediaRecoveryJSON); err != nil {
		if errors.Is(err, repository.ErrTaskStateConflict) {
			return false, nil
		}
		return false, err
	}
	job.Status, job.Error, job.FinishedAt = model.DramaJobRunning, "", nil
	if err := tx.SaveDramaJob(job); err != nil {
		return false, err
	}
	if _, err := tx.UpdateDramaCastImageRevision(cast.ID, cast.Revision, []string{model.DramaMediaFailed}, map[string]any{"image_status": model.DramaMediaRunning}); err != nil {
		return false, err
	}
	return true, nil
}

// ReleaseDramaMedia 是手动生图模式的“开始生图”：先确认剧情、分镜和资产，再按需放行。
func (s *Service) ReleaseDramaMedia(userID string, projectID string, req ReleaseDramaMediaRequest) (DramaSummary, error) {
	project, productionRow, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return DramaSummary{}, err
	}
	if err := requireDramaGuideComplete(productionRow); err != nil {
		return DramaSummary{}, err
	}
	err = s.repo.Transaction(func(repo *repository.Repository) error {
		switch req.Target {
		case "episodes":
			if len(req.EpisodeIDs) == 0 || len(req.EpisodeIDs) > 500 {
				return BadAuthRequest("请选择要生成画面的集")
			}
			return releaseDramaEpisodes(repo, project.ID, req.EpisodeIDs)
		case "all":
			episodes, err := repo.DramaEpisodes(project.ID)
			if err != nil {
				return err
			}
			ids := make([]string, 0, len(episodes))
			for _, episode := range episodes {
				ids = append(ids, episode.ID)
			}
			if err := releaseDramaEpisodes(repo, project.ID, ids); err != nil {
				return err
			}
		case "assets":
		default:
			return BadAuthRequest("请选择要放行的范围")
		}
		fields := map[string]any{"assets_released": true}
		if req.Target == "all" {
			fields["media_requests_only"] = false
		}
		if err := repo.UpdateDramaProduction(project.ID, fields); err != nil {
			return err
		}
		return queueUnrequestedDramaCastImages(repo, project.ID)
	})
	if err != nil {
		return DramaSummary{}, err
	}
	if err := s.requestDramaWork(productionRow); err != nil {
		return DramaSummary{}, err
	}
	return s.DramaSummary(userID, projectID)
}
