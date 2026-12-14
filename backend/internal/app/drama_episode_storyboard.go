package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"

	"gorm.io/gorm"
)

// EnsureDramaEpisodeStoryboard only starts missing work; revisiting an episode never replaces its results.
func (s *Service) EnsureDramaEpisodeStoryboard(userID, projectID, episodeID string) (DramaEpisodeDetail, error) {
	return s.ensureDramaStoryboard(userID, projectID, episodeID, false)
}

// EnsureDramaEpisodeStoryboardPreservingPause is used for automatic starts from the asset guide.
func (s *Service) EnsureDramaEpisodeStoryboardPreservingPause(userID, projectID, episodeID string) (DramaEpisodeDetail, error) {
	return s.ensureDramaStoryboard(userID, projectID, episodeID, true)
}

func (s *Service) ensureDramaStoryboard(userID, projectID, episodeID string, preservePause bool) (DramaEpisodeDetail, error) {
	_, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return DramaEpisodeDetail{}, err
	}
	release, err := s.lockDramaSchedule(projectID)
	if err != nil {
		return DramaEpisodeDetail{}, err
	}
	defer release()
	snapshot, err := s.repo.DramaProduction(projectID)
	if err != nil {
		return DramaEpisodeDetail{}, err
	}
	var resumeFields map[string]any
	var resumeErr error
	if (snapshot.Status == model.DramaStatusPaused && !preservePause) || snapshot.Status == model.DramaStatusCompleted {
		settings := parseDramaSettings(snapshot.SettingsJSON)
		models, modelErr := s.resolveDramaModels(snapshot.UserID, settings)
		resumeErr = modelErr
		if resumeErr == nil && len(missingDramaCapabilities(models)) > 0 {
			resumeErr = BadAuthRequest("还没有可用的" + strings.Join(missingDramaCapabilities(models), "、") + "模型")
		}
		if resumeErr == nil {
			var exhausted bool
			exhausted, resumeErr = s.dramaBudgetExhausted(snapshot)
			if resumeErr == nil && exhausted {
				resumeErr = BadAuthRequest("已达到预算上限（含画布精修花费），请先提高预算")
			}
		}
		settings.Models = models
		resumeFields = map[string]any{"status": model.DramaStatusRunning, "pause_reason": "", "settings_json": encodeDramaSettings(settings), "draft_json": ""}
		if snapshot.Status == model.DramaStatusCompleted {
			resumeFields["stage"] = model.DramaStageProduce
		}
	}
	var p *model.DramaProduction
	started := false
	err = s.repo.Transaction(func(tx *repository.Repository) error {
		p, err = tx.DramaProductionForUpdate(projectID)
		if err != nil {
			return err
		}
		if dramaStoryboardConfigurationPending(p) {
			return BadAuthRequest("制作配置或本集初次资产提取尚未完成")
		}
		if preservePause && p.Status == model.DramaStatusPaused {
			return dramaGuideConflict("作品已暂停，可点击生成分镜继续制作")
		}
		started, err = s.ensureDramaEpisodeStoryboard(tx, p, episodeID)
		if err != nil || !started {
			return err
		}
		if p.Revision != snapshot.Revision || p.Status != snapshot.Status || p.SettingsJSON != snapshot.SettingsJSON || p.GuideStep != snapshot.GuideStep || p.BudgetMicrocredits != snapshot.BudgetMicrocredits {
			return repository.ErrDramaGuideChanged
		}
		// Resume checks run outside the transaction for single-connection databases. Failure rolls back the episode intent too.
		if resumeErr != nil {
			return resumeErr
		}
		if err := deferUnstartedDramaStoryboards(tx, p, episodeID); err != nil {
			return err
		}
		if resumeFields == nil {
			resumeFields = map[string]any{}
		}
		if p.GuideStep == model.DramaGuideAssets {
			resumeFields["guide_step"] = model.DramaGuideStory
		}
		return tx.UpdateDramaGuideIf(projectID, p.Revision, p.GuideStep, resumeFields)
	})
	if err != nil {
		return DramaEpisodeDetail{}, dramaGuideError(err)
	}
	if started {
		s.wakeDramaScheduler()
	}
	return s.DramaEpisodeDetail(userID, projectID, episodeID)
}

