package repository

import (
	"encoding/json"
	"errors"
	"time"

	"yingce/backend/internal/model"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

var (
	ErrDramaCastBusy            = errors.New("该资产的生成任务尚未结束，请完成后再删除")
	ErrDramaCastCanvasReference = errors.New("该资产仍被画布引用，请先移除画布中的关联节点")
)

type DramaCastDeleteReferences struct {
	CanvasIDs   []string
	Jobs        []model.DramaJob
	ActiveTasks int64
}

// Called inside the guide edit transaction; job row locks serialize task binding.
func (r *Repository) DramaCastDeleteReferences(userID, projectID string, castIDs []string) (DramaCastDeleteReferences, error) {
	var refs DramaCastDeleteReferences
	ids := map[string]bool{}
	for _, id := range castIDs {
		ids[id] = true
	}
	var canvases []model.CanvasProject
	if err := r.db.Select("id", "payload_json").Where("user_id = ? AND payload_json LIKE ?", userID, "%\"dramaRef\"%").Find(&canvases).Error; err != nil {
		return refs, err
	}
	for _, canvas := range canvases {
		var payload struct {
			Nodes []struct {
				Metadata struct {
					DramaRef struct {
						ProjectID string `json:"projectId"`
						Kind      string `json:"kind"`
						ID        string `json:"id"`
					} `json:"dramaRef"`
				} `json:"metadata"`
			} `json:"nodes"`
		}
		if err := json.Unmarshal([]byte(canvas.PayloadJSON), &payload); err != nil {
			return refs, err
		}
		for _, node := range payload.Nodes {
			ref := node.Metadata.DramaRef
			if ref.ProjectID == projectID && ref.Kind == "cast" && ids[ref.ID] {
				refs.CanvasIDs = append(refs.CanvasIDs, canvas.ID)
				break
			}
		}
	}
	if err := r.db.Clauses(clause.Locking{Strength: "UPDATE"}).Where("project_id = ? AND cast_id IN ?", projectID, castIDs).Find(&refs.Jobs).Error; err != nil {
		return refs, err
	}
	taskIDs := []string{}
	for _, job := range refs.Jobs {
		if job.TaskID != "" {
			taskIDs = append(taskIDs, job.TaskID)
		}
		var attempts []struct {
			TaskID string `json:"taskId"`
		}
		if job.AttemptsJSON != "" {
			if err := json.Unmarshal([]byte(job.AttemptsJSON), &attempts); err != nil {
				return refs, err
			}
		}
		for _, attempt := range attempts {
			if attempt.TaskID != "" {
				taskIDs = append(taskIDs, attempt.TaskID)
			}
		}
	}
	media, err := r.dramaShotMediaWithSubjects(projectID)
	if err != nil {
		return refs, err
	}
	for _, row := range media {
		var config dramaShotMediaSubjectBindings
		if err := json.Unmarshal([]byte(row.ConfigJSON), &config); err != nil {
			return refs, err
		}
		if config.forAssets(ids).empty() {
			continue
		}
		if row.TaskID != "" {
			taskIDs = append(taskIDs, row.TaskID)
		} else if row.Status == model.DramaMediaQueued || row.Status == model.DramaMediaRunning {
			refs.ActiveTasks++
		}
	}
	if len(taskIDs) > 0 {
		var active int64
		if err := r.db.Model(&model.Task{}).Where("user_id = ? AND id IN ? AND status IN ?", userID, taskIDs, []model.TaskStatus{model.TaskStatusQueued, model.TaskStatusRunning}).Count(&active).Error; err != nil {
			return refs, err
		}
		refs.ActiveTasks += active
	}
	return refs, nil
}

// DetachDramaCastReferences is called under the production lock before deleting catalog rows.
func (r *Repository) DetachDramaCastReferences(projectID string, removed map[string]bool, promptLabels map[string]string) error {
	var episodes []model.DramaEpisode
	if err := r.db.Select("id", "asset_ids_json").Where("project_id = ? AND asset_ids_json <> ''", projectID).Find(&episodes).Error; err != nil {
		return err
	}
	for _, episode := range episodes {
		if kept, changed := removeDramaCastIDs(episode.AssetIDsJSON, removed); changed {
			if err := r.db.Model(&model.DramaEpisode{}).Where("id = ? AND project_id = ?", episode.ID, projectID).UpdateColumn("asset_ids_json", kept).Error; err != nil {
				return err
			}
		}
	}
	var shots []model.DramaShot
	if err := r.db.Select("id", "scene_cast_id", "cast_ids_json", "look_cast_ids_json", "prop_ids_json").Where("project_id = ?", projectID).Find(&shots).Error; err != nil {
		return err
	}
	for _, shot := range shots {
		fields := map[string]any{}
		if removed[shot.SceneCastID] {
			fields["scene_cast_id"] = ""
		}
		for column, raw := range map[string]string{"cast_ids_json": shot.CastIDsJSON, "look_cast_ids_json": shot.LookCastIDsJSON, "prop_ids_json": shot.PropIDsJSON} {
			if kept, changed := removeDramaCastIDs(raw, removed); changed {
				fields[column] = kept
			}
		}
		if len(fields) > 0 {
			if err := r.db.Model(&model.DramaShot{}).Where("id = ? AND project_id = ?", shot.ID, projectID).Updates(fields).Error; err != nil {
				return err
			}
		}
	}
	var segments []model.DramaSegment
	if err := r.db.Select("id", "reference_cast_ids_json", "audio_cast_ids_json").Where("project_id = ?", projectID).Find(&segments).Error; err != nil {
		return err
	}
	for _, segment := range segments {
		fields := map[string]any{}
		for column, raw := range map[string]string{"reference_cast_ids_json": segment.ReferenceCastIDsJSON, "audio_cast_ids_json": segment.AudioCastIDsJSON} {
			if kept, changed := removeDramaCastIDs(raw, removed); changed {
				fields[column] = kept
			}
		}
		labels, referencedInShot := promptLabels[segment.ID]
		if labels != "" {
			fields["reference_labels_json"] = labels
		}
		if len(fields) > 0 || referencedInShot {
			fields["video_revision"] = gorm.Expr("video_revision + 1")
			fields["video_status"] = gorm.Expr("CASE WHEN video_status = ? THEN ? ELSE video_status END", model.DramaMediaRunning, model.DramaMediaStale)
			if err := r.db.Model(&model.DramaSegment{}).Where("id = ? AND project_id = ?", segment.ID, projectID).Updates(fields).Error; err != nil {
				return err
			}
		}
	}
	return r.detachDramaShotMediaSubjects(projectID, removed)
}

func removeDramaCastIDs(raw string, removed map[string]bool) (string, bool) {
	ids := decodeDramaIDs(raw)
	kept := make([]string, 0, len(ids))
	for _, id := range ids {
		if !removed[id] {
			kept = append(kept, id)
		}
	}
	if len(ids) == len(kept) {
		return raw, false
	}
	result, _ := json.Marshal(kept)
	return string(result), true
}

func (r *Repository) dramaShotMediaWithSubjects(projectID string) ([]model.DramaShotMedia, error) {
	var media []model.DramaShotMedia
	err := r.db.Select("id", "shot_id", "status", "task_id", "config_json").
		Where("project_id = ? AND (config_json LIKE ? OR config_json LIKE ?)", projectID, "%\"referenceSubjects\"%", "%\"referenceSlots\"%").Find(&media).Error
	return media, err
}

type dramaShotMediaSubjectBindings struct {
	ReferenceSubjects map[string]string                        `json:"referenceSubjects,omitempty"`
	ReferenceSlots    []model.DramaShotReferenceSlot           `json:"referenceSlots,omitempty"`
	GroupReferences   map[string]dramaShotMediaSubjectBindings `json:"groupReferences,omitempty"`
}

func (b dramaShotMediaSubjectBindings) empty() bool {
	return len(b.ReferenceSubjects) == 0 && len(b.ReferenceSlots) == 0 && len(b.GroupReferences) == 0
}

func (b dramaShotMediaSubjectBindings) forAssets(ids map[string]bool) dramaShotMediaSubjectBindings {
	var matched dramaShotMediaSubjectBindings
	for resourceID, castID := range b.ReferenceSubjects {
		if ids[castID] {
			if matched.ReferenceSubjects == nil {
				matched.ReferenceSubjects = map[string]string{}
			}
			matched.ReferenceSubjects[resourceID] = castID
		}
	}
	for _, slot := range b.ReferenceSlots {
		if ids[slot.AssetID] {
			matched.ReferenceSlots = append(matched.ReferenceSlots, slot)
		}
	}
	for mode, bindings := range b.GroupReferences {
		if refs := bindings.forAssets(ids); !refs.empty() {
			if matched.GroupReferences == nil {
				matched.GroupReferences = map[string]dramaShotMediaSubjectBindings{}
			}
			matched.GroupReferences[mode] = refs
		}
	}
	return matched
}

type DramaCastMediaReferences struct {
	Shots    map[string]bool
	Bindings map[string]dramaShotMediaSubjectBindings
}

func (r *Repository) DramaCastMediaReferences(projectID string, subjectIDs map[string]bool) (DramaCastMediaReferences, error) {
	media, err := r.dramaShotMediaWithSubjects(projectID)
	if err != nil {
		return DramaCastMediaReferences{}, err
	}
	refs := DramaCastMediaReferences{Shots: map[string]bool{}, Bindings: map[string]dramaShotMediaSubjectBindings{}}
	for _, row := range media {
		var config dramaShotMediaSubjectBindings
		if err := json.Unmarshal([]byte(row.ConfigJSON), &config); err != nil {
			return DramaCastMediaReferences{}, err
		}
		if bindings := config.forAssets(subjectIDs); !bindings.empty() {
			refs.Shots[row.ShotID] = true
			refs.Bindings[row.ID] = bindings
		}
	}
	return refs, nil
}

func (r *Repository) detachDramaShotMediaSubjects(projectID string, removed map[string]bool) error {
	media, err := r.dramaShotMediaWithSubjects(projectID)
	if err != nil {
		return err
	}
	for _, row := range media {
		var bindings dramaShotMediaSubjectBindings
		if err := json.Unmarshal([]byte(row.ConfigJSON), &bindings); err != nil {
			return err
		}
		matched := bindings.forAssets(removed)
		if matched.empty() {
			continue
		}
		var config map[string]json.RawMessage
		if err := json.Unmarshal([]byte(row.ConfigJSON), &config); err != nil {
			return err
		}
		if err := bindings.detach(config, matched, removed); err != nil {
			return err
		}
		encoded, err := json.Marshal(config)
		if err != nil {
			return err
		}
		if err := r.db.Model(&model.DramaShotMedia{}).Where("id = ? AND project_id = ?", row.ID, projectID).Updates(map[string]any{"config_json": string(encoded), "revision": gorm.Expr("revision + 1")}).Error; err != nil {
			return err
		}
	}
	return nil
}

func (b dramaShotMediaSubjectBindings) detach(config map[string]json.RawMessage, matched dramaShotMediaSubjectBindings, removed map[string]bool) error {
	if len(matched.ReferenceSubjects) > 0 {
		for resourceID := range matched.ReferenceSubjects {
			delete(b.ReferenceSubjects, resourceID)
		}
		if len(b.ReferenceSubjects) == 0 {
			delete(config, "referenceSubjects")
		} else {
			config["referenceSubjects"], _ = json.Marshal(b.ReferenceSubjects)
		}
	}
	if len(matched.ReferenceSlots) > 0 {
		kept := b.ReferenceSlots[:0]
		for _, slot := range b.ReferenceSlots {
			if removed[slot.AssetID] {
				if slot.ResourceID == "" {
					continue
				}
				// Preserve the pinned image as an independent reference.
				slot.AssetID, slot.PreviousResourceID = "", ""
			}
			kept = append(kept, slot)
		}
		if len(kept) == 0 {
			delete(config, "referenceSlots")
		} else {
			config["referenceSlots"], _ = json.Marshal(kept)
		}
	}
	if len(matched.GroupReferences) > 0 {
		var groups map[string]map[string]json.RawMessage
		if err := json.Unmarshal(config["groupReferences"], &groups); err != nil {
			return err
		}
		for mode, groupMatched := range matched.GroupReferences {
			if err := b.GroupReferences[mode].detach(groups[mode], groupMatched, removed); err != nil {
				return err
			}
		}
		config["groupReferences"], _ = json.Marshal(groups)
	}
	return nil
}

// Only catalog rows are deleted. Media, takes, and submitted task history remain.
func (r *Repository) DeleteDramaCastCatalog(projectID string, castIDs []string) error {
	if err := r.db.Model(&model.DramaJob{}).Where("project_id = ? AND cast_id IN ? AND status = ? AND COALESCE(task_id, '') = ''", projectID, castIDs, model.DramaJobQueued).
		Updates(map[string]any{"status": model.DramaJobCanceled, "updated_at": time.Now()}).Error; err != nil {
		return err
	}
	result := r.db.Where("project_id = ? AND id IN ?", projectID, castIDs).Delete(&model.DramaCast{})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != int64(len(castIDs)) {
		return gorm.ErrRecordNotFound
	}
	return nil
}
