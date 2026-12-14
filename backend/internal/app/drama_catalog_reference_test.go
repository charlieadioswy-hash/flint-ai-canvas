package app

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
)

func TestDramaTextCatalogReturnsEachModelsConfiguredIcon(t *testing.T) {
	service, db, _, _ := creationTestService(t)
	features := defaultFeatureAvailability()
	features.FrontendModelsEnabled = true
	saveAdmissionFeatures(t, service, features)
	if err := db.Model(&model.ChannelModel{}).Where("id = ?", "cm").Update("icon", "openai").Error; err != nil {
		t.Fatal(err)
	}
	spec, err := CapabilitySpecFromModelCapabilityConfig(DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceChatCompletion), "text-test"), "text")
	if err != nil {
		t.Fatal(err)
	}
	logical, err := service.SaveAdminLogicalModel(&model.User{ID: "admin", Role: model.UserRoleAdmin}, "", LogicalModelRequest{
		Code: "studio-text", Name: "制作文本", Icon: "gemini", Capability: "text", Enabled: true, PricePolicy: "channel",
		CapabilitySpec: spec, Routes: []LogicalRouteRequest{{ChannelModelID: "cm", Enabled: true, Weight: 1}},
	})
	if err != nil {
		t.Fatal(err)
	}
	catalog, err := service.DramaModelCatalog("user")
	if err != nil {
		t.Fatal(err)
	}
	var directIcon, logicalIcon string
	for _, option := range catalog.Options["text"] {
		switch {
		case option.Choice.ChannelID == "channel" && option.Choice.ModelKey == "text-test":
			directIcon = option.Icon
		case option.Choice.LogicalModelID == logical.ID:
			logicalIcon = option.Icon
		}
	}
	if directIcon != "openai" || logicalIcon != "gemini" {
		t.Fatalf("channel icon = %q, logical model icon = %q", directIcon, logicalIcon)
	}
}

func TestDramaCatalogAcceptsRequiredReference(t *testing.T) {
	svc, fake := newDramaTestService(t)
	video := dramaVideoFixture()
	video.References.MinImages = 1
	video.Operations = []string{"reference_to_video", "image_to_video"}
	video.DefaultOperation = "reference_to_video"
	setDramaVideoCapability(t, svc, fake, video)
	if _, issue := svc.dramaChoiceCatalogDetails(nil, fakeDramaModels.Video, "video"); issue != "" {
		t.Fatalf("reference model excluded from catalog: %s", issue)
	}
	profile, err := svc.dramaVideoProfile(fakeDramaModels.Video)
	if err != nil {
		t.Fatalf("profile: %+v, error: %v", profile, err)
	}
	if operation := profile.tailFrameOperation(false); operation != "image_to_video" {
		t.Fatalf("continuity operation = %s", operation)
	}
	config := &ModelCapabilityConfig{Version: 1, Video: &video}
	spec, err := CapabilitySpecFromModelCapabilityConfig(config, "video")
	if err != nil {
		t.Fatal(err)
	}
	if MatchCapability(spec, *dramaModelIntent("video")).Matched {
		t.Fatal("actual empty-input requests must still require a reference")
	}
	project := createTestDrama(t, svc, DramaReviewSample).Project.ID
	runDramaTicks(t, svc, project, 24)
	if requests := dramaVideoRequests(fake); len(requests) != 0 {
		t.Fatalf("retired segment video must not auto-submit, got %d", len(requests))
	}
}

