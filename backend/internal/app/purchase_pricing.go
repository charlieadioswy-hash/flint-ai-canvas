package app

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// Purchase prices arrive in millionths of the selected currency. The server
// converts once at publication and records the original figures in the audit.
type PurchaseRequest struct {
	Specs      *PurchaseSpecs               `json:"specs,omitempty"`
	Revision   string                       `json:"revision"`
	Models     []ChannelModelRepriceRequest `json:"models"`
	Currency   string                       `json:"currency"`
	Fx         int64                        `json:"fx"`
	Rule       ModelPriceOverride           `json:"rule"`
	PreviewKey string                       `json:"previewKey"`
}

func (s *Service) PurchasePrices(actor *model.User, req PurchaseRequest) (*MarginPreview, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	if req.Currency != "CNY" && req.Currency != "USD" || req.Currency == "CNY" && req.Fx != 1000000 || req.Fx <= 0 || req.Fx > 100000000 {
		return nil, BadAuthRequest("请核对采购币种和汇率")
	}
	policy, err := s.creditPolicy()
	if err != nil {
		return nil, err
	}
	if policy.Revision != req.Revision || policy.Margin == nil {
		return nil, BadAuthRequest("请先保存全局收费规则，或刷新页面重新核对")
	}
	p := policy.Margin
	if p.ModelCostRates == nil {
		p.ModelCostRates = map[string]int64{}
	}
	if p.Overrides == nil {
		p.Overrides = map[string]ModelPriceOverride{}
	}
	if len(req.Rule.Fixed) > 0 && len(req.Models) != 1 {
		return nil, BadAuthRequest("固定售价请按单个模型设置")
	}
	key := req.PreviewKey
	req.PreviewKey = ""
	raw, err := json.Marshal(req)
	if err != nil {
		return nil, err
	}
	var reqCopy PurchaseRequest
	// Keep the caller's preview inputs unchanged, including nested maps.
	if err := json.Unmarshal(raw, &reqCopy); err != nil {
		return nil, err
	}
	req = reqCopy
	for _, m := range req.Models {
		p.ModelCostRates[m.ModelID] = p.PointsPerYuan
		delete(p.Overrides, m.ModelID)
		if req.Rule.MarginBPS != nil || len(req.Rule.Fixed) > 0 {
			p.Overrides[m.ModelID] = req.Rule
		}
		for _, t := range m.PriceTiers {
			for name, v := range t.Prices {
				if v == nil || *v < 0 || *v > 1_000_000_000_000 {
					return nil, BadAuthRequest("采购成本超出范围")
				}
				// Divide before multiplying by the points rate, avoiding an int64 overflow.
				whole, fraction := *v/1000000, *v%1000000
				product := whole*req.Fx + fraction*req.Fx/1000000
				remainder := fraction * req.Fx % 1000000
				if product > 1_000_000_000_000/p.PointsPerYuan {
					return nil, BadAuthRequest("换算后成本过高")
				}
				converted := product*p.PointsPerYuan + (remainder*p.PointsPerYuan+999999)/1000000
				t.Prices[name] = &converted
			}
		}
	}
	if err = p.validate(); err != nil {
		return nil, err
	}
	if req.Specs != nil && (len(req.Models) != 1 || len(req.Rule.Fixed) > 0) {
		return nil, BadAuthRequest("规格定价仅支持单个模型，不能叠加固定售价")
	}
	items, err := s.prepareModelCosts(req.Models, policy, true, req.Specs)
	if err != nil {
		return nil, err
	}
	result := &MarginPreview{Regular: map[string][]model.ChannelModelPriceTier{}, VIP: map[string][]model.ChannelModelPriceTier{}}
	for _, m := range items {
		regular, e := p.project(m, "")
		if e != nil {
			return nil, e
		}
		vip, e := p.project(m, p.VIPGroup)
		if e != nil {
			return nil, e
		}
		result.Regular[m.ID] = regular.PriceTiers
		result.VIP[m.ID] = vip.PriceTiers
	}
	prices, err := json.Marshal(result)
	if err != nil {
		return nil, err
	}
	result.Key = fmt.Sprintf("%x", sha256.Sum256(append(raw, prices...)))
	if key == "" {
		return result, nil
	}
	if key != result.Key {
		return nil, BadAuthRequest("成本或价格已改变，请重新预览")
	}
	event, err := newAdminAuditEvent(actor, "channel_models.purchase", "channel_model", "batch", "保存采购成本和定价", json.RawMessage(raw))
	if err != nil {
		return nil, err
	}
	err = s.repo.Transaction(func(repo *repository.Repository) error {
		if req.Specs != nil {
			if e := s.savePurchaseSpecs(repo, items[0], result.Regular[items[0].ID], event); e != nil {
				return e
			}
		} else if e := repo.UpdateModelCosts(items, event); e != nil {
			return e
		}
		tx := &Service{repo: repo}
		preview, e := tx.PreviewMarginPolicy(actor, p)
		if e != nil {
			return e
		}
		policy.PreviewKey = preview.Key
		_, e = tx.UpdateCreditPolicy(actor, policy)
		return e
	})
	if err != nil {
		return nil, err
	}
	s.invalidateRouteCatalog()
	return result, nil
}
