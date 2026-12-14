package handler

import (
	"slices"
	"testing"

	"github.com/goccy/go-yaml"
	"yingce/backend/internal/production"
)

type dramaOpenAPIContractSchema struct {
	Ref        string                                `yaml:"$ref"`
	Type       string                                `yaml:"type"`
	Minimum    *int64                                `yaml:"minimum"`
	MaxLength  *int                                  `yaml:"maxLength"`
	MaxItems   *int                                  `yaml:"maxItems"`
	Required   []string                              `yaml:"required"`
	Properties map[string]dramaOpenAPIContractSchema `yaml:"properties"`
	AllOf      []dramaOpenAPIContractSchema          `yaml:"allOf"`
}

type dramaOpenAPIContractContent struct {
	Schema dramaOpenAPIContractSchema `yaml:"schema"`
}

type dramaOpenAPIContractBody struct {
	Required bool                                   `yaml:"required"`
	Content  map[string]dramaOpenAPIContractContent `yaml:"content"`
}

func TestOpenAPIDramaEpisodeAppendContracts(t *testing.T) {
	var spec struct {
		Paths map[string]struct {
			Post struct {
				RequestBody dramaOpenAPIContractBody            `yaml:"requestBody"`
				Responses   map[string]dramaOpenAPIContractBody `yaml:"responses"`
			} `yaml:"post"`
		} `yaml:"paths"`
		Components struct {
			Schemas map[string]dramaOpenAPIContractSchema `yaml:"schemas"`
		} `yaml:"components"`
	}
	if err := yaml.Unmarshal(openAPISpec, &spec); err != nil {
		t.Fatalf("embedded OpenAPI YAML cannot be parsed: %v", err)
	}
	for _, tc := range []struct{ path, request, result string }{
		{"/dramas/{id}/episodes", "AddDramaEpisodeRequest", "DramaEpisodeDetail"},
		{"/dramas/{id}/chapters/produce", "ProduceDramaChaptersRequest", "ProduceDramaChaptersResult"},
	} {
		t.Run(tc.request, func(t *testing.T) {
			operation := spec.Paths[tc.path].Post
			body := operation.RequestBody
			if !body.Required || body.Content["application/json"].Schema.Ref != "#/components/schemas/"+tc.request {
				t.Fatalf("request contract missing from %s: %+v", tc.path, body)
			}
			request := spec.Components.Schemas[tc.request]
			revision := request.Properties["expectedRevision"]
			if !slices.Contains(request.Required, "expectedRevision") || revision.Type != "integer" || revision.Minimum == nil || *revision.Minimum != 0 {
				t.Fatalf("%s must require the current production revision and allow zero: %+v", tc.request, request)
			}
			response := operation.Responses["200"].Content["application/json"].Schema
			if !slices.ContainsFunc(response.AllOf, func(item dramaOpenAPIContractSchema) bool {
				return item.Properties["data"].Ref == "#/components/schemas/"+tc.result
			}) {
				t.Fatalf("success response must expose %s in envelope data: %+v", tc.result, response)
			}
			if _, exists := operation.Responses["409"]; !exists {
				t.Fatal("version-conflict response is missing")
			}
		})
	}
	result := spec.Components.Schemas["ProduceDramaChaptersResult"]
	if !slices.Contains(result.Required, "episodeIds") || !slices.Contains(result.Required, "revision") || result.Properties["revision"].Type != "integer" {
		t.Fatalf("chapter append must return new episode IDs and the production revision: %+v", result)
	}
}

func TestOpenAPIDramaStyleDrawingContracts(t *testing.T) {
	var spec struct {
		Paths map[string]struct {
			Patch struct {
				RequestBody dramaOpenAPIContractBody `yaml:"requestBody"`
			} `yaml:"patch"`
		} `yaml:"paths"`
		Components struct {
			Schemas map[string]dramaOpenAPIContractSchema `yaml:"schemas"`
		} `yaml:"components"`
	}
	if err := yaml.Unmarshal(openAPISpec, &spec); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ path, request string }{
		{"/dramas/{id}/workflow/style", "UpdateDramaWorkflowStyleRequest"},
	} {
		body := spec.Paths[tc.path].Patch.RequestBody
		if !body.Required || body.Content["application/json"].Schema.Ref != "#/components/schemas/"+tc.request {
			t.Fatalf("missing style request contract: %s", tc.path)
		}
		request := spec.Components.Schemas[tc.request]
		if request.Properties["drawing"].Ref != "#/components/schemas/DramaDrawingConfiguration" || slices.Contains(request.Required, "drawing") {
			t.Fatalf("%s must accept optional shared drawing configuration", tc.request)
		}
		if request.Properties["styleSelection"].Ref != "#/components/schemas/DramaStyleSelection" || slices.Contains(request.Required, "styleSelection") {
			t.Fatalf("%s must accept an optional preset or custom style selection", tc.request)
		}
		prompt := request.Properties["stylePrompt"]
		if prompt.MaxLength == nil || *prompt.MaxLength != production.MaxStylePromptRunes {
			t.Fatalf("%s must use the same style prompt limit as saved and generated settings", tc.request)
		}
	}
	view := spec.Components.Schemas["DramaEpisodeStyle"]
	request := spec.Components.Schemas["UpdateDramaEpisodeStyleRequest"]
	if !slices.Contains(view.Required, "settings") || view.Properties["settings"].Ref != "#/components/schemas/DramaSettings" || !slices.Contains(request.Required, "settings") || request.Properties["settings"].Ref != "#/components/schemas/DramaSettings" {
		t.Fatal("episode settings must read and save a complete independent configuration")
	}
	if _, exists := request.Properties["mode"]; exists {
		t.Fatal("episode configuration must not require a user-selected inheritance mode")
	}
	settings := spec.Components.Schemas["DramaSettings"]
	if settings.Properties["styleSelection"].Ref != "#/components/schemas/DramaStyleSelection" || slices.Contains(settings.Required, "styleSelection") {
		t.Fatal("complete settings must expose style selection and accept legacy snapshots without it")
	}
	drawing := spec.Components.Schemas["DramaDrawingConfiguration"]
	if !slices.Contains(drawing.Required, "assets") || !slices.Contains(drawing.Required, "models") {
		t.Fatal("drawing configuration must define the full shared scope")
	}
	models := drawing.Properties["models"]
	if len(models.Properties) != 3 || !slices.Contains(models.Required, "image") || !slices.Contains(models.Required, "characterImage") || !slices.Contains(models.Required, "sceneImage") {
		t.Fatal("drawing updates must expose only the three supported image model choices")
	}
}

