package app

import (
	"context"
	"slices"
)

func (s *Service) workflowLevels(channel, key string) ([]string, error) {
	row, err := s.repo.ChannelModelByKey(channel, key)
	if err != nil {
		return nil, err
	}
	profile, registry, err := channelModelCapabilityWithReleaseRegistry(row, s.protocolRegistry())
	if err != nil {
		return nil, err
	}
	wire := textThinkingWire(withProtocolRegistry(context.Background(), registry), string(row.Protocol), false)
	if profile != nil && profile.Text != nil && profile.Text.Thinking != nil {
		return dramaConfiguredThinkingLevels(profile, string(row.Protocol), registry), nil
	}
	if cfg := inferredDeepSeekThinkingConfig(wire, key); cfg != nil {
		return cfg.Levels, nil
	}
	return legacyTextThinkingConfig(wire).Levels, nil
}
func validateWorkflowLevel(level string, levels []string) error {
	if level != "" && level != ThinkingIntentAuto && !slices.Contains(levels, level) {
		return BadAuthRequest("当前模型不支持所选思考强度，请刷新后重新选择")
	}
	return nil
}
func applyWorkflowLevel(input map[string]any, level string) {
	if level == "" {
		return
	}
	opts, _ := input["textOptions"].(map[string]any)
	if opts == nil {
		opts = map[string]any{}
	}
	opts["thinkingLevel"] = level
	input["textOptions"] = opts
}
