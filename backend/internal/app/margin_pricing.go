package app

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"math/big"
	"sort"
	"strings"

	"yingce/backend/internal/imagebilling"
	"yingce/backend/internal/model"
)

// Rates are explicit per channel model. A historical cost point is not necessarily one yuan.
type ModelPriceOverride struct {
	MarginBPS *int64                      `json:"marginBps,omitempty"`
	Fixed     map[string]map[string]int64 `json:"fixed,omitempty"`
}
type MarginPolicy struct {
	Overrides      map[string]ModelPriceOverride `json:"overrides,omitempty"`
	PointsPerYuan  int64                         `json:"pointsPerYuan"`
	MarginBPS      int64                         `json:"marginBps"`
	BonusBPS       int64                         `json:"bonusBps"`
	VIPPayBPS      int64                         `json:"vipPayBps"`
	VIPGroup       string                        `json:"vipGroup"`
	ProtectVIP     bool                          `json:"protectVip"`
	ModelCostRates map[string]int64              `json:"modelCostRates"`
}

func (p *MarginPolicy) validate() error {
	if p == nil {
		return nil
	}
	if p.VIPGroup == model.DefaultUserGroupCode {
		return BadAuthRequest("默认分组不能作为会员折扣组")
	}
	if p.PointsPerYuan < 1 || p.PointsPerYuan > 1000000 || p.MarginBPS < 0 || p.MarginBPS >= 10000 || p.BonusBPS < 0 || p.BonusBPS > 100000 || p.VIPPayBPS < 1 || p.VIPPayBPS > 10000 || len(p.ModelCostRates) > 500 || len(p.VIPGroup) > 40 || strings.TrimSpace(p.VIPGroup) != p.VIPGroup || (p.VIPPayBPS < 10000 && p.VIPGroup == "") {
		return BadAuthRequest("请检查积分兑换、目标毛利、赠送和 VIP 分组折扣")
	}
	for id, o := range p.Overrides {
		if !p.active(id) || o.MarginBPS != nil && (*o.MarginBPS < 0 || *o.MarginBPS >= 10000 || len(o.Fixed) > 0) {
			return BadAuthRequest("模型独立定价配置无效")
		}
	}
	for id, rate := range p.ModelCostRates {
		if strings.TrimSpace(id) == "" || rate < 1 || rate > 1000000 {
			return BadAuthRequest("请逐个确认模型每元对应的成本积分")
		}
	}
	return nil
}

func (p *MarginPolicy) active(id string) bool { return p != nil && p.ModelCostRates[id] > 0 }

// Always round up in integer microcredits. Token rates retain full precision until actual usage is known.
func (p *MarginPolicy) prices(cost, rate, quantum int64, vip bool) (int64, int64, error) {
	if cost < 0 || rate <= 0 {
		return 0, 0, BadAuthRequest("成本价格无效")
	}
	if cost == 0 {
		return 0, 0, nil
	}
	ceil := func(n *big.Int, d int64) *big.Int { return n.Quo(n.Add(n, big.NewInt(d-1)), big.NewInt(d)) }
	n := new(big.Int).Mul(big.NewInt(cost), big.NewInt(p.PointsPerYuan))
	n.Mul(n, big.NewInt(10000+p.BonusBPS))
	normalized := ceil(new(big.Int).Set(n), rate*10000)
	price := ceil(n, rate*(10000-p.MarginBPS)*quantum)
	if p.ProtectVIP {
		price = ceil(price.Mul(price, big.NewInt(10000)), p.VIPPayBPS)
	}
	if vip {
		price = ceil(price.Mul(price, big.NewInt(p.VIPPayBPS)), 10000)
	}
	price.Mul(price, big.NewInt(quantum))
	if !price.IsInt64() || !normalized.IsInt64() || price.Int64() > 1_000_000_000_000 || normalized.Int64() > 1_000_000_000_000 {
		return 0, 0, BadAuthRequest("换算后的成本或售价超过上限")
	}
	return price.Int64(), normalized.Int64(), nil
}

