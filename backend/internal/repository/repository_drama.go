package repository

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// ErrDramaPlanPending 表示还有章节在等待分集规划，此时不能逐集追加。
var ErrDramaPlanPending = errors.New("drama plan pending")

func (r *Repository) DramaProduction(projectID string) (*model.DramaProduction, error) {
	var production model.DramaProduction
	if err := r.db.First(&production, "project_id = ?", projectID).Error; err != nil {
		return nil, err
	}
	return &production, nil
}

// RunningDramaProductions 返回需要调度循环推进的项目：运行中的项目，以及暂停或已完成但仍有已派发任务的项目。
// 后者回收任务结果，并处理显式提交的成片拼接和资产查漏。
// 含“上游已成功、本地保存失败且仍有恢复检查点”的失败作业，避免暂停后项目掉出调度、已出图无法落库。
func (r *Repository) RunningDramaProductions(limit int) ([]model.DramaProduction, error) {
	var productions []model.DramaProduction
	pending := r.db.Model(&model.DramaJob{}).Select("project_id").Where("status = ? OR (status = ? AND (run_while_paused = ? OR kind IN ? OR (kind = ? AND COALESCE(task_id, '') = '' AND payload_json <> '') OR (kind = ? AND payload_json LIKE ?)))",
		model.DramaJobRunning, model.DramaJobQueued, true, []string{model.DramaJobCompose, model.DramaJobVideoExport}, model.DramaJobRender, model.DramaJobBible, dramaAssetExtractionPayloadLike)
	recoverable := r.db.Model(&model.DramaJob{}).Select("project_id").Where(
		"status = ? AND updated_at > ? AND task_id IN (?)",
		model.DramaJobFailed,
		time.Now().Add(-24*time.Hour),
		r.db.Model(&model.Task{}).Select("id").Where("status = ? AND media_recovery_json <> '' AND media_recovery_json IS NOT NULL", model.TaskStatusFailed),
	)
	err := r.db.Where("status = ? OR project_id IN (?) OR project_id IN (?)", model.DramaStatusRunning, pending, recoverable).
		Order("updated_at asc").Limit(limit).Find(&productions).Error
	return productions, err
}

// CreateDramaProject 在同一事务内写入项目、章节与制作控制面，避免出现无章节的半成品项目。
// episodes 非空表示每章直接成为一集（逐集制作），不经过分集规划。
func (r *Repository) CreateDramaProject(project *model.Project, chapters []model.ProjectUnit, production *model.DramaProduction, episodes ...model.DramaEpisode) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		result := tx.Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "user_id"}, {Name: "name"}}, DoNothing: true}).Create(project)
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected == 0 {
			return ErrProjectNameConflict
		}
		if len(chapters) > 0 {
			if err := tx.CreateInBatches(&chapters, 200).Error; err != nil {
				return err
			}
		}
		if len(episodes) > 0 {
			if err := tx.CreateInBatches(&episodes, 200).Error; err != nil {
				return err
			}
		}
		return tx.Create(production).Error
	})
}

// ErrDramaDraftStarted 表示要重存的草稿已经开工（状态不是草稿或已有作业）。
var ErrDramaDraftStarted = errors.New("drama draft started")

// ReplaceDramaDraft 在同一事务内整体替换草稿：项目名称与画幅、原著章节、按章分集的集和制作控制面。
// 只在作品仍是草稿且没有任何作业时替换；名称与同用户其他项目重复时返回 ErrProjectNameConflict。
func (r *Repository) ReplaceDramaDraft(project *model.Project, chapters []model.ProjectUnit, production *model.DramaProduction, episodes []model.DramaEpisode) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		// 与删除短剧保持同一锁顺序：先锁制作记录，再写项目、章节和剧集。
		current, err := New(tx).DramaProductionForUpdate(project.ID)
		if err != nil {
			return err
		}
		if current.UserID != project.UserID {
			return gorm.ErrRecordNotFound
		}
		var jobs int64
		if err := tx.Model(&model.DramaJob{}).Where("project_id = ?", project.ID).Count(&jobs).Error; err != nil {
			return err
		}
		if current.Status != model.DramaStatusDraft || jobs > 0 {
			return ErrDramaDraftStarted
		}
		var taken int64
		if err := tx.Model(&model.Project{}).Where("user_id = ? AND name = ? AND id <> ?", project.UserID, project.Name, project.ID).Count(&taken).Error; err != nil {
			return err
		}
		if taken > 0 {
			return ErrProjectNameConflict
		}
		if err := tx.Model(&model.Project{}).Where("id = ? AND user_id = ?", project.ID, project.UserID).Updates(map[string]any{
			"name": project.Name, "aspect_ratio": project.AspectRatio, "source_type": project.SourceType,
			"revision": gorm.Expr("revision + 1"), "updated_at": project.UpdatedAt,
		}).Error; err != nil {
			return err
		}
		if err := tx.Where("project_id = ? AND kind IN ?", project.ID, []model.ProjectUnitKind{model.ProjectUnitKindChapter, model.ProjectUnitKindSourceReference}).Delete(&model.ProjectUnit{}).Error; err != nil {
			return err
		}
		if err := tx.Where("project_id = ?", project.ID).Delete(&model.DramaEpisode{}).Error; err != nil {
			return err
		}
		if len(chapters) > 0 {
			if err := tx.CreateInBatches(&chapters, 200).Error; err != nil {
				return err
			}
		}
		if len(episodes) > 0 {
			if err := tx.CreateInBatches(&episodes, 200).Error; err != nil {
				return err
			}
		}
		production.Revision = current.Revision + 1
		return tx.Select("*").Where("project_id = ?", project.ID).Updates(production).Error
	})
}

// DramaEpisodePlacement 指定新的一集插在哪一集之前或之后。
type DramaEpisodePlacement struct {
	AnchorEpisodeID string
	Before          bool
}

// AddDramaEpisodeSource 写入一章原文和对应的一集，并把分集游标推过这一章，调度循环不会再把它交给分集规划。
// placement 为 nil 时追加到末尾；否则插到锚点集之前或之后：后续集号顺延，原文插到锚点集章节的前后，
// 之后的章节位置与造型的默认适用章节号一起后移。标题为空时按最终集号取默认标题。
// 只允许在分集规划完成后写入，否则游标会把新章节并入规划批次。
func (r *Repository) AddDramaEpisodeSource(projectID string, chapter *model.ProjectUnit, episode *model.DramaEpisode, placement *DramaEpisodePlacement) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		var production model.DramaProduction
		if err := tx.First(&production, "project_id = ?", projectID).Error; err != nil {
			return err
		}
		if !production.PlanDone {
			return ErrDramaPlanPending
		}
		// 规划游标只数已加入制作的章节；追加时位置仍排在全部章节（含预留章节）之后。
		var count int64
		if err := tx.Model(&model.ProjectUnit{}).Where("project_id = ? AND kind = ? AND status NOT IN ?", projectID, model.ProjectUnitKindChapter, []model.ProjectUnitStatus{model.ProjectUnitStatusReserved, model.ProjectUnitStatusRemoved}).Count(&count).Error; err != nil {
			return err
		}
		var position int
		if err := tx.Model(&model.ProjectUnit{}).Where("project_id = ? AND kind = ?", projectID, model.ProjectUnitKindChapter).Select("COALESCE(MAX(position), -1)").Scan(&position).Error; err != nil {
			return err
		}
		var number int
		if err := tx.Model(&model.DramaEpisode{}).Where("project_id = ?", projectID).Select("COALESCE(MAX(number), 0)").Scan(&number).Error; err != nil {
			return err
		}
		chapter.Position = position + 1
		episode.Number = number + 1
		if placement != nil {
			var anchor model.DramaEpisode
			if err := tx.Select("id", "number", "chapter_ids_json").First(&anchor, "id = ? AND project_id = ?", placement.AnchorEpisodeID, projectID).Error; err != nil {
				return err
			}
			episode.Number = anchor.Number + 1
			if placement.Before {
				episode.Number = anchor.Number
			}
			var positions []int
			if ids := decodeDramaIDs(anchor.ChapterIDsJSON); len(ids) > 0 {
				if err := tx.Model(&model.ProjectUnit{}).Where("project_id = ? AND kind = ? AND id IN ?", projectID, model.ProjectUnitKindChapter, ids).Pluck("position", &positions).Error; err != nil {
					return err
				}
			}
			// 锚点集没有关联章节时原文仍排到末尾，只调整集号。
			if len(positions) > 0 {
				chapter.Position = slices.Max(positions) + 1
				if placement.Before {
					chapter.Position = slices.Min(positions)
				}
				if err := shiftDramaChaptersForInsert(tx, projectID, chapter.Position); err != nil {
					return err
				}
			}
			if err := shiftDramaEpisodeNumbers(tx, projectID, episode.Number, 1); err != nil {
				return err
			}
		}
		if chapter.Title == "" {
			chapter.Title = model.DramaEpisodeDefaultTitle(episode.Number)
		}
		if episode.Title == "" {
			episode.Title = model.DramaEpisodeDefaultTitle(episode.Number)
		}
		if err := tx.Create(chapter).Error; err != nil {
			return err
		}
		if err := tx.Create(episode).Error; err != nil {
			return err
		}
		return tx.Model(&model.DramaProduction{}).Where("project_id = ?", projectID).
			Updates(map[string]any{"plan_cursor": count + 1, "plan_done": true, "updated_at": time.Now()}).Error
	})
}

var (
	// ErrDramaLastEpisode 表示作品只剩这一集，不能再删。
	ErrDramaLastEpisode = errors.New("drama last episode")
	// ErrDramaEpisodeBusy 表示这一集还有已提交的生成任务在进行，结果回写前不能删除。
	ErrDramaEpisodeBusy = errors.New("drama episode busy")
	// ErrDramaEpisodeConfirmRequired 表示这一集生成过视频，删除需要用户输入确认。
	ErrDramaEpisodeConfirmRequired = errors.New("drama episode confirm required")
)

// DeleteDramaEpisode 删除一集及其镜头、剧情段、段视频与成片的版本记录和调度作业，后续集号前移一位。
// releaseChapterIDs 是只被这一集使用的章节。保留原文、调整状态，并重算规划游标及递增作品版本。
// 这一集生成过视频且 confirmed=false 时返回 ErrDramaEpisodeConfirmRequired，不做任何修改。
// 调用方在当前事务内持有作品行锁。
func (r *Repository) DeleteDramaEpisode(production *model.DramaProduction, episode *model.DramaEpisode, releaseChapterIDs []string, confirmed bool) error {
	tx := r.db
	projectID := production.ProjectID
	if !production.PlanDone {
		return ErrDramaPlanPending
	}
	var total int64
	if err := tx.Model(&model.DramaEpisode{}).Where("project_id = ?", projectID).Count(&total).Error; err != nil {
		return err
	}
	if total <= 1 {
		return ErrDramaLastEpisode
	}
	// 已提交的任务已经计费，结果要回写到本集的剧情段；等它们结束再删，避免付费结果无处落地。
	var running int64
	if err := tx.Model(&model.DramaJob{}).Where("project_id = ? AND episode_id = ? AND status = ?", projectID, episode.ID, model.DramaJobRunning).Count(&running).Error; err != nil {
		return err
	}
	if running > 0 {
		return ErrDramaEpisodeBusy
	}
	var pendingImages int64
	if err := tx.Model(&model.DramaCast{}).Where("project_id = ? AND image_episode_id = ? AND image_status IN ?", projectID, episode.ID, []string{model.DramaMediaQueued, model.DramaMediaRunning}).Count(&pendingImages).Error; err != nil {
		return err
	}
	if pendingImages > 0 {
		return ErrDramaEpisodeBusy
	}
	// 采用历史版本会清空槽位的 task_id，已提交的任务仍绑定在自己的版本记录上。
	activeTaskStatuses := []model.TaskStatus{model.TaskStatusQueued, model.TaskStatusRunning}
	var activeShotTasks int64
	if err := tx.Table("drama_shot_media AS media").
		Joins("JOIN drama_takes AS take ON take.project_id = media.project_id AND take.owner_id = media.shot_id AND take.kind = ('shot_' || media.kind)").
		Joins("JOIN tasks ON tasks.id = take.task_id AND tasks.project_id = media.project_id").
		Where("media.project_id = ? AND media.episode_id = ? AND tasks.status IN ?", projectID, episode.ID, activeTaskStatuses).
		Count(&activeShotTasks).Error; err != nil {
		return err
	}
	if activeShotTasks > 0 {
		return ErrDramaEpisodeBusy
	}
	episodeRows := tx.Where("project_id = ? AND episode_id = ?", projectID, episode.ID).Session(&gorm.Session{})
	activeTasks := tx.Model(&model.Task{}).Select("id").Where("project_id = ? AND status IN ?", projectID, activeTaskStatuses)
	var activeStoryboards int64
	if err := episodeRows.Model(&model.DramaStoryboardBoard{}).Where("task_id IN (?)", activeTasks).Count(&activeStoryboards).Error; err != nil {
		return err
	}
	if activeStoryboards > 0 {
		return ErrDramaEpisodeBusy
	}
	if !confirmed {
		generated, err := dramaEpisodeHasVideo(tx, projectID, *episode)
		if err != nil {
			return err
		}
		if generated {
			return ErrDramaEpisodeConfirmRequired
		}
	}
	segments := episodeRows.Model(&model.DramaSegment{}).Select("id")
	// 未记录剧集的旧段版本仍可通过本集的段视频作业清理。
	segmentJobs := episodeRows.Model(&model.DramaJob{}).Select("shot_id").Where("kind = ? AND shot_id <> ''", model.DramaJobSegmentVideo)
	if err := tx.Where(`project_id = ? AND ((kind = ? AND (segment_episode_id = ? OR owner_id IN (?)
		OR (COALESCE(segment_episode_id, '') = '' AND owner_id IN (?)))) OR (kind = ? AND owner_id = ?))`,
		projectID, "video", episode.ID, segments, segmentJobs, "final", episode.ID).Delete(&model.DramaTake{}).Error; err != nil {
		return err
	}
	// 重新改编后的旧镜头只剩逐镜媒体槽，两个来源都要纳入版本清理。
	shots := episodeRows.Model(&model.DramaShot{}).Select("id")
	mediaShots := episodeRows.Model(&model.DramaShotMedia{}).Select("shot_id")
	if err := tx.Where("project_id = ? AND kind IN ? AND (owner_id IN (?) OR owner_id IN (?))",
		projectID, []string{"shot_image", "shot_video", "shot_audio"}, shots, mediaShots).Delete(&model.DramaTake{}).Error; err != nil {
		return err
	}
	boards := episodeRows.Model(&model.DramaStoryboardBoard{}).Select("id")
	if err := tx.Where("project_id = ? AND board_id IN (?)", projectID, boards).Delete(&model.DramaStoryboardCell{}).Error; err != nil {
		return err
	}
	if err := tx.Model(&model.DramaCast{}).Where("project_id = ? AND image_episode_id = ?", projectID, episode.ID).UpdateColumn("image_episode_id", "").Error; err != nil {
		return err
	}
	for _, entity := range []any{&model.DramaJob{}, &model.DramaSegment{}, &model.DramaShot{}, &model.DramaSceneRevision{}, &model.DramaShotMedia{}, &model.DramaStoryboardBoard{}} {
		if err := episodeRows.Delete(entity).Error; err != nil {
			return err
		}
	}
	if err := tx.Where("id = ? AND project_id = ?", episode.ID, projectID).Delete(&model.DramaEpisode{}).Error; err != nil {
		return err
	}
	if err := shiftDramaEpisodeNumbers(tx, projectID, episode.Number+1, -1); err != nil {
		return err
	}
	now := time.Now()
	if len(releaseChapterIDs) > 0 {
		status := model.ProjectUnitStatusReserved
		var settings struct {
			EpisodeMode string `json:"episodeMode"`
		}
		_ = json.Unmarshal([]byte(production.SettingsJSON), &settings)
		if production.GuideStep != "" || settings.EpisodeMode == "chapter" {
			status = model.ProjectUnitStatusRemoved
		}
		if err := tx.Model(&model.ProjectUnit{}).Where("project_id = ? AND kind = ? AND id IN ?", projectID, model.ProjectUnitKindChapter, releaseChapterIDs).
			Updates(map[string]any{"status": status, "updated_at": now}).Error; err != nil {
			return err
		}
	}
	var count int64
	if err := tx.Model(&model.ProjectUnit{}).Where("project_id = ? AND kind = ? AND status NOT IN ?", projectID, model.ProjectUnitKindChapter, []model.ProjectUnitStatus{model.ProjectUnitStatusReserved, model.ProjectUnitStatusRemoved}).Count(&count).Error; err != nil {
		return err
	}
	return tx.Model(&model.DramaProduction{}).Where("project_id = ?", projectID).
		Updates(map[string]any{"plan_cursor": count, "revision": gorm.Expr("revision + 1"), "updated_at": now}).Error
}

