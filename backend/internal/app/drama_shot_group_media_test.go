package app

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"yingce/backend/internal/model"
)

func TestDramaShotGroupMediaRebasesOrderedReferencesAndSeparatesHistory(t *testing.T) {
	const user, project, episode = "user", "drama-project", "episode"
	s, db, first := shotMediaFixture(t)
	if err := db.Create(&[]model.DramaShot{
		{ID: "shot-b", ProjectID: project, EpisodeID: episode, Position: 2, SegmentIndex: 1, DurationMs: 3500},
		{ID: "shot-c", ProjectID: project, EpisodeID: episode, Position: 3, SegmentIndex: 1, DurationMs: 5000},
		{ID: "outside-episode", ProjectID: project, EpisodeID: "elsewhere", Position: 3, DurationMs: 5000},
	}).Error; err != nil {
		t.Fatal(err)
	}
	for _, draft := range []struct {
		id, prompt string
		refs       []string
		revision   int64
	}{
		{"real-shot", "参考图2在门外停下。", []string{"ref-one", "ref-two"}, first.Revision},
		{"shot-b", "参考图1说：开门。参考图2回头。", []string{"ref-two", "ref-one"}, 0},
	} {
		config := first.Config
		config.Prompt, config.Operation = draft.prompt, "reference_to_video"
		config.FirstFrameResourceID, config.LastFrameResourceID = "", ""
		config.ReferenceResourceIDs = draft.refs
		if _, err := s.SaveDramaShotMedia(user, project, draft.id, "video", DramaShotMediaSaveRequest{ExpectedRevision: &draft.revision, Config: config}); err != nil {
			t.Fatal(err)
		}
	}
	for _, selection := range [][]string{
		{"real-shot", "shot-c"}, {"real-shot", "outside-episode"}, {"real-shot", "real-shot"},
	} {
		if _, err := s.DramaShotGroupMedia(user, project, episode, selection, ""); !isAppErrorStatus(err, 400) {
			t.Fatalf("invalid selection %v: %v", selection, err)
		}
	}
	selection := []string{"shot-b", "real-shot"}
	group, err := s.DramaShotGroupMedia(user, project, episode, selection, "")
	if err != nil || !slices.Equal(group.ShotIDs, []string{"real-shot", "shot-b"}) || group.Config.Seconds != 9 || group.DurationMs != 8500 || group.TotalTakes != 0 {
		t.Fatalf("group view = %+v, %v", group, err)
	}
	config := first.Config
	config.Operation, config.Seconds = "reference_to_video", 5
	req := DramaShotGroupMediaRequest{ShotIDs: selection, Config: &config}
	config.Seconds = 61
	rejected, err := s.QuoteDramaShotGroupMedia(user, project, episode, req)
	if err != nil || rejected.Ready || rejected.Config.Seconds != 61 || !strings.Contains(rejected.Reason, "所选时长为 61 秒") {
		t.Fatalf("unsupported duration must be reported without changing the draft: %+v, %v", rejected, err)
	}
	config.Seconds = 5
	quote, err := s.QuoteDramaShotGroupMedia(user, project, episode, req)
	if err != nil || !quote.Ready || !quote.Priced || quote.ConfirmationToken == "" {
		t.Fatalf("group quote = %+v, %v", quote, err)
	}
	firstLine := "参考图2在门外停下。"
	secondLine := "参考图2说：开门。参考图1回头。"
	prompt := quote.Config.Prompt
	if !slices.Equal(quote.Config.ReferenceResourceIDs, []string{"ref-one", "ref-two"}) || !strings.Contains(prompt, firstLine) || strings.Index(prompt, firstLine) >= strings.Index(prompt, secondLine) {
		t.Fatalf("wrong references or prompt order: %v, %s", quote.Config.ReferenceResourceIDs, prompt)
	}
	req.DramaShotMediaActionRequest = DramaShotMediaActionRequest{ExpectedRevision: &quote.Revision, BaseRevision: &quote.BaseRevision, ConfirmationToken: quote.ConfirmationToken, ClientOperationID: "group-one"}
	task, err := s.ExecuteDramaShotGroupMedia(user, project, episode, req)
	if err != nil || task.Prompt != prompt {
		t.Fatalf("executed group = %+v, %v", task, err)
	}
	replay, err := s.ExecuteDramaShotGroupMedia(user, project, episode, req)
	if err != nil || replay.ID != task.ID {
		t.Fatalf("identical group replay = %+v, %v", replay, err)
	}
	stored, err := s.repo.Task(task.ID)
	if err != nil {
		t.Fatal(err)
	}
	var input canvasGenerationInput
	if err := json.Unmarshal([]byte(stored.InputJSON), &input); err != nil || len(input.ReferenceImages) != 2 ||
		input.ReferenceImages[0].StorageKey != "resource:ref-one" || input.ReferenceImages[1].StorageKey != "resource:ref-two" {
		t.Fatalf("provider input did not preserve attachment order: %+v, %v", input.ReferenceImages, err)
	}
	completeShotMedia(t, s, db, task.ID, "group-video")
	same, err := s.DramaShotGroupMedia(user, project, episode, []string{"real-shot", "shot-b"}, "")
	if err != nil || same.ShotID != group.ShotID || same.TotalTakes != 1 || !same.Takes[0].Current || same.Takes[0].ResourceID != "group-video" {
		t.Fatalf("same group did not recover a ready version: %+v, %v", same, err)
	}
	other, err := s.DramaShotGroupMedia(user, project, episode, []string{"shot-b", "shot-c"}, "")
	if err != nil || other.ShotID == same.ShotID || other.TotalTakes != 0 || mustShotMedia(t, s).TotalTakes != 0 {
		t.Fatalf("different groups and the solo shot must not share versions: %+v, %v", other, err)
	}
	req.DramaShotMediaActionRequest = DramaShotMediaActionRequest{}
	quote, err = s.QuoteDramaShotGroupMedia(user, project, episode, req)
	if err != nil || !quote.Ready {
		t.Fatalf("second group quote = %+v, %v", quote, err)
	}
	req.DramaShotMediaActionRequest = DramaShotMediaActionRequest{ExpectedRevision: &quote.Revision, BaseRevision: &quote.BaseRevision, ConfirmationToken: quote.ConfirmationToken, ClientOperationID: "group-two"}
	task, err = s.ExecuteDramaShotGroupMedia(user, project, episode, req)
	if err != nil {
		t.Fatal(err)
	}
	member := mustShotMedia(t, s)
	changed := "参考图2回到屋内。"
	if _, err := s.SaveDramaShotVideoPrompt(user, project, member.ShotID, DramaShotVideoPromptRequest{ExpectedRevision: &member.Revision, Prompt: &changed}); err != nil {
		t.Fatal(err)
	}
	completeShotMedia(t, s, db, task.ID, "late-group-video")
	edited, err := s.DramaShotGroupMedia(user, project, episode, selection, "")
	if err != nil || edited.TotalTakes != 2 || edited.Takes[0].ResourceID != "late-group-video" || edited.Takes[0].Current || edited.CurrentTakeID != same.CurrentTakeID {
		t.Fatalf("late group result must remain accessible without overwriting the selected version: %+v, %v", edited, err)
	}
	takes := make([]model.DramaTake, 101)
	for i := range takes {
		takes[i] = model.DramaTake{ID: newID(), ProjectID: project, OwnerID: group.ShotID, Kind: "shot_video", Version: i + 3}
	}
	if err := db.Create(&takes).Error; err != nil {
		t.Fatal(err)
	}
	firstPage, err := s.DramaShotGroupMedia(user, project, episode, selection, "")
	if err != nil || len(firstPage.Takes) != 100 || firstPage.TotalTakes != 103 || firstPage.NextBeforeTakeID == "" {
		t.Fatalf("group first history window = (%d, %d, %q), %v", len(firstPage.Takes), firstPage.TotalTakes, firstPage.NextBeforeTakeID, err)
	}
	lastPage, err := s.DramaShotGroupMedia(user, project, episode, selection, firstPage.NextBeforeTakeID)
	if err != nil || len(lastPage.Takes) != 3 || lastPage.TotalTakes != 103 || lastPage.NextBeforeTakeID != "" || lastPage.Takes[0].Version != 3 || lastPage.Takes[2].Version != 1 {
		t.Fatalf("group last history window = %+v, %v", lastPage.Takes, err)
	}
}

