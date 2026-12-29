package app

import (
	"encoding/json"
	"errors"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"
)

func dramaSceneRetryTaskID(parentID string) string {
	return uuid.NewSHA1(uuid.NameSpaceOID, []byte("drama_scene_split_retry:"+parentID)).String()
}

type preparedDramaSceneDurationRetry struct {
	meta  dramaSceneSplitMetadata
	shots []production.ScriptShot
	task  *model.Task
	order *model.BillingOrder
}

func (s *Service) prepareDramaSceneDurationRetry(task *model.Task, resultJSON []byte) *preparedDramaSceneDurationRetry {
	if task.Type != "canvas_text" || task.Status != model.TaskStatusRunning {
		return nil
	}
	meta, err := dramaSceneTaskMetadata(task)
	if err != nil || meta.DurationRetry == nil {
		return nil
	}
	retry := meta.DurationRetry
	selected, _, err := dramaRoute(s.repo, "split", retry.Model, &retry.ThinkingLevel)
	if err != nil || !dramaSameChoice(selected, retry.Model) {
		return nil
	}
	text, err := dramaTaskText(&model.Task{ResultJSON: string(resultJSON)})
	if err != nil {
		return nil
	}
	shots, err := production.ParseSceneScript(text)
	if err != nil || len(shots) != meta.TargetShotCount || len(shots) >= retry.MaxShots {
		return nil
	}
	prompt := retry.Rules.GeneratedShotRetryPrompt(shots)
	if prompt == "" {
		return nil
	}
	// Only a task created by the scene split endpoint has a bound take. Public
	// canvas tasks cannot authorize follow-up billing through their metadata.
	if _, err := s.repo.DramaSceneSplitTakeForTask(task.ProjectID, meta.ShotIDs[0], task.ID); err != nil {
		return nil
	}
	config := map[string]any{}
	if retry.Model.ChannelID != "" {
		config["channelId"], config["model"], config["channelModelKey"] = retry.Model.ChannelID, retry.Model.ModelKey, retry.Model.ModelKey
	}
	input := map[string]any{
		"mode": "text", "prompt": prompt, "config": config,
		"textOptions": map[string]any{"stream": true, "thinkingLevel": retry.ThinkingLevel},
		"metadata":    map[string]any{"source": "drama_scene_split_retry", "episodeId": meta.EpisodeID},
	}
	prepare := &creationTaskPreparation{}
	child, err := s.CreateTask(task.UserID, CreateTaskRequest{
		ProjectID: task.ProjectID, Type: "canvas_text", Operation: "text", Prompt: prompt, Input: input,
		LogicalModelID: retry.Model.LogicalModelID, Model: retry.Model.ModelKey,
		admission: &taskAdmission{ID: dramaSceneRetryTaskID(task.ID), MaxCharge: retry.MaxCharge, DeferActiveLimit: true}, creationPrepare: prepare,
	})
	if err != nil {
		return nil
	}
	var normalized map[string]any
	if err := json.Unmarshal([]byte(child.InputJSON), &normalized); err != nil {
		return nil
	}
	if err := s.protectTaskSecrets(normalized); err != nil {
		return nil
	}
	encoded, err := json.Marshal(normalized)
	if err != nil {
		return nil
	}
	child.InputJSON = string(encoded)
	if prepare.Order != nil {
		child.BillingOrderID = prepare.Order.ID
	}
	return &preparedDramaSceneDurationRetry{meta: meta, shots: shots, task: child, order: prepare.Order}
}

func (s *Service) saveDramaSceneDurationRetry(repo *repository.Repository, p *model.DramaProduction, retry *preparedDramaSceneDurationRetry, policy RuntimePolicySetting) error {
	// A failed optional retry rolls back to this savepoint so the initial result can still commit.
	return repo.Transaction(func(tx *repository.Repository) error {
		episode, err := tx.DramaEpisode(p.ProjectID, retry.meta.EpisodeID)
		if err != nil {
			return err
		}
		shots, err := tx.DramaShots(episode.ID)
		if err != nil {
			return err
		}
		segments, err := tx.DramaSegments(episode.ID)
		if err != nil {
			return err
		}
		if retry.meta.SourceHash != dramaSceneSourceHash(*p, *episode, shots, segments) {
			return repository.ErrDramaGuideChanged
		}
		before, err := dramaSceneRange(shots, retry.meta.ShotIDs)
		if err != nil {
			return err
		}
		if err := validateDramaSceneSplitDialogue(before, retry.shots); err != nil {
			return err
		}
		cast, err := tx.DramaCasts(p.ProjectID)
		if err != nil {
			return err
		}
		settings := DramaSettings{}
		settings.Storyboard = retry.meta.DurationRetry.Rules
		if _, _, err := s.buildDramaSceneReplacement(settings, shots, before, retry.shots, cast, segments); err != nil {
			return err
		}
		return createTaskWithStorageQuotaRepository(tx, retry.task, retry.order, policy)
	})
}

// effectiveDramaSceneSplitShots is shared by preview and adoption so the
// resulting plan cannot change between the two views.
func effectiveDramaSceneSplitShots(repo *repository.Repository, task *model.Task, meta dramaSceneSplitMetadata, shots []production.ScriptShot) ([]production.ScriptShot, model.TaskStatus, error) {
	if meta.DurationRetry == nil {
		return shots, task.Status, nil
	}
	retryTask, err := repo.TaskForUser(task.UserID, dramaSceneRetryTaskID(task.ID))
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return shots, task.Status, nil
	}
	if err != nil {
		return nil, task.Status, err
	}
	if retryTask.ProjectID != task.ProjectID {
		return shots, task.Status, nil
	}
	switch retryTask.Status {
	case model.TaskStatusSucceeded:
		text, err := dramaTaskText(retryTask)
		if err == nil {
			retry := meta.DurationRetry
			shots, _ = retry.Rules.ApplyGeneratedShotRetryWithValidation(shots, nil, text, retry.MaxShots, dramaSceneShotContentFits)
		}
	case model.TaskStatusFailed, model.TaskStatusCancelled:
	default:
		return nil, retryTask.Status, nil
	}
	return shots, task.Status, nil
}
