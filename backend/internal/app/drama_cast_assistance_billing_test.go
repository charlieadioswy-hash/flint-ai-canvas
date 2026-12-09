package app

import (
	"strings"
	"testing"

	"yingce/backend/internal/model"
)

func TestDramaCastAssistanceTokenQuoteIncludesAppearanceContext(t *testing.T) {
	for _, pricingPath := range []string{"direct", "channel", "unified"} {
		t.Run(pricingPath, func(t *testing.T) {
			checkDramaCastAssistanceTokenQuote(t, pricingPath)
		})
	}
}

func checkDramaCastAssistanceTokenQuote(t *testing.T, pricingPath string) {
	t.Helper()
	s, db, req := castAssistanceFixture(t)
	prices := map[string]any{
		"billing_mode": "token", "unit_price_microcredits": 0,
		"input_token_price_microcredits": CreditScale, "output_token_price_microcredits": CreditScale,
	}
	if err := db.Model(&model.ChannelModel{}).Where("id = ?", "cm").Updates(prices).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.ChannelModelPriceTier{}).Where("id = ?", "tier").Updates(prices).Error; err != nil {
		t.Fatal(err)
	}
	if pricingPath != "direct" {
		const id, revision = "logical-appearance-text", "logical-appearance-revision"
		for _, row := range []any{
			&model.LogicalModel{ID: id, Code: id, Capability: "text", Enabled: true, ActiveRevisionID: revision,
				PricePolicy: pricingPath, BillingMode: "token", InputPriceMicrocredits: CreditScale, OutputPriceMicrocredits: CreditScale},
			&model.LogicalModelRevision{ID: revision, LogicalModelID: id, Version: 1,
				CapabilitySpecJSON: `{"version":1,"capability":"text","options":{}}`, DefaultOptionsJSON: "{}"},
			&model.LogicalModelRoute{ID: "logical-appearance-route", LogicalModelRevisionID: revision, ChannelModelID: "cm", Enabled: true, Weight: 1},
		} {
			if err := db.Create(row).Error; err != nil {
				t.Fatal(err)
			}
		}
		features := defaultFeatureAvailability()
		features.FrontendModelsEnabled = true
		saveAdmissionFeatures(t, s, features)
		req.Model = DramaModelChoice{LogicalModelID: id}
	}

	projectQuote, err := s.PreflightDramaCastAssistance("user", "assist-project", "assist-cast", req)
	if err != nil || !projectQuote.Ready {
		t.Fatalf("project preflight = %+v, %v", projectQuote, err)
	}

	req.EpisodeID = "token-quote-episode"
	chapter := model.ProjectUnit{
		ID: "token-quote-chapter", ProjectID: "assist-project", Kind: model.ProjectUnitKindChapter, Status: model.ProjectUnitStatusReady,
		SourceText: "秦子文穿着深色斗篷。\n" + strings.Repeat("夜雨顺着帽檐滴落。", 40),
	}
	episode := model.DramaEpisode{
		ID: req.EpisodeID, ProjectID: chapter.ProjectID, Number: 1, Synopsis: "深夜巡城",
		ChapterIDsJSON: encodeStringList([]string{chapter.ID}),
		SettingsJSON:   `{"stylePrompt":"` + strings.Repeat("保持低饱和灰蓝调。", 35) + `"}`,
	}
	if err := db.Create(&chapter).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&episode).Error; err != nil {
		t.Fatal(err)
	}

	episodeQuote, err := s.PreflightDramaCastAssistance("user", episode.ProjectID, "assist-cast", req)
	if err != nil || !episodeQuote.Ready || !episodeQuote.Estimated || episodeQuote.AmountMicrocredits <= projectQuote.AmountMicrocredits {
		t.Fatalf("episode preflight = %+v, %v, project preflight = %+v", episodeQuote, err, projectQuote)
	}
	req.ConfirmationToken, req.ClientOperationID = episodeQuote.ConfirmationToken, "assist-token-quote"
	task, err := s.ExecuteDramaCastAssistance("user", episode.ProjectID, "assist-cast", req)
	if err != nil || task == nil {
		t.Fatalf("execute = %v, %v", task, err)
	}
	if task.LogicalModelID != req.Model.LogicalModelID {
		t.Fatalf("task logical model = %q, want %q", task.LogicalModelID, req.Model.LogicalModelID)
	}
	var order model.BillingOrder
	if err := db.Where("task_id = ?", task.ID).First(&order).Error; err != nil {
		t.Fatal(err)
	}
	if order.BillingMode != "token" || order.AmountMicrocredits != episodeQuote.AmountMicrocredits {
		t.Fatalf("reserved %d in %s mode, quoted %d", order.AmountMicrocredits, order.BillingMode, episodeQuote.AmountMicrocredits)
	}
}
