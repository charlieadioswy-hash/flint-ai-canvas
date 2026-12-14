package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"

	"gorm.io/gorm"
)

type DramaWorkflowEpisodeReadiness struct {
	EpisodeID            string `json:"episodeId"`
	Number               int    `json:"number"`
	Title                string `json:"title"`
	Revision             int64  `json:"revision"`
	TextReady            bool   `json:"textReady"`
	CanGenerateVideo     bool   `json:"canGenerateVideo"`
	CanRender            bool   `json:"canRender"`
	BlockingReason       string `json:"blockingReason,omitempty"`
	SegmentCount         int    `json:"segmentCount"`
	ReadyVideos          int    `json:"readyVideos"`
	RenderSource         string `json:"renderSource"`
	RenderVideoCount     int    `json:"renderVideoCount"`
	RenderReadyVideos    int    `json:"renderReadyVideos"`
	RenderBlockingReason string `json:"renderBlockingReason,omitempty"`
}

type DramaWorkflowReadiness struct {
	Revision  int64                           `json:"revision"`
	GuideStep string                          `json:"guideStep"`
	Episodes  []DramaWorkflowEpisodeReadiness `json:"episodes"`
}

type UpdateDramaWorkflowStyleRequest struct {
	ExpectedRevision *int64                     `json:"expectedRevision"`
	StyleName        string                     `json:"styleName"`
	StylePrompt      string                     `json:"stylePrompt"`
	StyleSelection   *DramaStyleSelection       `json:"styleSelection,omitempty"`
	Drawing          *DramaDrawingConfiguration `json:"drawing,omitempty"`
}

// Readiness is derived from saved results; viewing another step never advances the workflow.
func (s *Service) DramaWorkflowReadiness(userID, projectID string) (DramaWorkflowReadiness, error) {
	if _, _, err := s.dramaForUser(userID, projectID); err != nil {
		return DramaWorkflowReadiness{}, err
	}
	view := DramaWorkflowReadiness{Episodes: []DramaWorkflowEpisodeReadiness{}}
	err := s.repo.Transaction(func(tx *repository.Repository) error {
		p, err := tx.DramaProductionForUpdate(projectID)
		if err != nil {
			return err
		}
		view.Revision, view.GuideStep = p.Revision, p.GuideStep
		episodes, err := tx.DramaEpisodes(projectID)
		if err != nil {
			return err
		}
		for _, episode := range episodes {
			ready, err := dramaWorkflowEpisodeReadiness(tx, p, &episode)
			if err != nil {
				return err
			}
			view.Episodes = append(view.Episodes, ready)
		}
		return nil
	})
	return view, dramaGuideError(err)
}

func dramaWorkflowEpisodeReadiness(repo *repository.Repository, p *model.DramaProduction, episode *model.DramaEpisode) (DramaWorkflowEpisodeReadiness, error) {
	view := DramaWorkflowEpisodeReadiness{EpisodeID: episode.ID, Number: episode.Number, Title: episode.Title, Revision: episode.Revision}
	segments, err := repo.DramaSegments(episode.ID)
	if err != nil {
		return view, err
	}
	shots, err := repo.DramaShots(episode.ID)
	if err != nil {
		return view, err
	}
	view.SegmentCount = len(segments)
	for _, segment := range segments {
		if segment.VideoStatus == model.DramaMediaReady && segment.VideoResourceID != "" && segment.VideoSeconds > 0 {
			view.ReadyVideos++
		}
	}
	view.BlockingReason = dramaWorkflowTextReason(episode, segments, shots)
	jobs, err := repo.DramaJobsByStatus(p.ProjectID, model.DramaJobQueued, model.DramaJobRunning)
	if err != nil {
		return view, err
	}
	textActive, mediaActive := false, false
	for _, job := range jobs {
		if !textActive {
			textActive, err = dramaEpisodeHasChangingText(job, episode.ID)
			if err != nil {
				return view, err
			}
		}
		if job.EpisodeID == episode.ID && (job.Kind == model.DramaJobSegmentVideo || job.Kind == model.DramaJobRender || job.Kind == model.DramaJobCompose) {
			mediaActive = true
		}
	}
	current, err := repo.DramaEpisode(p.ProjectID, episode.ID)
	if err != nil {
		return view, err
	}
	if current.Revision != episode.Revision {
		return view, repository.ErrDramaGuideChanged
	}
	if textActive {
		view.BlockingReason = "本集相关文字任务正在进行"
	}
	view.TextReady = view.BlockingReason == ""
	view.CanGenerateVideo = len(shots) > 0
	settings := dramaEpisodeSettings(parseDramaSettings(p.SettingsJSON), *episode)
	videos, videoErr := dramaEpisodeVideoTimeline(repo, p.UserID, p.ProjectID, episode.ID, settings.AspectRatio, false)
	view.RenderSource, view.RenderVideoCount, view.RenderReadyVideos = videos.Source, videos.Total, videos.Ready
	if videoErr != nil {
		view.RenderBlockingReason = videoErr.Error()
	} else if textActive && dramaCompositionWaitsForText(p) {
		view.RenderBlockingReason = "本集相关文字任务正在进行，请完成后再合成"
	}
	view.CanRender = view.RenderBlockingReason == "" && videos.Total > 0 && !mediaActive
	return view, nil
}

