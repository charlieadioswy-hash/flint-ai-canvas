package app

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/platform"
)

func TestAdminDeleteArkDefaultGroupAssetsVerifiesGroupAndReportsPartialResults(t *testing.T) {
	allowLoopbackProviderTest(t)
	s, db, userID, _ := creationTestService(t)
	s.coordinator = platform.NewCoordinatorWithRedis(nil, "ark-default-group-test")
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin}
	setting := defaultArkPrivateAssetSetting()
	setting.Region, setting.ProjectName, setting.DefaultGroupID = "cn-beijing", "configured-project", "group-live"
	setting.AccessKeyID, setting.AccessKeySecret = "unit-test-key", "unit-test-secret"
	saveArkTestSetting(t, s, nil, setting)
	scope := arkAssetCredentialScope(setting)
	for _, id := range []string{"asset-denied", "asset-limited", "asset-unconfirmed"} {
		err := db.Create(&model.ArkPrivateAssetBinding{ID: id, UserID: userID, ResourceID: id + "-source", ProjectName: setting.ProjectName,
			ArkScope: scope, AssetGroupID: setting.DefaultGroupID, ArkAssetID: id, Status: arkPrivateAssetStatusLive}).Error
		if err != nil {
			t.Fatal(err)
		}
	}

	var mu sync.Mutex
	var calls []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			ID          string `json:"Id"`
			ProjectName string `json:"ProjectName"`
		}
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Errorf("decode Ark request: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if r.Method != http.MethodPost || r.URL.Query().Get("Version") != arkPrivateAssetAPIVersion || !strings.HasPrefix(r.Header.Get("Authorization"), "HMAC-SHA256") || request.ProjectName != setting.ProjectName {
			t.Errorf("unexpected unsigned or unscoped Ark request: %s %s project=%q", r.Method, r.URL, request.ProjectName)
		}
		action := r.URL.Query().Get("Action")
		mu.Lock()
		calls = append(calls, action+" "+request.ID)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch action {
		case "GetAsset":
			switch request.ID {
			case "asset-absent":
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte(`{"ResponseMetadata":{"Error":{"Code":"NotFound.Id"}}}`))
				return
			case "asset-unavailable":
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte(`{"ResponseMetadata":{"Error":{"Code":"ResourceNotFound"}}}`))
				return
			case "asset-bad-lookup":
				w.WriteHeader(http.StatusForbidden)
				_, _ = w.Write([]byte(`{"ResponseMetadata":{"Error":{"Code":"AccessDenied"}}}`))
				return
			}
			groupID := setting.DefaultGroupID
			if request.ID == "asset-foreign" {
				groupID = "group-other"
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"Result": map[string]string{"Id": request.ID, "GroupId": groupID}})
		case "DeleteAsset":
			switch request.ID {
			case "asset-denied":
				w.WriteHeader(http.StatusForbidden)
				_, _ = w.Write([]byte(`{"ResponseMetadata":{"Error":{"Code":"AccessDenied"}}}`))
			case "asset-limited":
				w.WriteHeader(http.StatusTooManyRequests)
				_, _ = w.Write([]byte(`{"ResponseMetadata":{"Error":{"Code":"LimitExceeded"}}}`))
			case "asset-raced":
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte(`{"ResponseMetadata":{"Error":{"Code":"AssetNotFound"}}}`))
			case "asset-unconfirmed":
				_, _ = w.Write([]byte(`{"ResponseMetadata":{"Action":"DeleteAsset"}}`))
			case "asset-ok":
				_, _ = w.Write([]byte(`{"Result":{}}`))
			default:
				t.Errorf("unexpected delete of %s", request.ID)
				w.WriteHeader(http.StatusBadRequest)
			}
		default:
			t.Errorf("unexpected Ark action %s", action)
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	t.Cleanup(server.Close)
	previous := arkPrivateAssetAPIBaseURLOverride
	arkPrivateAssetAPIBaseURLOverride = server.URL
	t.Cleanup(func() { arkPrivateAssetAPIBaseURLOverride = previous })

	assertRejected := func(actor *model.User, groupID string, ids []string, status int) {
		t.Helper()
		_, err := s.AdminDeleteArkDefaultGroupAssets(t.Context(), actor, ArkDefaultGroupDeleteRequest{GroupID: groupID, AssetIDs: ids})
		var appErr *AppError
		if !errors.As(err, &appErr) || appErr.Status != status {
			t.Fatalf("error = %v, want status %d", err, status)
		}
	}
	assertRejected(&model.User{Role: model.UserRoleUser}, "group-live", []string{"asset-ok"}, http.StatusForbidden)
	assertRejected(admin, "group-stale", []string{"asset-ok"}, http.StatusConflict)
	assertRejected(admin, "group-live", []string{"asset-ok", " asset-ok "}, http.StatusBadRequest)
	assertRejected(admin, "group-live", make([]string, arkDefaultGroupDeleteLimit+1), http.StatusBadRequest)

	result, err := s.AdminDeleteArkDefaultGroupAssets(t.Context(), admin, ArkDefaultGroupDeleteRequest{
		GroupID:  "group-live",
		AssetIDs: []string{"asset-ok", "asset-foreign", "asset-denied", "asset-absent", "asset-raced", "asset-bad-lookup", "asset-unavailable", "asset-unconfirmed", "asset-limited"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(result.Deleted, []string{"asset-ok", "asset-absent", "asset-raced"}) {
		t.Errorf("deleted = %v", result.Deleted)
	}
	if len(result.Failed) != 6 ||
		result.Failed[0].ID != "asset-foreign" || !strings.Contains(result.Failed[0].Error, "不属于") ||
		result.Failed[1].ID != "asset-denied" || !strings.Contains(result.Failed[1].Error, "AccessDenied") ||
		result.Failed[2].ID != "asset-bad-lookup" || !strings.Contains(result.Failed[2].Error, "AccessDenied") ||
		result.Failed[3].ID != "asset-unavailable" || !strings.Contains(result.Failed[3].Error, "ResourceNotFound") ||
		result.Failed[4].ID != "asset-unconfirmed" || !strings.Contains(result.Failed[4].Error, "删除确认") ||
		result.Failed[5].ID != "asset-limited" || !strings.Contains(result.Failed[5].Error, "LimitExceeded") {
		t.Errorf("failed = %+v", result.Failed)
	}
	for _, id := range []string{"asset-denied", "asset-limited"} {
		binding, err := s.repo.ArkPrivateAssetBinding(id+"-source", setting.ProjectName, scope)
		if err != nil || binding.ArkAssetID != id || binding.Status != arkPrivateAssetStatusLive {
			t.Errorf("explicit rejection lost binding %s: %+v, %v", id, binding, err)
		}
	}
	if _, err := s.repo.ArkPrivateAssetBinding("asset-unconfirmed-source", setting.ProjectName, scope); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Errorf("unconfirmed deletion still has a reusable binding: %v", err)
	}
	wantCalls := []string{
		"GetAsset asset-ok", "DeleteAsset asset-ok",
		"GetAsset asset-foreign",
		"GetAsset asset-denied", "DeleteAsset asset-denied",
		"GetAsset asset-absent",
		"GetAsset asset-raced", "DeleteAsset asset-raced",
		"GetAsset asset-bad-lookup",
		"GetAsset asset-unavailable",
		"GetAsset asset-unconfirmed", "DeleteAsset asset-unconfirmed",
		"GetAsset asset-limited", "DeleteAsset asset-limited",
	}
	mu.Lock()
	defer mu.Unlock()
	if !reflect.DeepEqual(calls, wantCalls) {
		t.Errorf("Ark calls = %v, want %v", calls, wantCalls)
	}
}
