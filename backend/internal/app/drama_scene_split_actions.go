package app

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"
)

func dramaSceneTaskMetadata(task *model.Task) (dramaSceneSplitMetadata, error) {
	var input struct {
		Metadata dramaSceneSplitMetadata `json:"metadata"`
	}
	err := json.Unmarshal([]byte(task.InputJSON), &input)
	if err == nil && (input.Metadata.Source != "drama_scene_split" || len(input.Metadata.ShotIDs) == 0 || input.Metadata.EpisodeID == "" || input.Metadata.SourceHash == "") {
		err = BadAuthRequest("不是有效的段分镜重拆任务")
	}
	return input.Metadata, err
}

func (s *Service) replayDramaSceneSplit(userID, projectID, episodeID string, submission *taskSubmission) (*model.Task, error) {
	task, err := s.repo.TaskForUser(userID, submission.ID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	meta, err := dramaSceneTaskMetadata(task)
	if err != nil || task.ProjectID != projectID || meta.EpisodeID != episodeID || meta.RequestHash != submission.Hash {
		return nil, dramaGuideConflict("同一提交标识的重拆内容不同")
	}
	takes, err := s.repo.DramaTakes(projectID, meta.ShotIDs[0], "scene_split", 100)
	if err != nil {
		return nil, err
	}
	for _, take := range takes {
		if take.TaskID == task.ID {
			return taskForOutput(*task), nil
		}
	}
	return nil, dramaGuideConflict("重拆任务缺少真实段来源绑定")
}

func (s *Service) ExecuteDramaSceneSplit(userID, projectID, episodeID string, req DramaSceneSplitRequest) (*model.Task, error) {
	if _, _, err := s.dramaForUser(userID, projectID); err != nil {
		return nil, err
	}
	if req.ConfirmationToken == "" || req.ClientOperationID == "" {
		return nil, BadAuthRequest("请先预检并确认重拆报价")
	}
	submission, err := newTaskSubmission(userID, req.ClientOperationID, "drama_scene_split", []any{projectID, episodeID, req})
	if err != nil {
		return nil, err
	}
	if task, err := s.replayDramaSceneSplit(userID, projectID, episodeID, submission); task != nil || err != nil {
		return task, err
	}
	plan, err := s.prepareDramaSceneSplit(s.repo, userID, projectID, episodeID, req)
	if err != nil {
		return nil, dramaGuideError(err)
	}
	if !plan.view.Ready || plan.view.ConfirmationToken != req.ConfirmationToken {
		return nil, dramaGuideConflict("本段镜头、要求或报价已变化，请重新预检")
	}
	plan.metadata.RequestHash = submission.Hash
	plan.request.Input["metadata"] = plan.metadata
	prepare := &creationTaskPreparation{}
	plan.request.creationPrepare, plan.request.admission = prepare, &taskAdmission{ID: submission.ID, MaxCharge: plan.initialCharge}
	task, err := s.CreateTask(userID, plan.request)
	if err != nil {
		return nil, err
	}
	var input map[string]any
	if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		return nil, err
	}
	if err := s.protectTaskSecrets(input); err != nil {
		return nil, err
	}
	encoded, err := json.Marshal(input)
	if err != nil {
		return nil, err
	}
	task.InputJSON = string(encoded)
	if prepare.Order != nil {
		task.BillingOrderID = prepare.Order.ID
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		return nil, err
	}
	s.storageMu.Lock()
	err = s.repo.Transaction(func(repo *repository.Repository) error {
		if _, err := repo.DramaProductionForUpdate(projectID); err != nil {
			return err
		}
		fresh, err := s.prepareDramaSceneSplit(repo, userID, projectID, episodeID, req)
		if err != nil {
			return err
		}
		if !fresh.view.Ready || fresh.view.ConfirmationToken != req.ConfirmationToken {
			return repository.ErrDramaGuideChanged
		}
		if err := createTaskWithStorageQuotaRepository(repo, task, prepare.Order, policy); err != nil {
			return err
		}
		return repo.CreateDramaTake(&model.DramaTake{ID: newID(), ProjectID: projectID, OwnerID: plan.metadata.ShotIDs[0], Kind: "scene_split", TaskID: task.ID, Prompt: task.Prompt, CreatedAt: time.Now()})
	})
	s.storageMu.Unlock()
	if err != nil {
		if task, replayErr := s.replayDramaSceneSplit(userID, projectID, episodeID, submission); task != nil || replayErr != nil {
			return task, replayErr
		}
		return nil, dramaGuideError(err)
	}
	s.wakeTaskDispatcher()
	return taskForOutput(*task), nil
}

