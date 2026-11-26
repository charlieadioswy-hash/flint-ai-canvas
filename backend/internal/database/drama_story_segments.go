package database

import (
	"encoding/json"

	"yingce/backend/internal/model"

	"gorm.io/gorm"
)

// The previous defaults were persisted as fixed 10 seconds and rapid pacing.
// Update that preset for future work without rewriting compiled episodes.
func migrateDramaStoryDefaults(tx *gorm.DB) error {
	if tx.Migrator().HasTable(&model.DramaProduction{}) && tx.Migrator().HasColumn(&model.DramaProduction{}, "InitialSettingsJSON") {
		var rows []model.DramaProduction
		err := tx.Select("project_id", "settings_json", "initial_settings_json").FindInBatches(&rows, 100, func(batch *gorm.DB, _ int) error {
			for _, row := range rows {
				fields := map[string]any{}
				if upgraded, ok := upgradeDramaStoryDefaults(row.SettingsJSON); ok {
					fields["settings_json"] = upgraded
				}
				if upgraded, ok := upgradeDramaStoryDefaults(row.InitialSettingsJSON); ok {
					fields["initial_settings_json"] = upgraded
				}
				if len(fields) > 0 {
					if err := batch.Model(&model.DramaProduction{}).Where("project_id = ?", row.ProjectID).UpdateColumns(fields).Error; err != nil {
						return err
					}
				}
			}
			return nil
		}).Error
		if err != nil {
			return err
		}
	}
	if !tx.Migrator().HasTable(&model.DramaEpisode{}) || !tx.Migrator().HasTable(&model.DramaShot{}) || !tx.Migrator().HasColumn(&model.DramaEpisode{}, "SettingsJSON") {
		return nil
	}
	var episodes []model.DramaEpisode
	return tx.Select("id", "settings_json").Where("stage IN ?", []string{model.DramaEpisodeDraft, model.DramaEpisodeQueued}).
		Where("NOT EXISTS (SELECT 1 FROM drama_shots WHERE drama_shots.episode_id = drama_episodes.id)").
		FindInBatches(&episodes, 100, func(batch *gorm.DB, _ int) error {
			for _, episode := range episodes {
				if upgraded, ok := upgradeDramaStoryDefaults(episode.SettingsJSON); ok {
					if err := batch.Model(&model.DramaEpisode{}).Where("id = ?", episode.ID).UpdateColumn("settings_json", upgraded).Error; err != nil {
						return err
					}
				}
			}
			return nil
		}).Error
}

func upgradeDramaStoryDefaults(raw string) (string, bool) {
	var settings, storyboard map[string]json.RawMessage
	if json.Unmarshal([]byte(raw), &settings) != nil || json.Unmarshal(settings["storyboard"], &storyboard) != nil {
		return raw, false
	}
	if string(storyboard["segmentMode"]) != `"fixed"` || string(storyboard["segmentSeconds"]) != "10" || string(storyboard["pacing"]) != `"rapid"` {
		return raw, false
	}
	storyboard["segmentMode"] = json.RawMessage(`"story"`)
	storyboard["pacing"] = json.RawMessage(`"five_seconds"`)
	next, err := json.Marshal(storyboard)
	if err != nil {
		return raw, false
	}
	settings["storyboard"] = next
	result, err := json.Marshal(settings)
	return string(result), err == nil
}

func retireQueuedDramaSegmentVideos(tx *gorm.DB) error {
	if !tx.Migrator().HasTable(&model.DramaJob{}) || !tx.Migrator().HasTable(&model.DramaSegment{}) {
		return nil
	}
	queued := tx.Model(&model.DramaJob{}).Where("kind = ? AND status = ?", model.DramaJobSegmentVideo, model.DramaJobQueued)
	// Some older queues kept the queued status after recording a task. Resume result processing for those tasks.
	if tx.Migrator().HasTable(&model.Task{}) {
		submitted := tx.Model(&model.Task{}).Select("1").Where("id = drama_jobs.task_id AND project_id = drama_jobs.project_id")
		if err := queued.Session(&gorm.Session{}).Where("COALESCE(task_id, '') <> '' AND EXISTS (?)", submitted).Update("status", model.DramaJobRunning).Error; err != nil {
			return err
		}
	}
	// The remaining queued jobs have no task to resume, including dangling task IDs.
	if err := queued.Session(&gorm.Session{}).Updates(map[string]any{"status": model.DramaJobCanceled, "error": "已改为逐镜生成视频"}).Error; err != nil {
		return err
	}
	running := tx.Model(&model.DramaJob{}).Select("1").
		Where("kind = ? AND status = ? AND project_id = drama_segments.project_id AND shot_id = drama_segments.id", model.DramaJobSegmentVideo, model.DramaJobRunning)
	return tx.Model(&model.DramaSegment{}).Where("video_status = ?", model.DramaMediaQueued).
		Where("NOT EXISTS (?)", running).
		Updates(map[string]any{
			"video_status": gorm.Expr("CASE WHEN COALESCE(video_resource_id, '') <> '' THEN ? ELSE '' END", model.DramaMediaStale),
			"video_error":  "",
		}).Error
}
