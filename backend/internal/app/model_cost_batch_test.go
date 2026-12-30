package app

import (
	"testing"
	"yingce/backend/internal/model"
)

func TestBatchCostsOnly(t *testing.T) {
	s, db, a := seedRepricingModels(t)
	if err := db.AutoMigrate(&model.AdminAuditEvent{}); err != nil {
		t.Fatal(err)
	}
	requests := []ChannelModelRepriceRequest{repricingRequest("a", 321), repricingRequest("b", 654)}
	requests[1].PriceTiers[0].PriceVersion = 2
	if _, err := s.UpdateModelCosts(a, requests); err == nil {
		t.Fatal("stale tier accepted")
	}
	requests[1].PriceTiers[0].PriceVersion = 1
	if n, err := s.UpdateModelCosts(a, requests); err != nil || n != 2 {
		t.Fatalf("%d %v", n, err)
	}
	for key, want := range map[string]int64{"a": 321, "b": 654} {
		item, err := s.repo.ChannelModelByKey("channel", key)
		if err != nil {
			t.Fatal(err)
		}
		tier := item.PriceTiers[0]
		if tier.CostPricing.UnitPriceMicrocredits != want || tier.UnitPriceMicrocredits != 9 || tier.PriceVersion != 2 {
			t.Fatalf("%+v", tier)
		}
	}
	if _, err := s.UpdateModelCosts(a, requests); err == nil {
		t.Fatal("repeat accepted")
	}
}