func TestDramaShotGroupMediaMissingModelAndAssetsAllowPromptEdit(t *testing.T) {
	const user, project, episode = "user", "drama-project", "episode"
	s, db := newShotMediaDefaultsFixture(t, "reference_video")
	if err := db.Create(&model.DramaShot{ID: "shot-b", ProjectID: project, EpisodeID: episode, Position: 2, VideoPrompt: "推近门锁", DurationMs: 5000}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.DramaCast{ID: "key", ProjectID: project, Kind: "prop", Name: "门钥匙"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.DramaShot{}).Where("id = ?", "real-shot").Update("prop_ids_json", `["key"]`).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.ChannelModel{}).Where("id = ?", "video-cm").Update("enabled", false).Error; err != nil {
		t.Fatal(err)
	}
	ids := []string{"real-shot", "shot-b"}
	view, err := s.DramaShotGroupMedia(user, project, episode, ids, "")
	if err != nil || !strings.Contains(view.Reason, "门钥匙") || view.Config.Prompt == "" {
		t.Fatalf("missing inputs should still return a group prompt: %+v, %v", view, err)
	}
	if strings.Contains(view.Config.Prompt, "仅生成当前一个镜头") || !strings.Contains(view.Config.Prompt, "连续视频，共 2 个镜头") {
		t.Fatalf("the generated shot bodies must use the shared timeline: %s", view.Config.Prompt)
	}
	zero := int64(0)
	prompt := "拿出门钥匙，说：开门。"
	saved, err := s.SaveDramaShotVideoPrompt(user, project, "real-shot", DramaShotVideoPromptRequest{ExpectedRevision: &zero, Prompt: &prompt})
	if err != nil || saved.Config.Prompt != prompt || saved.Revision != 1 || len(saved.Config.ReferenceSlots) == 0 {
		t.Fatalf("prompt-only edit failed with missing dependencies: %+v, %v", saved, err)
	}
	if _, err := s.SaveDramaShotVideoPrompt(user, project, "real-shot", DramaShotVideoPromptRequest{ExpectedRevision: &zero, Prompt: &prompt}); !isAppErrorStatus(err, 409) {
		t.Fatalf("stale prompt revision was accepted: %v", err)
	}
	view, err = s.DramaShotGroupMedia(user, project, episode, ids, "")
	if err != nil || !strings.Contains(view.Config.Prompt, prompt) {
		t.Fatalf("group view did not pick up the saved shot text: %+v, %v", view, err)
	}
	quote, err := s.QuoteDramaShotGroupMedia(user, project, episode, DramaShotGroupMediaRequest{ShotIDs: ids})
	if err != nil || quote.Ready || quote.ConfirmationToken != "" || !strings.Contains(quote.Reason, "门钥匙") {
		t.Fatalf("missing inputs must still block the provider request: %+v, %v", quote, err)
	}
}

