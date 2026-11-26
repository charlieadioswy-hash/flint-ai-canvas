package app

import (
	"slices"
	"strings"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
)

func TestDramaCatalogAcceptsRequiredReference(t *testing.T) {
	svc, fake := newDramaTestService(t)
	video := dramaVideoFixture()
	video.References.MinImages = 1
	video.Operations = []string{"reference_to_video", "image_to_video"}
	video.DefaultOperation = "reference_to_video"
	setDramaVideoCapability(t, svc, fake, video)
	if issue := svc.dramaChoiceIssue(nil, fakeDramaModels.Video, "video"); issue != "" {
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
			if issue := svc.dramaChoiceIssue(nil, settings.Models.Video, "video"); issue != "" {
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
		// Only video is priced in this fixture. Each of two episodes has 18
		// five-second requests at 10 microcredits per second.
		if err != nil || estimate.Episodes != 2 || estimate.Shots != 36 || estimate.Videos != 36 || estimate.TextCalls != 22 ||
			!estimate.Priced || estimate.SampleMicrocredit != 900 || estimate.MaxMicrocredits != 2520 {
			t.Fatalf("mode %q estimate: %+v, error: %v", mode, estimate, err)
		}
	}
	video.Duration.Values, video.Duration.Default = []int{8, 12}, 8
	setDramaVideoCapability(t, svc, fake, video)
	estimate, err := svc.EstimateDrama("usr-drama", DramaEstimateRequest{ChapterCount: 2, WordCount: 4000, Settings: settings})
	if err != nil || estimate.Videos != 36 || estimate.TextCalls != 22 || estimate.SampleMicrocredit != 1440 || estimate.MaxMicrocredits != 4032 {
		t.Fatalf("estimate with eight-second model minimum: %+v, error: %v", estimate, err)
	}
}
