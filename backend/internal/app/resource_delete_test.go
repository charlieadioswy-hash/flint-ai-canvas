package app

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/assets"
	"yingce/backend/internal/database"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"

	"gorm.io/gorm"
)

func TestCollectOwnedAssetDocumentReferences(t *testing.T) {
	resources := map[string]struct{}{}
	raw := `{
		"data":{"storageKey":"resource:resource-1","url":"/api/resources/resource-2/file"},
		"metadata":{"taskId":"task-1","referenceResourceIds":["resource-3"],"errorDetails":"failed near /api/resources/not-a-reference/file"}
	}`
	if err := collectOwnedAssetDocumentReferences(raw, resources); err != nil {
		t.Fatal(err)
	}
	for _, resourceID := range []string{"resource-1", "resource-2", "resource-3"} {
		if _, exists := resources[resourceID]; !exists {
			t.Fatalf("resource %q was not collected: %#v", resourceID, resources)
		}
	}
	if _, exists := resources["not-a-reference"]; exists {
		t.Fatalf("diagnostic text must not be treated as an actual resource reference: %#v", resources)
	}
}

func TestResourceReferenceFieldsUseExplicitSchema(t *testing.T) {
	resources := map[string]struct{}{}
	raw := `{
		"storage_key":"resource:legacy-snake-case",
		"resourceStorageKey":"resource:guessed-suffix",
		"errorMessage":"failed to load /api/resources/diagnostic-only/file",
		"artifacts":[{"id":"bare-id"}],
		"referenceResourceIds":["explicit-id"],
		"providerArtifactRef":"resource:explicit-artifact"
	}`
	if err := collectOwnedAssetDocumentReferences(raw, resources); err != nil {
		t.Fatal(err)
	}
	for _, resourceID := range []string{"explicit-id", "explicit-artifact"} {
		if _, exists := resources[resourceID]; !exists {
			t.Fatalf("explicit resource field %q was not collected: %#v", resourceID, resources)
		}
	}
	for _, resourceID := range []string{"legacy-snake-case", "guessed-suffix", "diagnostic-only", "bare-id"} {
		if _, exists := resources[resourceID]; exists {
			t.Fatalf("unregistered field inferred resource %q: %#v", resourceID, resources)
		}
	}
	arrayResources := map[string]struct{}{}
	if err := collectOwnedAssetDocumentReferences(`{"artifacts":["resource:array-text"]}`, arrayResources); err != nil {
		t.Fatal(err)
	}
	if _, exists := arrayResources["array-text"]; exists {
		t.Fatalf("unnamed array values must not become resource references: %#v", arrayResources)
	}
}

func TestDocumentReferencesResourcesUsesExactResourceID(t *testing.T) {
	candidates := map[string]struct{}{"resource-1": {}}
	if documentReferencesResources(`{"storageKey":"resource:resource-10"}`, candidates) {
		t.Fatal("resource-1 must not match resource-10")
	}
	if !documentReferencesResources(`{"storageKey":"resource:resource-1"}`, candidates) {
		t.Fatal("exact resource ID should match")
	}
	if documentReferencesResources(`generation failed for resource-1`, candidates) {
		t.Fatal("free-form diagnostic text must not be treated as a resource reference")
	}
	if !documentReferencesResources(`/api/resources/resource-1/file`, candidates) {
		t.Fatal("a direct resource locator should match")
	}
}

func TestResourceOccupiedMessageNamesBusinessRecord(t *testing.T) {
	message := resourceOccupiedMessage([]resourceUsage{
		{Kind: "画布", ID: "canvas-1", Title: "广告分镜"},
		{Kind: "画布", ID: "canvas-1", Title: "广告分镜"},
	})
	if !strings.Contains(message, "画布「广告分镜」") || !strings.Contains(message, "解除引用") {
		t.Fatalf("message = %q", message)
	}
}

