package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"
)

type DramaCastImageOptions struct {
	Model               DramaModelChoice     `json:"model"`
	Ratio               string               `json:"ratio"`
	Resolution          string               `json:"resolution"`
	SubjectReferenceIDs []string             `json:"subjectReferenceIds"`
	StyleReferenceIDs   []string             `json:"styleReferenceIds"`
	StyleDraft          *DramaCastStyleDraft `json:"styleDraft,omitempty"`
}

// 关闭独立画风后只保留编辑草稿，生成和独立视图只读取生效字段。
type DramaCastStyleDraft struct {
	ImagePrompt       string   `json:"imagePrompt"`
	ImageStyleID      string   `json:"imageStyleId"`
	ImageStyleName    string   `json:"imageStyleName"`
	ImageStylePrompt  string   `json:"imageStylePrompt"`
	StyleReferenceIDs []string `json:"styleReferenceIds"`
}

func (draft *DramaCastStyleDraft) validate() error {
	_, err := applyDramaCastImageFields(&model.DramaCast{}, &draft.ImagePrompt, &draft.ImageStyleID, &draft.ImageStyleName, &draft.ImageStylePrompt)
	return err
}

// 新建表单只有画风和提示词，图片引用只能在已有资产的设置中添加。
func setNewDramaCastStyleDraft(cast *model.DramaCast, draft *DramaCastStyleDraft) error {
	if draft == nil {
		return nil
	}
	if len(draft.StyleReferenceIDs) != 0 || cast.ImagePrompt != "" || dramaCastHasImageStyle(*cast) {
		return BadAuthRequest("新建资产的画风草稿不能包含参考图或与生效的风格同时提交")
	}
	if err := draft.validate(); err != nil {
		return err
	}
	draft.StyleReferenceIDs = []string{}
	raw, err := json.Marshal(DramaCastImageOptions{StyleDraft: draft})
	if err != nil {
		return err
	}
	cast.ImageOptionsJSON = string(raw)
	return nil
}

func (options DramaCastImageOptions) lockReferences(repo *repository.Repository, userID string) error {
	ids := slices.Concat(options.SubjectReferenceIDs, options.StyleReferenceIDs)
	if draft := options.StyleDraft; draft != nil {
		if err := draft.validate(); err != nil {
			return err
		}
		if len(draft.StyleReferenceIDs) > 8 {
			return BadAuthRequest("风格参考最多 8 张")
		}
		ids = append(ids, draft.StyleReferenceIDs...)
	}
	if err := repo.LockDramaCastImageReferences(userID, ids); err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return BadAuthRequest("参考图片已变化或无权使用，请重新选择")
		}
		return err
	}
	// 草稿不进入生成计划，单独校验，不能占用生效参考图的名额。
	if draft := options.StyleDraft; draft != nil {
		_, err := dramaCastReferenceImages(repo, userID, draft.StyleReferenceIDs)
		return err
	}
	return nil
}

type UpdateDramaCastImageOptionsRequest struct {
	EpisodeID            string                `json:"episodeId,omitempty"`
	ExpectedRevision     *int64                `json:"expectedRevision"`
	ExpectedCastRevision *int64                `json:"expectedCastRevision"`
	Options              DramaCastImageOptions `json:"options"`
}

func dramaCastContextSettings(repo *repository.Repository, p *model.DramaProduction, episodeID string) (DramaSettings, error) {
	settings := parseDramaSettings(p.SettingsJSON)
	if episodeID == "" {
		return settings, nil
	}
	episode, err := repo.DramaEpisode(p.ProjectID, episodeID)
	if err != nil {
		return DramaSettings{}, dramaLookupError(err)
	}
	return dramaEpisodeSettings(settings, *episode), nil
}

type dramaCastImagePlan struct {
	Choice    DramaModelChoice
	Ratio     string
	Request   dramaImageRequest
	Intent    ModelRequestIntent
	Options   DramaCastImageOptions
	Resources []model.Resource
}

