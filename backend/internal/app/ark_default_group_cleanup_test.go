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

	"yingce/backend/internal/model"
	"yingce/backend/internal/platform"
)

func TestArkDefaultGroupCleanupDeletesOldestUnreferencedAssets(t *testing.T) {
	allowLoopbackProviderTest(t)
	s, db, userID, _ := creationTestService(t)
	configureArkDefaultGroupCleanupTest(t, s, 6)
	protectedAsset := model.Asset{ID: "used-asset", UserID: userID, Kind: "image", PayloadJSON: `{"arkAssetId":"asset-1"}`}
	if err := db.Create(&protectedAsset).Error; err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var deleted []string
	count := 7
	serveArkDefaultGroupCleanupTest(t, func(w http.ResponseWriter, action string, body map[string]any) {
		mu.Lock()
		defer mu.Unlock()
		var result any
		switch action {
		case "ListAssets":
			if body["Filter"].(map[string]any)["GroupType"] == arkPortraitGroupType {
				result = arkDefaultGroupCleanupTestCount(1)
				break
			}
			result = arkDefaultGroupCleanupTestCount(count)
			if body["MaxResults"] != nil {
				if body["SortBy"] != "CreateTime" || body["SortOrder"] != "Asc" {
					t.Errorf("missing oldest-first order: %#v", body)
				}
				switch body["NextToken"] {
				case nil:
					result = map[string]any{"Items": []any{arkDefaultGroupCleanupTestAsset("asset-1", "2026-12-09T01:00:00Z"), arkDefaultGroupCleanupTestAsset("asset-2", "2026-12-09T01:01:00Z")}, "NextToken": "second"}
				case "second":
					result = map[string]any{"Items": []any{
						arkDefaultGroupCleanupTestAsset("asset-3", "2026-12-09T01:02:00Z"),
						arkDefaultGroupCleanupTestAsset("asset-4", "2026-12-09T01:03:00Z"),
						arkDefaultGroupCleanupTestAsset("asset-5", "2026-12-09T01:04:00Z"),
						arkDefaultGroupCleanupTestAsset("asset-6", "2026-12-09T01:05:00Z"),
						arkDefaultGroupCleanupTestAsset("asset-7", "2026-12-09T01:06:00Z"),
					}}
				default:
					t.Errorf("unexpected cursor: %v", body["NextToken"])
				}
			}
		case "GetAsset":
			assetType, status := "Image", "Active"
			switch body["Id"] {
			case "asset-2":
				status = "Processing"
			case "asset-3":
				assetType = "Video"
			case "asset-4":
				assetType = "Audio"
			case "asset-5":
				status = "Failed"
			}
			result = map[string]any{"Id": body["Id"], "GroupId": "group-live", "AssetType": assetType, "Status": status}
		case "DeleteAsset":
			deleted = append(deleted, body["Id"].(string))
			count--
			result = map[string]any{}
		default:
			t.Errorf("unexpected Ark action %s", action)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"Result": result})
	})
	if err := s.cleanupArkDefaultGroup(t.Context()); err != nil {
		t.Fatal(err)
	}
	var audits []model.AdminAuditEvent
	if err := db.Where("action = ?", "ark_default_group_asset.auto_delete").Order("created_at").Find(&audits).Error; err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	if !reflect.DeepEqual(deleted, []string{"asset-5", "asset-6"}) {
		t.Fatalf("deleted %v, want asset-5 then asset-6", deleted)
	}
	if len(audits) != 2 || audits[0].ActorUserID != "" || audits[0].TargetID != "asset-5" || audits[1].TargetID != "asset-6" {
		t.Fatalf("unexpected cleanup audit %+v", audits)
	}
}