func TestDeleteLocalResourceObjectRemovesOnlyResourceDirectoryFile(t *testing.T) {
	dataDir := t.TempDir()
	resourcePath := filepath.Join(dataDir, "resources", "users", "user-1", "image", "asset.png")
	if err := os.MkdirAll(filepath.Dir(resourcePath), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(resourcePath, []byte("image"), 0o640); err != nil {
		t.Fatal(err)
	}
	service := &Service{dataDir: dataDir}
	if err := service.deleteLocalResourceObject("users/user-1/image/asset.png"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(resourcePath); !os.IsNotExist(err) {
		t.Fatalf("resource file still exists or stat failed unexpectedly: %v", err)
	}

	outsidePath := filepath.Join(dataDir, "outside.txt")
	if err := os.WriteFile(outsidePath, []byte("keep"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := service.deleteLocalResourceObject("../outside.txt"); err == nil {
		t.Fatal("path traversal should be rejected")
	}
	if _, err := os.Stat(outsidePath); err != nil {
		t.Fatalf("outside file was changed: %v", err)
	}
}

func TestDeleteAssetDatabaseFailureLeavesPhysicalObjectAndNoOutbox(t *testing.T) {
	svc, db, dataDir := newResourceDeletionTestService(t)
	objectKey := "users/user-1/image/asset.png"
	resourcePath := filepath.Join(dataDir, "resources", filepath.FromSlash(objectKey))
	if err := os.MkdirAll(filepath.Dir(resourcePath), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(resourcePath, []byte("image"), 0o640); err != nil {
		t.Fatal(err)
	}
	resource := model.Resource{ID: "resource-1", UserID: "user-1", Provider: "local", ObjectKey: objectKey, Status: model.ResourceStatusReady}
	asset := model.Asset{ID: "asset-1", UserID: "user-1", Title: "test", PayloadJSON: `{"data":{"storageKey":"resource:resource-1"}}`}
	if err := db.Create(&resource).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&asset).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Exec("CREATE TRIGGER fail_asset_delete BEFORE DELETE ON assets BEGIN SELECT RAISE(ABORT, 'forced asset delete failure'); END;").Error; err != nil {
		t.Fatal(err)
	}

	if err := svc.deleteUserAssetWithResources("user-1", "asset-1", false); err == nil {
		t.Fatal("forced database failure should be returned")
	}
	if _, err := os.Stat(resourcePath); err != nil {
		t.Fatalf("physical object changed before the database transaction committed: %v", err)
	}
	var assetCount, resourceCount, jobCount int64
	if err := db.Model(&model.Asset{}).Where("id = ?", asset.ID).Count(&assetCount).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Resource{}).Where("id = ?", resource.ID).Count(&resourceCount).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.ResourceDeletionJob{}).Count(&jobCount).Error; err != nil {
		t.Fatal(err)
	}
	if assetCount != 1 || resourceCount != 1 || jobCount != 0 {
		t.Fatalf("transaction was not rolled back: asset=%d resource=%d jobs=%d", assetCount, resourceCount, jobCount)
	}
}

func TestDeleteAssetKeepsResourceSharedByIndependentAsset(t *testing.T) {
	svc, db, _ := newResourceDeletionTestService(t)
	resource := model.Resource{ID: "resource-shared", UserID: "user-1", Provider: "local", ObjectKey: "users/user-1/image/shared.png", Status: model.ResourceStatusReady}
	target := model.Asset{ID: "asset-target", UserID: "user-1", Title: "待删除素材", PayloadJSON: `{"data":{"storageKey":"resource:resource-shared"}}`}
	independent := model.Asset{ID: "asset-independent", UserID: "user-1", Title: "生成图片", PayloadJSON: `{"data":{"storageKey":"resource:resource-shared"}}`}
	for _, item := range []any{&resource, &target, &independent} {
		if err := db.Create(item).Error; err != nil {
			t.Fatal(err)
		}
	}

	if err := svc.DeleteUserAsset("user-1", target.ID); err != nil {
		t.Fatalf("DeleteUserAsset() error = %v", err)
	}

	var targetCount, independentCount, resourceCount, jobCount int64
	if err := db.Model(&model.Asset{}).Where("id = ?", target.ID).Count(&targetCount).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Asset{}).Where("id = ?", independent.ID).Count(&independentCount).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Resource{}).Where("id = ?", resource.ID).Count(&resourceCount).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.ResourceDeletionJob{}).Count(&jobCount).Error; err != nil {
		t.Fatal(err)
	}
	if targetCount != 0 || independentCount != 1 || resourceCount != 1 || jobCount != 0 {
		t.Fatalf("unexpected delete result: target=%d independent=%d resource=%d jobs=%d", targetCount, independentCount, resourceCount, jobCount)
	}
}

