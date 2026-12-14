package repository

import (
	"encoding/json"
	"slices"
	"time"

	"yingce/backend/internal/model"

	"gorm.io/gorm"
)

// 短剧与精修画布之间的数据：产物版本读取、外部视频采用，以及短剧持有的资源引用。
// 作品花费（含画布精修）的汇总在 drama_billing.go 的 DramaBillingTotals。

const dramaTakeMaxPageSize = 100

func (r *Repository) dramaTakeQuery(projectID, ownerID, kind string) *gorm.DB {
	return r.db.Model(&model.DramaTake{}).Where("project_id = ? AND owner_id = ? AND kind = ?", projectID, ownerID, kind)
}

// DramaTakes 返回某个产物最近的版本，新版本在前。
func (r *Repository) DramaTakes(projectID string, ownerID string, kind string, limit int) ([]model.DramaTake, error) {
	return r.DramaTakesBefore(projectID, ownerID, kind, "", limit)
}

func (r *Repository) DramaTakesBefore(projectID, ownerID, kind, beforeTakeID string, limit int) ([]model.DramaTake, error) {
	if limit <= 0 || limit > dramaTakeMaxPageSize {
		limit = 50
	}
	query := r.dramaTakeQuery(projectID, ownerID, kind)
	if beforeTakeID != "" {
		var cursor model.DramaTake
		if err := query.Session(&gorm.Session{}).Select("id", "version").Where("id = ?", beforeTakeID).Take(&cursor).Error; err != nil {
			return nil, err
		}
		query = query.Where("version < ? OR (version = ? AND id < ?)", cursor.Version, cursor.Version, cursor.ID)
	}
	var takes []model.DramaTake
	err := query.Order("version desc, id desc").Limit(limit).Find(&takes).Error
	return takes, err
}

// DramaTakesWithTotal 在同一查询中读取版本窗口及其完整计数，避免并发新增时两者读到不同快照。
func (r *Repository) DramaTakesWithTotal(projectID, ownerID, kind string) ([]model.DramaTake, int, error) {
	var rows []struct {
		model.DramaTake `gorm:"embedded"`
		Total           int
	}
	err := r.dramaTakeQuery(projectID, ownerID, kind).
		Select("drama_takes.*, COUNT(*) OVER () AS total").Order("version desc, id desc").Limit(dramaTakeMaxPageSize).Scan(&rows).Error
	if err != nil {
		return nil, 0, err
	}
	if len(rows) == 0 {
		return nil, 0, nil
	}
	takes := make([]model.DramaTake, len(rows))
	for i, row := range rows {
		takes[i] = row.DramaTake
	}
	return takes, rows[0].Total, nil
}

func (r *Repository) DramaTakeCount(projectID, ownerID, kind string) (int, error) {
	var count int64
	err := r.dramaTakeQuery(projectID, ownerID, kind).Count(&count).Error
	return int(count), err
}

func (r *Repository) LatestDramaResourceTake(projectID, ownerID, kind, resourceID string) (*model.DramaTake, error) {
	var take model.DramaTake
	if err := r.db.Where("project_id = ? AND owner_id = ? AND kind = ? AND resource_id = ?", projectID, ownerID, kind, resourceID).
		Order("version desc, id desc").Take(&take).Error; err != nil {
		return nil, err
	}
	return &take, nil
}

func (r *Repository) DramaCastTake(projectID, castID, takeID string) (*model.DramaTake, error) {
	var take model.DramaTake
	if err := r.db.Where("project_id = ? AND owner_id = ? AND kind = ? AND id = ?", projectID, castID, "cast", takeID).First(&take).Error; err != nil {
		return nil, err
	}
	return &take, nil
}

// TaskProjectIDs 返回用户任务所属的 project_id（画布任务是画布 ID，流水线任务是短剧作品 ID），用于判断版本来源。
func (r *Repository) TaskProjectIDs(userID string, ids []string) (map[string]string, error) {
	result := make(map[string]string, len(ids))
	if len(ids) == 0 {
		return result, nil
	}
	var rows []struct {
		ID        string
		ProjectID string
	}
	if err := r.db.Model(&model.Task{}).Select("id", "project_id").Where("user_id = ? AND id IN ?", userID, ids).Scan(&rows).Error; err != nil {
		return nil, err
	}
	for _, row := range rows {
		result[row.ID] = row.ProjectID
	}
	return result, nil
}

