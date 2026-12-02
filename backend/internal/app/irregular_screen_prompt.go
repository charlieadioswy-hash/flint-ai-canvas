package app

import "strings"

const DefaultScreen3DPrompt = "Use fixed screen geometry and continuous perspective across faces. Layer foreground, subject and recessed background with consistent scale, occlusion and contact shadows. Preserve the specified subject identity, count and composition. For requested pop-out, overlap the relevant inner edge or fold inside the active display."

const screen3DPromptKey = "screen3DPrompt"

func isScreenImageGeneration(input canvasGenerationInput) bool {
	return input.Mode == "image" && metadataString(input.Metadata, "source") == "irregular-screen"
}

func prepareScreen3DPrompt(raw map[string]any, input *canvasGenerationInput) error {
	if !isScreenImageGeneration(*input) {
		return nil
	}
	prompt := DefaultScreen3DPrompt
	if override, exists := input.Metadata[screen3DPromptKey]; exists {
		text, ok := override.(string)
		if !ok {
			return BadAuthRequest("3D 构图提示词须为文本")
		}
		if text = strings.TrimSpace(text); text != "" {
			prompt = text
		}
	}
	// Freeze the selected text for retries and provider recovery without rewriting the main prompt.
	input.Metadata[screen3DPromptKey] = prompt
	raw["metadata"] = input.Metadata
	return nil
}

func screenImageProviderPrompt(input canvasGenerationInput) string {
	if isScreenImageGeneration(input) {
		if prompt := metadataString(input.Metadata, screen3DPromptKey); prompt != "" {
			if main := strings.TrimSpace(input.Prompt); main != "" {
				return main + "\n\n" + prompt
			}
			return prompt
		}
	}
	return input.Prompt
}