func TestPurgeAssetRetainsNewDramaReferenceAndSharedObject(t *testing.T) {
	const userID = "user-1"
	svc, db, _ := newResourceDeletionTestService(t)
	selected := model.Resource{ID: "selected-image", UserID: userID, Provider: "local", ObjectKey: "shared.png", Status: model.ResourceStatusReady, MimeType: "image/png"}
	alias := model.Resource{ID: "image-alias", UserID: userID, Provider: "local", ObjectKey: selected.ObjectKey, Status: model.ResourceStatusReady}
	unused := model.Resource{ID: "unused-image", UserID: userID, Provider: "local", ObjectKey: "unused.png", Status: model.ResourceStatusReady}
	asset := model.Asset{ID: "asset-target", UserID: userID, Title: "待删除素材", PayloadJSON: `{"data":{"storageKey":"resource:selected-image"}}`}
	project := model.Project{ID: "project", UserID: userID, Name: "短剧", Type: "short-drama"}
	production := model.DramaProduction{ProjectID: project.ID, UserID: userID, GuideStep: model.DramaGuideAssets, Status: model.DramaStatusPaused}
	cast := model.DramaCast{ID: "cast", ProjectID: project.ID, Kind: "prop", Name: "道具"}
	for _, row := range []any{&selected, &alias, &unused, &asset, &project, &production, &cast} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	// 模拟检查结束后才出现短剧引用，删除已有的计划仍包含选中的资源。
	ids := []string{selected.ID, alias.ID, unused.ID}
	jobs := resourceDeletionJobs(userID, map[string]*model.Resource{resourceStorageIdentity(&alias): &alias, resourceStorageIdentity(&unused): &unused})
	if _, err := svc.SetDramaCastImage(userID, project.ID, cast.ID, SetDramaCastImageRequest{ResourceID: selected.ID}); err != nil {
		t.Fatal(err)
	}
	if err := svc.repo.DeleteAssetsAndResources(userID, []string{asset.ID}, ids, jobs, true); err != nil {
		t.Fatal(err)
	}
	if assets, err := svc.repo.AssetsForUserIDs(userID, []string{asset.ID}); err != nil || len(assets) != 0 {
		t.Fatalf("library record was not deleted: %+v, %v", assets, err)
	}
	if resources, err := svc.repo.ResourcesForUserIDs(userID, ids); err != nil || len(resources) != 1 || resources[0].ID != selected.ID {
		t.Fatalf("incorrect resource rows after deletion: %+v, %v", resources, err)
	}
	var enqueued []model.ResourceDeletionJob
	if err := db.Find(&enqueued).Error; err != nil || len(enqueued) != 1 || enqueued[0].ResourceID != unused.ID {
		t.Fatalf("incorrect physical cleanup jobs: %+v, %v", enqueued, err)
	}
}

