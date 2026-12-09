package app

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
)

func newShotMediaDefaultsFixture(t *testing.T, mode string) (*Service, *gorm.DB) {
	t.Helper()
	s, db, _ := shotMediaFixture(t)
	if err := db.Where("project_id = ? AND shot_id = ? AND kind = ?", "drama-project", "real-shot", "video").Delete(&model.DramaShotMedia{}).Error; err != nil {
		t.Fatal(err)
	}
	p, err := s.repo.DramaProduction("drama-project")
	if err != nil {
		t.Fatal(err)
	}
	settings := parseDramaSettings(p.SettingsJSON)
	settings.Storyboard.GenerationMode = mode
	if err := db.Model(p).Update("settings_json", encodeDramaSettings(settings)).Error; err != nil {
		t.Fatal(err)
	}
	return s, db
}

func TestDramaShotMediaDefaultsUseSelectedLookAndOwnedReadyReferences(t *testing.T) {
	for _, mode := range []string{"reference_video", "smart_director"} {
		t.Run(mode, func(t *testing.T) {
			s, db := newShotMediaDefaultsFixture(t, mode)
			for _, row := range []any{
				&model.Resource{ID: "prop-image", UserID: "user", Kind: "image", Status: model.ResourceStatusReady, MimeType: "image/png"},
				&model.Resource{ID: "scene-image", UserID: "user", Kind: "image", Status: model.ResourceStatusReady, MimeType: "image/png"},
				&model.Resource{ID: "not-an-image", UserID: "user", Kind: "video", Status: model.ResourceStatusReady, MimeType: "video/mp4"},
				&model.Resource{ID: "unready", UserID: "user", Kind: "image", Status: "pending", MimeType: "image/png"},
				&model.DramaCast{ID: "hero", ProjectID: "drama-project", Kind: "character", ImageStatus: model.DramaMediaReady, ImageResourceID: "ref-one"},
				&model.DramaCast{ID: "chosen-look", ProjectID: "drama-project", Kind: "character", ParentID: "hero", ImageStatus: model.DramaMediaReady, ImageResourceID: "ref-two"},
				&model.DramaCast{ID: "foreign", ProjectID: "drama-project", Kind: "character", ImageStatus: model.DramaMediaReady, ImageResourceID: "private"},
				&model.DramaCast{ID: "wrong-kind", ProjectID: "drama-project", Kind: "character", ImageStatus: model.DramaMediaReady, ImageResourceID: "not-an-image"},
				&model.DramaCast{ID: "pending", ProjectID: "drama-project", Kind: "character", ImageStatus: model.DramaMediaReady, ImageResourceID: "unready"},
				&model.DramaCast{ID: "deleted", ProjectID: "drama-project", Kind: "character", ImageStatus: model.DramaMediaReady, ImageResourceID: "missing"},
				&model.DramaCast{ID: "duplicate-prop", ProjectID: "drama-project", Kind: "prop", ImageStatus: model.DramaMediaReady, ImageResourceID: "ref-two"},
				&model.DramaCast{ID: "prop", ProjectID: "drama-project", Kind: "prop", ImageStatus: model.DramaMediaRunning, ImageResourceID: "prop-image"},
				&model.DramaCast{ID: "scene", ProjectID: "drama-project", Kind: "scene", ImageStatus: model.DramaMediaReady, ImageResourceID: "scene-image"},
			} {
				if err := db.Create(row).Error; err != nil {
					t.Fatal(err)
				}
			}
			if err := db.Model(&model.DramaShot{}).Where("id = ?", "real-shot").Updates(map[string]any{"cast_ids_json": encodeStringList([]string{"hero", "foreign", "wrong-kind", "pending", "deleted"}), "look_cast_ids_json": `["chosen-look"]`, "prop_ids_json": `["duplicate-prop","prop"]`, "scene_cast_id": "scene"}).Error; err != nil {
				t.Fatal(err)
			}
			view, err := s.DramaShotMedia("user", "drama-project", "real-shot", "video")
			if err != nil || view.ID != "" || view.Config.Operation != "reference_to_video" || !slices.Equal(view.Config.ReferenceResourceIDs, []string{"ref-two", "prop-image", "scene-image"}) || view.Config.FirstFrameResourceID != "" {
				t.Fatalf("mode defaults = %+v, %v", view, err)
			}
			if _, err := s.normalizeDramaShotMediaConfig(s.repo, "user", "drama-project", "video", view.Config); err != nil {
				t.Fatalf("default references must be saveable: %v", err)
			}
			p, _ := s.repo.DramaProduction("drama-project")
			settings := parseDramaSettings(p.SettingsJSON)
			settings.ReferenceLimit = 2
			if err := db.Model(p).Update("settings_json", encodeDramaSettings(settings)).Error; err != nil {
				t.Fatal(err)
			}
			view, err = s.DramaShotMedia("user", "drama-project", "real-shot", "video")
			if err != nil || !slices.Equal(view.Config.ReferenceResourceIDs, []string{"ref-two"}) || len(view.Config.ReferenceSlots) != 2 || view.Config.ReferenceSlots[1].AssetID != "foreign" {
				t.Fatalf("project limit = %+v, %v", view.Config, err)
			}
			capability := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceVolcengineArkVideo), "seedance-test")
			capability.Video.References.MaxImages = 1
			if err := db.Model(&model.ChannelModel{}).Where("id = ?", "video-cm").Update("capability_config_json", mustEncodeModelCapabilityConfig(t, capability)).Error; err != nil {
				t.Fatal(err)
			}
			view, err = s.DramaShotMedia("user", "drama-project", "real-shot", "video")
			if err != nil || !slices.Equal(view.Config.ReferenceResourceIDs, []string{"ref-two"}) {
				t.Fatalf("model limit = %+v, %v", view.Config, err)
			}
		})
	}
}

