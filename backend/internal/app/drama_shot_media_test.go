package app

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/platform"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"
)

func shotMediaFixture(t *testing.T) (*Service, *gorm.DB, DramaShotMediaView) {
	t.Helper()
	s, db, _ := agentMediaFixture(t)
	if err := db.AutoMigrate(&model.DramaShotMedia{}); err != nil {
		t.Fatal(err)
	}
	settings, _ := json.Marshal(DramaSettings{Models: DramaModels{Video: DramaModelChoice{ChannelID: "channel", ModelKey: "seedance-test"}}})
	for _, row := range []any{
		&model.Project{ID: "drama-project", UserID: "user", Name: "镜头测试", Status: model.ProjectStatusActive},
		&model.DramaProduction{ProjectID: "drama-project", UserID: "user", Revision: 3, GuideStep: model.DramaGuideCompleted, Status: model.DramaStatusCompleted, SettingsJSON: string(settings)},
		&model.DramaEpisode{ID: "episode", ProjectID: "drama-project", Title: "第一集", Stage: model.DramaEpisodeDone},
		&model.DramaShot{ID: "real-shot", ProjectID: "drama-project", EpisodeID: "episode", Position: 1, VideoPrompt: "人物推门走出房间", DurationMs: 5000, UpdatedAt: time.Now()},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	zero := int64(0)
	view, err := s.SaveDramaShotMedia("user", "drama-project", "real-shot", "video", DramaShotMediaSaveRequest{ExpectedRevision: &zero, Config: DramaShotMediaConfig{Model: DramaModelChoice{ChannelID: "channel", ModelKey: "seedance-test"}, Prompt: "人物推门走出房间", Operation: "image_to_video", AspectRatio: "9:16", Resolution: "720p", Seconds: 5, FirstFrameResourceID: "ref-one", LastFrameResourceID: "ref-two"}})
	if err != nil {
		t.Fatal(err)
	}
	return s, db, view
}

func shotMediaConfirmed(t *testing.T, s *Service, op string) DramaShotMediaActionRequest {
	t.Helper()
	preflight, err := s.PreflightDramaShotMedia("user", "drama-project", "real-shot", "video", DramaShotMediaActionRequest{})
	if err != nil || !preflight.Ready || !preflight.Priced || preflight.AmountMicrocredits != 5 {
		t.Fatalf("preflight = %+v, %v", preflight, err)
	}
	return DramaShotMediaActionRequest{ExpectedRevision: &preflight.Revision, BaseRevision: &preflight.BaseRevision, ConfirmationToken: preflight.ConfirmationToken, ClientOperationID: op}
}

func TestDramaShotMediaReturnsTotalBeyondHistoryWindow(t *testing.T) {
	const user, project, shot = "user", "drama-project", "real-shot"
	s, db, empty := shotMediaFixture(t)
	if empty.TotalTakes != 0 || len(empty.Takes) != 0 {
		t.Fatalf("a new shot should have zero video versions: %+v", empty)
	}
	takes := make([]model.DramaTake, 100)
	for i := range takes {
		takes[i] = model.DramaTake{ID: newID(), ProjectID: project, OwnerID: shot, Kind: "shot_video", Version: i + 1}
	}
	takes = append(takes,
		model.DramaTake{ID: "other-image", ProjectID: project, OwnerID: shot, Kind: "shot_image", Version: 1},
		model.DramaTake{ID: "other-shot", ProjectID: project, OwnerID: "other-shot", Kind: "shot_video", Version: 1},
		model.DramaTake{ID: "other-project", ProjectID: "other-project", OwnerID: shot, Kind: "shot_video", Version: 1},
	)
	if err := db.Create(&takes).Error; err != nil {
		t.Fatal(err)
	}
	task, err := s.ExecuteDramaShotMedia(user, project, shot, "video", shotMediaConfirmed(t, s, "submit-with-full-history"))
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Update("status", model.TaskStatusFailed).Error; err != nil {
		t.Fatal(err)
	}
	view := mustShotMedia(t, s)
	if view.TotalTakes != 101 || len(view.Takes) != 100 {
		t.Fatalf("total versions = %d, listed = %d, want 101 and 100", view.TotalTakes, len(view.Takes))
	}
	latest := view.Takes[0]
	if latest.Version != 101 || latest.Status != string(model.TaskStatusFailed) || latest.TaskID != task.ID || view.Takes[99].Version != 2 {
		t.Fatalf("expected newest first, including the actual failed submission: first = %+v, last = %+v", latest, view.Takes[99])
	}
}

func TestDramaShotMediaGeneratesOverlongShotBeforeGuideConfirmation(t *testing.T) {
	s, db, saved := shotMediaFixture(t)
	if err := s.repo.UpdateDramaProduction("drama-project", map[string]any{"guide_step": model.DramaGuideAssets, "stage": model.DramaStageProduce}); err != nil {
		t.Fatal(err)
	}
	const durationMs = 21000
	if err := db.Model(&model.DramaShot{}).Where("id = ?", "real-shot").Update("duration_ms", durationMs).Error; err != nil {
		t.Fatal(err)
	}
	quote, err := s.QuoteDramaShotMedia("user", "drama-project", "real-shot", "video", DramaShotMediaSaveRequest{ExpectedRevision: &saved.Revision, Config: saved.Config})
	if err != nil || !quote.Ready || !quote.Priced || quote.Config.Seconds != saved.Config.Seconds {
		t.Fatalf("overlong shot quote = %+v, %v", quote, err)
	}
	req := shotMediaConfirmed(t, s, "overlong-shot")
	task, err := s.ExecuteDramaShotMedia("user", "drama-project", "real-shot", "video", req)
	if err != nil {
		t.Fatal(err)
	}
	task, err = s.repo.Task(task.ID)
	if err != nil {
		t.Fatal(err)
	}
	var input canvasGenerationInput
	if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil || input.Config.VideoSeconds != "5" {
		t.Fatalf("upstream video duration = %q, %v", input.Config.VideoSeconds, err)
	}
	shot, err := s.repo.DramaShot("drama-project", "real-shot")
	if err != nil || shot.DurationMs != durationMs {
		t.Fatalf("stored shot duration must remain intact: %+v, %v", shot, err)
	}
}

func submitShotVideo(t *testing.T, s *Service, op string) string {
	t.Helper()
	task, err := s.ExecuteDramaShotMedia("user", "drama-project", "real-shot", "video", shotMediaConfirmed(t, s, op))
	if err != nil {
		t.Fatal(err)
	}
	return task.ID
}

func completeShotMedia(t *testing.T, s *Service, db *gorm.DB, taskID, resourceID string) {
	t.Helper()
	stored := persistShotVideoResult(t, s, db, taskID, resourceID)
	if err := s.RegisterTaskOutputFromTask(*stored); err != nil {
		t.Fatal(err)
	}
}

func persistShotVideoResult(t *testing.T, s *Service, db *gorm.DB, taskID, resourceID string) *model.Task {
	t.Helper()
	if err := db.Create(&model.Resource{ID: resourceID, UserID: "user", Kind: "video", Status: model.ResourceStatusReady, MimeType: "video/mp4", DurationMs: 5000}).Error; err != nil {
		t.Fatal(err)
	}
	result, _ := json.Marshal(map[string]any{"mode": "video", "video": map[string]any{"resourceId": resourceID}})
	task, err := s.repo.Task(taskID)
	if err != nil {
		t.Fatal(err)
	}
	// Registration runs on the compacted task, after credentials and attachments have been removed.
	if err := s.saveTaskCompletionWithinStorageQuota(task, result, nil, false); err != nil {
		t.Fatal(err)
	}
	stored, err := s.repo.Task(taskID)
	if err != nil {
		t.Fatal(err)
	}
	return stored
}

func TestDramaShotMediaActiveTaskBlocksEpisodeDelete(t *testing.T) {
	const user, project, episode, shot = "user", "drama-project", "episode", "real-shot"
	s, db, _ := shotMediaFixture(t)
	s.coordinator = platform.NewCoordinatorWithRedis(nil, t.Name())
	if err := s.repo.UpdateDramaProduction(project, map[string]any{"plan_done": true}); err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.DramaEpisode{}).Where("id = ?", episode).Update("number", 1).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&[]model.DramaEpisode{{ID: "second", ProjectID: project, Number: 2}, {ID: "third", ProjectID: project, Number: 3}}).Error; err != nil {
		t.Fatal(err)
	}
	for _, row := range []any{
		&model.DramaShotMedia{ID: "historical-slot", ProjectID: project, EpisodeID: episode, ShotID: "historical-shot", Kind: "image"},
		&model.DramaTake{ID: "historical-take", ProjectID: project, OwnerID: "historical-shot", Kind: "shot_image"},
		&model.DramaJob{ID: "historical-segment-job", ProjectID: project, EpisodeID: episode, ShotID: "historical-segment", Kind: model.DramaJobSegmentVideo, Status: model.DramaJobSucceeded},
		&model.DramaTake{ID: "historical-segment-take", ProjectID: project, OwnerID: "historical-segment", Kind: "video"},
		&model.DramaShotMedia{ID: "other-slot", ProjectID: project, EpisodeID: "second", ShotID: "other-shot", Kind: "image"},
		&model.DramaTake{ID: "other-take", ProjectID: project, OwnerID: "other-shot", Kind: "shot_image"},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	task, err := s.ExecuteDramaShotMedia(user, project, shot, "video", shotMediaConfirmed(t, s, "first"))
	if err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteDramaEpisode(user, project, episode, ""); !isAppErrorStatus(err, 409) {
		t.Fatalf("delete with first video queued: %v", err)
	}
	if err := s.DeleteDramaEpisode(user, project, "third", ""); err != nil {
		t.Fatalf("delete unrelated episode: %v", err)
	}
	completeShotMedia(t, s, db, task.ID, "video-one")
	replacement, err := s.ExecuteDramaShotMedia(user, project, shot, "video", shotMediaConfirmed(t, s, "replacement"))
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", replacement.ID).Update("status", model.TaskStatusRunning).Error; err != nil {
		t.Fatal(err)
	}
	view := mustShotMedia(t, s)
	if _, err := s.AdoptDramaShotMedia(user, project, shot, "video", DramaShotMediaAdoptRequest{ExpectedRevision: &view.Revision, TakeID: view.CurrentTakeID}); err != nil {
		t.Fatal(err)
	}
	confirm := model.DramaEpisodeDefaultTitle(1)
	if err := s.DeleteDramaEpisode(user, project, episode, confirm); !isAppErrorStatus(err, 409) {
		t.Fatalf("confirmed delete while replacement is running: %v", err)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", replacement.ID).Update("status", model.TaskStatusCancelled).Error; err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteDramaEpisode(user, project, episode, confirm); err != nil {
		t.Fatalf("confirmed delete after cancellation: %v", err)
	}
	var slots []model.DramaShotMedia
	if err := db.Where("project_id = ?", project).Find(&slots).Error; err != nil || len(slots) != 1 || slots[0].ID != "other-slot" {
		t.Fatalf("only the surviving episode's shot media may remain: %+v %v", slots, err)
	}
	var takes []model.DramaTake
	if err := db.Where("project_id = ?", project).Find(&takes).Error; err != nil || len(takes) != 1 || takes[0].ID != "other-take" {
		t.Fatalf("only the surviving episode's takes may remain: %+v %v", takes, err)
	}
}

