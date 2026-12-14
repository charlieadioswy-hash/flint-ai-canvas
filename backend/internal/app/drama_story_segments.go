package app

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"
)

type dramaStoryboardDraft struct {
	ID                string                    `json:"id"`
	Revision          int64                     `json:"revision"`
	Snapshot          string                    `json:"snapshot"`
	Story             bool                      `json:"story"`
	Shots             []production.ScriptShot   `json:"shots"`
	Groups            []production.StorySegment `json:"groups"`
	Hints             []production.ScriptCast   `json:"hints"`
	Info              production.ScriptEpisode  `json:"info"`
	Imported          bool                      `json:"imported"`
	OriginalShotCount int                       `json:"originalShotCount,omitempty"`
}

type DramaStoryboardDraftRequest struct {
	ID     string                    `json:"id"`
	Groups []production.StorySegment `json:"groups"`
}

type DramaStoryboardDraftView struct {
	ID                   string                    `json:"id"`
	Story                bool                      `json:"story"`
	Groups               []production.StorySegment `json:"groups"`
	Shots                []production.ScriptShot   `json:"shots"`
	Durations            []int64                   `json:"durations"`
	DialogueCheck        *DramaDialogueCheck       `json:"dialogueCheck,omitempty"`
	Stale                bool                      `json:"stale,omitempty"`
	Error                string                    `json:"error,omitempty"`
	Blocked              bool                      `json:"blocked,omitempty"`
	TailCompleted        bool                      `json:"tailCompleted,omitempty"`
	Recovered            bool                      `json:"recovered,omitempty"`
	VideoDurationWarning string                    `json:"videoDurationWarning,omitempty"`
}

const dramaStoryboardStaleMessage = "当前原文、分镜或视频已更新，请重新编排以预览最新影响"
const dramaLegacyMissingDialoguePrefix = "新稿遗漏 "

func dramaDraftDialogues(shots []production.ScriptShot) []string {
	dialogues := make([]string, 0, len(shots))
	for _, shot := range shots {
		dialogues = append(dialogues, shot.Dialogue)
	}
	return dialogues
}

func readDramaStoryboardSource(episode *model.DramaEpisode, chapters []production.Chapter) ([]production.ScriptShot, error) {
	if production.NormalizeSourceFormat(episode.SourceFormat) != production.SourceStoryboard {
		return nil, nil
	}
	texts := make([]string, 0, len(chapters))
	for _, chapter := range chapters {
		texts = append(texts, chapter.Text)
	}
	parse := production.ParseStoryboardSource
	if episode.Passthrough {
		parse = production.ParsePassthroughStoryboard
	}
	shots, err := parse(strings.Join(texts, "\n"))
	if err != nil {
		return nil, BadAuthRequest(err.Error())
	}
	if shots == nil {
		return nil, nil
	}
	if err := production.ValidateScriptShotLimit(len(shots)); err != nil {
		return nil, BadAuthRequest(err.Error())
	}
	return shots, nil
}

func dramaStoryboardDurations(settings production.StoryboardSettings, shots []production.ScriptShot, imported bool) []int64 {
	duration := settings.ShotMs
	if imported {
		duration = settings.ImportedShotMs
	}
	durations := make([]int64, len(shots))
	for i, shot := range shots {
		durations[i] = duration(shot.DurationSeconds, shot.Dialogue)
	}
	return durations
}

func legacyGeneratedShotDurationError(rules production.StoryboardSettings, shots []production.ScriptShot) error {
	for i, shot := range shots {
		if ms := rules.SpokenMs(shot.Dialogue); ms > production.GeneratedShotMaxMs {
			return fmt.Errorf("第 %d 镜台词约需 %g 秒，超过单镜 %d 秒上限，请在原文停顿处拆到连续镜头", i+1, float64(ms)/1000, production.GeneratedShotMaxMs/1000)
		}
	}
	return nil
}

func validateDramaGeneratedShotCount(rules production.StoryboardSettings, count int) error {
	if rules.HasFixedShotCount() && count != rules.TargetShotCount {
		return fmt.Errorf("模型返回 %d 镜，未满足固定的 %d 镜，请调整镜头数或重新生成新稿", count, rules.TargetShotCount)
	}
	return nil
}

