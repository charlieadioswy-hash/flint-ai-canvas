package app

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type arkDefaultGroupAssetProtectedError struct{ error }

func (e arkDefaultGroupAssetProtectedError) Unwrap() error { return e.error }

func (s *Service) acquireArkAssetBindingWrite(ctx context.Context, scope, resourceID string) (func(), bool, error) {
	return s.coordinator.Acquire(ctx, "ark-asset-binding:"+scope+":"+resourceID, 1, arkDefaultGroupDeleteLockTTL)
}

func (s *Service) deleteArkDefaultGroupAssetBinding(ctx context.Context, actor *model.User, setting arkPrivateAssetSettingValue, assetID string, beforeInvalidate, deleteRemote func() error) error {
	repo := s.repo.WithContext(ctx)
	scope := arkAssetCredentialScope(setting)
	var resourceIDs []string
	if deleteRemote != nil {
		if err := guardRegisteredArkAssetDeletion(repo, assetID); err != nil {
			return err
		}
		var err error
		resourceIDs, err = repo.ArkDefaultGroupAssetResourceIDs(setting.ProjectName, scope, setting.DefaultGroupID, assetID)
		if err != nil {
			return err
		}
		if err := guardActiveArkAssetDeletion(repo, scope, assetID, resourceIDs); err != nil {
			return err
		}
		if beforeInvalidate != nil {
			if err := beforeInvalidate(); err != nil {
				return err
			}
		}
		// Keep the original resource's binding slot free until deletion or rollback completes.
		for _, resourceID := range resourceIDs {
			release, acquired, err := s.acquireArkAssetBindingWrite(ctx, scope, resourceID)
			if err != nil {
				return err
			}
			if !acquired {
				return arkDefaultGroupAssetProtectedError{NewAppError(http.StatusConflict, "素材绑定正在更新，请稍后重试")}
			}
			defer release()
		}
	}

	// Invalidate the cached ID before the remote write. A lost response or a concurrent delete may already have removed it.
	deleted, err := repo.DeleteArkDefaultGroupAssetBindings(setting.ProjectName, scope, setting.DefaultGroupID, assetID)
	if err != nil {
		return err
	}
	if deleteRemote != nil {
		// Cover executions admitted during the first check before they could observe the invalidation.
		if len(deleted) > 0 {
			resourceIDs = resourceIDs[:0]
			for _, binding := range deleted {
				resourceIDs = append(resourceIDs, binding.ResourceID)
			}
		}
		err = guardActiveArkAssetDeletion(repo, scope, assetID, resourceIDs)
		if err == nil && actor == nil {
			err = s.confirmArkDefaultGroupCleanupSetting(setting)
		}
		if err == nil {
			err = ctx.Err()
		}
		if err == nil {
			err = deleteRemote()
			if err != nil && !arkAssetRequestRejected(err) {
				return err // The delete may have succeeded, so the old ID must stay invalidated.
			}
		}
		if err != nil {
			if len(deleted) > 0 {
				if restoreErr := s.restoreArkDefaultGroupAssetBindings(ctx, deleted); restoreErr != nil {
					return fmt.Errorf("恢复方舟素材绑定失败：%w", errors.Join(err, restoreErr))
				}
			}
			return err
		}
	} else if len(deleted) == 0 {
		return nil
	}

	cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	actorID, action, summary := "", "ark_default_group_asset.auto_delete", "自动清理默认可信素材组素材"
	if actor != nil {
		actorID, action, summary = actor.ID, "ark_default_group_asset.delete", "删除默认可信素材组素材"
	}
	event, err := newAuditEvent(actorID, action, "ark_private_asset", assetID, summary, map[string]string{
		"groupId": setting.DefaultGroupID, "projectName": setting.ProjectName,
	})
	if err != nil {
		return err
	}
	if err := s.repo.WithContext(cleanupCtx).AppendAdminAudit(event); err != nil {
		return fmt.Errorf("方舟素材已移除，记录管理员操作失败：%w", err)
	}
	return nil
}

func (s *Service) restoreArkDefaultGroupAssetBindings(ctx context.Context, bindings []model.ArkPrivateAssetBinding) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	return s.repo.WithContext(ctx).Transaction(func(repo *repository.Repository) error {
		for idx := range bindings {
			created, err := repo.CreateArkPrivateAssetBinding(&bindings[idx])
			if err != nil {
				return err
			}
			if !created {
				return repository.ErrTaskStateConflict
			}
		}
		return nil
	})
}

func guardRegisteredArkAssetDeletion(repo *repository.Repository, assetID string) error {
	registered, err := repo.ArkPortraitAssetAccessRows([]string{assetID})
	if err != nil {
		return err
	}
	if len(registered) > 0 {
		return arkDefaultGroupAssetProtectedError{NewAppError(http.StatusConflict, "此素材已在人像或版权 IP 素材组登记，请从对应素材组管理")}
	}
	if id, err := repo.ArkAssetLibraryReference(assetID); err != nil {
		return err
	} else if id != "" {
		return arkDefaultGroupAssetProtectedError{NewAppError(http.StatusConflict, "素材库正在引用此方舟素材（素材 ID "+id+"），请先解除引用")}
	}
	return nil
}

func guardActiveArkAssetDeletion(repo *repository.Repository, scope, assetID string, resourceIDs []string) error {
	if id, err := repo.ActiveArkAssetTask(assetID, resourceIDs); err != nil {
		return err
	} else if id != "" {
		return arkDefaultGroupAssetProtectedError{NewAppError(http.StatusConflict, "生成任务正在使用此素材（任务 ID "+id+"），请等待任务结束")}
	}
	if syncing, err := repo.HasActiveArkResourceSync(scope, resourceIDs); err != nil {
		return err
	} else if syncing {
		return arkDefaultGroupAssetProtectedError{NewAppError(http.StatusConflict, "素材正在同步方舟，请在同步结束后重试")}
	}
	return nil
}