func TestDramaShotMediaNormalizesSelectedModelDuration(t *testing.T) {
	s, db, saved := shotMediaFixture(t)
	duration := VideoDurationConfig{Selection: "range", Min: 6, Max: 15, Step: 4, Default: 6}
	capability := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceVolcengineArkVideo), "seedance-test")
	capability.Video.Duration = duration
	if err := db.Model(&model.ChannelModel{}).Where("id = ?", "video-cm").Update("capability_config_json", mustEncodeModelCapabilityConfig(t, capability)).Error; err != nil {
		t.Fatal(err)
	}
	option := s.dramaModelOption(nil, saved.Config.Model, "video", "", "")
	if want := `{"min":6,"max":15,"step":4}`; option.VideoDuration == nil || option.MaxVideoSeconds != 14 {
		t.Fatalf("duration option = %+v", option)
	} else if data, _ := json.Marshal(option.VideoDuration); string(data) != want {
		t.Fatalf("duration contract = %s, want %s", data, want)
	}
	view := mustShotMedia(t, s)
	if view.Config.Seconds != 6 || view.Revision != saved.Revision {
		t.Fatalf("configured duration should normalize on read without updating the revision: %+v", view)
	}
	draft := view.Config
	draft.Seconds = 7
	quoted, err := s.QuoteDramaShotMedia("user", view.ProjectID, view.ShotID, "video", DramaShotMediaSaveRequest{Config: draft, ExpectedRevision: &view.Revision})
	if err != nil || !quoted.Ready || quoted.Config.Seconds != 10 || quoted.AmountMicrocredits != 10 {
		t.Fatalf("draft quote should use the next available duration: %+v, %v", quoted, err)
	}
	draft.Seconds = 16
	saved, err = s.SaveDramaShotMedia("user", view.ProjectID, view.ShotID, "video", DramaShotMediaSaveRequest{Config: draft, ExpectedRevision: &view.Revision})
	if err != nil || saved.Config.Seconds != 14 {
		t.Fatalf("save should clamp to the last available duration: %+v, %v", saved, err)
	}
	plan, err := s.prepareDramaShotMedia(s.repo, "user", view.ProjectID, view.ShotID, "video", DramaShotMediaActionRequest{ExpectedRevision: &saved.Revision})
	if err != nil || !plan.view.Ready || plan.view.AmountMicrocredits != 14 {
		t.Fatalf("preflight should price the saved duration: %+v, %v", plan.view, err)
	}
	if got := plan.request.Input["config"].(map[string]any)["videoSeconds"]; got != "14" {
		t.Fatalf("provider seconds = %v, want 14", got)
	}
}

func TestDramaShotMediaPreflightUsesAvailableDurationsForExtendedShot(t *testing.T) {
	s, db, saved := shotMediaFixture(t)
	if err := db.Model(&model.DramaShot{}).Where("id = ?", saved.ShotID).Update("duration_ms", 6077).Error; err != nil {
		t.Fatal(err)
	}
	settings, err := json.Marshal(DramaSettings{Settings: production.Settings{Storyboard: production.StoryboardSettings{Pacing: production.PacingFast}}})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.DramaEpisode{}).Where("id = ?", "episode").Updates(map[string]any{
		"source_format": production.SourceScript, "settings_json": string(settings),
	}).Error; err != nil {
		t.Fatal(err)
	}
	capability := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceVolcengineArkVideo), "seedance-test")
	setDurations := func(values []int) {
		t.Helper()
		capability.Video.Duration = VideoDurationConfig{Selection: "enum", Values: values, Default: values[0]}
		if err := db.Model(&model.ChannelModel{}).Where("id = ?", "video-cm").Update("capability_config_json", mustEncodeModelCapabilityConfig(t, capability)).Error; err != nil {
			t.Fatal(err)
		}
	}
	setDurations([]int{5})
	view, err := s.PreflightDramaShotMedia("user", saved.ProjectID, saved.ShotID, "video", DramaShotMediaActionRequest{})
	if err != nil || !view.Ready || !view.Priced || view.Config.Seconds != 5 {
		t.Fatalf("preflight should price the available duration for an extended shot: %+v, %v", view, err)
	}
	setDurations([]int{5, 7})
	draft := saved.Config
	draft.Seconds = 7
	view, err = s.QuoteDramaShotMedia("user", saved.ProjectID, saved.ShotID, "video", DramaShotMediaSaveRequest{Config: draft, ExpectedRevision: &saved.Revision})
	if err != nil || !view.Ready || !view.Priced || view.Config.Seconds != 7 {
		t.Fatalf("preflight should admit a duration that covers the shot: %+v, %v", view, err)
	}
	if err := db.Model(&model.DramaShot{}).Where("id = ?", saved.ShotID).Update("duration_ms", 20522).Error; err != nil {
		t.Fatal(err)
	}
	setDurations([]int{10})
	view, err = s.PreflightDramaShotMedia("user", saved.ProjectID, saved.ShotID, "video", DramaShotMediaActionRequest{})
	if err != nil || !view.Ready || !view.Priced || view.Config.Seconds != 10 {
		t.Fatalf("preflight should price the available duration for a retained long shot: %+v, %v", view, err)
	}
	setDurations([]int{10, 21})
	draft.Seconds = 21
	view, err = s.QuoteDramaShotMedia("user", saved.ProjectID, saved.ShotID, "video", DramaShotMediaSaveRequest{Config: draft, ExpectedRevision: &saved.Revision})
	if err != nil || !view.Ready || !view.Priced || view.Config.Seconds != 21 {
		t.Fatalf("preflight should admit a duration covering the retained long shot: %+v, %v", view, err)
	}
	if err := db.Model(&model.DramaEpisode{}).Where("id = ?", "episode").Update("source_format", production.SourceStoryboard).Error; err != nil {
		t.Fatal(err)
	}
	view, err = s.PreflightDramaShotMedia("user", saved.ProjectID, saved.ShotID, "video", DramaShotMediaActionRequest{})
	if err != nil || !view.Ready || !view.Priced || view.Config.Seconds != 10 {
		t.Fatalf("an imported storyboard keeps its video duration choices: %+v, %v", view, err)
	}
}

func TestDramaShotMediaUsesLogicalModelDuration(t *testing.T) {
	s, db, saved := shotMediaFixture(t)
	capability := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceVolcengineArkVideo), "seedance-test")
	capability.Video.Duration = VideoDurationConfig{Selection: "enum", Values: []int{5, 15}, Default: 5}
	if err := db.Model(&model.ChannelModel{}).Where("id = ?", "video-cm").Update("capability_config_json", mustEncodeModelCapabilityConfig(t, capability)).Error; err != nil {
		t.Fatal(err)
	}
	capability.Video.Duration.Values = []int{5, 10, 15}
	spec, err := CapabilitySpecFromModelCapabilityConfig(capability, "video")
	if err != nil {
		t.Fatal(err)
	}
	// The logical model offers only 5 and 10 seconds. Its preferred route for
	// the default duration cannot generate 10 seconds, but the second route can.
	spec.Options["videoSeconds"] = OptionConstraint{Values: []any{5, 10}}
	specJSON, err := json.Marshal(spec)
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range []any{
		&model.ChannelModel{ID: "ten-second-cm", ChannelID: "channel", ModelKey: "seedance-ten-seconds", Capability: "video", Protocol: model.ChannelInterfaceVolcengineArkVideo, CapabilityConfigJSON: mustEncodeModelCapabilityConfig(t, capability), Enabled: true},
		&model.LogicalModel{ID: "logical-video", Code: "logical-video", Capability: "video", Enabled: true, ActiveRevisionID: "logical-video-revision", PricePolicy: "unified", BillingMode: "per_second", UnitPriceMicrocredits: 1},
		&model.LogicalModelRevision{ID: "logical-video-revision", LogicalModelID: "logical-video", Version: 1, CapabilitySpecJSON: string(specJSON), DefaultOptionsJSON: `{"videoSeconds":5}`},
		&model.LogicalModelRoute{ID: "preferred-route", LogicalModelRevisionID: "logical-video-revision", ChannelModelID: "video-cm", Enabled: true, Priority: 2, Weight: 1},
		&model.LogicalModelRoute{ID: "ten-second-route", LogicalModelRevisionID: "logical-video-revision", ChannelModelID: "ten-second-cm", Enabled: true, Priority: 1, Weight: 1},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	s.invalidateRouteCatalog()
	features := FeatureAvailability{ShortDramaEnabled: true, TaskCenterEnabled: true, CreditsEnabled: true, FrontendModelsEnabled: true}
	if _, err := s.UpdateFeatureAvailability(&model.User{ID: "admin", Role: model.UserRoleAdmin}, features); err != nil {
		t.Fatal(err)
	}

	choice := DramaModelChoice{LogicalModelID: "logical-video"}
	option := s.dramaModelOption(nil, choice, "video", "", "")
	if encoded, _ := json.Marshal(option.VideoDuration); option.MaxVideoSeconds != 10 || string(encoded) != `{"values":[5,10]}` {
		t.Fatalf("duration option = %s, max %d", encoded, option.MaxVideoSeconds)
	}
	draft := saved.Config
	draft.Model, draft.Seconds = choice, 100
	quoted, err := s.QuoteDramaShotMedia("user", saved.ProjectID, saved.ShotID, "video", DramaShotMediaSaveRequest{ExpectedRevision: &saved.Revision, Config: draft})
	if err != nil || !quoted.Ready || quoted.Config.Seconds != 10 || quoted.AmountMicrocredits != 10 {
		t.Fatalf("logical draft quote = %+v, %v", quoted, err)
	}
	saved, err = s.SaveDramaShotMedia("user", saved.ProjectID, saved.ShotID, "video", DramaShotMediaSaveRequest{ExpectedRevision: &saved.Revision, Config: draft})
	if err != nil || saved.Config.Seconds != 10 {
		t.Fatalf("saved logical duration = %+v, %v", saved, err)
	}
	preflight, err := s.PreflightDramaShotMedia("user", saved.ProjectID, saved.ShotID, "video", DramaShotMediaActionRequest{ExpectedRevision: &saved.Revision})
	if err != nil || !preflight.Ready || preflight.Config.Seconds != 10 || preflight.AmountMicrocredits != quoted.AmountMicrocredits {
		t.Fatalf("logical preflight = %+v, %v", preflight, err)
	}
	submitted, err := s.ExecuteDramaShotMedia("user", saved.ProjectID, saved.ShotID, "video", DramaShotMediaActionRequest{ExpectedRevision: &saved.Revision, BaseRevision: &preflight.BaseRevision, ConfirmationToken: preflight.ConfirmationToken, ClientOperationID: "logical-duration"})
	if err != nil {
		t.Fatal(err)
	}
	task, err := s.repo.Task(submitted.ID)
	if err != nil || task.RouteID != "ten-second-route" {
		t.Fatalf("logical task route = %+v, %v", task, err)
	}

	settings := DramaSettings{Settings: production.Settings{AspectRatio: "9:16"}, Models: DramaModels{Video: choice}}
	segment, _, _, err := s.prepareDramaSegment(settings, dramaSegmentDraft{view: DramaSegmentView{DurationMs: 7000}}, model.DramaSegment{}, nil, nil)
	if err != nil || segment.Seconds != 10 || segment.MaxVideoSeconds != 10 {
		t.Fatalf("logical segment request = %+v, %v", segment, err)
	}
}