func TestPurgeAssetRetainsDramaShotGroupAttachments(t *testing.T) {
	const userID = "user-1"
	svc, db, _ := newResourceDeletionTestService(t)
	// 固定在提交删除计划后检查，避免后台清理先消费记录。
	if err := svc.StopWorker(t.Context()); err != nil {
		t.Fatal(err)
	}
	asset := model.Asset{ID: "asset-target", UserID: userID, PayloadJSON: `{"metadata":{"referenceResourceIds":["group-ref","group-first","group-last","unused"]}}`}
	production := model.DramaProduction{ProjectID: "project", UserID: userID}
	media := model.DramaShotMedia{
		ID: "shot-video", ProjectID: production.ProjectID, ShotID: "shot", Kind: "video",
		ConfigJSON: `{"groupReferences":{"image_to_video":{"firstFrameResourceId":"group-first","lastFrameResourceId":"group-last"},"reference_to_video":{"referenceResourceIds":["group-ref"]}}}`,
	}
	ids := []string{"group-ref", "group-first", "group-last", "unused"}
	for _, id := range ids {
		resource := model.Resource{ID: id, UserID: userID, Kind: "image", MimeType: "image/png", Provider: "local", ObjectKey: id + ".png", Status: model.ResourceStatusReady}
		if err := db.Create(&resource).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, row := range []any{&asset, &production, &media} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := svc.PurgeUserAsset(userID, asset.ID); err != nil {
		t.Fatal(err)
	}
	resources, err := svc.repo.ResourcesForUserIDs(userID, ids)
	if err != nil || len(resources) != 3 {
		t.Fatalf("group images should survive a library purge: %+v, %v", resources, err)
	}
	var jobs []model.ResourceDeletionJob
	if err := db.Order("object_key").Find(&jobs).Error; err != nil || len(jobs) != 2 ||
		jobs[0].ResourceID != "unused" || jobs[0].ObjectKey != "unused.png" ||
		jobs[1].ResourceID != "unused" || jobs[1].ObjectKey != assets.ThumbnailObjectKey("unused.png") {
		t.Fatalf("only the unused image and its thumbnail should be deleted: %+v, %v", jobs, err)
	}
}

func TestPurgeAssetRetainsPlaybackObjectsReferencedByDrama(t *testing.T) {
	const userID = "user-1"
	for _, referenceTiming := range []string{"before-planning", "after-planning"} {
		t.Run(referenceTiming, func(t *testing.T) {
			svc, db, _ := newResourceDeletionTestService(t)
			selected := model.Resource{
				ID: "selected-video", UserID: userID, Kind: "video", MimeType: "video/mp4", Provider: "test-cloud", Bucket: "videos", ObjectKey: "original.mp4",
				Status: model.ResourceStatusReady, PlaybackStatus: model.PlaybackStatusReady, PlaybackObjectKey: "playback.mp4",
			}
			alias := selected
			alias.ID, alias.ObjectKey = "video-alias", "alias-original.mp4"
			alternate := selected
			alternate.ID, alternate.PlaybackObjectKey = "alternate-playback", "alternate-playback.mp4"
			asset := model.Asset{ID: "asset-target", UserID: userID, Title: "待删除素材", PayloadJSON: `{"data":{"storageKey":"resource:selected-video"},"metadata":{"referenceResourceIds":["video-alias","alternate-playback"]}}`}
			project := model.Project{ID: "project", UserID: userID, Name: "短剧", Type: "short-drama"}
			production := model.DramaProduction{ProjectID: project.ID, UserID: userID, Status: model.DramaStatusPaused}
			take := model.DramaTake{ID: "take", ProjectID: project.ID, OwnerID: "segment", Kind: "video", ResourceID: selected.ID, Version: 1}
			for _, row := range []any{&selected, &alias, &alternate, &asset, &project, &production} {
				if err := db.Create(row).Error; err != nil {
					t.Fatal(err)
				}
			}
			ids := []string{selected.ID, alias.ID, alternate.ID}
			var jobs []model.ResourceDeletionJob
			if referenceTiming == "after-planning" {
				jobs = resourceDeletionJobs(userID, map[string]*model.Resource{selected.ID: &selected, alias.ID: &alias, alternate.ID: &alternate})
			}
			if err := db.Create(&take).Error; err != nil {
				t.Fatal(err)
			}
			if referenceTiming == "before-planning" {
				if err := svc.PurgeUserAsset(userID, asset.ID); err != nil {
					t.Fatal(err)
				}
			} else if err := svc.repo.DeleteAssetsAndResources(userID, []string{asset.ID}, ids, jobs, true); err != nil {
				t.Fatal(err)
			}
			if resources, err := svc.repo.ResourcesForUserIDs(userID, ids); err != nil || len(resources) != 1 || resources[0].ID != selected.ID {
				t.Fatalf("incorrect resource rows after deletion: %+v, %v", resources, err)
			}
			var enqueued []model.ResourceDeletionJob
			if err := db.Order("object_key").Find(&enqueued).Error; err != nil || len(enqueued) != 2 ||
				enqueued[0].ResourceID != alias.ID || enqueued[0].ObjectKey != alias.ObjectKey ||
				enqueued[1].ResourceID != alternate.ID || enqueued[1].ObjectKey != alternate.PlaybackObjectKey {
				t.Fatalf("incorrect physical cleanup jobs: %+v, %v", enqueued, err)
			}
		})
	}
}

func TestDeleteAssetStillRejectsLiveCanvasResourceReference(t *testing.T) {
	svc, db, _ := newResourceDeletionTestService(t)
	resource := model.Resource{ID: "resource-canvas", UserID: "user-1", Provider: "local", ObjectKey: "users/user-1/image/canvas.png", Status: model.ResourceStatusReady}
	asset := model.Asset{ID: "asset-canvas", UserID: "user-1", Title: "画布素材", PayloadJSON: `{"data":{"storageKey":"resource:resource-canvas"}}`}
	canvas := model.CanvasProject{ID: "canvas-live", UserID: "user-1", Title: "仍在使用的画布", PayloadJSON: `{"nodes":[{"data":{"storageKey":"resource:resource-canvas"}}]}`}
	for _, item := range []any{&resource, &asset, &canvas} {
		if err := db.Create(item).Error; err != nil {
			t.Fatal(err)
		}
	}

	err := svc.DeleteUserAsset("user-1", asset.ID)
	if err == nil || !strings.Contains(err.Error(), "画布「仍在使用的画布」") {
		t.Fatalf("DeleteUserAsset() error = %v, want live canvas reference", err)
	}

	var assetCount, resourceCount int64
	if err := db.Model(&model.Asset{}).Where("id = ?", asset.ID).Count(&assetCount).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Resource{}).Where("id = ?", resource.ID).Count(&resourceCount).Error; err != nil {
		t.Fatal(err)
	}
	if assetCount != 1 || resourceCount != 1 {
		t.Fatalf("blocked delete changed data: asset=%d resource=%d", assetCount, resourceCount)
	}
}

