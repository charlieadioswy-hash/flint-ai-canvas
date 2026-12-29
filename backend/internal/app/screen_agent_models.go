package app

import (
	"encoding/json"
	"slices"
	"strings"

	"yingce/backend/internal/model"
)

const screenModelsKey = "screen_agent_text_v1"

type ScreenModels struct {
	Thinking map[string]string `json:"thinking,omitempty"`
	Enabled  bool              `json:"enabled"`
	Default  string            `json:"default"`
	Allowed  []string          `json:"allowed"`
}

const creationModelsKey = "creation_agent_text_v1"

func (s *Service) agentModels(settingKey string) (*ScreenModels, error) {
	row, err := s.repo.SystemSettingOptional(settingKey)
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
	return s.agentModelSettings(screenModelsKey, user, admin, update)
}
func (s *Service) CreationModelSettings(user *model.User, admin bool, update *ScreenModels) (any, error) {
	return s.agentModelSettings(creationModelsKey, user, admin, update)
}
func (s *Service) agentModelSettings(settingKey string, user *model.User, admin bool, update *ScreenModels) (any, error) {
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
	levels := map[string][]string{}
	choices := map[string]string{}
	keys := []string{}
	for _, ch := range catalog {
		for _, m := range ch.Models {
			if m.Capability != "text" || !m.Available {
				continue
			}
			k := ch.ID + "::" + m.ModelKey
			if admin || update != nil {
				available, e := s.workflowLevels(ch.ID, m.ModelKey)
				if e != nil {
					return nil, e
				}
				levels[k] = available
			}
			choices[k] = ch.Name + " · " + m.ModelKey
			keys = append(keys, k)
		}
	}
	cfg, err := s.agentModels(settingKey)
	if err != nil {
		return nil, err
	}
	if cfg == nil && !admin && settingKey == creationModelsKey {
		return map[string]any{"enabled": true, "unmanaged": true}, nil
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
		for k, v := range update.Thinking {
			if !slices.Contains(update.Allowed, k) {
				delete(update.Thinking, k)
				continue
			}
			if err := validateWorkflowLevel(v, levels[k]); err != nil {
				return nil, err
			}
		}
		raw, err := json.Marshal(update)
		if err != nil {
			return nil, err
		}
		row := model.SystemSetting{Key: settingKey, ValueJSON: string(raw), UpdatedBy: user.ID}
		if prev, e := s.repo.SystemSettingOptional(settingKey); e != nil {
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
		cfg.Thinking = nil
		cfg.Allowed = visible
		if !slices.Contains(visible, cfg.Default) {
			cfg.Default = ""
		}
		return cfg, nil
	}
	return map[string]any{"policy": cfg, "choices": choices, "levels": levels}, nil
}

// The generic task endpoint also accepts logical and personal channels.
// A managed screen conversation may only use the listed system channel pairs.
func (s *Service) checkScreenModel(input map[string]any, logicalID string) error {
	metadata, _ := input["metadata"].(map[string]any)
	if metadataString(metadata, "source") != screenAgentSource {
		return nil
	}
	cfg, err := s.agentModels(screenModelsKey)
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
	applyWorkflowLevel(input, cfg.Thinking[channel+"::"+key])
	return nil
}

// Apply only to canvas conversations, after replay checks. Keep the original
// request fingerprint so an accepted turn remains replayable after admin edits.
func (s *Service) applyCanvasAgentModels(req *CloudAgentRequest) error {
	if req.CanvasID == "" {
		return nil
	}
	cfg, err := s.agentModels(creationModelsKey)
	if err != nil || cfg == nil {
		return err
	}
	if !cfg.Enabled {
		return InvalidModelSelection("管理员已关闭创作 Agent")
	}
	key := req.ChannelID + "::" + req.ChannelModelKey
	if req.LogicalModelID != "" || strings.Contains(req.ChannelID, "::") || !slices.Contains(cfg.Allowed, key) {
		return InvalidModelSelection("该模型未开放给创作 Agent，请重新选择")
	}
	if level := cfg.Thinking[key]; level != "" {
		req.ReasoningMode = level
	}
	return nil
}