func TestDramaShotMediaDefaultsUseEpisodeVideoResolution(t *testing.T) {
	for _, tc := range []struct{ name, configured, want string }{
		{"supported alias", "1080P", "1080p"},
		{"unsupported", "768p", "768p"},
		{"model default", "", "720p"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, db := newShotMediaDefaultsFixture(t, "reference_video")
			p, err := s.repo.DramaProduction("drama-project")
			if err != nil {
				t.Fatal(err)
			}
			settings := parseDramaSettings(p.SettingsJSON)
			settings.VideoResolution = "480p"
			if err := db.Model(p).Update("settings_json", encodeDramaSettings(settings)).Error; err != nil {
				t.Fatal(err)
			}
			settings.VideoResolution = tc.configured
			if err := db.Model(&model.DramaEpisode{}).Where("id = ?", "episode").Update("settings_json", encodeDramaSettings(settings)).Error; err != nil {
				t.Fatal(err)
			}
			view, err := s.DramaShotMedia("user", "drama-project", "real-shot", "video")
			if err != nil || view.ID != "" || view.Config.Resolution != tc.want {
				t.Fatalf("first view resolution = %q, want %q: %+v, %v", view.Config.Resolution, tc.want, view, err)
			}
		})
	}
}

func TestDramaShotMediaDefaultsGenerateAudioWhenSupported(t *testing.T) {
	const user, project, shot = "user", "drama-project", "real-shot"
	for _, tc := range []struct {
		name            string
		supported       bool
		silentPriceOnly bool
		requestAudio    string
	}{
		{"audio supported", true, false, "true"},
		{"audio unsupported", false, false, "false"},
		{"only silent SKU priced", true, true, "false"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, db := newShotMediaDefaultsFixture(t, "text_to_video")
			capability := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceVolcengineArkVideo), "seedance-test")
			capability.Video.GenerateAudio.Supported = tc.supported
			if err := db.Model(&model.ChannelModel{}).Where("id = ?", "video-cm").Update("capability_config_json", mustEncodeModelCapabilityConfig(t, capability)).Error; err != nil {
				t.Fatal(err)
			}
			if tc.silentPriceOnly {
				const selector = `{"videoGenerateAudio":"false"}`
				if err := db.Model(&model.ChannelModelPriceTier{}).Where("id = ?", "video-tier").Updates(map[string]any{"selector_key": selector, "selector_json": selector}).Error; err != nil {
					t.Fatal(err)
				}
			}
			draft, err := s.DramaShotMedia(user, project, shot, "video")
			if err != nil || draft.ID != "" || draft.Config.GenerateAudio != (tc.requestAudio == "true") {
				t.Fatalf("unexpected new video setting: %+v, %v", draft, err)
			}
			saved, err := s.SaveDramaShotMedia(user, project, shot, "video", DramaShotMediaSaveRequest{ExpectedRevision: &draft.Revision, Config: draft.Config})
			if err != nil {
				t.Fatal(err)
			}
			checkRequestAudio := func(expected string) {
				t.Helper()
				plan, err := s.prepareDramaShotMedia(s.repo, user, project, shot, "video", DramaShotMediaActionRequest{})
				if err != nil || !plan.view.Ready {
					t.Fatalf("video preflight = %+v, %v", plan.view, err)
				}
				options, _ := plan.request.Input["config"].(map[string]any)
				if got := options["videoGenerateAudio"]; got != expected {
					t.Fatalf("videoGenerateAudio = %v, want %s", got, expected)
				}
			}
			checkRequestAudio(tc.requestAudio)
			if tc.requestAudio == "true" {
				saved.Config.GenerateAudio = false
				if _, err := s.SaveDramaShotMedia(user, project, shot, "video", DramaShotMediaSaveRequest{ExpectedRevision: &saved.Revision, Config: saved.Config}); err != nil {
					t.Fatal(err)
				}
				reopened, err := s.DramaShotMedia(user, project, shot, "video")
				if err != nil || reopened.Config.GenerateAudio {
					t.Fatalf("saved audio choice was not preserved: %+v, %v", reopened, err)
				}
				checkRequestAudio("false")
			}
		})
	}
}

