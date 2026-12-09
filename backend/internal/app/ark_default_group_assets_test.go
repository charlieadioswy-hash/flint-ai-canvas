package app

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"yingce/backend/internal/model"
)

func TestAdminArkProjectAssetCountIncludesBothGroupTypesWithoutDefaultGroup(t *testing.T) {
	allowLoopbackProviderTest(t)
	s, _, _, _ := creationTestService(t)
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin}
	result, err := s.AdminArkProjectAssetCount(t.Context(), admin)
	if err != nil || result.Configured || result.Total != 0 {
		t.Fatalf("unconfigured project count = %+v, %v", result, err)
	}
	setting := defaultArkPrivateAssetSetting()
	setting.Region, setting.ProjectName = "cn-beijing", "configured-project"
	setting.AccessKeyID, setting.AccessKeySecret = "unit-test-key", "unit-test-secret"
	saveArkTestSetting(t, s, nil, setting)
	serveArkDefaultGroupCleanupTest(t, func(w http.ResponseWriter, action string, body map[string]any) {
		filter := body["Filter"].(map[string]any)
		if action != "ListAssets" || len(filter) != 1 || body["PageNumber"] != float64(1) || body["PageSize"] != float64(1) {
			t.Errorf("unexpected project count request: %s %#v", action, body)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		counts := map[string]int{arkPrivateAssetGroupType: 40, arkPortraitGroupType: 8}
		_ = json.NewEncoder(w).Encode(map[string]any{"Result": arkDefaultGroupCleanupTestCount(counts[filter["GroupType"].(string)])})
	})
	result, err = s.AdminArkProjectAssetCount(t.Context(), admin)
	if err != nil || !result.Configured || result.Total != 48 {
		t.Fatalf("project count = %+v, %v", result, err)
	}
}

func TestAdminArkDefaultGroupAssetsReadsCurrentGroup(t *testing.T) {
	allowLoopbackProviderTest(t)
	s, _, _, _ := creationTestService(t)
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin}
	preview := "https://ark-asset.example.test/image.jpg?X-Amz-Signature=test"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Query().Get("Action") != "ListAssets" || r.URL.Query().Get("Version") != arkPrivateAssetAPIVersion || !strings.HasPrefix(r.Header.Get("Authorization"), "HMAC-SHA256") {
			t.Errorf("expected signed ListAssets request, got %s %s", r.Method, r.URL)
		}
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("decode list request: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		filter := map[string]any{"GroupType": "AIGC", "GroupIds": []any{"group-live"}}
		if body["ProjectName"] != "configured-project" || !reflect.DeepEqual(body["Filter"], filter) {
			t.Errorf("unexpected group or project filter: %#v", body)
		}
		w.Header().Set("Content-Type", "application/json")
		if body["MaxResults"] != nil {
			if body["MaxResults"] != float64(20) || body["PageNumber"] != nil || body["PageSize"] != nil {
				t.Errorf("unexpected cursor pagination parameters: %#v", body)
			}
			switch body["NextToken"] {
			case nil:
				_, _ = w.Write([]byte(`{"Result":{"Items":[{"Id":"asset-cursor","Name":"参考图","AssetType":"Image","URL":"` + preview + `","Status":"Active","CreateTime":"2026-12-09T01:00:00Z"}],"NextToken":"next-page+/="}}`))
			case "next-page+/=":
				_, _ = w.Write([]byte(`{"Result":{"Items":[{"Id":"asset-failed","Status":"Failed","URL":"http://ark-asset.example.test/fail.jpg"}]}}`))
			case "denied":
				w.WriteHeader(http.StatusForbidden)
				_, _ = w.Write([]byte(`{"ResponseMetadata":{"Error":{"Code":"AccessDenied"}}}`))
			default:
				t.Errorf("unexpected cursor: %v", body["NextToken"])
				w.WriteHeader(http.StatusBadRequest)
			}
			return
		}
		if body["PageNumber"] != float64(1) || body["PageSize"] != float64(1) || body["NextToken"] != nil {
			t.Errorf("unexpected page pagination parameters: %#v", body)
		}
		_, _ = w.Write([]byte(`{"Result":{"Items":[{"Id":"asset-summary"}],"TotalCount":25000,"PageNumber":1,"PageSize":1}}`))
	}))
	t.Cleanup(server.Close)
	previous := arkPrivateAssetAPIBaseURLOverride
	arkPrivateAssetAPIBaseURLOverride = server.URL
	t.Cleanup(func() { arkPrivateAssetAPIBaseURLOverride = previous })

	query := ArkDefaultGroupAssetsQuery{Page: 1, PageSize: 1}
	assertFailure := func(actor *model.User, query ArkDefaultGroupAssetsQuery, status int, message string) {
		t.Helper()
		_, err := s.AdminArkDefaultGroupAssets(t.Context(), actor, query)
		var appErr *AppError
		if !errors.As(err, &appErr) || appErr.Status != status || !strings.Contains(appErr.Message, message) {
			t.Fatalf("error = %v, want status %d containing %q", err, status, message)
		}
	}
	assertFailure(&model.User{Role: model.UserRoleUser}, query, http.StatusForbidden, "管理员")
	empty, err := s.AdminArkDefaultGroupAssets(t.Context(), admin, query)
	if err != nil || empty.GroupID != "" || empty.Items == nil || len(empty.Items) != 0 || empty.Total == nil || *empty.Total != 0 {
		t.Fatalf("unconfigured group = %+v, %v", empty, err)
	}
	setting := defaultArkPrivateAssetSetting()
	setting.Region, setting.ProjectName, setting.DefaultGroupID = "cn-beijing", "configured-project", "group-live"
	setting.AccessKeyID, setting.AccessKeySecret = "unit-test-key", "unit-test-secret"
	saveArkTestSetting(t, s, nil, setting)
	assertFailure(admin, ArkDefaultGroupAssetsQuery{Page: 1001, PageSize: 20}, http.StatusBadRequest, "20000")

	summary, err := s.AdminArkDefaultGroupAssets(t.Context(), admin, query)
	if err != nil || summary.GroupID != "group-live" || summary.Total == nil || *summary.Total != 25000 || len(summary.Items) != 1 || summary.Items[0].ID != "asset-summary" {
		t.Fatalf("summary = %+v, %v", summary, err)
	}
	query = ArkDefaultGroupAssetsQuery{Cursor: true, PageSize: 20}
	first, err := s.AdminArkDefaultGroupAssets(t.Context(), admin, query)
	if err != nil || first.GroupID != "group-live" || first.Total != nil || first.Page != nil || first.NextToken != "next-page+/=" || len(first.Items) != 1 {
		t.Fatalf("first cursor page = %+v, %v", first, err)
	}
	want := ArkDefaultGroupAsset{ID: "asset-cursor", Name: "参考图", AssetType: "Image", Status: "Active", URL: preview, CreatedAt: "2026-12-09T01:00:00Z"}
	if first.Items[0] != want {
		t.Fatalf("list item = %+v, want %+v", first.Items[0], want)
	}
	query.NextToken = first.NextToken
	last, err := s.AdminArkDefaultGroupAssets(t.Context(), admin, query)
	if err != nil || last.NextToken != "" || len(last.Items) != 1 || last.Items[0].Status != "Failed" || last.Items[0].URL != "" {
		t.Fatalf("last cursor page = %+v, %v", last, err)
	}
	query.NextToken = "denied"
	assertFailure(admin, query, http.StatusBadGateway, "AccessDenied")
}
