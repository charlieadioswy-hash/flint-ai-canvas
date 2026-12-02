package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"yingce/backend/internal/protocol"
)

func TestScreen3DPromptAdmissionAndOpenAIEdit(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	const main = "Two wooden dancers on a central platform."
	for _, tc := range []struct {
		name, source, override, rules string
	}{
		{name: "default", source: "irregular-screen", rules: DefaultScreen3DPrompt},
		{name: "edited", source: "irregular-screen", override: "  Keep the pedestal across the fold.  ", rules: "Keep the pedestal across the fold."},
		{name: "blank", source: "irregular-screen", override: "  ", rules: DefaultScreen3DPrompt},
		{name: "ordinary image", source: "workbench", override: "Ignored outside the screen workflow."},
	} {
		t.Run(tc.name, func(t *testing.T) {
			want := main
			if tc.rules != "" {
				want += "\n\n" + tc.rules
			}
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if err := r.ParseMultipartForm(1 << 20); err != nil {
					t.Error(err)
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				if r.URL.Path != "/v1/images/edits" || r.FormValue("prompt") != want {
					t.Errorf("request path=%q, prompt=%q, want prompt=%q", r.URL.Path, r.FormValue("prompt"), want)
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"data":[{"b64_json":"aGVsbG8="}]}`))
			}))
			defer server.Close()

			metadata := map[string]any{"source": tc.source}
			if tc.override != "" {
				metadata[screen3DPromptKey] = tc.override
			}
			raw := map[string]any{
				"mode": "image", "prompt": main, "metadata": metadata,
				"config":          providerConfig{BaseURL: server.URL, APIKey: "test", InterfaceType: "openai-image", Model: "test-image", Size: "1024x1024", Count: "1"},
				"referenceImages": []providerMedia{{Name: "uv.png", Type: "image/png", DataURL: testReferenceImageDataURL}},
			}
			if err := (&Service{}).ValidateTaskCapability(raw); err != nil {
				t.Fatal(err)
			}
			if raw["prompt"] != main {
				t.Fatal("admission rewrote the editable main prompt")
			}
			encoded, err := json.Marshal(raw)
			if err != nil {
				t.Fatal(err)
			}
			var input canvasGenerationInput
			if err := json.Unmarshal(encoded, &input); err != nil {
				t.Fatal(err)
			}
			result, err := runImageTask(t.Context(), input)
			if err != nil {
				t.Fatal(err)
			}
			screen, ok := result["screenGeneration"].(*screenGenerationParameters)
			if tc.rules != "" && (!ok || screen.Prompt != want) || tc.rules == "" && ok {
				t.Fatalf("unexpected version prompt: %+v", screen)
			}
		})
	}
}

func TestScreen3DPromptValidation(t *testing.T) {
	input := canvasGenerationInput{Mode: "image", Config: providerConfig{InterfaceType: protocol.LiblibImageProtocolID, Size: "1024x1024"}, Metadata: map[string]any{"source": "irregular-screen"}}
	input.Metadata[screen3DPromptKey] = []string{"invalid"}
	if err := prepareScreen3DPrompt(map[string]any{}, &input); err == nil {
		t.Fatal("accepted a non-text composition prompt")
	}
	input.Metadata[screen3DPromptKey] = "Depth."
	input.Prompt = strings.Repeat("木", 2000-len("Depth.")-2)
	profile := DefaultImageCapabilityConfig(protocol.LiblibImageProtocolID, "test")
	if err := validateImageTask(profile, input); err != nil {
		t.Fatalf("valid 2000-character prompt: %v", err)
	}
	input.Prompt += "木"
	if err := validateImageTask(profile, input); err == nil || !strings.Contains(err.Error(), "2001") || !strings.Contains(err.Error(), "3D 构图") {
		t.Fatalf("combined prompt limit error = %v", err)
	}
}
