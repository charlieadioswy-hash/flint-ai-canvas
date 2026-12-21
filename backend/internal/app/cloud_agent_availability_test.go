package app

import (
	"slices"
	"strings"
	"testing"
	"yingce/backend/internal/model"
)

func TestAgentAvailabilityProjection(t *testing.T) {
	f := defaultFeatureAvailability()
	f.FreeCanvasAddOptions = map[string]bool{"previs": false, "batch-table": false, "image": false}
	f.EcommerceEnabled = false
	f.EcommerceVideoEnabled = false
	a := agentFeatureScope(&PublicFeatureAvailability{FeatureAvailability: f})
	a.Media = []string{"image", "video"}
	req := agentTestRequest()
	req.PermissionMode = "auto"
	names := map[string]bool{}
	for _, tool := range a.filter(cloudAgentTools(req)) {
		fn := tool["function"].(map[string]any)
		name := stringField(fn, "name")
		names[name] = true
		if name == "generate_media" || name == "model_list" {
			props := fn["parameters"].(map[string]any)["properties"].(map[string]any)
			if props["audioMode"] != nil || !slices.Equal(props["mode"].(map[string]any)["enum"].([]string), a.Media) {
				t.Fatal(name)
			}
		}
	}
	for _, n := range []string{"previs_scene_read", "previs_preview", "previs_scene_create", "previs_apply_patch", "canvas_edit_batch_table", "canvas_read_batch_table", "generate_media_batch", "media_batch_control"} {
		if names[n] || a.allows(n) {
			t.Fatal(n)
		}
	}
	if !names["generate_media"] || !names["image_layer_split"] || !a.nodeAllowed("image") || a.recommend("电商带货", "") || a.recommend("自动配音", "") || !a.recommend("分镜创作", "") {
		t.Fatal("wrong feature projection")
	}
	system, _, err := compileScopedAgentPolicies(&a, req, "助手", "", cloudAgentProfileSnapshot{})
	if err != nil || !strings.Contains(system, `"generationModes":["image","video"]`) || strings.Contains(system, "音频（audio）") || strings.Contains(system, "批量创作表（batch-table）") || !strings.Contains(system, "限120字") {
		t.Fatal("guide/permission error", err)
	}
}
func TestAgentAvailabilityRefreshAndExecution(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	s.legacyCloudAgentRootTask = false
	if err := db.Create(&model.CanvasProject{ID: "agent-canvas", UserID: "user", PayloadJSON: `{"nodes":[]}`}).Error; err != nil {
		t.Fatal(err)
	}
	req := agentTestRequest()
	req.PermissionMode = "auto"
	actor := &model.User{ID: "admin", Role: model.UserRoleAdmin}
	var call cloudAgentCall
	call.Function.Name = "previs_scene_create"
	for _, enabled := range []bool{false, true} {
		f := defaultFeatureAvailability()
		f.FreeCanvasAddOptions = map[string]bool{"previs": enabled, "batch-table": enabled}
		if _, err := s.UpdateFeatureAvailability(actor, f); err != nil {
			t.Fatal(err)
		}
		req.IdempotencyKey += "x"
		run, err := s.CreateCloudAgentRun("user", req, "")
		if err != nil {
			t.Fatal(err)
		}
		saved, err := s.repo.CloudAgent("user", run.ID)
		if err != nil {
			t.Fatal(err)
		}
		state, err := cloudAgentDecode(saved)
		if err != nil {
			t.Fatal(err)
		}
		found := false
		for _, tool := range state.Canonical.Tools {
			if tool["function"].(map[string]any)["name"] == call.Function.Name {
				found = true
			}
		}
		allowed, err := s.agentCallAvailable("user", call)
		if err != nil || allowed != enabled || found != enabled {
			t.Fatalf("enabled=%t allowed=%t advertised=%t err=%v", enabled, allowed, found, err)
		}
		if err := s.CancelCloudAgent(t.Context(), "user", run.ID); err != nil {
			t.Fatal(err)
		}
	}
}
