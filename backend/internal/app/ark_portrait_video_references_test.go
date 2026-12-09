package app

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"gorm.io/gorm"

	"yingce/backend/internal/model"
)

func addArkVideoReferenceTestRows(t *testing.T, db *gorm.DB, rows ...any) {
	t.Helper()
	for _, row := range rows {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
}

func TestArkPortraitVideoTaskUsesCertifiedFramesWithoutUpload(t *testing.T) {
	s, db, _ := arkPortraitTestService(t, func(setting *arkPrivateAssetSettingValue) { setting.Enabled = false })
	group := model.ArkPortraitGroup{ID: "real", GroupID: "group-real", UserID: "user", Kind: arkGroupKindReal, Scope: arkGroupScopeUser,
		Site: arkSiteVolcengine, Region: "cn-beijing", ProjectName: "portrait-project"}
	addArkVideoReferenceTestRows(t, db, &group,
		&model.ArkPortraitAsset{ID: "real-portrait", Name: "认证人像", GroupID: group.ID, UserID: "user", ResourceID: "portrait-res",
			ArkAssetID: "asset-real", Status: arkPortraitAssetActive, AssetType: "Image"})
	var checks, creates atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if action := r.URL.Query().Get("Action"); action != "" {
			checks.Add(1)
			var body map[string]any
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil || action != "GetAsset" || body["Id"] != "asset-real" || body["ProjectName"] != "portrait-project" {
				t.Errorf("control plane call %q, body %v, error %v", action, body, err)
			}
			_, _ = w.Write([]byte(`{"Result":{"Id":"asset-real","GroupId":"group-real","Status":"Active"}}`))
			return
		}
		switch r.Method + " " + r.URL.Path {
		case "POST /api/v3/contents/generations/tasks":
			creates.Add(1)
			var body struct {
				Content []struct {
					Role     string
					ImageURL struct{ URL string } `json:"image_url"`
				}
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Errorf("decode video payload: %v", err)
			}
			if len(body.Content) != 3 {
				t.Errorf("video payload content = %#v", body.Content)
			} else {
				for i, role := range []string{"first_frame", "last_frame"} {
					if item := body.Content[i+1]; item.Role != role || item.ImageURL.URL != "asset://asset-real" {
						t.Errorf("%s payload = %#v", role, item)
					}
				}
			}
			_, _ = w.Write([]byte(`{"id":"ark-test","status":"running"}`))
		case "GET /api/v3/contents/generations/tasks/ark-test":
			_, _ = w.Write([]byte(`{"id":"ark-test","status":"succeeded","content":{"video_url":"http://` + r.Host + `/result.mp4"}}`))
		case "GET /result.mp4":
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write([]byte("video"))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)
	arkPrivateAssetAPIBaseURLOverride = server.URL
	shot := model.DramaShot{ID: "shot", ProjectID: "drama", EpisodeID: "episode"}
	taskInput, err := s.dramaShotMediaInputForCameraVersion(s.repo, "user", shot, "video", DramaShotMediaConfig{
		Operation: "image_to_video", Prompt: "生成镜头", FirstFrameResourceID: "portrait-res", LastFrameResourceID: "portrait-res", Seconds: 5,
	}, 0)
	if err != nil {
		t.Fatal(err)
	}
	taskInput["config"] = providerConfig{BaseURL: server.URL + "/api/v3", APIKey: "test-key",
		Model: "doubao-seedance-2-0-260128", InterfaceType: "volcengine-ark-video", VideoSeconds: "5"}
	raw, err := json.Marshal(taskInput)
	if err != nil {
		t.Fatal(err)
	}
	result, err := s.processCanvasGenerationTask(context.Background(), "user", "", "video_generate", "", string(raw))
	if err != nil || result["video"] == nil || checks.Load() != 1 || creates.Load() != 1 {
		t.Fatalf("result = %v, error = %v, GetAsset = %d, video creates = %d", result, err, checks.Load(), creates.Load())
	}
}

func TestArkPortraitVideoReferenceCopiesAndMissingAssets(t *testing.T) {
	s, db, _ := arkPortraitTestService(t)
	group := model.ArkPortraitGroup{ID: "shared", GroupID: "group-shared", UserID: "admin", Kind: arkGroupKindVirtual, Scope: arkGroupScopePlatform,
		Site: arkSiteVolcengine, Region: "cn-beijing", ProjectName: "portrait-project", GrantAll: true}
	portrait := model.ArkPortraitAsset{ID: "shared-portrait", Name: "虚拟角色", GroupID: group.ID, UserID: "admin", ResourceID: "admin-res",
		ArkAssetID: "asset-shared", Status: arkPortraitAssetActive, AssetType: "Image"}
	addArkVideoReferenceTestRows(t, db, &group, &portrait)
	var replyCode atomic.Value
	replyCode.Store("")
	var expectCalls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		expectCalls.Add(1)
		if action := r.URL.Query().Get("Action"); action != "GetAsset" {
			t.Errorf("unexpected control operation: %s", action)
		}
		if code := replyCode.Load().(string); code != "" {
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"ResponseMetadata":{"Error":{"Code":"` + code + `","Message":"no access or missing"}}}`))
			return
		}
		_, _ = w.Write([]byte(`{"Result":{"Id":"asset-shared","GroupId":"group-shared","Status":"Active"}}`))
	}))
	t.Cleanup(server.Close)
	arkPrivateAssetAPIBaseURLOverride = server.URL
	legacyKey := normalizedResourceUploadKey([]string{"ark-portrait:" + portrait.ID})
	if err := db.Model(&model.Resource{}).Where("id = ?", "portrait-res").Update("upload_key", legacyKey).Error; err != nil {
		t.Fatal(err)
	}
	user := &model.User{ID: "user", Role: model.UserRoleUser}
	if _, err := s.AddArkPortraitAssetToLibrary(user, portrait.ID); err != nil {
		t.Fatal(err)
	}
	trustedID, err := s.AddArkPortraitAssetToLibrary(&model.User{ID: "other", Role: model.UserRoleUser}, portrait.ID)
	if err != nil {
		t.Fatal(err)
	}
	trustedAsset, err := s.repo.AssetForUser("other", trustedID)
	if err != nil {
		t.Fatal(err)
	}
	var lib struct{ Data struct{ StorageKey string } }
	if err := json.Unmarshal([]byte(trustedAsset.PayloadJSON), &lib); err != nil {
		t.Fatal(err)
	}
	prepare := func(userID, iface string, ref providerMedia) (providerMedia, error) {
		input := canvasGenerationInput{Mode: "video", Config: providerConfig{InterfaceType: iface},
			Metadata: map[string]any{"source": "drama_shot_media"}, ReferenceImages: []providerMedia{ref}}
		var policy providerMediaHydrationPolicy
		err := s.prepareArkPortraitVideoReferences(context.Background(), userID, &input, &policy)
		return input.ReferenceImages[0], err
	}
	const ark = "volcengine-ark-video"
	legacy := providerMedia{StorageKey: "resource:portrait-res", Role: "reference_image"}
	trusted := providerMedia{StorageKey: lib.Data.StorageKey, Role: "reference_image"}
	for _, fixture := range []struct {
		user string
		ref  providerMedia
	}{{"user", legacy}, {"other", trusted}} {
		ref, err := prepare(fixture.user, ark, fixture.ref)
		if err != nil || ref.URL != "asset://asset-shared" || ref.Role != "reference_image" || ref.StorageKey != fixture.ref.StorageKey {
			t.Fatalf("certified platform copy = %#v, %v", ref, err)
		}
	}
	if _, err := prepare("other", "xai-video", trusted); err != nil || expectCalls.Load() != 2 {
		t.Fatalf("non-Ark channel checked portrait: %d, %v", expectCalls.Load(), err)
	}
	if _, err := prepare("other", ark, providerMedia{URL: "asset://asset-public"}); err != nil || expectCalls.Load() != 2 {
		t.Fatalf("public ID checked against private control plane: %d, %v", expectCalls.Load(), err)
	}
	if err := db.Model(&group).Update("grant_all", false).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := prepare("other", ark, trusted); err == nil || !strings.Contains(err.Error(), "未授权") || expectCalls.Load() != 2 {
		t.Fatalf("revoked grant: %v, calls=%d", err, expectCalls.Load())
	}
	expires := time.Now().Add(-time.Hour)
	if err := db.Model(&group).Updates(map[string]any{"grant_all": true, "expires_at": expires}).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := prepare("other", ark, trusted); err == nil || !strings.Contains(err.Error(), "已过期") || expectCalls.Load() != 2 {
		t.Fatalf("expired grant: %v, calls=%d", err, expectCalls.Load())
	}
	if err := db.Model(&group).Updates(map[string]any{"expires_at": nil, "project_name": "other-project"}).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := prepare("other", ark, trusted); err == nil || !strings.Contains(err.Error(), "项目已变更") || expectCalls.Load() != 2 {
		t.Fatalf("project mismatch: %v, calls=%d", err, expectCalls.Load())
	}
	if err := db.Model(&group).Update("project_name", "portrait-project").Error; err != nil {
		t.Fatal(err)
	}
	replyCode.Store("ResourceNotFound")
	if _, err := prepare("other", ark, trusted); err == nil || !strings.Contains(err.Error(), "ResourceNotFound") || strings.Contains(err.Error(), "在方舟已不存在") {
		t.Fatalf("unconfirmed missing error: %v", err)
	}
	replyCode.Store("NotFound.Id")
	if _, err := prepare("other", ark, providerMedia{URL: "asset://asset-shared"}); err == nil || !strings.Contains(err.Error(), "在方舟已不存在") {
		t.Fatalf("confirmed missing error: %v", err)
	}
	// The old client-controlled upload key and library fields can be forged together.
	forged := testPNG(t, 400, 500)
	forged[len(forged)-1] ^= 1
	if err := os.WriteFile(filepath.Join(s.dataDir, "resources", "forged.png"), forged, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Resource{}).Where("id = ?", "portrait-res").Update("object_key", "forged.png").Error; err != nil {
		t.Fatal(err)
	}
	if ref, err := prepare("user", ark, legacy); err != nil || ref.URL != "" || expectCalls.Load() != 4 {
		t.Fatalf("forged copy acquired a certified reference: %#v, %v, calls=%d", ref, err, expectCalls.Load())
	}
}

func TestArkPortraitVideoReferenceUsesAvailableCertificationForOriginal(t *testing.T) {
	s, db, _ := arkPortraitTestService(t)
	for i, name := range []string{"older", "newer"} {
		group := model.ArkPortraitGroup{ID: name, GroupID: "group-" + name, UserID: "user", Kind: arkGroupKindVirtual, Scope: arkGroupScopeUser,
			Site: arkSiteVolcengine, Region: "cn-beijing", ProjectName: "portrait-project"}
		addArkVideoReferenceTestRows(t, db, &group, &model.ArkPortraitAsset{
			ID: "portrait-" + name, Name: name, GroupID: group.ID, UserID: group.UserID, ResourceID: "portrait-res",
			ArkAssetID: "asset-" + name, Status: arkPortraitAssetActive, AssetType: "Image", UpdatedAt: time.Unix(int64(i+1), 0),
		})
	}
	for _, tc := range []struct {
		name, explicitURL, newerError, wantError string
		olderMissing                             bool
		olderChecks                              int32
	}{
		{name: "original uses remaining certification", newerError: "NotFound.Id", olderChecks: 1},
		{name: "explicit reference keeps selected certification", explicitURL: "asset://asset-newer", newerError: "NotFound.Id", wantError: "在方舟已不存在"},
		{name: "ambiguous failure is reported", newerError: "ResourceNotFound", wantError: "ResourceNotFound"},
		{name: "all certifications missing", newerError: "NotFound.Id", olderMissing: true, olderChecks: 1, wantError: "在方舟已不存在"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var newerChecks, olderChecks atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var request struct {
					ID string `json:"Id"`
				}
				if err := json.NewDecoder(r.Body).Decode(&request); err != nil || r.URL.Query().Get("Action") != "GetAsset" {
					t.Errorf("unexpected query: %s %v", r.URL, err)
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				switch request.ID {
				case "asset-newer":
					newerChecks.Add(1)
					w.WriteHeader(http.StatusNotFound)
					_, _ = w.Write([]byte(`{"ResponseMetadata":{"Error":{"Code":"` + tc.newerError + `"}}}`))
				case "asset-older":
					olderChecks.Add(1)
					if tc.olderMissing {
						w.WriteHeader(http.StatusNotFound)
						_, _ = w.Write([]byte(`{"ResponseMetadata":{"Error":{"Code":"NotFound.Id"}}}`))
						return
					}
					_, _ = w.Write([]byte(`{"Result":{"Id":"asset-older","GroupId":"group-older","Status":"Active"}}`))
				default:
					t.Errorf("unexpected asset %q", request.ID)
					w.WriteHeader(http.StatusBadRequest)
				}
			}))
			defer server.Close()
			arkPrivateAssetAPIBaseURLOverride = server.URL
			ref := providerMedia{URL: tc.explicitURL, StorageKey: "resource:portrait-res"}
			input := canvasGenerationInput{Mode: "video", Config: providerConfig{InterfaceType: "volcengine-ark-video"},
				Metadata: map[string]any{"source": "drama_shot_media"}, ReferenceImages: []providerMedia{ref, ref}}
			var policy providerMediaHydrationPolicy
			err := s.prepareArkPortraitVideoReferences(t.Context(), "user", &input, &policy)
			if tc.wantError != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantError) || len(policy.verifiedArkPortraitImages) != 0 {
					t.Fatalf("expected %q without verified references, got %v, %v", tc.wantError, err, policy.verifiedArkPortraitImages)
				}
			} else {
				if err != nil {
					t.Fatal(err)
				}
				for i, prepared := range input.ReferenceImages {
					if prepared.URL != "asset://asset-older" || !policy.verifiedArkPortraitImages[i] {
						t.Fatalf("reference %d = %#v, verified = %v", i, prepared, policy.verifiedArkPortraitImages)
					}
				}
			}
			if newerChecks.Load() != 1 || olderChecks.Load() != tc.olderChecks {
				t.Fatalf("GetAsset checks: newer=%d older=%d", newerChecks.Load(), olderChecks.Load())
			}
		})
	}
}
