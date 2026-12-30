// 系统渠道、系统设置与方舟私有素材绑定。

package repository

import (
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"yingce/backend/internal/model"
)

func (r *Repository) SystemChannels(includeDisabled bool) ([]model.ModelChannel, error) {
	var channels []model.ModelChannel
	query := r.db.Order("sort_order asc, created_at asc, id asc").Where("scope = ?", model.ChannelScopeSystem)
	if !includeDisabled {
		query = query.Where("enabled = ?", true)
	}
	err := query.Find(&channels).Error
	return channels, err
}

func (r *Repository) HistoricalSystemChannelReferences() ([]model.ModelChannel, error) {
	var channels []model.ModelChannel
	err := r.db.Unscoped().Select("id", "name").Where("scope = ?", model.ChannelScopeSystem).Order("created_at asc").Find(&channels).Error
	return channels, err
}

// CatalogProviderChannelCounts 统计每个目录服务商已接入的系统渠道数量。
func (r *Repository) CatalogProviderChannelCounts() (map[string]int64, error) {
	var rows []struct {
		CatalogProviderID string
		Count             int64
	}
	if err := r.db.Model(&model.ModelChannel{}).
		Select("catalog_provider_id, count(*) as count").
		Where("scope = ? AND catalog_provider_id <> ''", model.ChannelScopeSystem).
		Group("catalog_provider_id").
		Scan(&rows).Error; err != nil {
		return nil, err
	}
	result := make(map[string]int64, len(rows))
	for _, row := range rows {
		result[row.CatalogProviderID] = row.Count
	}
	return result, nil
}

func (r *Repository) AdminSystemChannels(keyword string, status string, limit int, offset int) ([]model.ModelChannel, int64, error) {
	var channels []model.ModelChannel
	var total int64
	query := r.db.Model(&model.ModelChannel{}).Where("scope = ?", model.ChannelScopeSystem)
	if value := strings.TrimSpace(keyword); value != "" {
		pattern := "%" + strings.ToLower(value) + "%"
		query = query.Where("lower(name) LIKE ? OR lower(base_url) LIKE ?", pattern, pattern)
	}
	if status == "enabled" {
		query = query.Where("enabled = ?", true)
	} else if status == "disabled" {
		query = query.Where("enabled = ?", false)
	}
	if err := query.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	if err := query.Order("sort_order asc, created_at asc, id asc").Limit(limit).Offset(offset).Find(&channels).Error; err != nil {
		return nil, 0, err
	}
	return channels, total, nil
}

func (r *Repository) AdminSystemChannelReferences() ([]model.ModelChannel, error) {
	var channels []model.ModelChannel
	err := r.db.Select("id", "name", "enabled").Where("scope = ?", model.ChannelScopeSystem).Order("created_at asc").Find(&channels).Error
	return channels, err
}

func (r *Repository) SystemChannel(id string) (*model.ModelChannel, error) {
	var channel model.ModelChannel
	if err := r.db.First(&channel, "id = ? AND scope = ? AND enabled = ?", id, model.ChannelScopeSystem, true).Error; err != nil {
		return nil, err
	}
	return &channel, nil
}

func (r *Repository) AdminSystemChannel(id string) (*model.ModelChannel, error) {
	var channel model.ModelChannel
	if err := r.db.First(&channel, "id = ? AND scope = ?", id, model.ChannelScopeSystem).Error; err != nil {
		return nil, err
	}
	return &channel, nil
}

func (r *Repository) DeleteSystemChannel(id string) error {
	now := time.Now()
	return r.db.Transaction(func(tx *gorm.DB) error {
		channelResult := tx.Model(&model.ModelChannel{}).
			Where("id = ? AND scope = ?", id, model.ChannelScopeSystem).
			Updates(map[string]any{"api_key": "", "secret_key": "", "enabled": false, "updated_at": now})
		if channelResult.Error != nil {
			return channelResult.Error
		}
		if channelResult.RowsAffected != 1 {
			return gorm.ErrRecordNotFound
		}
		if err := tx.Model(&model.ChannelModel{}).Where("channel_id = ?", id).Updates(map[string]any{"enabled": false, "updated_at": now}).Error; err != nil {
			return err
		}
		if err := tx.Where("channel_id = ?", id).Delete(&model.ChannelModel{}).Error; err != nil {
			return err
		}
		return tx.Where("id = ? AND scope = ?", id, model.ChannelScopeSystem).Delete(&model.ModelChannel{}).Error
	})
}

func (r *Repository) ApiCallLogs(userID string, admin bool, limit int) ([]model.ApiCallLog, error) {
	var logs []model.ApiCallLog
	if limit <= 0 || limit > 200 {
		limit = 100
	}
	query := r.db.Order("created_at desc").Limit(limit)
	if !admin {
		query = query.Where("user_id = ?", userID).Where("NOT EXISTS (SELECT 1 FROM billing_orders b WHERE b.id = api_call_logs.billing_order_id AND b.team_id <> '')")
	}
	err := query.Omit("RequestBody", "ResponseBody", "GenerationContentJSON").Find(&logs).Error
	return logs, err
}

func (r *Repository) SystemSetting(key string) (*model.SystemSetting, error) {
	var setting model.SystemSetting
	if err := r.db.First(&setting, "key = ?", key).Error; err != nil {
		return nil, err
	}
	return &setting, nil
}

func (r *Repository) SystemSettingOptional(key string) (*model.SystemSetting, error) {
	var setting model.SystemSetting
	if err := r.db.Where("key = ?", key).Limit(1).Find(&setting).Error; err != nil {
		return nil, err
	}
	if setting.Key == "" {
		return nil, nil
	}
	return &setting, nil
}

