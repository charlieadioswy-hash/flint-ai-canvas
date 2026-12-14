package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/platform"
)

func TestVideoDraftUpgradeAfterTaskCompletion(t *testing.T) {
	const provider = "volcengine-ark-seedance-25"
	const sku = "doubao-seedance-2-5-260628"
	svc, db := newMediaRecoveryTestService(t)
	var err error
	t.Setenv("REDIS_URL", "")
	svc.coordinator, err = platform.NewCoordinator("sqlite")
	if err != nil {
		t.Fatal(err)
	}
	svc.pluginRuntime, err = newPluginRuntime(svc.dataDir)
	if err != nil {
		t.Fatal(err)
	}
	allowLoopbackProviderTest(t)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		var body map[string]any
		if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		content, _ := json.Marshal(body["content"])
		if string(content) != `[{"draft_task":{"id":"provider-draft"},"type":"draft_task"}]` || body["resolution"] != "720p" ||
			body["duration"] != nil || body["ratio"] != nil || body["generate_audio"] != nil {
			t.Errorf("unexpected final request: %#v", body)
		}
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"id":"final-video","status":"queued"}`)
	}))
	defer server.Close()
	channel := model.ModelChannel{ID: "draft-channel", Scope: model.ChannelScopeSystem, Enabled: true, BaseURL: server.URL, APIKey: "fixture"}
	if err := db.Create(&channel).Error; err != nil {
		t.Fatal(err)
	}
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin}
	profile := DefaultModelCapabilityConfigForModel(provider, sku)
	_, err = svc.SaveAdminChannelModel(admin, channel.ID, "", ChannelModelRequest{
		ModelKey: sku, Protocol: provider, Capability: "video", CapabilityConfig: profile,
		PriceTiers: []ChannelModelPriceTierRequest{{BillingMode: "fixed_request", PriceConfigured: true}},
	})
	if err != nil {
		t.Fatal(err)
	}
	userID := testGroupUserID(svc)
	draft, err := svc.CreateTask(userID, CreateTaskRequest{
		Type: "canvas_video", ProjectID: "canvas", Operation: "reference_to_video", Prompt: "生成样片",
		Input: map[string]any{
			"mode": "video", "metadata": map[string]any{"source": "canvas_video", "videoDraft": true},
			"config":          map[string]any{"channelId": channel.ID, "model": sku, "vquality": "480p", "size": "16:9", "videoSeconds": "8", "videoGenerateAudio": "true", "videoWatermark": "false"},
			"referenceImages": []any{map[string]any{"url": "https://example.com/img?signature=secret"}},
			"referenceVideos": []any{map[string]any{"url": "/api/resources/clip/file", "durationMs": 3000}},
			"referenceAudios": []any{map[string]any{"storageKey": "resource:sound"}},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	stored, err := svc.repo.Task(draft.ID)
	if err != nil {
		t.Fatal(err)
	}
	stored.ProviderRequestID = "provider-draft"
	if err := svc.saveTaskCompletionWithinStorageQuota(stored, []byte(`{"video":"done"}`), nil, false); err != nil {
		t.Fatal(err)
	}
	final, err := svc.CreateTask(userID, CreateTaskRequest{
		Type: "canvas_video", ProjectID: "canvas", Operation: "text_to_video", Prompt: "生成 720p 成片",
		Input: map[string]any{
			"mode": "video", "metadata": map[string]any{"source": "canvas_video", "videoDraftSourceTaskId": draft.ID},
			"config": map[string]any{"channelId": channel.ID, "model": sku, "vquality": "720p", "size": "9:16", "videoSeconds": "4"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	upgraded, err := svc.repo.Task(final.ID)
	if err != nil {
		t.Fatal(err)
	}
	var input canvasGenerationInput
	if err := json.Unmarshal([]byte(upgraded.InputJSON), &input); err != nil {
		t.Fatal(err)
	}
	if input.Metadata["videoDraftProviderTaskId"] != "provider-draft" || upgraded.Operation != "reference_to_video" ||
		input.Config.VQuality != "720p" || input.Config.Size != "16:9" || input.Config.VideoSeconds != "8" ||
		input.Config.VideoGenerateAudio != "true" || input.Config.VideoWatermark != "false" ||
		len(input.ReferenceImages) != 1 || len(input.ReferenceAudios) != 1 ||
		len(input.ReferenceVideos) != 1 || input.ReferenceVideos[0].DurationMs != 3000 || input.ReferenceVideos[0].StorageKey != "resource:clip" {
		t.Fatalf("upgrade lost the draft billing inputs: %s", upgraded.InputJSON)
	}
	if compactTaskInputJSON(stored.InputJSON) != stored.InputJSON || strings.Contains(taskForOutput(*stored).InputJSON, "config") ||
		strings.Contains(stored.InputJSON, "channelId") || strings.Contains(stored.InputJSON, "signature") || strings.Contains(final.InputJSON, "videoDraftProviderTaskId") {
		t.Fatalf("unstable or unfiltered draft: %s", stored.InputJSON)
	}
	_, _, err = svc.processTask(t.Context(), *upgraded)
	var pending providerStatePendingError
	if !errors.As(err, &pending) || pending.TaskID != "final-video" {
		t.Fatalf("final dispatch: %v", err)
	}
}