func dramaCompositionWaitsForText(p *model.DramaProduction) bool {
	return dramaGuideActive(p) && p.Status == model.DramaStatusRunning
}

func dramaEpisodeHasChangingText(job model.DramaJob, episodeID string) (bool, error) {
	switch job.Kind {
	case model.DramaJobBible:
		// 增量提取只补资产目录，不改写已选视频或镜头。
		extraction, err := dramaAssetExtraction(&job)
		return extraction == nil, err
	case model.DramaJobPlan:
		return true, nil
	case model.DramaJobScript:
		if job.EpisodeID != episodeID {
			return false, nil
		}
		var payload dramaRevisionPayload
		if job.PayloadJSON != "" {
			if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil {
				return false, err
			}
		}
		// A preview only saves a draft. The selected storyboard changes when the draft is applied.
		return !payload.Preview, nil
	case model.DramaJobSegmentPrompt:
		return job.EpisodeID == episodeID, nil
	default:
		return false, nil
	}
}

func dramaWorkflowTextReason(episode *model.DramaEpisode, segments []model.DramaSegment, shots []model.DramaShot) string {
	if episode.Stage == model.DramaEpisodeDraft || episode.Stage == model.DramaEpisodeQueued || episode.Stage == model.DramaEpisodeScript || len(shots) == 0 || episode.ShotCount != len(shots) {
		return "本集剧本与分镜尚未就绪"
	}
	if len(segments) == 0 {
		return "本集尚无剧情段提示词"
	}
	indexes := make(map[int]bool, len(segments))
	for _, segment := range segments {
		if segment.SegmentIndex < 0 || indexes[segment.SegmentIndex] {
			return "本集剧情段编号异常，请重新生成分镜"
		}
		if !dramaPromptReady(segment) {
			return fmt.Sprintf("本集第 %d 段视频提示词尚未就绪，请完成撰写或重试", segment.SegmentIndex+1)
		}
		indexes[segment.SegmentIndex] = true
	}
	covered := make(map[int]bool, len(segments))
	for _, shot := range shots {
		if !indexes[shot.SegmentIndex] {
			return fmt.Sprintf("本集第 %d 段尚无对应提示词", shot.SegmentIndex+1)
		}
		covered[shot.SegmentIndex] = true
	}
	for _, segment := range segments {
		if !covered[segment.SegmentIndex] {
			return fmt.Sprintf("本集第 %d 段尚无对应镜头", segment.SegmentIndex+1)
		}
	}
	return ""
}

// While the guide is open, render only an explicitly requested, complete video timeline.
func dramaGuideAllowsScopedJob(repo *repository.Repository, p *model.DramaProduction, job model.DramaJob) (bool, error) {
	if job.EpisodeID != "" && (job.Kind == model.DramaJobScript || job.Kind == model.DramaJobSegmentPrompt || job.Kind == model.DramaJobSegmentVideo || job.Kind == model.DramaJobRender) {
		episode, err := repo.DramaEpisode(p.ProjectID, job.EpisodeID)
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return false, nil
		}
		if err != nil || episode.Stage == model.DramaEpisodeDraft {
			return false, err
		}
		if job.Kind == model.DramaJobScript && job.Status == model.DramaJobRunning {
			// The production lock also guards shot edits, so the check and reservation
			// for the continuation see the same episode revision.
			var payload dramaRevisionPayload
			if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil {
				return false, err
			}
			if payload.ShotRetrySourceTaskID != "" && episode.Revision != payload.Revision {
				return false, nil
			}
		}
	}
	if dramaGuideAllowsJob(p, job.Kind) {
		return true, nil
	}
	if !p.MediaRequestsOnly || job.Kind != model.DramaJobRender {
		return false, nil
	}
	episode, err := repo.DramaEpisode(p.ProjectID, job.EpisodeID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return false, nil
	}
	if err != nil || !episode.VideoRequestsOnly {
		return false, err
	}
	view, err := dramaWorkflowEpisodeReadiness(repo, p, episode)
	if err != nil {
		return false, err
	}
	// The queued render itself makes CanRender false; validate its selected video source independently.
	return episode.Stage == model.DramaEpisodeRender && view.RenderVideoCount > 0 &&
		view.RenderReadyVideos == view.RenderVideoCount && view.RenderBlockingReason == "", nil
}