func TestDramaShotMediaDurationChangeKeepsSubmittedResult(t *testing.T) {
	s, db, original := shotPromptFixture(t)
	task, err := s.ExecuteDramaShotMedia("user", original.ProjectID, original.ShotID, "video", shotMediaConfirmed(t, s, "duration-model-update"))
	if err != nil {
		t.Fatal(err)
	}
	capability := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceVolcengineArkVideo), "seedance-test")
	capability.Video.Duration = VideoDurationConfig{Selection: "enum", Values: []int{6, 10}, Default: 6}
	if err := db.Model(&model.ChannelModel{}).Where("id = ?", "video-cm").Update("capability_config_json", mustEncodeModelCapabilityConfig(t, capability)).Error; err != nil {
		t.Fatal(err)
	}
	completeShotMedia(t, s, db, task.ID, "submitted-duration-video")
	current := mustShotMedia(t, s)
	if current.Config.Seconds != 6 || !strings.Contains(current.Config.Prompt, "00.00—06.00秒") || current.ResourceID != "submitted-duration-video" || current.Status != "ready" {
		t.Fatalf("new duration should apply to the editor while activating the submitted result: %+v", current)
	}
}

func TestDramaShotMediaVideoUsesManualCameraIntentInProviderPrompt(t *testing.T) {
	s, db, saved := shotMediaFixture(t)
	const action = "人物跟随同事推门走出房间"
	if err := db.Model(&model.DramaShot{}).Where("id = ?", "real-shot").Updates(map[string]any{"camera": "跟", "shot_size": "中景"}).Error; err != nil {
		t.Fatal(err)
	}
	config := saved.Config
	config.Prompt = production.ShotVideoPrompt(production.ShotVideoPromptInput{
		Segment:    production.SegmentPromptInput{Shots: []production.SegmentShot{{Camera: "跟", ShotSize: "中景", Action: action}}},
		ShotNumber: 2, Seconds: 5,
	}) + "\n【运镜意图】拉镜头\n【运镜意图】无运镜"
	if _, err := s.SaveDramaShotMedia("user", "drama-project", "real-shot", "video", DramaShotMediaSaveRequest{ExpectedRevision: &saved.Revision, Config: config}); err != nil {
		t.Fatal(err)
	}
	task, err := s.ExecuteDramaShotMedia("user", "drama-project", "real-shot", "video", shotMediaConfirmed(t, s, "camera-override"))
	if err != nil {
		t.Fatal(err)
	}
	stored, err := s.repo.Task(task.ID)
	if err != nil {
		t.Fatal(err)
	}
	var input struct{ Prompt string }
	if err := json.Unmarshal([]byte(stored.InputJSON), &input); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"中景·无运镜】", "运镜要求：固定机位", action} {
		if !strings.Contains(input.Prompt, want) {
			t.Fatalf("missing %q in provider prompt:\n%s", want, input.Prompt)
		}
	}
	for _, unwanted := range []string{"中景·跟】", "跟随主体移动", "沿视轴平稳后拉", "【运镜意图】"} {
		if strings.Contains(input.Prompt, unwanted) {
			t.Fatalf("obsolete %q in provider prompt:\n%s", unwanted, input.Prompt)
		}
	}
}

func TestDramaShotMediaAdmissionOwnsActualShotTaskAndVersion(t *testing.T) {
	s, db, view := shotMediaFixture(t)
	if view.Revision != 1 || view.ShotID != "real-shot" || len(view.Takes) != 0 {
		t.Fatalf("saved = %+v", view)
	}
	request := shotMediaConfirmed(t, s, "shot-video-once")
	var before int64
	db.Model(&model.Task{}).Count(&before)
	if before != 0 {
		t.Fatal("save/preflight submitted generation")
	}
	task, err := s.ExecuteDramaShotMedia("user", "drama-project", "real-shot", "video", request)
	if err != nil {
		t.Fatal(err)
	}
	second, err := s.ExecuteDramaShotMedia("user", "drama-project", "real-shot", "video", request)
	if err != nil || second.ID != task.ID {
		t.Fatalf("idempotent replay = %+v %v", second, err)
	}
	stored, _ := s.repo.Task(task.ID)
	var input struct {
		Metadata map[string]any  `json:"metadata"`
		Images   []providerMedia `json:"referenceImages"`
	}
	if err := json.Unmarshal([]byte(stored.InputJSON), &input); err != nil {
		t.Fatal(err)
	}
	if input.Metadata["dramaShotId"] != "real-shot" || input.Metadata["dramaShotMediaId"] != view.ID || input.Images[0].Role != "first_frame" || input.Images[1].Role != "last_frame" {
		t.Fatalf("request ownership/frames = %+v", input)
	}
	media, err := s.DramaShotMedia("user", "drama-project", "real-shot", "video")
	if err != nil || media.TaskID != task.ID || len(media.Takes) != 1 || media.Takes[0].OwnerID != "real-shot" || media.Takes[0].Kind != "shot_video" || media.Takes[0].TaskID != task.ID || media.Takes[0].ResourceID != "" {
		t.Fatalf("real pending version = %+v %v", media, err)
	}
	var wallet model.CreditAccount
	db.First(&wallet, "user_id = ?", "user")
	if wallet.AvailableMicrocredits != 9995 || wallet.ReservedMicrocredits != 5 {
		t.Fatalf("duplicate reservation: %+v", wallet)
	}
	request.ConfirmationToken = "different"
	if _, err := s.ExecuteDramaShotMedia("user", "drama-project", "real-shot", "video", request); !isAppErrorStatus(err, 409) {
		t.Fatalf("operation payload conflict = %v", err)
	}
	var segments int64
	db.Model(&model.DramaSegment{}).Count(&segments)
	if segments != 0 {
		t.Fatal("independent shot generation created a segment")
	}
}

func TestDramaShotMediaReferenceHashTracksOrderAndRoles(t *testing.T) {
	first := map[string]any{"storageKey": "resource:first", "role": "first_frame"}
	last := map[string]any{"storageKey": "resource:last", "role": "last_frame"}
	refs := []any{first, last}
	input := map[string]any{"referenceImages": refs}
	submitted := dramaShotVideoReferenceHash(input)
	first["name"], first["url"] = "renamed", "https://example.invalid/temporary"
	if dramaShotVideoReferenceHash(input) != submitted {
		t.Fatal("display data changed the reference identity")
	}
	slices.Reverse(refs)
	if dramaShotVideoReferenceHash(input) == submitted {
		t.Fatal("reference order was ignored")
	}
	slices.Reverse(refs)
	first["role"] = "reference_image"
	if dramaShotVideoReferenceHash(input) == submitted {
		t.Fatal("reference role was ignored")
	}
}

func TestDramaShotMediaRegenerationWaitsForAdoption(t *testing.T) {
	s, db, saved := shotMediaFixture(t)
	config := saved.Config
	config.Operation, config.FirstFrameResourceID, config.LastFrameResourceID = "reference_to_video", "", ""
	config.ReferenceResourceIDs = []string{"ref-one", "ref-two"}
	if _, err := s.SaveDramaShotMedia("user", saved.ProjectID, saved.ShotID, "video", DramaShotMediaSaveRequest{ExpectedRevision: &saved.Revision, Config: config}); err != nil {
		t.Fatal(err)
	}
	generate := func(id string) DramaShotMediaView {
		t.Helper()
		task, err := s.ExecuteDramaShotMedia("user", saved.ProjectID, saved.ShotID, "video", shotMediaConfirmed(t, s, id))
		if err != nil {
			t.Fatal(err)
		}
		completeShotMedia(t, s, db, task.ID, id)
		completed, err := s.repo.Task(task.ID)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(completed.InputJSON, `"referenceImages"`) || !strings.Contains(completed.InputJSON, `"dramaShotReferenceHash"`) {
			t.Fatal("completed video must keep the reference digest without the original attachments")
		}
		return mustShotMedia(t, s)
	}
	first := generate("video-one")
	if first.Status != model.DramaMediaReady || first.ResourceID != "video-one" || first.CurrentTakeID == "" {
		t.Fatalf("first video was not adopted: %+v", first)
	}
	episode, err := s.repo.DramaEpisode(saved.ProjectID, saved.EpisodeID)
	if err != nil {
		t.Fatal(err)
	}
	second := generate("video-two")
	if second.Status != model.DramaMediaReady || second.CurrentTakeID != first.CurrentTakeID || second.ResourceID != first.ResourceID || second.PendingTakeID != "" ||
		len(second.Takes) != 2 || second.Takes[0].ResourceID != "video-two" || second.Takes[0].Current || !second.Takes[1].Current {
		t.Fatalf("regeneration must retain the selected version and add to history: %+v", second)
	}
	unchanged, err := s.repo.DramaEpisode(saved.ProjectID, saved.EpisodeID)
	if err != nil || unchanged.Revision != episode.Revision {
		t.Fatalf("regeneration invalidated the selected video: %+v %v", unchanged, err)
	}
	selected, err := s.AdoptDramaShotMedia("user", saved.ProjectID, saved.ShotID, "video", DramaShotMediaAdoptRequest{ExpectedRevision: &second.Revision, TakeID: second.Takes[0].ID})
	if err != nil || selected.ResourceID != "video-two" || !selected.Takes[0].Current {
		t.Fatalf("explicit selection failed: %+v %v", selected, err)
	}
}

