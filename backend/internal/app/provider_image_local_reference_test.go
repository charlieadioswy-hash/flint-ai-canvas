package app

import (
	"bytes"
	"context"
	"encoding/base64"
	"io"
	"mime"
	"mime/multipart"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/protocol"
)

func TestOpenAIImageLocalReferencesWithoutPublicURL(t *testing.T) {
	checkLocalImageEditReference(t, string(model.ChannelInterfaceOpenAIImage), "test-image", "/v1/images/edits")
}

func TestWangsuImagesLocalReferencesWithoutPublicURL(t *testing.T) {
	for _, entry := range []struct {
		protocol string
		path     string
	}{
		{"wangsu-images", "/images/edits"},
		{"wangsu-openai-images", "/openai/images/edits"},
	} {
		t.Run(entry.protocol, func(t *testing.T) {
			checkLocalImageEditReference(t, entry.protocol, "gpt-image-2", entry.path)
		})
	}
}

func checkLocalImageEditReference(t *testing.T, interfaceType, modelKey, path string) {
	t.Helper()
	service, _, imageBytes := cloudAgentVisionFixture(t)
	t.Setenv("CANVAS_PUBLIC_BASE_URL", "")
	input := canvasGenerationInput{
		Mode: "image", Prompt: "Keep the character consistent with @图片1",
		Config:          providerConfig{InterfaceType: interfaceType, Model: modelKey},
		ReferenceImages: []providerMedia{{ID: "character", StorageKey: "resource:ref-one"}},
	}
	ctx := ensureOfficialProtocolAdapter(context.Background(), input.Config.InterfaceType)
	policy := providerMediaHydrationPolicyFor(ctx, input)
	if policy.requireURL {
		t.Fatal("local multipart image references must not require a public URL")
	}
	if err := service.hydrateGenerationMedia("user", &input, policy); err != nil {
		t.Fatal(err)
	}
	want := "data:image/png;base64," + base64.StdEncoding.EncodeToString(imageBytes)
	if input.ReferenceImages[0].DataURL != want || input.ReferenceImages[0].URL != "" {
		t.Fatal("reference did not hydrate from the authorized local resource")
	}
	adapter, ok := declarativeProtocolAdapterForContext(ctx, input.Config.InterfaceType)
	if !ok {
		t.Fatalf("official %s adapter is missing", interfaceType)
	}
	request, err := adapter.BuildCreate(ctx, protocol.RequestContext{Request: protocolRequestFromInput(input)})
	if err != nil {
		t.Fatal(err)
	}
	if request.Path != path || request.ContentType != "multipart/form-data" || len(request.Files) != 1 || request.Files[0].Name != "image" || request.Files[0].Reference.DataURL != want {
		t.Fatal("image edit request did not retain inline image bytes as a multipart file")
	}
	body, contentType, err := protocolRequestBody(ctx, input.Config, request)
	if err != nil {
		t.Fatal(err)
	}
	_, params, err := mime.ParseMediaType(contentType)
	if err != nil {
		t.Fatal(err)
	}
	reader := multipart.NewReader(body, params["boundary"])
	for {
		part, err := reader.NextPart()
		if err != nil {
			t.Fatalf("multipart image file is missing: %v", err)
		}
		if part.FormName() != "image" || part.FileName() == "" {
			continue
		}
		data, err := io.ReadAll(part)
		if err != nil || !bytes.Equal(data, imageBytes) {
			t.Fatalf("multipart image bytes changed: %v", err)
		}
		break
	}
	foreign := canvasGenerationInput{ReferenceImages: []providerMedia{{StorageKey: "resource:ref-one"}}}
	if err := service.hydrateGenerationMedia("other-user", &foreign, policy); err == nil {
		t.Fatal("another user's reference resource was accepted")
	}
}
