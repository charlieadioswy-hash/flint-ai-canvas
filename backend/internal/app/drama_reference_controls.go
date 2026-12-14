package app

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"
)

// 置顶和插入引用按资产身份一次性更新编号、正文和参考顺序。被挤出配额的编号改用资产名。
func (s *Service) editPipelineReference(project *model.Project, p *model.DramaProduction, episode model.DramaEpisode, shots []model.DramaShot, rows []model.DramaSegment, current model.DramaSegment, req UpdateDramaSegmentRequest) error {
	casts, err := s.repo.DramaCasts(project.ID)
	if err != nil {
		return err
	}
	byID := map[string]model.DramaCast{}
	for _, cast := range casts {
		byID[cast.ID] = cast
	}
	settings, meta := dramaEpisodeStyleSettings(parseDramaSettings(p.SettingsJSON), parseDramaBibleMeta(p.BibleJSON), episode)
	getDraft := func(row model.DramaSegment) dramaSegmentDraft {
		for _, draft := range buildDramaSegmentDrafts(settings, meta, shots, byID, []model.DramaSegment{row}) {
			if draft.view.Index == row.SegmentIndex {
				draft.passthrough = episode.Passthrough
				return draft
			}
		}
		return dramaSegmentDraft{}
	}
	original := getDraft(current)
	before := original.view.Request.References
	next := current
	key := req.PrioritizeReference
	fields := map[string]any{}
	if req.MentionReference != "" {
		key = req.MentionReference
	}
	order, ids := []string{}, []string{}
	for _, ref := range before {
		order = append(order, dramaReferenceMediaID(ref))
		if ref.CastID != "" {
			ids = append(ids, ref.CastID)
		}
	}
	if !slices.Contains(order, key) {
		castID, isCast := strings.CutPrefix(req.MentionReference, "cast:")
		if !isCast {
			return BadAuthRequest("请选择本段已关联的资产或作品设定")
		}
		if _, ok := byID[castID]; !ok {
			return BadAuthRequest("参考设定不存在")
		}
		if len(order) >= dramaMaxLinkedAssets {
			return BadAuthRequest("本段已关联 30 个资产")
		}
		next.ReferenceCastIDsJSON = encodeStringList(append(ids, castID))
		fields["reference_cast_ids_json"] = next.ReferenceCastIDsJSON
		next.ReferenceOrderJSON = encodeStringList(append(order, key))
		fields["reference_order_json"] = next.ReferenceOrderJSON
	}
	if req.PrioritizeReference != "" {
		next.ReferenceOrderJSON = encodeStringList(append([]string{key}, slices.DeleteFunc(order, func(id string) bool { return id == key })...))
		fields["reference_order_json"] = next.ReferenceOrderJSON
	}
	draft := getDraft(next)
	var previous *model.DramaSegment
	for i := range rows {
		if i > 0 && rows[i].ID == current.ID && (rows[i-1].VideoStatus != "" || rows[i-1].VideoResourceID != "") {
			previous = &rows[i-1]
			break
		}
	}
	// 正文仍是旧编号，先只解析新附件布局，再按资源身份改写正文。
	prepare := dramaSegmentPreparation{videoProfile: s.dramaVideoProfile, resource: s.repo.Resource, referencesOnly: true}
	preview, _, _, err := prepare.prepare(settings, draft, next, previous, byID)
	if err != nil {
		return BadAuthRequest(err.Error())
	}
	labels := map[string]string{}
	sent := map[string]bool{}
	for _, ref := range preview.References {
		id := dramaReferenceMediaID(ref)
		sent[id] = ref.Sent
		if ref.Sent && !preview.ReferenceAttachmentsOnly {
			labels[id] = ref.Label
		} else {
			labels[id] = dramaSegmentReferenceText(ref.Name)
		}
	}
	body := firstNonEmpty(current.VideoPromptOverride, current.VideoPrompt)
	currentLabels := dramaSegmentPromptLabels(before)
	authored := currentLabels
	if req.ReferencePrompt != nil {
		body = strings.TrimSpace(*req.ReferencePrompt)
	} else {
		authored = dramaSegmentAuthoredLabels(current, body, currentLabels, strings.TrimSpace(current.VideoPromptOverride) != "")
	}
	if len(production.UnknownReferenceTokens(body, len(authored))) != 0 {
		return BadAuthRequest("请先修正正文中的无效参考编号")
	}
	replacements := map[string]string{}
	for _, ref := range authored {
		replacements[ref.Label] = firstNonEmpty(labels[ref.Identity], dramaSegmentReferenceText(ref.Name))
	}
	body = production.RewriteReferenceTokens(body, replacements)
	if dramaSegmentCastToken.MatchString(body) {
		// 编辑器提交的是主体标记。仅把被置顶挤出的附图和原稿中未选作附件的主体改成文字。
		textOnly := map[string]string{}
		if req.PrioritizeReference != "" {
			prior, _, _, err := prepare.prepare(settings, original, current, previous, byID)
			if err != nil {
				return BadAuthRequest(err.Error())
			}
			for _, ref := range prior.References {
				if ref.CastID != "" && ref.Sent && !sent[dramaReferenceMediaID(ref)] {
					textOnly[ref.CastID] = ref.Name
				}
			}
		}
		if strings.TrimSpace(current.VideoPromptOverride) == "" {
			generated := dramaSegmentEditorViewPrompt(current, strings.TrimSpace(current.VideoPrompt), before, false)
			for _, ref := range dramaSegmentPromptSubjects(byID, generated) {
				if _, selected := sent[dramaReferenceMediaID(ref)]; !selected {
					textOnly[ref.CastID] = ref.Name
				}
			}
		}
		body = dramaSegmentTextOnlyMentions(body, textOnly)
	}
	if req.MentionReference != "" {
		body = strings.TrimSpace(body + " " + labels[key])
	}
	if utf8.RuneCountInString(body) > dramaMaxSegmentPromptRunes {
		return BadAuthRequest("段提示词过长")
	}
	if body != "" {
		fields["video_prompt_override"] = body
		if current.PromptStatus != model.DramaPromptConflict && current.PromptStatus != model.DramaPromptReview {
			fields["prompt_status"], fields["prompt_error"] = model.DramaMediaReady, ""
		}
	}
	if err := captureDramaSegmentEditLabels(current, currentLabels, draft.view.Request.References, fields); err != nil {
		return err
	}
	if err := s.repo.SaveDramaSegmentEdits(current, fields); err != nil {
		if errors.Is(err, repository.ErrDramaSegmentEditConflict) {
			return NewAppError(409, "本段已被更新，请刷新后再保存")
		}
		return err
	}
	s.wakeDramaScheduler()
	return nil
}

