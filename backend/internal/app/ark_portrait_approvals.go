package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"gorm.io/gorm"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type AdminArkApprovalBatchView struct {
	ID        string               `json:"id"`
	AssetIDs  []string             `json:"assetIds"`
	Status    model.TaskStatus     `json:"status"`
	Result    AdminArkReviewResult `json:"result"`
	Error     string               `json:"error,omitempty"`
	CreatedAt time.Time            `json:"createdAt"`
}

func arkApprovalBatchView(batch *model.ArkPortraitApprovalBatch) (*AdminArkApprovalBatchView, error) {
	view := &AdminArkApprovalBatchView{ID: batch.ID, Status: batch.Status, Error: batch.Error, CreatedAt: batch.CreatedAt}
	if err := json.Unmarshal([]byte(batch.AssetIDsJSON), &view.AssetIDs); err != nil {
		return nil, err
	}
	if err := json.Unmarshal([]byte(batch.ResultJSON), &view.Result); err != nil {
		return nil, err
	}
	return view, nil
}

func (s *Service) AdminApproveArkAssets(actor *model.User, ids []string) (*AdminArkApprovalBatchView, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	ids, err := arkReviewIDs(ids)
	if err != nil {
		return nil, err
	}
	setting, err := s.arkCredentialSetting()
	if err != nil {
		return nil, err
	}
	batch, err := newArkPortraitUploadBatch(actor.ID, model.ArkUploadReviewBatch, ids, setting)
	if err != nil {
		return nil, err
	}
	if err := s.repo.CreateArkPortraitApprovalBatch(batch); err != nil {
		return nil, err
	}
	return arkApprovalBatchView(batch)
}

func newArkPortraitUploadBatch(actorID, kind string, ids []string, setting arkPrivateAssetSettingValue) (*model.ArkPortraitApprovalBatch, error) {
	raw, err := json.Marshal(ids)
	if err != nil {
		return nil, err
	}
	return &model.ArkPortraitApprovalBatch{
		ID: newID(), RequestedBy: actorID, Kind: kind, ArkScope: arkAssetCredentialScope(setting), Status: model.TaskStatusQueued,
		AssetIDsJSON: string(raw), ResultJSON: `{"succeeded":[],"failed":[]}`,
	}, nil
}

func (s *Service) enqueueArkPortraitAsset(asset *model.ArkPortraitAsset, setting arkPrivateAssetSettingValue) error {
	batch, err := newArkPortraitUploadBatch(asset.UserID, model.ArkUploadPortrait, []string{asset.ID}, setting)
	if err != nil {
		return err
	}
	asset.Status, asset.ApprovalBatchID = arkPortraitAssetQueued, batch.ID
	return s.repo.CreateArkPortraitAssetUpload(asset, batch)
}

func (s *Service) AdminArkApprovalBatches(actor *model.User) ([]AdminArkApprovalBatchView, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	batches, err := s.repo.ArkPortraitApprovalBatchesForAdmin(actor.ID, 20)
	if err != nil {
		return nil, err
	}
	views := make([]AdminArkApprovalBatchView, 0, len(batches))
	for _, batch := range batches {
		view, err := arkApprovalBatchView(&batch)
		if err != nil {
			return nil, err
		}
		views = append(views, *view)
	}
	return views, nil
}

func (s *Service) AdminArkApprovalBatch(actor *model.User, id string) (*AdminArkApprovalBatchView, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	batch, err := s.repo.ArkPortraitApprovalBatchForAdmin(actor.ID, id)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, NotFound("方舟审批批次不存在")
	}
	if err != nil {
		return nil, err
	}
	return arkApprovalBatchView(batch)
}