func TestDramaShotMediaReplacementAfterCastDetach(t *testing.T) {
	const user, project, episode, shot = "user", "drama-project", "episode", "real-shot"
	for _, tc := range []struct {
		name          string
		inScript      bool
		alreadyStored bool
		readSummary   bool
	}{
		{name: "completion-after-detach"},
		{name: "detached-from-script", inScript: true},
		{name: "repair-stored-version-on-read", alreadyStored: true},
		{name: "repair-stored-version-on-summary", alreadyStored: true, readSummary: true, inScript: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, db, saved := shotMediaFixture(t)
			if err := db.AutoMigrate(&model.DramaCastView{}); err != nil {
				t.Fatal(err)
			}
			cast := model.DramaCast{ID: "actor", ProjectID: project, Kind: "character", Name: "角色", ImageResourceID: "ref-one", ImageStatus: model.DramaMediaReady}
			if err := db.Create(&cast).Error; err != nil {
				t.Fatal(err)
			}
			if tc.inScript {
				if err := db.Model(&model.DramaShot{}).Where("id = ?", shot).Update("cast_ids_json", encodeStringList([]string{cast.ID})).Error; err != nil {
					t.Fatal(err)
				}
			}
			completeShotMedia(t, s, db, submitShotVideo(t, s, "original"), "video-one")
			first := mustShotMedia(t, s)
			config := saved.Config
			config.Operation, config.FirstFrameResourceID, config.LastFrameResourceID = "reference_to_video", "", ""
			config.ReferenceResourceIDs = []string{"ref-one", "ref-two"}
			config.ReferenceSubjects = map[string]string{"ref-one": cast.ID}
			if _, err := s.SaveDramaShotMedia(user, project, shot, "video", DramaShotMediaSaveRequest{ExpectedRevision: &first.Revision, Config: config}); err != nil {
				t.Fatal(err)
			}
			task := persistShotVideoResult(t, s, db, submitShotVideo(t, s, "replacement"), "video-two")
			impact, err := s.DramaCastImpact(user, project, cast.ID)
			if err != nil {
				t.Fatal(err)
			}
			if err := s.DeleteDramaCast(user, project, cast.ID, DeleteDramaCastRequest{ExpectedRevision: &impact.Revision, DeleteScopeToken: impact.DeleteScopeToken}); err != nil {
				t.Fatal(err)
			}
			if tc.alreadyStored {
				// 旧回写只保存了付费结果，媒体仍在排队。
				if err := db.Model(&model.DramaTake{}).Where("task_id = ?", task.ID).Update("resource_id", "video-two").Error; err != nil {
					t.Fatal(err)
				}
				if tc.readSummary {
					_, err = s.DramaShotVideoSummaries(user, project, episode, 0)
				} else {
					mustShotMedia(t, s)
				}
			} else {
				err = s.RegisterTaskOutputFromTask(*task)
			}
			if err != nil {
				t.Fatal(err)
			}
			want := model.DramaMediaReady
			if tc.inScript {
				want = model.DramaMediaStale
			}
			row, err := s.repo.DramaShotMedia(project, shot, "video")
			if err != nil || row.Status != want || row.PendingTakeID != "" || row.CurrentTakeID != first.CurrentTakeID || row.ScriptHash != first.ScriptHash {
				t.Fatalf("replacement left an incorrect slot: %+v %v", row, err)
			}
			view := mustShotMedia(t, s)
			if view.Status != want || view.ResourceID != "video-one" || len(view.Takes) != 2 || view.Takes[0].ResourceID != "video-two" || view.Takes[0].Current {
				t.Fatalf("unexpected replacement history: %+v", view)
			}
			video, err := dramaEpisodeVideoTimeline(s.repo, user, project, episode, "9:16", false)
			if tc.inScript {
				if err == nil {
					t.Fatal("detached cast changed the script but obsolete footage remained usable")
				}
			} else if err != nil || len(video.Timeline.Clips) != 1 || video.Timeline.Clips[0].DirectMedia.ID != "video-one" {
				t.Fatalf("configuration change invalidated adopted footage: %+v %v", video, err)
			}
		})
	}
}

func TestDramaShotMediaConfigEditsPreserveAdoptedVideo(t *testing.T) {
	const user, project, episode, shot = "user", "drama-project", "episode", "real-shot"
	for _, tc := range []struct {
		name       string
		fullConfig bool
		editScript bool
		readopt    bool
	}{
		{name: "prompt"},
		{name: "full-config", fullConfig: true},
		{name: "changed-script", editScript: true},
		{name: "manual-adoption-after-script-change", editScript: true, readopt: true, fullConfig: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, db, _ := shotMediaFixture(t)
			completeShotMedia(t, s, db, submitShotVideo(t, s, "original"), "video-one")
			first := mustShotMedia(t, s)
			if tc.editScript {
				if err := db.Model(&model.DramaShot{}).Where("id = ?", shot).Update("action", "人物坐下").Error; err != nil {
					t.Fatal(err)
				}
			}
			if tc.readopt {
				if _, err := s.AdoptDramaShotMedia(user, project, shot, "video", DramaShotMediaAdoptRequest{ExpectedRevision: &first.Revision, TakeID: first.CurrentTakeID}); err != nil {
					t.Fatal(err)
				}
				if err := db.Model(&model.Task{}).Where("id = ?", submitShotVideo(t, s, "cancelled")).Update("status", model.TaskStatusCancelled).Error; err != nil {
					t.Fatal(err)
				}
			}
			view := mustShotMedia(t, s)
			prompt := "人物缓缓推门，镜头向前移动"
			var err error
			if tc.fullConfig {
				manual := ""
				config := view.Config
				config.Prompt, config.PromptSourceHash = prompt, &manual
				view, err = s.SaveDramaShotMedia(user, project, shot, "video", DramaShotMediaSaveRequest{ExpectedRevision: &view.Revision, Config: config})
			} else {
				view, err = s.SaveDramaShotVideoPrompt(user, project, shot, DramaShotVideoPromptRequest{ExpectedRevision: &view.Revision, Prompt: &prompt})
			}
			if err != nil || view.Config.Prompt != prompt {
				t.Fatalf("save prompt: %q %v", view.Config.Prompt, err)
			}
			checkAdoption := func(view DramaShotMediaView) {
				t.Helper()
				if view.CurrentTakeID != first.CurrentTakeID || view.ResourceID != "video-one" || view.PendingTakeID != "" {
					t.Fatalf("lost original selection: %+v", view)
				}
				timeline, err := dramaEpisodeVideoTimeline(s.repo, user, project, episode, "9:16", false)
				if tc.editScript && !tc.readopt {
					if view.Status != model.DramaMediaStale || err == nil {
						t.Fatalf("obsolete footage became usable: %s %v", view.Status, err)
					}
					return
				}
				if view.Status != model.DramaMediaReady || err != nil || len(timeline.Timeline.Clips) != 1 || timeline.Timeline.Clips[0].DirectMedia.ID != "video-one" {
					t.Fatalf("adopted footage unavailable: %s %+v %v", view.Status, timeline, err)
				}
			}
			checkAdoption(view)
			completeShotMedia(t, s, db, submitShotVideo(t, s, "replacement"), "video-two")
			view = mustShotMedia(t, s)
			checkAdoption(view)
			if len(view.Takes) < 2 || view.Takes[0].ResourceID != "video-two" || view.Takes[0].Current {
				t.Fatalf("missing replacement from history: %+v", view.Takes)
			}
		})
	}
}

func TestDramaShotMediaLegacyReferenceReadRecovery(t *testing.T) {
	for _, compact := range []bool{false, true} {
		t.Run(map[bool]string{true: "compacted", false: "full"}[compact], func(t *testing.T) {
			s, db, saved := shotMediaFixture(t)
			config := saved.Config
			config.Operation, config.FirstFrameResourceID, config.LastFrameResourceID = "reference_to_video", "", ""
			config.ReferenceResourceIDs = []string{"ref-one", "ref-two"}
			if _, err := s.SaveDramaShotMedia("user", saved.ProjectID, saved.ShotID, "video", DramaShotMediaSaveRequest{ExpectedRevision: &saved.Revision, Config: config}); err != nil {
				t.Fatal(err)
			}
			task, err := s.ExecuteDramaShotMedia("user", saved.ProjectID, saved.ShotID, "video", shotMediaConfirmed(t, s, "legacy-references"))
			if err != nil {
				t.Fatal(err)
			}
			stored, err := s.repo.Task(task.ID)
			if err != nil {
				t.Fatal(err)
			}
			var input map[string]any
			if err := json.Unmarshal([]byte(stored.InputJSON), &input); err != nil {
				t.Fatal(err)
			}
			metadata := input["metadata"].(map[string]any)
			delete(metadata, "dramaShotReferenceHash")
			delete(metadata, "dramaShotVideoSeconds")
			encoded, err := json.Marshal(input)
			if err != nil {
				t.Fatal(err)
			}
			raw := string(encoded)
			if compact {
				raw = compactTaskInputJSON(raw)
			}
			if err := db.Create(&model.Resource{ID: "legacy-video", UserID: "user", Kind: "video", Status: model.ResourceStatusReady, MimeType: "video/mp4"}).Error; err != nil {
				t.Fatal(err)
			}
			if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Updates(map[string]any{"status": model.TaskStatusSucceeded, "input_json": raw, "result_json": `{"video":{"resourceId":"legacy-video"}}`}).Error; err != nil {
				t.Fatal(err)
			}
			view := mustShotMedia(t, s)
			if len(view.Takes) != 1 || view.Takes[0].ResourceID != "legacy-video" {
				t.Fatalf("legacy result missing from history: %+v", view)
			}
			if compact {
				if view.Status != model.DramaMediaStale || view.CurrentTakeID != "" {
					t.Fatalf("unverifiable video was automatically adopted: %+v", view)
				}
				view, err = s.AdoptDramaShotMedia("user", saved.ProjectID, saved.ShotID, "video", DramaShotMediaAdoptRequest{ExpectedRevision: &view.Revision, TakeID: view.Takes[0].ID})
			}
			if err != nil || view.Status != model.DramaMediaReady || view.ResourceID != "legacy-video" {
				t.Fatalf("legacy video could not be adopted: %+v %v", view, err)
			}
		})
	}
}

func TestDramaShotMediaCompletionAndAdoptionProtectLatePaidResult(t *testing.T) {
	s, db, _ := shotMediaFixture(t)
	first, err := s.ExecuteDramaShotMedia("user", "drama-project", "real-shot", "video", shotMediaConfirmed(t, s, "first"))
	if err != nil {
		t.Fatal(err)
	}
	completeShotMedia(t, s, db, first.ID, "video-one")
	view, err := s.DramaShotMedia("user", "drama-project", "real-shot", "video")
	if err != nil || view.ResourceID != "video-one" || !view.Takes[0].Current {
		t.Fatalf("first result = %+v %v", view, err)
	}
	second, err := s.ExecuteDramaShotMedia("user", "drama-project", "real-shot", "video", shotMediaConfirmed(t, s, "second"))
	if err != nil {
		t.Fatal(err)
	}
	view, _ = s.DramaShotMedia("user", "drama-project", "real-shot", "video")
	if view.ResourceID != "video-one" || view.CurrentTakeID != view.Takes[1].ID {
		t.Fatal("pending result replaced the selected version")
	}
	if _, err := s.AdoptDramaShotMedia("user", "drama-project", "real-shot", "video", DramaShotMediaAdoptRequest{ExpectedRevision: &view.Revision, TakeID: view.Takes[1].ID}); err != nil {
		t.Fatal(err)
	}
	completeShotMedia(t, s, db, second.ID, "video-two")
	complete := mustShotMedia(t, s)
	if complete.ResourceID != "video-one" || len(complete.Takes) != 2 || complete.Takes[0].ResourceID != "video-two" || complete.Takes[0].Version != 2 || complete.Takes[0].Current {
		t.Fatalf("late result overwrote adoption or vanished: %+v", complete)
	}
	// Replaying completion cannot allocate another version.
	task, _ := s.repo.Task(second.ID)
	if _, err := s.RegisterDramaShotMediaTaskOutput(*task); err != nil || len(mustShotMedia(t, s).Takes) != 2 {
		t.Fatalf("completion replay = %v", err)
	}
	third := submitShotVideo(t, s, "third")
	if _, err := s.RegisterDramaShotMediaTaskOutput(*task); err != nil {
		t.Fatal(err)
	}
	queued := mustShotMedia(t, s)
	if queued.TaskID != third || len(queued.Takes) != 3 || queued.PendingTakeID != queued.Takes[0].ID || queued.Status != model.DramaMediaQueued || queued.ResourceID != "video-one" {
		t.Fatalf("late completion cleared the next submission: %+v", queued)
	}
}

