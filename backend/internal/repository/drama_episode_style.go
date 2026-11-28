package repository

import (
	"time"

	"yingce/backend/internal/model"
)

// 配置只推进制作控制版本；保留集内容版本，避免让已有媒体或异步结果失效。
func (r *Repository) UpdateDramaEpisodeSettings(projectID, episodeID string, revision int64, settingsJSON string) error {
	result := r.db.Model(&model.DramaEpisode{}).Where("project_id = ? AND id = ? AND revision = ?", projectID, episodeID, revision).
		Updates(map[string]any{"settings_json": settingsJSON, "updated_at": time.Now()})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrDramaGuideChanged
	}
	return nil
}

func (r *Repository) DramaEpisodeSettingsBusy(projectID, episodeID string) (bool, error) {
	return r.dramaSettingsBusy(projectID, episodeID)
}

func (r *Repository) DramaGenerationSettingsBusy(projectID string) (bool, error) {
	return r.dramaSettingsBusy(projectID, "")
}

func (r *Repository) dramaSettingsBusy(projectID, episodeID string) (bool, error) {
	statuses := []string{model.DramaMediaQueued, model.DramaMediaRunning}
	rows := []any{&model.DramaJob{}, &model.DramaShotMedia{}, &model.DramaStoryboardBoard{}}
	if episodeID == "" {
		rows = append(rows, &model.DramaCastView{})
	}
	for _, row := range rows {
		var count int64
		query := r.db.Model(row).Where("project_id = ? AND status IN ?", projectID, statuses)
		switch row.(type) {
		case *model.DramaShotMedia, *model.DramaCastView:
			// 失败、取消或已完成未激活的任务不再占用进行中状态，以当前绑定任务的终态解除配置限制。
			terminal := []model.TaskStatus{model.TaskStatusFailed, model.TaskStatusCancelled, model.TaskStatusSucceeded}
			finished := r.db.Model(&model.Task{}).Select("id").Where("project_id = ? AND status IN ?", projectID, terminal)
			query = query.Where("COALESCE(task_id, '') NOT IN (?)", finished)
		case *model.DramaStoryboardBoard:
			// 成功任务的产物可在读取故事板时补登记，无需锁住生成配置。
			active := r.db.Model(&model.Task{}).Select("id").Where("project_id = ? AND status IN ?", projectID, []model.TaskStatus{model.TaskStatusQueued, model.TaskStatusRunning})
			query = query.Where("task_id IN (?)", active)
		}
		if episodeID != "" {
			query = query.Where("episode_id = ?", episodeID)
		}
		if err := query.Count(&count).Error; err != nil {
			return false, err
		}
		if count > 0 {
			return true, nil
		}
	}
	if episodeID != "" {
		inputExpr := "NULLIF(tasks.input_json, '')"
		if r.db.Dialector.Name() == "postgres" {
			inputExpr += "::jsonb"
		}
		var viewCount int64
		activeCastViewTasks := r.db.Model(&model.Task{}).Select("id").
			Where("project_id = ? AND status IN ?", projectID, []model.TaskStatus{model.TaskStatusQueued, model.TaskStatusRunning}).
			Where(inputExpr+"->'metadata'->>'dramaEpisodeId' = ?", episodeID)
		if err := r.db.Model(&model.DramaCastView{}).
			Where("project_id = ? AND status IN ? AND task_id IN (?)", projectID, statuses, activeCastViewTasks).
			Count(&viewCount).Error; err != nil {
			return false, err
		}
		if viewCount > 0 {
			return true, nil
		}
	}
	for _, item := range []struct {
		row          any
		field        string
		episodeField string
	}{{&model.DramaSegment{}, "video_status", "episode_id"}, {&model.DramaCast{}, "image_status", "image_episode_id"}} {
		var count int64
		query := r.db.Model(item.row).Where("project_id = ?", projectID).Where(item.field+" IN ?", statuses)
		if episodeID != "" {
			query = query.Where(item.episodeField+" = ?", episodeID)
		}
		if err := query.Count(&count).Error; err != nil {
			return false, err
		}
		if count > 0 {
			return true, nil
		}
	}
	return false, nil
}

func (r *Repository) DramaHasProductionContent(projectID string) (bool, error) {
	for _, row := range []any{&model.DramaJob{}, &model.DramaCast{}, &model.DramaShot{}, &model.DramaSegment{}} {
		var count int64
		if err := r.db.Model(row).Where("project_id = ?", projectID).Count(&count).Error; err != nil {
			return false, err
		}
		if count > 0 {
			return true, nil
		}
	}
	var count int64
	err := r.db.Model(&model.DramaEpisode{}).Where("project_id = ? AND (stage NOT IN ? OR final_resource_id <> '' OR synopsis <> '' OR hook <> '' OR cliffhanger <> '')", projectID, []string{model.DramaEpisodeDraft, model.DramaEpisodeQueued}).Count(&count).Error
	return count > 0, err
}