func TestDeleteGeneratedAssetTaskReferences(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status model.TaskStatus
		input  bool
		canvas bool
		block  bool
	}{
		{name: "completed output", status: model.TaskStatusSucceeded},
		{name: "failed output", status: model.TaskStatusFailed},
		{name: "cancelled output", status: model.TaskStatusCancelled},
		{name: "running output", status: model.TaskStatusRunning, block: true},
		{name: "queued output", status: model.TaskStatusQueued, block: true},
		{name: "unknown status", block: true},
		{name: "completed input", status: model.TaskStatusSucceeded, input: true, block: true},
		{name: "completed output on canvas", status: model.TaskStatusSucceeded, canvas: true, block: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// 每个子用例独立建库、迁移并启动自己的删除 worker，互不共享状态，可以并行。
			t.Parallel()
			svc, db, _ := newResourceDeletionTestService(t)
			payload := `{"url":"/api/resources/generated-resource/file"}`
			resource := model.Resource{ID: "generated-resource", UserID: "user-1", Provider: "unsupported-test-provider", ObjectKey: "generated.png", Status: model.ResourceStatusReady}
			asset := model.Asset{ID: "generated-asset", UserID: "user-1", Title: "生成图片", PayloadJSON: payload}
			task := model.Task{ID: "generation-task", UserID: "user-1", Prompt: "生成图片", Status: tc.status, InputJSON: `{}`, ResultJSON: payload}
			if tc.input {
				task.InputJSON = payload
			}
			items := []any{&resource, &asset, &task,
				&model.TaskLog{ID: "generation-log", UserID: "user-1", TaskID: task.ID, Payload: payload},
				&model.Result{ID: "generation-result", UserID: "user-1", TaskID: task.ID, URL: "/api/resources/generated-resource/file", Payload: payload},
			}
			if tc.canvas {
				items = append(items, &model.CanvasProject{ID: "canvas", UserID: "user-1", Title: "使用中的画布", PayloadJSON: payload})
			}
			for _, item := range items {
				if err := db.Create(item).Error; err != nil {
					t.Fatal(err)
				}
			}
			// 自动孤儿清理仍须保留生成历史中的产物，不能扩大为自动删除。
			if err := svc.cleanupDetachedUserResources("user-1", []model.Resource{resource}); err != nil {
				t.Fatal(err)
			}
			remaining, err := svc.repo.ResourcesForUserIDs("user-1", []string{resource.ID})
			if err != nil || len(remaining) != 1 {
				t.Fatalf("automatic cleanup must keep task output: resources=%v, error=%v", remaining, err)
			}
			err = svc.DeleteUserAsset("user-1", asset.ID)
			if (err != nil) != tc.block {
				t.Fatalf("DeleteUserAsset() = %v, want blocked=%v", err, tc.block)
			}
			wantRemaining, wantJobs := int64(0), int64(1)
			if tc.block {
				wantRemaining, wantJobs = 1, 0
			}
			for _, check := range []struct {
				model any
				want  int64
			}{
				{&model.Asset{}, wantRemaining}, {&model.Resource{}, wantRemaining},
				{&model.ResourceDeletionJob{}, wantJobs},
				{&model.Task{}, 1}, {&model.TaskLog{}, 1}, {&model.Result{}, 1},
			} {
				var count int64
				if err := db.Model(check.model).Count(&count).Error; err != nil {
					t.Fatal(err)
				}
				if count != check.want {
					t.Fatalf("%T count=%d, want %d", check.model, count, check.want)
				}
			}
		})
	}
}