// The caller holds the production row lock. The episode CAS also rejects an older scheduler snapshot.
func (s *Service) ensureDramaEpisodeStoryboard(tx *repository.Repository, p *model.DramaProduction, episodeID string) (bool, error) {
	episode, err := tx.DramaEpisode(p.ProjectID, episodeID)
	if err != nil {
		return false, err
	}
	shots, err := tx.DramaShots(episode.ID)
	if err != nil {
		return false, err
	}
	segments, err := tx.DramaSegments(episode.ID)
	if err != nil {
		return false, err
	}
	if len(shots) > 0 || len(segments) > 0 {
		return false, nil
	}
	if episode.Error != "" {
		if strings.HasPrefix(episode.Error, dramaDirectStoryboardErrorPrefix) {
			return false, dramaGuideConflict(dramaDirectStoryboardRetry)
		}
		return false, dramaGuideConflict("本集分镜生成失败，请点击重试本集文字")
	}
	jobs, err := tx.DramaJobsByStatus(p.ProjectID, model.DramaJobQueued, model.DramaJobRunning)
	if err != nil {
		return false, err
	}
	for _, job := range jobs {
		if job.Kind == model.DramaJobScript && job.EpisodeID == episode.ID {
			return false, nil
		}
	}
	job, err := tx.LatestDramaJob(p.ProjectID, model.DramaJobScript, episode.ID)
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return false, err
	}
	if err == nil && job.Status == model.DramaJobFailed {
		var payload dramaRevisionPayload
		if json.Unmarshal([]byte(job.PayloadJSON), &payload) != nil || payload.Revision == episode.Revision {
			return false, dramaGuideConflict("本集分镜生成失败，请点击重试本集文字")
		}
	}
	pending := episode.Stage == model.DramaEpisodeQueued || episode.Stage == model.DramaEpisodeScript
	// Older guided catalogs queued episodes before work could dispatch from the asset step.
	// Selecting one there starts its missing storyboard; elsewhere the work is already scheduled.
	if pending && p.GuideStep != model.DramaGuideAssets {
		return false, nil
	}
	if !pending && episode.Stage != model.DramaEpisodeDraft && episode.Stage != model.DramaEpisodeDone {
		return false, dramaGuideConflict("本集制作状态已变化，请刷新后重试")
	}
	if _, err := validateDramaEpisodeStoryboardSource(tx, p.ProjectID, episode); err != nil {
		return false, err
	}
	applied, err := tx.UpdateDramaEpisodeIfRevision(episode.ID, episode.Revision, map[string]any{
		"stage": model.DramaEpisodeScript, "approved": false, "revision": episode.Revision + 1,
	})
	if err == nil && !applied {
		err = repository.ErrDramaGuideChanged
	}
	return applied, err
}

func (s *Service) startDramaGuideStoryboard(tx *repository.Repository, p *model.DramaProduction, episodeID string) error {
	episodes, err := tx.DramaEpisodes(p.ProjectID)
	if err != nil {
		return err
	}
	episodeID = strings.TrimSpace(episodeID)
	if len(episodes) == 0 {
		if episodeID != "" {
			return NotFound("剧集不存在或不属于当前短剧")
		}
		// Smart planning has no episode to select yet; the page ensures its selection after planning.
		return nil
	}
	if episodeID == "" {
		episodeID = episodes[0].ID
	}
	selected, err := tx.DramaEpisode(p.ProjectID, episodeID)
	if err != nil {
		return err
	}
	if _, err := validateDramaEpisodeStoryboardSource(tx, p.ProjectID, selected); err != nil {
		return err
	}
	if err := deferUnstartedDramaStoryboards(tx, p, selected.ID); err != nil {
		return err
	}
	return resetDramaEpisodeStoryboard(tx, selected)
}

