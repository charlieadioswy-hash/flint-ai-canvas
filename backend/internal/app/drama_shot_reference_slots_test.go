package app

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"yingce/backend/internal/model"
)

func TestDramaShotMissingAutomaticReferencesKeepNamedSlotsAndBlockAdmission(t *testing.T) {
	s, db := newShotMediaDefaultsFixture(t, "reference_video")
	const user, project, shot = "user", "drama-project", "real-shot"
	for _, cast := range []model.DramaCast{
		{ID: "lead", ProjectID: project, Name: "林禾", Kind: "character"},
		{ID: "key", ProjectID: project, Name: "门钥匙", Kind: "prop"},
		{ID: "door", ProjectID: project, Name: "老宅门厅", Kind: "scene", ImageResourceID: "ref-one", ImageStatus: model.DramaMediaRunning},
	} {
		if err := db.Create(&cast).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Model(&model.DramaShot{}).Where("id = ?", shot).Updates(map[string]any{"cast_ids_json": `["lead"]`, "prop_ids_json": `["key"]`, "scene_cast_id": "door"}).Error; err != nil {
		t.Fatal(err)
	}
	view := mustShotMedia(t, s)
	want := []DramaShotReferenceSlot{{AssetID: "lead", Name: "林禾"}, {AssetID: "key", Name: "门钥匙"}, {AssetID: "door", Name: "老宅门厅", ResourceID: "ref-one"}}
	if !slices.Equal(view.Config.ReferenceSlots, want) || !slices.Equal(view.Config.ReferenceResourceIDs, []string{"ref-one"}) {
		t.Fatalf("unexpected default slots: %+v", view.Config)
	}
	saved, err := s.SaveDramaShotMedia(user, project, shot, "video", DramaShotMediaSaveRequest{ExpectedRevision: &view.Revision, Config: view.Config})
	if err != nil || !slices.Equal(saved.Config.ReferenceSlots, want) {
		t.Fatalf("missing references should be editable and saveable: %+v, %v", saved, err)
	}
	check, err := s.PreflightDramaShotMedia(user, project, shot, "video", DramaShotMediaActionRequest{})
	if err != nil || check.Ready || check.Priced || !strings.Contains(check.Reason, "林禾、门钥匙") {
		t.Fatalf("one ready image must not satisfy missing slots: %+v, %v", check, err)
	}
	if task, err := s.ExecuteDramaShotMedia(user, project, shot, "video", DramaShotMediaActionRequest{ExpectedRevision: &check.Revision, BaseRevision: &check.BaseRevision, ConfirmationToken: "unconfirmed", ClientOperationID: "automatic-missing-references"}); task != nil || !isAppErrorStatus(err, 409) {
		t.Fatalf("missing references started a task: %+v, %v", task, err)
	}
	assertShotReferencesNoTasksOrCharge(t, db)
	text := saved.Config
	text.Operation = "text_to_video"
	quote, err := s.QuoteDramaShotMedia(user, project, shot, "video", DramaShotMediaSaveRequest{ExpectedRevision: &saved.Revision, Config: text})
	if err != nil || !quote.Ready || !slices.Equal(quote.Config.ReferenceSlots, want) {
		t.Fatalf("display-only slots should not block text video: %+v, %v", quote, err)
	}
}

func TestDramaShotCustomMissingReferenceRemapsLegacyBindingOnAdoption(t *testing.T) {
	s, db, view := shotMediaFixture(t)
	const user, project, shot = "user", "drama-project", "real-shot"
	lead := model.DramaCast{ID: "lead", ProjectID: project, Name: "林禾", Kind: "character", ImageResourceID: "ref-one"}
	if err := db.Create(&lead).Error; err != nil {
		t.Fatal(err)
	}
	draft := view.Config
	draft.Operation, draft.FirstFrameResourceID, draft.LastFrameResourceID = "reference_to_video", "", ""
	draft.ReferenceResourceIDs = []string{"ref-one", "ref-two"}
	draft.ReferenceSubjects = map[string]string{"ref-one": lead.ID}
	manual := ""
	draft.Prompt, draft.PromptSourceHash = "@[shot-image:ref-one]拿起钥匙。", &manual
	if _, err := s.SaveDramaShotMedia(user, project, shot, "video", DramaShotMediaSaveRequest{ExpectedRevision: &view.Revision, Config: draft}); err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&lead).Update("image_resource_id", "").Error; err != nil {
		t.Fatal(err)
	}
	missing := mustShotMedia(t, s)
	if len(missing.Config.ReferenceSlots) != 2 || missing.Config.ReferenceSlots[0] != (DramaShotReferenceSlot{AssetID: lead.ID, Name: lead.Name, PreviousResourceID: "ref-one"}) {
		t.Fatalf("legacy references did not expose original asset: %+v", missing.Config.ReferenceSlots)
	}
	missing.Config.ReferenceResourceIDs = []string{"ref-two"}
	saved, err := s.SaveDramaShotMedia(user, project, shot, "video", DramaShotMediaSaveRequest{ExpectedRevision: &missing.Revision, Config: missing.Config})
	if err != nil {
		t.Fatalf("could not save missing manual slot: %v", err)
	}
	check, err := s.PreflightDramaShotMedia(user, project, shot, "video", DramaShotMediaActionRequest{})
	if err != nil || check.Ready || !strings.Contains(check.Reason, lead.Name) {
		t.Fatalf("manual missing slot did not block: %+v, %v", check, err)
	}
	text := saved.Config
	text.Operation = "text_to_video"
	quote, err := s.QuoteDramaShotMedia(user, project, shot, "video", DramaShotMediaSaveRequest{ExpectedRevision: &saved.Revision, Config: text})
	if err != nil || quote.Ready || !strings.Contains(quote.Reason, lead.Name) {
		t.Fatalf("text draft still explicitly relies on missing image: %+v, %v", quote, err)
	}
	text.Prompt = "@[shot-image:ref-two]出现在镜头里。"
	quote, err = s.QuoteDramaShotMedia(user, project, shot, "video", DramaShotMediaSaveRequest{ExpectedRevision: &saved.Revision, Config: text})
	if err != nil || !quote.Ready {
		t.Fatalf("text draft does not reference the missing slot: %+v, %v", quote, err)
	}
	if err := db.Create(&model.Resource{ID: "lead-replacement", UserID: user, Kind: "image", Status: model.ResourceStatusReady, MimeType: "image/png"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&lead).Updates(map[string]any{"image_resource_id": "lead-replacement", "image_status": model.DramaMediaRunning}).Error; err != nil {
		t.Fatal(err)
	}
	plan, err := s.prepareDramaShotMedia(s.repo, user, project, shot, "video", DramaShotMediaActionRequest{ExpectedRevision: &saved.Revision})
	if err != nil || !plan.view.Ready || !slices.Equal(plan.view.Config.ReferenceResourceIDs, []string{"lead-replacement", "ref-two"}) || !strings.Contains(plan.request.Prompt, "参考图1拿起钥匙") {
		t.Fatalf("adoption failed to restore slot order and prompt binding: %+v, %v", plan.view, err)
	}
}

func TestDramaShotLegacyUnavailableStandaloneReferenceGetsNamedSlot(t *testing.T) {
	s, db, view := shotMediaFixture(t)
	config := view.Config
	config.Operation, config.FirstFrameResourceID, config.LastFrameResourceID = "reference_to_video", "", ""
	config.ReferenceResourceIDs = []string{"ref-one", "ref-two"}
	config.ReferenceNames = map[string]string{"ref-one": "门厅布局图"}
	if _, err := s.SaveDramaShotMedia("user", view.ProjectID, view.ShotID, "video", DramaShotMediaSaveRequest{ExpectedRevision: &view.Revision, Config: config}); err != nil {
		t.Fatal(err)
	}
	if err := db.Delete(&model.Resource{}, "id = ?", "ref-one").Error; err != nil {
		t.Fatal(err)
	}
	missing := mustShotMedia(t, s)
	if len(missing.Config.ReferenceSlots) != 2 || missing.Config.ReferenceSlots[0] != (DramaShotReferenceSlot{Name: "门厅布局图", PreviousResourceID: "ref-one"}) {
		t.Fatalf("unavailable standalone reference must appear by name: %+v", missing.Config.ReferenceSlots)
	}
	preflight, err := s.PreflightDramaShotMedia("user", view.ProjectID, view.ShotID, "video", DramaShotMediaActionRequest{})
	if err != nil || preflight.Ready || !strings.Contains(preflight.Reason, "门厅布局图") {
		t.Fatalf("unavailable standalone reference did not block: %+v, %v", preflight, err)
	}
	text := missing.Config
	text.Operation = "text_to_video"
	manual := ""
	text.Prompt, text.PromptSourceHash = "@[shot-image:ref-two]出现在镜头里。", &manual
	if _, err := s.SaveDramaShotMedia("user", view.ProjectID, view.ShotID, "video", DramaShotMediaSaveRequest{ExpectedRevision: &missing.Revision, Config: text}); err != nil {
		t.Fatalf("unused historical attachment blocked text setup: %v", err)
	}
	task, err := s.ExecuteDramaShotMedia("user", view.ProjectID, view.ShotID, "video", shotMediaConfirmed(t, s, "text-with-unused-legacy-slot"))
	if err != nil {
		t.Fatalf("unused historical attachment blocked text generation: %v", err)
	}
	var input struct{ ReferenceImages []any }
	if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil || len(input.ReferenceImages) != 0 {
		t.Fatalf("text request contained image attachments: %+v, %v", input, err)
	}
}

func TestDramaShotLegacySlotCanSharePreviousAndAdoptedResource(t *testing.T) {
	s, db, view := shotMediaFixture(t)
	const user, kind, oldLeadImage, sharedImage = "user", "video", "ref-one", "ref-two"
	lead := model.DramaCast{ID: "lead", ProjectID: view.ProjectID, Name: "林禾", Kind: "character", ImageResourceID: oldLeadImage}
	prop := model.DramaCast{ID: "key", ProjectID: view.ProjectID, Name: "门钥匙", Kind: "prop", ImageResourceID: sharedImage}
	if err := db.Create(&[]model.DramaCast{lead, prop}).Error; err != nil {
		t.Fatal(err)
	}
	draft := view.Config
	draft.Operation, draft.FirstFrameResourceID, draft.LastFrameResourceID = "reference_to_video", "", ""
	draft.ReferenceResourceIDs = []string{prop.ImageResourceID, lead.ImageResourceID}
	draft.ReferenceSubjects = map[string]string{lead.ImageResourceID: lead.ID, prop.ImageResourceID: prop.ID}
	if _, err := s.SaveDramaShotMedia(user, view.ProjectID, view.ShotID, kind, DramaShotMediaSaveRequest{ExpectedRevision: &view.Revision, Config: draft}); err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&lead).Update("image_resource_id", prop.ImageResourceID).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&prop).Update("image_resource_id", "").Error; err != nil {
		t.Fatal(err)
	}
	missing := mustShotMedia(t, s)
	want := []DramaShotReferenceSlot{
		{AssetID: prop.ID, Name: prop.Name, PreviousResourceID: sharedImage},
		{AssetID: lead.ID, Name: lead.Name, ResourceID: sharedImage, PreviousResourceID: oldLeadImage},
	}
	if !slices.Equal(missing.Config.ReferenceSlots, want) {
		t.Fatalf("old and current resource bindings were not preserved: %+v", missing.Config.ReferenceSlots)
	}
	quote, err := s.QuoteDramaShotMedia(user, view.ProjectID, view.ShotID, kind, DramaShotMediaSaveRequest{ExpectedRevision: &missing.Revision, Config: missing.Config})
	if err != nil || quote.Ready || !strings.Contains(quote.Reason, prop.Name) {
		t.Fatalf("unchanged editor config should identify the missing prop: %+v, %v", quote, err)
	}
	draft = missing.Config
	draft.ReferenceSlots = draft.ReferenceSlots[1:]
	draft.ReferenceResourceIDs = []string{sharedImage}
	draft.ReferenceSubjects = map[string]string{sharedImage: lead.ID}
	if _, err := s.SaveDramaShotMedia(user, view.ProjectID, view.ShotID, kind, DramaShotMediaSaveRequest{ExpectedRevision: &missing.Revision, Config: draft}); err != nil {
		t.Fatalf("removing the missing slot should save the remaining reference: %v", err)
	}
}

