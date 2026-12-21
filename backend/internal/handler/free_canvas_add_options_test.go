package handler

import (
	"encoding/json"
	"maps"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/platform"
)

func TestFreeCanvasAddOptionsHTTP(t *testing.T) {
	router, _, db, _ := newDiscoverHandlerTestRouter(t)
	admin := model.User{ID: "canvas-admin", Username: "canvas_admin", Role: model.UserRoleAdmin, Status: model.UserStatusActive}
	user := model.User{ID: "canvas-user", Username: "canvas_user", Role: model.UserRoleUser, Status: model.UserStatusActive}
	for _, actor := range []*model.User{&admin, &user} {
		if err := db.Create(actor).Error; err != nil {
			t.Fatal(err)
		}
	}
	adminCookie, userCookie := testSessionCookie(t, db, admin.ID), testSessionCookie(t, db, user.ID)
	call := func(cookie *http.Cookie, path, body string, status int) platform.FeatureAvailability {
		t.Helper()
		method := http.MethodGet
		if body != "" {
			method = http.MethodPatch
		}
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.AddCookie(cookie)
		res := httptest.NewRecorder()
		router.ServeHTTP(res, req)
		if res.Code != status {
			t.Fatalf("%s %s = %d %s", method, path, res.Code, res.Body.String())
		}
		var reply struct {
			Data struct {
				Features platform.FeatureAvailability `json:"features"`
			} `json:"data"`
		}
		if err := json.Unmarshal(res.Body.Bytes(), &reply); err != nil {
			t.Fatal(err)
		}
		return reply.Data.Features
	}

	const settings = "/api/admin/settings/features"
	if options := call(userCookie, "/api/features", "", 200).FreeCanvasAddOptions; options == nil || len(options) != 0 {
		t.Fatalf("unexpected defaults: %#v", options)
	}
	call(userCookie, settings, `{"freeCanvasAddOptions":{"text":false}}`, 403)
	call(adminCookie, settings, `{"freeCanvasAddOptions":{"video":false}}`, 200)
	call(adminCookie, settings, `{"freeCanvasAddOptions":{"ai-art-critique":false}}`, 200)
	call(adminCookie, settings, `{"taskCenterEnabled":false}`, 200)
	call(adminCookie, settings, `{"freeCanvasAddOptions":{"bad id":false}}`, 400)
	call(adminCookie, settings, `{"freeCanvasAddOptions":{"video":"false"}}`, 400)
	call(adminCookie, settings, `{"freeCanvasAddOptions":{"audio":null}}`, 400)
	call(adminCookie, settings, `{"freeCanvasAddOptions":null}`, 400)
	want := map[string]bool{"video": false, "ai-art-critique": false}
	for _, got := range []platform.FeatureAvailability{call(adminCookie, settings, "", 200), call(userCookie, "/api/features", "", 200)} {
		if !maps.Equal(got.FreeCanvasAddOptions, want) || got.TaskCenterEnabled || !got.CreditsEnabled {
			t.Fatalf("unexpected merged features: %#v", got)
		}
	}
	call(adminCookie, settings, `{"freeCanvasAddOptions":{"video":true}}`, 200)
	want["video"] = true
	if got := call(userCookie, "/api/features", "", 200); !maps.Equal(got.FreeCanvasAddOptions, want) {
		t.Fatalf("unexpected reopened options: %#v", got.FreeCanvasAddOptions)
	}
}
