package app

import (
	"testing"
	"yingce/backend/internal/model"
)

func TestPurchaseSpecs(t *testing.T) {
	s, db, a := seedRepricingModels(t)
	if err := db.AutoMigrate(&model.AdminAuditEvent{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.ChannelModel{}).Where("id=?", "a").Updates(map[string]any{"capability": "video", "capability_config_json": `{"version":1,"video":{"resolutions":["720p"],"generateAudio":{"supported":true}}}`}).Error; err != nil {
		t.Fatal(err)
	}
	pol := defaultCreditPolicy()
	pol.Margin = testMargin()
	pol.Margin.ModelCostRates = map[string]int64{}
	pol.Margin.VIPGroup = ""
	pol.Margin.VIPPayBPS = 10000
	v, err := s.PreviewMarginPolicy(a, pol.Margin)
	if err != nil {
		t.Fatal(err)
	}
	pol.PreviewKey = v.Key
	pol, err = s.UpdateCreditPolicy(a, pol)
	if err != nil {
		t.Fatal(err)
	}
	r := repricingRequest("a", 200000)
	r.PriceTiers[0].ID = "spec-0"
	r.PriceTiers = append(r.PriceTiers, repricingRequest("a", 400000).PriceTiers[0])
	r.PriceTiers[1].ID = "spec-1"
	req := PurchaseRequest{Revision: pol.Revision, Currency: "CNY", Fx: 1000000, Models: []ChannelModelRepriceRequest{r}, Specs: &PurchaseSpecs{BillingMode: "per_second", Selectors: []map[string]string{{"vquality": "720p", "videoGenerateAudio": "false"}, {"vquality": "720p", "videoGenerateAudio": "true"}}}}
	p, err := s.PurchasePrices(a, req)
	if err != nil {
		t.Fatal(err)
	}
	req.PreviewKey = p.Key
	req.Specs.Selectors[1]["vquality"] = "4k"
	if _, err = s.PurchasePrices(a, req); err == nil {
		t.Fatal("unsupported resolution")
	}
	req.Specs.Selectors[1]["vquality"] = "720p"
	if _, err = s.PurchasePrices(a, req); err != nil {
		t.Fatal(err)
	}
	m, err := s.repo.ChannelModelByKey("channel", "a")
	if err != nil || len(m.PriceTiers) != 2 {
		t.Fatal(err)
	}
	for _, test := range []struct {
		resolution, audio string
		cost              int64
	}{{"720p", "true", 40000000}, {"720p", "false", 20000000}, {"1080p", "true", 0}} {
		tier := channelModelPriceTierForIntent(*m, ModelRequestIntent{Capability: "video", Options: map[string]any{"vquality": test.resolution, "videoGenerateAudio": test.audio}})
		if test.cost == 0 && tier != nil || test.cost != 0 && (tier == nil || tier.CostPricing.UnitPriceMicrocredits != test.cost) {
			t.Fatalf("match %+v got %+v", test, tier)
		}
	}
}