// 详情页按类型提交顺序。未编辑的类型保留置顶位置；空列表则移除该类全部选择。
func reorderDramaSegmentReferences(raw string, castIDs, imageIDs []string) string {
	order := decodeStringList(raw)
	reorder := func(prefix string, ids []string) {
		if ids == nil {
			return
		}
		next := make([]string, 0, len(order))
		n := 0
		for _, key := range order {
			id, sameKind := strings.CutPrefix(key, prefix)
			if !sameKind {
				next = append(next, key)
			} else if slices.Contains(ids, id) {
				next = append(next, prefix+ids[n])
				n++
			}
		}
		for _, id := range ids[n:] {
			next = append(next, prefix+id)
		}
		order = next
	}
	reorder("cast:", castIDs)
	reorder("resource:", imageIDs)
	if len(order) == 0 {
		return ""
	}
	return encodeStringList(order)
}

// remapDramaSegmentPromptReferences 按设定/资源身份保持手写正文的引用对象，不按名称或旧序号猜测。
// 移除正文仍使用的引用必须先修改正文，避免旧编号静默指向另一张图。
func remapDramaSegmentPromptReferences(prompt string, before, after []DramaSegmentReference) (string, error) {
	if unknown := production.UnknownReferenceTokens(prompt, len(before)); len(unknown) > 0 {
		return "", BadAuthRequest("手写提示词含无效引用 " + strings.Join(unknown, "、") + "，请先修改正文再调整参考资产")
	}
	identity := func(reference DramaSegmentReference) string {
		if reference.CastID != "" {
			return "cast:" + reference.CastID
		}
		return "resource:" + reference.ResourceID
	}
	labels := map[string]string{}
	for _, reference := range after {
		labels[identity(reference)] = reference.Label
	}
	replacements := map[string]string{}
	for _, reference := range before {
		if label, exists := labels[identity(reference)]; exists {
			replacements[reference.Label] = label
		} else {
			// 用一次替换判断真实令牌，参考图1 不应误匹配参考图10。
			if production.RewriteReferenceTokens(prompt, map[string]string{reference.Label: ""}) != production.RewriteReferenceTokens(prompt, nil) {
				return "", BadAuthRequest(fmt.Sprintf("手写提示词仍引用 %s（%s），请先修改正文中的该引用，再移除此资产", reference.Label, reference.Name))
			}
		}
	}
	return production.RewriteReferenceTokens(prompt, replacements), nil
}

