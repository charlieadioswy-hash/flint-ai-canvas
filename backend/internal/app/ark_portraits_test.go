package app

import (
	"bytes"
	"context"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"gorm.io/gorm"

	"yingce/backend/internal/model"
	"yingce/backend/internal/platform"
)

type fakeArkPortraitControlPlane struct {
	mu                   sync.Mutex
	callbackURL          string
	actions              []string
	bodies               []map[string]any
	assetStatus          string
	assetReadRetryAfter  string
	assetWriteRetryAfter string
	groupSeq             int
	assetSeq             int
}

func (f *fakeArkPortraitControlPlane) handler(t *testing.T) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("decode body: %v", err)
		}
		action := r.URL.Query().Get("Action")
		f.mu.Lock()
		f.actions = append(f.actions, action)
		f.bodies = append(f.bodies, body)
		status := f.assetStatus
		readRetryAfter, writeRetryAfter := f.assetReadRetryAfter, f.assetWriteRetryAfter
		f.mu.Unlock()
		if body["ProjectName"] != "portrait-project" {
			t.Errorf("%s ProjectName = %v", action, body["ProjectName"])
		}
		w.Header().Set("Content-Type", "application/json")
		switch action {
		case "CreateVisualValidateSession":
			f.mu.Lock()
			f.callbackURL, _ = body["CallbackURL"].(string)
			f.mu.Unlock()
			_, _ = w.Write([]byte(`{"Result":{"BytedToken":"byted-token-1","H5Link":"https://h5.example.test/authorization?pl=abc&lng=zh"}}`))
		case "GetVisualValidateResult":
			if body["BytedToken"] != "byted-token-1" {
				t.Errorf("BytedToken = %v", body["BytedToken"])
			}
			_, _ = w.Write([]byte(`{"Result":{"GroupId":"group-20261104-abcde"}}`))
		case "CreateAssetGroup":
			if body["GroupType"] != "AIGC" {
				t.Errorf("CreateAssetGroup GroupType = %v", body["GroupType"])
			}
			f.mu.Lock()
			f.groupSeq++
			id := f.groupSeq
			f.mu.Unlock()
			_, _ = w.Write([]byte(`{"Result":{"Id":"group-aigc-` + string(rune('0'+id)) + `"}}`))
		case "CreateAsset":
			if !strings.HasPrefix(body["GroupId"].(string), "group-") || body["AssetType"] != "Image" || !strings.HasPrefix(body["URL"].(string), "https://") {
				t.Errorf("CreateAsset body = %#v", body)
			}
			if writeRetryAfter != "" {
				w.Header().Set("Retry-After", writeRetryAfter)
				w.WriteHeader(http.StatusTooManyRequests)
				return
			}
			f.mu.Lock()
			f.assetSeq++
			id := f.assetSeq
			f.mu.Unlock()
			_, _ = w.Write([]byte(`{"Result":{"Id":"asset-2026110` + string(rune('0'+id)) + `-portrait"}}`))
		case "GetAsset":
			if readRetryAfter != "" {
				w.Header().Set("Retry-After", readRetryAfter)
				w.WriteHeader(http.StatusTooManyRequests)
				return
			}
			_, _ = w.Write([]byte(`{"Result":{"Status":"` + status + `"}}`))
		case "DeleteAsset", "DeleteAssetGroup":
			_, _ = w.Write([]byte(`{"Result":{}}`))
		default:
			t.Errorf("unexpected action %s", action)
			w.WriteHeader(http.StatusBadRequest)
		}
	}
}

func (f *fakeArkPortraitControlPlane) state(t *testing.T) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	parsed, err := url.Parse(f.callbackURL)
	if err != nil || !strings.HasPrefix(parsed.Path, "/api/ark-portraits/callback/") || parsed.RawQuery != "" {
		t.Fatalf("callback URL = %q", f.callbackURL)
	}
	return strings.TrimPrefix(parsed.Path, "/api/ark-portraits/callback/")
}

func (f *fakeArkPortraitControlPlane) setAssetStatus(status string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.assetStatus = status
}

func testPNG(t *testing.T, width, height int) []byte {
	t.Helper()
	canvas := image.NewRGBA(image.Rect(0, 0, width, height))
	canvas.Set(0, 0, color.RGBA{R: 255, A: 255})
	var buffer bytes.Buffer
	if err := png.Encode(&buffer, canvas); err != nil {
		t.Fatal(err)
	}
	return buffer.Bytes()
}

