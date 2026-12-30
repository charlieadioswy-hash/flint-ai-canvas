package app

import (
	"fmt"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type PurchaseSpecs struct {
	BillingMode       string              `json:"billingMode"`
	Selectors         []map[string]string `json:"selectors"`
	CapabilityVersion int64               `json:"capabilityVersion"`
}

func preparePurchaseSpecs(m *model.ChannelModel, req ChannelModelRepriceRequest, spec *PurchaseSpecs) error {
	if spec.CapabilityVersion != m.CapabilityVersion || len(spec.Selectors) != len(req.PriceTiers) || len(spec.Selectors) > 256 {
		return BadAuthRequest("能力已变化或规格数不正确，请刷新核对（最多 256 档）")
	}
	if m.Capability != "image" && m.Capability != "video" || spec.BillingMode != "fixed_request" && !(m.Capability == "video" && spec.BillingMode == "per_second") {
		return BadAuthRequest("仅支持图片按次、视频按秒或按次定价")
	}
	for _, old := range m.PriceTiers {
		if old.BillingMode == "token" || old.BillingMode == "image_usage" || old.TokenPriceRulesEnabled || old.ProviderModelKey != "" && old.ProviderModelKey != m.ProviderModelKey && old.ProviderModelKey != m.ModelKey {
			return BadAuthRequest("独立上游或用量计费请在规格与计费中维护")
		}
	}
	cfg, err := DecodeModelCapabilityConfig(m.CapabilityConfigJSON)
	if err != nil || cfg == nil {
		return BadAuthRequest("请先配置模型能力")
	}
	input := ChannelModelRequest{CapabilityConfig: cfg}
	for i, sel := range spec.Selectors {
		if req.PriceTiers[i].ID != fmt.Sprintf("spec-%d", i) {
			return BadAuthRequest("规格顺序已变化，请刷新")
		}
		if _, audio := sel["videoGenerateAudio"]; audio && (cfg.Video == nil || !cfg.Video.GenerateAudio.Supported) {
			return BadAuthRequest("当前模型不支持声音选项")
		}
		input.PriceTiers = append(input.PriceTiers, ChannelModelPriceTierRequest{Selector: sel, Resolution: "*", BillingMode: spec.BillingMode, PriceConfigured: true})
	}
	idx := 0
	tiers, err := normalizeChannelModelPriceTiersWithIDs(input, m.Capability, m.Protocol, firstNonEmpty(m.ProviderModelKey, m.ModelKey), func(string) (string, error) { id := req.PriceTiers[idx].ID; idx++; return id, nil })
	if err != nil {
		return err
	}
	if err = validateChannelModelTierCapabilities(tiers, m.CapabilityConfigJSON, m.Capability, string(m.Protocol)); err != nil {
		return err
	}
	m.PriceTiers = tiers
	m.PriceCurrency = model.PriceCurrencyCredits
	return nil
}

// Preview IDs are deterministic. Allocate real IDs only inside the confirmed transaction.
func (s *Service) savePurchaseSpecs(repo *repository.Repository, m model.ChannelModel, prices []model.ChannelModelPriceTier, event *model.AdminAuditEvent) error {
	prices = append([]model.ChannelModelPriceTier(nil), prices...)
	for i := range prices {
		id, err := repo.NextPrefixedID("PTIER")
		if err != nil {
			return err
		}
		prices[i].ID = id
		prices[i].CostPricing = m.PriceTiers[i].CostPricing
	}
	if err := validateReferenceVideoTierPrices(m.ReferenceVideoBilling, prices); err != nil {
		return err
	}
	m.PriceVersion++
	m.PriceTiers = nil
	s.applyChannelModelPriceTierSummary(&m, prices)
	if err := repo.SaveChannelModelWithPriceTiers(&m, prices); err != nil {
		return err
	}
	return repo.AppendAdminAudit(event)
}
