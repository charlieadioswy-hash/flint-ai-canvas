package repository

import "yingce/backend/internal/model"

type DramaEpisodeShotCoverage struct {
	EpisodeID       string
	ShotCount       int
	CoveredSegments int64
	UnassignedShots int64
}

func (r *Repository) DramaProjectShotCoverage(projectID string) ([]DramaEpisodeShotCoverage, error) {
	var rows []DramaEpisodeShotCoverage
	err := r.db.Model(&model.DramaShot{}).
		Select(`drama_shots.episode_id, COUNT(*) AS shot_count, COUNT(DISTINCT drama_segments.id) AS covered_segments,
		SUM(CASE WHEN drama_segments.id IS NULL OR drama_shots.segment_index < 0 THEN 1 ELSE 0 END) AS unassigned_shots`).
		Joins("LEFT JOIN drama_segments ON drama_segments.project_id = drama_shots.project_id AND drama_segments.episode_id = drama_shots.episode_id AND drama_segments.segment_index = drama_shots.segment_index").
		Where("drama_shots.project_id = ?", projectID).Group("drama_shots.episode_id").Scan(&rows).Error
	return rows, err
}

type DramaEpisodeVideoSegment struct {
	model.DramaSegment `gorm:"embedded"`
	ShotCount          int
	VideoRenderable    bool
}

// Include unfinished segments in legacy episodes so they can select mixed composition.
func (r *Repository) DramaProjectLegacyVideoSegments(projectID, userID string) ([]DramaEpisodeVideoSegment, error) {
	var rows []DramaEpisodeVideoSegment
	err := r.db.Table("drama_segments AS segment").Select(`segment.episode_id, segment.segment_index, segment.video_status, segment.video_resource_id,
		(SELECT COUNT(*) FROM drama_shots AS shot WHERE shot.project_id = segment.project_id AND shot.episode_id = segment.episode_id
		 AND shot.segment_index = segment.segment_index) AS shot_count,
		CASE WHEN segment.video_status = ? AND resources.id IS NOT NULL
		 AND (resources.duration_ms > 0 OR segment.video_seconds > 0) THEN TRUE ELSE FALSE END AS video_renderable`, model.DramaMediaReady).
		Joins(`LEFT JOIN resources ON resources.id = segment.video_resource_id AND resources.user_id = ?
		 AND resources.status = ? AND resources.kind = ? AND SUBSTR(resources.mime_type, 1, 6) = 'video/'`, userID, model.ResourceStatusReady, "video").
		Where(`segment.project_id = ? AND segment.episode_id IN
		 (SELECT episode_id FROM drama_segments WHERE project_id = ? AND video_resource_id <> '')`, projectID, projectID).
		Scan(&rows).Error
	return rows, err
}

type DramaEpisodeAdoptedShot struct {
	model.DramaShot        `gorm:"embedded"`
	AdoptedVideoScriptHash string
}

// Include invalid adopted slots: even one adopted shot selects the shot-video source.
func (r *Repository) DramaProjectAdoptedShots(projectID, userID string) ([]DramaEpisodeAdoptedShot, error) {
	var rows []DramaEpisodeAdoptedShot
	err := r.db.Model(&model.DramaShot{}).Select(`drama_shots.*,
		CASE WHEN slots.resource_id <> '' AND slots.current_take_id <> '' AND slots.has_take AND resources.id IS NOT NULL
		 AND (resources.duration_ms > 0 OR slots.take_duration_ms > 0) THEN slots.adopted_script_hash ELSE '' END AS adopted_video_script_hash`).
		Joins(`JOIN (?) AS slots ON slots.project_id = drama_shots.project_id AND slots.episode_id = drama_shots.episode_id
		 AND slots.shot_id = drama_shots.id AND (slots.resource_id <> '' OR slots.current_take_id <> '')`, r.dramaShotVideoSlots(projectID, userID)).
		Joins(`LEFT JOIN resources ON resources.id = slots.resource_id AND resources.user_id = ?
		 AND resources.status = ? AND resources.kind = ? AND SUBSTR(resources.mime_type, 1, 6) = 'video/'`, userID, model.ResourceStatusReady, "video").
		Where("drama_shots.project_id = ?", projectID).Scan(&rows).Error
	return rows, err
}

func (r *Repository) DramaProjectAssetExtractionEvidence(projectID string) ([]model.DramaJob, error) {
	var rows []model.DramaJob
	err := r.db.Model(&model.DramaJob{}).Select("kind", "status", "payload_json", "created_at").
		Where("project_id = ? AND kind = ? AND status = ?", projectID, model.DramaJobBible, model.DramaJobSucceeded).Find(&rows).Error
	return rows, err
}

func (r *Repository) DramaProjectSuccessfulScriptEpisodes(projectID string) (map[string]bool, error) {
	var ids []string
	err := r.db.Model(&model.DramaJob{}).Where("project_id = ? AND kind = ? AND status = ? AND episode_id <> ''", projectID, model.DramaJobScript, model.DramaJobSucceeded).
		Distinct("episode_id").Pluck("episode_id", &ids).Error
	result := make(map[string]bool, len(ids))
	for _, id := range ids {
		result[id] = true
	}
	return result, err
}

func (r *Repository) DramaProjectAvailableFinalVideos(projectID, userID string) (map[string]string, error) {
	var rows []struct {
		EpisodeID  string
		ResourceID string
	}
	err := r.db.Model(&model.DramaEpisode{}).Select("drama_episodes.id AS episode_id, resources.id AS resource_id").
		Joins("JOIN resources ON resources.id = drama_episodes.final_resource_id AND resources.user_id = ?", userID).
		Where("drama_episodes.project_id = ? AND resources.status = ? AND resources.kind = ? AND resources.mime_type LIKE ?", projectID, model.ResourceStatusReady, "video", "video/%").
		Scan(&rows).Error
	result := make(map[string]string, len(rows))
	for _, row := range rows {
		result[row.EpisodeID] = row.ResourceID
	}
	return result, err
}
