package repository

import (
	"encoding/json"
	"strings"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"yingce/backend/internal/model"
)

func (r *Repository) ArkDefaultGroupAssetResourceIDs(project, scope, groupID, assetID string) ([]string, error) {
	var ids []string
	err := r.arkDefaultGroupAssetBindings(project, scope, groupID, assetID).
		Model(&model.ArkPrivateAssetBinding{}).Pluck("resource_id", &ids).Error
	return ids, err
}

func (r *Repository) DeleteArkDefaultGroupAssetBindings(project, scope, groupID, assetID string) ([]model.ArkPrivateAssetBinding, error) {
	var deleted []model.ArkPrivateAssetBinding
	err := r.arkDefaultGroupAssetBindings(project, scope, groupID, assetID).Clauses(clause.Returning{}).Delete(&deleted).Error
	return deleted, err
}

func (r *Repository) arkDefaultGroupAssetBindings(project, scope, groupID, assetID string) *gorm.DB {
	return r.db.Where("ark_asset_id = ? AND asset_group_id = ? AND project_name = ? AND ark_scope = ?", assetID, groupID, project, scope)
}

func (r *Repository) ArkAssetLibraryReference(arkAssetID string) (string, error) {
	var candidates []model.Asset
	err := r.db.Select("id", "payload_json").
		Where("payload_json LIKE ? ESCAPE '\\'", "%"+escapeLike(arkAssetID)+"%").Find(&candidates).Error
	if err != nil {
		return "", err
	}
	for _, candidate := range candidates {
		var payload struct {
			ArkAssetID string `json:"arkAssetId"`
		}
		if err := json.Unmarshal([]byte(candidate.PayloadJSON), &payload); err != nil {
			return "", err
		}
		if strings.TrimSpace(payload.ArkAssetID) == arkAssetID {
			return candidate.ID, nil
		}
	}
	return "", nil
}

func (r *Repository) ActiveArkAssetTask(arkAssetID string, resourceIDs []string) (string, error) {
	arkURL := "asset://" + arkAssetID
	filter := r.db.Where("input_json LIKE ? ESCAPE '\\'", "%"+escapeLike(arkURL)+"%")
	resourceKeys := make(map[string]bool, len(resourceIDs))
	for _, id := range resourceIDs {
		key := "resource:" + id
		resourceKeys[key] = true
		filter = filter.Or("input_json LIKE ? ESCAPE '\\'", `%"`+escapeLike(key)+`"%`)
	}
	var candidates []model.Task
	err := r.db.Select("id", "input_json").Where("status IN ?", []model.TaskStatus{model.TaskStatusQueued, model.TaskStatusRunning}).
		Where(filter).Find(&candidates).Error
	if err != nil {
		return "", err
	}
	type reference struct {
		URL        string `json:"url"`
		StorageKey string `json:"storageKey"`
	}
	for _, candidate := range candidates {
		var input struct {
			Mode            string      `json:"mode"`
			ReferenceImages []reference `json:"referenceImages"`
			ReferenceVideos []reference `json:"referenceVideos"`
			ReferenceAudios []reference `json:"referenceAudios"`
		}
		if err := json.Unmarshal([]byte(candidate.InputJSON), &input); err != nil {
			return "", err
		}
		for _, ref := range input.ReferenceImages {
			if strings.TrimSpace(ref.URL) == arkURL || (input.Mode == "video" && resourceKeys[ref.StorageKey]) {
				return candidate.ID, nil
			}
		}
		for _, refs := range [][]reference{input.ReferenceVideos, input.ReferenceAudios} {
			for _, ref := range refs {
				if strings.TrimSpace(ref.URL) == arkURL {
					return candidate.ID, nil
				}
			}
		}
	}
	return "", nil
}

func (r *Repository) HasActiveArkResourceSync(scope string, resourceIDs []string) (bool, error) {
	if len(resourceIDs) == 0 {
		return false, nil
	}
	var count int64
	err := r.db.Model(&model.ArkPortraitApprovalBatch{}).
		Where("kind = ? AND ark_scope = ? AND resource_id IN ? AND status IN ?", model.ArkUploadResourceSync, scope, resourceIDs,
			[]model.TaskStatus{model.TaskStatusQueued, model.TaskStatusRunning}).Count(&count).Error
	return count > 0, err
}
