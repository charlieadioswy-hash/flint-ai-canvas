package app

import (
	"math"
	"strings"
	"unicode/utf8"

	"yingce/backend/internal/model"
)

const (
	dramaAssetBatchMaxChunks      = 32
	dramaAssetBatchEnvelopeTokens = 256
)

func (s *Service) dramaAssetBatchChunksForModel(userID string, choice DramaModelChoice, kind, text string) ([]string, error) {
	if s.dramaTaskHook != nil {
		return splitDramaAssetBatchForBudget(text, func(string) bool { return true })
	}
	request := dramaAssetBatchTask("", choice, DramaSettings{}, kind, "")
	capabilities, err := s.dramaAssetBatchTextCapabilities(userID, choice, request)
	if err != nil {
		return nil, err
	}
	system := stringValue(request.Input["config"].(map[string]any)["systemPrompt"])
	maxPromptChars, maxPromptBytes := math.MaxInt, math.MaxInt
	for _, capability := range capabilities {
		maxPromptChars = min(maxPromptChars, capability.References.PromptMaxChars-utf8.RuneCountInString(system))
		// Reserve the configured output limit used by the text worker. Use the
		// prompt's UTF-8 bytes as an upper bound for byte-based tokenizers.
		available := capability.ContextWindowTokens - capability.MaxOutputTokens - dramaAssetBatchEnvelopeTokens - len(system)
		maxPromptBytes = min(maxPromptBytes, available)
	}
	return splitDramaAssetBatchForBudget(text, func(chunk string) bool {
		prompt := dramaAssetBatchTask("", choice, DramaSettings{}, kind, chunk).Prompt
		return len(prompt) <= maxPromptBytes && utf8.RuneCountInString(prompt) <= maxPromptChars
	})
}

func (s *Service) dramaAssetBatchTextCapabilities(userID string, choice DramaModelChoice, request CreateTaskRequest) ([]TextCapabilityConfig, error) {
	access, err := s.userGroupAccess(userID)
	if err != nil {
		return nil, err
	}
	var models []model.ChannelModel
	if choice.LogicalModelID == "" {
		if !access.allowsChannel(choice.ChannelID) {
			return nil, BadAuthRequest("所选资产提取模型不可用，请在制作设置中重新选择")
		}
		channelModel, err := s.repo.ChannelModelByKey(choice.ChannelID, choice.ModelKey)
		if err != nil {
			return nil, dramaLookupError(err)
		}
		models = append(models, *channelModel)
	} else {
		snapshot, err := s.routeCatalogSnapshot()
		if err != nil {
			return nil, err
		}
		cached, ok := snapshot.Models[choice.LogicalModelID]
		if !ok {
			return nil, BadAuthRequest("所选资产提取模型不可用，请在制作设置中重新选择")
		}
		intent, _, err := s.logicalModelRoutesForIntent(access, cached, ModelRequestIntentFromTaskInput(request.Input, request.Type, request.Operation))
		if err != nil {
			return nil, err
		}
		// Include lower-priority routes eligible for a worker retry, including
		// routes whose temporary cooldown could expire during extraction.
		for _, route := range cached.Routes {
			if !route.Route.Enabled || route.Route.Weight <= 0 || !access.allowsChannel(route.ChannelModel.ChannelID) || !MatchCapability(route.CapabilitySpec, intent).Matched {
				continue
			}
			if cached.Model.PricePolicy == "channel" && channelModelPriceTierForIntent(route.ChannelModel, intent, route.CapabilitySpec) == nil {
				continue
			}
			models = append(models, route.ChannelModel)
		}
	}
	capabilities := make([]TextCapabilityConfig, 0, len(models))
	for _, channelModel := range models {
		config, err := normalizedChannelModelCapability(&channelModel, s.protocolRegistry())
		if err != nil || config == nil || config.Text == nil {
			return nil, BadAuthRequest("所选资产提取模型缺少可用的文字能力，请在制作设置中重新选择")
		}
		capabilities = append(capabilities, *config.Text)
	}
	if len(capabilities) == 0 {
		return nil, BadAuthRequest("所选资产提取模型不可用，请在制作设置中重新选择")
	}
	return capabilities, nil
}

func splitDramaAssetBatchForBudget(text string, fits func(string) bool) ([]string, error) {
	runes := []rune(text)
	var chunks []string
	for start := 0; start < len(runes); {
		if len(chunks) >= dramaAssetBatchMaxChunks {
			return nil, BadAuthRequest("材料超出当前资产提取模型可处理的长度，请缩短本次材料或选用支持更长输入的模型")
		}
		// Search against the final JSON prompt rather than assuming escape
		// sequences cost the same space as a source rune.
		low, high := start, min(start+dramaAssetBatchChunkRunes, len(runes))
		for low < high {
			middle := low + (high-low+1)/2
			if fits(string(runes[start:middle])) {
				low = middle
			} else {
				high = middle - 1
			}
		}
		end := low
		if end == start {
			return nil, BadAuthRequest("当前资产提取模型的输入空间不足，请选用支持更长输入的模型")
		}
		if end < len(runes) {
			end = dramaAssetBatchBoundary(runes, start, end)
		}
		chunks = append(chunks, string(runes[start:end]))
		start = end
	}
	return chunks, nil
}

func dramaAssetBatchBoundary(runes []rune, start, end int) int {
	boundary := 0
	for i := end - 1; i >= start+3*(end-start)/4; i-- {
		if runes[i] == '\n' {
			return i + 1
		}
		if boundary == 0 && strings.ContainsRune("。！？", runes[i]) {
			boundary = i + 1
		}
	}
	if boundary > 0 {
		return boundary
	}
	return end
}