func (r *Repository) SaveSystemSetting(setting *model.SystemSetting) error {
	return r.db.Save(setting).Error
}

func (r *Repository) SaveSystemSettingIfCurrent(setting, previous *model.SystemSetting) (bool, error) {
	if previous == nil {
		result := r.db.Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "key"}}, DoNothing: true}).Create(setting)
		return result.RowsAffected == 1, result.Error
	}
	setting.UpdatedAt = time.Now()
	result := r.db.Model(&model.SystemSetting{}).Where("key = ? AND value_json = ?", setting.Key, previous.ValueJSON).
		Updates(map[string]any{"value_json": setting.ValueJSON, "updated_by": setting.UpdatedBy, "updated_at": setting.UpdatedAt})
	return result.RowsAffected == 1, result.Error
}

func (r *Repository) SystemSettingsWithPrefix(prefix string, limit int) ([]model.SystemSetting, error) {
	var settings []model.SystemSetting
	escaped := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(prefix)
	err := r.db.Where(`key LIKE ? ESCAPE '\'`, escaped+"%").Order("updated_at desc").Limit(limit).Find(&settings).Error
	return settings, err
}

func (r *Repository) SaveSystemSettings(settings ...*model.SystemSetting) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		for _, setting := range settings {
			if err := tx.Save(setting).Error; err != nil {
				return err
			}
		}
		return nil
	})
}

func (r *Repository) ArkPrivateAssetBinding(resourceID, projectName, arkScope string) (*model.ArkPrivateAssetBinding, error) {
	var binding model.ArkPrivateAssetBinding
	if err := r.db.Where("resource_id = ? AND project_name = ? AND ark_scope = ?", resourceID, projectName, arkScope).First(&binding).Error; err != nil {
		return nil, err
	}
	return &binding, nil
}

// CreateArkPrivateAssetBinding establishes a single uploader for a resource
// within one Ark credential scope.
func (r *Repository) CreateArkPrivateAssetBinding(binding *model.ArkPrivateAssetBinding) (bool, error) {
	result := r.db.Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "resource_id"}, {Name: "project_name"}, {Name: "ark_scope"}},
		DoNothing: true,
	}).Create(binding)
	if result.Error != nil {
		return false, result.Error
	}
	return result.RowsAffected == 1, nil
}

func (r *Repository) ClaimArkPrivateAssetBinding(binding *model.ArkPrivateAssetBinding, nextStatus string) (bool, error) {
	now := time.Now()
	result := r.db.Model(&model.ArkPrivateAssetBinding{}).
		Where("id = ? AND status = ? AND updated_at = ?", binding.ID, binding.Status, binding.UpdatedAt).
		Updates(map[string]any{"status": nextStatus, "asset_group_id": binding.AssetGroupID, "error": "", "upload_rejections": binding.UploadRejections, "updated_at": now})
	if result.Error == nil && result.RowsAffected == 1 {
		binding.Status, binding.Error, binding.UpdatedAt = nextStatus, "", now
	}
	return result.RowsAffected == 1, result.Error
}

func (r *Repository) FinishArkPrivateAssetBindingUpload(binding *model.ArkPrivateAssetBinding, expectedStatus string) error {
	now := time.Now()
	result := r.db.Model(&model.ArkPrivateAssetBinding{}).Where("id = ? AND status = ?", binding.ID, expectedStatus).
		Updates(map[string]any{"status": binding.Status, "error": binding.Error, "asset_group_id": binding.AssetGroupID,
			"ark_asset_id": binding.ArkAssetID, "upload_rejections": binding.UploadRejections, "updated_at": now})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrTaskStateConflict
	}
	binding.UpdatedAt = now
	return nil
}

func (r *Repository) ClaimArkPrivateAssetAudit(binding *model.ArkPrivateAssetBinding, now, until time.Time) (bool, error) {
	result := r.db.Model(&model.ArkPrivateAssetBinding{}).
		Where("id = ? AND status = ? AND ark_asset_id = ?", binding.ID, "processing", binding.ArkAssetID).
		Where("(audit_lease_until IS NULL OR audit_lease_until <= ?) AND (audit_next_poll_at IS NULL OR audit_next_poll_at <= ?)", now, now).
		UpdateColumn("audit_lease_until", until)
	if result.Error == nil && result.RowsAffected == 1 {
		binding.AuditLeaseUntil = &until
	}
	return result.RowsAffected == 1, result.Error
}

func (r *Repository) FinishArkPrivateAssetAudit(binding *model.ArkPrivateAssetBinding) (bool, error) {
	result := r.db.Model(&model.ArkPrivateAssetBinding{}).
		Where("id = ? AND status = ? AND ark_asset_id = ? AND audit_lease_until = ? AND audit_lease_until > ?",
			binding.ID, "processing", binding.ArkAssetID, binding.AuditLeaseUntil, time.Now()).
		Updates(map[string]any{"status": binding.Status, "error": binding.Error, "audit_next_poll_at": binding.AuditNextPollAt, "audit_lease_until": nil})
	return result.RowsAffected == 1, result.Error
}
func (r *Repository) DeleteSystemSetting(key string) error {
	return r.db.Delete(&model.SystemSetting{}, "key = ?", key).Error
}

// SaveSettingWithAudit publishes an admin change and its audit trail atomically.
func (r *Repository) SaveSettingWithAudit(setting, previous *model.SystemSetting, event *model.AdminAuditEvent) (bool, error) {
	var saved bool
	err := r.db.Transaction(func(tx *gorm.DB) error {
		repo := &Repository{db: tx}
		var err error
		saved, err = repo.SaveSystemSettingIfCurrent(setting, previous)
		if err != nil || !saved {
			return err
		}
		return repo.AppendAdminAudit(event)
	})
	return saved && err == nil, err
}