func TestDramaShotMediaDefaultsHonorLogicalAudioConstraints(t *testing.T) {
	const user, project, shot = "user", "drama-project", "real-shot"
	s, db := newShotMediaDefaultsFixture(t, "text_to_video")
	silent := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceVolcengineArkVideo), "seedance-test")
	silent.Video.Duration = VideoDurationConfig{Selection: "enum", Values: []int{5}, Default: 5}
	silent.Video.GenerateAudio = VideoBooleanConfig{}
	if err := db.Model(&model.ChannelModel{}).Where("id = ?", "video-cm").Update("capability_config_json", mustEncodeModelCapabilityConfig(t, silent)).Error; err != nil {
		t.Fatal(err)
	}
	audible := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceVolcengineArkVideo), "seedance-audio-test")
	audible.Video.Duration = VideoDurationConfig{Selection: "enum", Values: []int{10}, Default: 10}
	audible.Video.GenerateAudio = VideoBooleanConfig{Supported: true}
	if err := db.Create(&model.ChannelModel{
		ID: "video-audio-cm", ChannelID: "channel", ModelKey: "seedance-audio-test", ProviderModelKey: "seedance-audio-test",
		Capability: "video", Protocol: model.ChannelInterfaceVolcengineArkVideo, Enabled: true,
		CapabilityConfigJSON: mustEncodeModelCapabilityConfig(t, audible), BillingMode: "per_second", PriceConfigured: true,
	}).Error; err != nil {
		t.Fatal(err)
	}
	for _, tier := range []model.ChannelModelPriceTier{
		{ID: "extended-silent-tier", SelectorJSON: `{"videoGenerateAudio":"false"}`, UnitPriceMicrocredits: 2},
		{ID: "extended-audio-tier", SelectorJSON: `{"videoGenerateAudio":"true"}`, UnitPriceMicrocredits: 3},
	} {
		tier.ChannelModelID, tier.SelectorKey = "video-audio-cm", tier.SelectorJSON
		tier.BillingMode, tier.PriceConfigured, tier.Enabled = "per_second", true, true
		if err := db.Create(&tier).Error; err != nil {
			t.Fatal(err)
		}
	}
	contract, err := CapabilitySpecFromModelCapabilityConfig(audible, "video")
	if err != nil {
		t.Fatal(err)
	}
	contract.Options["videoSeconds"] = OptionConstraint{Values: []any{5, 10}}
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin}
	if _, err := s.UpdateFeatureAvailability(admin, FeatureAvailability{ShortDramaEnabled: true, TaskCenterEnabled: true, CreditsEnabled: true, FrontendModelsEnabled: true}); err != nil {
		t.Fatal(err)
	}
	modelRequest := LogicalModelRequest{
		Code: "logical-video-audio", Name: "Video with audio options", Capability: "video", Enabled: true,
		CapabilitySpec: contract, DefaultOptions: map[string]any{"size": "9:16", "vquality": "720p", "videoSeconds": 5, "videoGenerateAudio": false},
		PricePolicy: "channel",
		Routes: []LogicalRouteRequest{
			{ChannelModelID: "video-cm", Enabled: true, Weight: 1},
			{ChannelModelID: "video-audio-cm", Enabled: true, Weight: 1},
		},
	}
	logical, err := s.SaveAdminLogicalModel(admin, "", modelRequest)
	if err != nil {
		t.Fatal(err)
	}
	p, err := s.repo.DramaProduction(project)
	if err != nil {
		t.Fatal(err)
	}
	settings := parseDramaSettings(p.SettingsJSON)
	settings.Models.Video = DramaModelChoice{LogicalModelID: logical.ID}
	settings.AspectRatio, settings.VideoResolution = "9:16", "720p"
	if err := db.Model(p).Update("settings_json", encodeDramaSettings(settings)).Error; err != nil {
		t.Fatal(err)
	}
	checkCatalog := func(wantAudio bool) {
		t.Helper()
		options, unavailable, err := s.dramaModelOptions(user, "video")
		if err != nil {
			t.Fatal(err)
		}
		index := slices.IndexFunc(options, func(option DramaModelOption) bool { return option.Choice.LogicalModelID == logical.ID })
		if index < 0 {
			t.Fatalf("logical model missing from available options: %+v", unavailable)
		}
		if option := options[index]; option.GenerateAudio == nil || *option.GenerateAudio != wantAudio {
			t.Fatalf("catalog option must advertise audio availability as %t: %+v", wantAudio, option)
		}
	}
	checkDefault := func(seconds int, wantAudio bool, wantQuote int64) {
		t.Helper()
		if err := db.Model(&model.DramaShot{}).Where("id = ?", shot).Update("duration_ms", seconds*1000).Error; err != nil {
			t.Fatal(err)
		}
		view, err := s.DramaShotMedia(user, project, shot, "video")
		if err != nil || view.ID != "" || view.Config.Seconds != seconds || view.Config.GenerateAudio != wantAudio {
			t.Fatalf("new %ds shot must default to audio=%t: %+v, %v", seconds, wantAudio, view, err)
		}
		quote, err := s.QuoteDramaShotMedia(user, project, shot, "video", DramaShotMediaSaveRequest{ExpectedRevision: &view.Revision, Config: view.Config})
		if err != nil || !quote.Ready || !quote.Priced || quote.AmountMicrocredits != wantQuote {
			t.Fatalf("%ds default with audio=%t must quote %d: %+v, %v", seconds, wantAudio, wantQuote, quote, err)
		}
	}
	checkBudget := func(wantMax int64) {
		t.Helper()
		estimateSettings := settings
		estimateSettings.EpisodeMode, estimateSettings.ChaptersPerEpisode, estimateSettings.EpisodeSeconds = DramaEpisodeModeChapter, 1, 90
		// Keep the budget limited to video prices.
		estimateSettings.Models.Text, estimateSettings.Models.Image = fakeDramaModels.Text, fakeDramaModels.Image
		estimate, err := s.EstimateDrama(user, DramaEstimateRequest{ChapterCount: 1, Settings: estimateSettings})
		if err != nil || !estimate.Priced || estimate.Videos != 18 || estimate.SampleMicrocredit != 18*5 || estimate.MaxMicrocredits != wantMax {
			t.Fatalf("estimate must use the default audio choice at each duration: %+v, %v", estimate, err)
		}
	}
	checkDefault(5, false, 5)
	checkDefault(10, true, 30)
	checkCatalog(true)
	checkBudget(18 * 30 * 14 / 10)

	modelRequest.CapabilitySpec.Options["videoGenerateAudio"] = OptionConstraint{Values: []any{false}}
	modelRequest.DefaultOptions["videoSeconds"] = 10
	if _, err := s.SaveAdminLogicalModel(admin, logical.ID, modelRequest); err != nil {
		t.Fatal(err)
	}
	checkDefault(10, false, 20)
	checkCatalog(false)
	checkBudget(18 * 20 * 14 / 10)
}

