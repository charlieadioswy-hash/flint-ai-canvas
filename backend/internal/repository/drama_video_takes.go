package repository

import (
	"yingce/backend/internal/model"

	"gorm.io/gorm"
)

type DramaEpisodeVideoTakeRow struct {
	model.DramaTake
	ShotID           string
	SegmentIndex     *int
	GroupShotIDsJSON string
	Current          bool
	TaskStatus       model.TaskStatus
	Model            string
}

func (r *Repository) dramaEpisodeVideoTakes(userID, projectID, episodeID string) *gorm.DB {
	return r.db.Table("drama_takes AS take").Select(`take.id, take.version, take.resource_id, take.task_id, take.duration_ms, take.created_at,
		CASE WHEN COALESCE(media.group_shot_ids_json, '') = '' THEN COALESCE(shot.id, media.shot_id, '') ELSE '' END AS shot_id,
		COALESCE(shot.segment_index, segment.segment_index) AS segment_index,
		COALESCE(media.group_shot_ids_json, '') AS group_shot_ids_json,
		CASE WHEN shot.id IS NOT NULL OR COALESCE(media.group_shot_ids_json, '') <> '' THEN COALESCE(media.current_take_id, '') = take.id
		     WHEN COALESCE(segment.video_take_id, '') <> '' THEN segment.video_take_id = take.id
		     ELSE take.id = COALESCE((SELECT adopted.id FROM drama_takes AS adopted
			 WHERE adopted.project_id = segment.project_id AND adopted.owner_id = segment.id AND adopted.kind = 'video'
			 AND adopted.resource_id <> '' AND adopted.resource_id = segment.video_resource_id
			 ORDER BY adopted.version DESC, adopted.id DESC LIMIT 1), '') END AS "current",
		COALESCE(task.status, '') AS task_status, COALESCE(task.model, '') AS model`).
		Joins(`LEFT JOIN drama_shots AS shot ON take.kind = 'shot_video' AND shot.id = take.owner_id
			AND shot.project_id = take.project_id AND shot.episode_id = ?`, episodeID).
		Joins(`LEFT JOIN drama_segments AS segment ON take.kind = 'video' AND segment.id = take.owner_id
			AND segment.project_id = take.project_id AND segment.episode_id = ?`, episodeID).
		Joins(`LEFT JOIN drama_shot_media AS media ON take.kind = 'shot_video' AND media.shot_id = take.owner_id AND media.kind = 'video'
			AND media.project_id = take.project_id AND media.episode_id = ?`, episodeID).
		Joins(`LEFT JOIN tasks AS task ON task.id = take.task_id AND task.project_id = take.project_id AND task.user_id = ?`, userID).
		Where(`take.project_id = ? AND take.kind IN ('shot_video', 'video') AND
			(shot.id IS NOT NULL OR segment.id IS NOT NULL OR media.id IS NOT NULL)`, projectID)
}

func (r *Repository) DramaEpisodeVideoTakesPage(userID, projectID, episodeID, beforeTakeID string, limit int) ([]DramaEpisodeVideoTakeRow, error) {
	query := r.dramaEpisodeVideoTakes(userID, projectID, episodeID)
	if beforeTakeID != "" {
		var cursor DramaEpisodeVideoTakeRow
		if err := r.dramaEpisodeVideoTakes(userID, projectID, episodeID).Where("take.id = ?", beforeTakeID).Take(&cursor).Error; err != nil {
			return nil, err
		}
		query = query.Where("(take.created_at, take.id) < (?, ?)", cursor.CreatedAt, cursor.ID)
	}
	var rows []DramaEpisodeVideoTakeRow
	err := query.Order("take.created_at DESC, take.id DESC").Limit(limit).Find(&rows).Error
	return rows, err
}

func (r *Repository) DramaEpisodeVideoTakesForIDs(userID, projectID, episodeID string, takeIDs []string) ([]DramaEpisodeVideoTakeRow, error) {
	var rows []DramaEpisodeVideoTakeRow
	err := r.dramaEpisodeVideoTakes(userID, projectID, episodeID).Where("take.id IN ?", takeIDs).Find(&rows).Error
	return rows, err
}