type DramaSceneSplitResult struct {
	TakeID      string                    `json:"takeId"`
	TaskID      string                    `json:"taskId"`
	ShotIDs     []string                  `json:"shotIds"`
	Status      model.TaskStatus          `json:"status"`
	Progress    int                       `json:"progress"`
	Text        string                    `json:"text,omitempty"`
	ModelOutput bool                      `json:"modelOutput,omitempty"`
	Error       string                    `json:"error,omitempty"`
	Stale       bool                      `json:"stale"`
	Applied     bool                      `json:"applied"`
	Snapshot    *model.DramaSceneRevision `json:"snapshot,omitempty"`
}

func (s *Service) DramaSceneSplits(userID, projectID, episodeID string) ([]DramaSceneSplitResult, error) {
	_, p, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return nil, err
	}
	episode, err := s.repo.DramaEpisode(projectID, episodeID)
	if err != nil {
		return nil, err
	}
	shots, err := s.repo.DramaShots(episodeID)
	if err != nil {
		return nil, err
	}
	segments, err := s.repo.DramaSegments(episodeID)
	if err != nil {
		return nil, err
	}
	takes, err := s.repo.DramaSceneSplitTakes(projectID, episodeID)
	if err != nil {
		return nil, err
	}
	rules := dramaEpisodeSettings(parseDramaSettings(p.SettingsJSON), *episode).Storyboard
	result := []DramaSceneSplitResult{}
	for _, take := range takes {
		task, err := s.repo.TaskForUser(userID, take.TaskID)
		if err != nil {
			return nil, err
		}
		meta, err := dramaSceneTaskMetadata(task)
		if err != nil || meta.EpisodeID != episodeID || take.OwnerID != meta.ShotIDs[0] || task.ProjectID != projectID {
			return nil, BadAuthRequest("重拆任务来源不一致")
		}
		_, scopeErr := dramaSceneRange(shots, meta.ShotIDs)
		row := DramaSceneSplitResult{TakeID: take.ID, TaskID: task.ID, ShotIDs: meta.ShotIDs, Status: task.Status, Progress: task.Progress, Error: publicTaskMessage(task.Error, task.Model), Stale: scopeErr != nil || meta.SourceHash != dramaSceneSourceHash(*p, *episode, shots, segments)}
		snapshot, err := s.repo.DramaSceneRevision(projectID, task.ID)
		if err == nil {
			row.Applied, row.Snapshot = true, snapshot
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, err
		}
		if task.Status == model.TaskStatusSucceeded {
			row.Text, err = dramaTaskText(task)
			if err != nil {
				row.Error = err.Error()
			} else if row.Applied || !row.Stale {
				s.populateDramaSceneSplitResult(task, meta, rules, snapshot, shots, &row)
			} else if meta.DurationRetry != nil {
				if _, status, retryErr := effectiveDramaSceneSplitShots(s.repo, task, meta, nil); retryErr == nil && status != task.Status {
					row.Status, row.Progress, row.Text = status, 0, ""
				}
			}
		}
		result = append(result, row)
	}
	return result, nil
}

func (s *Service) populateDramaSceneSplitResult(task *model.Task, meta dramaSceneSplitMetadata, rules production.StoryboardSettings, snapshot *model.DramaSceneRevision, current []model.DramaShot, row *DramaSceneSplitResult) {
	shots, err := production.ParseSceneScript(row.Text)
	if err != nil {
		row.ModelOutput = true
		if !row.Applied {
			row.Error = "重拆结果无法解析：" + err.Error()
		}
		return
	}
	shots, status, err := effectiveDramaSceneSplitShots(s.repo, task, meta, shots)
	if err != nil {
		row.Error = "重拆结果读取失败"
		return
	}
	if status != task.Status {
		row.Status, row.Progress, row.Text = status, 0, ""
		return
	}
	if row.Applied {
		row.Text, row.ModelOutput = dramaSceneSplitAppliedText(row.Text, shots, snapshot, current)
		return
	}
	if meta.DurationRetry != nil {
		rules = meta.DurationRetry.Rules
	}
	durations := dramaStoryboardDurations(rules, shots, false)
	row.Text, err = dramaSceneSplitTextWithDurations(shots, durations)
	if err != nil {
		row.Error, row.ModelOutput = err.Error(), true
	}
}