func TestDramaShotMediaDefaultsRecoverLegacyScreenSettings(t *testing.T) {
	s, db, saved := shotMediaFixture(t)
	p, err := s.repo.DramaProduction(saved.ProjectID)
	if err != nil {
		t.Fatal(err)
	}
	settings := parseDramaSettings(p.SettingsJSON)
	settings.AspectRatio = "16:9"
	settings.VideoResolution = "1080p"
	if err := db.Model(&model.DramaEpisode{}).Where("id = ?", saved.EpisodeID).Update("settings_json", encodeDramaSettings(settings)).Error; err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ ratio, resolution, wantRatio, wantResolution string }{
		{"", "", "16:9", "1080p"},
		{"auto", "auto", "16:9", "1080p"},
		{"9:16", "auto", "9:16", "1080p"},
		{"auto", "720p", "16:9", "720p"},
		{"9:16", "720p", "9:16", "720p"},
	} {
		config := saved.Config
		config.AspectRatio, config.Resolution = tc.ratio, tc.resolution
		legacy, err := json.Marshal(config)
		if err != nil {
			t.Fatal(err)
		}
		if err := db.Model(&model.DramaShotMedia{}).Where("id = ?", saved.ID).UpdateColumn("config_json", string(legacy)).Error; err != nil {
			t.Fatal(err)
		}
		view, err := s.DramaShotMedia("user", saved.ProjectID, saved.ShotID, "video")
		if err != nil || view.Revision != saved.Revision || view.Config.AspectRatio != tc.wantRatio || view.Config.Resolution != tc.wantResolution || view.Config.FirstFrameResourceID != "ref-one" || view.Config.LastFrameResourceID != "ref-two" {
			t.Fatalf("wrong legacy settings for %+v, frames should stay intact: %+v, %v", tc, view.Config, err)
		}
	}
}