// 镜头被替换后，通过遗留的媒体槽找回历史。成功任务的资源可能尚未登记到版本。
func (r *Repository) dramaEpisodesWithShotVideo(projectID string) *gorm.DB {
	return r.db.Model(&model.DramaEpisode{}).Where("drama_episodes.project_id = ?", projectID).
		Where(`EXISTS (SELECT 1 FROM drama_shot_media m
			WHERE m.project_id = drama_episodes.project_id AND m.episode_id = drama_episodes.id AND m.kind = 'video' AND m.resource_id <> '')
			OR EXISTS (SELECT 1 FROM drama_takes t LEFT JOIN tasks ON tasks.id = t.task_id AND tasks.project_id = t.project_id
			WHERE t.project_id = drama_episodes.project_id AND t.kind = 'shot_video' AND (t.resource_id <> '' OR tasks.status = ?)
			AND t.owner_id IN (
				SELECT id FROM drama_shots WHERE project_id = drama_episodes.project_id AND episode_id = drama_episodes.id
				UNION ALL
				SELECT shot_id FROM drama_shot_media WHERE project_id = drama_episodes.project_id AND episode_id = drama_episodes.id AND kind = 'video'
			))`, model.TaskStatusSucceeded)
}

func (r *Repository) DramaShotVideoHistoryByEpisode(projectID string) (map[string]bool, error) {
	var ids []string
	if err := r.dramaEpisodesWithShotVideo(projectID).Pluck("id", &ids).Error; err != nil {
		return nil, err
	}
	history := make(map[string]bool, len(ids))
	for _, id := range ids {
		history[id] = true
	}
	return history, nil
}

// dramaEpisodeHasVideo 判断一集是否生成过视频：成片、逐镜视频、当前段视频、段视频与成片的历史版本，
// 以及成功的段视频或合成作业。旧段视频版本仍以保存的剧集 ID 归属本集。
func dramaEpisodeHasVideo(tx *gorm.DB, projectID string, episode model.DramaEpisode) (bool, error) {
	if episode.FinalResourceID != "" {
		return true, nil
	}
	segments := tx.Model(&model.DramaSegment{}).Select("id").Where("episode_id = ?", episode.ID)
	checks := []*gorm.DB{
		New(tx).dramaEpisodesWithShotVideo(projectID).Where("drama_episodes.id = ?", episode.ID),
		tx.Model(&model.DramaSegment{}).Where("project_id = ? AND episode_id = ? AND video_resource_id <> ''", projectID, episode.ID),
		tx.Model(&model.DramaTake{}).Where("project_id = ? AND ((kind = ? AND (segment_episode_id = ? OR owner_id IN (?))) OR (kind = ? AND owner_id = ?))", projectID, "video", episode.ID, segments, "final", episode.ID),
		tx.Model(&model.DramaJob{}).Where("project_id = ? AND episode_id = ? AND kind IN ? AND status = ?", projectID, episode.ID, []string{model.DramaJobSegmentVideo, model.DramaJobRender, model.DramaJobCompose, model.DramaJobVideoExport}, model.DramaJobSucceeded),
	}
	for _, check := range checks {
		var count int64
		if err := check.Count(&count).Error; err != nil {
			return false, err
		}
		if count > 0 {
			return true, nil
		}
	}
	return false, nil
}

// shiftDramaChaptersForInsert 为插到 position 的新章节腾位置：之后的章节（含预留章节）后移一位，
// 造型的默认适用章节号（从 1 起，0 表示不限）同步后移，仍对应原来那些章节。
func shiftDramaChaptersForInsert(tx *gorm.DB, projectID string, position int) error {
	if err := tx.Model(&model.ProjectUnit{}).Where("project_id = ? AND kind = ? AND position >= ?", projectID, model.ProjectUnitKindChapter, position).
		Update("position", gorm.Expr("position + 1")).Error; err != nil {
		return err
	}
	for _, column := range []string{"look_from_chapter", "look_to_chapter"} {
		if err := tx.Model(&model.DramaCast{}).Where("project_id = ? AND "+column+" >= ?", projectID, position+1).
			Update(column, gorm.Expr(column+" + 1")).Error; err != nil {
			return err
		}
	}
	return nil
}

// shiftDramaEpisodeNumbers 把 from 号及之后各集的集号加 delta（插入 +1，删除 -1）。(project_id, number) 唯一，
// 逐行加减会和相邻集号冲突，所以先翻成负数再写回。仍是默认标题的集随新集号改名，以“第 N 集”开头的作业标签同步改号。
func shiftDramaEpisodeNumbers(tx *gorm.DB, projectID string, from, delta int) error {
	var episodes []model.DramaEpisode
	if err := tx.Select("id", "number", "title").Where("project_id = ? AND number >= ?", projectID, from).Find(&episodes).Error; err != nil {
		return err
	}
	if len(episodes) == 0 {
		return nil
	}
	if err := tx.Model(&model.DramaEpisode{}).Where("project_id = ? AND number >= ?", projectID, from).
		Update("number", gorm.Expr(fmt.Sprintf("-(number + %d)", delta))).Error; err != nil {
		return err
	}
	if err := tx.Model(&model.DramaEpisode{}).Where("project_id = ? AND number < 0", projectID).Update("number", gorm.Expr("-number")).Error; err != nil {
		return err
	}
	for _, episode := range episodes {
		before, after := model.DramaEpisodeDefaultTitle(episode.Number), model.DramaEpisodeDefaultTitle(episode.Number+delta)
		if episode.Title == before {
			if err := tx.Model(&model.DramaEpisode{}).Where("id = ?", episode.ID).Update("title", after).Error; err != nil {
				return err
			}
		}
		// “第 3 集%”不会匹配“第 30 集”：集号后面紧跟空格。
		// 只改标签不动 updated_at，队列历史仍按原来的时间排序。
		if err := tx.Model(&model.DramaJob{}).Where("project_id = ? AND episode_id = ? AND label LIKE ?", projectID, episode.ID, before+"%").
			UpdateColumn("label", gorm.Expr(fmt.Sprintf("CAST(? AS TEXT) || SUBSTR(label, %d)", utf8.RuneCountInString(before)+1), after)).Error; err != nil {
			return err
		}
	}
	return nil
}

func decodeDramaIDs(raw string) []string {
	var ids []string
	_ = json.Unmarshal([]byte(raw), &ids)
	return ids
}

// UpdateDramaChapterSource 修改一章原文与字数。
func (r *Repository) UpdateDramaChapterSource(projectID, chapterID string, fields map[string]any) error {
	fields["updated_at"] = time.Now()
	return r.db.Model(&model.ProjectUnit{}).Where("id = ? AND project_id = ? AND kind = ?", chapterID, projectID, model.ProjectUnitKindChapter).Updates(fields).Error
}

// InsertDramaShot 在同一剧情段内插入镜头：后续镜头顺延，本段提示词与视频过期。
func (r *Repository) InsertDramaShot(shot model.DramaShot) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Model(&model.DramaShot{}).Where("episode_id = ? AND position >= ?", shot.EpisodeID, shot.Position).
			Update("position", gorm.Expr("position + 1")).Error; err != nil {
			return err
		}
		if err := tx.Create(&shot).Error; err != nil {
			return err
		}
		return refreshDramaSegmentAfterShotChange(tx, shot)
	})
}

// DeleteDramaShot also removes an empty segment. Existing version and job identities remain stable for later segments.
func (r *Repository) DeleteDramaShot(shot model.DramaShot) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&shot, "id = ? AND project_id = ?", shot.ID, shot.ProjectID).Error; err != nil {
			return err
		}
		if err := tx.Delete(&shot).Error; err != nil {
			return err
		}
		if err := tx.Model(&model.DramaShot{}).Where("episode_id = ? AND position > ?", shot.EpisodeID, shot.Position).
			Update("position", gorm.Expr("position - 1")).Error; err != nil {
			return err
		}
		var remaining int64
		if err := tx.Model(&model.DramaShot{}).Where("episode_id = ? AND segment_index = ?", shot.EpisodeID, shot.SegmentIndex).Count(&remaining).Error; err != nil {
			return err
		}
		if remaining != 0 {
			return refreshDramaSegmentAfterShotChange(tx, shot)
		}
		var segment model.DramaSegment
		if err := tx.First(&segment, "episode_id = ? AND segment_index = ?", shot.EpisodeID, shot.SegmentIndex).Error; err != nil {
			return err
		}
		var running int64
		if err := tx.Model(&model.DramaJob{}).Where("shot_id = ? AND status = ?", segment.ID, model.DramaJobRunning).Count(&running).Error; err != nil {
			return err
		}
		if running > 0 {
			return ErrDramaSegmentRunning
		}
		if err := invalidateDramaSegment(tx, segment, map[string]any{}, true); err != nil {
			return err
		}
		if err := tx.Delete(&segment).Error; err != nil {
			return err
		}
		if err := shiftDramaSegments(tx, shot.EpisodeID, shot.SegmentIndex+1, -1); err != nil {
			return err
		}
		return updateDramaShotTotals(tx, shot.EpisodeID)
	})
}

var ErrDramaSegmentRunning = errors.New("drama segment is running")

func shiftDramaSegments(tx *gorm.DB, episodeID string, start, delta int) error {
	// Two passes avoid colliding with the unique episode/index key mid-update on SQLite and PostgreSQL.
	segments := func() *gorm.DB { return tx.Model(&model.DramaSegment{}).Where("episode_id = ?", episodeID) }
	if err := segments().Where("segment_index >= ?", start).UpdateColumn("segment_index", gorm.Expr("-segment_index - 1")).Error; err != nil {
		return err
	}
	if err := segments().Where("segment_index < 0").UpdateColumn("segment_index", gorm.Expr("-segment_index - 1 + ?", delta)).Error; err != nil {
		return err
	}
	return tx.Model(&model.DramaShot{}).Where("episode_id = ? AND segment_index >= ?", episodeID, start).UpdateColumn("segment_index", gorm.Expr("segment_index + ?", delta)).Error
}

func (r *Repository) InsertDramaSegmentShot(shot model.DramaShot) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		if err := shiftDramaSegments(tx, shot.EpisodeID, shot.SegmentIndex, 1); err != nil {
			return err
		}
		if err := tx.Model(&model.DramaShot{}).Where("episode_id = ? AND position >= ?", shot.EpisodeID, shot.Position).UpdateColumn("position", gorm.Expr("position + 1")).Error; err != nil {
			return err
		}
		if err := tx.Create(&shot).Error; err != nil {
			return err
		}
		segment := model.DramaSegment{ID: kernel.NewID(), ProjectID: shot.ProjectID, EpisodeID: shot.EpisodeID, SegmentIndex: shot.SegmentIndex, PromptStatus: model.DramaMediaDraft}
		if err := tx.Create(&segment).Error; err != nil {
			return err
		}
		if _, err := markLaterSegmentsStale(tx, shot.EpisodeID, shot.SegmentIndex, true); err != nil {
			return err
		}
		if err := updateDramaEpisodeAfterSegmentEdit(tx, shot.EpisodeID, true); err != nil {
			return err
		}
		return updateDramaShotTotals(tx, shot.EpisodeID)
	})
}

func refreshDramaSegmentAfterShotChange(tx *gorm.DB, shot model.DramaShot) error {
	var segment model.DramaSegment
	if err := tx.Where("episode_id = ? AND segment_index = ?", shot.EpisodeID, shot.SegmentIndex).First(&segment).Error; err != nil {
		return err
	}
	fields := map[string]any{"prompt_status": promptStatusAfterInputChange(segment.PromptStatus)}
	if strings.TrimSpace(segment.VideoPromptOverride) != "" || strings.TrimSpace(segment.VideoPrompt) != "" {
		fields["prompt_status"] = model.DramaPromptConflict
		fields["prompt_error"] = "镜头数量已变化，原提示词已保留。请核对并保存完整提示词，也可选择 AI 重新撰写。"
	}
	if err := invalidateDramaSegment(tx, segment, fields, true); err != nil {

		return err
	}
	return updateDramaShotTotals(tx, shot.EpisodeID)
}

func updateDramaShotTotals(tx *gorm.DB, episodeID string) error {
	if err := tx.Model(&model.DramaEpisode{}).Where("id = ?", episodeID).Updates(map[string]any{
		"duration_ms": tx.Model(&model.DramaShot{}).Select("COALESCE(SUM(duration_ms),0)").Where("episode_id = ?", episodeID),
		"shot_count":  tx.Model(&model.DramaShot{}).Select("COUNT(*)").Where("episode_id = ?", episodeID),
	}).Error; err != nil {
		return err
	}
	project := tx.Model(&model.DramaEpisode{}).Select("project_id").Where("id = ?", episodeID)
	return tx.Model(&model.DramaProduction{}).Where("project_id IN (?) AND status = ?", project, model.DramaStatusCompleted).Updates(map[string]any{"status": model.DramaStatusRunning, "stage": model.DramaStageProduce}).Error
}

// DramaChapters 返回已加入制作的章节（不含预留章节），供资产提取与分集规划读取原文。
func (r *Repository) DramaChapters(projectID string) ([]model.ProjectUnit, error) {
	var units []model.ProjectUnit
	err := r.db.Where("project_id = ? AND kind = ? AND status NOT IN ?", projectID, model.ProjectUnitKindChapter, []model.ProjectUnitStatus{model.ProjectUnitStatusReserved, model.ProjectUnitStatusRemoved}).Order("position asc").Find(&units).Error
	return units, err
}