func (d dramaStoryboardDraft) validateShotCount(rules production.StoryboardSettings, imported bool) error {
	if imported {
		return nil
	}
	count := d.OriginalShotCount
	if count == 0 {
		count = len(d.Shots)
	}
	return validateDramaGeneratedShotCount(rules, count)
}

func failedFirstDramaStoryboardDraft(tx *repository.Repository, episode *model.DramaEpisode, job *model.DramaJob) (*dramaStoryboardDraft, error) {
	if episode.Stage != model.DramaEpisodeScript || episode.ShotCount != 0 || episode.StoryboardDraftJSON == "" {
		return nil, nil
	}
	var draft dramaStoryboardDraft
	if json.Unmarshal([]byte(episode.StoryboardDraftJSON), &draft) != nil || draft.ID == "" {
		return nil, nil
	}
	if job == nil {
		var err error
		job, err = tx.DramaJob(episode.ProjectID, draft.ID)
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
	}
	var payload dramaRevisionPayload
	if job.ID != draft.ID || job.EpisodeID != episode.ID || job.Kind != model.DramaJobScript || job.Status != model.DramaJobFailed || !job.ResultUnusable() ||
		json.Unmarshal([]byte(job.PayloadJSON), &payload) != nil || payload.Preview {
		return nil, nil
	}
	return &draft, nil
}

// Reuse a paid first compilation that was rejected solely for incomplete dialogue.
// Explicit previews and drafts based on older source text still follow the normal apply flow.
func (r *dramaRun) applyLegacyMissingDialogueDraft(episode *model.DramaEpisode) error {
	draft, err := failedFirstDramaStoryboardDraft(r.s.repo, episode, nil)
	if err != nil || draft == nil {
		return err
	}
	usable, err := usableFailedDramaStoryboardDraft(r.s.repo, r.production, episode, draft)
	if err != nil || !usable {
		return err
	}
	rules := dramaEpisodeSettings(r.settings, *episode).Storyboard
	imported := draft.Imported || production.NormalizeSourceFormat(episode.SourceFormat) == production.SourceStoryboard
	var groups []production.StorySegment
	if draft.Story {
		durations := dramaStoryboardDurations(rules, draft.Shots, imported)
		groups = production.CompleteStorySegmentTail(draft.Groups, draft.Shots, durations)
	}
	return r.applyScriptShotsWithDraft(episode, draft.Shots, draft.Hints, draft.Info, draft.Imported, groups, draft, nil)
}

func keepFailedDramaStoryboardDraft(tx *repository.Repository, p *model.DramaProduction, recoverableDrafts *int) repository.KeepDramaScriptDraft {
	return func(episode *model.DramaEpisode, job *model.DramaJob) (bool, error) {
		if episode.RewriteReviewRequired {
			keep, err := retryDramaScriptTimingJob(tx, p.UserID, episode, job)
			if err != nil || keep {
				if err == nil && job.Status == model.DramaJobRunning {
					(*recoverableDrafts)++
				}
				return keep, err
			}
		}
		draft, err := failedFirstDramaStoryboardDraft(tx, episode, job)
		if err != nil || draft == nil {
			return false, err
		}
		keep, err := usableFailedDramaStoryboardDraft(tx, p, episode, draft)
		if keep && strings.HasPrefix(episode.Error, dramaLegacyMissingDialoguePrefix) {
			// The scheduler can apply these paid drafts when a paused production resumes.
			(*recoverableDrafts)++
		}
		return keep, err
	}
}

func usableFailedDramaStoryboardDraft(tx *repository.Repository, p *model.DramaProduction, episode *model.DramaEpisode, draft *dramaStoryboardDraft) (bool, error) {
	missingDialogue := strings.HasPrefix(episode.Error, dramaLegacyMissingDialoguePrefix)
	if (!draft.Story && !missingDialogue) || draft.Revision != episode.Revision || draft.Snapshot == "" {
		return false, nil
	}
	rules := dramaEpisodeSettings(parseDramaSettings(p.SettingsJSON), *episode).Storyboard
	imported := draft.Imported || production.NormalizeSourceFormat(episode.SourceFormat) == production.SourceStoryboard
	if draft.validateShotCount(rules, imported) != nil {
		return false, nil
	}
	durations := dramaStoryboardDurations(rules, draft.Shots, imported)
	if draft.Story {
		if groupingErr := production.ValidateStorySegments(draft.Groups, durations); groupingErr != nil {
			if !missingDialogue && episode.Error != groupingErr.Error() && (imported || !matchesLegacyDramaDurationError(episode.Error, rules, draft.Shots)) {
				return false, nil
			}
			groups := production.CompleteStorySegmentTail(draft.Groups, draft.Shots, durations)
			if production.ValidateStorySegments(groups, durations) != nil {
				return false, nil
			}
		} else if !missingDialogue && (imported || !matchesLegacyDramaDurationError(episode.Error, rules, draft.Shots)) {
			return false, nil
		}
	}
	snapshot, err := dramaStoryboardSnapshot(tx, episode)
	return err == nil && draft.Snapshot == snapshot, err
}

