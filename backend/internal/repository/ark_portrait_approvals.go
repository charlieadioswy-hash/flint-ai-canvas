package repository

import (
	"errors"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"yingce/backend/internal/model"
)

func (r *Repository) CreateArkPortraitApprovalBatch(batch *model.ArkPortraitApprovalBatch) error {
	return r.db.Create(batch).Error
}

func (r *Repository) CreateArkPortraitAssetUpload(asset *model.ArkPortraitAsset, batch *model.ArkPortraitApprovalBatch) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Create(asset).Error; err != nil {
			return err
		}
		return tx.Create(batch).Error
	})
}

func (r *Repository) EnqueueArkResourceSync(batch *model.ArkPortraitApprovalBatch) (*model.ArkPortraitApprovalBatch, error) {
	for {
		insert := r.db.Clauses(clause.OnConflict{
			Columns: []clause.Column{{Name: "active_sync_key"}}, DoNothing: true,
		}).Create(batch)
		if insert.Error != nil || insert.RowsAffected == 1 {
			return batch, insert.Error
		}
		var active model.ArkPortraitApprovalBatch
		err := r.db.First(&active, "active_sync_key = ?", *batch.ActiveSyncKey).Error
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			return &active, err
		}
		// The conflicting sync finished between the insert and read.
	}
}

func (r *Repository) ArkResourceSyncForUser(userID, resourceID, id string) (*model.ArkPortraitApprovalBatch, error) {
	var batch model.ArkPortraitApprovalBatch
	if err := r.db.First(&batch, "requested_by = ? AND resource_id = ? AND id = ? AND kind = ?", userID, resourceID, id, model.ArkUploadResourceSync).Error; err != nil {
		return nil, err
	}
	return &batch, nil
}

func (r *Repository) ArkPortraitApprovalBatchForAdmin(adminID, id string) (*model.ArkPortraitApprovalBatch, error) {
	var batch model.ArkPortraitApprovalBatch
	if err := r.db.First(&batch, "requested_by = ? AND id = ? AND kind = ?", adminID, id, model.ArkUploadReviewBatch).Error; err != nil {
		return nil, err
	}
	return &batch, nil
}

func (r *Repository) ArkPortraitApprovalBatchesForAdmin(adminID string, limit int) ([]model.ArkPortraitApprovalBatch, error) {
	active := []model.TaskStatus{model.TaskStatusQueued, model.TaskStatusRunning}
	recent := r.db.Model(&model.ArkPortraitApprovalBatch{}).Select("id").
		Where("requested_by = ? AND kind = ? AND status NOT IN ?", adminID, model.ArkUploadReviewBatch, active).
		Order("created_at DESC, id DESC").Limit(limit)
	var batches []model.ArkPortraitApprovalBatch
	err := r.db.Where("requested_by = ? AND kind = ? AND (status IN ? OR id IN (?))", adminID, model.ArkUploadReviewBatch, active, recent).
		Order("created_at DESC, id DESC").Find(&batches).Error
	return batches, err
}

func (r *Repository) ClaimArkPortraitApprovalBatch(owner string, lease time.Duration) (*model.ArkPortraitApprovalBatch, error) {
	var batch model.ArkPortraitApprovalBatch
	now := time.Now()
	err := r.db.Transaction(func(tx *gorm.DB) error {
		due := tx.Model(&model.ArkPortraitApprovalBatch{}).Where(
			"status IN ? AND (next_attempt_at IS NULL OR next_attempt_at <= ?) AND (lease_expires_at IS NULL OR lease_expires_at <= ?)",
			[]model.TaskStatus{model.TaskStatusQueued, model.TaskStatusRunning}, now, now,
		)
		query := due.Session(&gorm.Session{}).Order("created_at ASC, id ASC").Limit(1)
		if r.Dialect() == "postgres" {
			query = query.Clauses(clause.Locking{Strength: "UPDATE", Options: "SKIP LOCKED"})
		}
		if err := query.Find(&batch).Error; err != nil || batch.ID == "" {
			return err
		}
		update := due.Where("id = ?", batch.ID).Updates(map[string]any{
			"status": model.TaskStatusRunning, "lease_owner": owner, "lease_expires_at": now.Add(lease),
		})
		if update.RowsAffected == 0 {
			batch = model.ArkPortraitApprovalBatch{}
		}
		return update.Error
	})
	if err != nil || batch.ID == "" {
		return nil, err
	}
	batch.LeaseOwner, batch.Status = owner, model.TaskStatusRunning
	return &batch, nil
}

func arkUploadBatchForLease(db *gorm.DB, batch *model.ArkPortraitApprovalBatch) *gorm.DB {
	return db.Model(&model.ArkPortraitApprovalBatch{}).
		Where("id = ? AND status = ? AND lease_owner = ? AND lease_expires_at > ?", batch.ID, model.TaskStatusRunning, batch.LeaseOwner, time.Now())
}

func (r *Repository) StartArkResourceSyncAudit(batch *model.ArkPortraitApprovalBatch, now time.Time) error {
	result := arkUploadBatchForLease(r.db, batch).Where("audit_started_at IS NULL").Update("audit_started_at", now)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrTaskStateConflict
	}
	batch.AuditStartedAt = &now
	return nil
}

func (r *Repository) SaveArkPortraitApprovalBatchProgress(batch *model.ArkPortraitApprovalBatch) error {
	if batch.Status == model.TaskStatusSucceeded || batch.Status == model.TaskStatusFailed {
		batch.ActiveSyncKey = nil
	}
	result := arkUploadBatchForLease(r.db, batch).
		Updates(map[string]any{
			"status": batch.Status, "result_json": batch.ResultJSON, "error": batch.Error, "next_attempt_at": batch.NextAttemptAt,
			"upload_rejections": batch.UploadRejections, "lease_owner": "", "lease_expires_at": nil, "active_sync_key": batch.ActiveSyncKey,
		})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrTaskStateConflict
	}
	return nil
}