func mustShotMedia(t *testing.T, s *Service) DramaShotMediaView {
	t.Helper()
	view, err := s.DramaShotMedia("user", "drama-project", "real-shot", "video")
	if err != nil {
		t.Fatal(err)
	}
	return view
}

func TestDramaShotMediaReplacementAfterScriptEdit(t *testing.T) {
	const user, project, episode, shot = "user", "drama-project", "episode", "real-shot"
	s, db, _ := shotMediaFixture(t)
	execute := func(op string) *model.Task {
		t.Helper()
		task, err := s.ExecuteDramaShotMedia(user, project, shot, "video", shotMediaConfirmed(t, s, op))
		if err != nil {
			t.Fatal(err)
		}
		return task
	}
	completeShotMedia(t, s, db, execute("original").ID, "video-one")
	if err := db.Model(&model.DramaShot{}).Where("id = ?", shot).Update("action", "人物坐下").Error; err != nil {
		t.Fatal(err)
	}
	replacement := execute("replacement")
	for _, status := range []model.TaskStatus{model.TaskStatusQueued, model.TaskStatusRunning, model.TaskStatusFailed} {
		if err := db.Model(&model.Task{}).Where("id = ?", replacement.ID).Update("status", status).Error; err != nil {
			t.Fatal(err)
		}
		view := mustShotMedia(t, s)
		pending := status != model.TaskStatusFailed
		if view.ResourceID != "video-one" || pending && view.Status != string(status) {
			t.Fatalf("detail during %s replacement: status=%s resource=%s", status, view.Status, view.ResourceID)
		}
		summaries, err := s.DramaShotVideoSummaries(user, project, episode, 0)
		if err != nil || len(summaries) != 1 || summaries[0].Pending != pending || summaries[0].ResourceID != view.ResourceID {
			t.Fatalf("shot strip during %s replacement: %+v %v", status, summaries, err)
		}
		if _, err := dramaEpisodeVideoTimeline(s.repo, user, project, episode, "9:16", false); err == nil {
			t.Fatalf("used obsolete footage during %s replacement", status)
		}
	}
	view := mustShotMedia(t, s)
	if _, err := s.AdoptDramaShotMedia(user, project, shot, "video", DramaShotMediaAdoptRequest{ExpectedRevision: &view.Revision, TakeID: view.CurrentTakeID}); err != nil {
		t.Fatal(err)
	}
	// 手动采用已确认这个旧版本适用新脚本；后续重做连续失败也不应丢失该决定。
	for _, op := range []string{"after-adoption", "retry-after-failure"} {
		if err := db.Model(&model.Task{}).Where("id = ?", execute(op).ID).Update("status", model.TaskStatusCancelled).Error; err != nil {
			t.Fatal(err)
		}
		videos, err := dramaEpisodeVideoTimeline(s.repo, user, project, episode, "9:16", false)
		if err != nil || len(videos.Timeline.Clips) != 1 || videos.Timeline.Clips[0].DirectMedia.ID != "video-one" {
			t.Fatalf("lost manually adopted footage after %s: %+v %v", op, videos, err)
		}
	}
}

func TestDramaShotVideoActivationInvalidatesFinalExactlyOnce(t *testing.T) {
	s, db, _ := shotMediaFixture(t)
	if err := db.Model(&model.DramaEpisode{}).Where("id = ?", "episode").Updates(map[string]any{"revision": 7, "final_resource_id": "existing-final", "stage": model.DramaEpisodeRender}).Error; err != nil {
		t.Fatal(err)
	}
	task, err := s.ExecuteDramaShotMedia("user", "drama-project", "real-shot", "video", shotMediaConfirmed(t, s, "invalidate-final"))
	if err != nil {
		t.Fatal(err)
	}
	completeShotMedia(t, s, db, task.ID, "new-selected-video")
	for replay := 0; replay < 2; replay++ {
		current, err := s.repo.DramaEpisode("drama-project", "episode")
		if err != nil || current.Revision != 8 || current.Stage != model.DramaEpisodeReview || !current.FinalStale || current.FinalResourceID != "existing-final" || !current.VideoRequestsOnly {
			t.Fatalf("activation/replay %d invalidation = %+v %v", replay, current, err)
		}
		stored, _ := s.repo.Task(task.ID)
		if _, err := s.RegisterDramaShotMediaTaskOutput(*stored); err != nil {
			t.Fatal(err)
		}
	}
	view := mustShotMedia(t, s)
	if _, err := s.AdoptDramaShotMedia("user", "drama-project", "real-shot", "video", DramaShotMediaAdoptRequest{ExpectedRevision: &view.Revision, TakeID: view.CurrentTakeID}); err != nil {
		t.Fatal(err)
	}
	current, _ := s.repo.DramaEpisode("drama-project", "episode")
	if current.Revision != 8 {
		t.Fatalf("reselecting identical video invalidated episode again: %+v", current)
	}
	// A different selected take may carry a different fallback duration even
	// when it references the same file; its timeline must get a new revision.
	take := model.DramaTake{ID: newID(), ProjectID: "drama-project", OwnerID: "real-shot", Kind: "shot_video", ResourceID: view.ResourceID, DurationMs: 4321, Version: 2}
	if err := db.Create(&take).Error; err != nil {
		t.Fatal(err)
	}
	view = mustShotMedia(t, s)
	if _, err := s.AdoptDramaShotMedia("user", "drama-project", "real-shot", "video", DramaShotMediaAdoptRequest{ExpectedRevision: &view.Revision, TakeID: take.ID}); err != nil {
		t.Fatal(err)
	}
	current, _ = s.repo.DramaEpisode("drama-project", "episode")
	if current.Revision != 9 {
		t.Fatalf("different selected take retained an old render revision: %+v", current)
	}
}

func TestDramaShotImageAndAudioAdoptionPreserveVideoRenderRevision(t *testing.T) {
	s, db, _ := shotMediaFixture(t)
	for _, kind := range []string{"image", "audio"} {
		resource := model.Resource{ID: kind + "-selected", UserID: "user", Kind: kind, MimeType: kind + "/" + map[string]string{"image": "png", "audio": "mpeg"}[kind], Status: model.ResourceStatusReady}
		take := model.DramaTake{ID: kind + "-take", ProjectID: "drama-project", OwnerID: "real-shot", Kind: "shot_" + kind, ResourceID: resource.ID}
		row := model.DramaShotMedia{ID: kind + "-slot", ProjectID: "drama-project", EpisodeID: "episode", ShotID: "real-shot", Kind: kind, Revision: 1, ConfigJSON: "{}"}
		for _, value := range []any{&resource, &take, &row} {
			if err := db.Create(value).Error; err != nil {
				t.Fatal(err)
			}
		}
		if _, err := s.AdoptDramaShotMedia("user", "drama-project", "real-shot", kind, DramaShotMediaAdoptRequest{ExpectedRevision: &row.Revision, TakeID: take.ID}); err != nil {
			t.Fatal(err)
		}
		current, _ := s.repo.DramaEpisode("drama-project", "episode")
		if current.Revision != 0 || current.Stage != model.DramaEpisodeDone || current.FinalStale {
			t.Fatalf("%s adoption changed the embedded video timeline: %+v", kind, current)
		}
	}
}

func TestDramaShotMediaScriptEditKeepsOutputOnlyInHistory(t *testing.T) {
	s, db, _ := shotMediaFixture(t)
	task, err := s.ExecuteDramaShotMedia("user", "drama-project", "real-shot", "video", shotMediaConfirmed(t, s, "script-edit"))
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.DramaShot{}).Where("id = ?", "real-shot").Updates(map[string]any{"action": "已改成坐下", "updated_at": time.Now()}).Error; err != nil {
		t.Fatal(err)
	}
	completeShotMedia(t, s, db, task.ID, "old-script-video")
	view := mustShotMedia(t, s)
	if view.ResourceID != "" || view.Status != "stale" || len(view.Takes) != 1 || view.Takes[0].ResourceID != "old-script-video" {
		t.Fatalf("stale script activated: %+v", view)
	}
}

func TestDramaShotMediaOwnershipCASAndQuoteChanges(t *testing.T) {
	s, db, view := shotMediaFixture(t)
	for _, scope := range []struct{ user, project, shot, kind string }{{"other", "drama-project", "real-shot", "video"}, {"user", "drama-project", "missing", "video"}, {"user", "drama-project", "real-shot", "binary"}} {
		if _, err := s.DramaShotMedia(scope.user, scope.project, scope.shot, scope.kind); err == nil {
			t.Fatalf("invalid scope accepted: %+v", scope)
		}
	}
	invalid := view.Config
	invalid.LastFrameResourceID = "private"
	if _, err := s.SaveDramaShotMedia("user", "drama-project", "real-shot", "video", DramaShotMediaSaveRequest{ExpectedRevision: &view.Revision, Config: invalid}); err == nil {
		t.Fatal("foreign frame accepted")
	}
	zero := int64(0)
	if _, err := s.SaveDramaShotMedia("user", "drama-project", "real-shot", "video", DramaShotMediaSaveRequest{ExpectedRevision: &zero, Config: view.Config}); !isAppErrorStatus(err, 409) {
		t.Fatalf("stale config accepted: %v", err)
	}
	req := shotMediaConfirmed(t, s, "changed-price")
	if err := db.Model(&model.ChannelModelPriceTier{}).Where("id = ?", "video-tier").Update("unit_price_microcredits", 2).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := s.ExecuteDramaShotMedia("user", "drama-project", "real-shot", "video", req); !isAppErrorStatus(err, 409) {
		t.Fatalf("changed quote accepted: %v", err)
	}
	var count int64
	db.Model(&model.Task{}).Count(&count)
	if count != 0 {
		t.Fatal("stale quote created a task")
	}
}