// TaskModels 返回用户任务的模型标识（上游 model key），供版本记录展示；找不到的任务不在结果里。
func (r *Repository) TaskModels(userID string, ids []string) (map[string]string, error) {
	result := make(map[string]string, len(ids))
	if len(ids) == 0 {
		return result, nil
	}
	var rows []struct {
		ID    string
		Model string
	}
	if err := r.db.Model(&model.Task{}).Select("id", "model").Where("user_id = ? AND id IN ?", userID, ids).Scan(&rows).Error; err != nil {
		return nil, err
	}
	for _, row := range rows {
		if row.Model != "" {
			result[row.ID] = row.Model
		}
	}
	return result, nil
}

// TaskProgressSnapshot 是短剧队列需要展示的任务进度快照。TextChars 来自流式文本增量，
// 只用于展示，不参与任务状态或计费判断。
type TaskProgressSnapshot struct {
	Status            model.TaskStatus
	Stage             string
	Progress          int
	TextChars         int
	ProviderRequestID string
	MediaStage        string
}

// RunningTaskProgress 返回用户在途任务的阶段、进度和已输出文字长度。
func (r *Repository) RunningTaskProgress(userID string, ids []string) (map[string]TaskProgressSnapshot, error) {
	result := make(map[string]TaskProgressSnapshot, len(ids))
	if len(ids) == 0 {
		return result, nil
	}
	var rows []struct {
		ID                string
		Status            model.TaskStatus
		Stage             string
		Progress          int
		ProviderRequestID string
		MediaStage        string
		TextChars         int
	}
	if err := r.db.Model(&model.Task{}).Select("id, status, stage, progress, provider_request_id, media_stage, LENGTH(COALESCE(text_draft, '')) AS text_chars").
		Where("user_id = ? AND id IN ? AND status IN ?", userID, ids, []model.TaskStatus{model.TaskStatusQueued, model.TaskStatusRunning}).
		Scan(&rows).Error; err != nil {
		return nil, err
	}
	streamingIDs := make([]string, 0, len(rows))
	for _, row := range rows {
		result[row.ID] = TaskProgressSnapshot{Status: row.Status, Stage: row.Stage, Progress: row.Progress, TextChars: row.TextChars, ProviderRequestID: row.ProviderRequestID, MediaStage: row.MediaStage}
		if row.Status == model.TaskStatusRunning && row.TextChars == 0 {
			streamingIDs = append(streamingIDs, row.ID)
		}
	}
	if len(streamingIDs) == 0 {
		return result, nil
	}
	var counts []struct {
		TaskID    string
		TextChars int
	}
	if err := r.db.Model(&model.TaskTextDelta{}).Select("task_id, SUM(LENGTH(content)) AS text_chars").
		Where("user_id = ? AND task_id IN ?", userID, streamingIDs).Group("task_id").Scan(&counts).Error; err != nil {
		return nil, err
	}
	for _, count := range counts {
		snapshot := result[count.TaskID]
		snapshot.TextChars = count.TextChars
		result[count.TaskID] = snapshot
	}
	return result, nil
}

// RunningTaskStages 返回用户在途任务里、已被上游接收的任务的进度文案（如“候车 · 前面 3 条”），
// 只用于调度视图展示；没有上游任务 ID 的任务不返回。
func (r *Repository) RunningTaskStages(userID string, ids []string) (map[string]string, error) {
	result := make(map[string]string, len(ids))
	snapshots, err := r.RunningTaskProgress(userID, ids)
	if err != nil {
		return nil, err
	}
	for id, snapshot := range snapshots {
		if snapshot.Status == model.TaskStatusRunning && snapshot.ProviderRequestID != "" {
			result[id] = snapshot.Stage
		}
	}
	return result, nil
}

