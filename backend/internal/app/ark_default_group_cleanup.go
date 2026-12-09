package app

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"
)

const arkDefaultGroupCleanupInterval = time.Minute

var (
	errArkDefaultGroupCleanupSettingChanged   = errors.New("方舟默认素材组清理配置已变更")
	errArkDefaultGroupCleanupThresholdReached = errors.New("方舟项目素材数已达到清理阈值")
)

func (s *Service) startArkDefaultGroupCleanupWorker() {
	s.runWorkerLoop(func(ctx context.Context) {
		ticker := time.NewTicker(arkDefaultGroupCleanupInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if err := s.cleanupArkDefaultGroup(ctx); err != nil && ctx.Err() == nil {
					slog.Warn("ark default group cleanup stopped", "error", safeArkPortraitError(err))
				}
			}
		}
	})
}

func (s *Service) cleanupArkDefaultGroup(ctx context.Context) error {
	_, setting, err := s.readArkPrivateAssetSetting()
	if err != nil || setting.DefaultGroupCleanupThreshold <= 0 || setting.DefaultGroupID == "" {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, arkDefaultGroupDeleteTimeout)
	defer cancel()
	release, acquired, err := s.coordinator.Acquire(ctx, arkDefaultGroupDeleteLock, 1, arkDefaultGroupDeleteLockTTL)
	if err != nil || !acquired {
		return err
	}
	defer release()

	// A second worker can acquire the lock after the first pass finishes. Share
	// the interval too, so it does not act on a count that still reflects that pass.
	allowed, err := s.coordinator.Allow(ctx, arkDefaultGroupDeleteLock+":scheduled", 1, arkDefaultGroupCleanupInterval)
	if err != nil || !allowed {
		return err
	}
	_, setting, err = s.readArkPrivateAssetSetting()
	if err != nil || setting.DefaultGroupCleanupThreshold <= 0 || setting.DefaultGroupID == "" {
		return err
	}
	total, err := arkProjectAssetCount(ctx, setting)
	if err != nil || total <= setting.DefaultGroupCleanupThreshold {
		return err
	}
	return s.cleanupArkDefaultGroupPages(ctx, setting, total-setting.DefaultGroupCleanupThreshold)
}

func (s *Service) cleanupArkDefaultGroupPages(ctx context.Context, setting arkPrivateAssetSettingValue, remaining int) error {
	query := ArkDefaultGroupAssetsQuery{Cursor: true, PageSize: 100, oldestFirst: true}
	var previous time.Time
	seenIDs := make(map[string]struct{})
	seenTokens := make(map[string]struct{})
	for {
		page, err := listArkDefaultGroupAssets(ctx, setting, query)
		if err != nil {
			return err
		}
		if _, repeated := seenTokens[page.NextToken]; page.NextToken != "" && (repeated || len(page.Items) == 0) {
			return errors.New("方舟素材列表分页异常")
		}
		for _, asset := range page.Items {
			created, err := time.Parse(time.RFC3339Nano, asset.CreatedAt)
			if err != nil || created.IsZero() || created.Before(previous) {
				return fmt.Errorf("方舟素材 %s 缺少有效的创建时间或排序异常", asset.ID)
			}
			if _, duplicate := seenIDs[asset.ID]; duplicate {
				return fmt.Errorf("方舟素材列表重复返回素材 %s", asset.ID)
			}
			previous = created
			seenIDs[asset.ID] = struct{}{}
		}
		stop, err := s.deleteArkDefaultGroupExcess(ctx, setting, page.Items, remaining)
		if stop || err != nil || page.NextToken == "" {
			return err
		}
		seenTokens[page.NextToken] = struct{}{}
		query.NextToken = page.NextToken
	}
}

func (s *Service) deleteArkDefaultGroupExcess(ctx context.Context, setting arkPrivateAssetSettingValue, candidates []ArkDefaultGroupAsset, remaining int) (bool, error) {
	checkTotal := func() error {
		total, err := arkProjectAssetCount(ctx, setting)
		if err != nil {
			return err
		}
		remaining = min(remaining, total-setting.DefaultGroupCleanupThreshold)
		if remaining <= 0 {
			return errArkDefaultGroupCleanupThresholdReached
		}
		return nil
	}
	changed := false
	for _, candidate := range candidates {
		err := s.deleteArkDefaultGroupAsset(ctx, nil, setting, candidate.ID, checkTotal)
		var protected arkDefaultGroupAssetProtectedError
		if errors.As(err, &protected) {
			continue
		}
		if errors.Is(err, errArkDefaultGroupCleanupSettingChanged) || errors.Is(err, errArkDefaultGroupCleanupThresholdReached) {
			return true, nil
		}
		if err != nil {
			return true, fmt.Errorf("清理方舟素材 %s 失败：%w", candidate.ID, err)
		}
		changed = true
		remaining--
		if remaining == 0 {
			return true, nil
		}
		if err := sleepContext(ctx, arkDefaultGroupDeleteInterval); err != nil {
			return true, err
		}
	}
	// Re-list from the beginning on the next tick after changing the set. A
	// cursor produced before deletion may skip entries in the updated list.
	return changed, nil
}

func (s *Service) confirmArkDefaultGroupCleanupSetting(setting arkPrivateAssetSettingValue) error {
	_, current, err := s.readArkPrivateAssetSetting()
	if err != nil {
		return err
	}
	if current.DefaultGroupCleanupThreshold != setting.DefaultGroupCleanupThreshold || current.DefaultGroupID != setting.DefaultGroupID ||
		arkAssetCredentialScope(current) != arkAssetCredentialScope(setting) || current.AccessKeySecret != setting.AccessKeySecret {
		return errArkDefaultGroupCleanupSettingChanged
	}
	return nil
}
