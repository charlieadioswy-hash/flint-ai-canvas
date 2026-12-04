package app

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/platform"
)

func TestArkUploadQuotaIsCheckedAfterClaim(t *testing.T) {
	s, _, fake := arkPortraitTestService(t)
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin}
	if _, err := s.ResetRuntimePolicySetting(admin); err != nil {
		t.Fatal(err)
	}
	setting, err := s.arkCredentialSetting()
	if err != nil {
		t.Fatal(err)
	}
	resource, err := s.Resource("user", "portrait-res")
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.WithValue(t.Context(), providerUploadSchedulerKey{}, true)
	send := func(claim func() error) (bool, error) {
		_, sent, err := s.sendArkAsset(ctx, setting, resource, map[string]any{
			"ProjectName": setting.ProjectName, "GroupId": "group-test", "AssetType": "Image",
		}, claim)
		return sent, err
	}
	waitingForClaim, finishClaim := make(chan struct{}), make(chan struct{})
	result := make(chan error, 1)
	go func() {
		sent, err := send(func() error {
			close(waitingForClaim)
			<-finishClaim
			return nil
		})
		if sent {
			err = errors.New("the first request took a stale permit before its claim")
		}
		result <- err
	}()
	select {
	case <-waitingForClaim:
	case err := <-result:
		t.Fatalf("first request never reached its claim: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("first request did not reach its claim")
	}
	sent, err := send(func() error { return nil })
	close(finishClaim)
	if !sent || err != nil {
		t.Fatalf("second request should take the first available slot: %v, %v", sent, err)
	}
	if err := <-result; providerUploadDelay(err) <= 0 {
		t.Fatalf("delayed claimant should yield after the second request sent: %v", err)
	}
	fake.mu.Lock()
	defer fake.mu.Unlock()
	if fake.assetSeq != 1 {
		t.Fatalf("sent %d uploads, want 1", fake.assetSeq)
	}
}