func TestOpenAPIDramaGroupVideoAndStyleDraftContracts(t *testing.T) {
	type parameter struct {
		Name     string                     `yaml:"name"`
		In       string                     `yaml:"in"`
		Required bool                       `yaml:"required"`
		Schema   dramaOpenAPIContractSchema `yaml:"schema"`
	}
	var spec struct {
		Paths map[string]struct {
			Get struct {
				Parameters []parameter `yaml:"parameters"`
			} `yaml:"get"`
			Post struct {
				RequestBody dramaOpenAPIContractBody `yaml:"requestBody"`
			} `yaml:"post"`
		} `yaml:"paths"`
		Components struct {
			Schemas map[string]dramaOpenAPIContractSchema `yaml:"schemas"`
		} `yaml:"components"`
	}
	if err := yaml.Unmarshal(openAPISpec, &spec); err != nil {
		t.Fatal(err)
	}
	params := spec.Paths["/dramas/{id}/episodes/{episodeId}/video-takes"].Get.Parameters
	for _, name := range []string{"beforeTakeId", "groupMemberShotId"} {
		if !slices.ContainsFunc(params, func(p parameter) bool {
			return p.Name == name && p.In == "query" && !p.Required && p.Schema.Type == "string"
		}) {
			t.Fatalf("video history must accept optional %s", name)
		}
	}
	schemas := spec.Components.Schemas
	createLook := spec.Paths["/dramas/{id}/cast/{castId}/looks"].Post.RequestBody.Content["application/json"].Schema
	for _, body := range []dramaOpenAPIContractSchema{schemas["CreateDramaCastRequest"], createLook} {
		if !slices.ContainsFunc(body.AllOf, func(item dramaOpenAPIContractSchema) bool {
			return item.Properties["styleDraft"].Ref == "#/components/schemas/NewDramaCastStyleDraft"
		}) {
			t.Fatal("new assets and looks must accept a text-only style draft")
		}
	}
	if !slices.ContainsFunc(schemas["DramaCastImageOptions"].AllOf, func(item dramaOpenAPIContractSchema) bool {
		return item.Properties["styleDraft"].Ref == "#/components/schemas/DramaCastStyleDraft"
	}) {
		t.Fatal("saved image options must expose the inactive style draft")
	}
	for name, limit := range map[string]int{"NewDramaCastStyleDraft": 0, "DramaCastStyleDraft": 8} {
		if !slices.ContainsFunc(schemas[name].AllOf, func(item dramaOpenAPIContractSchema) bool {
			maxItems := item.Properties["styleReferenceIds"].MaxItems
			return maxItems != nil && *maxItems == limit
		}) {
			t.Fatalf("%s must limit styleReferenceIds to %d", name, limit)
		}
	}
}

func TestOpenAPIDramaGenerationSettingsContract(t *testing.T) {
	var spec struct {
		Paths map[string]struct {
			Patch struct {
				RequestBody dramaOpenAPIContractBody `yaml:"requestBody"`
			} `yaml:"patch"`
		} `yaml:"paths"`
		Components struct {
			Schemas map[string]dramaOpenAPIContractSchema `yaml:"schemas"`
		} `yaml:"components"`
	}
	if err := yaml.Unmarshal(openAPISpec, &spec); err != nil {
		t.Fatal(err)
	}
	body := spec.Paths["/dramas/{id}/settings"].Patch.RequestBody
	if !body.Required || body.Content["application/json"].Schema.Ref != "#/components/schemas/UpdateDramaSettingsRequest" {
		t.Fatal("settings route must document the generation update request")
	}
	request := spec.Components.Schemas["UpdateDramaSettingsRequest"]
	if request.Properties["generation"].Ref != "#/components/schemas/DramaGenerationSettings" || request.Properties["expectedRevision"].Minimum == nil || *request.Properties["expectedRevision"].Minimum != 0 {
		t.Fatal("generation settings must document the current production revision including zero")
	}
	configuration := spec.Components.Schemas["DramaGenerationSettings"]
	if len(configuration.Properties) != 6 || len(configuration.Properties["models"].Properties) != 5 || configuration.Properties["assets"].Ref == "" {
		t.Fatal("generation update must expose only the shared media configuration fields")
	}
	for _, key := range []string{"text", "bibleText", "scriptText", "promptText"} {
		if _, exists := configuration.Properties["models"].Properties[key]; exists {
			t.Fatalf("generation updates cannot include the %s text model", key)
		}
	}
}
