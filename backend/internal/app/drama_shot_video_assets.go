package app

import (
	"errors"
	"fmt"
	"strings"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"
)

// 单镜正文可手工编写；发送时独立读取资产，避免保存的正文固化外观与声线。
func (s *Service) dramaShotVideoAssetInstructions(repo *repository.Repository, userID string, shot model.DramaShot, config DramaShotMediaConfig) (string, []any, error) {
	return s.dramaVideoAssetInstructions(repo, userID, []model.DramaShot{shot}, config)
}

func (s *Service) dramaVideoAssetInstructions(repo *repository.Repository, userID string, shots []model.DramaShot, config DramaShotMediaConfig) (string, []any, error) {
	casts, err := repo.DramaCasts(shots[0].ProjectID)
	if err != nil {
		return "", nil, err
	}
	byID := make(map[string]model.DramaCast, len(casts))
	byResource := map[string][]string{}
	for _, cast := range casts {
		byID[cast.ID] = cast
		if cast.ImageResourceID != "" {
			byResource[cast.ImageResourceID] = append(byResource[cast.ImageResourceID], cast.ID)
		}
	}
	ids := []string{}
	seen := map[string]bool{}
	include := func(id string) {
		if _, ok := byID[id]; ok && !seen[id] {
			seen[id] = true
			ids = append(ids, id)
		}
	}
	for _, draft := range buildDramaSegmentDrafts(DramaSettings{}, dramaBibleMeta{}, shots, byID, nil) {
		for _, reference := range draft.view.Request.References {
			include(reference.CastID)
		}
	}
	// 画外说话人也要带声线；同一角色已有造型时沿用造型的身份与本体声线。
	index := production.NewCastIndex()
	for _, cast := range casts {
		if cast.Kind == "character" && cast.ParentID == "" {
			index.Add(cast.ID, append([]string{cast.Name}, decodeStringList(cast.AliasesJSON)...)...)
		}
	}
	var speakers []string
	seenSpeakers := map[string]bool{}
	for _, shot := range shots {
		if strings.TrimSpace(shot.Dialogue) == "" || production.IsNarrator(shot.Speaker) {
			continue
		}
		speakerID, _ := index.Lookup(shot.Speaker)
		if speakerID == "" || seenSpeakers[speakerID] {
			continue
		}
		seenSpeakers[speakerID] = true
		speakers = append(speakers, speakerID)
		found := false
		for _, id := range ids {
			if id == speakerID || byID[id].ParentID == speakerID {
				found = true
			}
		}
		if !found {
			include(speakerID)
		}
	}
	labels := map[string][]string{}
	bind := func(resourceID, label string) {
		if resourceID == "" {
			return
		}
		subjectIDs := byResource[resourceID]
		if explicit, ok := byID[config.ReferenceSubjects[resourceID]]; ok {
			subjectIDs = []string{explicit.ID}
		}
		for _, id := range subjectIDs {
			include(id)
			labels[id] = append(labels[id], label)
		}
	}
	for i, resourceID := range config.ReferenceResourceIDs {
		bind(resourceID, fmt.Sprintf("参考图%d", i+1))
	}
	bind(config.FirstFrameResourceID, "首帧")
	bind(config.LastFrameResourceID, "尾帧")
	if len(ids) == 0 {
		return "", nil, nil
	}
	profile, profileErr := s.dramaVideoProfileFor(repo, config.Model)
	// 段模型的时长与开场模式限制不适用于单镜，只读取已解析出的能力。
	if profileErr != nil && profile.video == nil {
		return "", nil, profileErr
	}
	generateAudio := config.GenerateAudio && profile.shotAudioSupported
	audios := []any{}
	audioLabels := map[string]string{}
	if generateAudio && config.Operation == "reference_to_video" && len(config.ReferenceResourceIDs) > 0 && profile.MaxAudios > 0 {
		sampleLabels := map[string]string{}
		var totalAudioMs int64
		for _, speakerID := range speakers {
			cast := byID[speakerID]
			if cast.VoiceSampleResourceID == "" {
				continue
			}
			if label := sampleLabels[cast.VoiceSampleResourceID]; label != "" {
				audioLabels[speakerID] = label
				continue
			}
			if len(audios) >= profile.MaxAudios {
				continue
			}
			resource, resourceErr := repo.ResourceForUser(userID, cast.VoiceSampleResourceID)
			if resourceErr != nil && !errors.Is(resourceErr, gorm.ErrRecordNotFound) {
				return "", nil, resourceErr
			}
			if resourceErr == nil && resource.Kind == "audio" && resource.Status == model.ResourceStatusReady && addReferenceDuration(&totalAudioMs, resource.DurationMs, profile.MaxTotalAudioDuration) {
				label := fmt.Sprintf("参考音频%d", len(audios)+1)
				audioLabels[speakerID], sampleLabels[resource.ID] = label, label
				audios = append(audios, map[string]any{"id": label, "name": label, "type": resource.MimeType, "mimeType": resource.MimeType, "storageKey": "resource:" + resource.ID, "bytes": resource.Size, "durationMs": resource.DurationMs})
			}
		}
	}
	lines := []string{"【本次最新资产设定】", "以下设定在生成时读取，覆盖正文中冲突的固定外观与声线；剧情、动作、台词与运镜仍按正文。实际附带的图片优先约束对应资产的外观与空间，文字补充其余细节。"}
	for _, id := range ids {
		cast := byID[id]
		reference := dramaShotSubjectReference(cast, byID)
		line := reference.Name
		if len(labels[id]) > 0 {
			line = strings.Join(labels[id], "、") + "对应" + reference.Name + "，外观与空间以所附图片为准"
		}
		if reference.Detail != "" {
			line += "；最新外观设定：" + reference.Detail
		}
		lines = append(lines, line+"。")
		if cast.Kind == "character" && reference.Voice != "" {
			lines = append(lines, reference.Name+"的最新固定声线："+reference.Voice+"。")
		}
	}
	if !generateAudio {
		lines = append(lines, "本次不生成声音，不生成对白音轨与音效；上面的声线只记录资产设定，不要求本次发声。")
	} else if len(audioLabels) > 0 {
		for _, speakerID := range speakers {
			if label := audioLabels[speakerID]; label != "" {
				lines = append(lines, label+"对应"+byID[speakerID].Name+"的声音；该角色音色以随请求附带的声音样本为准，正文只控制本镜情绪、语速、停顿与表演，不新增台词。")
			}
		}
	} else {
		lines = append(lines, "本次未附带声音样本，角色音色按最新固定声线文字设定，情绪、语速与停顿按本镜正文；不新增台词。")
	}
	return strings.Join(lines, "\n"), audios, nil
}