func TestArkManualSyncDeduplicatesAndPinsCredentialScope(t *testing.T) {
	s, db, fake := arkPortraitTestService(t, func(setting *arkPrivateAssetSettingValue) {
		setting.Enabled, setting.DefaultGroupID = true, "group-video"
	})
	user := &model.User{ID: "user"}
	first, err := s.SyncResourceToArkPrivateAsset(user, "portrait-res")
	if err != nil || first.Status != arkPrivateAssetStatusQueued {
		t.Fatalf("first sync did not queue: %+v, %v", first, err)
	}
	second, err := s.SyncResourceToArkPrivateAsset(user, "portrait-res")
	if err != nil || second.ID != first.ID {
		t.Fatalf("active sync was not deduplicated: %+v, %v", second, err)
	}
	if _, err := s.ArkResourceSync(&model.User{ID: "other"}, first.ResourceID, first.ID); err == nil {
		t.Fatal("another user could read the sync job")
	}
	if err := s.platformDomain().PauseProviderUploads(t.Context(), platform.ArkUploadPlatform, time.Minute); err != nil {
		t.Fatal(err)
	}
	if worked, err := s.processNextArkPortraitApproval(t.Context()); err != nil || !worked {
		t.Fatalf("initial sync claim: %v, %v", worked, err)
	}
	stored, err := s.repo.ArkResourceSyncForUser(user.ID, first.ResourceID, first.ID)
	if err != nil || stored.NextAttemptAt == nil || stored.LeaseOwner != "" {
		t.Fatalf("sync did not persist the wait: %+v, %v", stored, err)
	}
	record, setting, err := s.readArkPrivateAssetSetting()
	if err != nil {
		t.Fatal(err)
	}
	setting.AccessKeyID = "other-account"
	saveArkTestSetting(t, s, record, setting)
	if err := db.Model(stored).Update("next_attempt_at", time.Now().Add(-time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	restarted := &Service{repo: s.repo, dataDir: s.dataDir, workerID: "sync-resumed", coordinator: platform.NewCoordinatorWithRedis(nil, "ark-sync")}
	if worked, err := restarted.processNextArkPortraitApproval(t.Context()); err != nil || !worked {
		t.Fatalf("restarted sync: %v, %v", worked, err)
	}
	failed, err := restarted.ArkResourceSync(user, first.ResourceID, first.ID)
	if err != nil || failed.Status != arkPrivateAssetStatusFail || failed.Error != errArkUploadScopeChanged.Error() {
		t.Fatalf("sync should report credential scope change: %+v, %v", failed, err)
	}
	fake.mu.Lock()
	defer fake.mu.Unlock()
	if fake.assetSeq != 0 {
		t.Fatalf("old sync sent an upload to the new account: %v", fake.actions)
	}
}

func TestArkManualSyncSeparatesBindingsAfterCredentialChange(t *testing.T) {
	s, db, fake := arkPortraitTestService(t, func(setting *arkPrivateAssetSettingValue) {
		setting.Enabled, setting.DefaultGroupID = true, "group-old-account"
	})
	fake.setAssetStatus("Active")
	user := &model.User{ID: "user"}
	oldBinding := model.ArkPrivateAssetBinding{
		ID: "old-account-binding", UserID: user.ID, ResourceID: "portrait-res", ProjectName: "portrait-project",
		ArkScope: model.ArkAssetCredentialScope(arkSiteVolcengine, "cn-beijing", "portrait-project", "ak"),
		Status:   arkPrivateAssetStatusLive, AssetGroupID: "group-old-account", ArkAssetID: "asset-old-account",
	}
	if err := db.Create(&oldBinding).Error; err != nil {
		t.Fatal(err)
	}
	sync := func() {
		t.Helper()
		queued, err := s.SyncResourceToArkPrivateAsset(user, oldBinding.ResourceID)
		if err != nil {
			t.Fatal(err)
		}
		if worked, err := s.processNextArkPortraitApproval(t.Context()); err != nil || !worked {
			t.Fatalf("process sync: %v, %v", worked, err)
		}
		result, err := s.ArkResourceSync(user, queued.ResourceID, queued.ID)
		if err != nil || result.Status != arkPrivateAssetStatusLive {
			t.Fatalf("sync did not complete: %+v, %v", result, err)
		}
	}
	sync()
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin}
	saved, err := s.UpdateArkPrivateAssetSetting(admin, ArkPrivateAssetSettingRequest{
		Enabled: true, Site: arkSiteVolcengine, Region: "cn-beijing", ProjectName: oldBinding.ProjectName,
		AccessKeyID: "new-ak", AccessKeySecret: "new-sk",
	})
	if err != nil || saved.DefaultGroupID != "" {
		t.Fatalf("credential change did not clear the old default group: %+v, %v", saved, err)
	}
	sync()
	scope := model.ArkAssetCredentialScope(saved.Site, saved.Region, saved.ProjectName, saved.AccessKeyID)
	binding, err := s.repo.ArkPrivateAssetBinding(oldBinding.ResourceID, oldBinding.ProjectName, scope)
	if err != nil || binding.ArkAssetID == "" || binding.ArkAssetID == oldBinding.ArkAssetID || binding.AssetGroupID != "group-aigc-1" {
		t.Fatalf("new account binding: %+v, %v", binding, err)
	}
	stored, err := s.repo.ArkPrivateAssetBinding(oldBinding.ResourceID, oldBinding.ProjectName, oldBinding.ArkScope)
	if err != nil || stored.ArkAssetID != oldBinding.ArkAssetID || stored.AssetGroupID != oldBinding.AssetGroupID {
		t.Fatalf("old account binding was overwritten: %+v, %v", stored, err)
	}
	fake.mu.Lock()
	defer fake.mu.Unlock()
	if fake.assetSeq != 1 || fake.groupSeq != 1 || fake.bodies[1]["GroupId"] != binding.AssetGroupID {
		t.Fatalf("expected one upload to the newly created default group, got %v", fake.actions)
	}
}

func TestArkAuditWaitPersistsPerSyncAndHonorsRetryAfter(t *testing.T) {
	s, db, fake := arkPortraitTestService(t, func(setting *arkPrivateAssetSettingValue) {
		setting.Enabled, setting.DefaultGroupID = true, "group-video"
	})
	binding := &model.ArkPrivateAssetBinding{
		ID: "old-binding", UserID: "user", ResourceID: "portrait-res", ProjectName: "portrait-project",
		ArkScope: model.ArkAssetCredentialScope(arkSiteVolcengine, "cn-beijing", "portrait-project", "ak"),
		Status:   arkPrivateAssetStatusWait, AssetGroupID: "group-video", ArkAssetID: "asset-previously-uploaded",
		UpdatedAt: time.Now().Add(-time.Hour),
	}
	if err := db.Create(binding).Error; err != nil {
		t.Fatal(err)
	}
	fake.mu.Lock()
	fake.assetReadRetryAfter = "45"
	fake.mu.Unlock()
	user := &model.User{ID: "user"}
	sync, err := s.SyncResourceToArkPrivateAsset(user, binding.ResourceID)
	if err != nil {
		t.Fatal(err)
	}
	process := func(service *Service) {
		t.Helper()
		if worked, err := service.processNextArkPortraitApproval(t.Context()); err != nil || !worked {
			t.Fatalf("process sync: %v, %v", worked, err)
		}
	}
	now := time.Now().Truncate(time.Microsecond)
	if claimed, err := s.repo.ClaimArkPrivateAssetAudit(binding, now, now.Add(time.Minute)); err != nil || !claimed {
		t.Fatalf("claim in-flight audit: %v, %v", claimed, err)
	}
	process(s)
	fake.mu.Lock()
	readsWhileLeased := len(fake.actions)
	fake.mu.Unlock()
	if readsWhileLeased != 0 {
		t.Fatalf("sync polled while a different caller held the audit lease: %d calls", readsWhileLeased)
	}
	if err := db.Model(binding).Update("audit_lease_until", nil).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.ArkPortraitApprovalBatch{}).Where("id = ?", sync.ID).Update("next_attempt_at", now).Error; err != nil {
		t.Fatal(err)
	}
	process(s)
	restarted := &Service{repo: s.repo, dataDir: s.dataDir, workerID: "audit-resumed", coordinator: platform.NewCoordinatorWithRedis(nil, "ark-audit")}
	job, err := restarted.repo.ArkResourceSyncForUser(user.ID, binding.ResourceID, sync.ID)
	if err != nil || job.AuditStartedAt == nil || job.NextAttemptAt == nil || time.Until(*job.NextAttemptAt) < 40*time.Second {
		t.Fatalf("old binding did not start a fresh wait honoring Retry-After: %+v, %v", job, err)
	}
	waiting, err := restarted.ArkResourceSync(user, binding.ResourceID, job.ID)
	if err != nil || waiting.Status != arkPrivateAssetStatusWait {
		t.Fatalf("sync did not report the audit wait: %+v, %v", waiting, err)
	}
	if err := db.Model(job).Update("next_attempt_at", time.Now().Add(-time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	process(restarted)
	fake.mu.Lock()
	reads := len(fake.actions)
	fake.assetReadRetryAfter, fake.assetStatus = "", "Active"
	fake.mu.Unlock()
	if reads != 1 {
		t.Fatalf("workers repeated GetAsset during the shared backoff: %d calls", reads)
	}
	expired := time.Now().Add(-arkPrivateAssetPollLimit - time.Second)
	if err := db.Model(job).Updates(map[string]any{"audit_started_at": expired, "next_attempt_at": expired}).Error; err != nil {
		t.Fatal(err)
	}
	process(restarted)
	failed, err := restarted.ArkResourceSync(user, binding.ResourceID, job.ID)
	if err != nil || failed.Status != arkPrivateAssetStatusFail || !strings.Contains(failed.Error, "审核超时") {
		t.Fatalf("expired sync did not keep its deadline: %+v, %v", failed, err)
	}
	next, err := restarted.SyncResourceToArkPrivateAsset(user, binding.ResourceID)
	if err != nil || next.ID == job.ID {
		t.Fatalf("new sync did not get a new wait: %+v, %v", next, err)
	}
	if err := db.Model(binding).Update("audit_next_poll_at", expired).Error; err != nil {
		t.Fatal(err)
	}
	process(restarted)
	active, err := restarted.ArkResourceSync(user, binding.ResourceID, next.ID)
	if err != nil || active.Status != arkPrivateAssetStatusLive {
		t.Fatalf("fresh sync did not pick up the audited asset: %+v, %v", active, err)
	}
}

func TestArkDefaultGroupCreationAndOperatorRecovery(t *testing.T) {
	for _, scenario := range []string{"first upload", "unconfirmed group"} {
		t.Run(scenario, func(t *testing.T) {
			s, _, fake := arkPortraitTestService(t, func(setting *arkPrivateAssetSettingValue) {
				setting.Enabled = true
				if scenario == "unconfirmed group" {
					started := time.Now().Add(-providerHTTPTimeout - time.Second)
					setting.DefaultGroupCreationStartedAt = &started
				}
			})
			fake.setAssetStatus("Active")
			user := &model.User{ID: "user"}
			sync := func() *ArkPrivateAssetSyncResult {
				t.Helper()
				job, err := s.SyncResourceToArkPrivateAsset(user, "portrait-res")
				if err != nil {
					t.Fatal(err)
				}
				if worked, err := s.processNextArkPortraitApproval(t.Context()); err != nil || !worked {
					t.Fatalf("process sync: %v, %v", worked, err)
				}
				result, err := s.ArkResourceSync(user, job.ResourceID, job.ID)
				if err != nil {
					t.Fatal(err)
				}
				return result
			}
			wantGroups, wantGroup := 1, "group-aigc-1"
			result := sync()
			if scenario == "unconfirmed group" {
				if result.Status != arkPrivateAssetStatusFail || !strings.Contains(result.Error, "已核对的默认素材组 ID") {
					t.Fatalf("uncertain default group did not explain recovery: %+v", result)
				}
				wantGroups, wantGroup = 0, "group-confirmed"
				_, current, err := s.readArkPrivateAssetSetting()
				if err != nil {
					t.Fatal(err)
				}
				admin := &model.User{ID: "admin", Role: model.UserRoleAdmin}
				if _, err := s.UpdateArkPrivateAssetSetting(admin, ArkPrivateAssetSettingRequest{
					Enabled: true, Site: current.Site, Region: current.Region, ProjectName: current.ProjectName,
					AccessKeyID: current.AccessKeyID, DefaultGroupID: &wantGroup,
				}); err != nil {
					t.Fatal(err)
				}
				result = sync()
			}
			_, saved, err := s.readArkPrivateAssetSetting()
			if err != nil || result.Status != arkPrivateAssetStatusLive || saved.DefaultGroupID != wantGroup || saved.DefaultGroupCreationStartedAt != nil {
				t.Fatalf("default group was not resolved: %+v, group=%q, err=%v", result, saved.DefaultGroupID, err)
			}
			fake.mu.Lock()
			defer fake.mu.Unlock()
			if fake.groupSeq != wantGroups || fake.assetSeq != 1 {
				t.Fatalf("unexpected Ark write count: %v", fake.actions)
			}
		})
	}
}

func TestArkBindingRecoversSavedDefaultGroupWithoutRepeatingCreates(t *testing.T) {
	for _, status := range []string{arkPrivateAssetStatusGroup, arkPrivateAssetStatusNew} {
		t.Run(status, func(t *testing.T) {
			s, db, fake := arkPortraitTestService(t, func(setting *arkPrivateAssetSettingValue) {
				setting.Enabled, setting.DefaultGroupID = true, "group-saved"
			})
			fake.setAssetStatus("Active")
			if err := db.Create(&model.ArkPrivateAssetBinding{
				ID: "recovery-binding", UserID: "user", ResourceID: "portrait-res", ProjectName: "portrait-project",
				ArkScope: model.ArkAssetCredentialScope(arkSiteVolcengine, "cn-beijing", "portrait-project", "ak"),
				Status:   status, UpdatedAt: time.Now().Add(-time.Hour),
			}).Error; err != nil {
				t.Fatal(err)
			}
			user := &model.User{ID: "user"}
			sync, err := s.SyncResourceToArkPrivateAsset(user, "portrait-res")
			if err != nil {
				t.Fatal(err)
			}
			if worked, err := s.processNextArkPortraitApproval(t.Context()); err != nil || !worked {
				t.Fatalf("process recovery sync: %v, %v", worked, err)
			}
			sync, err = s.ArkResourceSync(user, sync.ResourceID, sync.ID)
			fake.mu.Lock()
			defer fake.mu.Unlock()
			if status == arkPrivateAssetStatusGroup {
				if err != nil || sync.Status != arkPrivateAssetStatusLive || fake.groupSeq != 0 || fake.assetSeq != 1 {
					t.Fatalf("confirmed group did not resume upload: %+v, %v, Ark calls %v", sync, err, fake.actions)
				}
			} else if err != nil || sync.Status != arkPrivateAssetStatusFail || fake.assetSeq != 0 {
				t.Fatalf("ambiguous asset write must remain fenced: %+v, %v, Ark calls %v", sync, err, fake.actions)
			}
		})
	}
}
