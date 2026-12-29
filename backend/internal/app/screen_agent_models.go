package app

import (
	"encoding/json"
	"slices"
	"strings"

	"yingce/backend/internal/model"
)

const screenModelsKey = "screen_agent_text_v1"

type ScreenModels struct {
	Enabled bool     `json:"enabled"`
	Default string   `json:"default"`
	Allowed []string `json:"allowed"`
}

func (s *Service) screenModels() (*ScreenModels, error) {
	row, err := s.repo.SystemSettingOptional(screenModelsKey)
	if err != nil || row == nil {
		return nil, err
	}
	var cfg ScreenModels
	if err = json.Unmarshal([]byte(row.ValueJSON), &cfg); err != nil {
		return nil, err
	}
	return &cfg, nil
}

func (s *Service) ScreenModelSettings(user *model.User, admin bool, update *ScreenModels) (any, error) {
	if admin || update != nil {
		if err := s.RequireAdmin(user); err != nil {
			return nil, err
		}
	}
	access, err := s.userGroupAccess(user.ID)
	if err != nil {
		return nil, err
	}
	catalog, err := s.publicSystemChannelCatalog(access, nil)
	if err != nil {
		return nil, err
	}
	choices := map[string]string{}
	keys := []string{}
	for _, ch := range catalog {
		for _, m := range ch.Models {
			if m.Capability != "text" || !m.Available {
				continue
			}
			k := ch.ID + "::" + m.ModelKey
			choices[k] = ch.Name + " · " + m.ModelKey
			keys = append(keys, k)
		}
	}
	cfg, err := s.screenModels()
	if err != nil {
		return nil, err
	}
	if cfg == nil {
		cfg = &ScreenModels{Enabled: true, Allowed: keys}
	}
	if update != nil {
		if update.Enabled && (!slices.Contains(update.Allowed, update.Default) || update.Default == "") {
			return nil, BadAuthRequest("请选择已开放的默认模型")
		}
		for _, k := range update.Allowed {
			if _, ok := choices[k]; !ok {
				return nil, BadAuthRequest("模型已不可用，请刷新后再试")
			}
		}
		raw, err := json.Marshal(update)
		if err != nil {
			return nil, err
		}
		row := model.SystemSetting{Key: screenModelsKey, ValueJSON: string(raw), UpdatedBy: user.ID}
		if prev, e := s.repo.SystemSettingOptional(screenModelsKey); e != nil {
			return nil, e
		} else if prev != nil {
			row.CreatedAt = prev.CreatedAt
		}
		if err = s.repo.SaveSystemSetting(&row); err != nil {
			return nil, err
		}
		cfg = update
	}
	if !admin {
		visible := []string{}
		for _, k := range keys {
			if cfg.Enabled && slices.Contains(cfg.Allowed, k) {
				visible = append(visible, k)
			}
		}
		cfg.Allowed = visible
		if !slices.Contains(visible, cfg.Default) {
			cfg.Default = ""
		}
		return cfg, nil
	}
	return map[string]any{"policy": cfg, "choices": choices}, nil
}

// The generic task endpoint also accepts logical and personal channels.
// A managed screen conversation may only use the listed system channel pairs.
func (s *Service) checkScreenModel(input map[string]any, logicalID string) error {
	metadata, _ := input["metadata"].(map[string]any)
	if metadataString(metadata, "source") != screenAgentSource {
		return nil
	}
	cfg, err := s.screenModels()
	if err != nil || cfg == nil {
		return err
	}
	if !cfg.Enabled {
		return InvalidModelSelection("管理员已关闭异形屏 Agent 对话")
	}
	config, _ := input["config"].(map[string]any)
	channel := strings.TrimSpace(stringValue(config["channelId"]))
	key := strings.TrimPrefix(strings.TrimSpace(stringValue(config["model"])), "models/")
	if logicalID != "" || taskInputUsesCustomChannel(input) || strings.Contains(channel, "::") || !slices.Contains(cfg.Allowed, channel+"::"+key) {
		return InvalidModelSelection("异形屏 Agent 模型已变更，请刷新后重新选择")
	}
	return nil
}
