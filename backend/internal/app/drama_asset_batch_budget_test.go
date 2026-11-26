package app

import (
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"yingce/backend/internal/model"
)

func TestDramaAssetBatchBudgetUsesEncodedTextAndOutputAllowance(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	capability := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceChatCompletion), "text-test")
	capability.Text.ContextWindowTokens = 4_096
	capability.Text.MaxOutputTokens = 2_048
	if err := db.Model(&model.ChannelModel{}).Where("id = ?", "cm").Update("capability_config_json", mustEncodeModelCapabilityConfig(t, capability)).Error; err != nil {
		t.Fatal(err)
	}
	choice := DramaModelChoice{ChannelID: "channel", ModelKey: "text-test"}
	text := strings.Repeat("仓库‹门›\n\"<&>\\@[tool:literal]。", 128)
	chunks, err := s.dramaAssetBatchChunksForModel("user", choice, "scene", text)
	if err != nil || len(chunks) < 2 || strings.Join(chunks, "") != text {
		t.Fatalf("expected bounded chunks preserving the original text: count=%d err=%v", len(chunks), err)
	}
	for _, chunk := range chunks {
		request := dramaAssetBatchTask("", choice, DramaSettings{}, "scene", chunk)
		system := request.Input["config"].(map[string]any)["systemPrompt"].(string)
		if size := len(request.Prompt) + len(system) + capability.Text.MaxOutputTokens + dramaAssetBatchEnvelopeTokens; size > capability.Text.ContextWindowTokens {
			t.Fatalf("encoded payload with output allowance used %d bytes/tokens", size)
		}
	}
	if _, err := s.dramaAssetBatchChunksForModel("user", choice, "scene", strings.Repeat("仓", DramaAssetBatchMaxTextRunes)); !isAppErrorStatus(err, 400) || !strings.Contains(err.Error(), "请缩短本次材料") {
		t.Fatalf("expected too many chunks to yield an actionable error, got %v", err)
	}
}

func TestDramaAssetBatchBudgetIncludesEnabledLogicalFallback(t *testing.T) {
	s, _, _, _ := creationTestService(t)
	route := func(id string, priority, maxChars int, enabled bool) cachedLogicalRoute {
		capability := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceChatCompletion), "text-test")
		capability.Text.References.PromptMaxChars = maxChars
		return cachedLogicalRoute{
			Route:          model.LogicalModelRoute{ID: id, Priority: priority, Weight: 1, Enabled: enabled},
			CapabilitySpec: CapabilitySpec{Capability: "text", Operations: []string{"text"}},
			ChannelModel:   model.ChannelModel{ID: id, ChannelID: "channel", ModelKey: "text-test", Capability: "text", Protocol: model.ChannelInterfaceChatCompletion, CapabilityConfigJSON: mustEncodeModelCapabilityConfig(t, capability)},
		}
	}
	s.routeCatalogTTL = time.Hour
	s.routeCatalog = &routeCatalogSnapshot{LoadedAt: time.Now(), Models: map[string]cachedLogicalModel{
		"logical-text": {
			ProductSpec: CapabilitySpec{Capability: "text", Operations: []string{"text"}},
			Routes:      []cachedLogicalRoute{route("preferred", 10, 32_000, true), route("fallback", 1, 2_000, true), route("disabled", 0, 256, false)},
		},
	}}
	choice := DramaModelChoice{LogicalModelID: "logical-text"}
	text := strings.Repeat("场景说明。", 1000)
	chunks, err := s.dramaAssetBatchChunksForModel("user", choice, "scene", text)
	if err != nil || len(chunks) < 2 || strings.Join(chunks, "") != text {
		t.Fatalf("expected the enabled lower-priority fallback to bound all chunks: count=%d err=%v", len(chunks), err)
	}
	for _, chunk := range chunks {
		request := dramaAssetBatchTask("", choice, DramaSettings{}, "scene", chunk)
		system := request.Input["config"].(map[string]any)["systemPrompt"].(string)
		if size := utf8.RuneCountInString(request.Prompt) + utf8.RuneCountInString(system); size > 2_000 {
			t.Fatalf("fallback prompt character limit exceeded: %d", size)
		}
	}
}