// Never mutate shared route or repository snapshots.
func (p *MarginPolicy) project(cm model.ChannelModel, group string) (model.ChannelModel, error) {
	if !p.active(cm.ID) {
		return cm, nil
	}
	override := p.Overrides[cm.ID]
	if override.MarginBPS != nil || len(override.Fixed) > 0 {
		local := *p
		if override.MarginBPS != nil {
			local.MarginBPS = *override.MarginBPS
		} else {
			local.MarginBPS = 0
			local.ProtectVIP = false
		}
		p = &local
	}
	rate := p.ModelCostRates[cm.ID]
	vip := p.VIPGroup != "" && group == p.VIPGroup
	cm.PriceCurrency = model.PriceCurrencyCredits
	cm.PriceTiers = append([]model.ChannelModelPriceTier(nil), cm.PriceTiers...)
	active := 0
	for i := range cm.PriceTiers {
		t := &cm.PriceTiers[i]
		if !t.Enabled {
			continue
		}
		active++
		c := &t.CostPricing
		if !c.Configured || !t.PriceConfigured || t.TokenPriceRulesEnabled {
			return cm, BadAuthRequest("请先配置全部启用规格的成本与售价，分时 Token 定价不能叠加毛利策略")
		}
		unit := int64(1)
		if t.BillingMode == "fixed_request" {
			unit = 10000
		}
		set := func(sale, cost *int64) error {
			var err error
			*sale, *cost, err = p.prices(*cost, rate, unit, vip)
			return err
		}
		switch t.BillingMode {
		case "fixed_request", "per_second":
			if c.UnitPriceMicrocredits <= 0 {
				return cm, BadAuthRequest("自动定价的单位成本必须大于零")
			}
			if err := set(&t.UnitPriceMicrocredits, &c.UnitPriceMicrocredits); err != nil {
				return cm, err
			}
			if cm.ReferenceVideoBilling && t.BillingMode == "per_second" {
				if c.ReferenceVideoUnitPriceMicrocredits <= 0 {
					return cm, BadAuthRequest("缺少参考视频成本")
				}
				if err := set(&t.ReferenceVideoUnitPriceMicrocredits, &c.ReferenceVideoUnitPriceMicrocredits); err != nil {
					return cm, err
				}
			}
		case "token":
			if c.OutputTokenPriceMicrocredits <= 0 || (cm.Capability == "text" && c.InputTokenPriceMicrocredits <= 0) {
				return cm, BadAuthRequest("缺少 Token 成本")
			}
			for _, pair := range [][2]*int64{{&t.InputTokenPriceMicrocredits, &c.InputTokenPriceMicrocredits}, {&t.OutputTokenPriceMicrocredits, &c.OutputTokenPriceMicrocredits}, {&t.CachedTokenPriceMicrocredits, &c.CachedTokenPriceMicrocredits}, {&t.CacheWriteTokenPriceMicrocredits, &c.CacheWriteTokenPriceMicrocredits}} {
				if *pair[0] > 0 && *pair[1] == 0 {
					return cm, BadAuthRequest("有收费的 Token 档不能使用零成本自动定价")
				}
				if err := set(pair[0], pair[1]); err != nil {
					return cm, err
				}
			}
			if cm.ReferenceVideoBilling && cm.Capability == "video" {
				if c.ReferenceVideoOutputTokenPriceMicrocredits <= 0 {
					return cm, BadAuthRequest("缺少参考视频 Token 成本")
				}
				if err := set(&t.ReferenceVideoOutputTokenPriceMicrocredits, &c.ReferenceVideoOutputTokenPriceMicrocredits); err != nil {
					return cm, err
				}
			}
		case imagebilling.Mode:
			if err := imagebilling.Validate(c.ImagePricing); err != nil {
				return cm, err
			}
			for _, output := range c.ImagePricing.OutputTiers {
				if output.UnitPriceMicrocredits == 0 {
					return cm, BadAuthRequest("输出图片成本必须大于零")
				}
			}
			var err error
			t.ImagePricing, err = imagebilling.MapPrices(c.ImagePricing, func(v int64) (int64, error) { sale, _, e := p.prices(v, rate, unit, vip); return sale, e })
			if err != nil {
				return cm, err
			}
			c.ImagePricing, err = imagebilling.MapPrices(c.ImagePricing, func(v int64) (int64, error) { _, normalized, e := p.prices(v, rate, unit, vip); return normalized, e })
			if err != nil {
				return cm, err
			}
		default:
			return cm, BadAuthRequest("不支持的毛利计费方式")
		}
		if len(override.Fixed) > 0 {
			fields := tierAmountFields(t, cm.Capability, cm.ReferenceVideoBilling)
			fixed := override.Fixed[t.ID]
			if t.BillingMode == imagebilling.Mode || len(fixed) != len(fields) {
				return cm, BadAuthRequest("固定售价与当前规格不一致")
			}
			for key, target := range fields {
				v, ok := fixed[key]
				if !ok || v < 0 || v > 1_000_000_000_000 || v == 0 && *target > 0 {
					return cm, BadAuthRequest("固定售价无效或缺失")
				}
				if vip {
					v = (v*p.VIPPayBPS + 10000*unit - 1) / (10000 * unit) * unit
				}
				*target = v
			}
		}
		if !ValidatePriceTierPrice(t, cm.Capability, cm.Protocol) {
			return cm, BadAuthRequest("自动换算后规格价格不符合计费约束")
		}
	}
	if active == 0 {
		return cm, BadAuthRequest("模型没有可定价的启用规格")
	}
	return cm, nil
}

