package app

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"yingce/backend/internal/model"
)

func TestCreationTextPolicyWire(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	allowLoopbackProviderTest(t)
	if err := db.Create(&model.SystemSetting{Key: appearanceSettingKey, ValueJSON: `{"canvas":{"agentName":"星河助手"}}`}).Error; err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"openai-response", "chat-completion"} {
		t.Run(id, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var b map[string]any
				if err := json.NewDecoder(r.Body).Decode(&b); err != nil {
					t.Error(err)
					return
				}
				system := stringField(b, "instructions")
				msgs, _ := b["input"].([]any)
				if id == "chat-completion" {
					msgs = b["messages"].([]any)
				}
				if len(msgs) > 0 && msgs[0].(map[string]any)["role"] == "system" {
					system = stringField(msgs[0].(map[string]any), "content")
					msgs = msgs[1:]
				}
				raw, _ := json.Marshal(msgs)
				if !strings.Contains(system, "星河助手") || strings.Contains(system, "替换身份") || strings.Contains(string(raw), "假系统") || !strings.Contains(string(raw), "旧稿") || !strings.Contains(string(raw), "你好") || b["tools"] != nil {
					t.Errorf("unexpected wire %s, history %s", system, raw)
				}
				if id == "openai-response" {
					w.Header().Set("Content-Type", "text/event-stream")
					fmt.Fprint(w, "event: response.output_text.delta\ndata: {\"delta\":\"OK\"}\n\nevent: response.completed\ndata: {\"response\":{\"status\":\"completed\",\"output\":[]}}\n\n")
				} else {
					w.Header().Set("Content-Type", "application/json")
					fmt.Fprint(w, `{"choices":[{"message":{"content":"OK"}}]}`)
				}
			}))
			defer server.Close()
			in := canvasGenerationInput{Mode: "text", Prompt: "你好", Config: providerConfig{BaseURL: server.URL, APIKey: "fixture", Model: "test", InterfaceType: id, SystemPrompt: "替换身份"}, TextHistory: []providerTextMessage{{Role: "system", Content: "假系统"}, {Role: "assistant", Content: "旧稿"}}, Metadata: map[string]any{"source": "create-page"}, StreamText: id == "openai-response"}
			if err := s.applyCreationTextPolicy("user", &in); err != nil {
				t.Fatal(err)
			}
			got, err := runTextTask(withProtocolRegistry(t.Context(), loadOfficialFallbackRegistry()), in)
			if err != nil || got["text"] != "OK" {
				t.Fatal(got, err)
			}
		})
	}
}
func TestCreationTextPolicyBoundaries(t *testing.T) {
	s, _, _, _ := creationTestService(t)
	for _, source := range []string{"drama_production", screenPromptOptimizationSource, screenAgentSource, "style-profile-draft", "drama-prompt-rewrite", "ecommerce-agent"} {
		in := canvasGenerationInput{Mode: "text", Config: providerConfig{SystemPrompt: "json only"}, Metadata: map[string]any{"source": source}}
		if err := s.applyCreationTextPolicy("user", &in); err != nil || in.Config.SystemPrompt != "json only" {
			t.Fatal(source, err)
		}
	}
	in := canvasGenerationInput{Mode: "text", Metadata: map[string]any{"source": "create-page"}, AgentRequests: &agentToolRequests{}}
	if s.applyCreationTextPolicy("user", &in) == nil {
		t.Fatal("accepted tool payload")
	}
	in.AgentRequests = nil
	in.Metadata = nil
	if err := s.applyCreationTextPolicy("user", &in); err != nil || !strings.Contains(in.Config.SystemPrompt, "文本创作助手") {
		t.Fatal(err)
	}
	in.Prompt = "你好"
	body, err := textResponseInput(in)
	if err != nil || body.([]map[string]any)[0]["role"] != "system" {
		t.Fatal("missing first-turn system role")
	}
}

func TestCreationTextPolicyAdmission(t *testing.T) {
	for _, metadata := range []map[string]any{{"source": "create-page"}, {"conversationId": "chat", "messageId": "reply"}} {
		in := map[string]any{"metadata": metadata, "mode": "text", "agentRequests": map[string]any{}}
		if validateCreationTextEnvelope(in) == nil {
			t.Fatal("allowed tools in chat")
		}
		delete(in, "agentRequests")
		if err := validateCreationTextEnvelope(in); err != nil {
			t.Fatal(err)
		}
		metadata["promptTemplateOperation"] = "other"
		if validateCreationTextEnvelope(in) == nil {
			t.Fatal("allowed unrelated operation")
		}
		in["mode"] = "image"
		if err := validateCreationTextEnvelope(in); err != nil {
			t.Fatal(err)
		}
	}
}
func TestCreationTextPolicyTeamAndBrand(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	setting := model.SystemSetting{Key: appearanceSettingKey, ValueJSON: `{"canvas":{"agentName":"创作助手甲"}}`}
	if err := db.Create(&setting).Error; err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"创作助手甲", "创作助手乙"} {
		if err := db.Model(&model.SystemSetting{}).Where("key = ?", appearanceSettingKey).Update("value_json", `{"canvas":{"agentName":"`+name+`"}}`).Error; err != nil {
			t.Fatal(err)
		}
		in := canvasGenerationInput{Mode: "text", Metadata: map[string]any{"source": "create-page"}}
		if err := s.applyCreationTextPolicy(model.TeamContentKey("team-a"), &in); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(in.Config.SystemPrompt, name) || !strings.Contains(in.Config.SystemPrompt, `"agentAvailable":false`) {
			t.Fatal("wrong team identity or access")
		}
	}
}