func (r *Repository) SwitchDramaSegmentVideoTake(segment model.DramaSegment, takeID string) (bool, error) {
	result := r.db.Model(&model.DramaSegment{}).
		Where("id = ? AND revision = ? AND video_revision = ? AND video_resource_id = ? AND video_take_id = ? AND video_status = ?",
			segment.ID, segment.Revision, segment.VideoRevision, segment.VideoResourceID, segment.VideoTakeID, model.DramaMediaReady).
		Updates(map[string]any{"video_take_id": takeID, "revision": gorm.Expr("revision + 1")})
	return result.RowsAffected == 1, result.Error
}

// AdoptDramaSegmentVideo 在一个事务里把外部视频写成剧情段当前视频。
//   - 段版本按 segment.Revision 做 CAS 并递增：调度中在途的生成结果因版本不符只进版本库，不会覆盖采用的视频。
//   - 已有成片标记过期；已完成或正在合成的集退回视频阶段，由调度重新合成。
func (r *Repository) AdoptDramaSegmentVideo(segment model.DramaSegment, fields map[string]any) (bool, error) {
	adopted := false
	err := r.db.Transaction(func(tx *gorm.DB) error {
		now := time.Now()
		fields["revision"] = gorm.Expr("revision + 1")
		fields["updated_at"] = now
		result := tx.Model(&model.DramaSegment{}).Where("id = ? AND revision = ?", segment.ID, segment.Revision).Updates(fields)
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return nil
		}
		var episode model.DramaEpisode
		if err := tx.First(&episode, "id = ?", segment.EpisodeID).Error; err != nil {
			return err
		}
		episodeFields := map[string]any{"error": "", "revision": gorm.Expr("revision + 1"), "updated_at": now}
		if episode.FinalResourceID != "" {
			episodeFields["final_stale"] = true
		}
		if episode.Stage == model.DramaEpisodeDone || episode.Stage == model.DramaEpisodeRender {
			episodeFields["stage"] = model.DramaEpisodeVideo
		}
		if err := tx.Model(&model.DramaEpisode{}).Where("id = ?", episode.ID).Updates(episodeFields).Error; err != nil {
			return err
		}
		// 本段排队中的重新生成请求已被采用取代。
		if err := tx.Model(&model.DramaJob{}).Where("shot_id = ? AND kind = ? AND status = ?", segment.ID, model.DramaJobSegmentVideo, model.DramaJobQueued).
			Updates(map[string]any{"status": model.DramaJobCanceled, "updated_at": now}).Error; err != nil {
			return err
		}
		adopted = true
		return nil
	})
	return adopted, err
}

// DramaSegmentsAwaitingTail 返回已采用外部视频、尚未抽取尾帧的剧情段（视频已就绪但缺尾帧）。
func (r *Repository) DramaSegmentsAwaitingTail(episodeID string) ([]model.DramaSegment, error) {
	var segments []model.DramaSegment
	err := r.db.Where("episode_id = ? AND video_status = ? AND video_resource_id <> '' AND tail_frame_resource_id = ''", episodeID, model.DramaMediaReady).
		Order("segment_index asc").Find(&segments).Error
	return segments, err
}

// DramaResourceReferenceKind 标记由短剧表直接持有的资源；素材删除和孤儿清理都保留这些资源。
const DramaResourceReferenceKind = "短剧"

// DramaResourceReferences 返回短剧制作仍在使用的资源：设定参考图、剧情段视频与尾帧、成片以及全部产物版本。
// 这些引用不在任何 JSON 文档里，必须单独查询，否则素材库“彻底删除”或孤儿清理会删掉短剧正在用的媒体。
func (r *Repository) DramaResourceReferences(userID string, resourceIDs []string) ([]ResourceDirectReference, error) {
	references := []ResourceDirectReference{}
	if len(resourceIDs) == 0 {
		return references, nil
	}
	for start := 0; start < len(resourceIDs); start += 400 {
		end := min(start+400, len(resourceIDs))
		chunk, err := r.dramaResourceReferences(userID, resourceIDs[start:end])
		if err != nil {
			return nil, err
		}
		references = append(references, chunk...)
	}
	return references, nil
}

