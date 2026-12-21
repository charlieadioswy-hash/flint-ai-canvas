package app

import (
	"encoding/json"
	"slices"
	"strings"
)

// This projection can only narrow the registry/permission scope. Menu flags
// for ordinary nodes (image, style, etc.) do not revoke model access.
type agentAvailability struct {
	Previs         bool     `json:"previs"`
	BatchTable     bool     `json:"batchTable"`
	Ecommerce      bool     `json:"ecommerce"`
	EcommerceVideo bool     `json:"ecommerceVideo"`
	Drama          bool     `json:"shortDrama"`
	Media          []string `json:"generationModes"`
}

func agentFeatureScope(f *PublicFeatureAvailability) agentAvailability {
	enabled := func(key string) bool { v, ok := f.FreeCanvasAddOptions[key]; return !ok || v }
	return agentAvailability{Previs: enabled("previs"), BatchTable: enabled("batch-table"), Ecommerce: f.EcommerceEnabled, EcommerceVideo: f.EcommerceVideoEnabled, Drama: f.ShortDramaEnabled, Media: []string{}}
}

func (s *Service) agentAvailabilityFor(userID string) (agentAvailability, error) {
	f, err := s.FeatureAvailability()
	if err != nil {
		return agentAvailability{}, err
	}
	a := agentFeatureScope(f)
	access, err := s.userGroupAccess(userID)
	if err != nil {
		return a, err
	}
	catalog, err := s.ModelCatalog(access, nil)
	if err != nil {
		return a, err
	}
	logical, err := s.PublicLogicalModels(access, nil)
	if err != nil {
		return a, err
	}
	modes := map[string]bool{}
	for _, c := range catalog.Channels {
		for _, m := range c.Models {
			if m.Available {
				modes[normalizeCapability(m.Capability)] = true
			}
		}
	}
	for _, m := range logical {
		if m.Available {
			modes[normalizeCapability(m.Capability)] = true
		}
	}
	for _, mode := range cloudAgentGenerationModeNames() {
		if modes[mode] {
			a.Media = append(a.Media, mode)
		}
	}
	return a, nil
}

func (a agentAvailability) allows(name string) bool {
	switch {
	case strings.HasPrefix(name, "previs_"):
		return a.Previs
	case strings.HasPrefix(name, "drama_"):
		return a.Drama
	case name == "canvas_read_batch_table" || name == "canvas_edit_batch_table":
		return a.BatchTable
	case name == "image_layer_split":
		return slices.Contains(a.Media, "image")
	case name == "generate_media_batch" || name == "canvas_preflight":
		return a.BatchTable && len(a.Media) > 0
	case name == "media_batch_control":
		return a.BatchTable
	case name == "generate_media" || name == "model_list":
		return len(a.Media) > 0
	}
	return true
}

func (a agentAvailability) nodeAllowed(kind string) bool {
	switch kind {
	case "batch-table":
		return a.BatchTable
	case "previs":
		return a.Previs
	case "audio":
		return slices.Contains(a.Media, "audio")
	}
	return true
}

func (a agentAvailability) filter(tools []map[string]any) []map[string]any {
	out := make([]map[string]any, 0, len(tools))
	for _, tool := range tools {
		fn, _ := tool["function"].(map[string]any)
		name := stringField(fn, "name")
		if !a.allows(name) {
			continue
		}
		params, _ := fn["parameters"].(map[string]any)
		props, _ := params["properties"].(map[string]any)
		switch name {
		case "generate_media", "generate_media_batch", "canvas_preflight", "model_list":
			if mode, ok := props["mode"].(map[string]any); ok {
				mode["enum"] = a.Media
			}
			if !slices.Contains(a.Media, "audio") {
				delete(props, "audioMode")
				delete(props, "audioVoiceBindings")
			}
		case "canvas_apply_ops":
			ops, _ := props["ops"].(map[string]any)
			items, _ := ops["items"].(map[string]any)
			fields, _ := items["properties"].(map[string]any)
			if node, ok := fields["nodeType"].(map[string]any); ok {
				var kinds []string
				for _, kind := range stringSlice(node["enum"]) {
					if a.nodeAllowed(kind) {
						kinds = append(kinds, kind)
					}
				}
				node["enum"] = kinds
			}
		}
		out = append(out, tool)
	}
	return out
}

func (s *Service) agentCallAvailable(user string, call cloudAgentCall) (bool, error) {
	name := call.Function.Name
	switch name {
	case "image_layer_split", "generate_media", "generate_media_batch", "canvas_preflight", "model_list", "canvas_apply_ops":
		a, err := s.agentAvailabilityFor(user)
		if err != nil || !a.allows(name) {
			return false, err
		}
		var args struct {
			Mode string `json:"mode"`
			Ops  []struct {
				Type     string `json:"type"`
				NodeType string `json:"nodeType"`
			} `json:"ops"`
		}
		if json.Unmarshal([]byte(call.Function.Arguments), &args) != nil {
			return true, nil
		} // normal argument validator reports malformed input
		for _, op := range args.Ops {
			if op.Type == "add_node" && !a.nodeAllowed(op.NodeType) {
				return false, nil
			}
		}
		return args.Mode == "" || slices.Contains(a.Media, args.Mode), nil
	}
	if name == "media_batch_control" || strings.HasPrefix(name, "previs_") || strings.HasPrefix(name, "drama_") || name == "canvas_read_batch_table" || name == "canvas_edit_batch_table" {
		f, err := s.FeatureAvailability()
		if err != nil {
			return false, err
		}
		return agentFeatureScope(f).allows(name), nil
	}
	return true, nil
}

func (a agentAvailability) recommend(name, tag string) bool {
	text := strings.ToLower(name + " " + tag)
	for _, rule := range []struct {
		ok    bool
		terms []string
	}{
		{a.Ecommerce || a.EcommerceVideo, []string{"电商", "带货", "ecommerce"}},
		{a.BatchTable, []string{"批量创作表", "批量换装"}},
		{a.Previs, []string{"世界引擎", "导演预演", "3d预演", "previs"}},
		{slices.Contains(a.Media, "audio"), []string{"语音合成", "生成配音", "自动配音", "音乐生成", "音频生成", "文本转语音"}},
		{a.Drama, []string{"短剧制作工作流", "短剧工作台"}},
	} {
		if !rule.ok {
			for _, term := range rule.terms {
				if strings.Contains(text, term) {
					return false
				}
			}
		}
	}
	return true
}