func (s *Service) startArkPortraitApprovalWorker() {
	s.runWorkerLoop(func(ctx context.Context) {
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		for ctx.Err() == nil {
			worked, err := s.processNextArkPortraitApproval(ctx)
			if err != nil {
				slog.Warn("ark upload worker failed", "error", err)
			} else if worked {
				continue
			}
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	})
}

func (s *Service) processNextArkPortraitApproval(ctx context.Context) (bool, error) {
	batch, err := s.repo.ClaimArkPortraitApprovalBatch(s.workerID+":ark-approval:"+newID(), providerHTTPTimeout+time.Minute)
	if err != nil || batch == nil {
		return false, err
	}
	actor, err := s.repo.User(batch.RequestedBy)
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return true, err
	}
	ctx, cancel := context.WithTimeout(ctx, providerHTTPTimeout+30*time.Second)
	defer cancel()
	ctx = context.WithValue(ctx, providerUploadSchedulerKey{}, true)
	if batch.Kind == model.ArkUploadResourceSync {
		return true, s.processArkResourceSync(ctx, batch, actor)
	}
	view, err := arkApprovalBatchView(batch)
	if err != nil {
		return true, err
	}
	result := &view.Result
	index := len(result.Succeeded) + len(result.Failed)
	if index >= len(view.AssetIDs) {
		return true, errors.New("方舟审批批次的待处理条目缺失")
	}
	assetID := view.AssetIDs[index]
	outcome, err := s.processArkPortraitUploadItem(ctx, batch, assetID, actor)
	if err != nil {
		return true, err
	}
	batch.NextAttemptAt = nil
	if errors.Is(outcome.failure, errArkApprovalPermission) {
		batch.Status, batch.Error = model.TaskStatusFailed, errArkApprovalPermission.Error()
		return true, s.repo.SaveArkPortraitApprovalBatchProgress(batch)
	}
	if outcome.delay > 0 {
		next := time.Now().Add(outcome.delay)
		batch.Status, batch.NextAttemptAt = model.TaskStatusQueued, &next
		return true, s.repo.SaveArkPortraitApprovalBatchProgress(batch)
	}
	if outcome.failure != nil {
		result.Failed = append(result.Failed, AdminArkReviewFailed{ID: assetID, Error: safeArkPortraitError(outcome.failure)})
	} else {
		result.Succeeded = append(result.Succeeded, assetID)
	}
	encoded, err := json.Marshal(result)
	if err != nil {
		return true, err
	}
	batch.ResultJSON, batch.UploadRejections = string(encoded), 0
	done := index+1 == len(view.AssetIDs)
	if done {
		batch.Status = model.TaskStatusSucceeded
	}
	return true, s.repo.SaveArkPortraitApprovalBatchProgress(batch)
}

type arkApprovalItemOutcome struct {
	delay   time.Duration
	failure error
}

var errArkApprovalPermission = errors.New("提交人已无审核权限")
var errArkUploadScopeChanged = errors.New("排队期间方舟素材库的账号或项目配置已变更，请重新提交")

