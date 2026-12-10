package app

import (
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type DramaShotGroupReferences struct {
	ReferenceResourceIDs     []string                 `json:"referenceResourceIds,omitempty"`
	ReferenceSlots           []DramaShotReferenceSlot `json:"referenceSlots,omitempty"`
	ReferenceNames           map[string]string        `json:"referenceNames,omitempty"`
	ReferenceSubjects        map[string]string        `json:"referenceSubjects,omitempty"`
	CustomReferenceSelection *bool                    `json:"customReferenceSelection,omitempty"`
	FirstFrameResourceID     *string                  `json:"firstFrameResourceId,omitempty"`
	LastFrameResourceID      *string                  `json:"lastFrameResourceId,omitempty"`
	Prompt                   *string                  `json:"prompt,omitempty"`
}

type DramaShotGroupReferencesRequest struct {
	ExpectedRevision *int64                    `json:"expectedRevision"`
	Mode             string                    `json:"mode"`
	References       *DramaShotGroupReferences `json:"references"`
	Prompt           *string                   `json:"prompt,omitempty"`
}

func (refs DramaShotGroupReferences) applyTo(config DramaShotMediaConfig) DramaShotMediaConfig {
	config.ReferenceResourceIDs, config.ReferenceSlots = refs.ReferenceResourceIDs, refs.ReferenceSlots
	config.ReferenceNames, config.ReferenceSubjects = refs.ReferenceNames, refs.ReferenceSubjects
	config.CustomReferenceSelection = refs.CustomReferenceSelection
	config.FirstFrameResourceID, config.LastFrameResourceID = "", ""
	if refs.FirstFrameResourceID != nil {
		config.FirstFrameResourceID = *refs.FirstFrameResourceID
	}
	if refs.LastFrameResourceID != nil {
		config.LastFrameResourceID = *refs.LastFrameResourceID
	}
	if refs.Prompt != nil {
		manual := ""
		config.Prompt, config.PromptSourceHash = *refs.Prompt, &manual
	}
	return config
}

func (refs DramaShotGroupReferences) withResolvedConfig(config DramaShotMediaConfig) DramaShotGroupReferences {
	refs.ReferenceResourceIDs, refs.ReferenceSlots = config.ReferenceResourceIDs, config.ReferenceSlots
	refs.ReferenceNames, refs.ReferenceSubjects = config.ReferenceNames, config.ReferenceSubjects
	refs.CustomReferenceSelection = config.CustomReferenceSelection
	if refs.FirstFrameResourceID != nil {
		refs.FirstFrameResourceID = &config.FirstFrameResourceID
	}
	if refs.LastFrameResourceID != nil {
		refs.LastFrameResourceID = &config.LastFrameResourceID
	}
	if refs.Prompt != nil {
		refs.Prompt = &config.Prompt
	}
	return refs
}

func (s *Service) SaveDramaShotGroupReferences(userID, projectID, shotID string, req DramaShotGroupReferencesRequest) (DramaShotMediaView, error) {
	if req.References == nil {
		return DramaShotMediaView{}, BadAuthRequest("请提供多镜头参考内容")
	}
	switch req.Mode {
	case "reference_to_video":
		if req.References.FirstFrameResourceID != nil || req.References.LastFrameResourceID != nil {
			return DramaShotMediaView{}, BadAuthRequest("参考生视频不能选择首尾帧")
		}
	case "image_to_video":
		if len(req.References.ReferenceResourceIDs) > 0 || len(req.References.ReferenceSlots) > 0 {
			return DramaShotMediaView{}, BadAuthRequest("首尾帧模式请单独选择首帧和尾帧")
		}
		if req.References.Prompt != nil {
			return DramaShotMediaView{}, BadAuthRequest("首尾帧模式使用本镜提示词")
		}
		if req.References.FirstFrameResourceID == nil && req.References.LastFrameResourceID == nil {
			return DramaShotMediaView{}, BadAuthRequest("请选择要修改的首帧或尾帧")
		}
	default:
		return DramaShotMediaView{}, BadAuthRequest("多镜头参考内容的生成模式无效")
	}
	return s.saveDramaShotMedia(userID, projectID, shotID, "video", DramaShotMediaSaveRequest{ExpectedRevision: req.ExpectedRevision}, req.Prompt, &req)
}

func (s *Service) prepareDramaShotGroupReferences(repo *repository.Repository, userID string, shot model.DramaShot, p model.DramaProduction, req DramaShotGroupReferencesRequest) (DramaShotGroupReferences, error) {
	config := req.References.applyTo(DramaShotMediaConfig{Operation: req.Mode})
	if req.Mode == "reference_to_video" {
		// An override explicitly chooses the slots independently of the single-shot model's limit.
		custom := true
		config.CustomReferenceSelection = &custom
	}
	if err := validateDramaShotReferenceSlotInput("video", config); err != nil {
		return DramaShotGroupReferences{}, err
	}
	if err := lockDramaShotReferenceSubjects(repo, shot.ProjectID, "video", config); err != nil {
		return DramaShotGroupReferences{}, err
	}
	config, issue, err := s.resolveDramaShotMediaReferences(repo, userID, shot, p, "video", config)
	if err != nil {
		return DramaShotGroupReferences{}, err
	}
	if issue != "" {
		return DramaShotGroupReferences{}, BadAuthRequest(issue)
	}
	config, err = s.normalizeDramaShotMediaConfig(repo, userID, shot.ProjectID, "video", config)
	if err != nil {
		return DramaShotGroupReferences{}, err
	}
	if err := repo.LockDramaCastImageReferences(userID, dramaShotMediaReferenceIDs(config)); err != nil {
		return DramaShotGroupReferences{}, BadAuthRequest("参考图或首尾帧已变化，请重新选择")
	}
	if req.Mode == "reference_to_video" && req.References.Prompt != nil {
		// Store local ordinals as resource identities before a later edit can reorder the slots.
		config = remapDramaShotReferencePrompt(config, nil, config.ReferenceResourceIDs)
	}
	return req.References.withResolvedConfig(config), nil
}

func (refs *DramaShotGroupReferences) retainUnsuppliedFrames(previous DramaShotGroupReferences) {
	for _, frame := range []struct {
		saved *string
		next  **string
	}{{previous.FirstFrameResourceID, &refs.FirstFrameResourceID}, {previous.LastFrameResourceID, &refs.LastFrameResourceID}} {
		if *frame.next != nil || frame.saved == nil {
			continue
		}
		*frame.next = frame.saved
		if name := previous.ReferenceNames[*frame.saved]; name != "" {
			if refs.ReferenceNames == nil {
				refs.ReferenceNames = make(map[string]string, 2)
			}
			refs.ReferenceNames[*frame.saved] = name
		}
		if subject := previous.ReferenceSubjects[*frame.saved]; subject != "" {
			if refs.ReferenceSubjects == nil {
				refs.ReferenceSubjects = make(map[string]string, 2)
			}
			refs.ReferenceSubjects[*frame.saved] = subject
		}
	}
}