func TestDramaShotGroupMediaChecksSubjectsAndOnlyAttachesBoundaryFrames(t *testing.T) {
	const user, project, episode = "user", "drama-project", "episode"
	s, db, first := shotMediaFixture(t)
	for _, row := range []any{
		&model.DramaShot{ID: "shot-b", ProjectID: project, EpisodeID: episode, Position: 2, VideoPrompt: "角色走到门边", DurationMs: 5000},
		&model.DramaShotMedia{ID: "ending-shot-image", ProjectID: project, EpisodeID: episode, ShotID: "shot-b", Kind: "image", ResourceID: "ref-two", Status: model.DramaMediaReady},
		&model.DramaCast{ID: "actor-a", ProjectID: project, Kind: "character", Name: "林禾", ImageResourceID: "ref-one"},
		&model.DramaCast{ID: "actor-b", ProjectID: project, Kind: "character", Name: "杨晨", ImageResourceID: "ref-one"},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	config := first.Config
	config.Operation = "image_to_video"
	ids := []string{"real-shot", "shot-b"}
	req := DramaShotGroupMediaRequest{ShotIDs: ids, Config: &config}
	quote, err := s.QuoteDramaShotGroupMedia(user, project, episode, req)
	if err != nil || !quote.Ready || quote.Config.FirstFrameResourceID != "ref-one" || quote.Config.LastFrameResourceID != "ref-two" || len(quote.Config.ReferenceResourceIDs) != 0 {
		t.Fatalf("only configured leading and adopted ending frames may attach: %+v, %v", quote, err)
	}
	config.Operation, config.FirstFrameResourceID, config.LastFrameResourceID = "reference_to_video", "", ""
	config.ReferenceResourceIDs = []string{"ref-one"}
	config.Prompt = "参考图1回头。"
	save := func(shotID string, revision int64, subjectID string) DramaShotMediaView {
		t.Helper()
		config.ReferenceSubjects = nil
		if subjectID != "" {
			config.ReferenceSubjects = map[string]string{"ref-one": subjectID}
		}
		view, err := s.SaveDramaShotMedia(user, project, shotID, "video", DramaShotMediaSaveRequest{ExpectedRevision: &revision, Config: config})
		if err != nil {
			t.Fatal(err)
		}
		return view
	}
	first = save("real-shot", first.Revision, "")
	save("shot-b", 0, "actor-b")
	quote, err = s.QuoteDramaShotGroupMedia(user, project, episode, req)
	if err != nil || !quote.Ready || quote.Config.ReferenceSubjects["ref-one"] != "actor-b" {
		t.Fatalf("the subject assignment from the later shot must survive: %+v, %v", quote, err)
	}
	save("real-shot", first.Revision, "actor-a")
	quote, err = s.QuoteDramaShotGroupMedia(user, project, episode, req)
	if err != nil || quote.Ready || !strings.Contains(quote.Reason, "不同主体") {
		t.Fatalf("conflicting subject assignments must block submission: %+v, %v", quote, err)
	}
}

func TestDramaShotGroupMediaResolvesLegacyReferenceNamesInOtherVideoModes(t *testing.T) {
	const user, project, episode = "user", "drama-project", "episode"
	s, db, first := shotMediaFixture(t)
	for _, row := range []any{
		&model.DramaShot{ID: "shot-b", ProjectID: project, EpisodeID: episode, Position: 2, VideoPrompt: "另一头的门打开了", DurationMs: 5000},
		&model.DramaCast{ID: "lead", ProjectID: project, Kind: "character", Name: "林禾", ImageResourceID: "ref-one"},
		&model.DramaCast{ID: "other-lead", ProjectID: project, Kind: "character", Name: "杨晨", ImageResourceID: "ref-one", Position: 1},
		&model.DramaCast{ID: "door", ProjectID: project, Kind: "scene", Name: "老宅门口", ImageResourceID: "ref-two"},
		&model.Resource{ID: "boundary-image", UserID: user, Kind: "image", Status: model.ResourceStatusReady, MimeType: "image/png", Width: 640, Height: 480, Size: 50},
		&model.DramaShotMedia{ID: "boundary-slot", ProjectID: project, EpisodeID: episode, ShotID: first.ShotID, Kind: "image", ResourceID: "boundary-image", Status: model.DramaMediaReady},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	config := first.Config
	config.Operation = "reference_to_video"
	config.FirstFrameResourceID, config.LastFrameResourceID = "", ""
	config.Prompt = "@[shot-image:ref-one]走向参考图2。"
	config.ReferenceResourceIDs = []string{"ref-one", "ref-two"}
	config.ReferenceSubjects = map[string]string{"ref-one": "lead"}
	saved, err := s.SaveDramaShotMedia(user, project, first.ShotID, "video", DramaShotMediaSaveRequest{ExpectedRevision: &first.Revision, Config: config})
	if err != nil || len(saved.Config.ReferenceNames) != 0 || len(saved.Config.ReferenceSlots) != 0 {
		t.Fatalf("expected a legacy configuration with image subjects and no stored names: %+v, %v", saved.Config, err)
	}

	for _, mode := range []string{"text_to_video", "image_to_video"} {
		t.Run(mode, func(t *testing.T) {
			config.Operation = mode
			quote, err := s.QuoteDramaShotGroupMedia(user, project, episode, DramaShotGroupMediaRequest{ShotIDs: []string{first.ShotID, "shot-b"}, Config: &config})
			if err != nil || !quote.Ready || !strings.Contains(quote.Config.Prompt, "林禾走向老宅门口。") || len(quote.Config.ReferenceResourceIDs) > 0 {
				t.Fatalf("expected explicit and inferred subjects in the prompt without ordinary image attachments: %+v, %v", quote, err)
			}
		})
	}
}
