package app

import (
	"testing"
	"yingce/backend/internal/model"
)

func TestScreenAgentModelAccess(t *testing.T) {
	s, _, _, _ := creationTestService(t)
	admin := &model.User{ID: "user", Role: model.UserRoleAdmin}
	user := &model.User{ID: "user", Role: model.UserRoleUser}
	cfg := ScreenModels{Thinking: map[string]string{"channel::text-test": "medium"}, Enabled: true, Default: "channel::text-test", Allowed: []string{"channel::text-test"}}
	if _, err := s.ScreenModelSettings(user, false, &cfg); err == nil {
		t.Fatal("non-admin saved")
	}
	if _, err := s.ScreenModelSettings(admin, true, &cfg); err != nil {
		t.Fatal(err)
	}
	got, err := s.ScreenModelSettings(user, false, nil)
	if err != nil || got.(*ScreenModels).Default != cfg.Default {
		t.Fatalf("%+v %v", got, err)
	}
	input := creationTextRequest().Input
	input["metadata"] = map[string]any{"source": screenAgentSource}
	if err = s.checkScreenModel(input, ""); err != nil {
		t.Fatal(err)
	}
	if input["textOptions"].(map[string]any)["thinkingLevel"] != "medium" {
		t.Fatal("missing thinking level")
	}
	input["config"].(map[string]any)["channelId"] = "other"
	if err = s.checkScreenModel(input, ""); err == nil {
		t.Fatal("unlisted channel permitted")
	}
	cfg.Enabled = false
	if _, err = s.ScreenModelSettings(admin, true, &cfg); err != nil {
		t.Fatal(err)
	}
	input["config"].(map[string]any)["channelId"] = "channel"
	if err = s.checkScreenModel(input, ""); err == nil {
		t.Fatal("disabled chat permitted")
	}
	input["metadata"] = map[string]any{"source": screenPromptOptimizationSource}
	if err = s.checkScreenModel(input, ""); err != nil {
		t.Fatal(err)
	}
}

func TestCreationAgentModelPolicy(t *testing.T) {
	s, _, _, _ := creationTestService(t)
	admin := &model.User{ID: "user", Role: model.UserRoleAdmin}
	cfg := ScreenModels{Enabled: true, Default: "channel::text-test", Allowed: []string{"channel::text-test"}, Thinking: map[string]string{"channel::text-test": "medium"}}
	if _, err := s.CreationModelSettings(admin, true, &cfg); err != nil {
		t.Fatal(err)
	}
	req := CloudAgentRequest{CanvasID: "canvas", ChannelID: "channel", ChannelModelKey: "text-test", ReasoningMode: "low"}
	if err := s.applyCanvasAgentModels(&req); err != nil || req.ReasoningMode != "medium" {
		t.Fatalf("level %s %v", req.ReasoningMode, err)
	}
	req.ChannelID = "other"
	if s.applyCanvasAgentModels(&req) == nil {
		t.Fatal("allowed unlisted channel")
	}
	if c, err := s.agentModels(screenModelsKey); err != nil || c != nil {
		t.Fatal("screen settings changed")
	}
}
