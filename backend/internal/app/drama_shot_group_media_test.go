package app

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"unicode/utf8"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
)

func TestDramaShotGroupMediaRebasesOrderedReferencesAndSeparatesHistory(t *testing.T) {
	const user, project, episode = "user", "drama-project", "episode"
	s, db, first := shotMediaFixture(t)
	if err := db.Model(&model.DramaShot{}).Where("id = ?", "real-shot").Update("dialogue", "本句不在送审稿中。").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&[]model.DramaShot{
		{ID: "shot-b", ProjectID: project, EpisodeID: episode, Position: 2, SegmentIndex: 1, DurationMs: 3500, Dialogue: "开门。"},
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
		{"real-shot", "参考图2在门外停下。\n【首帧约束】沿用参考图3的人物站位。", []string{"ref-one", "ref-two"}, first.Revision},
		{"shot-b", "参考图1（压低声音）：“开门。”\n参考图2回头。", []string{"ref-two", "ref-one"}, 0},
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
	secondLine := "参考图2（压低声音）：“开门。”\n参考图1回头。"
	prompt := quote.Config.Prompt
	if !slices.Equal(quote.Config.ReferenceResourceIDs, []string{"ref-one", "ref-two"}) || !strings.Contains(prompt, firstLine) || strings.Index(prompt, firstLine) >= strings.Index(prompt, secondLine) {
		t.Fatalf("wrong references or prompt order: %v, %s", quote.Config.ReferenceResourceIDs, prompt)
	}
	if strings.Contains(prompt, "【首帧约束】") || strings.Contains(prompt, "参考图3") {
		t.Fatalf("an unused frame constraint must not affect the group prompt: %s", prompt)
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
	if err := db.Model(&model.DramaShot{}).Where("id = ?", "shot-b").Updates(map[string]any{"dialogue": "关门。", "duration_ms": 5000}).Error; err != nil {
		t.Fatal(err)
	}
	shots, err := s.repo.DramaShots(episode)
	if err != nil {
		t.Fatal(err)
	}
	videos, err := s.dramaJianyingSelectedVideos(user, project, episode, []string{same.CurrentTakeID}, shots, dramaShotsBySegment(shots), true)
	if err != nil || len(videos) != 1 {
		t.Fatalf("select historical group = %+v, %v", videos, err)
	}
	subtitles := dramaSegmentCaptions(videos[0].Shots, 0, 5000000)
	if !videos[0].CaptionsOmitted || len(subtitles) != 1 || subtitles[0].Text != "开门。" || subtitles[0].StartUs != 2941176 {
		t.Fatalf("historical subtitles should use submitted dialogue, order and duration: %+v", subtitles)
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

func TestDramaShotGroupMediaMarksUnboundShotOrdinal(t *testing.T) {
	const user, project, episode = "user", "drama-project", "episode"
	s, db, first := shotMediaFixture(t)
	if err := db.Create(&model.DramaShot{ID: "shot-b", ProjectID: project, EpisodeID: episode, Position: 2, DurationMs: 5000}).Error; err != nil {
		t.Fatal(err)
	}
	config := first.Config
	config.Operation = "reference_to_video"
	config.FirstFrameResourceID, config.LastFrameResourceID = "", ""
	for _, draft := range []struct {
		shotID, resourceID, prompt string
		revision                   int64
	}{
		{first.ShotID, "ref-one", "参考图1走向参考图2。", first.Revision},
		{"shot-b", "ref-two", "参考图1回头。", 0},
	} {
		config.Prompt, config.ReferenceResourceIDs = draft.prompt, []string{draft.resourceID}
		if _, err := s.SaveDramaShotMedia(user, project, draft.shotID, "video", DramaShotMediaSaveRequest{ExpectedRevision: &draft.revision, Config: config}); err != nil {
			t.Fatal(err)
		}
	}
	quote, err := s.QuoteDramaShotGroupMedia(user, project, episode, DramaShotGroupMediaRequest{ShotIDs: []string{first.ShotID, "shot-b"}, Config: &config})
	if err != nil || quote.Ready || quote.ConfirmationToken != "" || !strings.Contains(quote.Reason, "镜头 2 的参考图2") {
		t.Fatalf("the unbound local ordinal must block generation: %+v, %v", quote, err)
	}
	prompt := quote.Config.Prompt
	if !slices.Equal(quote.Config.ReferenceResourceIDs, []string{"ref-one", "ref-two"}) ||
		!strings.Contains(prompt, "参考图1走向〔缺少参考图2〕。") || !strings.Contains(prompt, "参考图2回头。") {
		t.Fatalf("the unbound ordinal must stay distinct from the valid group ordinal: %s", prompt)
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

func TestDramaShotGroupMediaSingleFrameModelDoesNotInferTail(t *testing.T) {
	const user, project, episode = "user", "drama-project", "episode"
	s, db, first := shotMediaFixture(t)
	const provider = model.ChannelInterfaceXAIVideo
	if err := db.Model(&model.ChannelModel{}).Where("id = ?", "video-cm").Updates(map[string]any{"protocol": provider, "capability_config_json": mustEncodeModelCapabilityConfig(t, DefaultModelCapabilityConfigForModel(string(provider), "seedance-test"))}).Error; err != nil {
		t.Fatal(err)
	}
	for _, row := range []any{
		&model.DramaShot{ID: "shot-b", ProjectID: project, EpisodeID: episode, Position: 2, VideoPrompt: "走到门边", DurationMs: 5000},
		&model.DramaShotMedia{ID: "ending-shot-image", ProjectID: project, EpisodeID: episode, ShotID: "shot-b", Kind: "image", ResourceID: "ref-two", Status: model.DramaMediaReady},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	config := first.Config
	quote, err := s.QuoteDramaShotGroupMedia(user, project, episode, DramaShotGroupMediaRequest{ShotIDs: []string{first.ShotID, "shot-b"}, Config: &config})
	if err != nil || !quote.Ready || quote.Config.FirstFrameResourceID != "ref-one" || quote.Config.LastFrameResourceID != "" {
		t.Fatalf("single-frame provider should quote without the inferred tail: %+v, %v", quote, err)
	}
	empty, tail, revision := "", "ref-two", int64(0)
	for _, item := range []struct {
		shotID string
		at     *int64
		refs   DramaShotGroupReferences
	}{
		{first.ShotID, &first.Revision, DramaShotGroupReferences{FirstFrameResourceID: &empty}},
		{"shot-b", &revision, DramaShotGroupReferences{LastFrameResourceID: &tail}},
	} {
		if _, err := s.SaveDramaShotGroupReferences(user, project, item.shotID, DramaShotGroupReferencesRequest{ExpectedRevision: item.at, Mode: "image_to_video", References: &item.refs}); err != nil {
			t.Fatal(err)
		}
	}
	quote, err = s.QuoteDramaShotGroupMedia(user, project, episode, DramaShotGroupMediaRequest{ShotIDs: []string{first.ShotID, "shot-b"}, Config: &config})
	if err != nil || quote.Ready || quote.Config.FirstFrameResourceID != "" || !strings.Contains(quote.Reason, "尾帧") {
		t.Fatalf("a tail alone must not be treated as a starting image: %+v, %v", quote, err)
	}
}

func TestDramaShotGroupMediaPreservesBoundaryFrameSubjects(t *testing.T) {
	const user, project, episode, last = "user", "drama-project", "episode", "shot-b"
	s, db, first := shotMediaFixture(t)
	for _, row := range []any{
		&model.DramaShot{ID: last, ProjectID: project, EpisodeID: episode, Position: 2, VideoPrompt: "走到门边", DurationMs: 5000},
		&model.DramaCast{ID: "actor", ProjectID: project, Kind: "character", Name: "林禾"},
		&model.DramaCast{ID: "door", ProjectID: project, Kind: "scene", Name: "老宅门口"},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	config := first.Config
	config.ReferenceNames = map[string]string{"ref-one": "开场站位"}
	config.ReferenceSubjects = map[string]string{"ref-one": "actor"}
	if _, err := s.SaveDramaShotMedia(user, project, first.ShotID, "video", DramaShotMediaSaveRequest{ExpectedRevision: &first.Revision, Config: config}); err != nil {
		t.Fatal(err)
	}
	tail, revision := "ref-two", int64(0)
	refs := DramaShotGroupReferences{
		LastFrameResourceID: &tail,
		ReferenceNames:      map[string]string{tail: "收尾构图"},
		ReferenceSubjects:   map[string]string{tail: "door"},
	}
	if _, err := s.SaveDramaShotGroupReferences(user, project, last, DramaShotGroupReferencesRequest{ExpectedRevision: &revision, Mode: "image_to_video", References: &refs}); err != nil {
		t.Fatal(err)
	}
	quote, err := s.QuoteDramaShotGroupMedia(user, project, episode, DramaShotGroupMediaRequest{ShotIDs: []string{first.ShotID, last}, Config: &config})
	if err != nil || !quote.Ready || quote.Config.ReferenceSubjects["ref-one"] != "actor" || quote.Config.ReferenceSubjects[tail] != "door" ||
		quote.Config.ReferenceNames["ref-one"] != "开场站位" || quote.Config.ReferenceNames[tail] != "收尾构图" ||
		!strings.Contains(quote.Config.Prompt, "首帧对应林禾") || !strings.Contains(quote.Config.Prompt, "尾帧对应老宅门口") {
		t.Fatalf("combined frames should preserve names and their assigned assets: %+v, %v", quote, err)
	}
}

func TestDramaShotGroupMediaRoutesFramesToCompatibleLogicalChannel(t *testing.T) {
	const user, project, episode, last = "user", "drama-project", "episode", "shot-b"
	s, db, first := shotMediaFixture(t)
	xai := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceXAIVideo), "grok-imagine-video")
	for _, row := range []any{
		&model.DramaShot{ID: last, ProjectID: project, EpisodeID: episode, Position: 2, VideoPrompt: "走到门边", DurationMs: 5000},
		&model.DramaShotMedia{ID: "ending-shot-image", ProjectID: project, EpisodeID: episode, ShotID: last, Kind: "image", ResourceID: "ref-two", Status: model.DramaMediaReady},
		&model.ChannelModel{ID: "video-xai-cm", ChannelID: "channel", ModelKey: "grok-imagine-video", Capability: "video", Protocol: model.ChannelInterfaceXAIVideo, Enabled: true, CapabilityConfigJSON: mustEncodeModelCapabilityConfig(t, xai)},
		&model.ChannelModelPriceTier{ID: "video-xai-tier", ChannelModelID: "video-xai-cm", SelectorKey: "{}", SelectorJSON: "{}", BillingMode: "per_second", UnitPriceMicrocredits: 2, PriceConfigured: true, Enabled: true},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	ark := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceVolcengineArkVideo), "seedance-test")
	contract, err := CapabilitySpecFromModelCapabilityConfig(ark, "video")
	if err != nil {
		t.Fatal(err)
	}
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin}
	if _, err := s.UpdateFeatureAvailability(admin, FeatureAvailability{ShortDramaEnabled: true, TaskCenterEnabled: true, CreditsEnabled: true, FrontendModelsEnabled: true}); err != nil {
		t.Fatal(err)
	}
	logical, err := s.SaveAdminLogicalModel(admin, "", LogicalModelRequest{
		Code: "logical-video-frames", Name: "Video frames", Capability: "video", Enabled: true,
		CapabilitySpec: contract, DefaultOptions: map[string]any{"size": "9:16", "vquality": "720p", "videoSeconds": 5, "videoGenerateAudio": false},
		PricePolicy: "channel",
		Routes: []LogicalRouteRequest{
			{ChannelModelID: "video-xai-cm", Enabled: true, Weight: 1, Priority: 2},
			{ChannelModelID: "video-cm", Enabled: true, Weight: 1, Priority: 1},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	config := first.Config
	config.Model = DramaModelChoice{LogicalModelID: logical.ID}
	profile, err := s.dramaVideoProfileFor(s.repo, config.Model)
	if err != nil || profile.video == nil || profile.video.providerID != string(model.ChannelInterfaceXAIVideo) {
		t.Fatalf("generic capability profile should use the higher priority xAI route: %+v, %v", profile.video, err)
	}
	req := DramaShotGroupMediaRequest{ShotIDs: []string{first.ShotID, last}, Config: &config}
	checkQuote := func(wantTail string, wantPrice int64) {
		t.Helper()
		quote, err := s.QuoteDramaShotGroupMedia(user, project, episode, req)
		if err != nil || !quote.Ready || !quote.Priced || quote.Config.FirstFrameResourceID != "ref-one" || quote.Config.LastFrameResourceID != wantTail || quote.AmountMicrocredits != wantPrice {
			t.Fatalf("logical group quote: %+v, %v", quote, err)
		}
	}
	checkQuote("ref-two", 5)
	tail, revision := "ref-two", int64(0)
	view, err := s.SaveDramaShotGroupReferences(user, project, last, DramaShotGroupReferencesRequest{ExpectedRevision: &revision, Mode: "image_to_video", References: &DramaShotGroupReferences{LastFrameResourceID: &tail}})
	if err != nil {
		t.Fatal(err)
	}
	checkQuote("ref-two", 5)
	tail = ""
	if _, err := s.SaveDramaShotGroupReferences(user, project, last, DramaShotGroupReferencesRequest{ExpectedRevision: &view.Revision, Mode: "image_to_video", References: &DramaShotGroupReferences{LastFrameResourceID: &tail}}); err != nil {
		t.Fatal(err)
	}
	checkQuote("", 10)
}

func TestDramaShotGroupMediaUsesAlternateReferenceRoles(t *testing.T) {
	const user, project, episode, last = "user", "drama-project", "episode", "shot-b"
	s, db, first := shotMediaFixture(t)
	for _, row := range []any{
		&model.DramaShot{ID: last, ProjectID: project, EpisodeID: episode, Position: 2, VideoPrompt: "走到门边", DurationMs: 5000},
		&model.DramaShotMedia{ID: "ending-shot-image", ProjectID: project, EpisodeID: episode, ShotID: last, Kind: "image", ResourceID: "ref-two", Status: model.DramaMediaReady},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	custom := true
	config := first.Config
	config.GroupReferences = map[string]DramaShotGroupReferences{"reference_to_video": {ReferenceResourceIDs: []string{"ref-two"}, CustomReferenceSelection: &custom}}
	raw, err := json.Marshal(config)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.DramaShotMedia{}).Where("id = ?", first.ID).Update("config_json", string(raw)).Error; err != nil {
		t.Fatal(err)
	}
	group := DramaShotGroupMediaRequest{ShotIDs: []string{first.ShotID, last}, Config: &config}
	config.Operation = "reference_to_video"
	quote, err := s.QuoteDramaShotGroupMedia(user, project, episode, group)
	if err != nil || !quote.Ready || !slices.Equal(quote.Config.ReferenceResourceIDs, []string{"ref-two"}) || quote.Config.FirstFrameResourceID != "" {
		t.Fatalf("group ignored its alternate reference images: %+v, %v", quote, err)
	}
	if current := mustShotMedia(t, s).Config; current.Operation != "image_to_video" || current.FirstFrameResourceID != "ref-one" || len(current.ReferenceResourceIDs) > 0 {
		t.Fatalf("alternate roles changed the single-shot settings: %+v", current)
	}
	if err := db.Create(&model.DramaShotMedia{
		ID: "last-video", ProjectID: project, EpisodeID: episode, ShotID: last, Kind: "video", Revision: 1,
		ConfigJSON: `{"operation":"image_to_video","groupReferences":{"image_to_video":{"lastFrameResourceId":""}}}`,
	}).Error; err != nil {
		t.Fatal(err)
	}
	config.Operation = "image_to_video"
	quote, err = s.QuoteDramaShotGroupMedia(user, project, episode, group)
	if err != nil || !quote.Ready || quote.Config.FirstFrameResourceID != "ref-one" || quote.Config.LastFrameResourceID != "" {
		t.Fatalf("cleared group tail must override the adopted storyboard image: %+v, %v", quote, err)
	}
	if err := db.Model(&model.DramaShotMedia{}).Where("id = ?", "last-video").Update("config_json", `{"operation":"image_to_video","groupReferences":{"image_to_video":{"firstFrameResourceId":"ref-one"}}}`).Error; err != nil {
		t.Fatal(err)
	}
	quote, err = s.QuoteDramaShotGroupMedia(user, project, episode, group)
	if err != nil || !quote.Ready || quote.Config.LastFrameResourceID != "ref-two" {
		t.Fatalf("changing a shot's first frame must leave its implicit tail available: %+v, %v", quote, err)
	}
}

func TestDramaShotGroupMediaUsesNamesForRemovedSingleShotReferences(t *testing.T) {
	const user, project, episode, last = "user", "drama-project", "episode", "shot-b"
	s, db, first := shotMediaFixture(t)
	if err := db.Create(&model.DramaShot{ID: last, ProjectID: project, EpisodeID: episode, Position: 2, VideoPrompt: "门口的灯亮了。", DurationMs: 5000}).Error; err != nil {
		t.Fatal(err)
	}
	custom, manual := true, ""
	config := first.Config
	config.Operation, config.FirstFrameResourceID = "reference_to_video", ""
	config.ReferenceResourceIDs = []string{"ref-one"}
	config.ReferenceNames = map[string]string{"ref-one": "旧钥匙"}
	config.Prompt, config.PromptSourceHash = "拿出@[shot-image:ref-one]。", &manual
	config.GroupReferences = map[string]DramaShotGroupReferences{"reference_to_video": {ReferenceResourceIDs: []string{"ref-two"}, CustomReferenceSelection: &custom}}
	save := func() {
		t.Helper()
		raw, err := json.Marshal(config)
		if err != nil {
			t.Fatal(err)
		}
		if err := db.Model(&model.DramaShotMedia{}).Where("id = ?", first.ID).Update("config_json", string(raw)).Error; err != nil {
			t.Fatal(err)
		}
	}
	save()
	group := DramaShotGroupMediaRequest{ShotIDs: []string{first.ShotID, last}, Config: &config}
	quote, err := s.QuoteDramaShotGroupMedia(user, project, episode, group)
	if err != nil || !quote.Ready || !strings.Contains(quote.Config.Prompt, "拿出旧钥匙。") || !slices.Equal(quote.Config.ReferenceResourceIDs, []string{"ref-two"}) {
		t.Fatalf("the group must use its own attachments while preserving the shot's prose: %+v, %v", quote, err)
	}
	if current := mustShotMedia(t, s).Config; current.Prompt != config.Prompt || !slices.Equal(current.ReferenceResourceIDs, config.ReferenceResourceIDs) {
		t.Fatalf("the group changed the single-shot prompt or attachments: %+v", current)
	}
	config.Prompt += "看向@[shot-image:unrelated]。"
	save()
	quote, err = s.QuoteDramaShotGroupMedia(user, project, episode, group)
	if err != nil || quote.Ready || !strings.Contains(quote.Reason, "以下镜头参考图未就绪或未附带") {
		t.Fatalf("an unrelated image token must still block the quote: %+v, %v", quote, err)
	}
}

func TestDramaShotGroupMediaReservesPromptBudgetForShotBodies(t *testing.T) {
	const user, project, episode = "user", "drama-project", "episode"
	s, db, first := shotMediaFixture(t)
	const promptLimit = 2000
	capability := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceVolcengineArkVideo), "seedance-test")
	capability.Video.References.PromptMaxChars = promptLimit
	if err := db.Model(&model.ChannelModel{}).Where("id = ?", "video-cm").Update("capability_config_json", mustEncodeModelCapabilityConfig(t, capability)).Error; err != nil {
		t.Fatal(err)
	}
	p, err := s.repo.DramaProduction(project)
	if err != nil {
		t.Fatal(err)
	}
	settings := typedPromptSettings(parseDramaSettings(p.SettingsJSON), "comic")
	settings.StylePrompt = "淡墨轮廓" + strings.Repeat("水", production.MaxStylePromptRunes-4)
	if err := db.Model(p).Update("settings_json", encodeDramaSettings(settings)).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.DramaShot{ID: "shot-b", ProjectID: project, EpisodeID: episode, Position: 2, VideoPrompt: "门口的灯亮了。", DurationMs: 5000}).Error; err != nil {
		t.Fatal(err)
	}
	config := first.Config
	config.Operation = "text_to_video"
	quote, err := s.QuoteDramaShotGroupMedia(user, project, episode, DramaShotGroupMediaRequest{ShotIDs: []string{first.ShotID, "shot-b"}, Config: &config})
	if err != nil || !quote.Ready || utf8.RuneCountInString(quote.Config.Prompt) > promptLimit {
		t.Fatalf("valid long style prevented a group quote: %+v, %v", quote, err)
	}
	prompt := quote.Config.Prompt
	if !strings.HasPrefix(prompt, dramaVisualDirectionStart) || !strings.Contains(prompt, "淡墨轮廓") || !strings.Contains(prompt, "人物推门走出房间") || !strings.Contains(prompt, "门口的灯亮了。") {
		t.Fatalf("group prompt omitted style or shot bodies: %s", prompt)
	}
}
