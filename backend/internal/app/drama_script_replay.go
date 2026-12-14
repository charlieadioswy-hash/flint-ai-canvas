package app

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func retryDramaScriptTiming(repo *repository.Repository, userID, projectID string) ([]string, error) {
	episodes, err := repo.FailedDramaScriptEpisodes(projectID)
	if err != nil {
		return nil, err
	}
	var keepEpisodes []string
	for _, episode := range episodes {
		job, err := repo.LatestDramaJob(projectID, model.DramaJobScript, episode.ID)
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, err
		}
		keep, err := retryDramaScriptTimingJob(repo, userID, &episode, job)
		if keep {
			keepEpisodes = append(keepEpisodes, episode.ID)
		}
		if err != nil && !errors.Is(err, repository.ErrDramaEpisodeRevisionConflict) && !errors.Is(err, repository.ErrDramaJobChanged) {
			return nil, err
		}
	}
	return keepEpisodes, nil
}

// 时长档位不匹配时只允许重放已结算的分镜。无法核实原任务时保留失败，不重新收费。
func retryDramaScriptTimingJob(repo *repository.Repository, userID string, episode *model.DramaEpisode, job *model.DramaJob) (bool, error) {
	legacyTiming := strings.Contains(episode.Error, "场内镜头不足以支撑所选时长档位") || strings.Contains(episode.Error, "按场景分段并计入模型档位后至少需")
	if job == nil || job.PayloadJSON == "" {
		return legacyTiming, nil
	}
	var payload dramaRevisionPayload
	if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil {
		return false, err
	}
	if !legacyTiming && !payload.TimingFailed {
		return false, nil
	}
	if job.Status != model.DramaJobFailed || episode.Error != truncateRunes(job.Error, 300) || episode.Revision != payload.Revision ||
		episode.RewriteReviewRequired != (payload.Rewrite != nil) {
		return true, nil
	}
	return true, repo.WithDramaEpisodeRevision(job.ProjectID, episode.ID, episode.Revision, func(locked *repository.Repository) error {
		return replayDramaScriptTiming(locked, userID, job, payload)
	})
}

func replayDramaScriptTiming(repo *repository.Repository, userID string, job *model.DramaJob, payload dramaRevisionPayload) error {
	var attempts []DramaJobAttempt
	if job.AttemptsJSON == "" {
		return nil
	}
	if err := json.Unmarshal([]byte(job.AttemptsJSON), &attempts); err != nil {
		return err
	}
	var attempt DramaJobAttempt
	for _, candidate := range slices.Backward(attempts) {
		if candidate.TaskID != "" {
			attempt = candidate
			break
		}
	}
	if attempt.TaskID == "" || attempt.Status != string(model.TaskStatusSucceeded) || (job.TaskID != "" && job.TaskID != attempt.TaskID) {
		return nil
	}
	task, err := repo.TaskForUser(userID, attempt.TaskID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	if !dramaScriptReplayMatches(task, job) {
		return nil
	}
	payload.TimingFailed = true
	encoded, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	previousTask := job.TaskID
	job.TaskID, job.Status, job.Error, job.FinishedAt = task.ID, model.DramaJobRunning, "", nil
	job.PayloadJSON, job.CostMicrocredits = string(encoded), attempt.CostMicrocredits
	return repo.BindDramaJobTask(job, model.DramaJobFailed, previousTask)
}

func dramaScriptReplayMatches(task *model.Task, job *model.DramaJob) bool {
	if task.ProjectID != job.ProjectID || task.Type != "canvas_text" || task.Operation != "text" || task.Status != model.TaskStatusSucceeded {
		return false
	}
	var input struct {
		Metadata struct {
			Source     string `json:"source"`
			ProjectID  string `json:"domainProjectId"`
			EpisodeID  string `json:"episodeId"`
			DramaJobID string `json:"dramaJobId"`
		} `json:"metadata"`
	}
	return json.Unmarshal([]byte(task.InputJSON), &input) == nil && input.Metadata.Source == "drama_production" &&
		input.Metadata.ProjectID == job.ProjectID && input.Metadata.EpisodeID == job.EpisodeID && input.Metadata.DramaJobID == job.ID
}
