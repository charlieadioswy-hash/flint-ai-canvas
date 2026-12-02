package app

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/protocol"
)

func TestOpenAIImageLocalReferencesWithoutPublicURL(t *testing.T) {
	checkLocalImageEditReference(t, string(model.ChannelInterfaceOpenAIImage), "test-image", "/v1/images/edits", 1)
}

func TestWangsuImagesLocalReferencesWithoutPublicURL(t *testing.T) {
	for _, entry := range []struct {
		protocol string
		path     string
	}{
		{"wangsu-images", "/images/edits"},
		{"wangsu-openai-images", "/openai/images/edits"},
	} {
		for _, count := range []int{1, 2, 16} {
			t.Run(fmt.Sprintf("%s/%d", entry.protocol, count), func(t *testing.T) {
				checkLocalImageEditReference(t, entry.protocol, "gpt-image-2", entry.path, count)
			})
		}
	}
}

func checkLocalImageEditReference(t *testing.T, interfaceType, modelKey, path string, referenceCount int) {
	t.Helper()
	service, _, imageBytes := cloudAgentVisionFixture(t)
	t.Setenv("CANVAS_PUBLIC_BASE_URL", "")
	references := make([]providerMedia, referenceCount)
	for i := range references {
		references[i] = providerMedia{ID: fmt.Sprintf("reference-%d", i), StorageKey: "resource:ref-one"}
	}
	input := canvasGenerationInput{
		Mode: "image", Prompt: "Keep the character consistent with @图片1",
		Config:          providerConfig{InterfaceType: interfaceType, Model: modelKey},
		ReferenceImages: references,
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
	if request.Path != path || request.ContentType != "multipart/form-data" {
		t.Fatalf("image edit request path or type changed: %s, %s", request.Path, request.ContentType)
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
	field := "image"
	if referenceCount > 1 {
		field = "image[]"
	}
	fileCount := 0
	for {
		part, err := reader.NextPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		if part.FileName() == "" {
			continue
		}
		if part.FormName() != field {
			t.Fatalf("multipart file field = %q, want %q", part.FormName(), field)
		}
		data, err := io.ReadAll(part)
		if err != nil || !bytes.Equal(data, imageBytes) {
			t.Fatalf("multipart image bytes changed: %v", err)
		}
		fileCount++
	}
	if fileCount != referenceCount {
		t.Fatalf("multipart files = %d, want %d", fileCount, referenceCount)
	}
	foreign := canvasGenerationInput{ReferenceImages: []providerMedia{{StorageKey: "resource:ref-one"}}}
	if err := service.hydrateGenerationMedia("other-user", &foreign, policy); err == nil {
		t.Fatal("another user's reference resource was accepted")
	}
}