func TestDramaShotImageSlotsKeepConcreteSubjectVersions(t *testing.T) {
	s, db, view := shotMediaFixture(t)
	const user, kind = "user", "image"
	lead := model.DramaCast{ID: "lead", ProjectID: view.ProjectID, Name: "林禾", Kind: "character", ImageResourceID: "current-image"}
	if err := db.Create(&lead).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.Resource{ID: lead.ImageResourceID, UserID: user, Kind: "image", Status: model.ResourceStatusReady, MimeType: "image/png"}).Error; err != nil {
		t.Fatal(err)
	}
	zero := int64(0)
	config := DramaShotMediaConfig{
		Operation: "image_to_image", Prompt: "林禾站在门厅。", AspectRatio: "1:1", Resolution: "1k",
		ReferenceResourceIDs: []string{"ref-one", "ref-two"},
		ReferenceSubjects:    map[string]string{"ref-one": lead.ID, "ref-two": lead.ID},
		ReferenceNames:       map[string]string{"ref-one": "林禾旧照", "ref-two": "林禾侧脸"},
	}
	if _, err := s.SaveDramaShotMedia(user, view.ProjectID, view.ShotID, kind, DramaShotMediaSaveRequest{ExpectedRevision: &zero, Config: config}); err != nil {
		t.Fatal(err)
	}
	if err := db.Delete(&model.Resource{}, "id = ?", "ref-one").Error; err != nil {
		t.Fatal(err)
	}
	image, err := s.DramaShotMedia(user, view.ProjectID, view.ShotID, kind)
	want := []DramaShotReferenceSlot{{Name: "林禾旧照", PreviousResourceID: "ref-one"}, {Name: "林禾侧脸", ResourceID: "ref-two"}}
	if err != nil || !slices.Equal(image.Config.ReferenceSlots, want) {
		t.Fatalf("legacy historical selection changed: %+v, %v", image.Config, err)
	}
	quote, err := s.QuoteDramaShotMedia(user, view.ProjectID, view.ShotID, kind, DramaShotMediaSaveRequest{ExpectedRevision: &image.Revision, Config: image.Config})
	if err != nil || quote.Ready || !strings.Contains(quote.Reason, "林禾旧照") {
		t.Fatalf("missing concrete image should block admission: %+v, %v", quote, err)
	}
	config = image.Config
	config.ReferenceSlots = []DramaShotReferenceSlot{{AssetID: lead.ID, ResourceID: "ref-two", Name: "林禾侧脸"}, {AssetID: lead.ID, ResourceID: lead.ImageResourceID, Name: "林禾新照"}}
	config.ReferenceResourceIDs = []string{"ref-two", lead.ImageResourceID}
	saved, err := s.SaveDramaShotMedia(user, view.ProjectID, view.ShotID, kind, DramaShotMediaSaveRequest{ExpectedRevision: &image.Revision, Config: config})
	if err != nil || !slices.Equal(saved.Config.ReferenceResourceIDs, config.ReferenceResourceIDs) || saved.Config.ReferenceSubjects["ref-two"] != lead.ID {
		t.Fatalf("current asset image replaced an explicit historical variant: %+v, %v", saved.Config, err)
	}
}
