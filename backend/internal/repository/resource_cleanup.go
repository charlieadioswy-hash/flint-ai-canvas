package repository

import (
	"errors"
	"strings"

	"yingce/backend/internal/model"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

var ErrResourceCleanupSetChanged = errors.New("待清理的资源已变化，请刷新后重试")
var ErrResourceCleanupStillReferenced = errors.New("资源仍被引用，暂不清理")

// DeleteDetachedResources removes Resource rows and enqueues physical deletion in one transaction.
// JSON references are checked by the service before this call; direct foreign-key-like references
// are checked again while the candidate rows are locked to avoid deleting a newly attached object.
func (r *Repository) DeleteDetachedResources(resources []model.Resource, deletionJobs []model.ResourceDeletionJob) error {
	if len(resources) == 0 {
		return nil
	}
	resourceIDs := make([]string, 0, len(resources))
	for _, resource := range resources {
		resourceIDs = append(resourceIDs, resource.ID)
	}
	moderationProtection := r.db.Migrator().HasTable(&model.ImageModerationCheck{})
	return r.db.Transaction(func(tx *gorm.DB) error {
		repo := New(tx)
		if err := repo.RequireNoModel3DReferences(resourceIDs); err != nil {
			return err
		}
		if moderationProtection {
			if err := repo.RequireNoImageModerationReferences(resourceIDs); err != nil {
				return err
			}
		}
		var current []model.Resource
		query := tx.Where("id IN ?", resourceIDs).Order("id")
		if r.Dialect() == "postgres" {
			query = query.Clauses(clause.Locking{Strength: "UPDATE"})
		}
		if err := query.Find(&current).Error; err != nil {
			return err
		}
		if len(current) != len(resources) {
			return ErrResourceCleanupSetChanged
		}
		if err := New(tx).requireNoTaskResourceReferences(current); err != nil {
			return err
		}
		// The service performs exact JSON parsing before entering this transaction.
		// This conservative second check closes the common race where an Asset or
		// canvas is attached after that snapshot but before Resource deletion.
		documentsByUser := map[string][]string{}
		for _, resource := range current {
			if _, loaded := documentsByUser[resource.UserID]; loaded {
				continue
			}
			var assetDocuments []string
			if err := tx.Model(&model.Asset{}).Where("user_id = ?", resource.UserID).Pluck("payload_json", &assetDocuments).Error; err != nil {
				return err
			}
			var canvasDocuments []string
			if err := tx.Model(&model.CanvasProject{}).Where("user_id = ?", resource.UserID).Pluck("payload_json", &canvasDocuments).Error; err != nil {
				return err
			}
			var feedbackDocuments []string
			if err := tx.Model(&model.UserFeedback{}).Where("user_id = ?", resource.UserID).Pluck("attachments", &feedbackDocuments).Error; err != nil {
				return err
			}
			documentsByUser[resource.UserID] = append(append(assetDocuments, canvasDocuments...), feedbackDocuments...)
		}
		for _, resource := range current {
			storageKey := "resource:" + resource.ID + `"`
			fileURL := "/api/resources/" + resource.ID + "/"
			for _, document := range documentsByUser[resource.UserID] {
				if strings.Contains(document, storageKey) || strings.Contains(document, fileURL) {
					return ErrResourceCleanupStillReferenced
				}
			}
		}
		logReferences, err := repo.APICallLogResourceReferences("", resourceIDs)
		if err != nil {
			return err
		}
		if len(logReferences) > 0 {
			return ErrResourceCleanupStillReferenced
		}
		// 配置引用也在资源锁内重检，避免保存了参考图后被旧清理快照删除。
		var castOptions []string
		if err := tx.Model(&model.DramaCast{}).Where("image_options_json IS NOT NULL AND image_options_json <> ''").Pluck("image_options_json", &castOptions).Error; err != nil {
			return err
		}
		for _, document := range castOptions {
			for _, id := range resourceIDs {
				if strings.Contains(document, `"`+id+`"`) {
					return ErrResourceCleanupStillReferenced
				}
			}
		}
		var shotOptions []string
		if err := tx.Model(&model.DramaShotMedia{}).Pluck("config_json", &shotOptions).Error; err != nil {
			return err
		}
		var viewOptions []string
		if err := tx.Model(&model.DramaCastView{}).Pluck("config_json", &viewOptions).Error; err != nil {
			return err
		}
		for _, document := range viewOptions {
			for _, id := range resourceIDs {
				if dramaCastViewConfigReferences(document, id) {
					return ErrResourceCleanupStillReferenced
				}
			}
		}
		for _, document := range shotOptions {
			for _, id := range resourceIDs {
				if strings.Contains(document, `"`+id+`"`) {
					return ErrResourceCleanupStillReferenced
				}
			}
		}
		var boardOptions []string
		if err := tx.Model(&model.DramaStoryboardBoard{}).Pluck("config_json", &boardOptions).Error; err != nil {
			return err
		}
		for _, document := range boardOptions {
			for _, id := range resourceIDs {
				if strings.Contains(document, `"`+id+`"`) {
					return ErrResourceCleanupStillReferenced
				}
			}
		}
		for _, check := range []struct {
			model any
			query string
		}{
			{&model.Announcement{}, "image_resource_id IN ?"},
			{&model.AnnouncementImageDraft{}, "resource_id IN ?"},
			{&model.AssetRepresentation{}, "resource_id IN ?"},
			{&model.CreationConversationResource{}, "resource_id IN ?"},
			{&model.VoiceProfile{}, "sample_resource_id IN ?"},
			{&model.ShotArtifact{}, "resource_id IN ?"},
			// 短剧表直接持有参考图、段视频、尾帧、成片与历史版本，不出现在任何 JSON 文档里。
			{&model.DramaCast{}, "image_resource_id IN ?"},
			{&model.DramaSegment{}, "video_resource_id IN ?"},
			{&model.DramaSegment{}, "tail_frame_resource_id IN ?"},
			{&model.DramaEpisode{}, "final_resource_id IN ?"},
			{&model.DramaTake{}, "resource_id IN ?"},
			{&model.DramaShotMedia{}, "resource_id IN ?"},
			{&model.DramaStoryboardBoard{}, "resource_id IN ?"},
			{&model.DramaStoryboardCell{}, "resource_id IN ?"},
			{&model.DramaCastView{}, "resource_id IN ?"},
		} {
			var count int64
			if err := tx.Model(check.model).Where(check.query, resourceIDs).Count(&count).Error; err != nil {
				return err
			}
			if count > 0 {
				return ErrResourceCleanupStillReferenced
			}
		}
		if err := tx.Where("resource_id IN ?", resourceIDs).Delete(&model.ArkPrivateAssetBinding{}).Error; err != nil {
			return err
		}
		// 共享计数与素材删除一样在已有策略行锁内进行，避免复用事务外的旧引用结果。
		remainingJobs, err := repo.unsharedResourceDeletionJobs(deletionJobs, resourceIDs)
		if err != nil {
			return err
		}
		if len(remainingJobs) > 0 {
			if err := tx.Create(&remainingJobs).Error; err != nil {
				return err
			}
		}
		deleted := tx.Where("id IN ?", resourceIDs).Delete(&model.Resource{})
		if deleted.Error != nil {
			return deleted.Error
		}
		if deleted.RowsAffected != int64(len(resourceIDs)) {
			return ErrResourceCleanupSetChanged
		}
		return nil
	})
}