// DramaChapterSummaries 与 DramaChapters 同一范围但不读原文；分集规划游标按这个列表计数。
func (r *Repository) DramaChapterSummaries(projectID string) ([]model.ProjectUnit, error) {
	var units []model.ProjectUnit
	err := dramaChapterSummaryQuery(r.db, projectID).Where("status NOT IN ?", []model.ProjectUnitStatus{model.ProjectUnitStatusReserved, model.ProjectUnitStatusRemoved}).Find(&units).Error
	return units, err
}

// DramaChapterOutline 返回全部原著章节（含预留章节）的目录，不读原文。
func (r *Repository) DramaChapterOutline(projectID string) ([]model.ProjectUnit, error) {
	var units []model.ProjectUnit
	err := dramaChapterSummaryQuery(r.db, projectID).Find(&units).Error
	return units, err
}

func dramaChapterSummaryQuery(db *gorm.DB, projectID string) *gorm.DB {
	return db.Select("id", "project_id", "kind", "title", "word_count", "position", "status", "created_at", "updated_at").
		Where("project_id = ? AND kind = ?", projectID, model.ProjectUnitKindChapter).Order("position asc")
}

// ErrDramaChaptersChanged 表示要加入制作的章节已不是预留状态（已被加入或不属于本作品）。
var ErrDramaChaptersChanged = errors.New("drama chapters changed")

// ProduceDramaChapters 把预留章节加入制作，并在同一事务内追加对应的集（编号接在现有分集之后）、
// 把规划游标推到已加入制作的章节数。只在分集规划完成后允许：在途的规划按游标批次读取章节，中途插入会错位。
func (r *Repository) ProduceDramaChapters(projectID string, chapterIDs []string, episodes []model.DramaEpisode) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		production, err := New(tx).DramaProductionForUpdate(projectID)
		if err != nil {
			return err
		}
		if !production.PlanDone {
			return ErrDramaPlanPending
		}
		now := time.Now()
		result := tx.Model(&model.ProjectUnit{}).Where("project_id = ? AND kind = ? AND status = ? AND id IN ?", projectID, model.ProjectUnitKindChapter, model.ProjectUnitStatusReserved, chapterIDs).
			Updates(map[string]any{"status": model.ProjectUnitStatusReady, "updated_at": now})
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != int64(len(chapterIDs)) {
			return ErrDramaChaptersChanged
		}
		var count int64
		if err := tx.Model(&model.ProjectUnit{}).Where("project_id = ? AND kind = ? AND status NOT IN ?", projectID, model.ProjectUnitKindChapter, []model.ProjectUnitStatus{model.ProjectUnitStatusReserved, model.ProjectUnitStatusRemoved}).Count(&count).Error; err != nil {
			return err
		}
		var number int
		if err := tx.Model(&model.DramaEpisode{}).Where("project_id = ?", projectID).Select("COALESCE(MAX(number), 0)").Scan(&number).Error; err != nil {
			return err
		}
		for i := range episodes {
			episodes[i].Number = number + 1 + i
		}
		if len(episodes) > 0 {
			if err := tx.CreateInBatches(&episodes, 200).Error; err != nil {
				return err
			}
		}
		return tx.Model(&model.DramaProduction{}).Where("project_id = ?", projectID).
			Updates(map[string]any{"plan_cursor": count, "plan_done": true, "updated_at": now}).Error
	})
}

func (r *Repository) DramaChaptersByIDs(projectID string, ids []string) ([]model.ProjectUnit, error) {
	var units []model.ProjectUnit
	if len(ids) == 0 {
		return units, nil
	}
	err := r.db.Where("project_id = ? AND kind = ? AND id IN ?", projectID, model.ProjectUnitKindChapter, ids).Order("position asc").Find(&units).Error
	return units, err
}

func (r *Repository) DramaSourceReference(projectID string) (*model.ProjectUnit, error) {
	var unit model.ProjectUnit
	err := r.db.Where("project_id = ? AND kind = ?", projectID, model.ProjectUnitKindSourceReference).Take(&unit).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &unit, nil
}

func (r *Repository) DramaChaptersUnchangedSince(projectID string, ids []string, since time.Time) (bool, error) {
	if len(ids) == 0 {
		return false, nil
	}
	var count int64
	err := r.db.Model(&model.ProjectUnit{}).Where("project_id = ? AND kind = ? AND id IN ? AND updated_at <= ?", projectID, model.ProjectUnitKindChapter, ids, since).Count(&count).Error
	return count == int64(len(ids)), err
}

func (r *Repository) DramaCasts(projectID string) ([]model.DramaCast, error) {
	var casts []model.DramaCast
	err := r.db.Where("project_id = ?", projectID).Order("kind asc, position asc").Find(&casts).Error
	if err == nil {
		inheritDramaCastParentNames(casts)
	}
	return casts, err
}

func (r *Repository) DramaCast(projectID string, id string) (*model.DramaCast, error) {
	var cast model.DramaCast
	if err := r.db.First(&cast, "id = ? AND project_id = ?", id, projectID).Error; err != nil {
		return nil, err
	}
	return &cast, r.resolveDramaCastParentName(&cast)
}

func (r *Repository) CreateDramaCasts(casts []model.DramaCast) error {
	if len(casts) == 0 {
		return nil
	}
	return r.db.Create(&casts).Error
}

func (r *Repository) DramaEpisodes(projectID string) ([]model.DramaEpisode, error) {
	var episodes []model.DramaEpisode
	err := r.db.Omit("subtitle_srt").Where("project_id = ?", projectID).Order("number asc").Find(&episodes).Error
	return episodes, err
}

type DramaEpisodeChapterRef struct {
	ID             string
	ChapterIDsJSON string
}

func (r *Repository) DramaEpisodeChapterRefs(projectID string) ([]DramaEpisodeChapterRef, error) {
	var refs []DramaEpisodeChapterRef
	err := r.db.Model(&model.DramaEpisode{}).Select("id", "chapter_ids_json").Where("project_id = ?", projectID).Find(&refs).Error
	return refs, err
}

func (r *Repository) FailedDramaScriptEpisodes(projectID string) ([]model.DramaEpisode, error) {
	var episodes []model.DramaEpisode
	err := r.db.Select("id", "error", "revision", "rewrite_review_required").
		Where("project_id = ? AND stage = ? AND error <> ''", projectID, model.DramaEpisodeScript).Find(&episodes).Error
	return episodes, err
}

func (r *Repository) DramaEpisode(projectID string, id string) (*model.DramaEpisode, error) {
	var episode model.DramaEpisode
	if err := r.db.First(&episode, "id = ? AND project_id = ?", id, projectID).Error; err != nil {
		return nil, err
	}
	return &episode, nil
}

type DramaVideoWaitState struct {
	Episode  *model.DramaEpisode
	Segments []model.DramaSegment
	Shots    []model.DramaShot
}

func (r *Repository) DramaVideoWaitStates(projectID string, episodeIDs []string) (map[string]*DramaVideoWaitState, error) {
	states := make(map[string]*DramaVideoWaitState, len(episodeIDs))
	if len(episodeIDs) == 0 {
		return states, nil
	}
	var episodes []model.DramaEpisode
	if err := r.db.Select("id", "number", "stage", "media_released", "rewrite_review_required").
		Where("project_id = ? AND id IN ?", projectID, episodeIDs).Find(&episodes).Error; err != nil {
		return nil, err
	}
	if len(episodes) != len(episodeIDs) {
		return nil, gorm.ErrRecordNotFound
	}
	for index := range episodes {
		states[episodes[index].ID] = &DramaVideoWaitState{Episode: &episodes[index]}
	}
	var segments []model.DramaSegment
	if err := r.db.Select("id", "episode_id", "segment_index", "prompt_status", "video_prompt", "video_prompt_override", "video_status", "video_resource_id", "tail_frame_resource_id").
		Where("project_id = ? AND episode_id IN ?", projectID, episodeIDs).Order("episode_id asc, segment_index asc").Find(&segments).Error; err != nil {
		return nil, err
	}
	for _, segment := range segments {
		state := states[segment.EpisodeID]
		state.Segments = append(state.Segments, segment)
	}
	var shots []model.DramaShot
	if err := r.db.Select("episode_id", "segment_index", "scene", "scene_cast_id", "transition", "cast_ids_json", "prop_ids_json", "look_cast_ids_json").
		Where("project_id = ? AND episode_id IN ?", projectID, episodeIDs).Order("episode_id asc, position asc").Find(&shots).Error; err != nil {
		return nil, err
	}
	for _, shot := range shots {
		state := states[shot.EpisodeID]
		state.Shots = append(state.Shots, shot)
	}
	return states, nil
}

func (r *Repository) DramaEpisodeByNumber(projectID string, number int) (*model.DramaEpisode, error) {
	var episode model.DramaEpisode
	err := r.db.Where("project_id = ? AND number = ?", projectID, number).First(&episode).Error
	return &episode, err
}

func (r *Repository) MaxDramaEpisodeNumber(projectID string) (int, error) {
	var number int
	err := r.db.Model(&model.DramaEpisode{}).Where("project_id = ?", projectID).Select("COALESCE(MAX(number), 0)").Scan(&number).Error
	return number, err
}

func (r *Repository) LastDramaEpisode(projectID string) (*model.DramaEpisode, error) {
	var episode model.DramaEpisode
	err := r.db.Where("project_id = ?", projectID).Order("number desc").First(&episode).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &episode, nil
}

// AppendDramaEpisodes 写入规划出的分集并推进规划游标，保证重复回填不会生成重复集。
func (r *Repository) AppendDramaEpisodes(production *model.DramaProduction, episodes []model.DramaEpisode, expectedCursor int) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		result := tx.Model(&model.DramaProduction{}).Where("project_id = ? AND plan_cursor = ?", production.ProjectID, expectedCursor).
			Updates(map[string]any{"plan_cursor": production.PlanCursor, "plan_done": production.PlanDone, "updated_at": time.Now()})
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return gorm.ErrInvalidData
		}
		if len(episodes) == 0 {
			return nil
		}
		return tx.Create(&episodes).Error
	})
}

func (r *Repository) DramaShots(episodeID string) ([]model.DramaShot, error) {
	var shots []model.DramaShot
	err := r.db.Where("episode_id = ?", episodeID).Order("position asc").Find(&shots).Error
	return shots, err
}

func (r *Repository) DramaShot(projectID string, id string) (*model.DramaShot, error) {
	var shot model.DramaShot
	if err := r.db.First(&shot, "id = ? AND project_id = ?", id, projectID).Error; err != nil {
		return nil, err
	}
	return &shot, nil
}

func (r *Repository) CreateDramaTake(take *model.DramaTake) error {
	// 同一次生成只入库一次。拖入视图的历史记录按原始版本区分，任务 ID 只记录来源。
	if take.TaskID != "" && take.OriginTakeID == "" {
		var existing model.DramaTake
		query := r.db.Where("project_id = ? AND task_id = ? AND owner_id = ? AND kind = ? AND COALESCE(origin_take_id, '') = ''", take.ProjectID, take.TaskID, take.OwnerID, take.Kind)
		if take.Kind == "video" {
			query = query.Where("resource_id = ? AND COALESCE(content_duration_ms, 0) = ?", take.ResourceID, take.ContentDurationMs)
		}
		err := query.Take(&existing).Error
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		if err == nil {
			*take = existing
			return nil
		}
	}
	return r.db.Transaction(func(tx *gorm.DB) error {
		var current int
		if err := tx.Model(&model.DramaTake{}).Where("owner_id = ? AND kind = ?", take.OwnerID, take.Kind).Select("COALESCE(MAX(version), 0)").Scan(&current).Error; err != nil {
			return err
		}
		take.Version = current + 1
		return tx.Create(take).Error
	})
}

// DramaTake 按作品读取一条产物版本；找不到时返回 gorm.ErrRecordNotFound。
func (r *Repository) DramaTake(projectID, id string) (*model.DramaTake, error) {
	var take model.DramaTake
	if err := r.db.First(&take, "id = ? AND project_id = ?", id, projectID).Error; err != nil {
		return nil, err
	}
	return &take, nil
}

func (r *Repository) DramaJobsByStatus(projectID string, statuses ...string) ([]model.DramaJob, error) {
	var jobs []model.DramaJob
	err := r.db.Where("project_id = ? AND status IN ?", projectID, statuses).Order("priority desc, created_at asc").Find(&jobs).Error
	return jobs, err
}

func (r *Repository) ActiveDramaEpisodeJobs(projectID, episodeID string, limit int) ([]model.DramaJob, error) {
	var jobs []model.DramaJob
	err := r.db.Where("project_id = ? AND episode_id = ? AND status IN ?", projectID, episodeID, []string{model.DramaJobQueued, model.DramaJobRunning}).Order("priority desc, created_at asc").Limit(limit).Find(&jobs).Error
	return jobs, err
}

func (r *Repository) DramaJob(projectID string, id string) (*model.DramaJob, error) {
	var job model.DramaJob
	if err := r.db.First(&job, "id = ? AND project_id = ?", id, projectID).Error; err != nil {
		return nil, err
	}
	return &job, nil
}

func (r *Repository) IsDramaJobTask(projectID, taskID string, kinds ...string) (bool, error) {
	query := r.db.Model(&model.DramaJob{}).Where("task_id = ? AND project_id = ?", taskID, projectID)
	if len(kinds) > 0 {
		query = query.Where("kind IN ?", kinds)
	}
	var count int64
	err := query.Count(&count).Error
	return count > 0, err
}

func (r *Repository) SetQueuedDramaJobWait(job *model.DramaJob, reason string) error {
	return r.db.Model(job).Where("project_id = ? AND status = ? AND COALESCE(task_id, '') = '' AND COALESCE(error, '') <> ?", job.ProjectID, model.DramaJobQueued, reason).
		Update("error", reason).Error
}

// LatestDramaJob 返回某集某类工作的最近一条记录，用于回看剧本改编的提示词与模型返回。
func (r *Repository) LatestDramaJob(projectID string, kind string, episodeID string) (*model.DramaJob, error) {
	var job model.DramaJob
	err := r.db.Where("project_id = ? AND kind = ? AND episode_id = ?", projectID, kind, episodeID).Order("created_at desc").First(&job).Error
	if err != nil {
		return nil, err
	}
	return &job, nil
}

func (r *Repository) RecentDramaJobs(projectID string, limit int) ([]model.DramaJob, error) {
	return r.RecentDramaJobsFiltered(projectID, limit, DramaQueueFilter{})
}

func (r *Repository) RecentDramaJobsFiltered(projectID string, limit int, filter DramaQueueFilter) ([]model.DramaJob, error) {
	var jobs []model.DramaJob
	order := clause.OrderBy{Expression: clause.Expr{
		SQL:  "CASE status WHEN ? THEN 0 WHEN ? THEN 1 ELSE 2 END, CASE WHEN status = ? THEN created_at END ASC, updated_at DESC, id DESC",
		Vars: []any{model.DramaJobRunning, model.DramaJobQueued, model.DramaJobQueued},
	}}
	err := filter.apply(r.db.Model(&model.DramaJob{}).Where("project_id = ?", projectID), "drama_jobs", "drama_jobs.kind").Order(order).Limit(limit).Find(&jobs).Error
	return jobs, err
}