func TestPurgeConfirmedAssetIgnoresTaskReferences(t *testing.T) {
	svc, db, _ := newResourceDeletionTestService(t)
	payload := `{"url":"/api/resources/purge-confirmed-resource/file"}`
	resource := model.Resource{
		ID: "purge-confirmed-resource", UserID: "user-1", Provider: "unsupported-test-provider",
		ObjectKey: "purge-confirmed.png", Status: model.ResourceStatusReady,
	}
	asset := model.Asset{
		ID: "purge-confirmed-asset", UserID: "user-1", Title: "本地已在回收站的素材",
		Status: model.AssetVersionStatusConfirmed, PayloadJSON: payload,
	}
	task := model.Task{
		ID: "purge-confirmed-task", UserID: "user-1", Prompt: "将图片拆分为可独立编辑的图层",
		Status: model.TaskStatusRunning, InputJSON: payload, ResultJSON: payload,
	}
	for _, item := range []any{&resource, &asset, &task} {
		if err := db.Create(item).Error; err != nil {
			t.Fatal(err)
		}
	}

	// 用户确认的彻底删除不受任务引用拦截；任务记录本身保留，其中的媒体链接随之失效。
	if err := svc.PurgeUserAsset("user-1", asset.ID); err != nil {
		t.Fatalf("PurgeUserAsset() error = %v", err)
	}
	for _, check := range []struct {
		model any
		want  int64
	}{
		{&model.Asset{}, 0},
		{&model.Resource{}, 0},
		{&model.ResourceDeletionJob{}, 1},
		{&model.Task{}, 1},
	} {
		var count int64
		if err := db.Model(check.model).Count(&count).Error; err != nil {
			t.Fatal(err)
		}
		if count != check.want {
			t.Fatalf("%T count=%d, want %d", check.model, count, check.want)
		}
	}
}

func TestResourceDeletionWorkerRemovesObjectAndCompletesOutbox(t *testing.T) {
	svc, db, dataDir := newResourceDeletionTestService(t)
	objectKey := "users/user-1/image/queued.png"
	resourcePath := filepath.Join(dataDir, "resources", filepath.FromSlash(objectKey))
	if err := os.MkdirAll(filepath.Dir(resourcePath), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(resourcePath, []byte("image"), 0o640); err != nil {
		t.Fatal(err)
	}
	job := model.ResourceDeletionJob{
		ID: "deletion-1", UserID: "user-1", ResourceID: "resource-1",
		Provider: "local", ObjectKey: objectKey,
		Status: model.ResourceDeletionStatusPending, NextAttemptAt: time.Now().Add(-time.Second),
	}
	if err := db.Create(&job).Error; err != nil {
		t.Fatal(err)
	}

	svc.drainResourceDeletionJobs(1)
	if _, err := os.Stat(resourcePath); !os.IsNotExist(err) {
		t.Fatalf("queued physical object was not deleted: %v", err)
	}
	var count int64
	if err := db.Model(&model.ResourceDeletionJob{}).Where("id = ?", job.ID).Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatal("completed deletion job was not removed")
	}
}

func TestExpiredArchivedAssetCleanupDeletesReferencedAssetAndUsesDeletionOutbox(t *testing.T) {
	svc, db, _ := newResourceDeletionTestService(t)
	old := time.Now().Add(-45 * 24 * time.Hour)
	resource := model.Resource{
		ID: "resource-expired-archive", UserID: "user-1", Provider: "unsupported-test-provider",
		ObjectKey: "users/user-1/image/expired.png", Status: model.ResourceStatusReady,
	}
	asset := model.Asset{
		ID: "asset-expired-archive", UserID: "user-1", Title: "过期回收站素材",
		Status: model.AssetVersionStatusArchived, PayloadJSON: `{"data":{"storageKey":"resource:resource-expired-archive"}}`,
		CreatedAt: old, UpdatedAt: old,
	}
	canvas := model.CanvasProject{
		ID: "canvas-expired-archive", UserID: "user-1", Title: "仍引用回收站素材的画布",
		PayloadJSON: `{"nodes":[{"data":{"storageKey":"resource:resource-expired-archive"}}]}`,
	}
	for _, item := range []any{&resource, &asset, &canvas} {
		if err := db.Create(item).Error; err != nil {
			t.Fatal(err)
		}
	}

	svc.cleanupExpiredArchivedAssets()
	var assetCount, resourceCount, jobCount int64
	if err := db.Model(&model.Asset{}).Where("id = ?", asset.ID).Count(&assetCount).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Resource{}).Where("id = ?", resource.ID).Count(&resourceCount).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.ResourceDeletionJob{}).Where("resource_id = ?", resource.ID).Count(&jobCount).Error; err != nil {
		t.Fatal(err)
	}
	if assetCount != 0 || resourceCount != 0 || jobCount != 1 {
		t.Fatalf("referenced archived asset was not force deleted through outbox: asset=%d resource=%d jobs=%d", assetCount, resourceCount, jobCount)
	}
}