func storedDramaCastImageOptions(value string) (DramaCastImageOptions, error) {
	options := DramaCastImageOptions{}
	if value != "" {
		if err := json.Unmarshal([]byte(value), &options); err != nil {
			return options, BadAuthRequest("资产图片配置损坏，请重新保存配置")
		}
	}
	return options, nil
}

func parseDramaCastImageOptions(value string) (DramaCastImageOptions, error) {
	options, err := storedDramaCastImageOptions(value)
	options.StyleDraft = nil
	return options, err
}

func (options DramaCastImageOptions) activeReferenceImages(repo *repository.Repository, userID string) ([]model.Resource, error) {
	ids := slices.Concat(options.SubjectReferenceIDs, options.StyleReferenceIDs)
	if len(ids) > 8 {
		return nil, BadAuthRequest("主体和风格参考合计最多 8 张")
	}
	return dramaCastReferenceImages(repo, userID, ids)
}

func dramaCastReferenceImages(repo *repository.Repository, userID string, ids []string) ([]model.Resource, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	seen := map[string]bool{}
	for _, id := range ids {
		if strings.TrimSpace(id) == "" || seen[id] {
			return nil, BadAuthRequest("参考图片不能为空或重复")
		}
		seen[id] = true
	}
	resources, err := repo.ResourcesForUserIDs(userID, ids)
	if err != nil {
		return nil, err
	}
	if len(resources) != len(ids) {
		return nil, BadAuthRequest("参考图片不存在或无权使用")
	}
	byID := make(map[string]model.Resource, len(resources))
	for _, resource := range resources {
		if resource.Status != model.ResourceStatusReady || resource.Kind != "image" || !strings.HasPrefix(resource.MimeType, "image/") {
			return nil, BadAuthRequest("参考图片尚未就绪或不是图片")
		}
		byID[resource.ID] = resource
	}
	// 数据库没有约定返回顺序，提示词编号按用户选择顺序绑定。
	for i, id := range ids {
		resources[i] = byID[id]
	}
	return resources, nil
}

// 保存、单图/补图预检与 worker 共用相同的有效参数和参考顺序。
func (s *Service) dramaCastImagePlanFor(repo *repository.Repository, userID string, settings DramaSettings, cast model.DramaCast) (dramaCastImagePlan, error) {
	opts, err := parseDramaCastImageOptions(cast.ImageOptionsJSON)
	plan := dramaCastImagePlan{Options: opts}
	if err != nil {
		return plan, err
	}
	if opts.Model.LogicalModelID != "" && (opts.Model.ChannelID != "" || opts.Model.ModelKey != "") || opts.Model.LogicalModelID == "" && (opts.Model.ChannelID == "") != (opts.Model.ModelKey == "") {
		return plan, BadAuthRequest("请选择完整且唯一的资产图片模型")
	}
	plan.Choice = opts.Model
	if plan.Choice.Empty() {
		plan.Choice = settings.Models.imageFor(cast.Kind)
	}
	plan.Ratio = opts.Ratio
	if plan.Ratio == "" {
		plan.Ratio = production.AssetImageRatio
		if cast.Kind == "character" {
			plan.Ratio = settings.Assets.CharacterRatio
		}
	}
	if !slices.Contains(dramaAssetRatios, plan.Ratio) {
		return plan, BadAuthRequest("资产图片画幅无效")
	}
	tier := opts.Resolution
	if tier == "" {
		tier = settings.Assets.ResolutionFor(cast.Kind)
	}
	if tier != "" && !slices.Contains(DramaImageTiers, tier) {
		return plan, BadAuthRequest("资产图片分辨率无效")
	}
	plan.Request = s.dramaImageRequestFor(plan.Choice, plan.Ratio, tier)
	if plan.Request.Issue != "" {
		return plan, BadAuthRequest(plan.Request.Issue)
	}
	plan.Resources, err = opts.activeReferenceImages(repo, userID)
	if err != nil {
		return plan, err
	}
	count := len(plan.Resources)
	if cast.ParentID != "" {
		count++
	}
	operation := "text_to_image"
	if count > 0 {
		operation = "image_to_image"
	}
	options := map[string]any{}
	plan.Request.apply(options)
	plan.Intent = ModelRequestIntent{Capability: "image", Operation: operation, Options: options, Inputs: map[string]int{"image": count}}
	if spec, _, ok := s.dramaImageSpec(plan.Choice); ok {
		if match := MatchCapability(spec, plan.Intent); !match.Matched {
			return plan, BadAuthRequest("资产图片配置与模型能力不匹配：" + strings.Join(match.Reasons, "；"))
		}
	}
	return plan, nil
}