// Legacy guided catalogs queued every episode before the user chose one. In automatic productions,
// queued episodes are already scheduled for the whole work, even before script jobs exist.
func deferUnstartedDramaStoryboards(tx *repository.Repository, p *model.DramaProduction, selectedEpisodeID string) error {
	if p.GuideStep == "" {
		return nil
	}
	episodes, err := tx.DramaEpisodes(p.ProjectID)
	if err != nil {
		return err
	}
	jobs, err := tx.DramaJobsByStatus(p.ProjectID, model.DramaJobQueued, model.DramaJobRunning)
	if err != nil {
		return err
	}
	active := make(map[string]bool, len(jobs))
	for _, job := range jobs {
		if job.Kind == model.DramaJobScript {
			active[job.EpisodeID] = true
		}
	}
	for _, episode := range episodes {
		if episode.ID == selectedEpisodeID || episode.Stage != model.DramaEpisodeQueued || episode.ScriptRequested || active[episode.ID] {
			continue
		}
		shots, err := tx.DramaShots(episode.ID)
		if err != nil {
			return err
		}
		segments, err := tx.DramaSegments(episode.ID)
		if err != nil {
			return err
		}
		if len(shots) > 0 || len(segments) > 0 {
			continue
		}
		applied, err := tx.UpdateDramaEpisodeIfRevision(episode.ID, episode.Revision, map[string]any{
			"stage": model.DramaEpisodeDraft, "revision": episode.Revision + 1,
		})
		if err != nil {
			return err
		}
		if !applied {
			return repository.ErrDramaGuideChanged
		}
	}
	return nil
}

// Starts arrangement for an empty episode or a caller explicitly requesting a reset.
func resetDramaEpisodeStoryboard(tx *repository.Repository, episode *model.DramaEpisode) error {
	fields := map[string]any{"stage": model.DramaEpisodeScript, "shot_count": 0, "approved": false, "error": "", "storyboard_draft_json": "", "storyboard_applied_id": ""}
	if episode.FinalResourceID != "" {
		fields["final_stale"] = true
	}
	if err := tx.CancelQueuedDramaJobs(episode.ProjectID, func(db *gorm.DB) *gorm.DB {
		return db.Where("episode_id = ? AND kind <> ?", episode.ID, model.DramaJobVideoExport)
	}); err != nil {
		return err
	}
	applied, err := tx.ApplyDramaScript(episode.ID, nil, fields, nil)
	if err == nil && !applied {
		err = repository.ErrDramaGuideChanged
	}
	return err
}

type dramaStoryboardSource struct {
	chapters []model.ProjectUnit
	imported []production.ScriptShot
}

func validateDramaEpisodeStoryboardSource(tx *repository.Repository, projectID string, episode *model.DramaEpisode) (dramaStoryboardSource, error) {
	chapters, err := tx.DramaChaptersByIDs(projectID, decodeStringList(episode.ChapterIDsJSON))
	if err != nil {
		return dramaStoryboardSource{}, err
	}
	if len(chapters) == 0 {
		return dramaStoryboardSource{}, BadAuthRequest("本集没有来源正文，请先补充原文")
	}
	// 取材必须在清空现有分镜或排队前校验。新稿快照仍以完整章节为准。
	sources := chapters
	if episode.SourceWindowsJSON != "" {
		sources = slices.Clone(chapters)
		if _, err := applyEpisodeSourceWindows(episode, sources); err != nil {
			return dramaStoryboardSource{}, BadAuthRequest(err.Error())
		}
	}
	chapterLimit, episodeLimit := production.ScriptSourceChapterRunes, dramaEpisodeSourceRunes
	if episode.Passthrough && production.NormalizeSourceFormat(episode.SourceFormat) == production.SourceStoryboard {
		// 保真分镜表由本地解析，不经过剧本模型的原文截断。
		chapterLimit, episodeLimit = dramaMaxChapterRunes, dramaMaxChapterRunes
	}
	sourceRunes := 0
	for _, chapter := range sources {
		size := utf8.RuneCountInString(chapter.SourceText)
		if size > chapterLimit {
			return dramaStoryboardSource{}, BadAuthRequest(fmt.Sprintf("第 %d 章原文 %d 字，单章不超过 %d 字，请先拆分原文", chapter.Position+1, size, chapterLimit))
		}
		sourceRunes += size
	}
	if sourceRunes > episodeLimit {
		return dramaStoryboardSource{}, BadAuthRequest(fmt.Sprintf("本集原文合计 %d 字，每集原文不超过 %d 字，请先拆分原文", sourceRunes, episodeLimit))
	}
	imported, err := readDramaStoryboardSource(episode, dramaSourceChapters(sources))
	return dramaStoryboardSource{chapters: chapters, imported: imported}, err
}
