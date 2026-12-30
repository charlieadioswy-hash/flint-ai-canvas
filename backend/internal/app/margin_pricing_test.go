package app

import (
	"testing"
	"yingce/backend/internal/model"
)

func testMargin() *MarginPolicy {
	return &MarginPolicy{PointsPerYuan: 100, MarginBPS: 3000, VIPPayBPS: 9000, VIPGroup: "vip", ProtectVIP: true, ModelCostRates: map[string]int64{"a": 1}}
}

func TestMarginOrderAndPreview(t *testing.T) {
	s, db, admin := seedRepricingModels(t)
	if err := db.AutoMigrate(&model.AdminAuditEvent{}); err != nil {
		t.Fatal(err)
	}
	for _, code := range []string{"default", "vip"} {
		if err := db.Create(&model.UserGroup{ID: code, Code: code, AllChannels: true, RatioBasisPoints: 8000}).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Create(&model.User{ID: code, Username: code, UserGroup: code, Role: model.UserRoleUser, Status: model.UserStatusActive}).Error; err != nil {
			t.Fatal(err)
		}
	}
	pol := defaultCreditPolicy()
	pol.DefaultMultiplierBPS = 20000
	pol.Margin = testMargin()
	preview, err := s.PreviewMarginPolicy(admin, pol.Margin)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.UpdateCreditPolicy(admin, pol); err == nil {
		t.Fatal("missing preview accepted")
	}
	pol.PreviewKey = preview.Key
	saved, err := s.UpdateCreditPolicy(admin, pol)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.UpdateCreditPolicy(admin, pol); err == nil {
		t.Fatal("stale edit accepted")
	}
	for code, want := range map[string]int64{"default": 158740000, "vip": 142870000} {
		order, err := s.newBillingOrder(code, "task", "key", "channel", "a", "text", "scene", 1, tokenBillingEstimate{})
		if err != nil {
			t.Fatal(err)
		}
		if order.AmountMicrocredits != want || order.MultiplierBasisPoints != 10000 || order.CostPricing.UnitPriceMicrocredits != 100000000 {
			t.Fatalf("wrong order for %s: %+v", code, order)
		}
		if code == "vip" && preview.VIP["a"][0].UnitPriceMicrocredits != want {
			t.Fatal("preview drift")
		}
	}
	other, err := s.newBillingOrder("default", "task", "other", "channel", "b", "text", "scene", 1, tokenBillingEstimate{})
	if err != nil || other.AmountMicrocredits != 15 {
		t.Fatalf("legacy pricing changed %v %v", other, err)
	}
	saved.Margin.ModelCostRates = map[string]int64{}
	preview, err = s.PreviewMarginPolicy(admin, saved.Margin)
	if err != nil {
		t.Fatal(err)
	}
	saved.PreviewKey = preview.Key
	if _, err = s.UpdateCreditPolicy(admin, saved); err != nil {
		t.Fatal(err)
	}
	restored, err := s.newBillingOrder("vip", "task", "restore", "channel", "a", "text", "scene", 1, tokenBillingEstimate{})
	if err != nil || restored.AmountMicrocredits != 15 {
		t.Fatalf("restore failed %v %v", restored, err)
	}
}

func TestMarginPricingModes(t *testing.T) {
	p := testMargin()
	p.BonusBPS = 2000
	for _, mode := range []string{"fixed_request", "per_second", "token"} {
		tier := model.ChannelModelPriceTier{Enabled: true, PriceConfigured: true, BillingMode: mode, CostPricing: model.CreditCostPricing{Configured: true, UnitPriceMicrocredits: 1_000_000, OutputTokenPriceMicrocredits: 1_000_000, ReferenceVideoUnitPriceMicrocredits: 2_000_000, ReferenceVideoOutputTokenPriceMicrocredits: 2_000_000}}
		item := model.ChannelModel{ID: "a", Capability: "video", ReferenceVideoBilling: true, PriceTiers: []model.ChannelModelPriceTier{tier}}
		got, err := p.project(item, "vip")
		if err != nil {
			t.Fatal(err)
		}
		x := got.PriceTiers[0]
		if mode == "per_second" && x.ReferenceVideoUnitPriceMicrocredits < 342857142 {
			t.Fatal("missing reference price")
		}
		if mode == "token" && x.ReferenceVideoOutputTokenPriceMicrocredits < 342857142 {
			t.Fatal("missing reference token price")
		}
		if mode == "fixed_request" && x.UnitPriceMicrocredits != 171440000 {
			t.Fatalf("unexpected bonus pricing %d", x.UnitPriceMicrocredits)
		}
		if item.PriceTiers[0].CostPricing.UnitPriceMicrocredits != 1_000_000 {
			t.Fatal("shared snapshot mutated")
		}
	}
	if _, _, err := p.prices(1<<62, 1, 1, false); err == nil {
		t.Fatal("overflow accepted")
	}
	if _, err := p.project(model.ChannelModel{ID: "a"}, "vip"); err == nil {
		t.Fatal("unpriced model accepted")
	}
}

func TestMarginImagePricingAndGuards(t *testing.T) {
	p := testMargin()
	img := &model.ImagePricing{InputPriceMicrocredits: 1000, OutputTiers: []model.ImagePriceTier{{UnitPriceMicrocredits: 1_000_000}}}
	m := model.ChannelModel{ID: "a", Enabled: true, Capability: "image", PriceTiers: []model.ChannelModelPriceTier{{Enabled: true, PriceConfigured: true, BillingMode: "image_usage", CostPricing: model.CreditCostPricing{Configured: true, ImagePricing: img}}}}
	projected, err := p.project(m, "vip")
	if err != nil {
		t.Fatal(err)
	}
	if projected.PriceTiers[0].ImagePricing.OutputTiers[0].UnitPriceMicrocredits != 142857144 || img.OutputTiers[0].UnitPriceMicrocredits != 1_000_000 {
		t.Fatalf("wrong image price or modified source: %+v", projected.PriceTiers[0].ImagePricing)
	}
	img.OutputTiers[0].UnitPriceMicrocredits = 0
	if p.checkChange(m) == nil {
		t.Fatal("allowed free output")
	}
	p.VIPGroup = "default"
	if p.validate() == nil {
		t.Fatal("default group treated as vip")
	}
}

func TestMarginRejectsStalePreview(t *testing.T) {
	s, db, admin := seedRepricingModels(t)
	policy := defaultCreditPolicy()
	policy.Margin = testMargin()
	policy.Margin.VIPGroup = ""
	policy.Margin.VIPPayBPS = 10000
	preview, err := s.PreviewMarginPolicy(admin, policy.Margin)
	if err != nil {
		t.Fatal(err)
	}
	policy.PreviewKey = preview.Key
	if err := db.Model(&model.ChannelModelPriceTier{}).Where("id = ?", "tier-a").Update("cost_unit_price_microcredits", 2_000_000).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := s.UpdateCreditPolicy(admin, policy); err == nil {
		t.Fatal("stale cost accepted")
	}
	got, err := s.creditPolicy()
	if err != nil || got.Margin != nil {
		t.Fatal("failed change leaked")
	}
}