func (s *Service) UpdateDramaCastImageOptions(userID, projectID, castID string, req UpdateDramaCastImageOptionsRequest) (model.DramaCast, error) {
	if _, _, err := s.dramaForUser(userID, projectID); err != nil {
		return model.DramaCast{}, err
	}
	if req.ExpectedRevision == nil || req.ExpectedCastRevision == nil {
		return model.DramaCast{}, BadAuthRequest("请提供当前作品和资产版本")
	}
	options := req.Options
	options.Ratio = strings.TrimSpace(options.Ratio)
	options.Resolution = strings.ToLower(strings.TrimSpace(options.Resolution))
	encoded, _ := json.Marshal(options)
	if err := s.withDramaTextEdit(projectID, req.ExpectedRevision, false, func(tx *repository.Repository) error {
		p, err := tx.DramaProduction(projectID)
		if err != nil {
			return err
		}
		cast, err := tx.DramaCast(projectID, castID)
		if err != nil {
			return dramaLookupError(err)
		}
		if cast.Revision != *req.ExpectedCastRevision {
			return dramaGuideConflict("资产配置已改变，请刷新后重新编辑")
		}
		if mediaBusyStatus(cast.ImageStatus) {
			return dramaGuideConflict("资产图片正在生成或排队，请完成后再改配置")
		}
		jobs, err := tx.DramaJobsByStatus(projectID, model.DramaJobQueued, model.DramaJobRunning)
		if err != nil {
			return err
		}
		for _, job := range jobs {
			if job.Kind == model.DramaJobCastImage && job.CastID == castID {
				return dramaGuideConflict("资产图片任务正在进行，请完成后再改配置")
			}
		}
		if err := options.lockReferences(tx, userID); err != nil {
			return err
		}
		cast.ImageOptionsJSON = string(encoded)
		settings, err := dramaCastContextSettings(tx, p, req.EpisodeID)
		if err != nil {
			return err
		}
		plan, err := s.dramaCastImagePlanFor(tx, userID, settings, *cast)
		if err != nil {
			return err
		}
		if s.dramaTaskHook == nil {
			if err := s.requireDramaModelOption(userID, "image", plan.Choice); err != nil {
				return err
			}
		}
		return tx.UpdateDramaCastFields(castID, map[string]any{"image_options_json": string(encoded)})
	}); err != nil {
		return model.DramaCast{}, err
	}
	cast, err := s.repo.DramaCast(projectID, castID)
	if err != nil {
		return model.DramaCast{}, err
	}
	return *cast, nil
}

func dramaCastReferenceInstructions(cast model.DramaCast) string {
	opts, err := parseDramaCastImageOptions(cast.ImageOptionsJSON)
	if err != nil {
		return ""
	}
	offset := 1
	if cast.ParentID != "" {
		offset++
	}
	lines := []string{}
	for i := range opts.SubjectReferenceIDs {
		lines = append(lines, fmt.Sprintf("参考图%d用于主体身份、外形与结构一致性，内容以本资产设定为准。", offset+i))
	}
	offset += len(opts.SubjectReferenceIDs)
	for i := range opts.StyleReferenceIDs {
		lines = append(lines, fmt.Sprintf("参考图%d仅参考画风、材质、光照与色彩，不引入图中的人物或物体。", offset+i))
	}
	return strings.Join(lines, "\n")
}