func TestArkDefaultGroupCleanupStopsOnChangedCountOrUncertainDeletion(t *testing.T) {
	for _, scenario := range []struct {
		name         string
		currentCount int
		missingTime  bool
		badCount     bool
		emptyCount   bool
		badDelete    bool
		changeScope  bool
		wantError    string
		wantDeletes  int
	}{
		{name: "count dropped to threshold", currentCount: 1},
		{name: "count dropped but remains above threshold", currentCount: 2, wantDeletes: 1},
		{name: "missing creation time", missingTime: true, wantError: "缺少有效的创建时间"},
		{name: "liveness count denied", badCount: true, wantError: "AccessDenied"},
		{name: "count contradicts list", emptyCount: true, wantError: "素材总数与列表不一致"},
		{name: "unconfirmed deletion", badDelete: true, wantError: "删除确认", wantDeletes: 1},
		{name: "scope changed after lookup", changeScope: true},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			allowLoopbackProviderTest(t)
			s, db, _, _ := creationTestService(t)
			configureArkDefaultGroupCleanupTest(t, s, 1)
			var mu sync.Mutex
			countCalls, deleteCalls := 0, 0
			serveArkDefaultGroupCleanupTest(t, func(w http.ResponseWriter, action string, body map[string]any) {
				mu.Lock()
				defer mu.Unlock()
				var result any
				switch action {
				case "ListAssets":
					filter := body["Filter"].(map[string]any)
					if filter["GroupType"] == arkPortraitGroupType {
						if scenario.badCount {
							w.WriteHeader(http.StatusForbidden)
							_, _ = w.Write([]byte(`{"ResponseMetadata":{"Error":{"Code":"AccessDenied"}}}`))
							return
						}
						result = arkDefaultGroupCleanupTestCount(0)
						break
					}
					if body["MaxResults"] != nil {
						first := "2026-12-09T01:00:00Z"
						if scenario.missingTime {
							first = ""
						}
						result = map[string]any{"Items": []any{arkDefaultGroupCleanupTestAsset("asset-1", first), arkDefaultGroupCleanupTestAsset("asset-2", "2026-12-09T01:01:00Z"), arkDefaultGroupCleanupTestAsset("asset-3", "2026-12-09T01:02:00Z")}}
						break
					}
					if filter["GroupIds"] == nil {
						countCalls++
					}
					count := 3
					if scenario.currentCount > 0 && filter["GroupIds"] == nil && countCalls > 1 {
						count = scenario.currentCount
					}
					result = arkDefaultGroupCleanupTestCount(count)
					if scenario.emptyCount {
						result = map[string]any{"Items": []any{}, "TotalCount": count}
					}
				case "GetAsset":
					if scenario.changeScope {
						if err := db.Exec("UPDATE system_settings SET value_json = json_set(value_json, '$.projectName', ?) WHERE key = ?", "other-project", arkPrivateAssetSettingKey).Error; err != nil {
							t.Errorf("change configured Ark project: %v", err)
							w.WriteHeader(http.StatusInternalServerError)
							return
						}
					}
					result = map[string]any{"Id": body["Id"], "GroupId": "group-live", "AssetType": "Image", "Status": "Active"}
				case "DeleteAsset":
					deleteCalls++
					if scenario.badDelete {
						_, _ = w.Write([]byte(`{"ResponseMetadata":{"Action":"DeleteAsset"}}`))
						return
					}
					result = map[string]any{}
				default:
					t.Errorf("unexpected Ark action %s", action)
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"Result": result})
			})
			err := s.cleanupArkDefaultGroup(t.Context())
			if (scenario.wantError == "" && err != nil) || (scenario.wantError != "" && (err == nil || !strings.Contains(err.Error(), scenario.wantError))) {
				t.Fatalf("error = %v, want %q", err, scenario.wantError)
			}
			mu.Lock()
			defer mu.Unlock()
			if deleteCalls != scenario.wantDeletes {
				t.Fatalf("DeleteAsset calls = %d, want %d", deleteCalls, scenario.wantDeletes)
			}
		})
	}
}

func TestArkDefaultGroupCleanupDoesNotQueryWhenDisabled(t *testing.T) {
	s, _, _, _ := creationTestService(t)
	configureArkDefaultGroupCleanupTest(t, s, 0)
	serveArkDefaultGroupCleanupTest(t, func(w http.ResponseWriter, action string, body map[string]any) {
		t.Errorf("disabled cleanup called Ark: %s", action)
		w.WriteHeader(http.StatusBadRequest)
	})
	if err := s.cleanupArkDefaultGroup(t.Context()); err != nil {
		t.Fatal(err)
	}
}