func dramaSceneSplitAppliedText(raw string, shots []production.ScriptShot, snapshot *model.DramaSceneRevision, current []model.DramaShot) (text string, modelOutput bool) {
	var durations []int64
	if snapshot.NewShotDurationsJSON == "" {
		durations = legacyDramaSceneDurations(snapshot, current)
	} else if json.Unmarshal([]byte(snapshot.NewShotDurationsJSON), &durations) != nil {
		return raw, true
	}
	if len(durations) != len(shots) {
		return raw, true
	}
	for _, duration := range durations {
		if duration <= 0 {
			return raw, true
		}
	}
	text, err := dramaSceneSplitTextWithDurations(shots, durations)
	if err != nil {
		return raw, true
	}
	return text, false
}

func legacyDramaSceneDurations(snapshot *model.DramaSceneRevision, current []model.DramaShot) []int64 {
	var ids []string
	if snapshot.CreatedAt.IsZero() || json.Unmarshal([]byte(snapshot.NewShotIDsJSON), &ids) != nil {
		return nil
	}
	byID := make(map[string]model.DramaShot, len(current))
	for _, shot := range current {
		byID[shot.ID] = shot
	}
	durations := make([]int64, len(ids))
	for i, id := range ids {
		shot, exists := byID[id]
		if !exists || shot.UpdatedAt.IsZero() || shot.UpdatedAt.After(snapshot.CreatedAt) {
			return nil
		}
		durations[i] = shot.DurationMs
	}
	return durations
}

func dramaSceneSplitTextWithDurations(shots []production.ScriptShot, durations []int64) (string, error) {
	for i, duration := range durations {
		shots[i].DurationSeconds = float64(duration) / 1000
	}
	encoded, err := json.Marshal(struct {
		Shots []production.ScriptShot `json:"shots"`
	}{Shots: shots})
	return string(encoded), err
}

type DramaSceneSplitAdoptRequest struct {
	ExpectedRevision *int64 `json:"expectedRevision"`
	EpisodeRevision  *int64 `json:"episodeRevision"`
	TakeID           string `json:"takeId"`
}

type dramaSceneSpeech struct{ speaker, dialogue string }

func dramaSceneDialogue(shots []model.DramaShot) []dramaSceneSpeech {
	var runs []dramaSceneSpeech
	var dialogue strings.Builder
	var speaker string
	flush := func() {
		if dialogue.Len() > 0 {
			runs = append(runs, dramaSceneSpeech{speaker, strings.TrimSpace(dialogue.String())})
			dialogue.Reset()
		}
	}
	for _, shot := range shots {
		if strings.TrimSpace(shot.Dialogue) == "" {
			continue
		}
		if shot.Speaker != speaker {
			flush()
			speaker = shot.Speaker
		}
		dialogue.WriteString(shot.Dialogue)
	}
	flush()
	return runs
}

func validateDramaSceneSplitDialogue(before []model.DramaShot, scripted []production.ScriptShot) error {
	initialDialogue := make([]model.DramaShot, len(scripted))
	for i, shot := range scripted {
		initialDialogue[i].Speaker, initialDialogue[i].Dialogue = shot.Speaker, shot.Dialogue
	}
	if !slices.Equal(dramaSceneDialogue(before), dramaSceneDialogue(initialDialogue)) {
		return BadAuthRequest("重拆结果改写、增减了台词或说话人，已保留原分镜，请重新生成")
	}
	return nil
}

