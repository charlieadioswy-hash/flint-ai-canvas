package app

import (
	"slices"
	"strings"
	"testing"

	"yingce/backend/internal/model"
)

func TestDramaShotGroupReferencePromptUsesOnlyGroupBindings(t *testing.T) {
	const user, project, episode, last = "user", "drama-project", "episode", "shot-b"
	s, db, first := shotMediaFixture(t)
	if err := db.Create(&model.DramaShot{ID: last, ProjectID: project, EpisodeID: episode, Position: 2, VideoPrompt: "门口亮灯。", DurationMs: 5000}).Error; err != nil {
		t.Fatal(err)
	}
	cast := model.DramaCast{ID: "group-cast", ProjectID: project, Name: "人物", Kind: "character", ImageResourceID: "ref-two"}
	if err := db.Create(&cast).Error; err != nil {
		t.Fatal(err)
	}
	first = mustShotMedia(t, s)
	withReference := DramaShotGroupReferences{ReferenceSlots: []DramaShotReferenceSlot{{AssetID: cast.ID, ResourceID: "ref-two", Name: cast.Name}}}
	prompt := "参考图1抬手。"
	withReference.Prompt = &prompt
	save := DramaShotGroupReferencesRequest{ExpectedRevision: &first.Revision, Mode: "reference_to_video", References: &withReference}
	updated, err := s.SaveDramaShotGroupReferences(user, project, first.ShotID, save)
	if err != nil {
		t.Fatal(err)
	}
	groupPrompt := updated.Config.GroupReferences[save.Mode].Prompt
	if groupPrompt == nil || *groupPrompt != "@[shot-image:ref-two]抬手。" || updated.Config.Prompt != first.Config.Prompt || updated.Config.Operation != first.Config.Operation || updated.Config.FirstFrameResourceID != first.Config.FirstFrameResourceID {
		t.Fatalf("expected a stable group image binding and unchanged single-shot config: %+v", updated.Config)
	}
	config := first.Config
	config.Operation = save.Mode
	group := DramaShotGroupMediaRequest{ShotIDs: []string{first.ShotID, last}, Config: &config}
	quote, err := s.QuoteDramaShotGroupMedia(user, project, episode, group)
	if err != nil || !quote.Ready || !strings.Contains(quote.Config.Prompt, prompt) || !slices.Equal(quote.Config.ReferenceResourceIDs, []string{"ref-two"}) {
		t.Fatalf("group prompt and input use the alternate references: %+v, %v", quote, err)
	}
	config.Operation = "image_to_video"
	quote, err = s.QuoteDramaShotGroupMedia(user, project, episode, group)
	if err != nil || strings.Contains(quote.Config.Prompt, "抬手") || quote.Config.FirstFrameResourceID != first.Config.FirstFrameResourceID {
		t.Fatalf("the reference-mode draft must not affect frame mode: %+v, %v", quote, err)
	}
	if err := db.Model(&cast).Update("image_resource_id", "ref-one").Error; err != nil {
		t.Fatal(err)
	}
	shown := mustShotMedia(t, s).Config.GroupReferences[save.Mode]
	if shown.Prompt == nil || *shown.Prompt != "@[shot-image:ref-one]抬手。" || !slices.Equal(shown.ReferenceResourceIDs, []string{"ref-one"}) {
		t.Fatalf("group prompt and reference should follow the adopted subject image together: %+v", shown)
	}
	save.ExpectedRevision, save.References = &updated.Revision, &DramaShotGroupReferences{}
	updated, err = s.SaveDramaShotGroupReferences(user, project, first.ShotID, save)
	if err != nil {
		t.Fatal(err)
	}
	config.Operation = save.Mode
	quote, err = s.QuoteDramaShotGroupMedia(user, project, episode, group)
	if err != nil || quote.Ready || !strings.Contains(quote.Reason, "以下镜头参考图未就绪或未附带") {
		t.Fatalf("removing an attachment must not silently rebind an existing prompt: %+v, %v", quote, err)
	}
	clear := ""
	withReference.Prompt = &clear
	save.ExpectedRevision, save.References = &updated.Revision, &withReference
	updated, err = s.SaveDramaShotGroupReferences(user, project, first.ShotID, save)
	if err != nil {
		t.Fatal(err)
	}
	groupPrompt = updated.Config.GroupReferences[save.Mode].Prompt
	quote, err = s.QuoteDramaShotGroupMedia(user, project, episode, group)
	if err != nil || !quote.Ready || groupPrompt == nil || *groupPrompt != "" || strings.Contains(quote.Config.Prompt, "抬手") || updated.Config.Prompt != first.Config.Prompt {
		t.Fatalf("clearing only the alternate prompt must retain an empty override: %+v, %v", quote, err)
	}
}