func TestArkDefaultGroupCleanupSharesManualDeleteLock(t *testing.T) {
	allowLoopbackProviderTest(t)
	s, _, _, _ := creationTestService(t)
	configureArkDefaultGroupCleanupTest(t, s, 1)
	started := make(chan struct{})
	resume := make(chan struct{})
	var once sync.Once
	defer once.Do(func() { close(resume) })
	serveArkDefaultGroupCleanupTest(t, func(w http.ResponseWriter, action string, body map[string]any) {
		if action != "ListAssets" || body["PageSize"] != float64(1) {
			t.Errorf("unexpected Ark action %s", action)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if body["Filter"].(map[string]any)["GroupType"] == arkPortraitGroupType {
			_, _ = w.Write([]byte(`{"Result":{"Items":[],"TotalCount":0}}`))
			return
		}
		select {
		case <-started:
			t.Errorf("concurrent or repeated cleanup queried Ark")
			w.WriteHeader(http.StatusBadRequest)
			return
		default:
			close(started)
		}
		<-resume
		_ = json.NewEncoder(w).Encode(map[string]any{"Result": arkDefaultGroupCleanupTestCount(1)})
	})
	done := make(chan error, 1)
	go func() { done <- s.cleanupArkDefaultGroup(t.Context()) }()
	select {
	case <-started:
	case err := <-done:
		t.Fatalf("cleanup did not start: %v", err)
	}
	_, err := s.AdminDeleteArkDefaultGroupAssets(t.Context(), &model.User{ID: "admin", Role: model.UserRoleAdmin}, ArkDefaultGroupDeleteRequest{GroupID: "group-live", AssetIDs: []string{"asset-1"}})
	var appErr *AppError
	if !errors.As(err, &appErr) || appErr.Status != http.StatusConflict {
		t.Fatalf("manual delete should wait for cleanup: %v", err)
	}
	if err := s.cleanupArkDefaultGroup(t.Context()); err != nil {
		t.Fatal(err)
	}
	once.Do(func() { close(resume) })
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if err := s.cleanupArkDefaultGroup(t.Context()); err != nil {
		t.Fatal(err)
	}
}

func configureArkDefaultGroupCleanupTest(t *testing.T, s *Service, threshold int) {
	t.Helper()
	s.coordinator = platform.NewCoordinatorWithRedis(nil, "ark-default-group-cleanup-test")
	setting := defaultArkPrivateAssetSetting()
	setting.Region, setting.ProjectName, setting.DefaultGroupID = "cn-beijing", "configured-project", "group-live"
	setting.AccessKeyID, setting.AccessKeySecret = "unit-test-key", "unit-test-secret"
	setting.DefaultGroupCleanupThreshold = threshold
	saveArkTestSetting(t, s, nil, setting)
}

func serveArkDefaultGroupCleanupTest(t *testing.T, handle func(http.ResponseWriter, string, map[string]any)) {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("decode Ark request: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		action := r.URL.Query().Get("Action")
		if body["ProjectName"] != "configured-project" || (action == "ListAssets" && !validArkCleanupTestFilter(body["Filter"])) {
			t.Errorf("unexpected scope: %#v", body)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		handle(w, action, body)
	}))
	t.Cleanup(server.Close)
	previous := arkPrivateAssetAPIBaseURLOverride
	arkPrivateAssetAPIBaseURLOverride = server.URL
	t.Cleanup(func() { arkPrivateAssetAPIBaseURLOverride = previous })
}

func validArkCleanupTestFilter(filter any) bool {
	return reflect.DeepEqual(filter, map[string]any{"GroupType": arkPrivateAssetGroupType, "GroupIds": []any{"group-live"}}) ||
		reflect.DeepEqual(filter, map[string]any{"GroupType": arkPrivateAssetGroupType}) ||
		reflect.DeepEqual(filter, map[string]any{"GroupType": arkPortraitGroupType})
}

func arkDefaultGroupCleanupTestAsset(id, createdAt string) map[string]string {
	return map[string]string{"Id": id, "CreateTime": createdAt}
}

func arkDefaultGroupCleanupTestCount(total int) map[string]any {
	items := []any{}
	if total > 0 {
		items = append(items, map[string]string{"Id": "counted-asset"})
	}
	return map[string]any{"Items": items, "TotalCount": total}
}