// 外部参考只接受当前用户已经入库的图片，不能直接把浏览器 URL 带入生成任务。
func (s *Service) dramaReferenceImages(userID string, images []model.DramaReferenceImage) ([]model.DramaReferenceImage, error) {
	if len(images) > dramaMaxReferenceLimit {
		return nil, BadAuthRequest(fmt.Sprintf("每段最多添加 %d 张图片", dramaMaxReferenceLimit))
	}
	result := []model.DramaReferenceImage{}
	seen := map[string]bool{}
	for _, image := range images {
		id := strings.TrimSpace(image.ResourceID)
		if id == "" {
			return nil, BadAuthRequest("请选择已上传的图片")
		}
		resource, err := s.repo.ResourceForUser(userID, id)
		if err != nil {
			return nil, err
		}
		if resource.Kind != "image" || resource.Status != model.ResourceStatusReady {
			return nil, BadAuthRequest("参考图片未就绪")
		}
		if seen[id] {
			continue
		}
		seen[id] = true
		result = append(result, model.DramaReferenceImage{ResourceID: id, Name: truncateRunes(firstNonEmpty(strings.TrimSpace(image.Name), "自定义参考图"), 120)})
	}
	return result, nil
}

func (s *Service) dramaSegmentAudioIDs(repo *repository.Repository, projectID, episodeID string, index int, ids []string) ([]string, error) {
	ids, err := dramaSegmentReferenceIDs(repo, projectID, ids)
	if err != nil {
		return nil, err
	}
	for _, id := range ids {
		cast, err := repo.DramaCast(projectID, id)
		if err != nil {
			return nil, err
		}
		if cast.Kind != "character" || cast.ParentID != "" || cast.VoiceSampleResourceID == "" {
			return nil, BadAuthRequest("请选择已绑定音频的角色本体")
		}
	}
	if len(ids) == 0 {
		return ids, nil
	}
	productionRow, err := repo.DramaProduction(projectID)
	if err != nil {
		return nil, err
	}
	rows, err := repo.DramaSegments(episodeID)
	if err != nil {
		return nil, err
	}
	episode, err := repo.DramaEpisode(projectID, episodeID)
	if err != nil {
		return nil, err
	}
	settings := dramaEpisodeSettings(parseDramaSettings(productionRow.SettingsJSON), *episode)
	for _, row := range rows {
		if row.SegmentIndex != index {
			continue
		}
		profile, err := s.dramaVideoProfile(segmentVideoChoice(row, settings.Models.Video))
		if err != nil {
			return nil, err
		}
		if len(ids) > profile.MaxAudios {
			return nil, BadAuthRequest(fmt.Sprintf("当前视频模型最多支持 %d 个参考音色", profile.MaxAudios))
		}
		return ids, nil
	}
	return nil, BadAuthRequest("剧情段不存在")
}