func TestDramaShotMediaBindingFailureRollsBackTaskAndCredits(t *testing.T) {
	s, db, _ := shotMediaFixture(t)
	req := shotMediaConfirmed(t, s, "rollback")
	if err := db.Callback().Create().Before("gorm:create").Register("reject_shot_take", func(tx *gorm.DB) {
		if tx.Statement.Schema != nil && tx.Statement.Schema.Name == "DramaTake" {
			tx.AddError(errors.New("injected version failure"))
		}
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ExecuteDramaShotMedia("user", "drama-project", "real-shot", "video", req); err == nil {
		t.Fatal("injected failure ignored")
	}
	for _, entity := range []any{&model.Task{}, &model.BillingOrder{}, &model.DramaTake{}} {
		var count int64
		db.Model(entity).Count(&count)
		if count != 0 {
			t.Fatalf("orphaned admission: %T count=%d", entity, count)
		}
	}
	var wallet model.CreditAccount
	db.First(&wallet, "user_id = ?", "user")
	if wallet.AvailableMicrocredits != 10000 || wallet.ReservedMicrocredits != 0 || mustShotMedia(t, s).TaskID != "" {
		t.Fatalf("rollback changed wallet/slot: %+v", wallet)
	}
}

func TestDramaShotMediaConfiguredFramesAreDeletionReferences(t *testing.T) {
	s, _, _ := shotMediaFixture(t)
	refs, err := s.repo.DramaShotMediaResourceReferences("user", []string{"ref-one", "ref-two", "private"})
	if err != nil || len(refs) != 2 || refs[0].ResourceID == "private" || refs[1].ResourceID == "private" {
		t.Fatalf("frame protection = %+v %v", refs, err)
	}
	foreign, err := s.repo.DramaShotMediaResourceReferences("other", []string{"ref-one", "ref-two"})
	if err != nil || len(foreign) != 0 {
		t.Fatalf("cross-user references = %+v %v", foreign, err)
	}
}

func TestDramaShotMediaTerminalFailureRequiresFreshAdmission(t *testing.T) {
	for _, status := range []model.TaskStatus{model.TaskStatusFailed, model.TaskStatusCancelled} {
		t.Run(string(status), func(t *testing.T) {
			s, db, _ := shotMediaFixture(t)
			task, err := s.ExecuteDramaShotMedia("user", "drama-project", "real-shot", "video", shotMediaConfirmed(t, s, "terminal"))
			if err != nil {
				t.Fatal(err)
			}
			pending := mustShotMedia(t, s)
			if _, err := s.SaveDramaShotMedia("user", "drama-project", "real-shot", "video", DramaShotMediaSaveRequest{ExpectedRevision: &pending.Revision, Config: pending.Config}); !isAppErrorStatus(err, 409) {
				t.Fatalf("active task detached by save: %v", err)
			}
			if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Updates(map[string]any{"status": status, "error": "fixture failure"}).Error; err != nil {
				t.Fatal(err)
			}
			view := mustShotMedia(t, s)
			if view.Status != string(status) || view.ResourceID != "" || len(view.Takes) != 1 || view.Takes[0].ResourceID != "" || view.Takes[0].Status != string(status) {
				t.Fatalf("failure created usable output: %+v", view)
			}
			if _, err := s.RetryTask("user", task.ID); !isAppErrorStatus(err, 400) {
				t.Fatalf("generic retry bypassed fresh quote/take: %v", err)
			}
			shotMediaConfirmed(t, s, "fresh-terminal")
			var count int64
			db.Model(&model.Task{}).Count(&count)
			if count != 1 {
				t.Fatal("failure preflight or generic retry created another task")
			}
		})
	}
}

func TestDramaShotMediaTerminalFailureReleasesSettingsWithoutReadRecovery(t *testing.T) {
	for _, status := range []model.TaskStatus{model.TaskStatusFailed, model.TaskStatusCancelled} {
		t.Run(string(status), func(t *testing.T) {
			s, db, _ := shotMediaFixture(t)
			s.coordinator = platform.NewCoordinatorWithRedis(nil, t.Name())
			first, err := s.ExecuteDramaShotMedia("user", "drama-project", "real-shot", "video", shotMediaConfirmed(t, s, "initial-video"))
			if err != nil {
				t.Fatal(err)
			}
			completeShotMedia(t, s, db, first.ID, "retained-video")
			task, err := s.ExecuteDramaShotMedia("user", "drama-project", "real-shot", "video", shotMediaConfirmed(t, s, "terminal-replacement"))
			if err != nil {
				t.Fatal(err)
			}
			if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Updates(map[string]any{"status": status, "error": "fixture failure"}).Error; err != nil {
				t.Fatal(err)
			}
			// 不读取媒体页、不运行登记回调，已存在的 queued 槽位也必须能直接修改配置。
			before, err := s.repo.DramaShotMedia("drama-project", "real-shot", "video")
			if err != nil || before.Status != model.DramaMediaQueued || before.ResourceID != "retained-video" {
				t.Fatalf("failed replacement fixture = %+v %v", before, err)
			}
			style, err := s.DramaEpisodeStyle("user", "drama-project", "episode")
			if err != nil {
				t.Fatal(err)
			}
			style.Settings.StylePrompt = "失败后仍可修改本集画风"
			if _, err := s.UpdateDramaEpisodeStyle("user", "drama-project", "episode", UpdateDramaEpisodeStyleRequest{ExpectedRevision: &style.Revision, ExpectedEpisodeRevision: &style.EpisodeRevision, Settings: &style.Settings}); err != nil {
				t.Fatalf("terminal shot blocked episode settings: %v", err)
			}
			p, err := s.repo.DramaProduction("drama-project")
			if err != nil {
				t.Fatal(err)
			}
			limit := 1
			if _, err := s.UpdateDramaSettings("user", "drama-project", UpdateDramaSettingsRequest{ExpectedRevision: &p.Revision, Generation: &DramaGenerationSettings{ReferenceLimit: &limit}}); err != nil {
				t.Fatalf("terminal shot blocked project settings: %v", err)
			}
			after, err := s.repo.DramaShotMedia("drama-project", "real-shot", "video")
			if err != nil || after.Revision != before.Revision || after.TaskID != before.TaskID || after.CurrentTakeID != before.CurrentTakeID || after.ResourceID != before.ResourceID {
				t.Fatalf("saving settings changed shot binding or selected result: before=%+v after=%+v err=%v", before, after, err)
			}
		})
	}
}

func TestDramaShotMediaOldTerminalTaskKeepsNewSubmissionBusy(t *testing.T) {
	s, db, _ := shotMediaFixture(t)
	first, err := s.ExecuteDramaShotMedia("user", "drama-project", "real-shot", "video", shotMediaConfirmed(t, s, "failed-old-video"))
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", first.ID).Update("status", model.TaskStatusFailed).Error; err != nil {
		t.Fatal(err)
	}
	second, err := s.ExecuteDramaShotMedia("user", "drama-project", "real-shot", "video", shotMediaConfirmed(t, s, "new-video"))
	if err != nil {
		t.Fatal(err)
	}
	oldTask, err := s.repo.Task(first.ID)
	if err != nil {
		t.Fatal(err)
	}
	if handled, err := s.RegisterDramaShotMediaTaskOutput(*oldTask); !handled || err != nil {
		t.Fatalf("late failure callback = %v %v", handled, err)
	}
	for _, completed := range []bool{false, true} {
		if completed {
			completeShotMedia(t, s, db, first.ID, "late-old-video")
		}
		row, err := s.repo.DramaShotMedia("drama-project", "real-shot", "video")
		if err != nil || row.TaskID != second.ID || row.PendingTakeID == "" || row.ResourceID != "" || row.CurrentTakeID != "" {
			t.Fatalf("old callback changed current binding: %+v %v", row, err)
		}
		episodeBusy, err := s.repo.DramaEpisodeSettingsBusy("drama-project", "episode")
		if err != nil || !episodeBusy {
			t.Fatalf("old callback released episode settings during new generation: busy=%v err=%v", episodeBusy, err)
		}
		projectBusy, err := s.repo.DramaGenerationSettingsBusy("drama-project")
		if err != nil || !projectBusy {
			t.Fatalf("old callback released project settings during new generation: busy=%v err=%v", projectBusy, err)
		}
	}
}

func TestDramaShotMediaSuccessHookAndReadRecovery(t *testing.T) {
	for _, useHook := range []bool{true, false} {
		t.Run(map[bool]string{true: "task-output-hook", false: "read-recovery"}[useHook], func(t *testing.T) {
			s, db, _ := shotMediaFixture(t)
			task, err := s.ExecuteDramaShotMedia("user", "drama-project", "real-shot", "video", shotMediaConfirmed(t, s, "recovery"))
			if err != nil {
				t.Fatal(err)
			}
			if err := db.Create(&model.Resource{ID: "hook-result", UserID: "user", Kind: "video", Status: model.ResourceStatusReady, MimeType: "video/mp4"}).Error; err != nil {
				t.Fatal(err)
			}
			if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Updates(map[string]any{"status": model.TaskStatusSucceeded, "result_json": `{"video":{"resourceId":"hook-result"}}`}).Error; err != nil {
				t.Fatal(err)
			}
			if useHook {
				stored, _ := s.repo.Task(task.ID)
				if err := s.RegisterTaskOutputFromTask(*stored); err != nil {
					t.Fatal(err)
				}
			}
			view := mustShotMedia(t, s)
			if view.ResourceID != "hook-result" || view.Status != "ready" || !view.Takes[0].Current {
				t.Fatalf("real task output not reconciled: %+v", view)
			}
		})
	}
}

func TestDramaShotMediaFramesRequireRealProtocolSemantics(t *testing.T) {
	s, _, saved := shotMediaFixture(t)
	for _, item := range []struct {
		protocol string
		ready    bool
	}{{string(model.ChannelInterfaceVolcengineArkVideo), true}, {string(model.ChannelInterfaceXAIVideo), false}, {"missing-shot-protocol", false}} {
		t.Run(item.protocol, func(t *testing.T) {
			shot, _ := s.repo.DramaShot("drama-project", "real-shot")
			input, err := s.dramaShotMediaInput(s.repo, "user", *shot, "video", saved.Config)
			if err != nil {
				t.Fatal(err)
			}
			input["config"].(map[string]any)["interfaceType"] = item.protocol
			err = s.validateDramaShotMediaFrameProtocol(input)
			if (err == nil) != item.ready {
				t.Fatalf("protocol frame validation = %v, expected ready=%v", err, item.ready)
			}
		})
	}
}

func TestDramaShotMediaReferenceCleanupRecheckAndPreflightChange(t *testing.T) {
	s, db, _ := shotMediaFixture(t)
	resource, err := s.repo.ResourceForUser("user", "ref-one")
	if err != nil {
		t.Fatal(err)
	}
	// Simulates a cleanup snapshot taken before a concurrent configuration save.
	if err := s.repo.DeleteDetachedResources([]model.Resource{*resource}, nil); !errors.Is(err, repository.ErrResourceCleanupStillReferenced) {
		t.Fatalf("locked cleanup ignored configured frame: %v", err)
	}
	request := shotMediaConfirmed(t, s, "frame-changed")
	if err := db.Model(&model.Resource{}).Where("id = ?", "ref-one").Update("status", model.ResourceStatusPending).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := s.ExecuteDramaShotMedia("user", "drama-project", "real-shot", "video", request); !isAppErrorStatus(err, 409) {
		t.Fatalf("changed frame admitted: %v", err)
	}
	var count int64
	db.Model(&model.Task{}).Count(&count)
	if count != 0 {
		t.Fatal("changed dependency created task")
	}
}

func TestDramaShotMediaImageAndVideoHaveIndependentRealOutputs(t *testing.T) {
	s, db, video := shotMediaFixture(t)
	capability := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceGrokImage), "grok-image")
	for _, row := range []any{
		&model.ChannelModel{ID: "image-cm", ChannelID: "channel", ModelKey: "grok-image", Capability: "image", Protocol: model.ChannelInterfaceGrokImage, CapabilityConfigJSON: mustEncodeModelCapabilityConfig(t, capability), BillingMode: "fixed_request", PriceConfigured: true, Enabled: true},
		&model.ChannelModelPriceTier{ID: "image-tier", ChannelModelID: "image-cm", SelectorKey: "{}", SelectorJSON: "{}", BillingMode: "fixed_request", UnitPriceMicrocredits: 2, PriceConfigured: true, Enabled: true},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	zero := int64(0)
	image, err := s.SaveDramaShotMedia("user", "drama-project", "real-shot", "image", DramaShotMediaSaveRequest{ExpectedRevision: &zero, Config: DramaShotMediaConfig{Model: DramaModelChoice{ChannelID: "channel", ModelKey: "grok-image"}, Prompt: "人物推门的起幅画面", Operation: "text_to_image", AspectRatio: "1:1", Resolution: "1k"}})
	if err != nil {
		t.Fatal(err)
	}
	preflight, err := s.PreflightDramaShotMedia("user", "drama-project", "real-shot", "image", DramaShotMediaActionRequest{ExpectedRevision: &image.Revision})
	if err != nil || !preflight.Ready || preflight.AmountMicrocredits != 2 {
		t.Fatalf("image preflight = %+v %v", preflight, err)
	}
	task, err := s.ExecuteDramaShotMedia("user", "drama-project", "real-shot", "image", DramaShotMediaActionRequest{ExpectedRevision: &preflight.Revision, BaseRevision: &preflight.BaseRevision, ConfirmationToken: preflight.ConfirmationToken, ClientOperationID: "independent-image"})
	if err != nil || task.Type != "canvas_image" {
		t.Fatalf("image admission = %+v %v", task, err)
	}
	if err := db.Create(&model.Resource{ID: "shot-image", UserID: "user", Kind: "image", Status: model.ResourceStatusReady, MimeType: "image/png"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Updates(map[string]any{"status": model.TaskStatusSucceeded, "result_json": `{"images":[{"resourceId":"shot-image"}]}`}).Error; err != nil {
		t.Fatal(err)
	}
	image, err = s.DramaShotMedia("user", "drama-project", "real-shot", "image")
	if err != nil || image.ResourceID != "shot-image" || image.Status != "ready" || image.Takes[0].Kind != "shot_image" || image.Takes[0].TaskID != task.ID {
		t.Fatalf("real image output = %+v %v", image, err)
	}
	if after := mustShotMedia(t, s); after.Revision != video.Revision || after.ResourceID != "" || len(after.Takes) != 0 {
		t.Fatalf("image generation mutated video slot: %+v", after)
	}
}

func TestDramaShotMediaNonActivatedCompletionClearsQueuedAndUnlocksSettings(t *testing.T) {
	s, db, saved := shotMediaFixture(t)
	req := shotMediaConfirmed(t, s, "stale-activate-check")
	task, err := s.ExecuteDramaShotMedia("user", saved.ProjectID, saved.ShotID, "video", req)
	if err != nil {
		t.Fatal(err)
	}
	// Change shot dialogue after submission so scriptHash diverges and activate becomes false.
	if err := db.Model(&model.DramaShot{}).Where("id = ?", saved.ShotID).Update("dialogue", "提交后改了台词").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.Resource{ID: "finished-video-res", UserID: "user", Kind: "video", Status: model.ResourceStatusReady, MimeType: "video/mp4"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Updates(map[string]any{"status": model.TaskStatusSucceeded, "result_json": `{"videos":[{"resourceId":"finished-video-res"}]}`}).Error; err != nil {
		t.Fatal(err)
	}
	view, err := s.DramaShotMedia("user", saved.ProjectID, saved.ShotID, "video")
	if err != nil {
		t.Fatal(err)
	}
	if view.Status == model.DramaMediaQueued || view.PendingTakeID != "" {
		t.Fatalf("non-activated completion must exit queued and clear pendingTakeId: %+v", view)
	}
	row, err := s.repo.DramaShotMedia(saved.ProjectID, saved.ShotID, "video")
	if err != nil || row.Status == model.DramaMediaQueued || row.PendingTakeID != "" {
		t.Fatalf("stored shot media row remained stuck in queued: %+v %v", row, err)
	}
	if busy, err := s.repo.DramaEpisodeSettingsBusy(saved.ProjectID, saved.EpisodeID); err != nil || busy {
		t.Fatalf("episode settings remained busy after shot media task succeeded: busy=%v err=%v", busy, err)
	}
}

func TestDramaShotVideoAllowsModelWithoutDeclaredResolutions(t *testing.T) {
	s, db, saved := shotMediaFixture(t)
	// Episode explicitly configures 720p; switching a shot to a model without resolutions must NOT re-inherit 720p on readback.
	p, err := s.repo.DramaProduction(saved.ProjectID)
	if err != nil {
		t.Fatal(err)
	}
	epSettings := parseDramaSettings(p.SettingsJSON)
	epSettings.VideoResolution = "720p"
	if err := db.Model(&model.DramaEpisode{}).Where("id = ?", saved.EpisodeID).Update("settings_json", encodeDramaSettings(epSettings)).Error; err != nil {
		t.Fatal(err)
	}
	capability := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceVolcengineArkVideo), "seedance-test")
	capability.Video.Resolutions = nil
	capability.Video.DefaultResolution = ""
	if err := db.Model(&model.ChannelModel{}).Where("id = ?", "video-cm").Update("capability_config_json", mustEncodeModelCapabilityConfig(t, capability)).Error; err != nil {
		t.Fatal(err)
	}
	config := saved.Config
	config.Resolution = ""
	updated, err := s.SaveDramaShotMedia("user", saved.ProjectID, saved.ShotID, "video", DramaShotMediaSaveRequest{
		ExpectedRevision: &saved.Revision,
		Config:           config,
	})
	if err != nil || updated.Config.Resolution != "" {
		t.Fatalf("video model without declared resolutions must save and read back empty resolution (got %q): %+v %v", updated.Config.Resolution, updated, err)
	}
	preflight, err := s.PreflightDramaShotMedia("user", saved.ProjectID, saved.ShotID, "video", DramaShotMediaActionRequest{ExpectedRevision: &updated.Revision})
	if err != nil || !preflight.Ready || preflight.Config.Resolution != "" {
		t.Fatalf("preflight after saving empty resolution on no-resolution model failed: %+v %v", preflight, err)
	}
	config.Resolution = "1080p"
	if _, err := s.SaveDramaShotMedia("user", saved.ProjectID, saved.ShotID, "video", DramaShotMediaSaveRequest{
		ExpectedRevision: &updated.Revision,
		Config:           config,
	}); !isAppErrorStatus(err, 400) {
		t.Fatalf("video model without declared resolutions must reject explicit resolution, got: %v", err)
	}
}

func TestDramaShotMediaLegacyReplacementNonActivatedDoesNotPromoteStaleOldVideo(t *testing.T) {
	s, db, saved := shotMediaFixture(t)
	shot, err := s.repo.DramaShot(saved.ProjectID, saved.ShotID)
	if err != nil {
		t.Fatal(err)
	}
	oldHash := dramaShotScriptHash(*shot)
	// Seed an adopted video generated for oldHash.
	origInput, _ := json.Marshal(map[string]any{"metadata": map[string]any{"source": "drama_shot_media", "dramaShotScriptHash": oldHash}})
	origTask := model.Task{ID: "orig-video-task", UserID: "user", ProjectID: saved.ProjectID, Type: "canvas_video", Status: model.TaskStatusSucceeded, InputJSON: string(origInput)}
	origTake := model.DramaTake{ID: "orig-take", ProjectID: saved.ProjectID, OwnerID: saved.ShotID, Kind: "shot_video", TaskID: origTask.ID, ResourceID: "orig-video-res"}
	origRes := model.Resource{ID: "orig-video-res", UserID: "user", Kind: "video", Status: model.ResourceStatusReady, MimeType: "video/mp4"}
	for _, row := range []any{&origRes, &origTask, &origTake} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	// Now script changes to newHash; a legacy replacement task overwrote slot script_hash to newHash
	// without setting dramaShotHashSource="adopted", and its promptHash diverges so activate=false.
	if err := db.Model(&model.DramaShot{}).Where("id = ?", saved.ShotID).Update("dialogue", "修改后的新剧本台词").Error; err != nil {
		t.Fatal(err)
	}
	updatedShot, err := s.repo.DramaShot(saved.ProjectID, saved.ShotID)
	if err != nil {
		t.Fatal(err)
	}
	newHash := dramaShotScriptHash(*updatedShot)
	if newHash == oldHash {
		t.Fatal("expected script hash to change after dialogue edit")
	}
	newRes := model.Resource{ID: "replacement-video-res", UserID: "user", Kind: "video", Status: model.ResourceStatusReady, MimeType: "video/mp4"}
	legacyInput, _ := json.Marshal(map[string]any{
		"metadata": map[string]any{
			"source":                 "drama_shot_media",
			"dramaShotMediaId":       saved.ID,
			"dramaShotMediaRevision": saved.Revision + 1,
			"dramaShotScriptHash":    newHash,
			"dramaShotPromptHash":    "outdated-prompt-hash",
		},
	})
	legacyTask := model.Task{
		ID: "legacy-replacement-task", UserID: "user", ProjectID: saved.ProjectID, Type: "canvas_video",
		Status: model.TaskStatusSucceeded, InputJSON: string(legacyInput), ResultJSON: `{"videos":[{"resourceId":"replacement-video-res"}]}`,
	}
	legacyTake := model.DramaTake{ID: "legacy-replacement-take", ProjectID: saved.ProjectID, OwnerID: saved.ShotID, Kind: "shot_video", TaskID: legacyTask.ID}
	for _, row := range []any{&newRes, &legacyTask, &legacyTake} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Model(&model.DramaShotMedia{}).Where("id = ?", saved.ID).Updates(map[string]any{
		"revision":        saved.Revision + 1,
		"current_take_id": origTake.ID,
		"resource_id":     origRes.ID,
		"pending_take_id": legacyTake.ID,
		"task_id":         legacyTask.ID,
		"status":          model.DramaMediaQueued,
		"script_hash":     newHash,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := s.RegisterDramaShotMediaTaskOutput(legacyTask); err != nil {
		t.Fatalf("RegisterDramaShotMediaTaskOutput failed: %v", err)
	}
	row, err := s.repo.DramaShotMedia(saved.ProjectID, saved.ShotID, "video")
	if err != nil {
		t.Fatal(err)
	}
	if row.Status != model.DramaMediaStale || row.PendingTakeID != "" || row.ScriptHash != oldHash {
		t.Fatalf("unadopted legacy replacement must not mark old video ready for new script: status=%q pending=%q scriptHash=%q (old=%q new=%q)", row.Status, row.PendingTakeID, row.ScriptHash, oldHash, newHash)
	}
	slots, err := s.repo.DramaEpisodeShotVideoSlots(saved.ProjectID, "user", saved.EpisodeID)
	if err != nil || len(slots) != 1 || slots[0].AdoptedScriptHash == newHash {
		t.Fatalf("old adopted video must not match new script hash in episode slots: %+v %v", slots, err)
	}
}

func TestExecuteDramaShotMediaSucceedsWithSingleDBConnection(t *testing.T) {
	s, db, saved := shotMediaFixture(t)
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	// Force fresh FeatureEnabled DB read inside the ExecuteDramaShotMedia write transaction.
	s.platform = nil
	req := shotMediaConfirmed(t, s, "single-conn-submit")
	s.platform = nil
	done := make(chan error, 1)
	go func() {
		_, execErr := s.ExecuteDramaShotMedia("user", saved.ProjectID, saved.ShotID, "video", req)
		done <- execErr
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("ExecuteDramaShotMedia with MaxOpenConns(1) failed: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("ExecuteDramaShotMedia deadlocked on single-connection DB pool")
	}
}

func TestDramaShotMediaLogicalModelWithColdCatalogAndCooledRoute(t *testing.T) {
	const fallbackRoute = "fallback-route"
	s, db, saved := shotMediaFixture(t)
	// A 404 cools down the preferred model without affecting the fallback on
	// the same channel. This test exercises the local cache without Redis.
	s.coordinator = nil
	s.routeCatalogTTL = time.Minute
	s.routeHealthBlocked = make(map[string]time.Time)
	capability := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceVolcengineArkVideo), "seedance-test")
	capability.Video.Resolutions = nil
	capability.Video.DefaultResolution = ""
	capabilityJSON := mustEncodeModelCapabilityConfig(t, capability)
	if err := db.Model(&model.ChannelModel{}).Where("id = ?", "video-cm").Update("capability_config_json", capabilityJSON).Error; err != nil {
		t.Fatal(err)
	}
	spec, err := CapabilitySpecFromModelCapabilityConfig(capability, "video")
	if err != nil {
		t.Fatal(err)
	}
	specJSON, err := json.Marshal(spec)
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range []any{
		&model.ChannelModel{ID: "fallback-cm", ChannelID: "channel", ModelKey: "seedance-fallback", Capability: "video", Protocol: model.ChannelInterfaceVolcengineArkVideo, CapabilityConfigJSON: capabilityJSON, Enabled: true},
		&model.ChannelModelPriceTier{ID: "fallback-tier", ChannelModelID: "fallback-cm", SelectorKey: "{}", SelectorJSON: "{}", BillingMode: "per_second", UnitPriceMicrocredits: 2, PriceConfigured: true, Enabled: true},
		&model.LogicalModel{ID: "logical-video", Code: "logical-video", Capability: "video", Enabled: true, ActiveRevisionID: "video-revision", PricePolicy: "channel"},
		&model.LogicalModelRevision{ID: "video-revision", LogicalModelID: "logical-video", Version: 1, CapabilitySpecJSON: string(specJSON), DefaultOptionsJSON: `{"videoSeconds":5}`},
		&model.LogicalModelRoute{ID: "preferred-route", LogicalModelRevisionID: "video-revision", ChannelModelID: "video-cm", Enabled: true, Priority: 2, Weight: 1},
		&model.LogicalModelRoute{ID: fallbackRoute, LogicalModelRevisionID: "video-revision", ChannelModelID: "fallback-cm", Enabled: true, Priority: 1, Weight: 1},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	features := FeatureAvailability{ShortDramaEnabled: true, TaskCenterEnabled: true, CreditsEnabled: true, FrontendModelsEnabled: true}
	if _, err := s.UpdateFeatureAvailability(&model.User{ID: "admin", Role: model.UserRoleAdmin}, features); err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)

	draft := saved.Config
	draft.Model = DramaModelChoice{LogicalModelID: "logical-video"}
	for _, resolution := range []string{"auto", "default", "medium", "high"} {
		draft.Resolution = resolution
		quote, err := s.QuoteDramaShotMedia("user", saved.ProjectID, saved.ShotID, "video", DramaShotMediaSaveRequest{
			ExpectedRevision: &saved.Revision, Config: draft,
		})
		if err != nil || !quote.Ready || quote.Config.Resolution != "" || quote.AmountMicrocredits != 5 {
			t.Fatalf("quote for default resolution alias %q = %+v, %v", resolution, quote, err)
		}
	}

	s.invalidateRouteCatalog()
	saved, err = s.SaveDramaShotMedia("user", saved.ProjectID, saved.ShotID, "video", DramaShotMediaSaveRequest{
		ExpectedRevision: &saved.Revision, Config: draft,
	})
	if err != nil || saved.Config.Resolution != "" {
		t.Fatalf("save with one connection and a cold catalog = %+v, %v", saved, err)
	}
	s.blockLogicalRouteForFailure(&model.RouteAttempt{ChannelID: "channel", ChannelModelID: "video-cm", FailureCode: "upstream_404"}, nil)
	preflight, err := s.PreflightDramaShotMedia("user", saved.ProjectID, saved.ShotID, "video", DramaShotMediaActionRequest{})
	if err != nil || !preflight.Ready || preflight.AmountMicrocredits != 10 {
		t.Fatalf("preflight with preferred route cooling down = %+v, %v", preflight, err)
	}
	catalogLoads := 0
	if err := db.Callback().Query().Before("gorm:query").Register("test:transaction-catalog-loads", func(tx *gorm.DB) {
		_, inTransaction := tx.Statement.ConnPool.(gorm.TxCommitter)
		if _, listsModels := tx.Statement.Dest.(*[]model.LogicalModel); inTransaction && listsModels {
			catalogLoads++
		}
	}); err != nil {
		t.Fatal(err)
	}
	submitted, err := s.ExecuteDramaShotMedia("user", saved.ProjectID, saved.ShotID, "video", DramaShotMediaActionRequest{
		ExpectedRevision: &saved.Revision, BaseRevision: &preflight.BaseRevision,
		ConfirmationToken: preflight.ConfirmationToken, ClientOperationID: "cooled-route",
	})
	if err != nil {
		t.Fatal(err)
	}
	if catalogLoads != 1 {
		t.Fatalf("admission loaded the route catalog %d times inside the transaction, want 1", catalogLoads)
	}
	task, err := s.repo.Task(submitted.ID)
	if err != nil || task.RouteID != fallbackRoute {
		t.Fatalf("submitted task = %+v, %v", task, err)
	}
	var input struct {
		Config struct {
			Resolution string `json:"vquality"`
		} `json:"config"`
	}
	if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil || input.Config.Resolution != "" {
		t.Fatalf("submitted resolution = %q, %v", input.Config.Resolution, err)
	}

	s.invalidateRouteCatalog()
	waitCount := sqlDB.Stats().WaitCount
	completeShotMedia(t, s, db, task.ID, "cooled-route-result")
	if got := sqlDB.Stats().WaitCount; got != waitCount {
		t.Fatalf("completion waited for a second connection: WaitCount %d -> %d", waitCount, got)
	}
	if current := mustShotMedia(t, s); current.ResourceID != "cooled-route-result" {
		t.Fatalf("completed video was not adopted: %+v", current)
	}
}

func TestDramaShotMediaLogicalVideoWildcardUsesConcreteRouteOptions(t *testing.T) {
	s, db, saved := shotMediaFixture(t)
	protocol := model.ChannelInterfaceNewAPIChannel2
	capability := DefaultModelCapabilityConfigForModel(string(protocol), "seedance-test")
	capability.Video.Ratios, capability.Video.DefaultRatio = []string{"9:16", "16:9", "*"}, "9:16"
	capability.Video.Resolutions, capability.Video.DefaultResolution = []string{"720p", "1080p", "*"}, "720p"
	if err := db.Model(&model.ChannelModel{}).Where("id = ?", "video-cm").Updates(map[string]any{
		"protocol": protocol, "capability_config_json": mustEncodeModelCapabilityConfig(t, capability),
	}).Error; err != nil {
		t.Fatal(err)
	}
	contract, err := CapabilitySpecFromModelCapabilityConfig(capability, "video")
	if err != nil {
		t.Fatal(err)
	}
	actor := &model.User{ID: "admin", Role: model.UserRoleAdmin}
	request := LogicalModelRequest{
		Code: "logical-video-screen", Name: "逻辑视频模型", Capability: "video", Enabled: true,
		CapabilitySpec: contract, DefaultOptions: map[string]any{"size": "9:16", "vquality": "720p", "videoSeconds": 5},
		PricePolicy: "unified", BillingMode: "fixed_request", UnitPriceMicrocredits: 1,
		Routes: []LogicalRouteRequest{{ChannelModelID: "video-cm", Enabled: true, Weight: 1}},
	}
	features := FeatureAvailability{ShortDramaEnabled: true, TaskCenterEnabled: true, CreditsEnabled: true, FrontendModelsEnabled: true}
	if _, err := s.UpdateFeatureAvailability(actor, features); err != nil {
		t.Fatal(err)
	}

	contract.Options["size"] = OptionConstraint{Values: []any{"*"}}
	contract.Options["vquality"] = OptionConstraint{Values: []any{"*"}}
	logical, err := s.SaveAdminLogicalModel(actor, "", request)
	if err != nil {
		t.Fatal(err)
	}
	choice := DramaModelChoice{LogicalModelID: logical.ID}
	option := s.dramaModelOption(nil, choice, "video", "", "")
	if !slices.Equal(option.VideoRatios, []string{"9:16", "16:9"}) || !slices.Equal(option.VideoResolutions, []string{"720p", "1080p"}) || option.DefaultVideoResolution != "720p" {
		t.Fatalf("wildcard catalog should expose concrete route options and the model default: %+v", option)
	}
	draft := saved.Config
	draft.Model = choice
	draft.Operation = "text_to_video"
	draft.FirstFrameResourceID, draft.LastFrameResourceID = "", ""
	draft.AspectRatio = "16:9"
	draft.Resolution = "1080p"
	updated, err := s.SaveDramaShotMedia("user", saved.ProjectID, saved.ShotID, "video", DramaShotMediaSaveRequest{ExpectedRevision: &saved.Revision, Config: draft})
	if err != nil {
		t.Fatal(err)
	}
	preflight, err := s.PreflightDramaShotMedia("user", saved.ProjectID, saved.ShotID, "video", DramaShotMediaActionRequest{ExpectedRevision: &updated.Revision})
	if err != nil || !preflight.Ready || preflight.Config.AspectRatio != "16:9" || preflight.Config.Resolution != "1080p" {
		t.Fatalf("published wildcard model should allow a concrete shot configuration: %+v, %v", preflight, err)
	}

	contract.Options["size"] = OptionConstraint{Values: []any{"9:16"}}
	contract.Options["vquality"] = OptionConstraint{Values: []any{"720p"}}
	if _, err := s.SaveAdminLogicalModel(actor, logical.ID, request); err != nil {
		t.Fatal(err)
	}
	option = s.dramaModelOption(nil, choice, "video", "", "")
	if !slices.Equal(option.VideoRatios, []string{"9:16"}) || !slices.Equal(option.VideoResolutions, []string{"720p"}) {
		t.Fatalf("finite product options should remain narrower than the route: %+v", option)
	}
}
