package app

import (
	"strings"
	"testing"
	"yingce/backend/internal/model"
)

func TestCanvasImageMentionOnlyUsesPixels(t *testing.T) {
	raw := `{"nodes":[{"id":"img","type":"image","title":"图","metadata":{"prompt":"OLD_PROMPT","generationSpec":{"prompt":"OLD_SPEC"}}},{"id":"txt","type":"text","metadata":{"content":"TEXT_KEEP"}}],"connections":[]}`
	req := CloudAgentRequest{FocusNodeIDs: []string{"img", "txt"}, Prompt: "@[node:img] 改光线 @[node:txt]"}
	summary, err := cloudAgentCanvasCatalog(&model.CanvasProject{PayloadJSON: raw}, req)
	if err != nil || strings.Contains(summary, "OLD_") || !strings.Contains(summary, "TEXT_KEEP") || !strings.Contains(summary, "imageReferenceRule") {
		t.Fatalf("%v %s", err, summary)
	}
	doc, err := creationDocument(raw)
	if err != nil {
		t.Fatal(err)
	}
	view, err := cloudAgentCanvasState(nil, "", "", doc, 0, []string{"img", "txt"}, 0)
	if err != nil {
		t.Fatal(err)
	}
	img := creationMaps(view.(map[string]any)["nodes"])[0]
	if img["prompt"] != "OLD_SPEC" {
		t.Fatalf("%v", img)
	}
	hideMentionedImagePrompts(view, req.Prompt)
	if _, ok := img["prompt"]; ok {
		t.Fatal("reference leaked its generation prompt")
	}
}