func TestDramaShotVideoRejectsMissingOrIncompatibleScreenSettings(t *testing.T) {
	s, _, saved := shotMediaFixture(t)
	for _, tc := range []struct{ ratio, resolution, reason string }{
		{"9:16", "", "请选择镜头视频分辨率"},
		{"9:16", "auto", "请选择镜头视频分辨率"},
		{"auto", "720p", "请选择镜头视频画幅"},
		{"9:16", "768p", "请选择可用分辨率"},
		{"2:1", "720p", "请选择可用画幅"},
	} {
		draft := saved.Config
		draft.AspectRatio, draft.Resolution = tc.ratio, tc.resolution
		request := DramaShotMediaSaveRequest{ExpectedRevision: &saved.Revision, Config: draft}
		if _, err := s.SaveDramaShotMedia("user", saved.ProjectID, saved.ShotID, "video", request); !isAppErrorStatus(err, 400) || !strings.Contains(err.Error(), tc.reason) {
			t.Fatalf("invalid settings were saved or reported incorrectly for %+v: %v", tc, err)
		}
		quote, err := s.QuoteDramaShotMedia("user", saved.ProjectID, saved.ShotID, "video", request)
		if err != nil || quote.Ready || quote.Priced || !strings.Contains(quote.Reason, tc.reason) {
			t.Fatalf("invalid settings were admitted or reported incorrectly for %+v: %+v, %v", tc, quote, err)
		}
	}
}

func TestDramaShotMediaDefaultsTranslateFixedScreenResolutionAtSubmission(t *testing.T) {
	s, db := newShotMediaDefaultsFixture(t, "reference_video")
	capability := autoDLProfile(t, false)
	capability.Video.DefaultResolution = "768p横"
	if err := db.Model(&model.ChannelModel{}).Where("id = ?", "video-cm").Updates(map[string]any{
		"protocol": "autodl-comfyui", "provider_model_key": "minimax_h3_zm_u24", "capability_config_json": mustEncodeModelCapabilityConfig(t, capability),
	}).Error; err != nil {
		t.Fatal(err)
	}
	p, err := s.repo.DramaProduction("drama-project")
	if err != nil {
		t.Fatal(err)
	}
	shot, err := s.repo.DramaShot("drama-project", "real-shot")
	if err != nil {
		t.Fatal(err)
	}
	settings := parseDramaSettings(p.SettingsJSON)
	settings.AspectRatio = "9:16"
	for _, tc := range []struct{ configured, option, protocol string }{{"480p", "480p", "480p竖"}, {"", "768p", "768p竖"}, {"1080p", "1080p", ""}} {
		settings.VideoResolution = tc.configured
		if err := db.Model(&model.DramaEpisode{}).Where("id = ?", "episode").Update("settings_json", encodeDramaSettings(settings)).Error; err != nil {
			t.Fatal(err)
		}
		view, err := s.DramaShotMedia("user", shot.ProjectID, shot.ID, "video")
		if err != nil || view.Config.Resolution != tc.option {
			t.Fatalf("editor resolution = %q, want %q: %v", view.Config.Resolution, tc.option, err)
		}
		if tc.protocol == "" {
			if _, err := s.SaveDramaShotMedia("user", shot.ProjectID, shot.ID, "video", DramaShotMediaSaveRequest{ExpectedRevision: &view.Revision, Config: view.Config}); !isAppErrorStatus(err, 400) || !strings.Contains(err.Error(), "1080p") {
				t.Fatalf("unsupported fixed-screen tier should require an explicit correction: %v", err)
			}
			continue
		}
		input, err := s.dramaShotMediaInput(s.repo, "user", *shot, "video", view.Config)
		if err != nil {
			t.Fatal(err)
		}
		config := input["config"].(map[string]any)
		if config["size"] != "" || config["vquality"] != tc.protocol {
			t.Fatalf("protocol config = %+v, want %s and no independent aspect ratio", config, tc.protocol)
		}
	}
}

func TestDramaShotMediaDefaultsKeepSavedEmptyReferenceSelection(t *testing.T) {
	s, db := newShotMediaDefaultsFixture(t, "reference_video")
	if err := db.Create(&model.DramaCast{ID: "hero", ProjectID: "drama-project", Kind: "character", ImageStatus: model.DramaMediaReady, ImageResourceID: "ref-one"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.DramaShot{}).Where("id = ?", "real-shot").Update("cast_ids_json", `["hero"]`).Error; err != nil {
		t.Fatal(err)
	}
	view, err := s.DramaShotMedia("user", "drama-project", "real-shot", "video")
	if err != nil || !slices.Equal(view.Config.ReferenceResourceIDs, []string{"ref-one"}) {
		t.Fatalf("unexpected initial references: %+v, %v", view.Config, err)
	}
	view.Config.ReferenceResourceIDs = []string{}
	view.Config.ReferenceSlots = []DramaShotReferenceSlot{}
	custom := true
	view.Config.CustomReferenceSelection = &custom
	if _, err := s.SaveDramaShotMedia("user", "drama-project", "real-shot", "video", DramaShotMediaSaveRequest{ExpectedRevision: &view.Revision, Config: view.Config}); err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.DramaCast{}).Where("id = ?", "hero").Update("image_resource_id", "ref-two").Error; err != nil {
		t.Fatal(err)
	}
	stored, err := s.DramaShotMedia("user", "drama-project", "real-shot", "video")
	if err != nil || stored.ID == "" || len(stored.Config.ReferenceResourceIDs) != 0 || len(stored.Config.ReferenceSubjects) != 0 {
		t.Fatalf("saved empty references were refilled: %+v, %v", stored.Config, err)
	}
}