func TestDetachedResourceCleanupRemovesOrphanAndKeepsAssetBackedResource(t *testing.T) {
	svc, db, _ := newResourceDeletionTestService(t)
	old := time.Now().Add(-48 * time.Hour)
	orphan := model.Resource{
		ID: "resource-detached", UserID: "user-1", Status: model.ResourceStatusReady,
		Provider: "unsupported-test-provider", ObjectKey: "users/user-1/image/detached.png",
		CreatedAt: old, UpdatedAt: old,
	}
	backed := model.Resource{
		ID: "resource-backed", UserID: "user-1", Status: model.ResourceStatusReady,
		Provider: "local", ObjectKey: "users/user-1/image/backed.png",
		CreatedAt: old, UpdatedAt: old,
	}
	asset := model.Asset{
		ID: "asset-backed", UserID: "user-1", Title: "素材库图片",
		PayloadJSON: `{"data":{"storageKey":"resource:resource-backed"}}`, CreatedAt: old, UpdatedAt: old,
	}
	for _, item := range []any{&orphan, &backed, &asset} {
		if err := db.Create(item).Error; err != nil {
			t.Fatal(err)
		}
	}

	if err := svc.cleanupDetachedUserResources("user-1", []model.Resource{orphan, backed}); err != nil {
		t.Fatalf("cleanupDetachedUserResources() error = %v", err)
	}

	var orphanCount, backedCount int64
	if err := db.Model(&model.Resource{}).Where("id = ?", orphan.ID).Count(&orphanCount).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Resource{}).Where("id = ?", backed.ID).Count(&backedCount).Error; err != nil {
		t.Fatal(err)
	}
	if orphanCount != 0 || backedCount != 1 {
		t.Fatalf("cleanup result: orphan=%d backed=%d", orphanCount, backedCount)
	}
}

func TestDetachedResourceCleanupKeepsSharedPlaybackUntilLastReference(t *testing.T) {
	const userID = "user-1"
	svc, db, _ := newResourceDeletionTestService(t)
	retained := model.Resource{
		ID: "asset-video", UserID: userID, Kind: "video", MimeType: "video/mp4", Provider: "test-cloud", Bucket: "videos", ObjectKey: "asset.mp4",
		Status: model.ResourceStatusReady, PlaybackStatus: model.PlaybackStatusReady, PlaybackObjectKey: "shared-playback.mp4",
	}
	orphan := retained
	orphan.ID, orphan.ObjectKey = "orphan-video", "orphan.mp4"
	asset := model.Asset{ID: "asset", UserID: userID, Title: "仍在使用的视频", PayloadJSON: `{"data":{"storageKey":"resource:asset-video"}}`}
	for _, row := range []any{&retained, &orphan, &asset} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := svc.cleanupDetachedUserResources(userID, []model.Resource{orphan}); err != nil {
		t.Fatal(err)
	}
	var queued []model.ResourceDeletionJob
	if err := db.Find(&queued).Error; err != nil || len(queued) != 1 || queued[0].ObjectKey != orphan.ObjectKey {
		t.Fatalf("orphan cleanup must keep the shared playback copy: %+v, %v", queued, err)
	}
	if err := svc.PurgeUserAsset(userID, asset.ID); err != nil {
		t.Fatal(err)
	}
	var playbackJobs int64
	if err := db.Model(&model.ResourceDeletionJob{}).Where("object_key = ?", retained.PlaybackObjectKey).Count(&playbackJobs).Error; err != nil || playbackJobs != 1 {
		t.Fatalf("expected one cleanup job after deleting the last reference: jobs=%d, err=%v", playbackJobs, err)
	}
}

