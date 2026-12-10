package repository

import (
	"strings"

	"yingce/backend/internal/model"

	"gorm.io/gorm"
)

type DramaVideoExportJob struct {
	model.DramaJob
	TaskResultJSON string
}

func (r *Repository) dramaVideoExportJobs(userID, projectID, episodeID string) *gorm.DB {
	return r.db.Table("drama_jobs AS job").Select(`job.*, COALESCE(task.result_json, '') AS task_result_json`).
		Joins(`LEFT JOIN tasks AS task ON task.id = job.task_id AND task.project_id = job.project_id AND task.user_id = ? AND task.status = ?`, userID, model.TaskStatusSucceeded).
		Where("job.project_id = ? AND job.episode_id = ? AND job.kind = ?", projectID, episodeID, model.DramaJobVideoExport)
}

func (r *Repository) DramaVideoExportJob(userID, projectID, episodeID, jobID string) (DramaVideoExportJob, error) {
	var job DramaVideoExportJob
	err := r.dramaVideoExportJobs(userID, projectID, episodeID).Where("job.id = ?", jobID).Take(&job).Error
	return job, err
}

func (r *Repository) DramaVideoExportJobs(userID, projectID, episodeID string, statuses []string, orderedTakeIDsJSON string, limit int) ([]DramaVideoExportJob, error) {
	query := r.dramaVideoExportJobs(userID, projectID, episodeID).Where("job.status IN ?", statuses).
		Order("job.created_at DESC, job.id DESC")
	if orderedTakeIDsJSON != "" {
		// Match the field encoded by Go's JSON marshaler. The caller also checks the decoded manifest.
		encoded := strings.NewReplacer("!", "!!", "%", "!%", "_", "!_").Replace(orderedTakeIDsJSON)
		query = query.Where(`job.payload_json LIKE ? ESCAPE '!'`, `%"takeIds":`+encoded+`%`)
	}
	if limit > 0 {
		query = query.Limit(limit)
	}
	var jobs []DramaVideoExportJob
	err := query.Find(&jobs).Error
	return jobs, err
}