func TestDramaShotMediaDefaultsRefreshLegacyEmptyVideoReferences(t *testing.T) {
	for _, operation := range []string{"text_to_video", "reference_to_video"} {
		t.Run(operation, func(t *testing.T) {
			s, db, saved := shotMediaFixture(t)
			cast := model.DramaCast{ID: "hero", ProjectID: saved.ProjectID, Name: "主角", Kind: "character"}
			newCast := model.DramaCast{ID: "other", ProjectID: saved.ProjectID, Name: "同伴", Kind: "character"}
			for _, record := range []any{&cast, &newCast, &model.Resource{ID: "other-image", UserID: "user", Kind: "image", Status: model.ResourceStatusReady, MimeType: "image/png"}} {
				if err := db.Create(record).Error; err != nil {
					t.Fatal(err)
				}
			}
			if err := db.Model(&model.DramaShot{}).Where("id = ?", saved.ShotID).Update("cast_ids_json", `["other","hero"]`).Error; err != nil {
				t.Fatal(err)
			}
			legacy := saved.Config
			legacy.Operation, legacy.FirstFrameResourceID, legacy.LastFrameResourceID = operation, "", ""
			legacy.ReferenceResourceIDs = []string{}
			encoded, err := json.Marshal(legacy)
			if err != nil {
				t.Fatal(err)
			}
			if err := db.Model(&model.DramaShotMedia{}).Where("id = ?", saved.ID).Update("config_json", string(encoded)).Error; err != nil {
				t.Fatal(err)
			}
			before := mustShotMedia(t, s)
			if len(before.Config.ReferenceResourceIDs) != 0 {
				t.Fatalf("asset without adopted image was associated: %+v", before.Config)
			}
			if err := db.Model(&cast).Update("image_resource_id", "ref-one").Error; err != nil {
				t.Fatal(err)
			}
			view := mustShotMedia(t, s)
			if view.Revision != saved.Revision || !slices.Equal(view.Config.ReferenceResourceIDs, []string{"ref-one"}) || view.Config.ReferenceSubjects["ref-one"] != cast.ID || view.Config.CustomReferenceSelection == nil || *view.Config.CustomReferenceSelection {
				t.Fatalf("legacy empty config did not acquire the adopted image: %+v", view.Config)
			}
			view.Config.Prompt = "@[shot-image:ref-one]看向参考图1。"
			manualPrompt := ""
			view.Config.PromptSourceHash = &manualPrompt
			stored, err := s.SaveDramaShotMedia("user", saved.ProjectID, saved.ShotID, "video", DramaShotMediaSaveRequest{ExpectedRevision: &view.Revision, Config: view.Config})
			if err != nil {
				t.Fatal(err)
			}
			if err := db.Model(&cast).Update("image_resource_id", "ref-two").Error; err != nil {
				t.Fatal(err)
			}
			if err := db.Model(&newCast).Update("image_resource_id", "other-image").Error; err != nil {
				t.Fatal(err)
			}
			plan, err := s.prepareDramaShotMedia(s.repo, "user", saved.ProjectID, saved.ShotID, "video", DramaShotMediaActionRequest{ExpectedRevision: &stored.Revision})
			if err != nil || !plan.view.Ready || !slices.Equal(plan.view.Config.ReferenceResourceIDs, []string{"other-image", "ref-two"}) || plan.view.Config.Prompt != "@[shot-image:ref-two]看向@[shot-image:ref-two]。" {
				t.Fatalf("preflight lost automatic image or its prompt binding: %+v, %v", plan.view, err)
			}
			refs := plan.request.Input["referenceImages"].([]any)
			if operation == "text_to_video" {
				if len(refs) != 0 || !strings.Contains(plan.request.Prompt, "主角看向主角。") || strings.Contains(plan.request.Prompt, "参考图1") {
					t.Fatalf("text request retained image bindings: %+v", plan.request.Input)
				}
			} else if len(refs) != 2 || refs[1].(map[string]any)["storageKey"] != "resource:ref-two" || !strings.Contains(plan.request.Prompt, "参考图2看向参考图2。") {
				t.Fatalf("reference request lost image bindings: %+v", plan.request.Input)
			}
		})
	}
}