func TestDetachedResourceCleanupKeepsAppearanceAssets(t *testing.T) {
	for _, setting := range []string{
		`{"logoResourceId":"logo","darkLogoResourceId":"dark","authVideoResourceId":"video","authVideoPosterResourceId":"poster"}`,
		`{invalid`,
	} {
		svc, db, _ := newResourceDeletionTestService(t)
		if err := db.Create(&model.SystemSetting{Key: appearanceSettingKey, ValueJSON: setting}).Error; err != nil {
			t.Fatal(err)
		}
		var resources []model.Resource
		for _, id := range []string{"logo", "dark", "video", "poster"} {
			resource := model.Resource{ID: id, UserID: "admin", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: id, CreatedAt: time.Now().Add(-48 * time.Hour)}
			if err := db.Create(&resource).Error; err != nil {
				t.Fatal(err)
			}
			resources = append(resources, resource)
		}
		if err := svc.cleanupDetachedUserResources("admin", resources); err != nil {
			t.Fatal(err)
		}
		var count, jobs int64
		db.Model(&model.Resource{}).Count(&count)
		db.Model(&model.ResourceDeletionJob{}).Count(&jobs)
		if count != 4 || jobs != 0 {
			t.Fatalf("appearance cleanup: resources=%d jobs=%d", count, jobs)
		}
	}
}

func TestResourceCleanupCandidatesUseStatusSpecificRetention(t *testing.T) {
	_, db, _ := newResourceDeletionTestService(t)
	now := time.Now()
	resources := []model.Resource{
		{ID: "pending-old", UserID: "user-1", Status: model.ResourceStatusPending, CreatedAt: now, UpdatedAt: now.Add(-2 * time.Hour)},
		{ID: "pending-fresh", UserID: "user-1", Status: model.ResourceStatusPending, CreatedAt: now, UpdatedAt: now.Add(-30 * time.Minute)},
		{ID: "ready-old", UserID: "user-1", Status: model.ResourceStatusReady, CreatedAt: now.Add(-25 * time.Hour), UpdatedAt: now},
		{ID: "ready-fresh", UserID: "user-1", Status: model.ResourceStatusReady, CreatedAt: now.Add(-23 * time.Hour), UpdatedAt: now},
	}
	for index := range resources {
		if err := db.Create(&resources[index]).Error; err != nil {
			t.Fatal(err)
		}
	}

	candidates, err := repository.New(db).ResourceCleanupCandidates(now.Add(-time.Hour), now.Add(-24*time.Hour), 100)
	if err != nil {
		t.Fatal(err)
	}
	ids := map[string]bool{}
	for _, resource := range candidates {
		ids[resource.ID] = true
	}
	if !ids["pending-old"] || !ids["ready-old"] || ids["pending-fresh"] || ids["ready-fresh"] {
		t.Fatalf("cleanup candidates = %#v", ids)
	}
}

func TestDetachedFailedResourceWithoutObjectKeyNeedsNoDeletionJob(t *testing.T) {
	svc, db, _ := newResourceDeletionTestService(t)
	resource := model.Resource{
		ID: "resource-failed-empty", UserID: "user-1", Status: model.ResourceStatusFailed,
		CreatedAt: time.Now().Add(-2 * time.Hour), UpdatedAt: time.Now().Add(-2 * time.Hour),
	}
	if err := db.Create(&resource).Error; err != nil {
		t.Fatal(err)
	}

	if err := svc.cleanupDetachedUserResources(resource.UserID, []model.Resource{resource}); err != nil {
		t.Fatal(err)
	}
	var resourceCount, jobCount int64
	if err := db.Model(&model.Resource{}).Where("id = ?", resource.ID).Count(&resourceCount).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.ResourceDeletionJob{}).Where("resource_id = ?", resource.ID).Count(&jobCount).Error; err != nil {
		t.Fatal(err)
	}
	if resourceCount != 0 || jobCount != 0 {
		t.Fatalf("cleanup result: resource=%d jobs=%d", resourceCount, jobCount)
	}
}

func newResourceDeletionTestService(t *testing.T) (*Service, *gorm.DB, string) {
	t.Helper()
	db := newSQLiteTestDB(t)
	if err := database.MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	dataDir := t.TempDir()
	svc := New(repository.New(db), dataDir)
	startDeletionTestWorkers(t, svc)
	return svc, db, dataDir
}