func (s *Service) processArkPortraitUploadItem(ctx context.Context, batch *model.ArkPortraitApprovalBatch, id string, actor *model.User) (arkApprovalItemOutcome, error) {
	review := batch.Kind == model.ArkUploadReviewBatch
	expectedStatus := arkPortraitAssetQueued
	if review {
		expectedStatus = arkPortraitAssetPendingReview
	}
	asset, err := s.repo.ArkPortraitAsset(id)
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return arkApprovalItemOutcome{}, err
	}
	if asset != nil && asset.ApprovalBatchID == batch.ID {
		if asset.ArkAssetID != "" {
			return arkApprovalItemOutcome{}, nil
		}
		if asset.Status == arkPortraitAssetSubmitting {
			// The previous worker crossed the send boundary before losing its lease.
			return s.finishArkPortraitUploadUnknown(asset, batch, nil)
		}
		if asset.Status == arkPortraitAssetFailed {
			return arkApprovalItemOutcome{failure: errors.New(asset.Error)}, nil
		}
		if !review && asset.Status == arkPortraitAssetPendingReview {
			return arkApprovalItemOutcome{}, nil
		}
	}
	activeActor := actor != nil && actor.Status == model.UserStatusActive
	admin := activeActor && s.RequireAdmin(actor) == nil
	if review && !admin {
		return arkApprovalItemOutcome{failure: errArkApprovalPermission}, nil
	}
	if asset == nil {
		return arkApprovalItemOutcome{failure: errors.New("素材已删除或不存在")}, nil
	}
	if asset.Status != expectedStatus || (!review && (asset.ApprovalBatchID != batch.ID || asset.UserID != batch.RequestedBy)) {
		return arkApprovalItemOutcome{failure: errors.New("该素材已处理，请刷新列表")}, nil
	}
	fail := func(reason error) (arkApprovalItemOutcome, error) {
		return s.failArkPortraitUpload(asset, batch, expectedStatus, reason)
	}
	if !activeActor {
		return fail(errors.New("上传者已无权提交素材"))
	}
	setting, err := s.arkCredentialSetting()
	if err != nil {
		return fail(err)
	}
	if arkAssetCredentialScope(setting) != batch.ArkScope {
		return fail(errArkUploadScopeChanged)
	}
	group, err := s.adminArkGroup(asset.GroupID)
	if err != nil {
		return fail(err)
	}
	if !review && ((group.Scope == arkGroupScopePlatform && !admin) ||
		(group.Scope == arkGroupScopeUser && group.UserID != actor.ID)) {
		return fail(errors.New("上传者已无权向该素材组提交素材"))
	}
	if !arkPortraitGroupAvailable(*group, setting) || arkGroupExpired(*group, time.Now()) {
		return fail(errors.New("方舟素材组已不可用或授权已过期"))
	}
	resource, err := s.arkPortraitImageResource(asset.UserID, asset.ResourceID)
	if err != nil {
		return fail(err)
	}
	if asset.LibraryAssetID != "" {
		if err := s.validateArkLibrarySubmissionSource(asset.UserID, asset.LibraryAssetID, asset.ResourceID); err != nil {
			return fail(err)
		}
	}
	if !review && group.Scope == arkGroupScopeUser && setting.reviewRequired(group.Kind) {
		asset.Status = arkPortraitAssetPendingReview
		return arkApprovalItemOutcome{}, s.finishArkPortraitUpload(asset, batch, expectedStatus, nil)
	}

	claimed := false
	var claimErr error
	response, sent, uploadErr := s.sendArkAsset(ctx, setting, resource, map[string]interface{}{
		"GroupId": group.GroupID, "AssetType": asset.AssetType, "Name": asset.Name, "ProjectName": group.ProjectName,
	}, func() error {
		asset.Status, asset.ApprovalBatchID = arkPortraitAssetSubmitting, batch.ID
		if review {
			now := time.Now()
			asset.Error, asset.ReviewedBy, asset.ReviewedAt = "", batch.RequestedBy, &now
		}
		claimed, claimErr = s.repo.UpdateArkPortraitAssetForUpload(asset, batch, expectedStatus, nil)
		if claimErr != nil {
			return claimErr
		}
		if !claimed {
			return errors.New("该素材已处理或删除，请刷新列表")
		}
		return nil
	})
	if !claimed {
		if claimErr != nil {
			return arkApprovalItemOutcome{}, claimErr
		}
		if ctx.Err() != nil {
			return arkApprovalItemOutcome{delay: time.Second}, nil
		}
		if asset.Status == arkPortraitAssetSubmitting {
			// The claim lost to a rejection or deletion.
			return arkApprovalItemOutcome{failure: uploadErr}, nil
		}
		return fail(uploadErr)
	}
	if uploadErr != nil {
		var limited arkPrivateAssetRateLimitError
		switch {
		case !sent:
			delay := providerUploadDelay(uploadErr)
			if delay == 0 && ctx.Err() != nil {
				delay = time.Second
			}
			if delay > 0 {
				return arkApprovalItemOutcome{delay: delay}, s.releaseArkPortraitUpload(asset, batch, expectedStatus)
			}
			return s.failArkPortraitUpload(asset, batch, arkPortraitAssetSubmitting, uploadErr)
		case errors.As(uploadErr, &limited):
			batch.UploadRejections++
			delay, err := s.pauseAfterArkUploadRejection(context.WithoutCancel(ctx), limited, batch.UploadRejections)
			if err == nil && batch.UploadRejections < arkPrivateAssetWriteAttempts {
				return arkApprovalItemOutcome{delay: delay}, s.releaseArkPortraitUpload(asset, batch, expectedStatus)
			}
			return s.failArkPortraitUpload(asset, batch, arkPortraitAssetSubmitting, errors.Join(uploadErr, err))
		case arkAssetRequestRejected(uploadErr):
			return s.failArkPortraitUpload(asset, batch, arkPortraitAssetSubmitting, uploadErr)
		default:
			return s.finishArkPortraitUploadUnknown(asset, batch, uploadErr)
		}
	}
	assetID := arkPrivateAssetResponseField(response, "Id", "AssetId", "ID")
	if !strings.HasPrefix(assetID, "asset-") {
		return s.finishArkPortraitUploadUnknown(asset, batch, errors.New("方舟未返回有效的素材 ID"))
	}
	asset.ArkAssetID, asset.Status = assetID, arkPortraitAssetProcessing
	var audit *model.AdminAuditEvent
	if review {
		audit, err = newAdminAuditEvent(actor, "ark_asset.approve", "ark_portrait_asset", asset.ID, "通过方舟素材上传",
			map[string]string{"batchId": batch.ID, "arkAssetId": assetID})
		if err != nil {
			return arkApprovalItemOutcome{}, err
		}
	}
	return arkApprovalItemOutcome{}, s.finishArkPortraitUpload(asset, batch, arkPortraitAssetSubmitting, audit)
}

