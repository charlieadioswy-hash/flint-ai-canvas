package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"yingce/backend/internal/model"
	"yingce/backend/internal/platform"
)

func TestKling45AdminVideo(t *testing.T) {
	allowLoopbackProviderTest(t)
	t.Setenv("REDIS_URL", "")
	s, db := newMediaRecoveryTestService(t)
	var err error
	s.coordinator, err = platform.NewCoordinator("sqlite")
	if err != nil {
		t.Fatal(err)
	}
	const name = "kling-4.5-preview"
	const provider = "kling-v45-official"
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.URL.Path != "/text-to-video/"+name || r.Header.Get("Authorization") != "Bearer fixture" {
			t.Error(r.Method, r.URL.Path)
			http.NotFound(w, r)
			return
		}
		calls.Add(1)
		var b map[string]any
		if err := json.NewDecoder(r.Body).Decode(&b); err != nil {
			t.Error(err)
		}
		settings, _ := b["settings"].(map[string]any)
		if settings["duration"] != float64(5) || settings["resolution"] != "480p" || settings["aspect_ratio"] != "16:9" || b["prompt"] == nil || b["messages"] != nil {
			t.Error(b)
		}
		w.Header().Set("Content-Type", "application/json")
		// Stop before paid generation or any external media download.
		w.WriteHeader(http.StatusBadRequest)
		w.Write([]byte(`{"code":1201,"message":"fixture rejection"}`))
	}))
	defer upstream.Close()
	c := model.ModelChannel{ID: "kling-test", Scope: model.ChannelScopeSystem, Enabled: true, BaseURL: upstream.URL, APIKey: "fixture"}
	if err := db.Create(&c).Error; err != nil {
		t.Fatal(err)
	}
	req := ChannelModelRequest{ModelKey: name, Capability: "video", Protocol: provider, CapabilityConfig: DefaultModelCapabilityConfigForModel(provider, name)}
	v := req.CapabilityConfig.Video
	if v == nil {
		t.Fatal("missing video config")
	}
	if v.Duration.Max != 45 || v.References.MaxImages != 2 || v.Duration.Default != 5 {
		t.Fatal("unexpected defaults")
	}
	if _, err := s.TestAdminChannelModel(t.Context(), &model.User{ID: "admin", Role: model.UserRoleAdmin}, c.ID, req); err == nil || calls.Load() != 1 {
		t.Fatalf("expected one upstream rejection; calls=%d err=%v", calls.Load(), err)
	}
}