func (r *Repository) dramaResourceReferences(userID string, resourceIDs []string) ([]ResourceDirectReference, error) {
	references := []ResourceDirectReference{}
	projects := r.db.Model(&model.DramaProduction{}).Select("project_id").Where("user_id = ?", userID)
	var casts []model.DramaCast
	if err := r.db.Select("id", "name", "image_resource_id", "voice_sample_resource_id", "image_options_json").Where("project_id IN (?) AND (image_resource_id IN ? OR voice_sample_resource_id IN ? OR (image_options_json IS NOT NULL AND image_options_json <> ''))", projects, resourceIDs, resourceIDs).Find(&casts).Error; err != nil {
		return nil, err
	}
	for _, cast := range casts {
		var options struct {
			SubjectReferenceIDs []string `json:"subjectReferenceIds"`
			StyleReferenceIDs   []string `json:"styleReferenceIds"`
			StyleDraft          struct {
				StyleReferenceIDs []string `json:"styleReferenceIds"`
			} `json:"styleDraft"`
		}
		if cast.ImageOptionsJSON != "" {
			if err := json.Unmarshal([]byte(cast.ImageOptionsJSON), &options); err != nil {
				return nil, err
			}
		}
		ids := append([]string{cast.ImageResourceID, cast.VoiceSampleResourceID}, options.SubjectReferenceIDs...)
		ids = append(ids, options.StyleReferenceIDs...)
		ids = append(ids, options.StyleDraft.StyleReferenceIDs...)
		for _, resourceID := range ids {
			if resourceID != "" && slices.Contains(resourceIDs, resourceID) {
				references = append(references, ResourceDirectReference{Kind: DramaResourceReferenceKind, ID: cast.ID, Title: cast.Name, ResourceID: resourceID})
			}
		}
	}
	var segments []model.DramaSegment
	if err := r.db.Select("id", "segment_index", "video_resource_id", "tail_frame_resource_id", "reference_images_json").
		Where("project_id IN (?) AND (video_resource_id IN ? OR tail_frame_resource_id IN ? OR (reference_images_json IS NOT NULL AND reference_images_json <> ''))", projects, resourceIDs, resourceIDs).Find(&segments).Error; err != nil {
		return nil, err
	}
	wanted := make(map[string]struct{}, len(resourceIDs))
	for _, id := range resourceIDs {
		wanted[id] = struct{}{}
	}
	for _, segment := range segments {
		ids := []string{segment.VideoResourceID, segment.TailFrameResourceID}
		var images []model.DramaReferenceImage
		if segment.ReferenceImagesJSON != "" {
			if err := json.Unmarshal([]byte(segment.ReferenceImagesJSON), &images); err != nil {
				return nil, err
			}
		}
		for _, image := range images {
			ids = append(ids, image.ResourceID)
		}
		for _, id := range ids {
			if _, ok := wanted[id]; ok && id != "" {
				references = append(references, ResourceDirectReference{Kind: DramaResourceReferenceKind, ID: segment.ID, Title: "剧情段", ResourceID: id})
			}
		}
	}
	var episodes []model.DramaEpisode
	if err := r.db.Select("id", "title", "final_resource_id").Where("project_id IN (?) AND final_resource_id IN ?", projects, resourceIDs).Find(&episodes).Error; err != nil {
		return nil, err
	}
	for _, episode := range episodes {
		references = append(references, ResourceDirectReference{Kind: DramaResourceReferenceKind, ID: episode.ID, Title: episode.Title, ResourceID: episode.FinalResourceID})
	}
	var takes []model.DramaTake
	if err := r.db.Select("id", "kind", "resource_id").Where("project_id IN (?) AND resource_id IN ?", projects, resourceIDs).Find(&takes).Error; err != nil {
		return nil, err
	}
	for _, take := range takes {
		references = append(references, ResourceDirectReference{Kind: DramaResourceReferenceKind, ID: take.ID, Title: "短剧版本", ResourceID: take.ResourceID})
	}
	shotReferences, err := r.DramaShotMediaResourceReferences(userID, resourceIDs)
	if err != nil {
		return nil, err
	}
	references = append(references, shotReferences...)
	boardReferences, err := r.DramaStoryboardResourceReferences(userID, resourceIDs)
	if err != nil {
		return nil, err
	}
	references = append(references, boardReferences...)
	viewReferences, err := r.DramaCastViewResourceReferences(userID, resourceIDs)
	if err != nil {
		return nil, err
	}
	references = append(references, viewReferences...)
	return references, nil
}