func TestSaveDramaShotGroupReferencesPreservesSingleShotAndFrameRoles(t *testing.T) {
	const user, project, shotID = "user", "drama-project", "real-shot"
	s, db, single := shotMediaFixture(t)
	ready := &model.Resource{ID: "adopted-video", UserID: user, Kind: "video", MimeType: "video/mp4", Status: model.ResourceStatusReady}
	if err := db.Create(ready).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.DramaShotMedia{}).Where("id = ?", single.ID).Updates(map[string]any{"resource_id": ready.ID, "status": "ready", "current_take_id": "adopted-take"}).Error; err != nil {
		t.Fatal(err)
	}
	first, last, clear := "ref-two", "ref-one", ""
	request := DramaShotGroupReferencesRequest{ExpectedRevision: &single.Revision, Mode: "image_to_video", References: &DramaShotGroupReferences{FirstFrameResourceID: &first, ReferenceNames: map[string]string{first: "组首帧"}}}
	saved, err := s.SaveDramaShotGroupReferences(user, project, shotID, request)
	if err != nil {
		t.Fatal(err)
	}
	frames := saved.Config.GroupReferences["image_to_video"]
	if frames.FirstFrameResourceID == nil || *frames.FirstFrameResourceID != first || frames.LastFrameResourceID != nil || saved.Config.Operation != single.Config.Operation || saved.Config.Model != single.Config.Model || saved.Config.FirstFrameResourceID != single.Config.FirstFrameResourceID || saved.ResourceID != ready.ID || saved.CurrentTakeID != "adopted-take" || saved.Status != "ready" {
		t.Fatalf("group first frame overwrote the single shot or the independent tail setting: %+v", saved)
	}
	if _, err := s.SaveDramaShotGroupReferences(user, project, shotID, request); err == nil {
		t.Fatal("a stale revision unexpectedly overwrote group references")
	}
	request.ExpectedRevision, request.References = &saved.Revision, &DramaShotGroupReferences{LastFrameResourceID: &last}
	saved, err = s.SaveDramaShotGroupReferences(user, project, shotID, request)
	if err != nil {
		t.Fatal(err)
	}
	request.ExpectedRevision, request.References = &saved.Revision, &DramaShotGroupReferences{LastFrameResourceID: &clear}
	saved, err = s.SaveDramaShotGroupReferences(user, project, shotID, request)
	if err != nil {
		t.Fatal(err)
	}
	frames = saved.Config.GroupReferences["image_to_video"]
	if frames.FirstFrameResourceID == nil || *frames.FirstFrameResourceID != first || frames.ReferenceNames[first] != "组首帧" || frames.LastFrameResourceID == nil || *frames.LastFrameResourceID != "" {
		t.Fatalf("clearing the tail changed the independently saved first frame: %+v", frames)
	}

	request.ExpectedRevision, request.Mode = &saved.Revision, "reference_to_video"
	request.References = &DramaShotGroupReferences{ReferenceResourceIDs: []string{"not-owned"}}
	if _, err := s.SaveDramaShotGroupReferences(user, project, shotID, request); err == nil {
		t.Fatal("an inaccessible reference unexpectedly saved")
	}
	cast := model.DramaCast{ID: "group-cast", ProjectID: project, Name: "人物", Kind: "character", ImageResourceID: "ref-one"}
	if err := db.Create(&cast).Error; err != nil {
		t.Fatal(err)
	}
	request.References = &DramaShotGroupReferences{ReferenceResourceIDs: []string{"ref-one"}, ReferenceSlots: []DramaShotReferenceSlot{{AssetID: cast.ID, ResourceID: "ref-one", Name: cast.Name}}}
	prompt := "镜头内独立编辑的文字"
	request.Prompt = &prompt
	saved, err = s.SaveDramaShotGroupReferences(user, project, shotID, request)
	if err != nil || saved.Config.Prompt != prompt || saved.Config.Operation != single.Config.Operation || len(saved.Config.GroupReferences["reference_to_video"].ReferenceResourceIDs) != 1 {
		t.Fatalf("alternate references plus shared prompt failed: %+v, %v", saved, err)
	}
	if err := db.Model(&cast).Update("image_resource_id", "ref-two").Error; err != nil {
		t.Fatal(err)
	}
	displayed, err := s.DramaShotMedia(user, project, shotID, "video")
	if err != nil {
		t.Fatal(err)
	}
	shownRefs := displayed.Config.GroupReferences["reference_to_video"].ReferenceResourceIDs
	if len(shownRefs) != 1 || shownRefs[0] != "ref-two" || displayed.Config.FirstFrameResourceID != single.Config.FirstFrameResourceID {
		t.Fatalf("group should display the current adopted reference without changing the single-shot frame: %+v", displayed.Config)
	}
	singleConfig := saved.Config
	singleConfig.GroupReferences = nil
	singleSave, err := s.SaveDramaShotMedia(user, project, shotID, "video", DramaShotMediaSaveRequest{ExpectedRevision: &saved.Revision, Config: singleConfig})
	if err != nil || len(singleSave.Config.GroupReferences) != 2 || singleSave.Config.FirstFrameResourceID != single.Config.FirstFrameResourceID {
		t.Fatalf("single-shot update erased group-specific references: %+v, %v", singleSave, err)
	}
}

func TestSaveDramaShotGroupReferencesAllowsFailedSingleShot(t *testing.T) {
	const user, project, shotID = "user", "drama-project", "real-shot"
	s, db, _ := shotMediaFixture(t)
	task, err := s.ExecuteDramaShotMedia(user, project, shotID, "video", shotMediaConfirmed(t, s, "failed-single-shot-group-refs"))
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(task).Update("status", model.TaskStatusFailed).Error; err != nil {
		t.Fatal(err)
	}
	before := mustShotMedia(t, s)
	frame := "ref-one"
	saved, err := s.SaveDramaShotGroupReferences(user, project, shotID, DramaShotGroupReferencesRequest{ExpectedRevision: &before.Revision, Mode: "image_to_video", References: &DramaShotGroupReferences{FirstFrameResourceID: &frame}})
	if err != nil || saved.PendingTakeID != before.PendingTakeID || saved.TaskID != before.TaskID || saved.Status != "failed" {
		t.Fatalf("group references changed a failed single-shot task or were blocked by it: %+v, %v", saved, err)
	}
}