func arkPortraitTestService(t *testing.T, mutate ...func(*arkPrivateAssetSettingValue)) (*Service, *gorm.DB, *fakeArkPortraitControlPlane) {
	t.Helper()
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	t.Setenv("CANVAS_PUBLIC_BASE_URL", "https://canvas.example.test")
	s, db, _, _ := creationTestService(t)
	s.coordinator = platform.NewCoordinatorWithRedis(nil, "ark-test")
	s.platform = platform.New(s.repo, s.coordinator, platformHost{svc: s})
	// Most tests exercise the portrait lifecycle without waiting for production pacing.
	policy := defaultRuntimePolicy()
	policy.Request.ArkUploadPerMinute = 6_000
	if _, err := s.UpdateRuntimePolicySetting(&model.User{ID: "admin", Role: model.UserRoleAdmin}, policy); err != nil {
		t.Fatal(err)
	}
	fake := &fakeArkPortraitControlPlane{assetStatus: "Processing"}
	server := httptest.NewServer(fake.handler(t))
	t.Cleanup(server.Close)
	previous := arkPrivateAssetAPIBaseURLOverride
	arkPrivateAssetAPIBaseURLOverride = server.URL
	t.Cleanup(func() { arkPrivateAssetAPIBaseURLOverride = previous })

	setting := defaultArkPrivateAssetSetting()
	setting.RealEnabled, setting.VirtualEnabled = true, true
	setting.Site, setting.Region, setting.ProjectName = arkSiteVolcengine, "cn-beijing", "portrait-project"
	setting.AccessKeyID, setting.AccessKeySecret, setting.CallbackBaseURL = "ak", "sk", "https://canvas.example.test"
	for _, apply := range mutate {
		apply(&setting)
	}
	saveArkTestSetting(t, s, nil, setting)
	if err := os.MkdirAll(filepath.Join(s.dataDir, "resources"), 0o700); err != nil {
		t.Fatal(err)
	}
	picture := testPNG(t, 400, 500)
	if err := os.WriteFile(filepath.Join(s.dataDir, "resources", "portrait.png"), picture, 0o600); err != nil {
		t.Fatal(err)
	}
	for _, row := range []any{
		&model.User{ID: "other", Username: "other", Role: model.UserRoleUser, Status: model.UserStatusActive},
		&model.User{ID: "admin", Username: "admin", Role: model.UserRoleAdmin, Status: model.UserStatusActive},
		&model.Resource{ID: "portrait-res", UserID: "user", Kind: "image", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "portrait.png", MimeType: "image/png", Size: int64(len(picture)), Width: 400, Height: 500},
		&model.Resource{ID: "other-res", UserID: "other", Kind: "image", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "portrait.png", MimeType: "image/png", Size: int64(len(picture)), Width: 400, Height: 500},
		&model.Resource{ID: "admin-res", UserID: "admin", Kind: "image", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "portrait.png", MimeType: "image/png", Size: int64(len(picture)), Width: 400, Height: 500},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	return s, db, fake
}

func saveArkTestSetting(t *testing.T, s *Service, current *model.SystemSetting, value arkPrivateAssetSettingValue) {
	t.Helper()
	next := model.SystemSetting{Key: arkPrivateAssetSettingKey}
	if current != nil {
		next = *current
	}
	if changed, err := s.saveArkPrivateAssetSettingIfCurrent(&next, value, current); err != nil || !changed {
		t.Fatalf("save Ark test configuration: %v, %v", changed, err)
	}
}

func TestArkVideoAndPortraitUploadsShareQueue(t *testing.T) {
	s, db, fake := arkPortraitTestService(t, func(setting *arkPrivateAssetSettingValue) {
		setting.Enabled = true
		setting.DefaultGroupID = "group-video"
		setting.VirtualReviewRequired = false
	})
	if _, err := s.ResetRuntimePolicySetting(&model.User{ID: "admin", Role: model.UserRoleAdmin}); err != nil {
		t.Fatal(err)
	}
	fake.setAssetStatus("Active")
	if err := db.Create(&model.ArkPrivateAssetBinding{
		ID: "failed-binding", UserID: "user", ResourceID: "portrait-res", ProjectName: "portrait-project", AssetGroupID: "group-video",
		ArkScope: model.ArkAssetCredentialScope(arkSiteVolcengine, "cn-beijing", "portrait-project", "ak"),
		Status:   arkPrivateAssetStatusFail, Error: "上传方舟可信素材失败：方舟素材库上传限流，请稍后重试",
	}).Error; err != nil {
		t.Fatal(err)
	}
	input := canvasGenerationInput{
		Mode:            "video",
		Config:          providerConfig{InterfaceType: string(model.ChannelInterfaceVolcengineArkVideo)},
		ReferenceImages: []providerMedia{{StorageKey: "resource:portrait-res"}},
	}
	if err := s.prepareArkPrivateAssetReferences(t.Context(), "user", &input); err != nil {
		t.Fatal(err)
	}
	if url := input.ReferenceImages[0].URL; !strings.HasPrefix(url, "asset://asset-") {
		t.Fatalf("prepared video reference = %q", url)
	}
	user := &model.User{ID: "other", Role: model.UserRoleUser}
	group, err := s.CreateArkVirtualGroup(t.Context(), user, ArkGroupInput{Name: "排队人像"})
	if err != nil {
		t.Fatal(err)
	}
	asset, err := s.CreateArkPortraitAsset(t.Context(), user, group.ID, ArkAssetUploadInput{ResourceID: "other-res"})
	if err != nil || asset.Status != arkPortraitAssetQueued {
		t.Fatalf("portrait upload was not queued: %+v, %v", asset, err)
	}
	if worked, err := s.processNextArkPortraitApproval(t.Context()); err != nil || !worked {
		t.Fatalf("process queued portrait: %v, %v", worked, err)
	}
	saved, err := s.repo.ArkPortraitAsset(asset.ID)
	if err != nil || saved.Status != arkPortraitAssetQueued || saved.ArkAssetID != "" {
		t.Fatalf("queued portrait did not yield: %+v, %v", saved, err)
	}
	fake.mu.Lock()
	defer fake.mu.Unlock()
	if fake.assetSeq != 1 {
		t.Fatalf("queued portrait unexpectedly reached Ark: %v", fake.actions)
	}
}

func TestArkApprovalBatchRespectsRejectionAndDeletionWhileQueued(t *testing.T) {
	s, db, fake := arkPortraitTestService(t, func(setting *arkPrivateAssetSettingValue) {
		setting.VirtualReviewRequired = true
	})
	ctx := t.Context()
	user := &model.User{ID: "user", Role: model.UserRoleUser}
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin}
	group, err := s.CreateArkVirtualGroup(ctx, user, ArkGroupInput{Name: "待审核组"})
	if err != nil {
		t.Fatal(err)
	}
	var ids []string
	for _, name := range []string{"待驳回", "待删除", "批准"} {
		asset, err := s.CreateArkPortraitAsset(ctx, user, group.ID, ArkAssetUploadInput{ResourceID: "portrait-res", Name: name})
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, asset.ID)
	}
	if err := s.platformDomain().PauseProviderUploads(ctx, platform.ArkUploadPlatform, time.Minute); err != nil {
		t.Fatal(err)
	}
	batch, err := s.AdminApproveArkAssets(admin, ids)
	if err != nil {
		t.Fatal(err)
	}
	if worked, err := s.processNextArkPortraitApproval(ctx); err != nil || !worked {
		t.Fatalf("defer batch: %v, %v", worked, err)
	}
	saved, err := s.repo.ArkPortraitApprovalBatchForAdmin(admin.ID, batch.ID)
	if err != nil || saved.Status != model.TaskStatusQueued || saved.NextAttemptAt == nil || saved.LeaseOwner != "" || saved.LeaseExpiresAt != nil {
		t.Fatalf("deferred batch = %+v, %v", saved, err)
	}
	if worked, err := s.processNextArkPortraitApproval(ctx); err != nil || worked {
		t.Fatalf("batch reclaimed before due: %v, %v", worked, err)
	}
	if result, err := s.AdminRejectArkAssets(admin, ids[:1], "审核驳回"); err != nil || len(result.Succeeded) != 1 {
		t.Fatalf("reject queued asset: %+v, %v", result, err)
	}
	if err := s.DeleteArkPortraitAsset(ctx, user, ids[1]); err != nil {
		t.Fatal(err)
	}
	if err := db.Model(saved).Update("next_attempt_at", time.Now().Add(-time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	// Resume the durable batch after the queue is ready on another worker.
	restarted := &Service{repo: s.repo, dataDir: s.dataDir, workerID: "next-worker"}
	restarted.coordinator = platform.NewCoordinatorWithRedis(nil, "ark-test-resumed")
	for range ids {
		if worked, err := restarted.processNextArkPortraitApproval(ctx); err != nil || !worked {
			t.Fatalf("resume batch: %v, %v", worked, err)
		}
	}
	batches, err := restarted.AdminArkApprovalBatches(admin)
	if err != nil || len(batches) != 1 {
		t.Fatalf("approval batches = %+v, %v", batches, err)
	}
	result := batches[0].Result
	if batches[0].Status != model.TaskStatusSucceeded || len(result.Succeeded) != 1 || result.Succeeded[0] != ids[2] || len(result.Failed) != 2 || result.Failed[0].ID != ids[0] || result.Failed[1].ID != ids[1] {
		t.Fatalf("approval batch = %+v", batches[0])
	}
	if asset, err := s.repo.ArkPortraitAsset(ids[0]); err != nil || asset.Status != arkPortraitAssetRejected || asset.ArkAssetID != "" {
		t.Fatalf("rejected asset = %+v, %v", asset, err)
	}
	if _, err := s.repo.ArkPortraitAsset(ids[1]); err != gorm.ErrRecordNotFound {
		t.Fatalf("deleted asset lookup = %v", err)
	}
	fake.mu.Lock()
	defer fake.mu.Unlock()
	if fake.assetSeq != 1 {
		t.Fatalf("unexpected Ark uploads: %v", fake.actions)
	}
}

func TestArkApprovalBatchRecoversInterruptedSubmissionAfterAccessRevoked(t *testing.T) {
	s, db, fake := arkPortraitTestService(t)
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin}
	interrupted := model.ArkPortraitAsset{ID: "interrupted", Status: arkPortraitAssetPendingReview}
	waiting := model.ArkPortraitAsset{ID: "waiting", Status: arkPortraitAssetPendingReview}
	for _, asset := range []*model.ArkPortraitAsset{&interrupted, &waiting} {
		if err := s.repo.CreateArkPortraitAsset(asset); err != nil {
			t.Fatal(err)
		}
	}
	batch, err := s.AdminApproveArkAssets(admin, []string{interrupted.ID, waiting.ID})
	if err != nil {
		t.Fatal(err)
	}
	claim, err := s.repo.ClaimArkPortraitApprovalBatch("interrupted-worker", time.Minute)
	if err != nil || claim == nil {
		t.Fatalf("claim batch: %+v, %v", claim, err)
	}
	interrupted.Status, interrupted.ApprovalBatchID = arkPortraitAssetSubmitting, batch.ID
	if claimed, err := s.repo.UpdateArkPortraitAssetForUpload(&interrupted, claim, arkPortraitAssetPendingReview, nil); err != nil || !claimed {
		t.Fatalf("claim asset: %v, %v", claimed, err)
	}
	if err := db.Model(claim).Update("lease_expires_at", time.Now().Add(-time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(admin).Update("role", model.UserRoleUser).Error; err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if worked, err := s.processNextArkPortraitApproval(t.Context()); err != nil || !worked {
			t.Fatalf("resume interrupted approval: %v, %v", worked, err)
		}
	}
	stored, err := s.repo.ArkPortraitApprovalBatchForAdmin(admin.ID, batch.ID)
	if err != nil || stored.Status != model.TaskStatusFailed || stored.Error != errArkApprovalPermission.Error() {
		t.Fatalf("revoked approval = %+v, %v", stored, err)
	}
	view, err := arkApprovalBatchView(stored)
	if err != nil || len(view.Result.Failed) != 1 || view.Result.Failed[0].ID != interrupted.ID || !strings.Contains(view.Result.Failed[0].Error, "提交结果未确认") {
		t.Fatalf("interrupted approval result = %+v, %v", view, err)
	}
	if asset, err := s.repo.ArkPortraitAsset(interrupted.ID); err != nil || asset.Status != arkPortraitAssetFailed {
		t.Fatalf("interrupted asset = %+v, %v", asset, err)
	}
	if asset, err := s.repo.ArkPortraitAsset(waiting.ID); err != nil || asset.Status != arkPortraitAssetPendingReview {
		t.Fatalf("waiting asset = %+v, %v", asset, err)
	}
	fake.mu.Lock()
	defer fake.mu.Unlock()
	if fake.assetSeq != 0 {
		t.Fatalf("unexpected Ark uploads: %v", fake.actions)
	}
}

func TestArkApprovalAuditSurvivesBatchLeaseRecovery(t *testing.T) {
	s, db, fake := arkPortraitTestService(t)
	admin, err := s.repo.User("admin")
	if err != nil {
		t.Fatal(err)
	}
	user := &model.User{ID: "user"}
	group, err := s.CreateArkVirtualGroup(t.Context(), user, ArkGroupInput{Name: "审核组"})
	if err != nil {
		t.Fatal(err)
	}
	asset, err := s.CreateArkPortraitAsset(t.Context(), user, group.ID, ArkAssetUploadInput{ResourceID: "portrait-res"})
	if err != nil || asset.Status != arkPortraitAssetPendingReview {
		t.Fatalf("create pending portrait: %+v, %v", asset, err)
	}
	batch, err := s.AdminApproveArkAssets(admin, []string{asset.ID})
	if err != nil {
		t.Fatal(err)
	}
	claim, err := s.repo.ClaimArkPortraitApprovalBatch("interrupted-after-audit", time.Minute)
	if err != nil || claim == nil || claim.ID != batch.ID {
		t.Fatalf("claim approval: %+v, %v", claim, err)
	}
	outcome, err := s.processArkPortraitUploadItem(t.Context(), claim, asset.ID, admin)
	if err != nil || outcome.failure != nil || outcome.delay > 0 {
		t.Fatalf("approve asset: %+v, %v", outcome, err)
	}
	auditCount := func() int64 {
		t.Helper()
		var count int64
		if err := db.Model(&model.AdminAuditEvent{}).Where("action = ? AND target_id = ?", "ark_asset.approve", asset.ID).Count(&count).Error; err != nil {
			t.Fatal(err)
		}
		return count
	}
	if got := auditCount(); got != 1 {
		t.Fatalf("found %d approval events before batch progress was written", got)
	}
	if err := db.Model(claim).Update("lease_expires_at", time.Now().Add(-time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	saved, err := s.repo.ArkPortraitAsset(asset.ID)
	if err != nil {
		t.Fatal(err)
	}
	saved.Status = arkPortraitAssetFailed
	if changed, err := s.repo.UpdateArkPortraitAssetForUpload(saved, claim, arkPortraitAssetProcessing, nil); err != nil || changed {
		t.Fatalf("expired claim overwrote portrait completion: %v, %v", changed, err)
	}
	if worked, err := s.processNextArkPortraitApproval(t.Context()); err != nil || !worked {
		t.Fatalf("reclaim approval: %v, %v", worked, err)
	}
	finished, err := s.AdminArkApprovalBatch(admin, batch.ID)
	if err != nil || finished.Status != model.TaskStatusSucceeded || len(finished.Result.Succeeded) != 1 || auditCount() != 1 {
		t.Fatalf("approval recovery duplicated or lost the result: %+v, %v", finished, err)
	}
	fake.mu.Lock()
	defer fake.mu.Unlock()
	if fake.assetSeq != 1 {
		t.Fatalf("approval recovery repeated the upload: %v", fake.actions)
	}
}

func TestArkQueuedPortraitFollowsCurrentReviewPolicy(t *testing.T) {
	s, _, fake := arkPortraitTestService(t, func(setting *arkPrivateAssetSettingValue) {
		setting.VirtualReviewRequired = false
	})
	user := &model.User{ID: "user"}
	group, err := s.CreateArkVirtualGroup(t.Context(), user, ArkGroupInput{Name: "待启用审核"})
	if err != nil {
		t.Fatal(err)
	}
	asset, err := s.CreateArkPortraitAsset(t.Context(), user, group.ID, ArkAssetUploadInput{ResourceID: "portrait-res"})
	if err != nil || asset.Status != arkPortraitAssetQueued {
		t.Fatalf("queue portrait: %+v, %v", asset, err)
	}
	record, setting, err := s.readArkPrivateAssetSetting()
	if err != nil {
		t.Fatal(err)
	}
	setting.VirtualReviewRequired = true
	saveArkTestSetting(t, s, record, setting)
	if worked, err := s.processNextArkPortraitApproval(t.Context()); err != nil || !worked {
		t.Fatalf("process queued portrait: %v, %v", worked, err)
	}
	saved, err := s.repo.ArkPortraitAsset(asset.ID)
	if err != nil || saved.Status != arkPortraitAssetPendingReview || saved.ArkAssetID != "" {
		t.Fatalf("queued portrait did not follow new review policy: %+v, %v", saved, err)
	}
	fake.mu.Lock()
	defer fake.mu.Unlock()
	if fake.assetSeq != 0 {
		t.Fatalf("portrait bypassed platform review: %v", fake.actions)
	}
}

func TestArkPortraitUploadPersistsQuotaRejectionsAcrossClaims(t *testing.T) {
	s, db, fake := arkPortraitTestService(t, func(setting *arkPrivateAssetSettingValue) {
		setting.VirtualReviewRequired = false
	})
	user := &model.User{ID: "user"}
	group, err := s.CreateArkVirtualGroup(t.Context(), user, ArkGroupInput{Name: "限流重试"})
	if err != nil {
		t.Fatal(err)
	}
	asset, err := s.CreateArkPortraitAsset(t.Context(), user, group.ID, ArkAssetUploadInput{ResourceID: "portrait-res"})
	if err != nil {
		t.Fatal(err)
	}
	fake.mu.Lock()
	fake.assetWriteRetryAfter = "45"
	fake.mu.Unlock()
	for attempt := 1; attempt <= arkPrivateAssetWriteAttempts; attempt++ {
		worker := &Service{repo: s.repo, dataDir: s.dataDir, workerID: newID(), coordinator: platform.NewCoordinatorWithRedis(nil, "ark-429")}
		if worked, err := worker.processNextArkPortraitApproval(t.Context()); err != nil || !worked {
			t.Fatalf("process retry %d: %v, %v", attempt, worked, err)
		}
		delay, err := worker.platformDomain().TryProviderUpload(t.Context(), platform.ArkUploadPlatform)
		if err != nil || delay < 40*time.Second {
			t.Fatalf("retry %d did not pause the shared upload queue: %v, %v", attempt, delay, err)
		}
		saved, err := s.repo.ArkPortraitAsset(asset.ID)
		if err != nil {
			t.Fatal(err)
		}
		if attempt == arkPrivateAssetWriteAttempts {
			if saved.Status != arkPortraitAssetFailed || !strings.Contains(saved.Error, "限流") {
				t.Fatalf("exhausted retries were not visible on the portrait: %+v", saved)
			}
			break
		}
		var job model.ArkPortraitApprovalBatch
		if err := db.First(&job, "id = ?", saved.ApprovalBatchID).Error; err != nil || job.UploadRejections != attempt ||
			job.NextAttemptAt == nil || time.Until(*job.NextAttemptAt) < 40*time.Second || saved.Status != arkPortraitAssetQueued {
			t.Fatalf("upload did not persist retry %d: %+v, %+v, %v", attempt, saved, job, err)
		}
		if err := db.Model(&job).Update("next_attempt_at", time.Now().Add(-time.Second)).Error; err != nil {
			t.Fatal(err)
		}
	}
	fake.mu.Lock()
	defer fake.mu.Unlock()
	if len(fake.actions) != 1+arkPrivateAssetWriteAttempts || fake.assetSeq != 0 {
		t.Fatalf("unexpected Ark calls: %v", fake.actions)
	}
}

func arkTestBalance(t *testing.T, db *gorm.DB, userID string) model.CreditAccount {
	t.Helper()
	var account model.CreditAccount
	if err := db.First(&account, "user_id = ?", userID).Error; err != nil {
		t.Fatal(err)
	}
	return account
}

func arkTestReference(id string) *canvasGenerationInput {
	return &canvasGenerationInput{Mode: "video", ReferenceImages: []providerMedia{{URL: "asset://" + id}}}
}

func TestArkRealGroupChargesOnVerificationReviewsUploadsAndCertifiesLibrary(t *testing.T) {
	s, db, fake := arkPortraitTestService(t, func(value *arkPrivateAssetSettingValue) {
		value.BillingEnabled, value.RealGroupPriceMicrocredits = true, 5*CreditScale
	})
	ctx := context.Background()
	user := &model.User{ID: "user", Role: model.UserRoleUser}
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin}
	if err := db.Model(&model.CreditAccount{}).Where("user_id = ?", "user").Update("available_microcredits", 8*CreditScale).Error; err != nil {
		t.Fatal(err)
	}

	session, err := s.CreateArkPortraitSession(ctx, user, "演员甲", "en-US")
	if err != nil {
		t.Fatal(err)
	}
	link, _ := url.Parse(session.H5Link)
	if session.Status != arkPortraitSessionPending || session.ReservedMicrocredits != 5*CreditScale || link.Query().Get("lng") != "en" || link.Query().Get("pl") != "abc" {
		t.Fatalf("session = %#v", session)
	}
	if account := arkTestBalance(t, db, "user"); account.AvailableMicrocredits != 3*CreditScale || account.ReservedMicrocredits != 5*CreditScale {
		t.Fatalf("reserved account = %#v", account)
	}
	if _, err := s.CreateArkPortraitSession(ctx, user, "演员乙", "zh"); err == nil || !strings.Contains(err.Error(), "积分不足") {
		t.Fatalf("second session with insufficient credits = %v", err)
	}

	state := fake.state(t)
	if got := s.HandleArkPortraitCallback(ctx, state, url.Values{"resultCode": {"10000"}, "bytedToken": {"forged"}}); got != "/ark-portrait/result?status=invalid" {
		t.Fatalf("forged token redirect = %q", got)
	}
	if got := s.HandleArkPortraitCallback(ctx, state, url.Values{"resultCode": {"10000"}, "bytedToken": {"byted-token-1"}}); got != "/ark-portrait/result?status=verified" {
		t.Fatalf("callback redirect = %q", got)
	}
	if got := s.HandleArkPortraitCallback(ctx, state, url.Values{"resultCode": {"10000"}}); got != "/ark-portrait/result?status=verified" {
		t.Fatalf("replayed callback redirect = %q", got)
	}
	if account := arkTestBalance(t, db, "user"); account.AvailableMicrocredits != 3*CreditScale || account.ReservedMicrocredits != 0 {
		t.Fatalf("settled account = %#v", account)
	}
	var consume model.CreditLedgerEntry
	if err := db.Where("user_id = ? AND type = ?", "user", model.CreditLedgerConsume).First(&consume).Error; err != nil || consume.Scene != model.BillingSceneArkAssetGroup || consume.Note != "真人人像 · 演员甲" || consume.AmountMicrocredits != -5*CreditScale {
		t.Fatalf("consume entry = %#v, %v", consume, err)
	}

	overview, err := s.ArkPortraitOverview(ctx, user)
	if err != nil {
		t.Fatal(err)
	}
	if !overview.Enabled || overview.Usage.Real != 1 || len(overview.Groups) != 1 {
		t.Fatalf("overview = %#v", overview)
	}
	group := overview.Groups[0]
	if group.GroupID != "group-20261104-abcde" || group.Kind != arkGroupKindReal || !group.Owned || !group.Available || group.ExpiresAt == nil || group.ExpiryStatus != "valid" {
		t.Fatalf("group = %#v", group)
	}
	if other, err := s.ArkPortraitOverview(ctx, &model.User{ID: "other"}); err != nil || len(other.Groups) != 0 {
		t.Fatalf("other user sees groups: %#v, %v", other, err)
	}

	if _, err := s.CreateArkPortraitAsset(ctx, &model.User{ID: "other"}, group.ID, ArkAssetUploadInput{ResourceID: "other-res"}); err == nil {
		t.Fatal("other user must not upload into someone else's group")
	}
	if _, err := s.CreateArkPortraitAsset(ctx, user, group.ID, ArkAssetUploadInput{ResourceID: "other-res"}); err == nil {
		t.Fatal("user must not upload another user's resource")
	}
	library := map[string]any{
		"id": "library-1", "kind": "image", "category": "character", "title": "正面照", "coverUrl": "", "tags": []string{}, "createdAt": time.Now().UTC().Format(time.RFC3339Nano), "updatedAt": time.Now().UTC().Format(time.RFC3339Nano),
		"data": map[string]any{"dataUrl": "/api/resources/portrait-res/file", "storageKey": "resource:portrait-res", "width": 400, "height": 500, "bytes": 10, "mimeType": "image/png"},
	}
	payload, _ := json.Marshal(library)
	if err := db.Create(&model.Asset{ID: "library-1", UserID: "user", Kind: "image", Category: model.AssetCategoryCharacter, Status: model.AssetVersionStatusConfirmed, Title: "正面照", PayloadJSON: string(payload)}).Error; err != nil {
		t.Fatal(err)
	}
	asset, err := s.CreateArkPortraitAsset(ctx, user, group.ID, ArkAssetUploadInput{ResourceID: "portrait-res", Name: "正面照", LibraryAssetID: "library-1"})
	if err != nil {
		t.Fatal(err)
	}
	if asset.Status != arkPortraitAssetPendingReview || asset.ArkAssetID != "" {
		t.Fatalf("asset must wait for platform review: %#v", asset)
	}
	if _, err := s.CreateArkPortraitAsset(ctx, user, group.ID, ArkAssetUploadInput{ResourceID: "portrait-res", LibraryAssetID: "library-1"}); err == nil {
		t.Fatal("the same library asset must not be submitted twice")
	}
	if _, err := s.AdminApproveArkAssets(user, []string{asset.ID}); err == nil {
		t.Fatal("review is admin only")
	}
	queue, err := s.AdminArkReviewQueue(admin, "", 1, 20)
	if err != nil || queue.Total != 1 || queue.Items[0].Uploader == nil || queue.Items[0].Group == nil {
		t.Fatalf("review queue = %#v, %v", queue, err)
	}
	batch, err := s.AdminApproveArkAssets(admin, []string{asset.ID})
	if err != nil || batch.Status != model.TaskStatusQueued || len(batch.Result.Succeeded) != 0 {
		t.Fatalf("enqueue approval = %#v, %v", batch, err)
	}
	if worked, err := s.processNextArkPortraitApproval(ctx); err != nil || !worked {
		t.Fatalf("process approval = %v, %v", worked, err)
	}
	approved, err := s.AdminArkApprovalBatch(admin, batch.ID)
	if err != nil || approved.Status != model.TaskStatusSucceeded || len(approved.Result.Succeeded) != 1 || len(approved.Result.Failed) != 0 {
		t.Fatalf("approval result = %#v, %v", approved, err)
	}

	fake.setAssetStatus("Active")
	s.runArkPortraitMaintenance(ctx)
	var stored model.ArkPortraitAsset
	if err := db.First(&stored, "id = ?", asset.ID).Error; err != nil || stored.Status != arkPortraitAssetActive || stored.ArkAssetID == "" {
		t.Fatalf("stored asset = %#v, %v", stored, err)
	}
	var certified model.Asset
	if err := db.First(&certified, "id = ?", "library-1").Error; err != nil || certified.Category != model.AssetCategoryArk || !strings.Contains(certified.PayloadJSON, `"previousCategory":"character"`) || !strings.Contains(certified.PayloadJSON, stored.ArkAssetID) {
		t.Fatalf("library asset = %#v, %v", certified, err)
	}

	if err := s.validateArkPortraitReferences("user", arkTestReference(stored.ArkAssetID)); err != nil {
		t.Fatalf("owner reference rejected: %v", err)
	}
	if err := s.validateArkPortraitReferences("other", arkTestReference(stored.ArkAssetID)); err == nil {
		t.Fatal("other user must not reference someone else's portrait asset")
	}
	if err := s.validateArkPortraitReferences("other", arkTestReference("asset-public-avatar")); err != nil {
		t.Fatalf("unregistered asset IDs stay usable: %v", err)
	}
	if err := db.Model(&model.ArkPortraitGroup{}).Where("id = ?", group.ID).Update("expires_at", time.Now().Add(-time.Hour)).Error; err != nil {
		t.Fatal(err)
	}
	if err := s.validateArkPortraitReferences("user", arkTestReference(stored.ArkAssetID)); err == nil || !strings.Contains(err.Error(), "过期") {
		t.Fatalf("expired real group reference = %v", err)
	}

	if err := s.DeleteArkPortraitAsset(ctx, &model.User{ID: "other"}, asset.ID); err == nil {
		t.Fatal("other user must not delete the asset")
	}
	if err := s.DeleteArkGroup(ctx, user, group.ID); err != nil {
		t.Fatal(err)
	}
	if err := db.First(&certified, "id = ?", "library-1").Error; err != nil || certified.Category != model.AssetCategoryCharacter || strings.Contains(certified.PayloadJSON, "arkCertification") {
		t.Fatalf("library asset after group deletion = %#v, %v", certified, err)
	}
	if overview, err = s.ArkPortraitOverview(ctx, user); err != nil || len(overview.Groups) != 0 {
		t.Fatalf("group not removed: %#v, %v", overview, err)
	}
}

func TestArkPortraitSessionFailureExpiryAndCancelRefund(t *testing.T) {
	s, db, fake := arkPortraitTestService(t, func(value *arkPrivateAssetSettingValue) {
		value.BillingEnabled, value.RealGroupPriceMicrocredits = true, CreditScale
	})
	ctx := context.Background()
	user := &model.User{ID: "user", Role: model.UserRoleUser}
	if err := db.Model(&model.CreditAccount{}).Where("user_id = ?", "user").Update("available_microcredits", 3*CreditScale).Error; err != nil {
		t.Fatal(err)
	}

	failed, err := s.CreateArkPortraitSession(ctx, user, "演员乙", "zh-CN")
	if err != nil {
		t.Fatal(err)
	}
	if got := s.HandleArkPortraitCallback(ctx, fake.state(t), url.Values{"resultCode": {"20001"}, "algorithmBaseRespCode": {"5"}}); got != "/ark-portrait/result?status=failed" {
		t.Fatalf("failed redirect = %q", got)
	}
	view, err := s.CheckArkPortraitSession(ctx, user, failed.ID)
	if err != nil || view.Status != arkPortraitSessionFailed || !strings.Contains(view.Error, "20001") {
		t.Fatalf("failed session = %#v, %v", view, err)
	}

	cancelled, err := s.CreateArkPortraitSession(ctx, user, "演员丙", "zh-Hant")
	if err != nil {
		t.Fatal(err)
	}
	if link, _ := url.Parse(cancelled.H5Link); link.Query().Get("lng") != "zh-Hant" {
		t.Fatalf("h5 link = %q", cancelled.H5Link)
	}
	if _, err := s.CancelArkPortraitSession(&model.User{ID: "other"}, cancelled.ID); err == nil {
		t.Fatal("other user must not cancel the session")
	}
	if view, err := s.CancelArkPortraitSession(user, cancelled.ID); err != nil || view.Status != arkPortraitSessionCancelled {
		t.Fatalf("cancelled session = %#v, %v", view, err)
	}

	expiring, err := s.CreateArkPortraitSession(ctx, user, "演员丁", "zh")
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.ArkPortraitSession{}).Where("id = ?", expiring.ID).Update("expires_at", time.Now().Add(-time.Minute)).Error; err != nil {
		t.Fatal(err)
	}
	s.runArkPortraitMaintenance(ctx)
	if view, err := s.ArkPortraitSessionStatus(user, expiring.ID); err != nil || view.Status != arkPortraitSessionExpired {
		t.Fatalf("expired session = %#v, %v", view, err)
	}
	if account := arkTestBalance(t, db, "user"); account.AvailableMicrocredits != 3*CreditScale || account.ReservedMicrocredits != 0 {
		t.Fatalf("all failed sessions must be refunded: %#v", account)
	}
	var refunds int64
	if err := db.Model(&model.CreditLedgerEntry{}).Where("user_id = ? AND type = ? AND scene = ?", "user", model.CreditLedgerRefund, model.BillingSceneArkAssetGroup).Count(&refunds).Error; err != nil || refunds != 3 {
		t.Fatalf("refund entries = %d, %v", refunds, err)
	}

	pending, err := s.CreateArkPortraitSession(ctx, user, "演员戊", "zh")
	if err != nil {
		t.Fatal(err)
	}
	if view, err := s.CheckArkPortraitSession(ctx, user, pending.ID); err != nil || view.Status != arkPortraitSessionVerified || view.GroupID != "group-20261104-abcde" {
		t.Fatalf("polled session = %#v, %v", view, err)
	}
	if got := s.HandleArkPortraitCallback(ctx, "not-a-valid-state", url.Values{}); got != "/ark-portrait/result?status=invalid" {
		t.Fatalf("invalid state redirect = %q", got)
	}
}

func TestArkVirtualGroupRefundsWhenCreationFailsAndRespectsLimit(t *testing.T) {
	s, db, fake := arkPortraitTestService(t, func(value *arkPrivateAssetSettingValue) {
		value.BillingEnabled, value.VirtualGroupPriceMicrocredits, value.VirtualGroupLimit, value.VirtualReviewRequired = true, 2*CreditScale, 1, false
	})
	ctx := context.Background()
	user := &model.User{ID: "user", Role: model.UserRoleUser}
	if _, err := s.CreateArkVirtualGroup(ctx, user, ArkGroupInput{Name: "二次元少女"}); err == nil || !strings.Contains(err.Error(), "积分不足") {
		t.Fatalf("virtual group without credits = %v", err)
	}
	if err := db.Model(&model.CreditAccount{}).Where("user_id = ?", "user").Update("available_microcredits", 5*CreditScale).Error; err != nil {
		t.Fatal(err)
	}
	group, err := s.CreateArkVirtualGroup(ctx, user, ArkGroupInput{Name: "二次元少女", Description: "主角立绘"})
	if err != nil {
		t.Fatal(err)
	}
	if group.Kind != arkGroupKindVirtual || group.Source != arkGroupSourceCreated || group.ExpiresAt != nil || group.ExpiryStatus != "none" {
		t.Fatalf("virtual group = %#v", group)
	}
	if account := arkTestBalance(t, db, "user"); account.AvailableMicrocredits != 3*CreditScale || account.ReservedMicrocredits != 0 {
		t.Fatalf("virtual group charge = %#v", account)
	}
	if _, err := s.CreateArkVirtualGroup(ctx, user, ArkGroupInput{Name: "第二组"}); err == nil || !strings.Contains(err.Error(), "最多创建 1 个") {
		t.Fatalf("virtual group limit = %v", err)
	}
	asset, err := s.CreateArkPortraitAsset(ctx, user, group.ID, ArkAssetUploadInput{ResourceID: "portrait-res", Name: "立绘"})
	if err != nil || asset.Status != arkPortraitAssetQueued {
		t.Fatalf("review-free upload = %#v, %v", asset, err)
	}
	if worked, err := s.processNextArkPortraitApproval(ctx); err != nil || !worked {
		t.Fatalf("process review-free upload: %v, %v", worked, err)
	}
	fake.setAssetStatus("Active")
	refreshed, err := s.RefreshArkPortraitAsset(ctx, user, asset.ID)
	if err != nil || refreshed.Status != arkPortraitAssetActive || !refreshed.InLibrary || refreshed.LibraryAssetID != arkOwnLibraryAssetID(asset.ID) {
		t.Fatalf("refreshed asset = %#v, %v", refreshed, err)
	}
	var created model.Asset
	if err := db.First(&created, "id = ? AND user_id = ?", arkOwnLibraryAssetID(asset.ID), "user").Error; err != nil || created.Category != model.AssetCategoryArk || !strings.Contains(created.PayloadJSON, `"kind":"virtual"`) {
		t.Fatalf("auto library asset = %#v, %v", created, err)
	}
}

func TestArkPlatformGroupGrantsControlVisibilityAndReferences(t *testing.T) {
	s, _, fake := arkPortraitTestService(t)
	ctx := context.Background()
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin}
	user := &model.User{ID: "user", Role: model.UserRoleUser}
	other := &model.User{ID: "other", Role: model.UserRoleUser}
	if _, err := s.AdminCreateArkGroup(ctx, user, AdminArkGroupCreateRequest{Kind: arkGroupKindIP, Name: "影策猫"}); err == nil {
		t.Fatal("platform groups are admin only")
	}
	if _, err := s.AdminCreateArkGroup(ctx, admin, AdminArkGroupCreateRequest{Kind: arkGroupKindReal, Name: "签约演员"}); err == nil {
		t.Fatal("real platform groups need H5 verification or an existing group id")
	}
	group, err := s.AdminCreateArkGroup(ctx, admin, AdminArkGroupCreateRequest{Kind: arkGroupKindIP, Name: "影策猫", GrantUserIDs: []string{"user"}})
	if err != nil {
		t.Fatal(err)
	}
	if group.Scope != arkGroupScopePlatform || len(group.GrantUsers) != 1 || group.GrantUsers[0].ID != "user" {
		t.Fatalf("platform group = %#v", group)
	}
	asset, err := s.AdminCreateArkPortraitAsset(ctx, admin, group.ID, ArkAssetUploadInput{ResourceID: "admin-res", Name: "主形象"})
	if err != nil || asset.Status != arkPortraitAssetQueued {
		t.Fatalf("admin upload = %#v, %v", asset, err)
	}
	if worked, err := s.processNextArkPortraitApproval(ctx); err != nil || !worked {
		t.Fatalf("process admin upload: %v, %v", worked, err)
	}
	fake.setAssetStatus("Active")
	s.runArkPortraitMaintenance(ctx)

	overview, err := s.ArkPortraitOverview(ctx, user)
	if err != nil || len(overview.Groups) != 1 || overview.Groups[0].Owned || len(overview.Groups[0].Assets) != 1 || overview.Groups[0].Assets[0].InLibrary {
		t.Fatalf("granted overview = %#v, %v", overview, err)
	}
	if hidden, err := s.ArkPortraitOverview(ctx, other); err != nil || len(hidden.Groups) != 0 {
		t.Fatalf("ungranted user sees platform group: %#v, %v", hidden, err)
	}
	arkAssetID := overview.Groups[0].Assets[0].ArkAssetID
	if err := s.validateArkPortraitReferences("user", arkTestReference(arkAssetID)); err != nil {
		t.Fatalf("granted user reference rejected: %v", err)
	}
	if err := s.validateArkPortraitReferences("other", arkTestReference(arkAssetID)); err == nil {
		t.Fatal("ungranted user must not reference the platform asset")
	}
	if _, err := s.AddArkPortraitAssetToLibrary(other, asset.ID); err == nil {
		t.Fatal("ungranted user must not add the platform asset")
	}
	libraryID, err := s.AddArkPortraitAssetToLibrary(user, asset.ID)
	if err != nil || libraryID != arkSharedLibraryAssetID(asset.ID, "user") {
		t.Fatalf("add to library = %q, %v", libraryID, err)
	}
	copied, err := s.repo.AssetForUser("user", libraryID)
	if err != nil || copied.Category != model.AssetCategoryArk || strings.Contains(copied.PayloadJSON, "admin-res") {
		t.Fatalf("library copy must reference the user's own resource: %#v, %v", copied, err)
	}
	if again, err := s.AddArkPortraitAssetToLibrary(user, asset.ID); err != nil || again != libraryID {
		t.Fatalf("adding twice = %q, %v", again, err)
	}

	grantAll := true
	if _, err := s.AdminUpdateArkGroup(admin, group.ID, AdminArkGroupUpdateRequest{GrantAll: &grantAll, GrantUserIDs: &[]string{}}); err != nil {
		t.Fatal(err)
	}
	if err := s.validateArkPortraitReferences("other", arkTestReference(arkAssetID)); err != nil {
		t.Fatalf("grant-all reference rejected: %v", err)
	}
	if err := s.AdminDeleteArkGroup(ctx, admin, group.ID); err != nil {
		t.Fatal(err)
	}
	if copied, err = s.repo.AssetForUser("user", libraryID); err != nil || copied.Category == model.AssetCategoryArk {
		t.Fatalf("deleting the platform group must uncertify library copies: %#v, %v", copied, err)
	}
}

func TestArkPortraitDisabledOverview(t *testing.T) {
	s, _, _, _ := creationTestService(t)
	overview, err := s.ArkPortraitOverview(context.Background(), &model.User{ID: "user"})
	if err != nil || overview.Enabled || overview.Groups == nil {
		t.Fatalf("overview = %#v, %v", overview, err)
	}
	if _, err := s.CreateArkPortraitSession(context.Background(), &model.User{ID: "user"}, "演员", "zh"); err == nil {
		t.Fatal("unconfigured portrait library must reject new sessions")
	}
}

func TestArkPortraitH5LanguageMapping(t *testing.T) {
	for input, want := range map[string]string{"": "zh", "zh-CN": "zh", "zh-TW": "zh-Hant", "zh-Hant": "zh-Hant", "en": "en", "ja-JP": "en", "fr": "en"} {
		if got := arkPortraitH5Language(input); got != want {
			t.Fatalf("arkPortraitH5Language(%q) = %q, want %q", input, got, want)
		}
	}
	if _, err := arkPortraitH5Link("http://insecure.example/h5", "zh"); err == nil {
		t.Fatal("non-https h5 link must be rejected")
	}
}
