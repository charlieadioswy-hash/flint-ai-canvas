package app

import (
	"errors"
	"strings"
	"testing"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/platform"
)

func TestDeleteArkDefaultGroupAssetChecksReferencesAndInvalidatesBinding(t *testing.T) {
	s, db, userID, _ := creationTestService(t)
	s.coordinator = platform.NewCoordinatorWithRedis(nil, "ark-delete")
	actor := &model.User{ID: userID, Role: model.UserRoleAdmin}
	setting := defaultArkPrivateAssetSetting()
	setting.Region, setting.ProjectName, setting.DefaultGroupID, setting.AccessKeyID = "cn-beijing", "project", "group", "test-key"
	scope := arkAssetCredentialScope(setting)
	resource := model.Resource{ID: "source-image", UserID: userID, Kind: "image", Status: model.ResourceStatusReady}
	binding := model.ArkPrivateAssetBinding{ID: "binding", UserID: userID, ResourceID: resource.ID, ProjectName: setting.ProjectName,
		ArkScope: scope, AssetGroupID: setting.DefaultGroupID, ArkAssetID: "asset-target", Status: arkPrivateAssetStatusLive}
	otherBinding := binding
	otherBinding.ID, otherBinding.ArkScope = "other-binding", "different-scope"
	libraryAsset := model.Asset{ID: "library-image", UserID: userID, Kind: "image", PayloadJSON: `{"arkAssetId":"asset-target"}`}
	for _, row := range []any{&resource, &binding, &otherBinding, &libraryAsset} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}

	assertBlocked := func(reason string) {
		t.Helper()
		err := s.deleteArkDefaultGroupAssetBinding(t.Context(), actor, setting, binding.ArkAssetID, nil, func() error {
			t.Fatal("referenced asset reached DeleteAsset")
			return nil
		})
		if err == nil || !strings.Contains(err.Error(), reason) {
			t.Fatalf("delete error = %v, want reference %q", err, reason)
		}
		if _, err := s.repo.ArkPrivateAssetBinding(resource.ID, setting.ProjectName, scope); err != nil {
			t.Fatalf("blocked delete lost binding: %v", err)
		}
	}
	assertBlocked(libraryAsset.ID)
	if err := db.Delete(&libraryAsset).Error; err != nil {
		t.Fatal(err)
	}

	for _, task := range []model.Task{
		{ID: "direct-reference", UserID: userID, Status: model.TaskStatusQueued, InputJSON: `{"mode":"video","referenceVideos":[{"url":"asset://asset-target"}]}`},
		{ID: "auto-sync-reference", UserID: userID, Status: model.TaskStatusRunning, InputJSON: `{"mode":"video","referenceImages":[{"storageKey":"resource:source-image"}]}`},
	} {
		if err := db.Create(&task).Error; err != nil {
			t.Fatal(err)
		}
		assertBlocked(task.ID)
		if err := db.Model(&task).Update("status", model.TaskStatusSucceeded).Error; err != nil {
			t.Fatal(err)
		}
	}

	uncertain := errors.New("remote delete response lost")
	err := s.deleteArkDefaultGroupAssetBinding(t.Context(), actor, setting, binding.ArkAssetID, nil, func() error {
		if _, err := s.repo.ArkPrivateAssetBinding(resource.ID, setting.ProjectName, scope); !errors.Is(err, gorm.ErrRecordNotFound) {
			t.Fatalf("remote deletion started with a reusable binding: %v", err)
		}
		if _, err := s.ensureArkPrivateAsset(t.Context(), userID, &resource, &setting); providerUploadDelay(err) <= 0 {
			t.Fatalf("concurrent upload did not wait for deletion: %v", err)
		}
		return uncertain
	})
	if !errors.Is(err, uncertain) {
		t.Fatalf("delete error = %v, want remote response error", err)
	}
	if _, err := s.repo.ArkPrivateAssetBinding(resource.ID, setting.ProjectName, otherBinding.ArkScope); err != nil {
		t.Fatalf("other scope binding was removed: %v", err)
	}
	if err := db.First(&model.Resource{}, "id = ?", resource.ID).Error; err != nil {
		t.Fatalf("source resource was removed: %v", err)
	}
	binding.ID, binding.ArkAssetID = "replacement-binding", "asset-new"
	if err := s.createArkPrivateAssetBinding(t.Context(), &binding); err != nil {
		t.Fatalf("could not establish replacement binding: %v", err)
	}
	if err := s.deleteArkDefaultGroupAssetBinding(t.Context(), actor, setting, "asset-target", nil, nil); err != nil {
		t.Fatal(err)
	}
	if current, err := s.repo.ArkPrivateAssetBinding(resource.ID, setting.ProjectName, scope); err != nil || current.ArkAssetID != "asset-new" {
		t.Fatalf("repeated delete affected replacement binding: %+v, %v", current, err)
	}
}

func TestDeleteArkDefaultGroupAssetRestoresBindingIfTaskAppears(t *testing.T) {
	s, db, userID, _ := creationTestService(t)
	s.coordinator = platform.NewCoordinatorWithRedis(nil, "ark-delete")
	actor := &model.User{ID: userID, Role: model.UserRoleAdmin}
	setting := defaultArkPrivateAssetSetting()
	setting.Region, setting.ProjectName, setting.DefaultGroupID, setting.AccessKeyID = "cn-beijing", "project", "group", "test-key"
	scope := arkAssetCredentialScope(setting)
	binding := model.ArkPrivateAssetBinding{ID: "binding", UserID: userID, ResourceID: "source-image", ProjectName: setting.ProjectName,
		ArkScope: scope, AssetGroupID: setting.DefaultGroupID, ArkAssetID: "asset-old", Status: arkPrivateAssetStatusLive}
	if err := db.Create(&binding).Error; err != nil {
		t.Fatal(err)
	}
	// Fire when invalidation is visible, after the original reference check.
	trigger := `CREATE TRIGGER admit_ark_task AFTER DELETE ON ark_private_asset_bindings
		WHEN OLD.id = 'binding' BEGIN
		INSERT OR IGNORE INTO tasks (id, user_id, status, input_json) VALUES
		('concurrent-video', OLD.user_id, 'running', '{"mode":"video","referenceImages":[{"storageKey":"resource:source-image"}]}'); END`
	if err := db.Exec(trigger).Error; err != nil {
		t.Fatal(err)
	}
	for range 2 {
		err := s.deleteArkDefaultGroupAssetBinding(t.Context(), actor, setting, binding.ArkAssetID, nil, func() error {
			t.Fatal("in-use asset reached DeleteAsset")
			return nil
		})
		var protected arkDefaultGroupAssetProtectedError
		if !errors.As(err, &protected) || !strings.Contains(err.Error(), "concurrent-video") {
			t.Fatalf("delete error = %v, want active task conflict", err)
		}
		current, err := s.repo.ArkPrivateAssetBinding(binding.ResourceID, setting.ProjectName, scope)
		if err != nil || current.ArkAssetID != binding.ArkAssetID {
			t.Fatalf("binding = %+v, %v, want %s", current, err, binding.ArkAssetID)
		}
	}
}