func (r *Repository) DramaJobCounts(projectID string) (map[string]int64, error) {
	var rows []struct {
		Status string
		Count  int64
	}
	if err := r.db.Model(&model.DramaJob{}).Select("status, COUNT(*) AS count").Where("project_id = ?", projectID).Group("status").Scan(&rows).Error; err != nil {
		return nil, err
	}
	counts := map[string]int64{}
	for _, row := range rows {
		counts[row.Status] = row.Count
	}
	return counts, nil
}

func (r *Repository) CreateDramaJobs(jobs []model.DramaJob) error {
	if len(jobs) == 0 {
		return nil
	}
	return r.db.Transaction(func(tx *gorm.DB) error {
		batch := make([]model.DramaJob, 0, len(jobs))
		for _, job := range jobs {
			if job.Kind == model.DramaJobRender {
				if err := queueDramaRender(tx, &job, 0, false); err != nil {
					return err
				}
			} else {
				batch = append(batch, job)
			}
		}
		if len(batch) == 0 {
			return nil
		}
		return tx.Create(&batch).Error
	})
}

func (r *Repository) QueueDramaComposition(job *model.DramaJob, revision int64, complete bool) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		return queueDramaRender(tx, job, revision, complete)
	})
}

// 自动调度与用户请求可能同时入队；锁住同一集后再判断是否需要新的渲染。
func queueDramaRender(tx *gorm.DB, job *model.DramaJob, revision int64, complete bool) error {
	var episode model.DramaEpisode
	if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Select("id", "revision", "stage", "error", "final_resource_id").First(&episode, "project_id = ? AND id = ?", job.ProjectID, job.EpisodeID).Error; err != nil {
		return err
	}
	var active []model.DramaJob
	if err := tx.Select("id", "kind", "status", "task_id", "payload_json").Where("episode_id = ? AND kind IN ? AND status IN ?", episode.ID, []string{model.DramaJobRender, model.DramaJobCompose}, []string{model.DramaJobQueued, model.DramaJobRunning}).Find(&active).Error; err != nil {
		return err
	}
	if job.Kind == model.DramaJobRender {
		if episode.Stage != model.DramaEpisodeRender || episode.Error != "" || len(active) > 0 {
			return nil
		}
		return tx.Create(job).Error
	}
	if episode.Revision != revision {
		return ErrDramaJobChanged
	}
	for _, existing := range active {
		if existing.ReplaceableByCompose() {
			canceled, err := New(tx).CancelUnboundDramaRenderJob(job.ProjectID, existing.ID)
			if err != nil {
				return err
			}
			if !canceled {
				return ErrDramaJobChanged
			}
			continue
		}
		if existing.Kind == job.Kind && existing.PayloadJSON == job.PayloadJSON {
			return nil
		}
		return ErrDramaJobChanged
	}
	if complete && (episode.Stage == model.DramaEpisodeDone || episode.Stage == model.DramaEpisodeRender) {
		if err := tx.Model(&episode).Updates(map[string]any{"stage": model.DramaEpisodeRender, "error": "", "final_stale": episode.FinalResourceID != ""}).Error; err != nil {
			return err
		}
	}
	return tx.Create(job).Error
}

func (r *Repository) SaveDramaJob(job *model.DramaJob) error {
	job.UpdatedAt = time.Now()
	return r.db.Save(job).Error
}

// RecordDramaJobCost 按 attempts_json 乐观锁写入本次任务的去重记录与作业花费：结算后先落库再应用结果，
// 中断恢复时已记录的任务不会再记一次。作品花费按订单汇总（DramaBillingTotals），这里不改 drama_productions。
func (r *Repository) RecordDramaJobCost(job *model.DramaJob, previousAttempts string) error {
	result := r.db.Model(&model.DramaJob{}).
		Where("id = ? AND project_id = ? AND task_id = ? AND COALESCE(attempts_json, '') = ?", job.ID, job.ProjectID, job.TaskID, previousAttempts).
		Updates(map[string]any{"attempts_json": job.AttemptsJSON, "cost_microcredits": job.CostMicrocredits, "updated_at": time.Now()})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrDramaJobChanged
	}
	return nil
}

// ErrDramaJobChanged 表示作业在读取后已被取消、重试或绑定到其他任务，本次写入作废。
var ErrDramaJobChanged = errors.New("短剧作业已变化，请重新读取")

// BindDramaJobTask 只在作业仍是派发前读到的状态与任务时写入新的绑定（整行写回），
// 防止用户在派发期间取消或重试后被覆盖回运行中，或复活已删除的作业。
func (r *Repository) BindDramaJobTask(job *model.DramaJob, expectedStatus, expectedTaskID string) error {
	job.UpdatedAt = time.Now()
	result := r.db.Model(job).
		Where("project_id = ? AND status = ? AND COALESCE(task_id, '') = ?", job.ProjectID, expectedStatus, expectedTaskID).
		Select("*").Omit("id", "project_id", "created_at").Updates(job)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrDramaJobChanged
	}
	return nil
}

// CancelDramaJobs 取消尚未派发的排队工作；已提交的任务由任务中心各自收尾。
func (r *Repository) CancelQueuedDramaJobs(projectID string, filter func(*gorm.DB) *gorm.DB) error {
	query := r.db.Model(&model.DramaJob{}).Where("project_id = ? AND status = ?", projectID, model.DramaJobQueued)
	if filter != nil {
		query = filter(query)
	}
	return query.Updates(map[string]any{"status": model.DramaJobCanceled, "updated_at": time.Now()}).Error
}

func (r *Repository) CancelUnboundDramaRenderJob(projectID, jobID string) (bool, error) {
	result := r.db.Model(&model.DramaJob{}).
		Where("id = ? AND project_id = ? AND kind = ? AND status = ? AND COALESCE(task_id, '') = ''", jobID, projectID, model.DramaJobRender, model.DramaJobQueued).
		Updates(map[string]any{"status": model.DramaJobCanceled, "updated_at": time.Now()})
	return result.RowsAffected == 1, result.Error
}

func (r *Repository) deleteDramaProductionData(projectID string) error {
	if err := r.DeleteDramaShotMediaForProject(projectID); err != nil {
		return err
	}
	if err := r.DeleteDramaStoryboardForProject(projectID); err != nil {
		return err
	}
	if err := r.DeleteDramaCastViews(projectID); err != nil {
		return err
	}
	for _, entity := range []any{&model.DramaJob{}, &model.DramaTake{}, &model.DramaSegment{}, &model.DramaShot{}, &model.DramaSceneRevision{}, &model.DramaEpisode{}, &model.DramaCast{}, &model.DramaProduction{}} {
		if err := r.db.Where("project_id = ?", projectID).Delete(entity).Error; err != nil {
			return err
		}
	}
	return nil
}

// FailedDramaCastErrors 返回各角色/场景最近一次参考图失败的原因，供收件箱展示真实错误。
func (r *Repository) FailedDramaCastErrors(projectID string) (map[string]string, error) {
	var jobs []model.DramaJob
	err := r.db.Select("cast_id", "error").
		Where("project_id = ? AND kind = ? AND status = ? AND cast_id <> ''", projectID, model.DramaJobCastImage, model.DramaJobFailed).
		Order("updated_at asc").Find(&jobs).Error
	errors := make(map[string]string, len(jobs))
	for _, job := range jobs {
		errors[job.CastID] = job.Error
	}
	return errors, err
}

func (r *Repository) FailedDramaCastIDs(projectID string) ([]string, error) {
	var ids []string
	err := r.db.Model(&model.DramaCast{}).Where("project_id = ? AND image_status = ?", projectID, model.DramaMediaFailed).Order("id").Pluck("id", &ids).Error
	return ids, err
}

func (r *Repository) LatestFailedDramaCastImageJob(projectID, castID string) (*model.DramaJob, error) {
	var job model.DramaJob
	err := r.db.Where("project_id = ? AND cast_id = ? AND kind = ? AND status = ? AND task_id <> ''", projectID, castID, model.DramaJobCastImage, model.DramaJobFailed).
		Order("created_at desc").Take(&job).Error
	return &job, err
}

// AttentionDramaShots 返回需要人工处理的失败镜头，供“待处理”收件箱使用。

func (r *Repository) DramaProjectsPage(userID string, search string, status string, page int, pageSize int) ([]model.Project, int64, error) {
	query := r.db.Model(&model.Project{}).
		Joins("JOIN drama_productions ON drama_productions.project_id = projects.id").
		Where("projects.user_id = ?", userID)
	if search = strings.TrimSpace(search); search != "" {
		query = query.Where("LOWER(projects.name) LIKE ? ESCAPE '\\'", "%"+strings.ToLower(escapeLike(search))+"%")
	}
	if status != "" {
		query = query.Where("drama_productions.status = ?", status)
	}
	var total int64
	if err := query.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	var projects []model.Project
	err := query.Select("projects.*").Order("projects.updated_at desc").Offset((page - 1) * pageSize).Limit(pageSize).Find(&projects).Error
	return projects, total, err
}

// DramaStatusCounts 统计用户各状态的短剧数量，供列表筛选标签显示。
func (r *Repository) DramaStatusCounts(userID string) (map[string]int64, error) {
	var rows []struct {
		Status string
		Count  int64
	}
	err := r.db.Model(&model.DramaProduction{}).Select("status, COUNT(*) AS count").Where("user_id = ?", userID).Group("status").Scan(&rows).Error
	result := map[string]int64{}
	for _, row := range rows {
		result[row.Status] = row.Count
	}
	return result, err
}