func (s *Service) UpdateDramaWorkflowStyle(userID, projectID string, req UpdateDramaWorkflowStyleRequest) (DramaSummary, error) {
	_, current, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return DramaSummary{}, err
	}
	name, prompt := strings.TrimSpace(req.StyleName), strings.TrimSpace(req.StylePrompt)
	if req.ExpectedRevision == nil || *req.ExpectedRevision < 0 || name == "" || utf8.RuneCountInString(name) > 60 || prompt == "" || utf8.RuneCountInString(prompt) > production.MaxStylePromptRunes {
		return DramaSummary{}, BadAuthRequest(fmt.Sprintf("请提交当前版本、1 到 60 字的风格名称和不超过 %d 字的风格说明", production.MaxStylePromptRunes))
	}
	drawing, err := s.validateDramaDrawingConfiguration(userID, parseDramaSettings(current.SettingsJSON), req.Drawing)
	if err != nil {
		return DramaSummary{}, err
	}
	// 与调度共用租约，避免已完成引导的旧 tick 在保存后按旧默认风格派发文字任务。
	release, err := s.lockDramaSchedule(projectID)
	if err != nil {
		return DramaSummary{}, err
	}
	defer func() {
		if release != nil {
			release()
		}
	}()
	err = s.repo.Transaction(func(tx *repository.Repository) error {
		p, err := tx.DramaProductionForUpdate(projectID)
		if err != nil {
			return err
		}
		if p.Revision != *req.ExpectedRevision {
			return repository.ErrDramaGuideChanged
		}
		active, err := tx.DramaTextJobsActive(projectID)
		if err != nil {
			return err
		}
		if active {
			return dramaGuideConflict("相关文字任务正在进行，请完成后再修改风格")
		}
		previous := parseDramaSettings(p.SettingsJSON)
		settings := applyDramaDrawingConfiguration(previous, drawing)
		settings.StyleName, settings.StylePrompt, settings.StyleSelection = name, prompt, req.StyleSelection
		if err := preserveDramaStyleSelection(&settings, previous); err != nil {
			return err
		}
		return tx.UpdateDramaGuideIf(projectID, p.Revision, p.GuideStep, map[string]any{"settings_json": encodeDramaSettings(settings)})
	})
	if err != nil {
		return DramaSummary{}, dramaGuideError(err)
	}
	release()
	release = nil
	return s.DramaSummary(userID, projectID)
}

const (
	dramaWorkflowSetup   = "setup"
	dramaWorkflowWriting = "writing"
	dramaWorkflowReview  = "review"
	dramaWorkflowMedia   = "media"
	dramaWorkflowFinal   = "final"
	dramaWorkflowBlocked = "blocked"
)

var dramaWorkflowStageRank = map[string]int{
	model.DramaEpisodeQueued:  0,
	model.DramaEpisodeScript:  1,
	model.DramaEpisodePrompts: 2,
	model.DramaEpisodeReview:  3,
	model.DramaEpisodeVideo:   4,
	model.DramaEpisodeRender:  5,
	model.DramaEpisodeDone:    6,
}