// 强制参考图的模型遇到发不出参考图的剧情段：预演写明原因，不提交视频任务。
func TestDramaReferenceOnlyModelRefusesSegmentWithoutImages(t *testing.T) {
	svc, fake := newDramaTestService(t)
	video := dramaVideoFixture()
	video.References.MinImages = 1
	video.Operations = []string{"reference_to_video", "image_to_video"}
	video.DefaultOperation = "reference_to_video"
	setDramaVideoCapability(t, svc, fake, video)
	// 参考图全部生成失败：开场段没有可发送的参考图。
	fake.fail = func(req CreateTaskRequest) bool { return req.Type == "canvas_image" }
	project := createTestDrama(t, svc, DramaReviewAuto).Project.ID
	runDramaTicks(t, svc, project, 24)
	if got := len(dramaVideoRequests(fake)); got != 0 {
		t.Fatalf("segments without reference images must not be submitted: %d requests", got)
	}
	summary, err := svc.DramaSummary("usr-drama", project)
	if err != nil {
		t.Fatal(err)
	}
	detail, err := svc.DramaEpisodeDetail("usr-drama", project, summary.Episodes[0].ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(detail.Segments) == 0 || !strings.Contains(detail.Segments[0].Request.Warning, "至少需要 1 张参考图") {
		t.Fatalf("the segment preview must explain the reference requirement: %+v", detail.Segments)
	}
}

// 默认视频模型优先选不强制参考图的；只有强制参考图的模型时才选它。
func TestPreferredDramaOptionAvoidsReferenceOnlyModels(t *testing.T) {
	settings := DramaSettings{Settings: production.Settings{AspectRatio: "9:16"}, VideoContinuity: DramaContinuityTailFrame}
	referenceOnly := DramaModelOption{Capability: "video", Choice: DramaModelChoice{ChannelID: "reference-only"}, MinReferenceImages: 1, TailFrameChain: true, VideoRatios: []string{"9:16"}}
	textCapable := DramaModelOption{Capability: "video", Choice: DramaModelChoice{ChannelID: "text-capable"}, VideoRatios: []string{"9:16"}}
	if option, ok := preferredDramaOption([]DramaModelOption{referenceOnly, textCapable}, settings); !ok || option.Choice.ChannelID != "text-capable" {
		t.Fatalf("default must skip reference-only models when another fits: %+v", option)
	}
	if option, ok := preferredDramaOption([]DramaModelOption{referenceOnly}, settings); !ok || option.Choice.ChannelID != "reference-only" {
		t.Fatalf("reference-only model must still be the default when nothing else fits: %+v", option)
	}
}

func TestDramaVideoSettingsAcceptIndependentShotModels(t *testing.T) {
	for _, operation := range []string{"text_to_video", "image_to_video"} {
		t.Run(operation, func(t *testing.T) {
			svc, fake := newDramaTestService(t)
			video := dramaVideoFixture()
			video.Operations, video.DefaultOperation = []string{operation}, operation
			video.Resolutions, video.DefaultResolution = []string{"720p"}, "720p"
			setDramaVideoCapability(t, svc, fake, video)
			settings := DramaSettings{Settings: production.Settings{AspectRatio: "9:16"}, Models: fakeDramaModels, VideoContinuity: DramaContinuityTailFrame}
			if _, issue := svc.dramaChoiceCatalogDetails(nil, settings.Models.Video, "video"); issue != "" {
				t.Fatalf("video model excluded from catalog: %s", issue)
			}
			option := svc.dramaModelOption(nil, settings.Models.Video, "video", "测试模型", "")
			if !slices.Equal(option.VideoOperations, []string{operation}) {
				t.Fatalf("catalog must expose only the declared shot video operation: %v", option.VideoOperations)
			}
			if err := svc.validateDramaVideoSettings(settings); err != nil {
				t.Fatalf("settings rejected a compatible shot video model: %v", err)
			}
			settings.AspectRatio = "1:1"
			if err := svc.validateDramaVideoSettings(settings); !isAppErrorStatus(err, 400) {
				t.Fatalf("settings accepted an incompatible aspect ratio: %v", err)
			}
		})
	}
}

func TestDramaLogicalVideoOperationsUseProductAndRouteCapabilities(t *testing.T) {
	item := PublicLogicalModel{
		CapabilitySpec: CapabilitySpec{Operations: []string{"text_to_video", "image_to_video"}},
		CapabilityProfiles: []CapabilitySpec{
			{Operations: []string{"text_to_video", "reference_to_video"}},
			{Operations: []string{"image_to_video"}},
		},
	}
	if got := dramaLogicalVideoOperations(item); !slices.Equal(got, []string{"text_to_video", "image_to_video"}) {
		t.Fatalf("logical video operations = %v", got)
	}
}

func TestDramaTextCatalogExposesConcreteThinkingLevels(t *testing.T) {
	const protocol = model.ChannelInterfaceChatCompletion
	profile := DefaultModelCapabilityConfigForModel(string(protocol), "text")
	profile.Text.Thinking = &TextThinkingConfig{Preset: "openai-gpt5", Levels: []string{ThinkingLevelMax, ThinkingLevelOff, ThinkingLevelHigh}}
	svc, db, channel, row := createSystemChannelSelectionFixture(t, "text", protocol, profile, []model.ChannelModelPriceTier{
		newSelectionPriceTier("thinking-price", `{}`, "text", "fixed_request"),
	})
	if err := db.Create(&model.User{ID: "user", Email: "thinking@example.com", Username: "thinking"}).Error; err != nil {
		t.Fatal(err)
	}
	options, _, err := svc.dramaModelOptions("user", "text")
	if err != nil {
		t.Fatal(err)
	}
	want := []string{ThinkingLevelOff, ThinkingLevelHigh, ThinkingLevelMax}
	for _, option := range options {
		if option.Choice.ChannelID == channel.ID && option.Choice.ModelKey == row.ModelKey {
			if !slices.Equal(option.ThinkingLevels, want) {
				t.Fatalf("catalog thinking levels = %v, want %v", option.ThinkingLevels, want)
			}
			return
		}
	}
	t.Fatalf("text model missing from catalog: %+v", options)
}

func TestDramaTextCatalogOmitsClaudeThinkingGradesAboveOutputLimit(t *testing.T) {
	const protocol = model.ChannelInterfaceClaudeAPI
	profile := DefaultModelCapabilityConfigForModel(string(protocol), "claude-sonnet")
	profile.Text.MaxOutputTokens = thinkingBudgetFloor
	profile.Text.Thinking = &TextThinkingConfig{Preset: "claude-budget"}
	svc, db, channel, row := createSystemChannelSelectionFixture(t, "text", protocol, profile, []model.ChannelModelPriceTier{
		newSelectionPriceTier("thinking-price", `{}`, "claude-sonnet", "fixed_request"),
	})
	if err := db.Create(&model.User{ID: "user", Email: "thinking@example.com", Username: "thinking"}).Error; err != nil {
		t.Fatal(err)
	}
	options, _, err := svc.dramaModelOptions("user", "text")
	if err != nil {
		t.Fatal(err)
	}
	for _, option := range options {
		if option.Choice.ChannelID == channel.ID && option.Choice.ModelKey == row.ModelKey {
			if !slices.Equal(option.ThinkingLevels, []string{ThinkingLevelOff}) {
				t.Fatalf("catalog thinking levels = %v, want only off", option.ThinkingLevels)
			}
			return
		}
	}
	t.Fatalf("text model missing from catalog: %+v", options)
}

func TestDramaLogicalTextCatalogUsesCommonRouteThinkingLevels(t *testing.T) {
	svc, _, _, _ := creationTestService(t)
	spec := CapabilitySpec{Capability: "text", Operations: []string{"text"}}
	route := func(id string, priority int, thinking *TextThinkingConfig) cachedLogicalRoute {
		const protocol = model.ChannelInterfaceChatCompletion
		profile := DefaultModelCapabilityConfigForModel(string(protocol), id)
		profile.Text.Thinking = thinking
		return cachedLogicalRoute{
			Route:          model.LogicalModelRoute{ID: id, Priority: priority, Weight: 1, Enabled: true},
			CapabilitySpec: spec,
			ChannelModel:   model.ChannelModel{ID: id, ChannelID: "channel", ModelKey: id, Capability: "text", Protocol: protocol, CapabilityConfigJSON: mustEncodeModelCapabilityConfig(t, profile)},
		}
	}
	levels := func(levels ...string) *TextThinkingConfig {
		return &TextThinkingConfig{
			Mode: ThinkingModeLevels, Levels: levels,
			Switch: ThinkingSwitchConfig{Kind: ThinkingSwitchEffortNone}, Intensity: ThinkingIntensityConfig{Kind: ThinkingIntensityEffort},
		}
	}
	always := func(level string) *TextThinkingConfig {
		return &TextThinkingConfig{
			Mode: ThinkingModeAlways, Levels: []string{level}, Default: level,
			Switch: ThinkingSwitchConfig{Kind: ThinkingSwitchNone}, Intensity: ThinkingIntensityConfig{Kind: ThinkingIntensityEffort},
		}
	}
	svc.routeCatalogTTL = time.Hour
	for _, tc := range []struct {
		name   string
		routes []cachedLogicalRoute
		want   string
	}{
		{"common at highest priority", []cachedLogicalRoute{
			route("text-primary-max", 10, levels(ThinkingLevelOff, ThinkingLevelHigh, ThinkingLevelMax)),
			route("text-primary-high", 10, levels(ThinkingLevelOff, ThinkingLevelLow, ThinkingLevelHigh)),
			route("text-fallback", 1, levels(ThinkingLevelOff, ThinkingLevelLow)),
		}, `["off","high"]`},
		{"different required levels", []cachedLogicalRoute{
			route("text-always-low", 10, always(ThinkingLevelLow)),
			route("text-always-high", 10, always(ThinkingLevelHigh)),
		}, `[]`},
		{"only off is common", []cachedLogicalRoute{
			route("text-optional-low", 10, levels(ThinkingLevelOff, ThinkingLevelLow)),
			route("text-optional-high", 10, levels(ThinkingLevelOff, ThinkingLevelHigh)),
		}, `["off"]`},
		{"none declared", []cachedLogicalRoute{
			route("text-plain-a", 10, nil), route("text-plain-b", 10, nil),
		}, ``},
		{"only one route declares levels", []cachedLogicalRoute{
			route("text-plain", 10, nil), route("text-always", 10, always(ThinkingLevelHigh)),
		}, `[]`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc.routeCatalog = &routeCatalogSnapshot{LoadedAt: time.Now(), CatalogVersion: svc.currentRouteCatalogVersion(), Models: map[string]cachedLogicalModel{
				"logical-text": {ProductSpec: spec, Routes: tc.routes},
			}}
			levels, issue := svc.dramaChoiceCatalogDetails(nil, DramaModelChoice{LogicalModelID: "logical-text"}, "text")
			if issue != "" {
				t.Fatal(issue)
			}
			encoded, err := json.Marshal(DramaModelOption{ThinkingLevels: levels})
			if err != nil {
				t.Fatal(err)
			}
			var fields map[string]json.RawMessage
			if err := json.Unmarshal(encoded, &fields); err != nil {
				t.Fatal(err)
			}
			if got := string(fields["thinkingLevels"]); got != tc.want {
				t.Fatalf("thinkingLevels = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestEstimateDramaPricesOneVideoPerShot(t *testing.T) {
	svc, fake := newDramaTestService(t)
	video := dramaVideoFixture()
	video.Duration.Values = []int{5, 10, 15}
	setDramaVideoCapability(t, svc, fake, video)
	for _, row := range []any{
		&model.ModelChannel{ID: "ch", Scope: model.ChannelScopeSystem, Enabled: true, Name: "视频模型测试"},
		&model.ChannelModelPriceTier{ID: "estimate-video-price", ChannelModelID: "drama-video", SelectorKey: "{}", SelectorJSON: "{}", BillingMode: "per_second", UnitPriceMicrocredits: 10, PriceConfigured: true, Enabled: true},
	} {
		if err := fake.db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := fake.db.Model(&model.ChannelModel{}).Where("id = ?", "drama-video").Updates(map[string]any{"billing_mode": "per_second", "price_configured": true}).Error; err != nil {
		t.Fatal(err)
	}
	settings := DramaSettings{EpisodeMode: DramaEpisodeModeChapter, ChaptersPerEpisode: 1, Models: fakeDramaModels}
	settings.EpisodeSeconds = 90
	for _, mode := range []string{"", "reference_video", "storyboard"} {
		settings.Storyboard.GenerationMode = mode
		estimate, err := svc.EstimateDrama("usr-drama", DramaEstimateRequest{ChapterCount: 2, WordCount: 4000, Settings: settings})
		// Only video is priced. Each episode has 18 requests at 10 microcredits
		// per second. The usual estimate uses 5s, and the budget covers 10s.
		if err != nil || estimate.Episodes != 2 || estimate.Shots != 36 || estimate.Videos != 36 || estimate.TextCalls != 21 ||
			!estimate.Priced || estimate.MinMicrocredits != 1620 || estimate.SampleMicrocredit != 900 || estimate.MaxMicrocredits != 5040 {
			t.Fatalf("mode %q estimate: %+v, error: %v", mode, estimate, err)
		}
	}
	video.Duration.Values, video.Duration.Default = []int{8, 12}, 8
	setDramaVideoCapability(t, svc, fake, video)
	estimate, err := svc.EstimateDrama("usr-drama", DramaEstimateRequest{ChapterCount: 2, WordCount: 4000, Settings: settings})
	if err != nil || estimate.Videos != 36 || estimate.TextCalls != 21 || estimate.SampleMicrocredit != 1440 || estimate.MaxMicrocredits != 6048 {
		t.Fatalf("estimate with eight- and twelve-second model options: %+v, error: %v", estimate, err)
	}
	settings.Storyboard.Pacing = production.PacingSlow
	estimate, err = svc.EstimateDrama("usr-drama", DramaEstimateRequest{ChapterCount: 2, WordCount: 4000, Settings: settings})
	if err != nil || estimate.Videos != 36 || estimate.SampleMicrocredit != 1440 || estimate.MaxMicrocredits != 6048 {
		t.Fatalf("estimate with another pacing preset: %+v, error: %v", estimate, err)
	}

	const hailuo = "minimax-hailuo-02"
	if err := fake.db.Model(&model.ChannelModel{}).Where("id = ?", "drama-video").Updates(map[string]any{
		"protocol": "wangsu-videos", "provider_model_key": hailuo,
	}).Error; err != nil {
		t.Fatal(err)
	}
	video = *DefaultModelCapabilityConfigForModel("wangsu-videos", hailuo).Video
	video.Ratios, video.DefaultRatio = []string{"9:16"}, "9:16"
	setDramaVideoCapability(t, svc, fake, video)
	settings.Storyboard.Pacing = production.PacingFiveSeconds
	for _, tc := range []struct {
		resolution, mode string
		maximum          int64
	}{
		{"1080P", "", 3024},
		{"768P", "", 5040},
		{"512P", "", 3024},
		{"512P", "storyboard", 5040},
	} {
		settings.VideoResolution, settings.Storyboard.GenerationMode = tc.resolution, tc.mode
		estimate, err = svc.EstimateDrama("usr-drama", DramaEstimateRequest{ChapterCount: 2, WordCount: 4000, Settings: settings})
		if err != nil || estimate.Videos != 36 || estimate.SampleMicrocredit != 1080 || estimate.MaxMicrocredits != tc.maximum {
			t.Fatalf("Hailuo estimate with %s/%s = %+v, error: %v", tc.resolution, tc.mode, estimate, err)
		}
	}
}

func TestEstimateDramaPricesDefaultShotAudio(t *testing.T) {
	svc, fake := newDramaTestService(t)
	if err := fake.db.Create(&model.ModelChannel{ID: "ch", Scope: model.ChannelScopeSystem, Enabled: true, Name: "视频模型测试"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := fake.db.Model(&model.ChannelModel{}).Where("id = ?", "drama-video").Updates(map[string]any{"billing_mode": "per_second", "price_configured": true}).Error; err != nil {
		t.Fatal(err)
	}
	for _, tier := range []model.ChannelModelPriceTier{
		{ID: "video-silent-price", SelectorJSON: `{"videoGenerateAudio":"false"}`, UnitPriceMicrocredits: 10},
		{ID: "video-audio-price", SelectorJSON: `{"videoGenerateAudio":"true"}`, UnitPriceMicrocredits: 20},
	} {
		tier.ChannelModelID, tier.SelectorKey = "drama-video", tier.SelectorJSON
		tier.BillingMode, tier.PriceConfigured, tier.Enabled = "per_second", true, true
		if err := fake.db.Create(&tier).Error; err != nil {
			t.Fatal(err)
		}
	}
	settings := DramaSettings{EpisodeMode: DramaEpisodeModeChapter, ChaptersPerEpisode: 1, Models: fakeDramaModels}
	settings.EpisodeSeconds = 90
	settings.Storyboard.GenerationMode = "text_to_video"
	for _, tc := range []struct {
		name           string
		audioSupported bool
		audioPriceSet  bool
		pricePerSecond int64
	}{
		{"audio supported", true, true, 20},
		{"silent model", false, true, 10},
		{"only silent SKU priced", true, false, 10},
	} {
		t.Run(tc.name, func(t *testing.T) {
			video := dramaVideoFixture()
			video.GenerateAudio = VideoBooleanConfig{Supported: tc.audioSupported}
			setDramaVideoCapability(t, svc, fake, video)
			if err := fake.db.Model(&model.ChannelModelPriceTier{}).Where("id = ?", "video-audio-price").Update("enabled", tc.audioPriceSet).Error; err != nil {
				t.Fatal(err)
			}
			estimate, err := svc.EstimateDrama("usr-drama", DramaEstimateRequest{ChapterCount: 1, Settings: settings})
			// The sample uses 18 five-second shots; the maximum uses ten-second shots with a retry allowance.
			if err != nil || !estimate.Priced || estimate.Videos != 18 || estimate.SampleMicrocredit != 18*5*tc.pricePerSecond || estimate.MaxMicrocredits != 18*10*tc.pricePerSecond*14/10 {
				t.Fatalf("estimate did not use the %d-microcredit audio tier: %+v, %v", tc.pricePerSecond, estimate, err)
			}
		})
	}
}

func TestDramaVideoEstimateWithoutCapability(t *testing.T) {
	for _, choice := range []DramaModelChoice{{}, fakeDramaModels.Video, {LogicalModelID: "unavailable"}} {
		if low, high, priced := (&Service{}).quoteDramaVideoEstimate("usr-drama", choice, dramaVideoProfile{}, ModelRequestIntent{}); low != 0 || high != 0 || priced {
			t.Fatalf("model without a capability profile had a quote: %+v costs %d–%d, priced=%t", choice, low, high, priced)
		}
	}
}

func TestEstimateDramaUsesHighestValidLogicalVideoRoute(t *testing.T) {
	svc, fake := newDramaTestService(t)
	if err := fake.db.Create(&model.ModelChannel{ID: "ch", Scope: model.ChannelScopeSystem, Enabled: true, Name: "视频测试"}).Error; err != nil {
		t.Fatal(err)
	}
	video := dramaVideoFixture()
	video.Duration.Values, video.Duration.Default = []int{6, 10}, 6
	video.Resolutions, video.DefaultResolution = []string{"1080P"}, "1080P"
	video.Operations, video.DefaultOperation = []string{"text_to_video"}, "text_to_video"
	config := &ModelCapabilityConfig{Version: 1, Video: &video}
	spec, err := CapabilitySpecFromModelCapabilityConfig(config, "video")
	if err != nil {
		t.Fatal(err)
	}
	var routes []cachedLogicalRoute
	for _, tc := range []struct {
		modelKey, providerKey string
		protocol              model.ChannelInterfaceType
		unitPrice             int64
	}{
		{"cheaper", "", model.ChannelInterfaceVolcengineArkVideo, 10},
		{"longer", "", model.ChannelInterfaceVolcengineArkVideo, 20},
		{"hailuo", "MiniMax-Hailuo-02", "wangsu-videos", 30},
	} {
		row := model.ChannelModel{ID: tc.modelKey, ModelKey: tc.modelKey, ProviderModelKey: tc.providerKey, ChannelID: "ch", Capability: "video", Protocol: tc.protocol, CapabilityConfigJSON: mustEncodeModelCapabilityConfig(t, config), BillingMode: "per_second", Enabled: true, PriceConfigured: true}
		tier := model.ChannelModelPriceTier{ID: tc.modelKey + "-price", ChannelModelID: row.ID, SelectorKey: "{}", SelectorJSON: "{}", BillingMode: "per_second", UnitPriceMicrocredits: tc.unitPrice, PriceConfigured: true, Enabled: true}
		for _, record := range []any{&row, &tier} {
			if err := fake.db.Create(record).Error; err != nil {
				t.Fatal(err)
			}
		}
		row.PriceTiers = []model.ChannelModelPriceTier{tier}
		routes = append(routes, cachedLogicalRoute{Route: model.LogicalModelRoute{ID: row.ID, Enabled: true, Weight: 1}, CapabilitySpec: spec, ChannelModel: row})
	}
	logical := model.LogicalModel{ID: "logical-video", Capability: "video", PricePolicy: "channel"}
	encodedSpec, err := json.Marshal(spec)
	if err != nil {
		t.Fatal(err)
	}
	revision := model.LogicalModelRevision{CapabilitySpecJSON: string(encodedSpec)}
	svc.routeCatalogTTL = time.Hour
	svc.routeCatalog = &routeCatalogSnapshot{
		LoadedAt: time.Now(), CatalogVersion: svc.currentRouteCatalogVersion(),
		Models: map[string]cachedLogicalModel{logical.ID: {Model: logical, Revision: revision, ProductSpec: spec, Routes: routes}},
	}
	settings := DramaSettings{EpisodeMode: DramaEpisodeModeChapter, ChaptersPerEpisode: 1, Models: fakeDramaModels, VideoResolution: "1080P"}
	settings.Models.Video = DramaModelChoice{LogicalModelID: logical.ID}
	settings.EpisodeSeconds = 90
	estimate, err := svc.EstimateDrama("usr-drama", DramaEstimateRequest{ChapterCount: 1, WordCount: 2000, Settings: settings})
	// The usual estimate uses the cheapest 6s route. The upper budget uses
	// the 20-microcredit/sec 10s route, since Hailuo cannot deliver 10s at 1080P.
	if err != nil || estimate.Videos != 18 || estimate.SampleMicrocredit != 1080 || estimate.MaxMicrocredits != 5040 {
		t.Fatalf("estimate with mixed logical routes: %+v, error: %v", estimate, err)
	}
}
