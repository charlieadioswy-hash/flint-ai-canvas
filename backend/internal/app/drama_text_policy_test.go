package app

import (
	"encoding/json"
	"testing"
	"yingce/backend/internal/model"
)

func TestDramaTextRoutingPolicy(t *testing.T) {
	s, _, req := sceneSplitFixture(t)
	admin := &model.User{ID: "user", Role: model.UserRoleAdmin}
	if _, err := s.AdminDramaText(&model.User{}, nil); err == nil {
		t.Fatal("allowed non-admin")
	}
	routes := DramaTextRoutes{}
	for _, step := range dramaTextSteps {
		routes[step.Key] = DramaTextRoute{Enabled: true, ChannelID: "channel", ModelKey: "text-test"}
	}
	routes["split"] = DramaTextRoute{Enabled: true, ChannelID: "channel", ModelKey: "text-test", ThinkingLevel: "medium"}
	routes["plan"] = DramaTextRoute{}
	if _, err := s.AdminDramaText(admin, &routes); err != nil {
		t.Fatal(err)
	}
	req.Model = DramaModelChoice{ChannelID: "old", ModelKey: "old"}
	if _, _, err := dramaRoute(s.repo, "plan", req.Model, new(string)); err == nil {
		t.Fatal("disabled step allowed")
	}
	if _, err := s.AdminDramaText(admin, nil); err != nil {
		t.Fatal(err)
	}
	routes["split"] = DramaTextRoute{Enabled: true, ChannelID: "missing", ModelKey: "text-test"}
	if _, err := s.AdminDramaText(admin, &routes); err == nil {
		t.Fatal("saved unavailable route")
	}
	task := sceneSplitSubmit(t, s, req)
	stored, err := s.repo.Task(task.ID)
	if err != nil {
		t.Fatal(err)
	}
	var input struct {
		TextOptions map[string]any `json:"textOptions"`
		Config      struct {
			ChannelID string `json:"channelId"`
		} `json:"config"`
	}
	if err := json.Unmarshal([]byte(stored.InputJSON), &input); err != nil {
		t.Fatal(err)
	}
	if input.TextOptions["thinkingLevel"] != "medium" {
		t.Fatalf("wrong thinking: %v", input.TextOptions)
	}
	if input.Config.ChannelID != "channel" || stored.Model != "text-test" {
		t.Fatalf("wrong route: %s (%s)", input.Config.ChannelID, stored.Model)
	}
}