// dramaWorkflowSnapshot 把已有的作品、分集、收件箱和队列状态聚合成项目级读模型。
// 它不改变调度策略，只统一页面对当前工作流的解释。
func dramaWorkflowSnapshot(summary DramaSummary) DramaWorkflowSnapshot {
	total := len(summary.Episodes)
	completed := 0
	for _, episode := range summary.Episodes {
		if episode.Stage == model.DramaEpisodeDone && !episode.FinalStale {
			completed++
		}
	}

	runningJobs := summary.JobCounts[model.DramaJobRunning]
	queuedJobs := summary.JobCounts[model.DramaJobQueued]
	reviewItems := 0
	for _, item := range summary.Inbox {
		if item.Kind == "review" {
			reviewItems++
		}
	}

	steps := []DramaWorkflowStep{
		dramaWorkflowStep("script", "剧本", summary.Episodes, func(episode DramaEpisodeRow) bool {
			return dramaWorkflowStageRank[episode.Stage] >= dramaWorkflowStageRank[model.DramaEpisodePrompts]
		}),
		dramaWorkflowStep("prompts", "提示词", summary.Episodes, func(episode DramaEpisodeRow) bool {
			return episode.Stats.Segments > 0 && episode.Stats.PromptReady >= episode.Stats.Segments
		}),
		dramaWorkflowStep("media", "视频", summary.Episodes, func(episode DramaEpisodeRow) bool {
			return episode.Stats.Segments > 0 && episode.Stats.VideoReady >= episode.Stats.Segments
		}),
		dramaWorkflowStep("final", "成片", summary.Episodes, func(episode DramaEpisodeRow) bool {
			return episode.Stage == model.DramaEpisodeDone && !episode.FinalStale
		}),
	}

	progress := 0
	if total > 0 {
		for _, step := range steps {
			progress += step.Done
		}
		progress = progress * 100 / (total * len(steps))
	}

	phase, phaseLabel := dramaWorkflowPhase(summary.Production.NextAction.Action, runningJobs+queuedJobs)
	if phase == dramaWorkflowWriting || phase == dramaWorkflowReview || phase == dramaWorkflowMedia {
		preferred := map[string]string{dramaWorkflowMedia: "media", dramaWorkflowReview: "prompts"}[phase]
		if phase == dramaWorkflowReview && summary.Production.Settings.ReviewMode == DramaReviewSample && summary.Production.NextAction.NextSegmentIndex == nil {
			preferred = "final"
		}
		for index := range steps {
			if preferred != "" && steps[index].Key == preferred || preferred == "" && steps[index].State != "done" {
				steps[index].State = "active"
				break
			}
		}
	}
	markDramaWorkflowStepBlocked(steps, summary)
	return DramaWorkflowSnapshot{
		Phase:              phase,
		PhaseLabel:         phaseLabel,
		Progress:           progress,
		CompletedEpisodes:  completed,
		TotalEpisodes:      total,
		RunningJobs:        runningJobs,
		QueuedJobs:         queuedJobs,
		FailedItems:        summary.InboxFailureCount,
		ReviewItems:        reviewItems,
		AwaitingMediaCount: summary.Production.NextAction.AwaitingMediaCount,
		Steps:              steps,
		PrimaryAction:      summary.Production.NextAction,
	}
}

func dramaWorkflowStep(key, label string, episodes []DramaEpisodeRow, doneWhen func(DramaEpisodeRow) bool) DramaWorkflowStep {
	done := 0
	for _, episode := range episodes {
		if doneWhen(episode) {
			done++
		}
	}

	state := "todo"
	if len(episodes) > 0 && done == len(episodes) {
		state = "done"
	}
	return DramaWorkflowStep{Key: key, Label: label, State: state, Done: done, Total: len(episodes), Detail: fmt.Sprintf("%d/%d 集", done, len(episodes))}
}

func markDramaWorkflowStepBlocked(steps []DramaWorkflowStep, summary DramaSummary) {
	counts := map[string]int{}
	for _, item := range summary.Inbox {
		if item.Severity != "error" {
			continue
		}
		key := "media"
		if item.Kind == "segment_failed" && item.Media == "prompt" {
			key = "prompts"
		} else if item.Kind == "episode_error" {
			key = "script"
			if episode, found := dramaEpisodeByID(summary.Episodes, item.EpisodeID); found && (episode.Stage == model.DramaEpisodeRender || episode.Stage == model.DramaEpisodeDone) {
				key = "final"
			}
		}
		counts[key]++
	}
	for index := range steps {
		count := counts[steps[index].Key]
		if count == 0 {
			continue
		}
		steps[index].State = "blocked"
		steps[index].Detail = fmt.Sprintf("%d 项待处理", count)
	}
	if len(counts) > 0 || summary.Production.NextAction.Action == DramaNextActionResume || summary.Production.Status != model.DramaStatusPaused || summary.Production.PauseReason == "" {
		return
	}
	for index := range steps {
		if steps[index].State == "done" {
			continue
		}
		steps[index].State = "blocked"
		steps[index].Detail = summary.Production.PauseReason
		return
	}
}

func dramaWorkflowPhase(action string, activeJobs int64) (string, string) {
	switch action {
	case DramaNextActionStart:
		return dramaWorkflowSetup, "准备开始"
	case DramaNextActionComplete:
		return dramaWorkflowFinal, "全部完成"
	case DramaNextActionEditFinal:
		return dramaWorkflowFinal, "待本机合成"
	case DramaNextActionResume:
		return "paused", "制作已暂停"
	case DramaNextActionBlocked, DramaNextActionRetryFailed:
		return dramaWorkflowBlocked, "需要处理"
	case DramaNextActionReview:
		return dramaWorkflowReview, "等待确认"
	case DramaNextActionReleaseMedia:
		return dramaWorkflowMedia, "等待放行"
	}
	if activeJobs > 0 {
		return dramaWorkflowWriting, "自动制作中"
	}
	return dramaWorkflowWriting, "等待调度"
}
