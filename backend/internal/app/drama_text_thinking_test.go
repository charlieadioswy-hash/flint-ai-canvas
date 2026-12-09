package app

import (
	"encoding/json"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/protocol"
)

func TestDramaTextThinkingFlowsPerOrchestrationStep(t *testing.T) {
	run := &dramaRun{
		project: &model.Project{ID: "drama-project"},
		settings: DramaSettings{TextThinking: DramaTextThinking{
			Bible: "low", Plan: "deep", Script: "high", Prompt: "off",
		}},
	}
	for _, test := range []struct {
		step string
		want string
	}{
		{DramaStepBible, "low"}, {DramaStepPlan, "deep"}, {DramaStepScript, "high"}, {DramaStepPrompt, "off"},
	} {
		t.Run(test.step, func(t *testing.T) {
			input := run.textInput(&model.DramaJob{ID: "job"}, "system", test.step)
			options, _ := input["textOptions"].(map[string]any)
			if options["thinkingLevel"] != test.want || options["stream"] != true {
				t.Fatalf("textOptions = %#v", options)
			}
		})
	}
	if err := run.settings.TextThinking.validate(); err != nil {
		t.Fatalf("valid phase settings rejected: %v", err)
	}
	run.settings.TextThinking.Plan = "ultra"
	if err := run.settings.TextThinking.validate(); err == nil {
		t.Fatal("invalid phase thinking request accepted")
	}

	encoded, err := json.Marshal(run.settings.TextThinking)
	if err != nil {
		t.Fatal(err)
	}
	var decoded DramaTextThinking
	if err := json.Unmarshal(encoded, &decoded); err != nil || decoded.Prompt != "off" {
		t.Fatalf("phase settings round trip = %#v, %v", decoded, err)
	}
}

func TestDramaTextThinkingDefaultsStructuredStepsToOff(t *testing.T) {
	run := &dramaRun{project: &model.Project{ID: "drama-project"}}
	for _, step := range []string{DramaStepBible, DramaStepPlan, DramaStepScript, DramaStepPrompt} {
		input := run.textInput(&model.DramaJob{ID: "job"}, "system", step)
		options := input["textOptions"].(map[string]any)
		if got := options["thinkingLevel"]; got != ThinkingLevelOff {
			t.Fatalf("step %s default thinking level = %q, want %q", step, got, ThinkingLevelOff)
		}
	}
	for _, request := range []string{
		ThinkingIntentAuto, ThinkingLevelLow, ThinkingLevelHigh, ThinkingLevelMax, ThinkingLevelOff, ThinkingIntentDeep,
	} {
		run.settings.TextThinking.Bible = request
		if got := run.settings.TextThinking.levelFor(DramaStepBible); got != request {
			t.Fatalf("explicit %q thinking level = %q", request, got)
		}
	}
}

func TestDramaTextThinkingResolvesAgainstRoutedModel(t *testing.T) {
	const wire = protocol.TextWireChatCompletion
	for _, test := range []struct {
		name      string
		modelName string
		thinking  *TextThinkingConfig
		request   string
		effort    string
		off       bool
	}{
		{name: "saved max", thinking: &TextThinkingConfig{Preset: "openai-gpt5"}, request: ThinkingLevelMax, effort: "xhigh"},
		{name: "saved high", thinking: &TextThinkingConfig{Preset: "openai-o"}, request: ThinkingLevelHigh, effort: "high"},
		{name: "explicit model default", thinking: &TextThinkingConfig{Preset: "openai-o"}, request: ThinkingIntentAuto, effort: "medium"},
		{name: "explicit no thinking capability", thinking: &TextThinkingConfig{Mode: ThinkingModeNone}},
		{name: "undeclared capabilities"},
		{name: "inferred DeepSeek contract", modelName: "deepseek-v4-1-flash-260910", off: true},
		{name: "configured DeepSeek contract", modelName: "deepseek-v4-1-flash-260910", thinking: &TextThinkingConfig{Preset: "deepseek"}, request: ThinkingLevelMax, effort: "max"},
	} {
		t.Run(test.name, func(t *testing.T) {
			profile := DefaultModelCapabilityConfigForModel(wire, test.modelName)
			profile.Text.Thinking = test.thinking
			profile, err := NormalizeModelCapabilityConfigForModel("text", wire, test.modelName, profile)
			if err != nil {
				t.Fatal(err)
			}
			stored, err := json.Marshal(profile)
			if err != nil {
				t.Fatal(err)
			}
			profile, err = DecodeModelCapabilityConfig(string(stored))
			if err != nil {
				t.Fatal(err)
			}
			input := canvasGenerationInput{
				Config:      providerConfig{Model: test.modelName, CapabilityConfig: profile},
				TextOptions: canvasTextOptions{ThinkingLevel: (DramaTextThinking{Script: test.request}).levelFor(DramaStepScript)},
			}
			body := map[string]interface{}{}
			enabled := applyTextThinking(body, input, wire)
			if enabled != (test.effort != "") || stringField(body, "reasoning_effort") != test.effort {
				t.Fatalf("thinking enabled = %v, body = %#v, want effort %q", enabled, body, test.effort)
			}
			thinking, _ := body["thinking"].(map[string]interface{})
			if test.off && stringField(thinking, "type") != "disabled" {
				t.Fatalf("inferred DeepSeek does not disable thinking: %#v", body)
			}
		})
	}
}

func TestDramaTextThinkingHonorsClaudeOutputLimit(t *testing.T) {
	const wire = protocol.TextWireClaude
	for _, limit := range []int{thinkingBudgetFloor, thinkingBudgetFloor + 1} {
		profile := DefaultModelCapabilityConfigForModel(wire, "claude-sonnet")
		profile.Text.MaxOutputTokens = limit
		profile.Text.Thinking = &TextThinkingConfig{Preset: "claude-budget"}
		profile, err := NormalizeModelCapabilityConfigForModel("text", wire, "claude-sonnet", profile)
		if err != nil {
			t.Fatal(err)
		}
		input := canvasGenerationInput{
			Config:          providerConfig{CapabilityConfig: profile},
			TextOptions:     canvasTextOptions{ThinkingLevel: (DramaTextThinking{Script: ThinkingLevelHigh}).levelFor(DramaStepScript)},
			MaxOutputTokens: limit,
		}
		body := map[string]interface{}{"max_tokens": limit}
		wantEnabled := limit > thinkingBudgetFloor
		if enabled := applyTextThinking(body, input, wire); enabled != wantEnabled || intFromAny(body["max_tokens"]) != limit {
			t.Fatalf("limit %d: thinking enabled = %v, body = %#v", limit, enabled, body)
		}
	}
}