func matchesLegacyDramaDurationError(message string, rules production.StoryboardSettings, shots []production.ScriptShot) bool {
	if timingFailure := legacyGeneratedShotDurationError(rules, shots); timingFailure != nil && message == timingFailure.Error() {
		return true
	}
	if rules.Pacing == production.PacingFiveSeconds {
		for i, shot := range shots {
			if spoken := rules.SpokenMs(shot.Dialogue); spoken > production.GeneratedShotTargetMs {
				return message == fmt.Sprintf("第 %d 镜台词约需 %.1f 秒，请在原文停顿处拆到连续镜头", i+1, float64(spoken)/1000)
			}
		}
	}
	return false
}

func assignDramaStorySegments(shots []model.DramaShot, groups []production.StorySegment) error {
	durations := make([]int64, len(shots))
	for i, shot := range shots {
		durations[i] = shot.DurationMs
	}
	if err := production.ValidateStorySegments(groups, durations); err != nil {
		return err
	}
	for groupIndex, group := range groups {
		title := strings.TrimSpace(group.Title)
		for i := group.FirstShot - 1; i < group.LastShot; i++ {
			shots[i].StoryIndex, shots[i].StoryTitle = groupIndex+1, title
			shots[i].SegmentIndex, shots[i].SegmentTitle = groupIndex, title
		}
	}
	return nil
}

type dramaStoryboardChapterSnapshot struct {
	ID         string `json:"id"`
	Title      string `json:"title"`
	SourceText string `json:"sourceText"`
}

func dramaStoryboardSnapshot(repo *repository.Repository, episode *model.DramaEpisode) (string, error) {
	units, err := repo.DramaChaptersByIDs(episode.ProjectID, decodeStringList(episode.ChapterIDsJSON))
	if err != nil {
		return "", err
	}
	return dramaStoryboardSnapshotWithChapters(repo, episode, units)
}

func dramaStoryboardSnapshotWithChapters(repo *repository.Repository, episode *model.DramaEpisode, units []model.ProjectUnit) (string, error) {
	shots, err := repo.DramaShots(episode.ID)
	if err != nil {
		return "", err
	}
	segments, err := repo.DramaSegments(episode.ID)
	if err != nil {
		return "", err
	}
	chapters := make([]dramaStoryboardChapterSnapshot, 0, len(units))
	for _, unit := range units {
		chapters = append(chapters, dramaStoryboardChapterSnapshot{ID: unit.ID, Title: unit.Title, SourceText: unit.SourceText})
	}
	encoded, err := json.Marshal([]any{episode.Revision, production.NormalizeSourceFormat(episode.SourceFormat), episode.SettingsJSON, episode.ChapterIDsJSON, chapters, shots, segments})
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%x", sha256.Sum256(encoded)), nil
}

func checkDramaStoryEdit(shots []model.DramaShot, index int, delta int64) error {
	if index == 0 {
		return nil
	}
	total := delta
	for _, shot := range shots {
		if shot.StoryIndex == index {
			total += shot.DurationMs
		}
	}
	if total < production.MinStorySegmentMs {
		return BadAuthRequest(fmt.Sprintf("第 %d 剧情段至少需要 10 秒，本次调整后还差 %g 秒", index, float64(production.MinStorySegmentMs-total)/1000))
	}
	return nil
}