func (s *Service) releaseArkPortraitUpload(asset *model.ArkPortraitAsset, batch *model.ArkPortraitApprovalBatch, status string) error {
	asset.Status = status
	if status == arkPortraitAssetPendingReview {
		asset.ApprovalBatchID, asset.ReviewedBy, asset.ReviewedAt = "", "", nil
	}
	return s.finishArkPortraitUpload(asset, batch, arkPortraitAssetSubmitting, nil)
}

func (s *Service) failArkPortraitUpload(asset *model.ArkPortraitAsset, batch *model.ArkPortraitApprovalBatch, expectedStatus string, reason error) (arkApprovalItemOutcome, error) {
	outcome := arkApprovalItemOutcome{failure: reason}
	if batch.Kind == model.ArkUploadReviewBatch {
		if expectedStatus == arkPortraitAssetSubmitting {
			return outcome, s.releaseArkPortraitUpload(asset, batch, arkPortraitAssetPendingReview)
		}
		return outcome, nil
	}
	asset.Status, asset.Error = arkPortraitAssetFailed, safeArkPortraitError(reason)
	return outcome, s.finishArkPortraitUpload(asset, batch, expectedStatus, nil)
}

func (s *Service) finishArkPortraitUploadUnknown(asset *model.ArkPortraitAsset, batch *model.ArkPortraitApprovalBatch, reason error) (arkApprovalItemOutcome, error) {
	message := "方舟提交结果未确认，请在方舟素材库核对"
	if reason != nil {
		message += "：" + safeArkPortraitError(reason)
	}
	asset.Status, asset.Error = arkPortraitAssetFailed, truncateRunes(message, 1000)
	return arkApprovalItemOutcome{failure: errors.New(asset.Error)}, s.finishArkPortraitUpload(asset, batch, arkPortraitAssetSubmitting, nil)
}

func (s *Service) finishArkPortraitUpload(asset *model.ArkPortraitAsset, batch *model.ArkPortraitApprovalBatch, expectedStatus string, audit *model.AdminAuditEvent) error {
	changed, err := s.repo.UpdateArkPortraitAssetForUpload(asset, batch, expectedStatus, audit)
	if err != nil {
		return err
	}
	if !changed {
		return fmt.Errorf("保存方舟素材 %s 的上传状态：%w", asset.ID, repository.ErrTaskStateConflict)
	}
	return nil
}
