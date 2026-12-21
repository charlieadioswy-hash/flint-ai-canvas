package app

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestAstraAgentResponsesWire(t *testing.T) {
	req := agentTestRequest()
	req.PermissionMode = "auto"
	source := canonicalAgentRequest{Tools: cloudAgentTools(req)}
	before, _ := json.Marshal(source.Tools)
	source.Messages = []map[string]any{{"role": "user", "content": "你好"}}
	source.ToolChoice = "auto"
	allowLoopbackProviderTest(t)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var wire map[string]any
		if err := json.NewDecoder(r.Body).Decode(&wire); err != nil {
			t.Error(err)
			return
		}
		if r.URL.Path != "/v2/llm/v1/responses" || wire["messages"] != nil || wire["input"] == nil || wire["reasoning_effort"] != nil {
			t.Error("wrong wire", r.URL.Path)
		}
		tools := wire["tools"].([]any)
		if len(tools) != len(source.Tools) {
			t.Error("missing tools")
		}
		for _, v := range tools {
			fn := v.(map[string]any)
			p := fn["parameters"].(map[string]any)
			if p["oneOf"] != nil || fn["strict"] != false || p["type"] != "object" {
				t.Error(fn["name"])
			}
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.Write([]byte("event: response.output_text.delta\ndata: {\"delta\":\"OK\"}\n\nevent: response.completed\ndata: {\"response\":{\"status\":\"completed\",\"output\":[]}}\n\n"))
	}))
	defer server.Close()
	ctx := withProtocolRegistry(t.Context(), loadOfficialFallbackRegistry())
	res, err := runAgentToolTask(ctx, canvasGenerationInput{Config: providerConfig{BaseURL: server.URL + "/v2/llm", Model: "gpt-6.3-astra", APIKey: "fixture", InterfaceType: "openai-response"}, StreamText: true, AgentRequests: &agentToolRequests{Canonical: &source}})
	if err != nil || res["text"] != "OK" {
		t.Fatal(res, err)
	}
	body := canonicalAgentChatBody(&source, false)
	count := 0
	for i, v := range body["tools"].([]any) {
		fn := v.(map[string]any)["function"].(map[string]any)
		p := fn["parameters"].(map[string]any)
		if p["oneOf"] != nil || p["type"] != "object" {
			t.Error(fn["name"])
		}
		orig := source.Tools[i]["function"].(map[string]any)["parameters"].(map[string]any)
		expected := cloneStringAnyMap(orig)
		if orig["oneOf"] != nil {
			count++
			delete(expected, "oneOf")
		}
		a, _ := json.Marshal(expected)
		b, _ := json.Marshal(p)
		if !bytes.Equal(a, b) {
			t.Fatal("nested schema changed", fn["name"])
		}
	}
	after, _ := json.Marshal(source.Tools)
	if !bytes.Equal(before, after) || count != 3 {
		t.Fatal("registry changed or unexpected tool count", count)
	}
}