type MarginPreview struct {
	Key     string                                   `json:"key"`
	Regular map[string][]model.ChannelModelPriceTier `json:"regular"`
	VIP     map[string][]model.ChannelModelPriceTier `json:"vip"`
}

func (s *Service) PreviewMarginPolicy(actor *model.User, p *MarginPolicy) (*MarginPreview, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	if err := p.validate(); err != nil {
		return nil, err
	}
	result := &MarginPreview{Regular: map[string][]model.ChannelModelPriceTier{}, VIP: map[string][]model.ChannelModelPriceTier{}}
	if err := s.populateMarginPreview(p, result); err != nil {
		return nil, err
	}
	data, err := json.Marshal([]any{p, result})
	if err != nil {
		return nil, err
	}
	result.Key = fmt.Sprintf("%x", sha256.Sum256(data))
	return result, nil
}
func (s *Service) populateMarginPreview(p *MarginPolicy, result *MarginPreview) error {
	if p == nil {
		return nil
	}
	if p.VIPGroup != "" {
		if _, err := s.repo.UserGroupByCode(p.VIPGroup); err != nil {
			return BadAuthRequest("请指定已有的 VIP 分组")
		}
	}
	if len(p.ModelCostRates) == 0 {
		return nil
	}
	ids := make([]string, 0, len(p.ModelCostRates))
	for id := range p.ModelCostRates {
		ids = append(ids, id)
	}
	items, err := s.repo.ChannelModelsByIDs(ids)
	if err != nil {
		return err
	}
	if len(items) != len(ids) {
		return BadAuthRequest("所选模型已发生变化，请刷新")
	}
	channels := make([]string, 0, len(items))
	for _, m := range items {
		channels = append(channels, m.ChannelID)
	}
	system, err := s.repo.SystemChannelsByIDs(channels, true)
	if err != nil {
		return err
	}
	allowed := map[string]bool{}
	for _, ch := range system {
		allowed[ch.ID] = true
	}
	for _, m := range items {
		if !allowed[m.ChannelID] {
			return BadAuthRequest("仅支持系统渠道模型")
		}
		for _, entry := range []struct {
			group string
			dst   map[string][]model.ChannelModelPriceTier
		}{{"", result.Regular}, {p.VIPGroup, result.VIP}} {
			projected, err := p.project(m, entry.group)
			if err != nil {
				return BadAuthRequest(fmt.Sprintf("%s：%v", m.ModelKey, err))
			}
			for _, t := range projected.PriceTiers {
				if t.Enabled {
					entry.dst[m.ID] = append(entry.dst[m.ID], t)
				}
			}
			tiers := entry.dst[m.ID]
			sort.Slice(tiers, func(i, j int) bool { return tiers[i].ID < tiers[j].ID })
		}
	}
	return nil
}

func (policy CreditPolicy) sellingModel(cm model.ChannelModel, access *userGroupAccess) (model.ChannelModel, error) {
	if !policy.Margin.active(cm.ID) {
		return cm, nil
	}
	if access == nil || access.group == nil {
		return cm, BadAuthRequest("缺少用户分组")
	}
	return policy.Margin.project(cm, access.group.Code)
}

func (p *MarginPolicy) checkChange(m model.ChannelModel) error {
	if !p.active(m.ID) || !m.Enabled {
		return nil
	}
	for _, group := range []string{"", p.VIPGroup} {
		if _, err := p.project(m, group); err != nil {
			return BadAuthRequest(fmt.Sprintf("%s 已启用自动定价，请先移除规则或补全成本：%v", m.ModelKey, err))
		}
	}
	return nil
}