func TestDramaShotMediaCompletionKeepsResultAfterAutomaticReferenceChanges(t *testing.T) {
	for _, test := range []struct{ name, updatedCast string }{
		{"drops_the_old_subject", "earlier"},
		{"replaces_the_same_subject_image", "later"},
		{"keeps_the_submitted_image", ""},
	} {
		t.Run(test.name, func(t *testing.T) {
			const user = "user"
			s, db, saved := shotMediaFixture(t)
			production, err := s.repo.DramaProduction(saved.ProjectID)
			if err != nil {
				t.Fatal(err)
			}
			settings := parseDramaSettings(production.SettingsJSON)
			settings.ReferenceLimit = 1
			if err := db.Model(production).Update("settings_json", encodeDramaSettings(settings)).Error; err != nil {
				t.Fatal(err)
			}
			for _, row := range []any{
				&model.DramaSegment{ID: "reference-result-segment", ProjectID: saved.ProjectID, EpisodeID: saved.EpisodeID},
				&model.DramaCast{ID: "earlier", ProjectID: saved.ProjectID, Name: "同伴", Kind: "character"},
				&model.DramaCast{ID: "later", ProjectID: saved.ProjectID, Name: "主角", Kind: "character", ImageResourceID: "ref-one"},
			} {
				if err := db.Create(row).Error; err != nil {
					t.Fatal(err)
				}
			}
			if err := db.Model(&model.DramaShot{}).Where("id = ?", saved.ShotID).Update("cast_ids_json", `["later"]`).Error; err != nil {
				t.Fatal(err)
			}
			manual, custom := "", false
			config := saved.Config
			config.Operation, config.FirstFrameResourceID, config.LastFrameResourceID = "reference_to_video", "", ""
			config.CustomReferenceSelection, config.PromptSourceHash = &custom, &manual
			config.Prompt = "@[shot-image:ref-one]面向镜头"
			if _, err := s.SaveDramaShotMedia(user, saved.ProjectID, saved.ShotID, "video", DramaShotMediaSaveRequest{ExpectedRevision: &saved.Revision, Config: config}); err != nil {
				t.Fatal(err)
			}
			task, err := s.ExecuteDramaShotMedia(user, saved.ProjectID, saved.ShotID, "video", shotMediaConfirmed(t, s, "automatic-reference-completion"))
			if err != nil {
				t.Fatal(err)
			}
			if test.updatedCast != "" {
				if _, err := s.SetDramaCastImage(user, saved.ProjectID, test.updatedCast, SetDramaCastImageRequest{ResourceID: "ref-two", Source: "upload"}); err != nil {
					t.Fatal(err)
				}
			}
			if test.updatedCast == "earlier" {
				if err := db.Model(&model.DramaShot{}).Where("id = ?", saved.ShotID).Update("cast_ids_json", `["earlier","later"]`).Error; err != nil {
					t.Fatal(err)
				}
			}
			const resultID = "completed-original-reference"
			completeShotMedia(t, s, db, task.ID, resultID)
			view := mustShotMedia(t, s)
			if len(view.Takes) != 1 || view.Takes[0].ResourceID != resultID {
				t.Fatalf("completed video must stay in history: %+v", view)
			}
			if test.updatedCast == "" {
				if view.Status != model.DramaMediaReady || view.ResourceID != resultID || !view.Takes[0].Current {
					t.Fatalf("result must be adopted when the reference is unchanged: %+v", view)
				}
			} else if view.Status != model.DramaMediaStale || view.ResourceID != "" || view.Takes[0].Current {
				t.Fatalf("result must not be adopted when the reference changes: %+v", view)
			}
		})
	}
}

