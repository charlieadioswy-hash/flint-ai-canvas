package app

import (
	"testing"
	"yingce/backend/internal/model"
)

func TestPurchasePrices(t *testing.T) {
	s, db, a := seedRepricingModels(t)
	if err := db.AutoMigrate(&model.AdminAuditEvent{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.UserGroup{ID: "vip", Code: "vip", AllChannels: true, RatioBasisPoints: 8000}).Error; err != nil {
		t.Fatal(err)
	}
	pol := defaultCreditPolicy()
	pol.Margin = testMargin()
	pol.Margin.ModelCostRates = map[string]int64{}
	v, err := s.PreviewMarginPolicy(a, pol.Margin)
	if err != nil {
		t.Fatal(err)
	}
	pol.PreviewKey = v.Key
	pol, err = s.UpdateCreditPolicy(a, pol)
	if err != nil {
		t.Fatal(err)
	}
	req := PurchaseRequest{Currency: "USD", Fx: 7000000, Revision: pol.Revision, Models: []ChannelModelRepriceRequest{repricingRequest("a", 100000)}}
	q, err := s.PurchasePrices(a, req)
	if err != nil {
		t.Fatal(err)
	}
	if q.Regular["a"][0].UnitPriceMicrocredits != 111120000 || q.VIP["a"][0].UnitPriceMicrocredits != 100010000 {
		t.Fatalf("unexpected USD projection: %+v", q)
	}
	req.PreviewKey = q.Key
	req.Fx++
	if _, err = s.PurchasePrices(a, req); err == nil {
		t.Fatal("stale preview accepted")
	}
	req.Fx--
	if _, err = s.PurchasePrices(a, req); err != nil {
		t.Fatal(err)
	}
	if _, err = s.PurchasePrices(a, req); err == nil {
		t.Fatal("repeat accepted")
	}
	m, err := s.repo.ChannelModelByKey("channel", "a")
	if err != nil {
		t.Fatal(err)
	}
	if m.PriceTiers[0].CostPricing.UnitPriceMicrocredits != 70000000 {
		t.Fatal("cost mismatch")
	}
	pol, err = s.creditPolicy()
	if err != nil {
		t.Fatal(err)
	}
	if pol.Margin.ModelCostRates["a"] != 100 {
		t.Fatal("conversion not stored")
	}
	x := int64(5000)
	pol.Margin.Overrides = map[string]ModelPriceOverride{"a": {MarginBPS: &x}}
	custom, err := pol.Margin.project(*m, "vip")
	if err != nil || custom.PriceTiers[0].UnitPriceMicrocredits != 140010000 {
		t.Fatalf("custom price: %v %v", custom, err)
	}
	pol.Margin.Overrides["a"] = ModelPriceOverride{Fixed: map[string]map[string]int64{"tier-a": {"unitPriceMicrocredits": 123000000}}}
	fixed, err := pol.Margin.project(*m, "vip")
	if err != nil || fixed.PriceTiers[0].UnitPriceMicrocredits != 110700000 {
		t.Fatalf("fixed price: %v %v", fixed, err)
	}
}
