package app

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/platform"
)

func TestDramaShotGroupConfirmsWeightedLogicalRoutePrice(t *testing.T) {
	const user, project, episode, last = "user", "drama-project", "episode", "shot-b"
	s, db, first := shotMediaFixture(t)
	novita := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceNovitaVideo), "novita-video-test")
	for _, row := range []any{
		&model.DramaShot{ID: last, ProjectID: project, EpisodeID: episode, Position: 2, VideoPrompt: "走到门边", DurationMs: 5000},
		&model.ChannelModel{ID: "novita-cm", ChannelID: "channel", ModelKey: "novita-video-test", Capability: "video", Protocol: model.ChannelInterfaceNovitaVideo, PriceConfigured: true, Enabled: true, CapabilityConfigJSON: mustEncodeModelCapabilityConfig(t, novita)},
		&model.ChannelModelPriceTier{ID: "novita-tier", ChannelModelID: "novita-cm", SelectorKey: "{}", SelectorJSON: "{}", BillingMode: "per_second", UnitPriceMicrocredits: 2, PriceConfigured: true, Enabled: true},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin}
	if _, err := s.UpdateFeatureAvailability(admin, FeatureAvailability{ShortDramaEnabled: true, TaskCenterEnabled: true, CreditsEnabled: true, FrontendModelsEnabled: true}); err != nil {
		t.Fatal(err)
	}
	ark := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceVolcengineArkVideo), "seedance-test")
	contract, err := CapabilitySpecFromModelCapabilityConfig(ark, "video")
	if err != nil {
		t.Fatal(err)
	}
	logical, err := s.SaveAdminLogicalModel(admin, "", LogicalModelRequest{
		Code: "weighted-video", Name: "Weighted video", Capability: "video", Enabled: true, CapabilitySpec: contract, PricePolicy: "channel",
		DefaultOptions: map[string]any{"size": "9:16", "vquality": "1080p", "videoSeconds": 5, "videoGenerateAudio": false},
		Routes: []LogicalRouteRequest{
			{ChannelModelID: "novita-cm", Enabled: true, Weight: 1, Priority: 1},
			{ChannelModelID: "video-cm", Enabled: true, Weight: 1, Priority: 1},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	config := first.Config
	config.Model, config.Resolution = DramaModelChoice{LogicalModelID: logical.ID}, "1080p"
	request := DramaShotGroupMediaRequest{ShotIDs: []string{first.ShotID, last}, Config: &config}
	quote, err := s.QuoteDramaShotGroupMedia(user, project, episode, request)
	if err != nil || !quote.Ready || !quote.Priced || quote.ConfirmationToken == "" {
		t.Fatalf("initial quote = %+v, %v", quote, err)
	}
	for i := 0; i < 20; i++ {
		fresh, err := s.QuoteDramaShotGroupMedia(user, project, episode, request)
		if err != nil || fresh.AmountMicrocredits != quote.AmountMicrocredits || fresh.ConfirmationToken != quote.ConfirmationToken {
			t.Fatalf("quote changed from %d to %d on an identical request, same token=%v, err=%v", quote.AmountMicrocredits, fresh.AmountMicrocredits, fresh.ConfirmationToken == quote.ConfirmationToken, err)
		}
	}
	request.DramaShotMediaActionRequest = DramaShotMediaActionRequest{
		ExpectedRevision: &quote.Revision, BaseRevision: &quote.BaseRevision, ConfirmationToken: quote.ConfirmationToken, ClientOperationID: "confirm-weighted-group",
	}
	for id, price := range map[string]int64{"video-tier": 3, "novita-tier": 4} {
		if err := db.Model(&model.ChannelModelPriceTier{}).Where("id = ?", id).Update("unit_price_microcredits", price).Error; err != nil {
			t.Fatal(err)
		}
	}
	s.invalidateRouteCatalog()
	if task, err := s.ExecuteDramaShotGroupMedia(user, project, episode, request); task != nil || !isAppErrorStatus(err, 409) {
		t.Fatalf("stale quote created a task or returned the wrong error: %v, %v", task, err)
	}
	quote, err = s.QuoteDramaShotGroupMedia(user, project, episode, request)
	if err != nil || !quote.Ready {
		t.Fatalf("updated quote = %+v, %v", quote, err)
	}
	request.ConfirmationToken = quote.ConfirmationToken
	result, err := s.ExecuteDramaShotGroupMedia(user, project, episode, request)
	if err != nil {
		t.Fatal(err)
	}
	task, err := s.repo.Task(result.ID)
	if err != nil {
		t.Fatal(err)
	}
	prices := map[string]int64{"video-cm": 15, "novita-cm": 20}
	order, err := s.repo.BillingOrder(task.BillingOrderID)
	if err != nil || task.RouteID == "" || prices[task.ChannelModelID] != quote.AmountMicrocredits ||
		order.ChannelModelID != task.ChannelModelID || order.AmountMicrocredits != quote.AmountMicrocredits {
		t.Fatalf("quoted %d, task route %q / model %q, order %+v, err %v", quote.AmountMicrocredits, task.RouteID, task.ChannelModelID, order, err)
	}
}

func TestDramaShotGroupLogicalScreenMatchesBothProviderFormats(t *testing.T) {
	const user, project, episode, last = "user", "drama-project", "episode", "shot-b"
	s, db, first := shotMediaFixture(t)
	s.coordinator = platform.NewCoordinatorWithRedis(nil, t.Name())
	fixed := autoDLProfile(t, true)
	fixed.Video.Operations = []string{"reference_to_video"}
	fixed.Video.DefaultOperation = "reference_to_video"
	for _, row := range []any{
		&model.DramaShot{ID: last, ProjectID: project, EpisodeID: episode, Position: 2, VideoPrompt: "走到门边", DurationMs: 5000},
		&model.ChannelModel{ID: "autodl-cm", ChannelID: "channel", ModelKey: "minimax_h3_zm_u24", Capability: "video", Protocol: "autodl-comfyui", PriceConfigured: true, Enabled: true, CapabilityConfigJSON: mustEncodeModelCapabilityConfig(t, fixed)},
		&model.ChannelModelPriceTier{ID: "autodl-tier", ChannelModelID: "autodl-cm", SelectorKey: "{}", SelectorJSON: "{}", BillingMode: "per_second", UnitPriceMicrocredits: 2, PriceConfigured: true, Enabled: true},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin}
	if _, err := s.UpdateFeatureAvailability(admin, FeatureAvailability{ShortDramaEnabled: true, TaskCenterEnabled: true, CreditsEnabled: true, FrontendModelsEnabled: true}); err != nil {
		t.Fatal(err)
	}
	ark := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceVolcengineArkVideo), "seedance-test")
	contract, err := CapabilitySpecFromModelCapabilityConfig(ark, "video")
	if err != nil {
		t.Fatal(err)
	}
	contract.Options["size"] = OptionConstraint{Values: []any{"9:16"}}
	qualities := contract.Options["vquality"]
	qualities.Values = append(qualities.Values, "768p(1:1)")
	contract.Options["vquality"] = qualities
	modelRequest := LogicalModelRequest{
		Code: "mixed-screen-video", Name: "Mixed screen video", Capability: "video", Enabled: true, CapabilitySpec: contract, PricePolicy: "channel",
		Routes: []LogicalRouteRequest{
			{ChannelModelID: "autodl-cm", Enabled: true, Weight: 1, Priority: 2},
			{ChannelModelID: "video-cm", Enabled: true, Weight: 1, Priority: 1},
		},
	}
	logical, err := s.SaveAdminLogicalModel(admin, "", modelRequest)
	if err != nil {
		t.Fatal(err)
	}
	config := first.Config
	config.Model, config.Resolution = DramaModelChoice{LogicalModelID: logical.ID}, "1080p"
	config.Operation = "reference_to_video"
	prompt := "参考图1守在门边"
	if _, err := s.SaveDramaShotGroupReferences(user, project, first.ShotID, DramaShotGroupReferencesRequest{
		ExpectedRevision: &first.Revision, Mode: config.Operation, References: &DramaShotGroupReferences{ReferenceResourceIDs: []string{"ref-one"}, Prompt: &prompt},
	}); err != nil {
		t.Fatal(err)
	}
	request := DramaShotGroupMediaRequest{ShotIDs: []string{first.ShotID, last}, Config: &config}
	arkQuote, err := s.QuoteDramaShotGroupMedia(user, project, episode, request)
	if err != nil || !arkQuote.Ready || arkQuote.AmountMicrocredits != 5 {
		t.Fatalf("1080p should use Ark: %+v, %v", arkQuote, err)
	}
	request.DramaShotMediaActionRequest = DramaShotMediaActionRequest{
		ExpectedRevision: &arkQuote.Revision, BaseRevision: &arkQuote.BaseRevision, ConfirmationToken: arkQuote.ConfirmationToken, ClientOperationID: "confirm-ark-screen-group",
	}
	arkResult, err := s.ExecuteDramaShotGroupMedia(user, project, episode, request)
	if err != nil {
		t.Fatal(err)
	}
	arkTask, err := s.repo.Task(arkResult.ID)
	if err != nil {
		t.Fatal(err)
	}
	var arkInput canvasGenerationInput
	if err := json.Unmarshal([]byte(arkTask.InputJSON), &arkInput); err != nil {
		t.Fatal(err)
	}
	if arkTask.ChannelModelID != "video-cm" || arkInput.Config.Size != "9:16" || arkInput.Config.VQuality != "1080p" {
		t.Fatalf("unexpected Ark model or screen: %q, %q / %q", arkTask.ChannelModelID, arkInput.Config.Size, arkInput.Config.VQuality)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", arkTask.ID).Update("status", model.TaskStatusFailed).Error; err != nil {
		t.Fatal(err)
	}

	// A default ratio is for routes with a separate ratio option. A fixed
	// resolution label carries its own ratio and must still be routable.
	modelRequest.DefaultOptions = map[string]any{"size": "9:16"}
	if _, err := s.SaveAdminLogicalModel(admin, logical.ID, modelRequest); err != nil {
		t.Fatal(err)
	}
	options, unavailable, err := s.dramaModelOptions(user, "video")
	if err != nil {
		t.Fatal(err)
	}
	index := slices.IndexFunc(options, func(option DramaModelOption) bool { return option.Choice.LogicalModelID == logical.ID })
	if index < 0 {
		t.Fatalf("mixed model missing from catalog: %+v", unavailable)
	}
	option := options[index]
	if !slices.Contains(option.VideoRatios, "9:16") || !slices.Contains(option.VideoRatios, "1:1") || !slices.Contains(option.VideoResolutions, "768p(1:1)") {
		t.Fatalf("missing mixed screen options: %+v", option)
	}
	if err := db.Model(&model.DramaProduction{}).Where("project_id = ?", project).Update("stage", model.DramaStageBible).Error; err != nil {
		t.Fatal(err)
	}
	production, err := s.repo.DramaProduction(project)
	if err != nil {
		t.Fatal(err)
	}
	config.AspectRatio, config.Resolution = "1:1", "768p(1:1)"
	settings, err := s.UpdateDramaSettings(user, project, UpdateDramaSettingsRequest{
		ExpectedRevision: &production.Revision,
		Generation:       &DramaGenerationSettings{AspectRatio: &config.AspectRatio, VideoResolution: &config.Resolution, Models: &DramaGenerationModels{Video: &config.Model}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if settings.Production.Settings.AspectRatio != "1:1" || settings.Production.Settings.VideoResolution != "768p(1:1)" {
		t.Fatalf("unexpected saved screen settings: %+v", settings.Production.Settings)
	}
	config.Resolution = "768p"
	request.DramaShotMediaActionRequest = DramaShotMediaActionRequest{}
	fixedQuote, err := s.QuoteDramaShotGroupMedia(user, project, episode, request)
	if err != nil || !fixedQuote.Ready || fixedQuote.AmountMicrocredits != 10 {
		t.Fatalf("the complete 768p preset should use AutoDL: %+v, %v", fixedQuote, err)
	}
	request.DramaShotMediaActionRequest = DramaShotMediaActionRequest{
		ExpectedRevision: &fixedQuote.Revision, BaseRevision: &fixedQuote.BaseRevision, ConfirmationToken: fixedQuote.ConfirmationToken, ClientOperationID: "confirm-mixed-screen-group",
	}
	result, err := s.ExecuteDramaShotGroupMedia(user, project, episode, request)
	if err != nil {
		t.Fatal(err)
	}
	task, err := s.repo.Task(result.ID)
	if err != nil {
		t.Fatal(err)
	}
	var input canvasGenerationInput
	if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		t.Fatal(err)
	}
	if task.ChannelModelID != "autodl-cm" || input.Config.Size != "" || input.Config.VQuality != "768p(1:1)" {
		t.Fatalf("unexpected model or screen: %q, %q / %q", task.ChannelModelID, input.Config.Size, input.Config.VQuality)
	}
	if len(input.ReferenceImages) != 1 || input.ReferenceImages[0].ID != "ref-one" {
		t.Fatalf("unexpected references: %+v", input.ReferenceImages)
	}
	input.ReferenceImages[0].URL = "https://media.example/character.png"
	providerRequest := protocolRequestFromInput(input)
	spec := buildDramaReferenceSpec(t, input, providerRequest)
	if err := compileDramaReferenceRequest(input, providerRequest, &spec, "autodl-comfyui"); err != nil {
		t.Fatal(err)
	}
	wire, err := json.Marshal(spec.Body)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(wire), "ref_image_0") || !strings.Contains(string(wire), "@图片1守在门边") {
		t.Fatalf("reference prompt and uploaded image slots do not agree: %s", wire)
	}
}

func TestDramaShotGroupRoutesTailOnlyToArk(t *testing.T) {
	const user, project, episode, last = "user", "drama-project", "episode", "shot-b"
	s, db, first := shotMediaFixture(t)
	for _, row := range []any{
		&model.DramaShot{ID: last, ProjectID: project, EpisodeID: episode, Position: 2, VideoPrompt: "走到门边", DurationMs: 5000},
		&model.ChannelModel{
			ID: "novita-cm", ChannelID: "channel", ModelKey: "novita-video-test", Capability: "video", Protocol: model.ChannelInterfaceNovitaVideo, Enabled: true,
			CapabilityConfigJSON: mustEncodeModelCapabilityConfig(t, DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceNovitaVideo), "novita-video-test")),
		},
		&model.ChannelModelPriceTier{ID: "novita-tier", ChannelModelID: "novita-cm", SelectorKey: "{}", SelectorJSON: "{}", BillingMode: "per_second", UnitPriceMicrocredits: 2, PriceConfigured: true, Enabled: true},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin}
	if _, err := s.UpdateFeatureAvailability(admin, FeatureAvailability{ShortDramaEnabled: true, TaskCenterEnabled: true, CreditsEnabled: true, FrontendModelsEnabled: true}); err != nil {
		t.Fatal(err)
	}
	ark := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceVolcengineArkVideo), "seedance-test")
	contract, err := CapabilitySpecFromModelCapabilityConfig(ark, "video")
	if err != nil {
		t.Fatal(err)
	}
	logical, err := s.SaveAdminLogicalModel(admin, "", LogicalModelRequest{
		Code: "tail-only-video", Name: "Tail only video", Capability: "video", Enabled: true,
		CapabilitySpec: contract, DefaultOptions: map[string]any{"size": "9:16", "vquality": "1080p", "videoSeconds": 5, "videoGenerateAudio": false},
		PricePolicy: "channel",
		Routes: []LogicalRouteRequest{
			{ChannelModelID: "novita-cm", Enabled: true, Weight: 1, Priority: 2},
			{ChannelModelID: "video-cm", Enabled: true, Weight: 1, Priority: 1},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	config := first.Config
	config.Model = DramaModelChoice{LogicalModelID: logical.ID}
	config.Resolution = "1080p"
	request := DramaShotGroupMediaRequest{ShotIDs: []string{first.ShotID, last}, Config: &config}
	leading, err := s.QuoteDramaShotGroupMedia(user, project, episode, request)
	if err != nil || !leading.Ready || leading.AmountMicrocredits != 10 || leading.Config.FirstFrameResourceID != "ref-one" {
		t.Fatalf("Novita should receive the first-frame request: ready=%v price=%d reason=%q err=%v", leading.Ready, leading.AmountMicrocredits, leading.Reason, err)
	}
	empty, tail, revision := "", "ref-two", int64(0)
	if _, err := s.SaveDramaShotGroupReferences(user, project, first.ShotID, DramaShotGroupReferencesRequest{ExpectedRevision: &first.Revision, Mode: "image_to_video", References: &DramaShotGroupReferences{FirstFrameResourceID: &empty}}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SaveDramaShotGroupReferences(user, project, last, DramaShotGroupReferencesRequest{ExpectedRevision: &revision, Mode: "image_to_video", References: &DramaShotGroupReferences{LastFrameResourceID: &tail}}); err != nil {
		t.Fatal(err)
	}
	trailing, err := s.QuoteDramaShotGroupMedia(user, project, episode, request)
	if err != nil || !trailing.Ready || trailing.Config.FirstFrameResourceID != "" || trailing.Config.LastFrameResourceID != tail || trailing.AmountMicrocredits != 5 {
		t.Fatalf("Ark should receive the tail-only request: ready=%v price=%d reason=%q err=%v", trailing.Ready, trailing.AmountMicrocredits, trailing.Reason, err)
	}
}

func TestDramaShotGroupFramePreflightUsesTierUpstream(t *testing.T) {
	const user, project, episode, last = "user", "drama-project", "episode", "shot-b"
	const profileModel, tierModel, provider = "kling-4.0", "kling-4.0-flash", "kling-v4-official"
	s, db, first := shotMediaFixture(t)
	if err := db.Model(&model.ChannelModel{}).Where("id = ?", "video-cm").Updates(map[string]any{
		"protocol": provider, "model_key": profileModel, "provider_model_key": profileModel,
		"capability_config_json": mustEncodeModelCapabilityConfig(t, DefaultModelCapabilityConfigForModel(provider, profileModel)),
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.ChannelModelPriceTier{}).Where("id = ?", "video-tier").Update("provider_model_key", tierModel).Error; err != nil {
		t.Fatal(err)
	}
	for _, row := range []any{
		&model.DramaShot{ID: last, ProjectID: project, EpisodeID: episode, Position: 2, VideoPrompt: "走到门边", DurationMs: 5000},
		&model.DramaShotMedia{ID: "ending-shot-image", ProjectID: project, EpisodeID: episode, ShotID: last, Kind: "image", ResourceID: "ref-two", Status: model.DramaMediaReady},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	config := first.Config
	config.Model.ModelKey = profileModel
	request := DramaShotGroupMediaRequest{ShotIDs: []string{first.ShotID, last}, Config: &config}
	quote, err := s.QuoteDramaShotGroupMedia(user, project, episode, request)
	if err != nil || !quote.Ready || quote.Config.LastFrameResourceID != "" {
		t.Fatalf("Flash should receive the first frame without an inferred tail: ready=%v reason=%q tail=%q err=%v", quote.Ready, quote.Reason, quote.Config.LastFrameResourceID, err)
	}
	tail, revision := "ref-two", int64(0)
	if _, err := s.SaveDramaShotGroupReferences(user, project, last, DramaShotGroupReferencesRequest{ExpectedRevision: &revision, Mode: "image_to_video", References: &DramaShotGroupReferences{LastFrameResourceID: &tail}}); err != nil {
		t.Fatal(err)
	}
	quote, err = s.QuoteDramaShotGroupMedia(user, project, episode, request)
	if err != nil || quote.Ready || quote.ConfirmationToken != "" || quote.Config.LastFrameResourceID != tail || !strings.Contains(quote.Reason, "Flash") {
		t.Fatalf("Flash must reject an explicit tail before confirmation: ready=%v reason=%q err=%v", quote.Ready, quote.Reason, err)
	}
}