func queueDramaStoryboardDraft(tx *repository.Repository, p *model.DramaProduction, episode *model.DramaEpisode, source dramaStoryboardSource) error {
	jobs, err := tx.DramaJobsByStatus(episode.ProjectID, model.DramaJobQueued, model.DramaJobRunning)
	if err != nil {
		return err
	}
	for _, job := range jobs {
		if job.Kind == model.DramaJobScript && job.EpisodeID == episode.ID {
			return nil
		}
	}
	snapshot, err := dramaStoryboardSnapshotWithChapters(tx, episode, source.chapters)
	if err != nil {
		return err
	}
	settings := dramaEpisodeSettings(parseDramaSettings(p.SettingsJSON), *episode)
	storyMode := settings.Storyboard.SegmentMode == production.SegmentStory && !episode.Passthrough
	if !storyMode && source.imported != nil {
		encoded, err := json.Marshal(dramaStoryboardDraft{ID: newID(), Revision: episode.Revision, Snapshot: snapshot, Story: false, Shots: source.imported, Groups: []production.StorySegment{}, Imported: true})
		if err != nil {
			return err
		}
		applied, err := tx.UpdateDramaEpisodeIfRevision(episode.ID, episode.Revision, map[string]any{"storyboard_draft_json": string(encoded)})
		if err != nil {
			return err
		}
		if !applied {
			return repository.ErrDramaGuideChanged
		}
		return nil
	}
	encoded, err := json.Marshal(dramaRevisionPayload{Preview: true, Story: storyMode, Revision: episode.Revision, Snapshot: snapshot})
	if err != nil {
		return err
	}
	applied, err := tx.UpdateDramaEpisodeIfRevision(episode.ID, episode.Revision, map[string]any{"storyboard_draft_json": ""})
	if err != nil {
		return err
	}
	if !applied {
		return repository.ErrDramaGuideChanged
	}
	now := time.Now()
	return tx.CreateDramaJobs([]model.DramaJob{{ID: newID(), ProjectID: episode.ProjectID, EpisodeID: episode.ID, Kind: model.DramaJobScript, Status: model.DramaJobQueued, PayloadJSON: string(encoded), Priority: episodePriority(dramaRankScript, episode.Number), Label: fmt.Sprintf("第 %d 集 分镜新稿", episode.Number), CreatedAt: now, UpdatedAt: now}})
}

func (r *dramaRun) saveStoryboardDraft(episode *model.DramaEpisode, draft dramaStoryboardDraft) error {
	encoded, err := json.Marshal(draft)
	if err != nil {
		return err
	}
	_, err = r.s.repo.UpdateDramaEpisodeIfRevision(episode.ID, draft.Revision, map[string]any{"storyboard_draft_json": string(encoded)})
	return err
}

func (s *Service) dramaStoryboardDraftView(p *model.DramaProduction, episode *model.DramaEpisode, chapters []model.ProjectUnit) *DramaStoryboardDraftView {
	repo := s.repo
	var draft dramaStoryboardDraft
	if episode.StoryboardDraftJSON == "" || json.Unmarshal([]byte(episode.StoryboardDraftJSON), &draft) != nil {
		return nil
	}
	settings := dramaEpisodeSettings(parseDramaSettings(p.SettingsJSON), *episode)
	rules := settings.Storyboard
	imported := draft.Imported || production.NormalizeSourceFormat(episode.SourceFormat) == production.SourceStoryboard
	groups := draft.Groups
	if groups == nil {
		groups = []production.StorySegment{}
	}
	view := &DramaStoryboardDraftView{ID: draft.ID, Story: draft.Story, Groups: groups, Shots: draft.Shots}
	if draft.Imported && episode.Passthrough {
		view.Durations, _ = production.PassthroughTiming(draft.Shots)
	} else {
		view.Durations = dramaStoryboardDurations(rules, draft.Shots, imported)
	}
	if snapshot, err := dramaStoryboardSnapshot(repo, episode); err == nil && draft.Snapshot != "" && draft.Snapshot != snapshot {
		view.Stale = true
		view.Blocked = true
		view.Error = dramaStoryboardStaleMessage
		return view
	}
	if err := draft.validateShotCount(rules, imported); err != nil {
		view.Blocked = true
		view.Error = err.Error()
		return view
	}
	if check, err := dramaDialogueCheckWithRepo(repo, episode.ProjectID, episode, chapters, dramaDraftDialogues(draft.Shots)); err == nil {
		view.DialogueCheck = check
	}
	if !imported {
		if slices.ContainsFunc(view.Durations, func(ms int64) bool { return ms > production.GeneratedShotTargetMs }) {
			if profile, err := s.dramaVideoProfileFor(repo, settings.Models.Video); err == nil && profile.durationSupported {
				limit := profile.maxSeconds()
				for i, duration := range view.Durations {
					if duration > max(production.GeneratedShotTargetMs, int64(limit)*1000) {
						view.VideoDurationWarning = fmt.Sprintf("第 %d 镜保留原镜时长 %g 秒。生成视频时使用所选模型支持的时长，当前视频模型单次最长 %d 秒。", i+1, float64(duration)/1000, limit)
						break
					}
				}
			}
		}
	}
	if draft.Story {
		view.Groups = production.CompleteStorySegmentTail(groups, draft.Shots, view.Durations)
		if err := production.ValidateStorySegments(view.Groups, view.Durations); err != nil {
			view.Error = err.Error()
		} else if !slices.Equal(view.Groups, groups) {
			originalError := production.ValidateStorySegments(groups, view.Durations)
			view.TailCompleted = episode.Error == "" ||
				(originalError != nil && episode.Error == originalError.Error()) ||
				(!imported && matchesLegacyDramaDurationError(episode.Error, rules, draft.Shots))
		}
	}
	if view.Error == "" && episode.Error != "" && (view.TailCompleted || (!imported && matchesLegacyDramaDurationError(episode.Error, rules, draft.Shots))) {
		view.Recovered = true
	}
	return view
}