func TestDramaShotMediaDefaultsUseCurrentShotImageForStoryboardModes(t *testing.T) {
	for _, mode := range []string{"grid_image", "storyboard"} {
		for _, state := range []string{"adopted", "foreign", "stale-script", "stale-config", "missing", "unconfigured"} {
			t.Run(mode+"/"+state, func(t *testing.T) {
				s, db := newShotMediaDefaultsFixture(t, mode)
				shot, _ := s.repo.DramaShot("drama-project", "real-shot")
				image := model.DramaShotMedia{ID: "image-slot", ProjectID: shot.ProjectID, EpisodeID: shot.EpisodeID, ShotID: shot.ID, Kind: "image", ResourceID: "ref-one", CurrentTakeID: "adopted-take", Status: "ready", ScriptHash: dramaShotScriptHash(*shot)}
				switch state {
				case "foreign":
					image.ResourceID = "private"
				case "missing":
					image.ResourceID = "deleted-resource"
				case "stale-script":
					image.ScriptHash = "old-script"
				case "stale-config":
					image.Status = "stale"
				}
				if state != "unconfigured" {
					if err := db.Create(&image).Error; err != nil {
						t.Fatal(err)
					}
				}
				view, err := s.DramaShotMedia("user", shot.ProjectID, shot.ID, "video")
				if err != nil {
					t.Fatal(err)
				}
				if state == "adopted" {
					if view.Config.Operation != "image_to_video" || view.Config.FirstFrameResourceID != "ref-one" || len(view.Config.ReferenceResourceIDs) != 0 {
						t.Fatalf("adopted image must be first frame: %+v", view.Config)
					}
				} else {
					if view.Config.Operation != "image_to_video" || view.Config.FirstFrameResourceID != "" {
						t.Fatalf("invalid image must not change selected mode: %+v", view.Config)
					}
					assertIncompleteShotMediaDefaultsSaveAndBlock(t, s, db, shot.ProjectID, shot.ID, view.Config)
				}
			})
		}
	}
}

func TestDramaShotMediaDefaultsDoNotReplaceSavedConfigOrSilentlyDropMode(t *testing.T) {
	s, db, saved := shotMediaFixture(t)
	p, _ := s.repo.DramaProduction("drama-project")
	settings := parseDramaSettings(p.SettingsJSON)
	settings.Storyboard.GenerationMode = "reference_video"
	if err := db.Model(p).Update("settings_json", encodeDramaSettings(settings)).Error; err != nil {
		t.Fatal(err)
	}
	view, err := s.DramaShotMedia("user", "drama-project", "real-shot", "video")
	if err != nil || dramaShotMediaDigest(view.Config) != dramaShotMediaDigest(saved.Config) || view.Revision != saved.Revision {
		t.Fatalf("saved config changed: %+v, %v", view, err)
	}
	if err := db.Delete(&model.DramaShotMedia{}, "id = ?", saved.ID).Error; err != nil {
		t.Fatal(err)
	}
	view, err = s.DramaShotMedia("user", "drama-project", "real-shot", "video")
	if err != nil || view.Config.Operation != "reference_to_video" || len(view.Config.ReferenceResourceIDs) != 0 {
		t.Fatalf("missing references must retain selected mode: %+v, %v", view.Config, err)
	}
	assertIncompleteShotMediaDefaultsSaveAndBlock(t, s, db, "drama-project", "real-shot", view.Config)
}

func assertIncompleteShotMediaDefaultsSaveAndBlock(t *testing.T, s *Service, db *gorm.DB, projectID, shotID string, config DramaShotMediaConfig) {
	t.Helper()
	zero := int64(0)
	saved, err := s.SaveDramaShotMedia("user", projectID, shotID, "video", DramaShotMediaSaveRequest{ExpectedRevision: &zero, Config: config})
	if err != nil || saved.Config.Operation != config.Operation || len(dramaShotMediaReferenceIDs(saved.Config)) != 0 {
		t.Fatalf("missing images must preserve a saveable incomplete mode: %+v, %v", saved.Config, err)
	}
	quote, err := s.QuoteDramaShotMedia("user", projectID, shotID, "video", DramaShotMediaSaveRequest{ExpectedRevision: &saved.Revision, Config: saved.Config})
	if err != nil || quote.Ready || quote.Priced || quote.ConfirmationToken != "" || quote.Reason != "所选视频模式需要参考图片或首尾帧" {
		t.Fatalf("missing images must block draft quote: %+v, %v", quote, err)
	}
	preflight, err := s.PreflightDramaShotMedia("user", projectID, shotID, "video", DramaShotMediaActionRequest{ExpectedRevision: &saved.Revision})
	if err != nil || preflight.Ready || preflight.Priced || preflight.ConfirmationToken != "" || preflight.Reason != quote.Reason {
		t.Fatalf("missing images must block saved preflight: %+v, %v", preflight, err)
	}
	for _, entity := range []any{&model.Task{}, &model.BillingOrder{}, &model.DramaTake{}} {
		var count int64
		if err := db.Model(entity).Count(&count).Error; err != nil || count != 0 {
			t.Fatalf("incomplete mode created %T: %d, %v", entity, count, err)
		}
	}
	var wallet model.CreditAccount
	if err := db.First(&wallet, "user_id = ?", "user").Error; err != nil || wallet.AvailableMicrocredits != 10000 || wallet.ReservedMicrocredits != 0 {
		t.Fatalf("incomplete mode charged credits: %+v, %v", wallet, err)
	}
}
