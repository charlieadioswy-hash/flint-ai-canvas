package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strings"
	"time"

	"gorm.io/gorm"

	"yingce/backend/internal/model"
)

type ArkPrivateAssetSyncResult struct {
	ID         string `json:"id"`
	ResourceID string `json:"resourceId"`
	Status     string `json:"status"`
	Error      string `json:"error,omitempty"`
}

func arkPrivateAssetSyncResult(job *model.ArkPortraitApprovalBatch) *ArkPrivateAssetSyncResult {
	status := arkPrivateAssetStatusQueued
	switch {
	case job.Status == model.TaskStatusSucceeded:
		status = arkPrivateAssetStatusLive
	case job.Status == model.TaskStatusFailed:
		status = arkPrivateAssetStatusFail
	case job.AuditStartedAt != nil:
		status = arkPrivateAssetStatusWait
	}
	return &ArkPrivateAssetSyncResult{ID: job.ID, ResourceID: job.ResourceID, Status: status, Error: job.Error}
}

// SyncResourceToArkPrivateAsset queues explicit canvas reference sync without
// keeping the request open through quota waits or Ark review.
func (s *Service) SyncResourceToArkPrivateAsset(actor *model.User, resourceID string) (*ArkPrivateAssetSyncResult, error) {
	if actor == nil {
		return nil, Unauthorized("请先登录")
	}
	resourceID = strings.TrimSpace(resourceID)
	if resourceID == "" {
		return nil, BadAuthRequest("请选择要同步的图片素材")
	}
	resource, err := s.arkPrivateAssetSyncResource(actor.ID, resourceID)
	if err != nil {
		return nil, err
	}
	setting, err := s.arkPrivateAssetSyncSetting()
	if err != nil {
		return nil, err
	}
	scope := arkAssetCredentialScope(setting)
	sum := sha256.Sum256([]byte(strings.Join([]string{actor.ID, resource.ID, scope}, "\x00")))
	key := hex.EncodeToString(sum[:])
	job, err := s.repo.EnqueueArkResourceSync(&model.ArkPortraitApprovalBatch{
		ID: newID(), Kind: model.ArkUploadResourceSync, RequestedBy: actor.ID, ResourceID: resource.ID, ArkScope: scope,
		Status: model.TaskStatusQueued, ActiveSyncKey: &key,
	})
	if err != nil {
		return nil, err
	}
	return arkPrivateAssetSyncResult(job), nil
}

func (s *Service) ArkResourceSync(actor *model.User, resourceID, id string) (*ArkPrivateAssetSyncResult, error) {
	if actor == nil {
		return nil, Unauthorized("请先登录")
	}
	job, err := s.repo.ArkResourceSyncForUser(actor.ID, resourceID, id)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, NotFound("方舟同步任务不存在")
	}
	if err != nil {
		return nil, err
	}
	return arkPrivateAssetSyncResult(job), nil
}

func (s *Service) arkPrivateAssetSyncResource(userID, resourceID string) (*model.Resource, error) {
	resource, err := s.Resource(userID, resourceID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, NotFound("图片素材不存在或无权访问")
	}
	if err != nil {
		return nil, err
	}
	if resource.Status != model.ResourceStatusReady {
		return nil, BadAuthRequest("图片素材尚未上传完成")
	}
	if !strings.HasPrefix(strings.ToLower(strings.TrimSpace(resource.MimeType)), "image/") {
		return nil, BadAuthRequest("方舟可信素材库当前只支持上传图片素材")
	}
	return resource, nil
}

func (s *Service) arkPrivateAssetSyncSetting() (arkPrivateAssetSettingValue, error) {
	_, setting, err := s.readArkPrivateAssetSetting()
	if err == nil && (!setting.Enabled || !setting.credentialsReady()) {
		err = BadAuthRequest("方舟可信素材库尚未配置，请由管理员在方舟素材库设置中填写启用的 IAM AK/SK")
	}
	return setting, err
}

func (s *Service) processArkResourceSync(ctx context.Context, job *model.ArkPortraitApprovalBatch, actor *model.User) error {
	err := s.runArkResourceSync(ctx, job, actor)
	job.NextAttemptAt = nil
	job.Status = model.TaskStatusSucceeded
	if err != nil {
		delay := providerUploadDelay(err)
		if delay == 0 && ctx.Err() != nil {
			delay = time.Second
		}
		if delay > 0 {
			next := time.Now().Add(delay)
			job.Status, job.NextAttemptAt = model.TaskStatusQueued, &next
		} else {
			job.Status, job.Error = model.TaskStatusFailed, safeArkPortraitError(err)
		}
	}
	return s.repo.SaveArkPortraitApprovalBatchProgress(job)
}

func (s *Service) runArkResourceSync(ctx context.Context, job *model.ArkPortraitApprovalBatch, actor *model.User) error {
	if actor == nil || actor.Status != model.UserStatusActive {
		return errors.New("同步发起人已无权访问素材")
	}
	setting, err := s.arkPrivateAssetSyncSetting()
	if err != nil {
		return err
	}
	if arkAssetCredentialScope(setting) != job.ArkScope {
		return errArkUploadScopeChanged
	}
	resource, err := s.arkPrivateAssetSyncResource(actor.ID, job.ResourceID)
	if err != nil {
		return err
	}
	ctx = context.WithValue(ctx, arkResourceSyncJobKey{}, job)
	_, err = s.ensureArkPrivateAsset(ctx, actor.ID, resource, &setting)
	return err
}