func (s *Service) ApplyDramaStoryboardDraft(userID, projectID, episodeID string, request DramaStoryboardDraftRequest) (DramaEpisodeDetail, error) {
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return DramaEpisodeDetail{}, err
	}
	release, err := s.lockDramaSchedule(projectID)
	if err != nil {
		return DramaEpisodeDetail{}, err
	}
	defer release()
	p, err := s.repo.DramaProduction(projectID)
	if err != nil {
		return DramaEpisodeDetail{}, err
	}
	if dramaStoryboardConfigurationPending(p) {
		return DramaEpisodeDetail{}, BadAuthRequest("请先完成作品配置与初次资产提取，再应用分镜新稿")
	}
	episode, err := s.repo.DramaEpisode(projectID, episodeID)
	if err != nil {
		return DramaEpisodeDetail{}, dramaLookupError(err)
	}
	if request.ID != "" && episode.StoryboardAppliedID == request.ID {
		return s.DramaEpisodeDetail(userID, projectID, episodeID)
	}
	var draft dramaStoryboardDraft
	if request.ID == "" || json.Unmarshal([]byte(episode.StoryboardDraftJSON), &draft) != nil || draft.ID != request.ID {
		return DramaEpisodeDetail{}, dramaGuideConflict("分镜新稿已变化，请刷新后再应用")
	}
	settings := parseDramaSettings(p.SettingsJSON)
	imported := draft.Imported || production.NormalizeSourceFormat(episode.SourceFormat) == production.SourceStoryboard
	rules := dramaEpisodeSettings(settings, *episode).Storyboard
	if err := draft.validateShotCount(rules, imported); err != nil {
		return DramaEpisodeDetail{}, BadAuthRequest(err.Error())
	}
	var groups []production.StorySegment
	if draft.Story {
		groups = request.Groups
		if groups == nil {
			durations := dramaStoryboardDurations(rules, draft.Shots, imported)
			groups = production.CompleteStorySegmentTail(draft.Groups, draft.Shots, durations)
		}
		if groups == nil {
			groups = []production.StorySegment{}
		}
	}
	run := &dramaRun{s: s, project: project, production: p, settings: settings}
	if err := run.applyScriptShotsWithDraft(episode, draft.Shots, draft.Hints, draft.Info, draft.Imported, groups, &draft, nil); err != nil {
		if issue, ok := err.(*dramaResultIssue); ok {
			return DramaEpisodeDetail{}, BadAuthRequest(issue.Error())
		}
		return DramaEpisodeDetail{}, dramaGuideError(err)
	}
	if err := s.reopenDrama(p); err != nil {
		return DramaEpisodeDetail{}, err
	}
	return s.DramaEpisodeDetail(userID, projectID, episodeID)
}