func escapeLike(value string) string {
	return strings.NewReplacer(`\`, `\\`, "%", `\%`, "_", `\_`).Replace(value)
}

func (r *Repository) DramaProductionsForUser(userID string, projectIDs []string) (map[string]model.DramaProduction, error) {
	var productions []model.DramaProduction
	if len(projectIDs) == 0 {
		return map[string]model.DramaProduction{}, nil
	}
	if err := r.db.Where("user_id = ? AND project_id IN ?", userID, projectIDs).Find(&productions).Error; err != nil {
		return nil, err
	}
	result := make(map[string]model.DramaProduction, len(productions))
	for _, production := range productions {
		result[production.ProjectID] = production
	}
	return result, nil
}

// DramaEpisodeCounts 汇总项目列表卡片所需的集数与完成数。
func (r *Repository) DramaEpisodeCounts(projectIDs []string) (map[string][2]int64, error) {
	var rows []struct {
		ProjectID string
		Total     int64
		Done      int64
	}
	result := map[string][2]int64{}
	if len(projectIDs) == 0 {
		return result, nil
	}
	err := r.db.Model(&model.DramaEpisode{}).Select("project_id, COUNT(*) AS total, SUM(CASE WHEN stage = 'done' AND NOT final_stale THEN 1 ELSE 0 END) AS done").
		Where("project_id IN ?", projectIDs).Group("project_id").Scan(&rows).Error
	for _, row := range rows {
		result[row.ProjectID] = [2]int64{row.Total, row.Done}
	}
	return result, err
}

// DramaCoverResources 取每个项目前几张已就绪的角色参考图，列表卡片拼成封面。
func (r *Repository) DramaCoverResources(projectIDs []string, limit int) (map[string][]string, error) {
	var casts []model.DramaCast
	result := map[string][]string{}
	if len(projectIDs) == 0 {
		return result, nil
	}
	err := r.db.Select("project_id", "image_resource_id", "position").Where("project_id IN ? AND kind = ? AND image_status = ?", projectIDs, "character", model.DramaMediaReady).
		Order("position asc").Find(&casts).Error
	for _, cast := range casts {
		if len(result[cast.ProjectID]) < limit {
			result[cast.ProjectID] = append(result[cast.ProjectID], cast.ImageResourceID)
		}
	}
	return result, err
}

// ===== 定向更新 =====
// 调度循环与用户操作并发写同一行时，整行 Save 会互相覆盖；以下方法只写各自负责的列，
// 并用状态或版本号做条件，过期的写入直接失效，由下一轮调度重新推导。

// UpdateDramaProduction 写入用户侧控制字段，并递增版本。
func (r *Repository) UpdateDramaProduction(projectID string, fields map[string]any) error {
	fields["updated_at"] = time.Now()
	fields["revision"] = gorm.Expr("revision + 1")
	return r.db.Model(&model.DramaProduction{}).Where("project_id = ?", projectID).Updates(fields).Error
}

// SaveDramaProductionProgress 写入调度循环负责的进度字段；状态只在仍处于 expectedStatus 时改变。
func (r *Repository) SaveDramaProductionProgress(production *model.DramaProduction, expectedStatus string, statusChanged bool, expectedBudget ...int64) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		now := time.Now()
		if err := tx.Model(&model.DramaProduction{}).Where("project_id = ?", production.ProjectID).Updates(map[string]any{
			"stage": production.Stage, "bible_json": production.BibleJSON, "spent_microcredits": production.SpentMicrocredits,
			"plan_done": production.PlanDone, "last_tick_at": production.LastTickAt, "updated_at": now,
		}).Error; err != nil {
			return err
		}
		if !statusChanged {
			return nil
		}
		status := tx.Model(&model.DramaProduction{}).Where("project_id = ? AND status = ?", production.ProjectID, expectedStatus)
		if len(expectedBudget) > 0 {
			status = status.Where("budget_microcredits = ?", expectedBudget[0])
		}
		return status.Updates(map[string]any{"status": production.Status, "pause_reason": production.PauseReason}).Error
	})
}

// UpdateDramaEpisodeIfRevision 只在集未被用户改动（版本未变）时写入调度结果。
func (r *Repository) UpdateDramaEpisodeIfRevision(id string, revision int64, fields map[string]any) (bool, error) {
	fields["updated_at"] = time.Now()
	result := r.db.Model(&model.DramaEpisode{}).Where("id = ? AND revision = ?", id, revision).Updates(fields)
	return result.RowsAffected == 1, result.Error
}

func (r *Repository) ApplyPartialDramaFinal(id string, revision int64, previousResourceID, resourceID, subtitles string) error {
	query := r.db.Model(&model.DramaEpisode{}).Where("id = ? AND revision = ? AND COALESCE(final_resource_id, '') = ?", id, revision, previousResourceID)
	if previousResourceID != "" {
		query = query.Where("final_stale = ?", true)
	}
	return query.Updates(map[string]any{"final_resource_id": resourceID, "subtitle_srt": subtitles, "final_stale": true, "updated_at": time.Now()}).Error
}

// UpdateDramaEpisodeUser 写入用户修改并递增版本，使调度循环基于旧版本的写入失效。
func (r *Repository) UpdateDramaEpisodeUser(id string, fields map[string]any) error {
	fields["updated_at"] = time.Now()
	fields["revision"] = gorm.Expr("revision + 1")
	return r.db.Model(&model.DramaEpisode{}).Where("id = ?", id).Updates(fields).Error
}

func (r *Repository) ClearDramaEpisodeErrors(projectID string, keepEpisodes []string) error {
	episodes := r.db.Model(&model.DramaEpisode{}).Where("project_id = ? AND error <> ''", projectID)
	if len(keepEpisodes) > 0 {
		episodes = episodes.Where("id NOT IN ?", keepEpisodes)
	}
	return episodes.Updates(map[string]any{"error": "", "revision": gorm.Expr("revision + 1"), "updated_at": time.Now()}).Error
}

// UpdateDramaShotIf 只在槽位状态仍为 allowed 之一时写入，防止旧任务结果覆盖用户刚发起的重做。

func (r *Repository) UpdateDramaCastIf(id string, allowed []string, fields map[string]any) (bool, error) {
	return r.updateDramaCastMediaConditional(id, fields, func(db *gorm.DB) *gorm.DB {
		return db.Where("image_status IN ?", allowed)
	})
}

// ApplyDramaScript 写入一集的新镜头；revision 不为 nil 时要求集版本未变。
func (r *Repository) ApplyDramaScript(episodeID string, revision *int64, fields map[string]any, shots []model.DramaShot) (bool, error) {
	applied := false
	err := r.db.Transaction(func(tx *gorm.DB) error {
		fields["updated_at"] = time.Now()
		query := tx.Model(&model.DramaEpisode{}).Where("id = ?", episodeID)
		if revision != nil {
			query = query.Where("revision = ?", *revision)
		} else {
			fields["revision"] = gorm.Expr("revision + 1")
		}
		result := query.Updates(fields)
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return nil
		}
		if err := tx.Where("episode_id = ?", episodeID).Delete(&model.DramaShot{}).Error; err != nil {
			return err
		}
		// 剧情段随镜头重新切分，旧段的提示词不再对得上，重建为待撰写。
		if err := tx.Where("episode_id = ?", episodeID).Delete(&model.DramaSegment{}).Error; err != nil {
			return err
		}
		if len(shots) > 0 {
			if err := tx.CreateInBatches(&shots, 100).Error; err != nil {
				return err
			}
			segments := []model.DramaSegment{}
			seen := map[int]bool{}
			now := time.Now()
			for _, shot := range shots {
				if !seen[shot.SegmentIndex] {
					seen[shot.SegmentIndex] = true
					segments = append(segments, model.DramaSegment{ID: kernel.NewID(), ProjectID: shot.ProjectID, EpisodeID: episodeID, SegmentIndex: shot.SegmentIndex, CreatedAt: now, UpdatedAt: now})
				}
			}
			if err := tx.Create(&segments).Error; err != nil {
				return err
			}
		}
		applied = true
		return nil
	})
	return applied, err
}

func (r *Repository) UpdateDramaCastFields(id string, fields map[string]any) error {
	if category, ok := fields["category"]; ok && len(fields) == 1 {
		return r.db.Model(&model.DramaCast{}).Where("id = ?", id).Update("category", category).Error
	}
	return r.db.Transaction(func(tx *gorm.DB) error {
		var cast model.DramaCast
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&cast, "id = ?", id).Error; err != nil {
			return err
		}
		if name, ok := fields["name"].(string); ok && name != cast.Name && strings.TrimSpace(cast.Name) != "" {
			aliasesJSON := cast.AliasesJSON
			if raw, ok := fields["aliases_json"].(string); ok {
				aliasesJSON = raw
			}
			var aliases []string
			_ = json.Unmarshal([]byte(aliasesJSON), &aliases)
			seen := map[string]bool{name: true}
			merged := make([]string, 0, len(aliases)+1)
			for _, alias := range append(aliases, cast.Name) {
				alias = strings.TrimSpace(alias)
				if alias != "" && !seen[alias] {
					seen[alias] = true
					merged = append(merged, alias)
				}
			}
			raw, _ := json.Marshal(merged)
			fields["aliases_json"] = string(raw)
		}
		fields["updated_at"] = time.Now()
		fields["revision"] = gorm.Expr("revision + 1")
		clearDramaCastTakeOnImageReplace(fields)
		// 任何版本变更都会拒绝旧图片结果，待生成槽位也必须退出等待，避免永久显示运行中。
		imageStatus, explicitImageStatus := fields["image_status"]
		if !explicitImageStatus {
			fields["image_status"] = gorm.Expr("CASE WHEN image_status IN ? THEN ? ELSE image_status END", []string{model.DramaMediaQueued, model.DramaMediaRunning}, model.DramaMediaStale)
		}
		if !explicitImageStatus || imageStatus == model.DramaMediaStale {
			if err := tx.Model(&model.DramaJob{}).Where("cast_id = ? AND kind = ? AND status = ?", id, model.DramaJobCastImage, model.DramaJobQueued).
				Updates(map[string]any{"status": model.DramaJobCanceled, "updated_at": time.Now()}).Error; err != nil {
				return err
			}
		}
		if err := tx.Model(&model.DramaCast{}).Where("id = ?", id).Updates(fields).Error; err != nil {
			return err
		}
		// Asset definitions are attached when submitting video, rather than baked into segment drafts.
		changed := false
		for key, previous := range map[string]string{"name": cast.Name, "appearance": cast.Appearance, "description": cast.Description, "voice_instructions": cast.VoiceInstructions, "voice_profile_id": cast.VoiceProfileID, "voice_sample_resource_id": cast.VoiceSampleResourceID, "aliases_json": cast.AliasesJSON} {
			if value, ok := fields[key]; ok && value != previous {
				changed = true
			}
		}
		if !changed && !dramaCastVideoImageChanged(cast, fields) {
			return nil
		}
		return invalidateDramaCastAssetVideos(tx, cast, changed)
	})
}

func dramaCastVideoImageChanged(cast model.DramaCast, fields map[string]any) bool {
	resourceID := cast.ImageResourceID
	if value, ok := fields["image_resource_id"].(string); ok {
		if value != resourceID {
			return true
		}
		resourceID = value
	}
	return fields["image_status"] == model.DramaMediaReady && cast.ImageStatus != model.DramaMediaReady && resourceID != ""
}

func (r *Repository) updateDramaCastMediaConditional(id string, fields map[string]any, condition func(*gorm.DB) *gorm.DB) (bool, error) {
	fields["updated_at"] = time.Now()
	clearDramaCastTakeOnImageReplace(fields)
	if _, imageResource := fields["image_resource_id"]; !imageResource && fields["image_status"] != model.DramaMediaReady {
		result := condition(r.db.Model(&model.DramaCast{}).Where("id = ?", id)).Updates(fields)
		return result.RowsAffected == 1, result.Error
	}
	applied := false
	err := r.db.Transaction(func(tx *gorm.DB) error {
		var cast model.DramaCast
		err := condition(tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("id = ?", id)).First(&cast).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil
		}
		if err != nil {
			return err
		}
		result := condition(tx.Model(&model.DramaCast{}).Where("id = ?", id)).Updates(fields)
		if result.Error != nil {
			return result.Error
		}
		applied = result.RowsAffected == 1
		if applied && dramaCastVideoImageChanged(cast, fields) {
			return invalidateDramaCastAssetVideos(tx, cast, false)
		}
		return nil
	})
	return applied, err
}

func clearDramaCastTakeOnImageReplace(fields map[string]any) {
	_, hasImage := fields["image_resource_id"]
	_, hasTake := fields["image_take_id"]
	if hasImage && !hasTake {
		fields["image_take_id"] = ""
	}
}

func invalidateDramaCastAssetVideos(tx *gorm.DB, cast model.DramaCast, staleReady bool) error {
	shots, err := (&Repository{db: tx}).DramaShotsReferencingCast(cast.ProjectID, cast.ID)
	if err != nil {
		return err
	}
	seen := map[string]bool{}
	for _, shot := range shots {
		key := shot.EpisodeID + ":" + fmt.Sprint(shot.SegmentIndex)
		if seen[key] {
			continue
		}
		seen[key] = true
		var segment model.DramaSegment
		if err := tx.Where("episode_id = ? AND segment_index = ?", shot.EpisodeID, shot.SegmentIndex).First(&segment).Error; err != nil {
			return err
		}
		if _, err := invalidateDramaSegmentAssetVideo(tx, segment, staleReady); err != nil {
			return err
		}
	}
	return nil
}

// Asset updates leave the segment draft and its revision intact, including in-flight writing.
// Running video jobs remain active for billing and history; VideoRevision prevents stale adoption.
func invalidateDramaSegmentAssetVideo(tx *gorm.DB, segment model.DramaSegment, staleReady bool) (bool, error) {
	cascade, err := dramaSegmentVideoCascades(tx, segment.EpisodeID)
	if err != nil {
		return false, err
	}
	segments := tx.Model(&model.DramaSegment{}).Where("episode_id = ?", segment.EpisodeID)
	if cascade {
		segments = segments.Where("segment_index >= ?", segment.SegmentIndex)
	} else {
		segments = segments.Where("id = ?", segment.ID)
	}
	var affected []model.DramaSegment
	if err := segments.Find(&affected).Error; err != nil {
		return false, err
	}
	ids, marked := make([]string, 0, len(affected)), false
	for _, current := range affected {
		ids = append(ids, current.ID)
		if current.VideoStatus == model.DramaMediaRunning || staleReady && (current.VideoStatus != "" || current.VideoResourceID != "") {
			marked = true
		}
	}
	return marked, invalidateDramaAssetVideoRows(tx, segment.EpisodeID, ids, staleReady, marked)
}

func invalidateDramaAssetVideoRows(tx *gorm.DB, episodeID string, ids []string, staleReady, marked bool) error {
	staleStatuses := []string{model.DramaMediaRunning, model.DramaMediaQueued}
	if staleReady {
		staleStatuses = append(staleStatuses, model.DramaMediaReady)
	}
	if err := tx.Model(&model.DramaSegment{}).Where("id IN ?", ids).Updates(map[string]any{
		"video_status":   gorm.Expr("CASE WHEN video_status IN ? THEN ? ELSE video_status END", staleStatuses, model.DramaMediaStale),
		"video_revision": gorm.Expr("video_revision + 1"),
		"updated_at":     time.Now(),
	}).Error; err != nil {
		return err
	}
	jobs := tx.Model(&model.DramaJob{}).Where("episode_id = ? AND status = ?", episodeID, model.DramaJobQueued)
	if marked {
		jobs = jobs.Where("(kind = ? AND shot_id IN ?) OR kind = ?", model.DramaJobSegmentVideo, ids, model.DramaJobRender)
	} else {
		jobs = jobs.Where("kind = ? AND shot_id IN ?", model.DramaJobSegmentVideo, ids)
	}
	if err := jobs.Updates(map[string]any{"status": model.DramaJobCanceled, "updated_at": time.Now()}).Error; err != nil {
		return err
	}
	if !marked {
		return nil
	}
	return tx.Model(&model.DramaEpisode{}).Where("id = ?", episodeID).Updates(map[string]any{
		"stage":       gorm.Expr("CASE WHEN stage IN ? THEN ? ELSE stage END", []string{model.DramaEpisodeRender, model.DramaEpisodeDone}, model.DramaEpisodeVideo),
		"final_stale": true,
		"revision":    gorm.Expr("revision + 1"),
		"updated_at":  time.Now(),
	}).Error
}

// promptStatusAfterInputChange 决定撰写素材变化后的提示词状态：写好的才标记过期、等用户确认重写；
// 待撰写或撰写中的退回待撰写，由调度按新素材自动写；失败保持失败，等用户重试。
func promptStatusAfterInputChange(current string) string {
	switch current {
	case model.DramaPromptConflict:
		return model.DramaPromptConflict
	case model.DramaPromptReview:
		return model.DramaPromptConflict
	case model.DramaMediaReady, model.DramaMediaStale:
		return model.DramaMediaStale
	case model.DramaMediaFailed:
		return model.DramaMediaFailed
	}
	return ""
}
func (r *Repository) UpdateDramaCastRevision(id string, revision int64, fields map[string]any) (bool, error) {
	return r.updateDramaCastMediaConditional(id, fields, func(db *gorm.DB) *gorm.DB {
		return db.Where("revision = ?", revision)
	})
}

// UpdateDramaEpisodeMeta 修改不影响已生成内容的集字段（标题、素材类型），不递增版本，避免打断调度写入。
func (r *Repository) UpdateDramaEpisodeMeta(episodeID string, fields map[string]any) error {
	fields["updated_at"] = time.Now()
	return r.db.Model(&model.DramaEpisode{}).Where("id = ?", episodeID).Updates(fields).Error
}

func (r *Repository) DramaSegments(episodeID string) ([]model.DramaSegment, error) {
	var segments []model.DramaSegment
	err := r.db.Where("episode_id = ?", episodeID).Order("segment_index asc").Find(&segments).Error
	return segments, err
}

// SaveDramaSegmentOverride 一次保存改写及其参考图编号。
func (r *Repository) SaveDramaSegmentOverride(segment model.DramaSegment) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		var current model.DramaSegment
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("episode_id = ? AND segment_index = ?", segment.EpisodeID, segment.SegmentIndex).First(&current).Error; err != nil {
			return err
		}
		if current.VideoPromptOverride == segment.VideoPromptOverride && current.ReferenceLabelsJSON == segment.ReferenceLabelsJSON {
			return nil
		}
		return invalidateDramaSegment(tx, current, map[string]any{"video_prompt_override": segment.VideoPromptOverride, "reference_labels_json": segment.ReferenceLabelsJSON}, true)
	})
}

var ErrDramaSegmentEditConflict = errors.New("drama segment changed while editing")

// SaveDramaSegmentEdits 原子保存参考选择与按其身份换号的正文，拒绝覆盖计算换号后发生的并发编辑。
func (r *Repository) SaveDramaSegmentEdits(segment model.DramaSegment, fields map[string]any) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		var current model.DramaSegment
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("id = ? AND project_id = ?", segment.ID, segment.ProjectID).First(&current).Error; err != nil {
			return err
		}
		if current.Revision != segment.Revision {
			return ErrDramaSegmentEditConflict
		}
		values := map[string]string{"reference_order_json": current.ReferenceOrderJSON, "reference_cast_ids_json": current.ReferenceCastIDsJSON, "reference_images_json": current.ReferenceImagesJSON, "audio_cast_ids_json": current.AudioCastIDsJSON, "video_prompt_override": current.VideoPromptOverride, "prompt_status": current.PromptStatus, "prompt_error": current.PromptError, "reference_labels_json": current.ReferenceLabelsJSON}
		changed, referencesChanged := false, false
		for key, value := range fields {
			if values[key] != value {
				changed = true
				if key == "reference_cast_ids_json" || key == "reference_images_json" || key == "audio_cast_ids_json" || key == "reference_order_json" {
					referencesChanged = true
				}
			}
		}
		if !changed {
			return nil
		}
		if _, explicitStatus := fields["prompt_status"]; referencesChanged && !explicitStatus {
			fields["prompt_status"] = promptStatusAfterInputChange(current.PromptStatus)
		}
		return invalidateDramaSegment(tx, current, fields, true)
	})
}

// RequestDramaSegmentPrompts 把指定段标记为待撰写；正在撰写的段保持不动。返回实际排队的段数。
func (r *Repository) RequestDramaSegmentPrompts(projectID, episodeID string, indexes []int) (int, error) {
	return r.requestDramaSegmentPrompts(projectID, episodeID, indexes, false)
}

// RequestDramaGuideSegmentPrompts 只重排所选文字段及其视频依赖。
func (r *Repository) RequestDramaGuideSegmentPrompts(projectID, episodeID string, indexes []int) (int, error) {
	return r.requestDramaSegmentPrompts(projectID, episodeID, indexes, true)
}

func (r *Repository) requestDramaSegmentPrompts(projectID, episodeID string, indexes []int, guided bool) (int, error) {
	queued := 0
	err := r.db.Transaction(func(tx *gorm.DB) error {
		for _, index := range indexes {
			var segment model.DramaSegment
			if err := tx.Where("project_id = ? AND episode_id = ? AND segment_index = ?", projectID, episodeID, index).First(&segment).Error; err != nil {
				return err
			}
			if segment.PromptStatus == "" || segment.PromptStatus == model.DramaMediaQueued || segment.PromptStatus == model.DramaMediaRunning {
				continue
			}
			if guided {
				if segment.VideoStatus == model.DramaMediaQueued || segment.VideoStatus == model.DramaMediaRunning {
					continue
				}
				if err := requestDramaSegmentPrompt(tx, segment, segment.VideoResourceID != "", false); err != nil {
					return err
				}
			} else {
				if err := invalidateDramaSegment(tx, segment, map[string]any{"prompt_status": "", "prompt_error": ""}, true); err != nil {
					return err
				}
			}
			queued++
		}
		return nil
	})
	return queued, err
}

// PendingDramaSegments 返回待撰写提示词的段；按集与段序排列。
func (r *Repository) PendingDramaSegments(projectID string) ([]model.DramaSegment, error) {
	var segments []model.DramaSegment
	started := r.db.Model(&model.DramaEpisode{}).Select("id").Where("project_id = ? AND stage <> ?", projectID, model.DramaEpisodeDraft)
	err := r.db.Where("project_id = ? AND prompt_status = ? AND episode_id IN (?)", projectID, "", started).Order("episode_id asc, segment_index asc").Limit(500).Find(&segments).Error
	return segments, err
}

func (r *Repository) DramaSegment(projectID string, id string) (*model.DramaSegment, error) {
	var segment model.DramaSegment
	if err := r.db.First(&segment, "id = ? AND project_id = ?", id, projectID).Error; err != nil {
		return nil, err
	}
	return &segment, nil
}

// MarkDramaSegmentVideoStale 在参考图重做后让该段已生成或生成中的视频过期。提示词只引用参考图编号，
// 不含图片内容，因此保持不变；如有排队的重做请求，保留请求并更新版本。返回是否有视频被标记。
func (r *Repository) MarkDramaSegmentVideoStale(episodeID string, index int) (bool, error) {
	marked := false
	err := r.db.Transaction(func(tx *gorm.DB) error {
		var segment model.DramaSegment
		if err := tx.Where("episode_id = ? AND segment_index = ?", episodeID, index).First(&segment).Error; err != nil {
			return err
		}
		var err error
		marked, err = invalidateDramaSegmentAssetVideo(tx, segment, true)
		return err
	})
	return marked, err
}

// DeleteDramaCastLook 删除一套造型，并把引用它的镜头回退到角色本体（从 look_cast_ids_json 里移除）。
// 段级手动参考中的造型同步回退到角色本体，重新编号后提示词与视频过期。
func (r *Repository) DeleteDramaCastLook(userID, projectID, lookID string, beforeDelete func(*Repository) error) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		repo := New(tx)
		if _, err := repo.DramaProductionForUpdate(projectID); err != nil {
			return err
		}
		if err := repo.RequireNoDramaCastViews(projectID, lookID); err != nil {
			return err
		}
		var look model.DramaCast
		if err := tx.First(&look, "id = ? AND project_id = ? AND parent_id <> ''", lookID, projectID).Error; err != nil {
			return err
		}
		if look.ImageStatus == model.DramaMediaRunning {
			return ErrDramaCastBusy
		}
		refs, err := repo.DramaCastDeleteReferences(userID, projectID, []string{lookID})
		if err != nil {
			return err
		}
		if len(refs.CanvasIDs) > 0 {
			return ErrDramaCastCanvasReference
		}
		if refs.ActiveTasks > 0 {
			return ErrDramaCastBusy
		}
		for _, job := range refs.Jobs {
			if job.Status == model.DramaJobRunning || (job.Status == model.DramaJobQueued && job.TaskID != "") {
				return ErrDramaCastBusy
			}
		}
		if beforeDelete != nil {
			if err := beforeDelete(repo); err != nil {
				return err
			}
		}
		if err := repo.PreserveDramaCastImage(look); err != nil {
			return err
		}
		removed := map[string]bool{lookID: true}
		var episodes []model.DramaEpisode
		if err := tx.Select("id", "asset_ids_json").Where("project_id = ? AND asset_ids_json <> ''", projectID).Find(&episodes).Error; err != nil {
			return err
		}
		for _, episode := range episodes {
			if kept, changed := removeDramaCastIDs(episode.AssetIDsJSON, removed); changed {
				if err := tx.Model(&model.DramaEpisode{}).Where("id = ? AND project_id = ?", episode.ID, projectID).UpdateColumn("asset_ids_json", kept).Error; err != nil {
					return err
				}
			}
		}
		var shots []model.DramaShot
		if err := tx.Where("project_id = ? AND look_cast_ids_json LIKE ?", projectID, "%\""+lookID+"\"%").Find(&shots).Error; err != nil {
			return err
		}
		for _, shot := range shots {
			var ids []string
			_ = json.Unmarshal([]byte(shot.LookCastIDsJSON), &ids)
			kept := make([]string, 0, len(ids))
			for _, id := range ids {
				if id != lookID {
					kept = append(kept, id)
				}
			}
			encoded, _ := json.Marshal(kept)
			if err := tx.Model(&model.DramaShot{}).Where("id = ?", shot.ID).Update("look_cast_ids_json", string(encoded)).Error; err != nil {
				return err
			}
		}
		var segments []model.DramaSegment
		if err := tx.Where("project_id = ? AND reference_cast_ids_json LIKE ?", projectID, "%\""+lookID+"\"%").Find(&segments).Error; err != nil {
			return err
		}
		for _, segment := range segments {
			var ids []string
			if err := json.Unmarshal([]byte(segment.ReferenceCastIDsJSON), &ids); err != nil {
				return err
			}
			kept := []string{}
			seen := map[string]bool{}
			for _, id := range ids {
				if id == lookID {
					id = look.ParentID
				}
				if !seen[id] {
					kept = append(kept, id)
					seen[id] = true
				}
			}
			encoded, err := json.Marshal(kept)
			if err != nil {
				return err
			}
			if err := invalidateDramaSegment(tx, segment, map[string]any{"reference_cast_ids_json": string(encoded), "prompt_status": promptStatusAfterInputChange(segment.PromptStatus)}, true); err != nil {
				return err
			}
		}
		if err := repo.detachDramaShotMediaSubjects(projectID, removed); err != nil {
			return err
		}
		return repo.DeleteDramaCastCatalog(projectID, []string{lookID})
	})
}

func (r *Repository) DramaShotsReferencingCast(projectID string, castID string) ([]model.DramaShot, error) {
	var shots []model.DramaShot
	var related []model.DramaCast
	if err := r.db.Where("project_id = ? AND (id = ? OR parent_id = ?)", projectID, castID, castID).Find(&related).Error; err != nil {
		return nil, err
	}
	ids, names := []string{castID}, map[string]bool{}
	for _, cast := range related {
		if cast.ID != castID {
			ids = append(ids, cast.ID)
		} else if cast.Kind == "character" && cast.ParentID == "" {
			var aliases []string
			_ = json.Unmarshal([]byte(cast.AliasesJSON), &aliases)
			for _, name := range append(aliases, cast.Name) {
				if key := dramaCastSpeakerKey(name); key != "" {
					names[key] = true
				}
			}
		}
	}
	references := r.db.Where("scene_cast_id = ?", castID)
	for _, id := range ids {
		pattern := "%\"" + id + "\"%"
		segments := r.db.Model(&model.DramaSegment{}).Select("1").Where("drama_segments.episode_id = drama_shots.episode_id AND drama_segments.segment_index = drama_shots.segment_index AND (reference_cast_ids_json LIKE ? OR audio_cast_ids_json LIKE ?)", pattern, pattern)
		references = references.Or("cast_ids_json LIKE ? OR prop_ids_json LIKE ? OR look_cast_ids_json LIKE ? OR EXISTS (?)", pattern, pattern, pattern, segments)
	}
	if err := r.db.Where("project_id = ?", projectID).Where(references).Find(&shots).Error; err != nil {
		return nil, err
	}
	if len(names) > 0 {
		var voiced []model.DramaShot
		if err := r.db.Where("project_id = ? AND TRIM(dialogue) <> '' AND TRIM(speaker) <> ''", projectID).Find(&voiced).Error; err != nil {
			return nil, err
		}
		seen := make(map[string]bool, len(shots))
		for _, shot := range shots {
			seen[shot.ID] = true
		}
		for _, shot := range voiced {
			key := dramaCastSpeakerKey(shot.Speaker)
			if key != "旁白" && key != "narrator" && key != "画外音" && names[key] && !seen[shot.ID] {
				shots = append(shots, shot)
			}
		}
	}
	return shots, nil
}

func dramaCastSpeakerKey(value string) string {
	var key strings.Builder
	for _, char := range strings.ToLower(strings.TrimSpace(value)) {
		if !unicode.IsSpace(char) && !unicode.IsPunct(char) {
			key.WriteRune(char)
		}
	}
	return key.String()
}

// DramaSegmentStat 是集列表进度使用的剧情段聚合计数；PromptSucceeded 排除提示词或视频失败的已就绪提示词；VideoGenerated 是持有视频的段（含已过期的旧视频）。
type DramaSegmentStat struct {
	EpisodeID         string
	Total             int64
	PromptReady       int64
	FirstPromptReview *int
	VideoRequestable  int64
	VideoReady        int64
	VideoGenerated    int64
	Failed            int64
	FailedVideos      int64
	PromptSucceeded   int64
}

func (r *Repository) DramaSegmentStats(projectID string) (map[string]DramaSegmentStat, error) {
	var rows []DramaSegmentStat
	// 与剧情段提交使用的 dramaPromptReady 保持一致。
	promptReady := `((prompt_status = 'ready' AND TRIM(COALESCE(video_prompt, ''), ?) <> '') OR
		(prompt_status IN ('ready', 'stale', 'queued') AND TRIM(COALESCE(video_prompt_override, ''), ?) <> ''))`
	whitespace := " \t\n\r\v\f\u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000"
	err := r.db.Model(&model.DramaSegment{}).Select(`episode_id,
		COUNT(*) AS total,
		SUM(CASE WHEN `+promptReady+` THEN 1 ELSE 0 END) AS prompt_ready,
		SUM(CASE WHEN COALESCE(video_status, '') <> 'failed' AND `+promptReady+` THEN 1 ELSE 0 END) AS prompt_succeeded,
		MIN(CASE WHEN prompt_status IN ('review','conflict') THEN segment_index END) AS first_prompt_review,
		SUM(CASE WHEN video_status IN ('','draft','stale') AND COALESCE(video_resource_id, '') = '' AND `+promptReady+` THEN 1 ELSE 0 END) AS video_requestable,
		SUM(CASE WHEN video_status = 'ready' THEN 1 ELSE 0 END) AS video_ready,
		SUM(CASE WHEN video_resource_id <> '' THEN 1 ELSE 0 END) AS video_generated,
		SUM(CASE WHEN video_status = 'failed' THEN 1 ELSE 0 END) AS failed_videos,
		SUM(CASE WHEN prompt_status = 'failed' OR video_status = 'failed' THEN 1 ELSE 0 END) AS failed`, whitespace, whitespace, whitespace, whitespace, whitespace, whitespace).
		Where("project_id = ?", projectID).Group("episode_id").Scan(&rows).Error
	if err != nil {
		return nil, err
	}
	stats := make(map[string]DramaSegmentStat, len(rows))
	for _, row := range rows {
		stats[row.EpisodeID] = row
	}
	return stats, nil
}

// FailedDramaSegments 返回提示词或视频失败的剧情段，供待处理与一键重试使用。
func (r *Repository) FailedDramaSegments(projectID string, limit int) ([]model.DramaSegment, error) {
	var segments []model.DramaSegment
	query := r.db.Where("project_id = ? AND (prompt_status = ? OR video_status = ?)", projectID, model.DramaMediaFailed, model.DramaMediaFailed).
		Order("updated_at desc")
	if limit > 0 {
		query = query.Limit(limit)
	}
	err := query.Find(&segments).Error
	return segments, err
}

func (r *Repository) RetryFailedDramaSegments(projectID string, includePrompts bool) (int, error) {
	failed := model.DramaMediaFailed
	query := r.db.Model(&model.DramaSegment{}).Where("project_id = ?", projectID)
	// 只重放已付费且版本匹配的历史视频结果。失败的段视频不能重新进入生成队列。
	replay := r.db.Model(&model.DramaJob{}).Select("shot_id").Where("project_id = ? AND kind = ? AND status = ? AND task_id <> ''", projectID, model.DramaJobSegmentVideo, model.DramaJobRunning)
	paid := "video_status = ? AND id IN (?)"
	fields := map[string]any{"video_status": gorm.Expr("CASE WHEN "+paid+" THEN ? ELSE video_status END", failed, replay, model.DramaMediaRunning), "video_error": gorm.Expr("CASE WHEN "+paid+" THEN '' ELSE video_error END", failed, replay), "updated_at": time.Now()}
	if includePrompts {
		query = query.Where("(prompt_status = ? OR ("+paid+"))", failed, failed, replay)
		fields["prompt_status"] = gorm.Expr("CASE WHEN prompt_status = ? THEN '' ELSE prompt_status END", failed)
		fields["prompt_error"] = gorm.Expr("CASE WHEN prompt_status = ? THEN '' ELSE prompt_error END", failed)
	} else {
		query = query.Where(paid, failed, replay)
	}
	result := query.Updates(fields)
	return int(result.RowsAffected), result.Error
}

func (r *Repository) UpdateDramaSegmentFields(id string, fields map[string]any) error {
	fields["updated_at"] = time.Now()
	return r.db.Model(&model.DramaSegment{}).Where("id = ?", id).Updates(fields).Error
}

func (r *Repository) UpdateDramaSegmentRevision(id string, revision int64, fields map[string]any) (bool, error) {
	fields["updated_at"] = time.Now()
	result := r.db.Model(&model.DramaSegment{}).Where("id = ? AND revision = ?", id, revision).Updates(fields)
	return result.RowsAffected > 0, result.Error
}

func (r *Repository) UpdateDramaSegmentTail(source model.DramaSegment, fields map[string]any) (bool, error) {
	fields["updated_at"] = time.Now()
	result := r.db.Model(&model.DramaSegment{}).
		Where("id = ? AND revision = ? AND video_revision = ? AND video_resource_id = ? AND COALESCE(video_content_duration_ms, 0) = ? AND tail_frame_resource_id = ''", source.ID, source.Revision, source.VideoRevision, source.VideoResourceID, source.VideoContentDurationMs).
		Updates(fields)
	return result.RowsAffected > 0, result.Error
}

func (r *Repository) UpdateDramaSegmentVideoRevision(id string, revision, videoRevision int64, fields map[string]any) (bool, error) {
	fields["updated_at"] = time.Now()
	result := r.db.Model(&model.DramaSegment{}).Where("id = ? AND revision = ? AND video_revision = ?", id, revision, videoRevision).Updates(fields)
	return result.RowsAffected > 0, result.Error
}

// SetDramaSegmentTail 写入后台抽好的尾帧：只在段版本未变、段视频仍是抽取的那一条且尚无尾帧时生效，
// 迟到的旧视频尾帧不会落到新视频上。
func (r *Repository) SetDramaSegmentTail(id string, revision, videoRevision int64, videoResourceID string, tailResourceID string) (bool, error) {
	result := r.db.Model(&model.DramaSegment{}).
		Where("id = ? AND revision = ? AND video_revision = ? AND video_resource_id = ? AND tail_frame_resource_id = ''", id, revision, videoRevision, videoResourceID).
		Updates(map[string]any{"tail_frame_resource_id": tailResourceID, "updated_at": time.Now()})
	return result.RowsAffected > 0, result.Error
}

func dramaSegmentVideoCascades(tx *gorm.DB, episodeID string) (bool, error) {
	var episodeSettings struct {
		SettingsJSON string
	}
	if err := tx.Model(&model.DramaEpisode{}).
		Select("COALESCE(NULLIF(TRIM(drama_episodes.settings_json), ''), drama_productions.settings_json) AS settings_json").
		Joins("JOIN drama_productions ON drama_productions.project_id = drama_episodes.project_id").
		Where("drama_episodes.id = ?", episodeID).Take(&episodeSettings).Error; err != nil {
		return false, err
	}
	var settings struct {
		VideoContinuity string `json:"videoContinuity"`
	}
	if strings.TrimSpace(episodeSettings.SettingsJSON) != "" {
		if err := json.Unmarshal([]byte(episodeSettings.SettingsJSON), &settings); err != nil {
			return false, err
		}
	}
	if settings.VideoContinuity == "parallel" {
		return false, nil
	}
	return true, nil
}

// markLaterSegmentsStale returns whether later segments depend on the edited
// segment. Independent videos keep their revisions and in-flight result slots.
func markLaterSegmentsStale(tx *gorm.DB, episodeID string, index int, invalidatePrompts bool) (bool, error) {
	cascade, err := dramaSegmentVideoCascades(tx, episodeID)
	if err != nil || !cascade {
		return cascade, err
	}
	// Queued video jobs remain requested and wait for the new tail.
	fields := map[string]any{
		"video_status": gorm.Expr("CASE WHEN video_status IN ? THEN ? ELSE video_status END", []string{model.DramaMediaReady, model.DramaMediaRunning}, model.DramaMediaStale),
		"updated_at":   time.Now(),
	}
	if invalidatePrompts {
		// A new content revision voids running prompt jobs, so return them to pending.
		fields["prompt_status"] = gorm.Expr("CASE WHEN prompt_status = ? THEN '' ELSE prompt_status END", model.DramaMediaRunning)
		fields["revision"] = gorm.Expr("revision + 1")
	} else {
		fields["video_revision"] = gorm.Expr("video_revision + 1")
	}
	return true, tx.Model(&model.DramaSegment{}).Where("episode_id = ? AND segment_index > ?", episodeID, index).Updates(fields).Error
}

// invalidateDramaSegment makes user edits and downstream invalidation one transaction.
func invalidateDramaSegment(tx *gorm.DB, segment model.DramaSegment, fields map[string]any, prompts bool) error {
	if _, ok := fields["video_status"]; !ok {
		if segment.VideoStatus != "" {
			fields["video_status"] = model.DramaMediaStale
		}
	}
	fields["revision"] = gorm.Expr("revision + 1")
	fields["updated_at"] = time.Now()
	if err := tx.Model(&model.DramaSegment{}).Where("id = ?", segment.ID).Updates(fields).Error; err != nil {
		return err
	}
	replanSiblings, err := markLaterSegmentsStale(tx, segment.EpisodeID, segment.SegmentIndex, true)
	if err != nil {
		return err
	}
	if err := updateDramaEpisodeAfterSegmentEdit(tx, segment.EpisodeID, prompts); err != nil {
		return err
	}
	jobs := tx.Model(&model.DramaJob{}).Where("episode_id = ? AND status = ? AND kind IN ?", segment.EpisodeID, "queued", []string{"segment_prompt", "segment_video", model.DramaJobRender, model.DramaJobCompose})
	if !replanSiblings {
		jobs = jobs.Where("shot_id = ? OR kind IN ?", segment.ID, []string{model.DramaJobRender, model.DramaJobCompose})
	}
	return jobs.Updates(map[string]any{"status": "canceled", "updated_at": time.Now()}).Error
}

func (r *Repository) RenameDramaShot(projectID, shotID, name string) error {
	result := r.db.Model(&model.DramaShot{}).Where("id = ? AND project_id = ?", shotID, projectID).Update("name", name)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return gorm.ErrRecordNotFound
	}
	return nil
}

func updateDramaEpisodeAfterSegmentEdit(tx *gorm.DB, episodeID string, prompts bool) error {
	episodeFields := map[string]any{"final_stale": true, "error": "", "revision": gorm.Expr("revision + 1"), "updated_at": time.Now()}
	if prompts {
		episodeFields["stage"], episodeFields["approved"] = model.DramaEpisodePrompts, false
	} else {
		episodeFields["stage"] = gorm.Expr("CASE WHEN stage IN ? THEN ? ELSE stage END", []string{model.DramaEpisodeRender, model.DramaEpisodeDone}, model.DramaEpisodeVideo)
	}
	return tx.Model(&model.DramaEpisode{}).Where("id = ?", episodeID).Updates(episodeFields).Error
}

var ErrDramaSegmentChanged = errors.New("drama segment changed")

func (r *Repository) UpdateDramaShotScript(shot model.DramaShot, fields map[string]any, expected model.DramaSegment, promptFields map[string]any) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		var segment model.DramaSegment
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("id = ? AND project_id = ?", expected.ID, shot.ProjectID).First(&segment).Error; err != nil {
			return err
		}
		if segment.Revision != expected.Revision {
			return ErrDramaSegmentChanged
		}
		var current model.DramaShot
		if err := tx.Where("id = ? AND project_id = ?", shot.ID, shot.ProjectID).First(&current).Error; err != nil {
			return err
		}
		if !current.UpdatedAt.Equal(shot.UpdatedAt) {
			return ErrDramaSegmentChanged
		}
		fields["updated_at"] = time.Now()
		if err := tx.Model(&model.DramaShot{}).Where("id = ? AND project_id = ?", shot.ID, shot.ProjectID).Updates(fields).Error; err != nil {
			return err
		}
		if err := invalidateDramaSegment(tx, segment, promptFields, true); err != nil {
			return err
		}
		return tx.Model(&model.DramaEpisode{}).Where("id = ?", shot.EpisodeID).Update("duration_ms", tx.Model(&model.DramaShot{}).Select("COALESCE(SUM(duration_ms),0)").Where("episode_id = ?", shot.EpisodeID)).Error
	})
}

// RestrictDramaImplicitMedia preserves explicit releases and queued jobs, but stops newly inferred auto media.
func (r *Repository) RestrictDramaImplicitMedia(projectID string) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		// Auto planning may have queued a job before setting its segment slot. Preserve that existing authorization.
		queued := tx.Model(&model.DramaJob{}).Select("shot_id").Where("project_id = ? AND kind = ? AND status = ?", projectID, model.DramaJobSegmentVideo, model.DramaJobQueued)
		if err := tx.Model(&model.DramaSegment{}).Where("project_id = ? AND video_status = ? AND id IN (?)", projectID, "", queued).Update("video_status", model.DramaMediaQueued).Error; err != nil {
			return err
		}
		return tx.Model(&model.DramaProduction{}).Where("project_id = ?", projectID).Update("media_requests_only", true).Error
	})
}

func (r *Repository) RequestDramaSegmentVideoExact(projectID, segmentID string, revision int64, modelJSON *string, invalidateLater bool) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		var segment model.DramaSegment
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("project_id = ? AND id = ?", projectID, segmentID).First(&segment).Error; err != nil {
			return err
		}
		if segment.Revision != revision || segment.VideoStatus == model.DramaMediaQueued || segment.VideoStatus == model.DramaMediaRunning {
			return ErrDramaGuideChanged
		}
		fields := map[string]any{"video_status": model.DramaMediaQueued, "video_error": ""}
		if modelJSON != nil {
			fields["video_model_json"] = *modelJSON
		}
		return requestDramaSegmentExact(tx, segment, fields, map[string]any{"stage": model.DramaEpisodeVideo, "video_requests_only": true}, invalidateLater)
	})
}

func (r *Repository) RequestDramaSegmentPromptExact(projectID, segmentID string, revision int64, invalidateLater, allowPending bool) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		var segment model.DramaSegment
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("project_id = ? AND id = ?", projectID, segmentID).First(&segment).Error; err != nil {
			return err
		}
		if segment.Revision != revision || segment.PromptStatus == "" && !allowPending || segment.PromptStatus == model.DramaMediaQueued || segment.PromptStatus == model.DramaMediaRunning || segment.VideoStatus == model.DramaMediaQueued || segment.VideoStatus == model.DramaMediaRunning {
			return ErrDramaGuideChanged
		}
		if allowPending && segment.PromptStatus == "" {
			var active int64
			if err := tx.Model(&model.DramaJob{}).Where("project_id = ? AND shot_id = ? AND kind = ? AND status IN ?", projectID, segmentID, model.DramaJobSegmentPrompt, []string{model.DramaJobQueued, model.DramaJobRunning}).Count(&active).Error; err != nil {
				return err
			}
			if active > 0 {
				return ErrDramaGuideChanged
			}
		}
		return requestDramaSegmentPrompt(tx, segment, invalidateLater, true)
	})
}

func requestDramaSegmentPrompt(tx *gorm.DB, segment model.DramaSegment, invalidateLater, requestsOnly bool) error {
	fields := map[string]any{"prompt_status": "", "prompt_error": ""}
	if segment.VideoStatus != "" {
		fields["video_status"] = model.DramaMediaStale
	}
	episodeFields := map[string]any{"stage": model.DramaEpisodePrompts}
	if requestsOnly {
		episodeFields["video_requests_only"] = true
	}
	if invalidateLater {
		// A prose rewrite changes the video tail but leaves the next writer's source shots intact.
		if _, err := markLaterSegmentsStale(tx, segment.EpisodeID, segment.SegmentIndex, false); err != nil {
			return err
		}
	}
	return requestDramaSegmentExact(tx, segment, fields, episodeFields, false)
}

// Exact requests retain independent queued jobs and successful media; continuity invalidation never enqueues descendants.
func requestDramaSegmentExact(tx *gorm.DB, segment model.DramaSegment, fields, episodeFields map[string]any, invalidateLater bool) error {
	fields["revision"], fields["updated_at"] = gorm.Expr("revision + 1"), time.Now()
	changed := tx.Model(&model.DramaSegment{}).Where("id = ? AND revision = ?", segment.ID, segment.Revision).Updates(fields)
	if changed.Error != nil {
		return changed.Error
	}
	if changed.RowsAffected != 1 {
		return ErrDramaGuideChanged
	}
	if invalidateLater {
		if _, err := markLaterSegmentsStale(tx, segment.EpisodeID, segment.SegmentIndex, true); err != nil {
			return err
		}
	}
	episodeFields["approved"], episodeFields["final_stale"], episodeFields["error"] = false, true, ""
	episodeFields["revision"], episodeFields["updated_at"] = gorm.Expr("revision + 1"), time.Now()
	if err := tx.Model(&model.DramaEpisode{}).Where("id = ?", segment.EpisodeID).Updates(episodeFields).Error; err != nil {
		return err
	}
	return tx.Model(&model.DramaJob{}).Where("episode_id = ? AND status = ? AND (shot_id = ? OR kind = ?)", segment.EpisodeID, model.DramaJobQueued, segment.ID, model.DramaJobRender).Updates(map[string]any{"status": model.DramaJobCanceled, "updated_at": time.Now()}).Error
}

func (r *Repository) RequestDramaSegmentWork(projectID, episodeID string, indexes []int, kind string, modelJSON *string) ([]model.DramaSegment, error) {
	var requested []model.DramaSegment
	err := r.db.Transaction(func(tx *gorm.DB) error {
		for _, index := range indexes {
			var segment model.DramaSegment
			if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("project_id = ? AND episode_id = ? AND segment_index = ?", projectID, episodeID, index).First(&segment).Error; err != nil {
				return err
			}
			var fields map[string]any
			switch kind {
			case model.DramaJobSegmentVideo:
				if segment.VideoStatus == model.DramaMediaQueued || segment.VideoStatus == model.DramaMediaRunning {
					return ErrDramaSegmentChanged
				}
				fields = map[string]any{"video_status": model.DramaMediaQueued, "video_error": ""}
				if modelJSON != nil {
					fields["video_model_json"] = *modelJSON
				}
			case model.DramaJobSegmentPrompt:
				if segment.PromptStatus == model.DramaMediaRunning {
					continue
				}
				fields = map[string]any{"prompt_status": "", "prompt_error": ""}
			default:
				return fmt.Errorf("未知的剧情段作业类型 %q", kind)
			}
			firstVideo := kind == model.DramaJobSegmentVideo && segment.VideoResourceID == "" && (modelJSON == nil || *modelJSON == segment.VideoModelJSON)
			if firstVideo {
				fields["revision"], fields["updated_at"] = gorm.Expr("revision + 1"), time.Now()
				if err := tx.Model(&model.DramaSegment{}).Where("id = ?", segment.ID).Updates(fields).Error; err != nil {
					return err
				}
				if err := updateDramaEpisodeAfterSegmentEdit(tx, segment.EpisodeID, false); err != nil {
					return err
				}
				if err := (&Repository{db: tx}).CancelQueuedDramaJobs(projectID, func(query *gorm.DB) *gorm.DB {
					return query.Where("kind = ? AND shot_id = ?", kind, segment.ID)
				}); err != nil {
					return err
				}
			} else if err := invalidateDramaSegment(tx, segment, fields, kind == model.DramaJobSegmentPrompt); err != nil {
				return err
			}
			requested = append(requested, segment)
		}
		return nil
	})
	return requested, err
}

// RequeueDramaJobForNewTask drops the old task binding so a later scheduler tick
// submits the job with the currently selected model. The previous task and its
// attempt record remain available for audit and billing reconciliation.
func (r *Repository) RequeueDramaJobForNewTask(projectID, jobID, taskID string) (bool, error) {
	return r.RequeueDramaJobForNewTaskWithPayload(projectID, jobID, taskID, "", false)
}

// RequeueDramaJobForNewTaskWithPayload drops the old task binding and can
// replace an embedded rewrite model in the same conditional update.
func (r *Repository) RequeueDramaJobForNewTaskWithPayload(projectID, jobID, taskID, payload string, replacePayload bool) (bool, error) {
	fields := map[string]any{
		"status": model.DramaJobQueued, "task_id": "", "error": "", "started_at": nil,
		"finished_at": nil, "next_retry_at": nil, "cost_microcredits": 0, "updated_at": time.Now(),
	}
	if replacePayload {
		fields["payload_json"] = payload
	}
	result := r.db.Model(&model.DramaJob{}).
		Where("project_id = ? AND id = ? AND status = ? AND COALESCE(task_id, '') = ?", projectID, jobID, model.DramaJobFailed, taskID).
		Updates(fields)
	if result.Error != nil {
		return false, result.Error
	}
	return result.RowsAffected == 1, nil
}

func (r *Repository) ResolveInvalidDramaPrompt(next *model.DramaJob, taskID string, revision int64) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		now := time.Now()
		job := tx.Model(&model.DramaJob{}).
			Where("id = ? AND project_id = ? AND shot_id = ? AND task_id = ? AND kind = ? AND status = ?", next.ID, next.ProjectID, next.ShotID, taskID, model.DramaJobSegmentPrompt, model.DramaJobRunning).
			Updates(map[string]any{
				"status": next.Status, "task_id": "", "attempt": next.Attempt, "error": next.Error, "started_at": next.StartedAt, "finished_at": next.FinishedAt,
				"attempts_json": next.AttemptsJSON, "updated_at": now,
			})
		if job.Error != nil {
			return job.Error
		}
		if job.RowsAffected == 0 {
			return ErrDramaJobChanged
		}
		promptStatus := ""
		if next.Status == model.DramaJobFailed {
			promptStatus = model.DramaMediaFailed
		}
		segment := tx.Model(&model.DramaSegment{}).
			Where("id = ? AND project_id = ? AND revision = ? AND prompt_status = ?", next.ShotID, next.ProjectID, revision, model.DramaMediaRunning).
			Updates(map[string]any{"prompt_status": promptStatus, "prompt_error": next.Error, "updated_at": now})
		if segment.Error != nil {
			return segment.Error
		}
		if segment.RowsAffected == 0 {
			return ErrDramaSegmentChanged
		}
		return nil
	})
}

func (r *Repository) RetryDramaResultJobs(projectID string) error {
	return r.retryDramaResultJobs(projectID, nil, "", nil)
}

func (r *Repository) RetryScopedDramaResultJobs(projectID, jobKind string, skipScriptEpisodes []string) error {
	return r.retryDramaResultJobs(projectID, nil, jobKind, skipScriptEpisodes)
}

func (r *Repository) retryDramaResultJobs(projectID string, jobIDs []string, jobKind string, skipScriptEpisodes []string) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		jobs := func() *gorm.DB {
			query := tx.Model(&model.DramaJob{}).Where("project_id = ? AND status = ?", projectID, model.DramaJobFailed)
			if jobIDs != nil {
				query = query.Where("id IN ?", jobIDs)
			}
			if len(skipScriptEpisodes) > 0 {
				query = query.Where("(kind <> ? OR episode_id NOT IN ?)", model.DramaJobScript, skipScriptEpisodes)
			}
			switch jobKind {
			case model.DramaJobCastImage:
				casts := tx.Model(&model.DramaCast{}).Select("id").Where("project_id = ? AND image_status = ?", projectID, model.DramaMediaFailed)
				query = query.Where("kind = ? AND cast_id IN (?)", jobKind, casts)
			case model.DramaJobSegmentVideo:
				segments := tx.Model(&model.DramaSegment{}).Select("id").Where("project_id = ? AND video_status = ?", projectID, model.DramaMediaFailed)
				query = query.Where("kind = ? AND shot_id IN (?)", jobKind, segments)
			case "":
				query = query.Where("(kind <> ? OR COALESCE(payload_json, '') NOT LIKE ?)", model.DramaJobScript, `%"timingFailed":true%`)
			}
			return query
		}
		// 结构化文本返回不完整时，成功任务里保存的结果本身不可用。
		// 这类作业不能重放原任务，否则会再次解析同一份截断 JSON；保留原任务
		// 作为历史记录，清空绑定后让调度器重新提交一次生成。
		if err := jobs().
			Where("kind IN ? AND (error LIKE ? OR (kind = ? AND error LIKE ?))", []string{model.DramaJobPlan, model.DramaJobScript, model.DramaJobSegmentPrompt}, "%模型没有返回可解析的 JSON%", model.DramaJobScript, "%分镜脚本解析失败：%").
			Updates(map[string]any{"status": model.DramaJobQueued, "task_id": "", "error": "", "finished_at": nil, "started_at": nil, "updated_at": time.Now()}).Error; err != nil {
			return err
		}
		// 不合格产物保留为失败历史，由业务槽位重新排队生成；可用产物的登记失败才重放原任务。
		var candidates []model.DramaJob
		if err := jobs().Clauses(clause.Locking{Strength: "UPDATE"}).Where("task_id IN (?)", tx.Model(&model.Task{}).Select("id").Where("status = ?", model.TaskStatusSucceeded)).Order("id").Find(&candidates).Error; err != nil {
			return err
		}
		replayIDs := make([]string, 0, len(candidates))
		for _, job := range candidates {
			if job.Kind == model.DramaJobBible && (job.ResultUnusable() ||
				strings.Contains(job.Error, "模型没有返回可解析的 JSON") ||
				strings.Contains(job.Error, "作品圣经解析失败：作品圣经未返回参考资料的角色、道具与场景数组") ||
				strings.Contains(job.Error, "作品圣经解析失败：作品圣经未返回正式正文的角色、道具与场景数组") ||
				strings.Contains(job.Error, "作品圣经解析失败：作品圣经没有识别到角色、场景或道具")) {
				if err := job.ClearResultUnusable(); err != nil {
					return err
				}
				if err := jobs().Where("id = ?", job.ID).Updates(map[string]any{
					"status": model.DramaJobQueued, "task_id": "", "error": "", "finished_at": nil,
					"started_at": nil, "payload_json": job.PayloadJSON, "updated_at": time.Now(),
				}).Error; err != nil {
					return err
				}
				continue
			}
			if job.Kind == model.DramaJobSegmentVideo {
				var segment model.DramaSegment
				err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("id = ? AND project_id = ? AND episode_id = ?", job.ShotID, job.ProjectID, job.EpisodeID).First(&segment).Error
				if errors.Is(err, gorm.ErrRecordNotFound) {
					continue
				}
				if err != nil {
					return err
				}
				if !dramaVideoJobMatchesSegment(job, segment) {
					continue
				}
			}
			if !job.ResultUnusable() {
				replayIDs = append(replayIDs, job.ID)
			}
		}
		if len(replayIDs) > 0 {
			if err := jobs().Where("id IN ?", replayIDs).Updates(map[string]any{"status": "running", "error": "", "finished_at": nil}).Error; err != nil {
				return err
			}
		}
		return nil
	})
}

type KeepDramaScriptDraft func(*model.DramaEpisode, *model.DramaJob) (bool, error)

// RetryDramaEpisodeText 在持有制作行锁的事务内恢复本集最新、版本仍匹配的失败文字槽位。
// 第二个返回值表示本次只恢复了允许在暂停期间独立执行的本集重写。
func (r *Repository) RetryDramaEpisodeText(projectID, episodeID string, keepDraft KeepDramaScriptDraft) (int, bool, error) {
	episode, err := r.DramaEpisode(projectID, episodeID)
	if err != nil {
		return 0, false, err
	}
	segments, err := r.DramaSegments(episodeID)
	if err != nil {
		return 0, false, err
	}
	failedSegments := map[string]model.DramaSegment{}
	for _, segment := range segments {
		if segment.PromptStatus == model.DramaMediaFailed {
			failedSegments[segment.ID] = segment
		}
	}
	var jobs []model.DramaJob
	if err := r.db.Where("project_id = ? AND episode_id = ? AND kind IN ?", projectID, episodeID, []string{model.DramaJobScript, model.DramaJobSegmentPrompt}).
		Order("created_at desc, id desc").Find(&jobs).Error; err != nil {
		return 0, false, err
	}
	seen := map[string]bool{}
	runWhilePaused := episode.RewriteReviewRequired
	var retryIDs, rewriteIDs []string
	for _, job := range jobs {
		key := job.Kind + ":" + job.ShotID
		if seen[key] {
			continue
		}
		seen[key] = true
		if job.Status != model.DramaJobFailed {
			continue
		}
		var payload struct {
			Revision int64            `json:"revision"`
			Rewrite  *json.RawMessage `json:"rewrite"`
		}
		if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil {
			continue
		}
		switch job.Kind {
		case model.DramaJobScript:
			if episode.Stage != model.DramaEpisodeScript || episode.Error == "" || payload.Revision != episode.Revision {
				continue
			}
			runWhilePaused = runWhilePaused && payload.Rewrite != nil && job.RunWhilePaused
			if keep, err := keepDraft(episode, &job); err != nil {
				return 0, false, err
			} else if keep {
				continue
			}
			if applied, err := r.UpdateDramaEpisodeIfRevision(episode.ID, episode.Revision, map[string]any{"error": "", "storyboard_draft_json": ""}); err != nil {
				return 0, false, err
			} else if !applied {
				return 0, false, ErrDramaGuideChanged
			}
		case model.DramaJobSegmentPrompt:
			// 分镜重写期间保留的是旧稿，新分镜落库后才会创建对应的提示词作业。
			if episode.RewriteReviewRequired && episode.Stage == model.DramaEpisodeScript {
				continue
			}
			segment, ok := failedSegments[job.ShotID]
			if !ok || payload.Revision != segment.Revision {
				continue
			}
			runWhilePaused = runWhilePaused && payload.Rewrite != nil && job.RunWhilePaused
			if applied, err := r.UpdateDramaSegmentRevision(segment.ID, segment.Revision, map[string]any{"prompt_status": "", "prompt_error": ""}); err != nil {
				return 0, false, err
			} else if !applied {
				return 0, false, ErrDramaGuideChanged
			}
		}
		retryIDs = append(retryIDs, job.ID)
		if episode.RewriteReviewRequired && payload.Rewrite != nil {
			rewriteIDs = append(rewriteIDs, job.ID)
		}
	}
	if len(retryIDs) == 0 {
		return 0, runWhilePaused, nil
	}
	if err := r.retryDramaResultJobs(projectID, retryIDs, "", nil); err != nil {
		return 0, false, err
	}
	if len(rewriteIDs) > 0 {
		// 普通调度不会重建分镜重写作业，且无法还原用户选的模型和技能。只重排未能复用原结果的重写作业。
		if err := r.db.Model(&model.DramaJob{}).Where("project_id = ? AND id IN ? AND status = ?", projectID, rewriteIDs, model.DramaJobFailed).
			Updates(map[string]any{"status": model.DramaJobQueued, "task_id": "", "error": "", "finished_at": nil, "started_at": nil, "attempt": 0, "updated_at": time.Now()}).Error; err != nil {
			return 0, false, err
		}
	}
	return len(retryIDs), runWhilePaused, nil
}

// RetryDramaEpisodeRender only reopens the current episode's latest matching render failure.
// Successful generated video and all other failed slots remain untouched.
func (r *Repository) RetryDramaEpisodeRender(projectID, episodeID string) (int, error) {
	episode, err := r.DramaEpisode(projectID, episodeID)
	if err != nil {
		return 0, err
	}
	if episode.Stage != model.DramaEpisodeRender || episode.Error == "" {
		return 0, nil
	}
	var job model.DramaJob
	err = r.db.Where("project_id = ? AND episode_id = ? AND kind = ?", projectID, episodeID, model.DramaJobRender).
		Order("created_at desc, id desc").First(&job).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	var payload struct {
		Revision int64 `json:"revision"`
	}
	if job.Status != model.DramaJobFailed || json.Unmarshal([]byte(job.PayloadJSON), &payload) != nil || payload.Revision != episode.Revision {
		return 0, nil
	}
	if applied, err := r.UpdateDramaEpisodeIfRevision(episode.ID, episode.Revision, map[string]any{"error": ""}); err != nil {
		return 0, err
	} else if !applied {
		return 0, ErrDramaGuideChanged
	}
	return 1, r.retryDramaResultJobs(projectID, []string{job.ID}, "", nil)
}

// ReopenDramaSegmentVideoJob 把生成任务已成功、回写失败的段视频作业重新置为运行中，
// 调度循环会重放同一任务结果；段状态同步改回生成中。返回作业是否仍满足重放条件。
func (r *Repository) ReopenDramaSegmentVideoJob(jobID, segmentID string) (bool, error) {
	reopened := false
	err := r.db.Transaction(func(tx *gorm.DB) error {
		var job model.DramaJob
		err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
			Where("id = ? AND shot_id = ? AND kind = ? AND status = ? AND task_id IN (?)", jobID, segmentID, model.DramaJobSegmentVideo, model.DramaJobFailed, tx.Model(&model.Task{}).Select("id").Where("status = ?", model.TaskStatusSucceeded)).First(&job).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil
		}
		if err != nil {
			return err
		}
		var current model.DramaSegment
		err = tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("id = ? AND project_id = ? AND episode_id = ? AND video_status = ?", segmentID, job.ProjectID, job.EpisodeID, model.DramaMediaFailed).First(&current).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil
		}
		if err != nil {
			return err
		}
		if !dramaVideoJobMatchesSegment(job, current) {
			return nil
		}
		now := time.Now()
		result := tx.Model(&model.DramaJob{}).
			Where("id = ? AND shot_id = ? AND kind = ? AND status = ? AND task_id IN (?)", jobID, segmentID, model.DramaJobSegmentVideo, model.DramaJobFailed, tx.Model(&model.Task{}).Select("id").Where("status = ?", model.TaskStatusSucceeded)).
			Updates(map[string]any{"status": model.DramaJobRunning, "error": "", "finished_at": nil, "updated_at": now})
		if result.Error != nil || result.RowsAffected == 0 {
			return result.Error
		}
		segment := tx.Model(&model.DramaSegment{}).Where("id = ? AND revision = ? AND video_revision = ? AND video_status = ?", segmentID, current.Revision, current.VideoRevision, model.DramaMediaFailed).Updates(map[string]any{"video_status": model.DramaMediaRunning, "video_error": "", "updated_at": now})
		if segment.Error != nil {
			return segment.Error
		}
		if segment.RowsAffected == 0 {
			// 段状态已被并发操作改变（例如用户刚点了重新生成），放弃重放。
			return errReopenRaced
		}
		reopened = true
		return nil
	})
	if errors.Is(err, errReopenRaced) {
		return false, nil
	}
	return reopened, err
}

func dramaVideoJobMatchesSegment(job model.DramaJob, segment model.DramaSegment) bool {
	var payload struct {
		Revision      int64 `json:"revision"`
		VideoRevision int64 `json:"videoRevision"`
	}
	return json.Unmarshal([]byte(job.PayloadJSON), &payload) == nil && payload.Revision == segment.Revision && payload.VideoRevision == segment.VideoRevision
}

var errReopenRaced = errors.New("drama segment changed during reopen")

func (r *Repository) RecentDramaSegmentJobs(projectID, episodeID string) ([]model.DramaJob, error) {
	var jobs []model.DramaJob
	err := r.db.Where("project_id = ? AND episode_id = ? AND kind IN ?", projectID, episodeID, []string{model.DramaJobSegmentPrompt, model.DramaJobSegmentVideo}).Order("created_at desc").Find(&jobs).Error
	return jobs, err
}