func (s *Service) AdoptDramaSceneSplit(userID, projectID, episodeID string, req DramaSceneSplitAdoptRequest) (DramaSummary, error) {
	if _, _, err := s.dramaForUser(userID, projectID); err != nil {
		return DramaSummary{}, err
	}
	if req.ExpectedRevision == nil || req.EpisodeRevision == nil || req.TakeID == "" {
		return DramaSummary{}, BadAuthRequest("请刷新当前版本并选择重拆结果")
	}
	release, err := s.lockDramaSchedule(projectID)
	if err != nil {
		return DramaSummary{}, err
	}
	defer func() {
		if release != nil {
			release()
		}
	}()
	err = s.withDramaStoryboardEdit(projectID, req.ExpectedRevision, true, func(repo *repository.Repository) error {
		p, err := repo.DramaProduction(projectID)
		if err != nil {
			return err
		}
		episode, err := repo.DramaEpisode(projectID, episodeID)
		if err != nil {
			return err
		}
		if episode.Revision != *req.EpisodeRevision {
			return repository.ErrDramaGuideChanged
		}
		takes, err := repo.DramaSceneSplitTakes(projectID, episodeID)
		if err != nil {
			return err
		}
		var selected *model.DramaTake
		for i := range takes {
			if takes[i].ID == req.TakeID {
				selected = &takes[i]
			}
		}
		if selected == nil {
			return BadAuthRequest("重拆结果不属于本集")
		}
		task, err := repo.TaskForUser(userID, selected.TaskID)
		if err != nil {
			return err
		}
		meta, err := dramaSceneTaskMetadata(task)
		if err != nil || meta.EpisodeID != episodeID || selected.OwnerID != meta.ShotIDs[0] || task.ProjectID != projectID || task.Status != model.TaskStatusSucceeded {
			return BadAuthRequest("只能采用本段已成功的重拆结果")
		}
		if _, err := repo.DramaSceneRevision(projectID, task.ID); err == nil {
			return dramaGuideConflict("该结果已采用，请刷新当前分镜")
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		active, err := repo.DramaSceneSplitActive(projectID, episodeID)
		if err != nil {
			return err
		}
		if active {
			return dramaGuideConflict("有文字或媒体任务正在进行，请完成后再采用")
		}
		all, err := repo.DramaShots(episodeID)
		if err != nil {
			return err
		}
		segments, err := repo.DramaSegments(episodeID)
		if err != nil {
			return err
		}
		if meta.SourceHash != dramaSceneSourceHash(*p, *episode, all, segments) {
			return dramaGuideConflict("原分镜、配置或段状态已变化，旧结果保留在历史中，请重新重拆")
		}
		before, err := dramaSceneRange(all, meta.ShotIDs)
		if err != nil {
			return err
		}
		text, err := dramaTaskText(task)
		if err != nil {
			return err
		}
		scripted, err := production.ParseSceneScript(text)
		if err != nil {
			return BadAuthRequest("重拆结果无法解析：" + err.Error())
		}
		if len(scripted) != meta.TargetShotCount {
			return BadAuthRequest("重拆结果镜头数与确认目标不一致，请重新生成")
		}
		if err := validateDramaSceneSplitDialogue(before, scripted); err != nil {
			return err
		}
		scripted, status, err := effectiveDramaSceneSplitShots(repo, task, meta, scripted)
		if err != nil {
			return err
		}
		if status != task.Status {
			return dramaGuideConflict("超时镜头正在重拆，请完成后再采用")
		}
		cast, err := repo.DramaCasts(projectID)
		if err != nil {
			return err
		}
		settings := dramaEpisodeSettings(parseDramaSettings(p.SettingsJSON), *episode)
		if meta.DurationRetry != nil {
			settings.Storyboard = meta.DurationRetry.Rules
		}
		after, affected, err := s.buildDramaSceneReplacement(settings, all, before, scripted, cast, segments)
		if err != nil {
			return err
		}
		if p.GuideStep == model.DramaGuideAssets {
			if err := deferUnstartedDramaStoryboards(repo, p, episode.ID); err != nil {
				return err
			}
		}
		return repo.ReplaceDramaScene(*episode, before, after, affected, model.DramaSceneRevision{ID: newID(), ProjectID: projectID, EpisodeID: episodeID, TaskID: task.ID, TakeID: selected.ID, CreatedAt: time.Now()})
	})
	if err != nil {
		return DramaSummary{}, dramaLookupError(err)
	}
	release()
	release = nil
	return s.DramaSummary(userID, projectID)
}
