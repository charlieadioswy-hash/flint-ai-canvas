package app

import (
	"errors"
	"sort"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func (s *Service) UpdateModelCosts(actor *model.User, requests []ChannelModelRepriceRequest) (int, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return 0, err
	}
	policy, err := s.creditPolicy()
	if err != nil {
		return 0, err
	}
	items, err := s.prepareModelCosts(requests, policy, false, nil)
	if err != nil {
		return 0, err
	}
	event, err := newAdminAuditEvent(actor, "channel_models.costs", "channel_model", "batch", "批量设置模型成本", requests)
	if err != nil {
		return 0, err
	}
	if err := s.repo.UpdateModelCosts(items, event); err != nil {
		if errors.Is(err, repository.ErrChannelModelPriceConflict) {
			return 0, BadAuthRequest("配置已变化，请刷新。本次未修改任何成本")
		}
		return 0, err
	}
	s.invalidateRouteCatalog()
	return len(items), nil
}

func (s *Service) prepareModelCosts(requests []ChannelModelRepriceRequest, policy CreditPolicy, complete bool, specs *PurchaseSpecs) ([]model.ChannelModel, error) {
	selected, err := normalizeChannelModelRepriceRequests(requests)
	if err != nil {
		return nil, err
	}
	items, err := s.systemPricingModels(selected)
	if err != nil {
		return nil, err
	}
	if len(items) != len(selected) {
		return nil, BadAuthRequest("只能修改现有系统渠道的模型成本")
	}
	sort.Slice(items, func(i, j int) bool { return items[i].ID < items[j].ID })
	for i := range items {
		m := &items[i]
		req := selected[m.ID]
		if req.PriceVersion != m.PriceVersion || len(req.PriceTiers) == 0 {
			return nil, BadAuthRequest("模型价格版本已变化或未选择规格")
		}
		if specs != nil {
			if err := preparePurchaseSpecs(m, req, specs); err != nil {
				return nil, err
			}
		}
		available := map[string]model.ChannelModelPriceTier{}
		for _, t := range m.PriceTiers {
			if t.Enabled {
				available[t.ID] = t
			}
		}
		for _, input := range req.PriceTiers {
			t, ok := available[input.ID]
			if !ok || input.PriceVersion != t.PriceVersion || t.BillingMode == "image_usage" {
				return nil, BadAuthRequest("规格已变化、重复或使用独立像素档位，请刷新核对")
			}
			delete(available, input.ID)
			var values model.ChannelModelPriceTier
			values.BillingMode = t.BillingMode
			fields := tierAmountFields(&values, m.Capability, m.ReferenceVideoBilling)
			if len(fields) != len(input.Prices) {
				return nil, BadAuthRequest("请完整填写所有计费项成本")
			}
			for key, target := range fields {
				v := input.Prices[key]
				if v == nil {
					return nil, BadAuthRequest("缺少成本字段")
				}
				*target = *v
			}
			c := model.CreditCostPricing{Configured: true, UnitPriceMicrocredits: values.UnitPriceMicrocredits, InputTokenPriceMicrocredits: values.InputTokenPriceMicrocredits, OutputTokenPriceMicrocredits: values.OutputTokenPriceMicrocredits, CachedTokenPriceMicrocredits: values.CachedTokenPriceMicrocredits, CacheWriteTokenPriceMicrocredits: values.CacheWriteTokenPriceMicrocredits, ReferenceVideoUnitPriceMicrocredits: values.ReferenceVideoUnitPriceMicrocredits, ReferenceVideoOutputTokenPriceMicrocredits: values.ReferenceVideoOutputTokenPriceMicrocredits}
			if err := validateCreditCostPricing(m.Capability, t.BillingMode, c); err != nil {
				return nil, err
			}
			for j := range m.PriceTiers {
				if m.PriceTiers[j].ID == t.ID {
					m.PriceTiers[j].CostPricing = c
				}
			}
		}
		if complete && len(available) != 0 {
			return nil, BadAuthRequest("请填写全部启用规格的采购成本")
		}
		if err := policy.Margin.checkChange(*m); err != nil {
			return nil, err
		}
		var changed []model.ChannelModelPriceTier
		for _, t := range m.PriceTiers {
			if _, skip := available[t.ID]; t.Enabled && !skip {
				changed = append(changed, t)
			}
		}
		m.PriceTiers = changed
	}
	return items, nil
}
