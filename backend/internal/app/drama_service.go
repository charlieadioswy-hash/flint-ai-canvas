package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"

	"gorm.io/gorm"
)

const (
	dramaMaxChapters      = 3000
	dramaMaxChapterRunes  = 60000
	dramaMaxNovelRunes    = 6_000_000
	dramaInboxItemLimit   = 99
	dramaEpisodeJobsLimit = 40
)

// dramaCreation 是一次建档要写入的全部行：项目、原著章节、制作控制面与按章分集时直接建好的集。
type dramaCreation struct {
	project    model.Project
	chapters   []model.ProjectUnit
	production model.DramaProduction
	episodes   []model.DramaEpisode
}

// prepareDramaCreation 校验创建请求并组装要写入的行；新建作品与重存草稿共用这一份校验。
func (s *Service) prepareDramaCreation(userID string, projectID string, req CreateDramaRequest) (*dramaCreation, error) {
	brief := strings.TrimSpace(req.Brief)
	if req.Guided {
		req.Start, req.Settings.MediaMode = false, DramaMediaManual
		req.SelectedChapters = nil
		if utf8.RuneCountInString(brief) > 20000 {
			return nil, BadAuthRequest("创作简述不能超过 2 万字")
		}
	}
	if req.Draft != nil {
		req.SelectedChapters = nil
	}
	name := strings.TrimSpace(req.Name)
	if name == "" {
		return nil, BadAuthRequest("作品名称不能为空")
	}
	if utf8.RuneCountInString(name) > 80 {
		return nil, BadAuthRequest("作品名称不能超过 80 字")
	}
	if (len(req.Chapters) == 0 && (!req.Guided || brief == "")) || len(req.Chapters) > dramaMaxChapters {
		return nil, BadAuthRequest("章节数量必须在 1 到 3000 之间")
	}
	if req.BudgetMicrocredits < 0 {
		return nil, BadAuthRequest("预算不能为负数")
	}
	if req.Settings.MediaMode == "" {
		// 新作品默认先只跑文本：先看剧情、分镜与资产，确认后再花钱生图。
		req.Settings.MediaMode = DramaMediaManual
	}
	if req.Settings.SoundMode == "" {
		req.Settings.SoundMode = production.SoundOnSet
	}
	if req.Settings.VideoContinuity == "" {
		req.Settings.VideoContinuity = DramaContinuityScene
	}
	format := production.NormalizeSourceFormat(req.SourceFormat)
	// 分集方式随设置保存；请求顶层的 episodeMode 只在设置里没写时使用。
	if req.Settings.EpisodeMode == "" {
		req.Settings.EpisodeMode = firstNonEmpty(req.EpisodeMode, DramaEpisodeModeAuto)
	}
	// 剧本与分镜本身就是按集写好的，总是每章一集。
	if format != production.SourceNovel {
		req.Settings.EpisodeMode, req.Settings.ChaptersPerEpisode = DramaEpisodeModeChapter, 1
	}
	if err := req.Settings.validateBatchOptions(); err != nil {
		return nil, err
	}
	if err := req.Settings.Storyboard.ValidateDirector(); err != nil {
		return nil, BadAuthRequest(err.Error())
	}
	if err := req.Settings.validateDramaType(); err != nil {
		return nil, err
	}
	if err := req.Settings.ValidateStylePrompt(); err != nil {
		return nil, BadAuthRequest(err.Error())
	}
	settings := req.Settings.normalized()
	if err := normalizeDramaStyleSelection(&settings); err != nil {
		return nil, err
	}
	passthrough := format == production.SourceStoryboard && settings.Passthrough
	if settings.NovelDialogueMode != production.NovelDialogueVerbatim && settings.NovelDialogueMode != production.NovelDialogueAdapted {
		return nil, BadAuthRequest("小说对白模式仅支持原文摘句或有出处的口语化改编")
	}
	if err := settings.TextThinking.validate(); err != nil {
		return nil, err
	}
	if !production.ValidAspectRatio(settings.AspectRatio) {
		return nil, BadAuthRequest("不支持的画幅：" + settings.AspectRatio)
	}
	if problem := production.ValidateAssetPrompts(settings.Assets); problem != "" {
		return nil, BadAuthRequest(problem)
	}
	if err := s.validateDramaSkills(userID, settings); err != nil {
		return nil, err
	}
	if err := s.validateDramaModelOverrides(userID, settings.Models); err != nil {
		return nil, err
	}
	models, err := s.resolveDramaModels(userID, settings)
	if err != nil {
		return nil, err
	}
	settings.Models = models
	if err := s.validateDramaImageSettings(models, settings.Assets); err != nil {
		return nil, err
	}
	if err := s.validateDramaVideoSettings(settings); err != nil {
		return nil, err
	}
	if req.Start {
		if missing := missingDramaCapabilities(models); len(missing) > 0 {
			return nil, BadAuthRequest("还没有可用的" + strings.Join(missing, "、") + "模型，请联系管理员开通后再开始制作")
		}
	}
	selected, err := dramaSelectedChapters(req.SelectedChapters, len(req.Chapters))
	if err != nil {
		return nil, err
	}
	// 按章分集时建档即写好各集；交给模型分集时由调度循环分批规划。
	perChapter := settings.EpisodeMode == DramaEpisodeModeChapter
	now := time.Now()
	reference, err := dramaSourceReferenceUnit(projectID, req.ReferenceText, now)
	if err != nil {
		return nil, err
	}
	project := model.Project{ID: projectID, UserID: userID, Name: name, Type: "short-drama", AspectRatio: settings.AspectRatio, SourceType: format, Status: model.ProjectStatusActive, Revision: 1, CreatedAt: now, UpdatedAt: now}
	chapters := make([]model.ProjectUnit, 0, len(req.Chapters))
	produced := make([]model.ProjectUnit, 0, len(req.Chapters))
	totalRunes, producedRunes := 0, 0
	for index, input := range req.Chapters {
		text := strings.TrimSpace(strings.ReplaceAll(input.Text, "\r\n", "\n"))
		runes := utf8.RuneCountInString(text)
		if runes > dramaMaxChapterRunes {
			return nil, BadAuthRequest("单章不能超过 6 万字，请检查章节拆分")
		}
		// 剧本提示词每章最多读取这么多字，超出会被截断而丢台词，所以无论哪种分集方式都直接拒绝。
		// 预留章节暂不改编，加入制作时再检查。
		if passthrough {
			if _, err := production.ParsePassthroughStoryboard(text); err != nil {
				return nil, BadAuthRequest(fmt.Sprintf("第 %d 集：%s", index+1, err))
			}
		} else if selected[index] && runes > production.ScriptSourceChapterRunes {
			label := "章"
			if perChapter && settings.ChaptersPerEpisode == 1 {
				label = "集"
			}
			return nil, BadAuthRequest(fmt.Sprintf("第 %d %s原文 %d 字，单章不超过 %d 字，请在章节标题处拆开", index+1, label, runes, production.ScriptSourceChapterRunes))
		}
		totalRunes += runes
		title := strings.TrimSpace(input.Title)
		if title == "" {
			title = "第 " + itoa(index+1) + " 章"
		}
		status := model.ProjectUnitStatusReserved
		if selected[index] {
			status = model.ProjectUnitStatusReady
		}
		chapter := model.ProjectUnit{ID: newID(), ProjectID: project.ID, Kind: model.ProjectUnitKindChapter, Title: truncateRunes(title, 200), SourceText: text, WordCount: runes, Status: status, Position: index, CreatedAt: now, UpdatedAt: now}
		chapters = append(chapters, chapter)
		if selected[index] {
			produced = append(produced, chapter)
			producedRunes += runes
		}
	}
	if (totalRunes == 0 || producedRunes == 0) && !(req.Guided && len(req.Chapters) == 0 && brief != "") {
		return nil, BadAuthRequest("原文为空")
	}
	if totalRunes > dramaMaxNovelRunes {
		return nil, BadAuthRequest("原文不能超过 600 万字")
	}
	status := model.DramaStatusDraft
	if req.Start {
		status = model.DramaStatusRunning
	}
	productionRow := model.DramaProduction{ProjectID: project.ID, UserID: userID, Status: status, Stage: model.DramaStageBible, SettingsJSON: encodeDramaSettings(settings), BudgetMicrocredits: req.BudgetMicrocredits, Revision: 1, CreatedAt: now, UpdatedAt: now}
	if passthrough {
		productionRow.Stage = model.DramaStageProduce
	}
	productionRow.InitialSettingsJSON = productionRow.SettingsJSON
	if req.Guided {
		productionRow.GuideStep, productionRow.CreativeBrief = model.DramaGuideConfiguring, brief
	}
	var episodes []model.DramaEpisode
	if perChapter {
		// 引导目录等待用户逐集开工；传统自动制作仍按窗口依次写剧本。
		productionRow.PlanCursor, productionRow.PlanDone = len(produced), true
		stage := model.DramaEpisodeQueued
		if req.Guided {
			stage = model.DramaEpisodeDraft
		}
		episodes, err = groupDramaChapterEpisodesForStage(project.ID, 1, produced, settings.ChaptersPerEpisode, format, now, stage)
		if err != nil {
			return nil, err
		}
		initializeDramaEpisodeSettings(episodes, productionRow.InitialSettingsJSON)
		for i := range episodes {
			episodes[i].Passthrough = passthrough
		}
	}
	draftJSON := ""
	if !req.Start && req.Draft != nil {
		form := *req.Draft
		form.SourceText = strings.TrimSpace(form.SourceText)
		if utf8.RuneCountInString(form.SourceText) > dramaMaxNovelRunes*2 {
			return nil, BadAuthRequest("草稿原文过长")
		}
		form.StyleID = truncateRunes(strings.TrimSpace(form.StyleID), 80)
		encoded, err := json.Marshal(form)
		if err != nil {
			return nil, err
		}
		draftJSON = string(encoded)
	}
	productionRow.DraftJSON = draftJSON
	if reference != nil {
		chapters = append(chapters, *reference)
	}
	return &dramaCreation{project: project, chapters: chapters, production: productionRow, episodes: episodes}, nil
}

// CreateDrama 一次性写入项目、小说章节与制作控制面；start=true 时立即进入自动制作，否则保存为草稿。
func (s *Service) CreateDrama(userID string, req CreateDramaRequest) (DramaSummary, error) {
	creation, err := s.prepareDramaCreation(userID, newID(), req)
	if err != nil {
		return DramaSummary{}, err
	}
	if err := s.repo.CreateDramaProject(&creation.project, creation.chapters, &creation.production, creation.episodes...); err != nil {
		if errors.Is(err, repository.ErrProjectNameConflict) {
			return DramaSummary{}, dramaNameConflict()
		}
		return DramaSummary{}, err
	}
	s.wakeDramaScheduler()
	return s.DramaSummary(userID, creation.project.ID)
}

// SaveDramaDraft 用创建页的完整表单整体替换一个从未开工的草稿：名称、原文章节、选章、设置与预算；
// start=true 时替换后直接开工。已开工（状态不再是草稿或已有作业）的作品拒绝，避免覆盖已产出的内容。
func (s *Service) SaveDramaDraft(userID string, projectID string, req CreateDramaRequest) (DramaSummary, error) {
	project, productionRow, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return DramaSummary{}, err
	}
	if productionRow.Status != model.DramaStatusDraft {
		return DramaSummary{}, BadAuthRequest("作品已开始制作，不能再按草稿修改")
	}
	if productionRow.GuideStep != "" || req.Guided {
		return DramaSummary{}, BadAuthRequest("请通过短剧引导修改创作内容")
	}
	if err := preserveDramaStyleSelection(&req.Settings, parseDramaSettings(productionRow.SettingsJSON)); err != nil {
		return DramaSummary{}, err
	}
	creation, err := s.prepareDramaCreation(userID, project.ID, req)
	if err != nil {
		return DramaSummary{}, err
	}
	creation.project.CreatedAt = project.CreatedAt
	creation.production.CreatedAt = productionRow.CreatedAt
	if err := s.repo.ReplaceDramaDraft(&creation.project, creation.chapters, &creation.production, creation.episodes); err != nil {
		switch {
		case errors.Is(err, repository.ErrProjectNameConflict):
			return DramaSummary{}, dramaNameConflict()
		case errors.Is(err, repository.ErrDramaDraftStarted):
			return DramaSummary{}, BadAuthRequest("作品已开始制作，不能再按草稿修改")
		}
		return DramaSummary{}, dramaLookupError(err)
	}
	s.wakeDramaScheduler()
	return s.DramaSummary(userID, project.ID)
}

// DramaDraft 返回草稿的创建表单，供创建页回填；只有带表单的草稿可读。
func (s *Service) DramaDraft(userID string, projectID string) (DramaDraftView, error) {
	project, productionRow, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return DramaDraftView{}, err
	}
	if productionRow.Status != model.DramaStatusDraft || productionRow.DraftJSON == "" {
		return DramaDraftView{}, BadAuthRequest("这个作品没有可编辑的草稿")
	}
	var form DramaDraftForm
	if err := json.Unmarshal([]byte(productionRow.DraftJSON), &form); err != nil {
		return DramaDraftView{}, err
	}
	outline, err := s.repo.DramaChapterOutline(project.ID)
	if err != nil {
		return DramaDraftView{}, err
	}
	selected := make([]int, 0, len(outline))
	for _, chapter := range outline {
		if chapter.Status != model.ProjectUnitStatusReserved && chapter.Status != model.ProjectUnitStatusRemoved {
			selected = append(selected, chapter.Position)
		}
	}
	return DramaDraftView{
		ProjectID: project.ID, Name: project.Name, SourceFormat: production.NormalizeSourceFormat(project.SourceType),
		Settings: parseDramaSettings(productionRow.SettingsJSON), BudgetMicrocredits: productionRow.BudgetMicrocredits,
		SelectedChapters: selected, ChapterCount: len(outline), Form: form,
	}, nil
}

func dramaNameConflict() error {
	conflict := NewAppError(http.StatusConflict, "已有同名作品，请换一个名称")
	conflict.Reason = ReasonProjectNameConflict
	return conflict
}

// newDramaChapterEpisode 把一章原文直接建成一集；梗概、钩子和悬念留空，由剧本阶段按原文补写。
func newDramaChapterEpisode(projectID string, number int, chapter model.ProjectUnit, format string, now time.Time) model.DramaEpisode {
	return model.DramaEpisode{ID: newID(), ProjectID: projectID, Number: number, Title: truncateRunes(chapter.Title, 60), ChapterIDsJSON: encodeStringList([]string{chapter.ID}), SourceFormat: format, Stage: model.DramaEpisodeQueued, Revision: 1, CreatedAt: now, UpdatedAt: now}
}

// dramaSelectedChapters 校验导入时先加入制作的章节下标；为空表示全部章节。
func dramaSelectedChapters(indexes []int, total int) (map[int]bool, error) {
	selected := make(map[int]bool, total)
	if len(indexes) == 0 {
		for index := 0; index < total; index++ {
			selected[index] = true
		}
		return selected, nil
	}
	for _, index := range indexes {
		if index < 0 || index >= total {
			return nil, BadAuthRequest("选择的章节不存在，请重新选择")
		}
		selected[index] = true
	}
	return selected, nil
}

// groupDramaChapterEpisodes 按章节顺序每 perEpisode 章合成一集，编号从 startNumber 起；不相邻的章节（中间有未加入制作的章）
// 不合进同一集。合并后单集原文超过上限时拒绝，提示减少每集章数。章节只需 ID、标题、位置与字数。
func groupDramaChapterEpisodes(projectID string, startNumber int, chapters []model.ProjectUnit, perEpisode int, format string, now time.Time) ([]model.DramaEpisode, error) {
	return groupDramaChapterEpisodesForStage(projectID, startNumber, chapters, perEpisode, format, now, model.DramaEpisodeQueued)
}

func groupDramaChapterEpisodesForStage(projectID string, startNumber int, chapters []model.ProjectUnit, perEpisode int, format string, now time.Time, stage string) ([]model.DramaEpisode, error) {
	perEpisode = max(1, min(dramaMaxChaptersPerEpisode, perEpisode))
	episodes := make([]model.DramaEpisode, 0, (len(chapters)+perEpisode-1)/perEpisode)
	for start := 0; start < len(chapters); {
		end := start + 1
		for end < len(chapters) && end-start < perEpisode && chapters[end].Position == chapters[end-1].Position+1 {
			end++
		}
		episode, err := newDramaChapterGroupEpisode(projectID, startNumber+len(episodes), chapters[start:end], format, now, stage)
		if err != nil {
			return nil, err
		}
		episodes = append(episodes, episode)
		start = end
	}
	return episodes, nil
}

func newDramaChapterGroupEpisode(projectID string, number int, chapters []model.ProjectUnit, format string, now time.Time, stage string) (model.DramaEpisode, error) {
	if len(chapters) == 1 {
		episode := newDramaChapterEpisode(projectID, number, chapters[0], format, now)
		episode.Stage = stage
		return episode, nil
	}
	ids, runes := make([]string, 0, len(chapters)), 0
	for _, chapter := range chapters {
		ids = append(ids, chapter.ID)
		runes += chapter.WordCount
	}
	// 历史正文可以先补为未开工目录，长度准入留给显式生成操作。
	if stage != model.DramaEpisodeDraft && runes > dramaEpisodeSourceRunes {
		first, last := chapters[0].Position+1, chapters[len(chapters)-1].Position+1
		return model.DramaEpisode{}, BadAuthRequest(fmt.Sprintf("第 %d–%d 章合计 %d 字，每集原文不超过 %d 字，请减少每集章数", first, last, runes, dramaEpisodeSourceRunes))
	}
	title := truncateRunes(chapters[0].Title, 40) + fmt.Sprintf(" 等 %d 章", len(chapters))
	return model.DramaEpisode{ID: newID(), ProjectID: projectID, Number: number, Title: truncateRunes(title, 60), ChapterIDsJSON: encodeStringList(ids), SourceFormat: format, Stage: stage, Revision: 1, CreatedAt: now, UpdatedAt: now}, nil
}

func itoa(value int) string {
	encoded, _ := json.Marshal(value)
	return string(encoded)
}

// 不存在与不属于当前用户使用同一响应，避免把仓库错误暴露为 500 或泄露对象归属。
func dramaLookupError(err error) error {
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return NewAppError(http.StatusNotFound, "短剧作品或素材不存在")
	}
	return err
}

func (s *Service) dramaForUser(userID string, projectID string) (*model.Project, *model.DramaProduction, error) {
	project, err := s.repo.ProjectForUser(userID, strings.TrimSpace(projectID))
	if err != nil {
		return nil, nil, dramaLookupError(err)
	}
	productionRow, err := s.repo.DramaProduction(project.ID)
	if err != nil {
		return nil, nil, dramaLookupError(err)
	}
	return project, productionRow, nil
}

// DramaListRequest 是作品列表的分页与筛选条件；status 为空表示全部。
type DramaListRequest struct {
	Page     int
	PageSize int
	Query    string
	Status   string
}

func (s *Service) ListDramas(userID string, req DramaListRequest) (map[string]any, error) {
	switch req.Status {
	case "", model.DramaStatusDraft, model.DramaStatusRunning, model.DramaStatusPaused, model.DramaStatusCompleted:
	default:
		return nil, BadAuthRequest("状态筛选无效")
	}
	projects, total, err := s.repo.DramaProjectsPage(userID, truncateRunes(req.Query, 60), req.Status, req.Page, req.PageSize)
	if err != nil {
		return nil, err
	}
	statusCounts, err := s.repo.DramaStatusCounts(userID)
	if err != nil {
		return nil, err
	}
	ids := make([]string, 0, len(projects))
	for _, project := range projects {
		ids = append(ids, project.ID)
	}
	productions, err := s.repo.DramaProductionsForUser(userID, ids)
	if err != nil {
		return nil, err
	}
	counts, err := s.repo.DramaEpisodeCounts(ids)
	if err != nil {
		return nil, err
	}
	covers, err := s.repo.DramaCoverResources(ids, 4)
	if err != nil {
		return nil, err
	}
	spends, err := s.repo.DramaBillingTotals(userID, ids)
	if err != nil {
		return nil, err
	}
	items := make([]DramaListItem, 0, len(projects))
	for _, project := range projects {
		productionRow, ok := productions[project.ID]
		if !ok {
			continue
		}
		count := counts[project.ID]
		settings := parseDramaSettings(productionRow.SettingsJSON)
		item := DramaListItem{
			GuideStep: productionRow.GuideStep,
			Project:   project, Status: productionRow.Status, Stage: productionRow.Stage, PauseReason: productionRow.PauseReason,
			EpisodeCount: count[0], DoneCount: count[1], CoverResourceIDs: covers[project.ID], AspectRatio: settings.AspectRatio,
			StyleName: settings.StyleName, SpentMicrocredits: spends[project.ID].ChargedMicrocredits(), HeldMicrocredits: spends[project.ID].HeldMicrocredits(),
			UpdatedAt: project.UpdatedAt.Format(time.RFC3339), HasDraftForm: productionRow.Status == model.DramaStatusDraft && productionRow.DraftJSON != "",
		}
		if len(item.CoverResourceIDs) > 0 {
			item.CoverResourceID = item.CoverResourceIDs[0]
		}
		items = append(items, item)
	}
	var all int64
	for _, count := range statusCounts {
		all += count
	}
	statusCounts["all"] = all
	return map[string]any{"items": items, "page": req.Page, "pageSize": req.PageSize, "total": total, "hasMore": int64(req.Page*req.PageSize) < total, "statusCounts": statusCounts}, nil
}

func (s *Service) DramaSummary(userID string, projectID string) (DramaSummary, error) {
	project, productionRow, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return DramaSummary{}, err
	}
	if _, err := s.ensureDramaEpisodeCatalog(project, productionRow); err != nil {
		return DramaSummary{}, err
	}
	// 另一读取可能已完成补集；本次没有写入也必须返回新目录对应的制作版本。
	productionRow, err = s.repo.DramaProduction(project.ID)
	if err != nil {
		return DramaSummary{}, err
	}
	outline, err := s.repo.DramaChapterOutline(project.ID)
	if err != nil {
		return DramaSummary{}, err
	}
	episodes, err := s.repo.DramaEpisodes(project.ID)
	if err != nil {
		return DramaSummary{}, err
	}
	stats, err := s.repo.DramaSegmentStats(project.ID)
	if err != nil {
		return DramaSummary{}, err
	}
	completions, err := s.dramaEpisodeCompletions(project.ID, userID, episodes, outline, stats)
	if err != nil {
		return DramaSummary{}, err
	}
	shotVideoHistory, err := s.repo.DramaShotVideoHistoryByEpisode(project.ID)
	if err != nil {
		return DramaSummary{}, err
	}
	jobCounts, err := s.repo.DramaJobCounts(project.ID)
	if err != nil {
		return DramaSummary{}, err
	}
	shotJobCounts, err := s.repo.DramaShotQueueJobCounts(project.ID, project.UserID)
	if err != nil {
		return DramaSummary{}, err
	}
	for status, count := range shotJobCounts {
		jobCounts[dramaQueueStatus(status)] += count
	}
	casts, err := s.repo.DramaCasts(project.ID)
	if err != nil {
		return DramaSummary{}, err
	}
	chapterCount, words, reservedCount, reservedWords := 0, 0, 0, 0
	for _, chapter := range outline {
		if chapter.Status == model.ProjectUnitStatusRemoved {
			continue
		}
		if chapter.Status == model.ProjectUnitStatusReserved {
			reservedCount++
			reservedWords += chapter.WordCount
			continue
		}
		chapterCount++
		words += chapter.WordCount
	}
	spend, err := s.dramaBillingTotals(productionRow)
	if err != nil {
		return DramaSummary{}, err
	}
	meta := parseDramaBibleMeta(productionRow.BibleJSON)
	summary := DramaSummary{
		Project: *project,
		Production: DramaProductionView{
			Revision: productionRow.Revision, GuideStep: productionRow.GuideStep, GuideConversationID: productionRow.GuideConversationID, CreativeBrief: productionRow.CreativeBrief,
			Status: productionRow.Status, Stage: productionRow.Stage, PauseReason: productionRow.PauseReason,
			Settings: parseDramaSettings(productionRow.SettingsJSON), BudgetMicrocredits: productionRow.BudgetMicrocredits,
			SpentMicrocredits: spend.ChargedMicrocredits(), CanvasSpentMicrocredits: spend.CanvasChargedMicrocredits, HeldMicrocredits: spend.HeldMicrocredits(),
			PlanDone: productionRow.PlanDone, PlanCursor: productionRow.PlanCursor, HasDraftForm: productionRow.Status == model.DramaStatusDraft && productionRow.DraftJSON != "",
			SampleApproved: productionRow.SampleApproved, AssetsReleased: productionRow.AssetsReleased, Logline: meta.Logline, Tone: meta.Tone,
			ExtractedWorld: meta.WorldAnchor.Direction(),
			ChapterCount:   chapterCount, WordCount: words, ReservedChapterCount: reservedCount, ReservedWordCount: reservedWords,
		},
		Episodes:  make([]DramaEpisodeRow, 0, len(episodes)),
		JobCounts: jobCounts,
		Inbox:     []DramaInboxItem{},
		CastCount: len(casts),
	}
	if summary.Guide, err = s.dramaGuideView(productionRow); err != nil {
		return DramaSummary{}, err
	}
	settings := summary.Production.Settings
	awaiting := 0
	failedSegmentTotal := 0
	for _, episode := range episodes {
		stat := stats[episode.ID]
		failedSegmentTotal += int(stat.Failed)
		summary.InboxRetryCounts.Videos += int(stat.FailedVideos)
		completion := completions[episode.ID]
		held := dramaMediaHeld(settings, productionRow, &episode)
		if held {
			awaiting++
		}
		summary.Episodes = append(summary.Episodes, DramaEpisodeRow{
			ID: episode.ID, Number: episode.Number, Title: episode.Title, Synopsis: truncateRunes(episode.Synopsis, 120), Stage: episode.Stage, SourceFormat: production.NormalizeSourceFormat(episode.SourceFormat), Passthrough: episode.Passthrough, Error: episode.Error,
			ShotCount: episode.ShotCount, DurationMs: episode.DurationMs, Approved: episode.Approved, MediaReleased: episode.MediaReleased, RewriteReviewRequired: episode.RewriteReviewRequired, AwaitingMedia: held,
			AssetsReady: completion.assetsReady, StoryboardReady: completion.storyboardReady, VideoReady: completion.videoReady,
			FinalResourceID: episode.FinalResourceID, FinalStale: episode.FinalStale, HasShotVideo: shotVideoHistory[episode.ID],
			Stats:    DramaEpisodeStats{Segments: stat.Total, PromptReady: stat.PromptReady, PromptSucceeded: stat.PromptSucceeded, VideoReady: stat.VideoReady, VideoGenerated: stat.VideoGenerated, Failed: stat.Failed},
			Revision: episode.Revision, UpdatedAt: episode.UpdatedAt.Format(time.RFC3339),
		})
		if index := stat.FirstPromptReview; index != nil {
			summary.Inbox = append(summary.Inbox, DramaInboxItem{ID: "prompt-review:" + episode.ID, Kind: "review", Severity: "warning", Title: fmt.Sprintf("第 %d 集 · 第 %d 段提示词待核对", episode.Number, *index+1), Detail: "打开本段，核对手稿与镜头或采用 AI 新稿后继续", Media: "prompt", EpisodeID: episode.ID, EpisodeNumber: episode.Number, SegmentIndex: *index})
		} else if episode.Stage == model.DramaEpisodeReview && (episode.RewriteReviewRequired || (settings.ReviewMode == DramaReviewEvery && !episode.Approved)) {
			summary.Inbox = append(summary.Inbox, DramaInboxItem{ID: "review:" + episode.ID, Kind: "review", Severity: "info", Title: "第 " + itoa(episode.Number) + " 集视频提示词待审阅", Detail: "确认剧情段提示词后继续生成视频", EpisodeID: episode.ID})
		}
		if episode.Error != "" {
			summary.Inbox = append(summary.Inbox, DramaInboxItem{ID: "episode:" + episode.ID, Kind: "episode_error", Severity: "error", Title: "第 " + itoa(episode.Number) + " 集：" + episode.Title, Detail: episode.Error, EpisodeID: episode.ID})
		}
	}
	if awaiting > 0 {
		summary.Inbox = append([]DramaInboxItem{{ID: "media-ready", Kind: "media_ready", Severity: "info", Title: itoa(awaiting) + " 集有视频待生成", Detail: "确认剧情、分镜与角色设定后，可以先生成提示词已就绪的段"}}, summary.Inbox...)
	}
	if productionRow.PauseReason != "" {
		summary.Inbox = append([]DramaInboxItem{{ID: "production", Kind: "paused", Severity: "warning", Title: "制作已暂停", Detail: productionRow.PauseReason}}, summary.Inbox...)
	}
	var castErrors map[string]string
	for _, cast := range casts {
		if cast.ImageStatus != model.DramaMediaFailed {
			continue
		}
		if castErrors == nil {
			if castErrors, err = s.repo.FailedDramaCastErrors(project.ID); err != nil {
				return DramaSummary{}, err
			}
		}
		summary.InboxRetryCounts.Images++
		summary.Inbox = append(summary.Inbox, DramaInboxItem{ID: "cast:" + cast.ID, Kind: "cast_failed", Severity: "error", Title: cast.Name, Detail: firstNonEmpty(truncateRunes(castErrors[cast.ID], 240), "参考图生成失败"), CastID: cast.ID, CastKind: cast.Kind})
	}
	listLimit := dramaInboxSegmentListLimit(len(summary.Inbox), dramaInboxItemLimit)
	var failedSegments []model.DramaSegment
	if listLimit > 0 {
		failedSegments, err = s.repo.FailedDramaSegments(project.ID, listLimit)
		if err != nil {
			return DramaSummary{}, err
		}
	}
	numberByEpisode := map[string]int{}
	for _, episode := range episodes {
		numberByEpisode[episode.ID] = episode.Number
	}
	for _, segment := range failedSegments {
		media := "video"
		reason := segment.VideoError
		if segment.PromptStatus == model.DramaMediaFailed {
			media = "prompt"
			reason = segment.PromptError
		}
		summary.Inbox = append(summary.Inbox, DramaInboxItem{ID: "segment:" + segment.ID, Kind: "segment_failed", Severity: "error", Title: fmt.Sprintf("第 %d 集 · 第 %d 段", numberByEpisode[segment.EpisodeID], segment.SegmentIndex+1), Detail: reason, EpisodeID: segment.EpisodeID, EpisodeNumber: numberByEpisode[segment.EpisodeID], SegmentID: segment.ID, SegmentIndex: segment.SegmentIndex, Media: media})
	}
	failures := 0
	for _, item := range summary.Inbox {
		if item.Severity == "error" && item.Kind != "segment_failed" {
			failures++
		}
	}
	if settings.ReviewMode == DramaReviewSample && !productionRow.SampleApproved {
		for _, episode := range episodes {
			if episode.Number == 1 && episode.Stage == model.DramaEpisodeDone && !episode.FinalStale {
				summary.Inbox = append(summary.Inbox, DramaInboxItem{ID: "sample:" + episode.ID, Kind: "review", Severity: "info", Title: "第 1 集样片待确认", Detail: "确认样片后继续其余集视频", EpisodeID: episode.ID})
			}
		}
	}
	summary.InboxFailureCount = failures + failedSegmentTotal
	summary.InboxCount = len(summary.Inbox) - len(failedSegments) + failedSegmentTotal
	summary.Production.NextAction = dramaNextAction(summary)
	summary.Workflow = dramaWorkflowSnapshot(summary)

	return summary, nil
}

func (s *Service) DramaEpisodeDetail(userID string, projectID string, episodeID string) (DramaEpisodeDetail, error) {
	project, productionRow, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return DramaEpisodeDetail{}, err
	}
	episode, err := s.repo.DramaEpisode(project.ID, episodeID)
	if err != nil {
		return DramaEpisodeDetail{}, err
	}
	shots, err := s.repo.DramaShots(episode.ID)
	if err != nil {
		return DramaEpisodeDetail{}, err
	}
	chapterIDs := decodeStringList(episode.ChapterIDsJSON)
	chapters, err := s.repo.DramaChaptersByIDs(project.ID, chapterIDs)
	if err != nil {
		return DramaEpisodeDetail{}, err
	}
	refs := make([]DramaChapterRef, 0, len(chapters))
	var sourceIssue string
	windows, sourceErr := applyEpisodeSourceWindows(episode, chapters)
	if sourceErr != nil {
		sourceIssue = sourceErr.Error()
	}
	for _, chapter := range chapters {
		ref := DramaChapterRef{ID: chapter.ID, Title: chapter.Title, Position: chapter.Position, WordCount: chapter.WordCount}
		if window, bounded := windows[chapter.ID]; bounded {
			ref.SourceExcerpt = &chapter.SourceText
			ref.RevisitReason = strings.TrimSpace(window.RevisitReason)
		}
		refs = append(refs, ref)
	}
	jobs, err := s.repo.ActiveDramaEpisodeJobs(project.ID, episode.ID, dramaEpisodeJobsLimit)
	if err != nil {
		return DramaEpisodeDetail{}, err
	}
	views := make([]DramaJobView, 0, len(jobs))
	for _, job := range jobs {
		views = append(views, dramaJobView(job))
	}
	if err := s.attachDramaProviderStages(project.UserID, views); err != nil {
		return DramaEpisodeDetail{}, err
	}
	detail := DramaEpisodeDetail{Episode: *episode, Shots: shots, Chapters: refs, Jobs: views, SourceIssue: sourceIssue, StoryboardDraft: s.dramaStoryboardDraftView(productionRow, episode, chapters)}
	if job, jobErr := s.repo.LatestDramaJob(project.ID, model.DramaJobScript, episode.ID); jobErr == nil {
		jobViews := []DramaJobView{dramaJobView(*job)}
		if err := s.attachDramaProviderStages(project.UserID, jobViews); err != nil {
			return DramaEpisodeDetail{}, err
		}
		view := jobViews[0]
		var payload dramaRevisionPayload
		hasPayload := json.Unmarshal([]byte(job.PayloadJSON), &payload) == nil
		if hasPayload && payload.Preview {
			if payload.Revision == episode.Revision {
				detail.StoryboardPreview = &view
			}
			if job.Status == model.DramaJobSucceeded {
				detail.ScriptJob = &view
			}
		} else if !hasPayload || job.Status != model.DramaJobFailed || payload.Rewrite != nil || payload.Revision == episode.Revision {
			detail.ScriptJob = &view
		}
	}
	if job, jobErr := s.repo.LatestDramaJob(project.ID, model.DramaJobCompose, episode.ID); jobErr == nil {
		jobViews := []DramaJobView{dramaJobView(*job)}
		if err := s.attachDramaProviderStages(project.UserID, jobViews); err != nil {
			return DramaEpisodeDetail{}, err
		}
		view := jobViews[0]
		detail.ComposeJob = &view
	} else if !errors.Is(jobErr, gorm.ErrRecordNotFound) {
		return DramaEpisodeDetail{}, jobErr
	}
	casts, err := s.repo.DramaCasts(project.ID)
	if err != nil {
		return DramaEpisodeDetail{}, err
	}
	// 取材失效时，整章可能包含同章其他集的资产。保留已有分镜，暂停从原文推断资产。
	if sourceIssue == "" {
		detail.SourceAssetIDs = dramaSourceAssetIDs(chapters, casts)
	}
	if err := s.fillDramaSegmentViews(project.ID, productionRow, &detail, casts); err != nil {
		return DramaEpisodeDetail{}, err
	}
	if sourceIssue != "" {
		detail.DialogueCheck = &DramaDialogueCheck{Issue: sourceIssue}
	} else if detail.DialogueCheck, err = s.dramaDialogueCheck(project.ID, episode, chapters, shots, casts); err != nil {
		return DramaEpisodeDetail{}, err
	}
	return detail, nil
}

func dramaJobView(job model.DramaJob) DramaJobView {
	view := DramaJobView{ID: job.ID, Kind: job.Kind, Status: job.Status, Label: job.Label, Error: job.Error, EpisodeID: job.EpisodeID, ShotID: job.ShotID, ShotIDs: job.ShotIDs, TaskID: job.TaskID, CostMicrocredits: job.CostMicrocredits, Attempt: job.Attempt, Cancelable: job.Status == model.DramaJobQueued, CreatedAt: job.CreatedAt.Format(time.RFC3339), UpdatedAt: job.UpdatedAt.Format(time.RFC3339)}
	view.ReplaceableByCompose = job.ReplaceableByCompose()
	if scope, _ := dramaAssetExtraction(&job); scope != nil {
		view.AssetKind, view.SourceChapterIDs, view.SourceEpisodeIDs = scope.AssetKind, scope.SourceChapterIDs, scope.SourceEpisodeIDs
	} else if initial, _ := dramaInitialAssets(&job); initial != nil {
		view.SourceChapterIDs, view.SourceEpisodeIDs = initial.SourceChapterIDs, initial.SourceEpisodeIDs
	}
	view.AutoRetry, view.RetryLimit, view.NextRetryAt = job.AutoRetry, job.RetryLimit, job.NextRetryAt
	if job.StartedAt != nil {
		view.StartedAt = job.StartedAt.Format(time.RFC3339)
	}
	if job.FinishedAt != nil {
		view.FinishedAt = job.FinishedAt.Format(time.RFC3339)
	}
	return view
}

// dramaJobTaskParams 是队列详情可展示的请求参数白名单；渠道地址、密钥等配置不回显。
var dramaJobTaskParams = []string{"size", "imageResolution", "quality", "count", "videoSeconds", "vquality", "videoGenerateAudio"}

// DramaJobDetail 返回一项调度工作的历次提交：时间、模型、参数、状态、花费、错误与产出。
func (s *Service) DramaJobDetail(userID string, projectID string, jobID string) (DramaJobDetail, error) {
	project, productionRow, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return DramaJobDetail{}, err
	}
	if strings.HasPrefix(jobID, dramaShotQueueJobPrefix) {
		return s.dramaShotQueueJobDetail(*project, *productionRow, jobID)
	}
	job, err := s.repo.DramaJob(project.ID, jobID)
	if err != nil {
		return DramaJobDetail{}, err
	}
	var attempts []DramaJobAttempt
	_ = json.Unmarshal([]byte(job.AttemptsJSON), &attempts)
	if job.TaskID != "" && (len(attempts) == 0 || attempts[len(attempts)-1].TaskID != job.TaskID) {
		attempts = append(attempts, DramaJobAttempt{TaskID: job.TaskID, Status: "running", CostMicrocredits: job.CostMicrocredits, At: dramaTime(job.StartedAt, job.UpdatedAt)})
	}
	labels := dramaModelLabels(parseDramaSettings(productionRow.SettingsJSON).Models)
	jobViews := []DramaJobView{dramaJobView(*job)}
	if err := s.attachDramaProviderStages(userID, jobViews); err != nil {
		return DramaJobDetail{}, err
	}
	detail := DramaJobDetail{Job: jobViews[0], Target: s.dramaJobTarget(project.ID, job), Attempts: make([]DramaJobAttemptView, 0, len(attempts))}
	taskIDs := make([]string, 0, len(attempts))
	for _, attempt := range attempts {
		if attempt.TaskID != "" {
			taskIDs = append(taskIDs, attempt.TaskID)
		}
	}
	taskProgress, err := s.repo.RunningTaskProgress(userID, taskIDs)
	if err != nil {
		return DramaJobDetail{}, err
	}
	// 最新一次排在最前，用户打开详情首先看到的是当前状态。
	for index := len(attempts) - 1; index >= 0; index-- {
		view := DramaJobAttemptView{DramaJobAttempt: attempts[index]}
		if view.TaskID != "" {
			if task, taskErr := s.repo.TaskForUser(userID, view.TaskID); taskErr == nil {
				view.Task = dramaJobTaskView(task, labels)
				if snapshot, ok := taskProgress[task.ID]; ok {
					view.Task.Progress = snapshot.Progress
					view.Task.TextChars = snapshot.TextChars
				}
				view.Status = string(task.Status)
				if view.Error == "" {
					view.Error = publicTaskMessage(task.Error, task.Model)
				}
			}
		}
		detail.Attempts = append(detail.Attempts, view)
	}
	return detail, nil
}

func dramaTime(primary *time.Time, fallback time.Time) string {
	if primary != nil {
		return primary.Format(time.RFC3339)
	}
	return fallback.Format(time.RFC3339)
}

func (s *Service) dramaJobTarget(projectID string, job *model.DramaJob) string {
	if job.CastID != "" {
		if cast, err := s.repo.DramaCast(projectID, job.CastID); err == nil {
			if cast.Kind == "scene" {
				return "场景 · " + cast.Name
			}
			return "角色 · " + cast.Name
		}
	}
	parts := []string{}
	if job.EpisodeID != "" {
		if episode, err := s.repo.DramaEpisode(projectID, job.EpisodeID); err == nil {
			parts = append(parts, "第 "+itoa(episode.Number)+" 集")
		}
	}
	if job.Kind == model.DramaJobSegmentPrompt || job.Kind == model.DramaJobSegmentVideo {
		if segment, err := s.repo.DramaSegment(projectID, job.ShotID); err == nil {
			parts = append(parts, fmt.Sprintf("第 %d 段", segment.SegmentIndex+1))
		}
	} else if job.ShotID != "" {
		if shot, err := s.repo.DramaShot(projectID, job.ShotID); err == nil {
			parts = append(parts, "镜头 "+itoa(shot.Position+1))
		}
	}
	return strings.Join(parts, " · ")
}

func dramaModelLabels(models DramaModels) map[string]string {
	labels := map[string]string{}
	for _, capability := range dramaCapabilities {
		choice := models.choice(capability)
		if choice.LogicalModelID != "" {
			labels["l:"+choice.LogicalModelID] = choice.Label
		}
		if choice.ModelKey != "" {
			labels["m:"+choice.ModelKey] = choice.Label
		}
	}
	return labels
}

func dramaJobTaskView(task *model.Task, labels map[string]string) *DramaJobTaskView {
	view := &DramaJobTaskView{
		ID: task.ID, Status: string(task.Status), Stage: task.Stage, Operation: task.Operation, Model: task.Model,
		ModelLabel: firstNonEmpty(labels["l:"+task.LogicalModelID], labels["m:"+task.Model], task.Model),
		Prompt:     truncateRunes(task.Prompt, 6000), Params: map[string]string{}, Error: publicTaskMessage(task.Error, task.Model), MediaStage: task.MediaStage,
		CreatedAt: task.CreatedAt.Format(time.RFC3339),
	}
	if task.StartedAt != nil {
		view.StartedAt = task.StartedAt.Format(time.RFC3339)
	}
	if task.CompletedAt != nil {
		view.CompletedAt = task.CompletedAt.Format(time.RFC3339)
	}
	var input struct {
		Config map[string]any `json:"config"`
	}
	if json.Unmarshal([]byte(task.InputJSON), &input) == nil {
		for _, key := range dramaJobTaskParams {
			if value := strings.TrimSpace(stringValue(input.Config[key])); value != "" {
				view.Params[key] = truncateRunes(value, 300)
			}
		}
	}
	var result map[string]any
	if json.Unmarshal([]byte(task.ResultJSON), &result) == nil {
		view.ResultMode, _ = result["mode"].(string)
		if text, ok := result["text"].(string); ok {
			view.ResultText = truncateRunes(text, 4000)
		}
		collect := func(value any) {
			if item, ok := value.(map[string]any); ok {
				if id, ok := item["resourceId"].(string); ok && id != "" {
					view.ResourceIDs = append(view.ResourceIDs, id)
				}
			}
		}
		for _, key := range []string{"images"} {
			if list, ok := result[key].([]any); ok {
				for _, item := range list {
					collect(item)
				}
			}
		}
		if view.ResultMode == "audio" {
			collect(result["audio"])
		} else if len(view.ResourceIDs) == 0 {
			collect(result["video"])
		}
		if view.ResultMode == "" && task.Type == model.TaskTypeTimelineRender {
			view.ResultMode = "video"
			if id, ok := result["resourceId"].(string); ok && id != "" {
				view.ResourceIDs = append(view.ResourceIDs, id)
			}
		}
	}
	return view
}

func (s *Service) DramaJobs(userID string, projectID string, limit int) ([]DramaJobView, error) {
	return s.DramaJobsFiltered(userID, projectID, limit, "", "")
}

func (s *Service) DramaJobsFiltered(userID, projectID string, limit int, status, kinds string) ([]DramaJobView, error) {
	project, productionRow, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return nil, err
	}
	filter, err := dramaQueueFilter(status, kinds)
	if err != nil {
		return nil, err
	}
	if limit <= 0 || limit > 200 {
		limit = 60
	}
	jobs, err := s.repo.RecentDramaJobsFiltered(project.ID, limit, filter)
	if err != nil {
		return nil, err
	}
	shotJobs, err := s.repo.RecentDramaShotQueueJobs(project.ID, project.UserID, limit, filter)
	if err != nil {
		return nil, err
	}
	jobs = mergeDramaQueueJobs(jobs, shotJobs, limit)
	views := make([]DramaJobView, 0, len(jobs))
	for _, job := range jobs {
		views = append(views, dramaJobView(job))
	}
	if err := s.attachDramaProviderStages(project.UserID, views); err != nil {
		return nil, err
	}
	waiting := make([]*DramaJobView, len(views))
	for i := range views {
		if !strings.HasPrefix(views[i].ID, dramaShotQueueJobPrefix) {
			waiting[i] = &views[i]
		}
	}
	if err := s.fillDramaJobWaits(productionRow, nil, waiting...); err != nil {
		return nil, err
	}
	shotWaits := map[string]string{}
	for _, row := range shotJobs {
		if row.Status == model.DramaJobQueued {
			shotWaits[row.TaskID] = row.TaskStage
		}
	}
	for i := range views {
		if strings.HasPrefix(views[i].ID, dramaShotQueueJobPrefix) && views[i].Status == model.DramaJobQueued {
			views[i].Wait = shotWaits[views[i].TaskID]
		}
	}
	return views, nil
}

// attachDramaProviderStages 为生成中的作业补上上游进度文案；一次查询覆盖整批作业。
func (s *Service) attachDramaProviderStages(userID string, views []DramaJobView) error {
	ids := []string{}
	for _, view := range views {
		if view.Status == model.DramaJobRunning && view.TaskID != "" {
			ids = append(ids, view.TaskID)
		}
	}
	progress, err := s.repo.RunningTaskProgress(userID, ids)
	if err != nil {
		return err
	}
	for i := range views {
		if views[i].Status != model.DramaJobRunning {
			continue
		}
		if snapshot, ok := progress[views[i].TaskID]; ok {
			views[i].TaskStage = snapshot.Stage
			views[i].Progress = snapshot.Progress
			views[i].TextChars = snapshot.TextChars
			views[i].Cancelable = snapshot.Status == model.TaskStatusQueued && snapshot.ProviderRequestID == "" && snapshot.MediaStage == "" && taskStageAllowsUserCancellation(snapshot.Status, snapshot.Stage)
			if snapshot.ProviderRequestID != "" || snapshot.Stage == model.TaskStageWaitingProviderUpload {
				views[i].ProviderStage = snapshot.Stage
			}
		}
	}
	return nil
}

func copyDramaJobProgress(target *DramaJobView, source DramaJobView) {
	target.Cancelable = source.Cancelable
	target.ProviderStage = source.ProviderStage
	target.TaskStage = source.TaskStage
	target.Progress = source.Progress
	target.TextChars = source.TextChars
}

func (s *Service) DramaCasts(userID string, projectID string) ([]model.DramaCast, error) {
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return nil, err
	}
	return s.repo.DramaCasts(project.ID)
}

func (s *Service) DramaChapter(userID string, projectID string, chapterID string) (model.ProjectUnit, error) {
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return model.ProjectUnit{}, err
	}
	unit, err := s.repo.ProjectUnit(project.ID, chapterID)
	if err != nil {
		return model.ProjectUnit{}, err
	}
	return *unit, nil
}

func (s *Service) DeleteDrama(userID string, projectID string) error {
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return err
	}
	return s.deleteDramaProject(userID, project.ID)
}

func (s *Service) deleteDramaProject(userID, projectID string) error {
	release, err := s.lockDramaSchedule(projectID)
	if err != nil {
		return err
	}
	defer release()
	return dramaLookupError(s.deleteProject(userID, projectID, true))
}

func decodeStringList(raw string) []string {
	var values []string
	_ = json.Unmarshal([]byte(raw), &values)
	return values
}

func encodeStringList(values []string) string {
	if values == nil {
		values = []string{}
	}
	encoded, _ := json.Marshal(values)
	return string(encoded)
}

// fillDramaSegmentViews 按当前设置预演每个镜头会发给模型的首帧与视频提示词、视频秒数和转场。
func (s *Service) fillDramaSegmentViews(projectID string, p *model.DramaProduction, detail *DramaEpisodeDetail, casts []model.DramaCast) error {
	settings, meta := dramaEpisodeStyleSettings(parseDramaSettings(p.SettingsJSON), parseDramaBibleMeta(p.BibleJSON), detail.Episode)
	castByID := map[string]model.DramaCast{}
	for _, cast := range casts {
		castByID[cast.ID] = cast
	}
	rows, err := s.repo.DramaSegments(detail.Episode.ID)
	if err != nil {
		return err
	}
	if len(detail.Shots) > 0 {
		videos, err := dramaShotVideoTimeline(s.repo, p.UserID, projectID, detail.Episode.ID, "", detail.Shots, rows, false)
		if videos.Source != "segments" {
			detail.ShotComposition = &DramaShotComposition{Source: videos.Source, Total: videos.Total, Ready: videos.Ready}
			if err != nil {
				detail.ShotComposition.BlockingReason = err.Error()
			}
		} else if err != nil {
			return err
		}
	}
	drafts := buildDramaSegmentDrafts(settings, meta, detail.Shots, castByID, rows)
	detail.Segments = dramaSegmentViewsFromDrafts(settings, meta, castByID, drafts, rows)
	speakers := dramaSpeakerIndex(castByID)
	resources, err := s.dramaPreviewResources(p.UserID, detail.Episode.FinalResourceID, rows, drafts, castByID, speakers)
	if err != nil {
		return err
	}
	preparation := dramaSegmentPreparation{
		videoProfile: s.dramaPreviewVideoProfiles(detail.Segments),
		speakerIndex: speakers,
		resource: func(id string) (*model.Resource, error) {
			resource, ok := resources[id]
			if !ok {
				return nil, gorm.ErrRecordNotFound
			}
			return &resource, nil
		},
	}
	detail.FinalDurationMs = resources[detail.Episode.FinalResourceID].DurationMs
	jobs, err := s.repo.RecentDramaSegmentJobs(projectID, detail.Episode.ID)
	if err != nil {
		return err
	}
	rowsByID := make(map[string]model.DramaSegment, len(rows))
	for _, row := range rows {
		rowsByID[row.ID] = row
	}
	bySegment := make(map[string]*DramaSegmentView, len(detail.Segments))
	for i := range detail.Segments {
		view := &detail.Segments[i]
		view.VideoDurationMs = resources[view.VideoResourceID].DurationMs
		bySegment[view.ID] = view
	}
	segmentJobs := []DramaJobView{}
	for _, job := range jobs {
		view := bySegment[job.ShotID]
		if view == nil {
			continue
		}
		if job.Kind == model.DramaJobSegmentPrompt && view.PromptJob == nil {
			latest := dramaJobView(job)
			view.PromptJob = &latest
			segmentJobs = append(segmentJobs, latest)
		}
		if job.Kind == model.DramaJobSegmentVideo && view.VideoJob == nil {
			latest := dramaJobView(job)
			view.VideoJob = &latest
			segmentJobs = append(segmentJobs, latest)
			view.VideoReprocessable = view.VideoStatus == model.DramaMediaFailed && view.VideoResourceID != "" && dramaVideoJobReplayableForSegment(job, rowsByID[view.ID])
		}
	}
	if err := s.attachDramaProviderStages(p.UserID, segmentJobs); err != nil {
		return err
	}
	for index := range segmentJobs {
		job := &segmentJobs[index]
		view := bySegment[job.ShotID]
		if view == nil {
			continue
		}
		if view.PromptJob != nil && view.PromptJob.ID == job.ID {
			copyDramaJobProgress(view.PromptJob, *job)
		}
		if view.VideoJob != nil && view.VideoJob.ID == job.ID {
			copyDramaJobProgress(view.VideoJob, *job)
		}
	}
	for i, draft := range drafts {
		draft.passthrough = detail.Episode.Passthrough
		var previous *model.DramaSegment
		if i > 0 && (rows[i-1].VideoStatus != "" || rows[i-1].VideoResourceID != "") {
			previous = &rows[i-1]
		}
		request, _, _, prepareErr := preparation.prepare(settings, draft, rows[i], previous, castByID)
		if prepareErr != nil {
			request.Warning = prepareErr.Error()
			// 视频模型下线、时长超限等会让预演在列参考素材前返回。完整的图片和音色选择仍须列出并标为未发送；
			// 否则参考面板会把隐藏的选择当作空列表，添加其他素材时覆盖原选择。
			if len(request.References) < len(draft.view.Request.References) {
				request.References = make([]DramaSegmentReference, 0, len(draft.view.Request.References))
				for _, reference := range draft.view.Request.References {
					if reference.CastID != "" {
						reference.ResourceID = castByID[reference.CastID].ImageResourceID
					}
					reference.Sent = false
					request.References = append(request.References, reference)
				}
			}
			if speakers, err := dramaSegmentAudioSpeakers(draft.shots, castByID, preparation.speakerIndex, rows[i].AudioCastIDsJSON); err == nil {
				request.AudioReferences = make([]DramaSegmentAudioReference, 0, len(speakers))
				for _, cast := range speakers {
					request.AudioReferences = append(request.AudioReferences, DramaSegmentAudioReference{
						CastID: cast.ID, Name: cast.Name, ResourceID: cast.VoiceSampleResourceID,
						Note: "视频请求尚未就绪，参考音色未发送：" + prepareErr.Error(),
					})
				}
			}
		}
		detail.Segments[i].Request = request
	}
	lookup := func(id string) (model.DramaCast, bool) {
		cast, ok := castByID[id]
		return cast, ok
	}
	// 排队作业的等待原因一次算好：本集作业、剧本作业与各段的提示词、视频作业。
	waiting := []*DramaJobView{detail.ScriptJob, detail.ComposeJob}
	for i := range detail.Jobs {
		waiting = append(waiting, &detail.Jobs[i])
	}
	for i := range detail.Segments {
		waiting = append(waiting, detail.Segments[i].PromptJob, detail.Segments[i].VideoJob)
	}
	snapshot := dramaDispatchWaitSnapshot{
		state:      &repository.DramaVideoWaitState{Episode: &detail.Episode, Segments: rows, Shots: detail.Shots},
		castLookup: lookup,
	}
	if err := s.fillDramaJobWaits(p, &snapshot, waiting...); err != nil {
		return err
	}
	for i := range detail.Segments {
		view := &detail.Segments[i]
		if view.VideoStatus != model.DramaMediaQueued || i >= len(rows) {
			continue
		}
		if job := view.VideoJob; job != nil && job.Status == model.DramaJobRunning {
			continue
		}
		// 作业已排队、还没提交：原因是作品暂停、账号或本池同时生成数已满；下一轮就会提交时为空，显示“排队提交中”。
		if job := view.VideoJob; job != nil && job.Status == model.DramaJobQueued {
			view.VideoWait = job.Wait
			continue
		}
		view.VideoWait = firstNonEmpty(dramaVideoWaitReason(settings, p, &detail.Episode, rows, i, detail.Shots, lookup, dramaJobListExtractPending(detail.Jobs, detail.Episode.ID), false), "排队中，等待调度提交")
	}
	return nil
}

func (s *Service) dramaPreviewResources(userID, finalID string, rows []model.DramaSegment, drafts []dramaSegmentDraft, casts map[string]model.DramaCast, speakerIndex *production.CastIndex) (map[string]model.Resource, error) {
	ids := map[string]struct{}{finalID: {}}
	for _, row := range rows {
		ids[row.VideoResourceID] = struct{}{}
		ids[row.TailFrameResourceID] = struct{}{}
	}
	for index, draft := range drafts {
		if index >= len(rows) || rows[index].SegmentIndex != draft.view.Index {
			return nil, errors.New("剧情段记录与镜头分组不一致")
		}
		for _, reference := range draft.view.Request.References {
			if reference.CastID == "" {
				ids[reference.ResourceID] = struct{}{}
			} else if cast := casts[reference.CastID]; cast.ImageStatus == model.DramaMediaReady {
				ids[cast.ImageResourceID] = struct{}{}
			}
		}
		speakers, err := dramaSegmentAudioSpeakers(draft.shots, casts, speakerIndex, rows[index].AudioCastIDsJSON)
		if err == nil {
			for _, speaker := range speakers {
				ids[speaker.VoiceSampleResourceID] = struct{}{}
			}
		}
	}
	delete(ids, "")
	rowsByID, err := s.repo.ResourcesForUserIDs(userID, slices.Collect(maps.Keys(ids)))
	if err != nil {
		return nil, err
	}
	resources := make(map[string]model.Resource, len(rowsByID))
	for _, resource := range rowsByID {
		resources[resource.ID] = resource
	}
	return resources, nil
}

// dramaSegmentDraft 是一个剧情段的镜头分组与撰写素材；预览与撰写任务共用。
type dramaSegmentDraft struct {
	passthrough bool
	world       production.WorldAnchor
	view        DramaSegmentView
	input       production.SegmentPromptInput
	shots       []model.DramaShot
}

// 段的视频请求、参考图变更共用同一份主体图片绑定。每个角色使用该段首个指定造型。
func dramaSegmentImageCastIDs(shots []model.DramaShot, casts map[string]model.DramaCast, manual string) []string {
	var characters, props, scenes []string
	add := func(ids *[]string, id string) {
		if _, exists := casts[id]; exists && !containsString(*ids, id) {
			*ids = append(*ids, id)
		}
	}
	if strings.TrimSpace(manual) != "" {
		var ids []string
		for _, id := range decodeStringList(manual) {
			add(&ids, id)
		}
		return ids
	}
	looks := make(map[string]string)
	for _, shot := range shots {
		for _, id := range decodeStringList(shot.LookCastIDsJSON) {
			if parent := casts[id].ParentID; parent != "" && looks[parent] == "" {
				looks[parent] = id
			}
		}
	}
	for _, shot := range shots {
		for _, id := range decodeStringList(shot.CastIDsJSON) {
			if look := looks[id]; look != "" {
				id = look
			}
			add(&characters, id)
		}
		for _, id := range decodeStringList(shot.PropIDsJSON) {
			add(&props, id)
		}
		add(&scenes, shot.SceneCastID)
	}
	return append(append(characters, props...), scenes...)
}

// buildDramaSegmentDrafts 按镜头的 SegmentIndex 分段。参考图编号依次为角色、道具、场景，各自按首次出场顺序排列；
// 用户为某段手动指定过参考图时（rows 里 reference_cast_ids_json 非空），按用户给的顺序与集合编号。
func buildDramaSegmentDrafts(settings DramaSettings, meta dramaBibleMeta, shots []model.DramaShot, castByID map[string]model.DramaCast, rows []model.DramaSegment) []dramaSegmentDraft {
	overrides := map[int]string{}
	orderByIndex := map[int][]string{}
	images := map[int][]model.DramaReferenceImage{}
	for _, row := range rows {
		orderByIndex[row.SegmentIndex] = decodeStringList(row.ReferenceOrderJSON)
		if strings.TrimSpace(row.ReferenceCastIDsJSON) != "" {
			overrides[row.SegmentIndex] = row.ReferenceCastIDsJSON
		}
		var extra []model.DramaReferenceImage
		_ = json.Unmarshal([]byte(row.ReferenceImagesJSON), &extra)
		images[row.SegmentIndex] = extra
	}
	groups := [][]model.DramaShot{}
	for _, shot := range shots {
		if len(groups) > 0 && groups[len(groups)-1][0].SegmentIndex == shot.SegmentIndex {
			groups[len(groups)-1] = append(groups[len(groups)-1], shot)
			continue
		}
		groups = append(groups, []model.DramaShot{shot})
	}
	drafts := make([]dramaSegmentDraft, 0, len(groups))
	groupStart := 0
	for position, group := range groups {
		view := DramaSegmentView{Index: group[0].SegmentIndex, Title: firstNonEmpty(group[0].SegmentTitle, group[0].Scene, "剧情段"), ShotIDs: []string{}, Request: DramaSegmentRequest{References: []DramaSegmentReference{}}}
		input := production.SegmentPromptInput{
			VisualDirection: dramaVisualDirection(settings, "", ""),
			Index:           position, Count: len(groups), Title: view.Title, AspectRatio: settings.AspectRatio,
			StyleName: settings.StyleName, Style: settings.StylePrompt, VisualRules: meta.VisualRules, Language: settings.Language,
			WorldDirection: settings.worldDirection(meta), SoundMode: settings.SoundMode,
			PauseMs: settings.Storyboard.DialoguePauseMs(), CharsPerSecond: settings.Storyboard.CharsPerSecond(),
			AverageShotSeconds: settings.Storyboard.AverageShotSeconds(),
			Independent:        true, Performance: settings.Storyboard.Performance, CameraMotion: settings.Storyboard.CameraMotion,
		}
		if position > 0 {
			input.NewScene = dramaSceneCut(shots, groupStart)
			drafts[position-1].input.EndAtCut = settings.VideoContinuity == DramaContinuityScene && input.NewScene
		}
		groupStart += len(group)
		for _, shot := range group {
			view.ShotIDs = append(view.ShotIDs, shot.ID)
			view.DurationMs += shot.DurationMs
			var shotProps []string
			for _, id := range decodeStringList(shot.PropIDsJSON) {
				prop, ok := castByID[id]
				if !ok {
					continue
				}
				shotProps = append(shotProps, prop.Name)
			}
			input.Shots = append(input.Shots, production.SegmentShot{
				Scene: shot.Scene, Props: shotProps, ShotSize: shot.ShotSize, Camera: shot.Camera,
				ImagePrompt: shot.ImagePrompt, Action: shot.Action, VideoPrompt: shot.VideoPrompt,
				Speaker: shot.Speaker, Dialogue: shot.Dialogue, DurationMs: shot.DurationMs,
				Transition: settings.Storyboard.EffectiveTransition(shot.Transition, shot.Position == 0),
			})
		}
		view.ReferenceMode = "auto"
		custom, manual := overrides[view.Index]
		if manual {
			view.ReferenceMode = "custom"
		}
		for _, id := range dramaSegmentImageCastIDs(group, castByID, custom) {
			cast := castByID[id]
			label := fmt.Sprintf("参考图%d", len(view.Request.References)+1)
			// 造型行：名称写“角色·造型”，声线沿用所属角色本体。
			name, voice := cast.Name, cast.VoiceInstructions
			if cast.ParentID != "" {
				if base, ok := castByID[cast.ParentID]; ok {
					name, voice = base.Name, base.VoiceInstructions
				}
				if cast.LookName != "" {
					name += "·" + cast.LookName
				}
			}
			view.Request.References = append(view.Request.References, DramaSegmentReference{CastID: cast.ID, Label: label, Kind: cast.Kind, Name: name})
			input.References = append(input.References, production.SegmentReference{Label: label, Kind: cast.Kind, Name: name, Detail: firstNonEmpty(cast.Appearance, cast.Description), Voice: voice})
		}
		for _, extra := range images[view.Index] {
			label := fmt.Sprintf("参考图%d", len(view.Request.References)+1)
			view.Request.References = append(view.Request.References, DramaSegmentReference{ResourceID: extra.ResourceID, Label: label, Kind: "image", Name: extra.Name})
			input.References = append(input.References, production.SegmentReference{Label: label, Kind: "image", Name: extra.Name, Detail: "用户指定的参考图片"})
		}
		if order := orderByIndex[view.Index]; len(order) != 0 {
			positions := map[string]int{}
			for i, ref := range view.Request.References {
				positions[dramaReferenceMediaID(ref)] = i
			}
			refs, descriptions := view.Request.References, input.References
			view.Request.References, input.References = nil, nil
			appendAt := func(i int) {
				ref, description := refs[i], descriptions[i]
				label := fmt.Sprintf("参考图%d", len(input.References)+1)
				ref.Label, description.Label = label, label
				view.Request.References = append(view.Request.References, ref)
				input.References = append(input.References, description)
			}
			for _, id := range order {
				if i, ok := positions[id]; ok {
					appendAt(i)
					delete(positions, id)
				}
			}
			for i, ref := range refs {
				if _, ok := positions[dramaReferenceMediaID(ref)]; ok {
					appendAt(i)
				}
			}
		}
		draft := dramaSegmentDraft{view: view, input: input, shots: group}
		if strings.TrimSpace(settings.WorldNotes) == "" {
			draft.world = meta.WorldAnchor
		}
		drafts = append(drafts, draft)
	}
	return drafts
}

// buildDramaSegmentViews 合并分段与已保存的提示词：改写优先，其次是模型撰写的版本。
func buildDramaSegmentViews(settings DramaSettings, meta dramaBibleMeta, shots []model.DramaShot, castByID map[string]model.DramaCast, rows []model.DramaSegment) []DramaSegmentView {
	return dramaSegmentViewsFromDrafts(settings, meta, castByID, buildDramaSegmentDrafts(settings, meta, shots, castByID, rows), rows)
}

func dramaSegmentViewsFromDrafts(settings DramaSettings, meta dramaBibleMeta, castByID map[string]model.DramaCast, drafts []dramaSegmentDraft, rows []model.DramaSegment) []DramaSegmentView {
	rowByIndex := map[int]model.DramaSegment{}
	for _, row := range rows {
		rowByIndex[row.SegmentIndex] = row
	}
	views := make([]DramaSegmentView, 0, len(drafts))
	for _, draft := range drafts {
		view := draft.view
		view.AudioReferenceMode = "auto"
		view.PromptStatus = "none"
		if row, ok := rowByIndex[view.Index]; ok {
			if strings.TrimSpace(row.AudioCastIDsJSON) != "" {
				view.AudioReferenceMode = "custom"
			}
			view.ID, view.Revision, view.UpdatedAt = row.ID, row.Revision, row.UpdatedAt.Format(time.RFC3339)
			authored := func(raw string, override bool) string {
				prompt := dramaSegmentEditorViewPrompt(row, strings.TrimSpace(raw), draft.view.Request.References, override)
				return removeDeletedDramaSegmentCastTokens(prompt, castByID)
			}
			view.Generated, view.PromptError = authored(row.VideoPrompt, false), row.PromptError
			view.VideoStatus, view.VideoResourceID, view.TailFrameResourceID, view.VideoError = row.VideoStatus, row.VideoResourceID, row.TailFrameResourceID, row.VideoError
			view.VideoSeconds, view.VideoContentDurationMs = row.VideoSeconds, row.VideoContentDurationMs
			view.VideoModel = segmentVideoChoice(row, settings.Models.Video)
			view.PromptStatus = firstNonEmpty(row.PromptStatus, "queued")
			if override := strings.TrimSpace(row.VideoPromptOverride); override != "" {
				view.VideoPrompt, view.Custom = authored(override, true), true
			} else {
				view.VideoPrompt = view.Generated
			}
		}
		view.PromptSubjects = dramaSegmentEditorSubjects(castByID, dramaSegmentAuthoringReferences(settings, meta, draft, castByID), view.VideoPrompt, view.Generated)
		views = append(views, view)
	}
	return views
}

// RequestDramaSegmentPrompts 让文本模型（重新）撰写指定剧情段的完整视频提示词；不影响已有的手动改写。
func (s *Service) RequestDramaSegmentPrompts(userID string, projectID string, episodeID string, req GenerateDramaSegmentsRequest) (map[string]any, error) {
	project, productionRow, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return nil, err
	}
	if dramaStoryboardConfigurationPending(productionRow) {
		return nil, BadAuthRequest("制作配置或本集初次资产提取尚未完成")
	}
	indexes, err := req.segmentIndexes()
	if err != nil {
		return nil, err
	}
	episode, err := s.repo.DramaEpisode(project.ID, episodeID)
	if err != nil {
		return nil, err
	}
	if !dramaGuideActive(productionRow) && productionRow.Status == model.DramaStatusPaused {
		return s.queueDramaSegmentPrompts(productionRow, episode, indexes)
	}
	queued := 0
	// 重试只排队指定段，不修改撰写输入；沿用制作行锁，允许其他段提示词继续运行。
	err = dramaGuideError(s.repo.Transaction(func(tx *repository.Repository) error {
		current, err := tx.DramaProductionForUpdate(projectID)
		if err != nil {
			return err
		}
		guided := dramaGuideActive(current)
		if guided {
			if dramaStoryboardConfigurationPending(current) {
				return repository.ErrDramaGuideChanged
			}
			changing, err := tx.DramaPromptInputsChanging(projectID)
			if err != nil {
				return err
			}
			if changing {
				return dramaGuideConflict("剧本或资产文字正在生成，请完成后再重试提示词")
			}
		} else if dramaGuideActive(productionRow) {
			return repository.ErrDramaGuideChanged
		}
		shots, err := tx.DramaShots(episode.ID)
		if err != nil {
			return err
		}
		known := map[int]bool{}
		for _, shot := range shots {
			known[shot.SegmentIndex] = true
		}
		for _, index := range req.Segments {
			if !known[index] {
				return BadAuthRequest("剧情段不存在")
			}
		}
		if guided {
			queued, err = tx.RequestDramaGuideSegmentPrompts(project.ID, episode.ID, req.Segments)
		} else {
			queued, err = tx.RequestDramaSegmentPrompts(project.ID, episode.ID, req.Segments)
		}
		if err != nil {
			return err
		}
		productionRow = current
		if current.GuideStep == model.DramaGuideAssets {
			return enterDramaStoryForPrompt(tx, current)
		}
		if guided && queued > 0 {
			return tx.UpdateDramaGuideIf(projectID, current.Revision, current.GuideStep, map[string]any{})
		}
		return nil
	}))
	if err != nil {
		return nil, err
	}
	return map[string]any{"queued": queued}, s.requestDramaWork(productionRow)
}

// Explicit prompt requests also resume older projects stopped after initial asset extraction.
func enterDramaStoryForPrompt(tx *repository.Repository, p *model.DramaProduction) error {
	if p.GuideStep != model.DramaGuideAssets {
		return nil
	}
	// The requested segments already exist. Unopened catalog episodes remain dormant.
	if err := deferUnstartedDramaStoryboards(tx, p, ""); err != nil {
		return err
	}
	if err := tx.UpdateDramaGuideIf(p.ProjectID, p.Revision, p.GuideStep, map[string]any{"guide_step": model.DramaGuideStory}); err != nil {
		return err
	}
	p.GuideStep = model.DramaGuideStory
	p.Revision++
	return nil
}

// UpdateDramaSegment 保存或清除一个剧情段的整段视频提示词改写。
func (s *Service) UpdateDramaSegment(userID string, projectID string, episodeID string, index int, req UpdateDramaSegmentRequest) error {
	project, productionRow, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return err
	}
	episode, err := s.repo.DramaEpisode(project.ID, episodeID)
	if err != nil {
		return err
	}
	quickReference := req.PrioritizeReference != "" || req.MentionReference != ""
	if quickReference && (req.ExpectedRevision == nil || req.MentionReference != "" && req.PrioritizeReference != "") {
		return BadAuthRequest("请提交当前段版本并选择一项参考资产操作")
	}
	if !quickReference && req.VideoPromptOverride == nil && req.ReferenceCastIDs == nil && !req.AutoReferences && req.ReferenceImages == nil && req.AudioCastIDs == nil && !req.AutoAudioReferences {
		return BadAuthRequest("没有要保存的修改")
	}
	shots, err := s.repo.DramaShots(episode.ID)
	if err != nil {
		return err
	}
	found := false
	for _, shot := range shots {
		if shot.SegmentIndex == index {
			found = true
			break
		}
	}
	if !found {
		return BadAuthRequest("剧情段不存在")
	}
	if quickReference {
		rows, err := s.repo.DramaSegments(episode.ID)
		if err != nil {
			return err
		}
		var current model.DramaSegment
		for _, row := range rows {
			if row.SegmentIndex == index {
				current = row
				break
			}
		}
		if current.ID == "" {
			return BadAuthRequest("剧情段不存在")
		}
		if req.ExpectedRevision != nil && *req.ExpectedRevision != current.Revision {
			return NewAppError(409, "本段已被更新，请刷新后再保存")
		}
		return s.editPipelineReference(project, productionRow, *episode, shots, rows, current, req)
	}
	fields := map[string]any{}
	var imageIDs []string
	if req.ReferenceImages != nil {
		images, err := s.dramaReferenceImages(userID, *req.ReferenceImages)
		if err != nil {
			return err
		}
		imageIDs = make([]string, 0, len(images))
		for _, image := range images {
			imageIDs = append(imageIDs, image.ResourceID)
		}
		encoded, err := json.Marshal(images)
		if err != nil {
			return err
		}
		fields["reference_images_json"] = string(encoded)
	}
	prompt := ""
	if req.VideoPromptOverride != nil {
		prompt = production.NormalizeReferenceTokens(strings.TrimSpace(*req.VideoPromptOverride))
		if utf8.RuneCountInString(prompt) > dramaMaxSegmentPromptRunes {
			return BadAuthRequest(fmt.Sprintf("段提示词过长（最多 %d 字）", dramaMaxSegmentPromptRunes))
		}
	}
	if err := s.withDramaTextEdit(projectID, req.ExpectedRevision, false, func(tx *repository.Repository) error {
		// Resolve cast IDs under the same production lock as deletion.
		var castIDs []string
		if req.AutoReferences {
			fields["reference_cast_ids_json"] = ""
		} else if req.ReferenceCastIDs != nil {
			ids, err := dramaSegmentReferenceIDs(tx, project.ID, *req.ReferenceCastIDs)
			if err != nil {
				return err
			}
			castIDs = ids
			fields["reference_cast_ids_json"] = encodeStringList(castIDs)
		}
		if req.AutoAudioReferences {
			fields["audio_cast_ids_json"] = ""
		} else if req.AudioCastIDs != nil {
			ids, err := s.dramaSegmentAudioIDs(tx, project.ID, episode.ID, index, *req.AudioCastIDs)
			if err != nil {
				return err
			}
			fields["audio_cast_ids_json"] = encodeStringList(ids)
		}
		rows, err := tx.DramaSegments(episode.ID)
		if err != nil {
			return err
		}
		for _, current := range rows {
			if current.SegmentIndex == index {
				if current.ReferenceOrderJSON != "" && (imageIDs != nil || castIDs != nil) {
					fields["reference_order_json"] = reorderDramaSegmentReferences(current.ReferenceOrderJSON, castIDs, imageIDs)
				}
				return saveDramaSegmentEdits(tx, current, fields, req.VideoPromptOverride != nil, prompt)
			}
		}
		return BadAuthRequest("剧情段不存在")
	}); err != nil {
		if errors.Is(err, repository.ErrDramaSegmentEditConflict) {
			return dramaSegmentChangedError()
		}
		return err
	}
	s.wakeDramaScheduler()
	return nil
}

// saveDramaSegmentEdits records the authored numbering and its selection in the same revision.
func saveDramaSegmentEdits(tx *repository.Repository, current model.DramaSegment, fields map[string]any, editedPrompt bool, prompt string) error {
	referenceChanged := func(key, before string) bool {
		after, present := fields[key]
		return present && after != before
	}
	imagesChanged := referenceChanged("reference_cast_ids_json", current.ReferenceCastIDsJSON) ||
		referenceChanged("reference_images_json", current.ReferenceImagesJSON) ||
		referenceChanged("reference_order_json", current.ReferenceOrderJSON)
	audioChanged := referenceChanged("audio_cast_ids_json", current.AudioCastIDsJSON)
	if !imagesChanged && !audioChanged && !editedPrompt {
		return nil
	}
	if imagesChanged || editedPrompt {
		shots, err := tx.DramaShots(current.EpisodeID)
		if err != nil {
			return err
		}
		casts, err := tx.DramaCasts(current.ProjectID)
		if err != nil {
			return err
		}
		castByID := make(map[string]model.DramaCast, len(casts))
		for _, cast := range casts {
			castByID[cast.ID] = cast
		}
		references := func(row model.DramaSegment) []DramaSegmentReference {
			for _, draft := range buildDramaSegmentDrafts(DramaSettings{}, dramaBibleMeta{}, shots, castByID, []model.DramaSegment{row}) {
				if draft.view.Index == row.SegmentIndex {
					return draft.view.Request.References
				}
			}
			return nil
		}
		before := dramaSegmentPromptLabels(references(current))
		next := current
		if v, ok := fields["reference_cast_ids_json"].(string); ok {
			next.ReferenceCastIDsJSON = v
		}
		if v, ok := fields["reference_images_json"].(string); ok {
			next.ReferenceImagesJSON = v
		}
		if v, ok := fields["reference_order_json"].(string); ok {
			next.ReferenceOrderJSON = v
		}
		after := references(next)
		if imagesChanged && !editedPrompt && dramaSegmentPromptHasReferences(current.VideoPromptOverride) {
			authored := dramaSegmentAuthoredLabels(current, current.VideoPromptOverride, before, true)
			oldRefs := make([]DramaSegmentReference, 0, len(authored))
			for _, ref := range authored {
				old := DramaSegmentReference{Label: ref.Label, Name: ref.Name}
				if id, ok := strings.CutPrefix(ref.Identity, "cast:"); ok {
					old.CastID = id
				} else {
					old.ResourceID = strings.TrimPrefix(ref.Identity, "resource:")
				}
				oldRefs = append(oldRefs, old)
			}
			prompt, err = remapDramaSegmentPromptReferences(current.VideoPromptOverride, oldRefs, after)
			if err != nil {
				return err
			}
			fields["video_prompt_override"] = prompt
		}
		if editedPrompt {
			fields["video_prompt_override"] = prompt
		}
		if err := captureDramaSegmentEditLabels(current, before, after, fields); err != nil {
			return err
		}
		// Asset descriptions and provider reference numbering are compiled again at submission.
		if imagesChanged && !audioChanged && current.PromptStatus == model.DramaMediaReady && current.VideoPrompt != "" {
			authored := dramaSegmentAuthoredLabels(current, current.VideoPrompt, before, false)
			if len(production.UnknownReferenceTokens(current.VideoPrompt, len(authored))) == 0 {
				fields["prompt_status"] = model.DramaMediaReady
			}
		}
	}
	if editedPrompt {
		switch {
		case prompt != "":
			if current.PromptStatus != model.DramaMediaReady || imagesChanged || audioChanged {
				fields["prompt_status"] = model.DramaMediaStale
			}
			fields["prompt_error"] = ""
		case current.PromptStatus == model.DramaPromptReview && !imagesChanged && !audioChanged:
			fields["prompt_status"], fields["prompt_error"] = model.DramaMediaReady, ""
		}
	}
	return tx.SaveDramaSegmentEdits(current, fields)
}

// dramaSegmentReferenceIDs 校验用户指定的参考图：必须是本作品的设定，去重并保持顺序。
func dramaSegmentReferenceIDs(repo *repository.Repository, projectID string, ids []string) ([]string, error) {
	if len(ids) > dramaMaxLinkedAssets {
		return nil, BadAuthRequest(fmt.Sprintf("每段最多指定 %d 个参考设定", dramaMaxLinkedAssets))
	}
	casts, err := repo.DramaCasts(projectID)
	if err != nil {
		return nil, err
	}
	known := map[string]bool{}
	for _, cast := range casts {
		known[cast.ID] = true
	}
	result := []string{}
	for _, id := range ids {
		id = strings.TrimSpace(id)
		if !known[id] {
			return nil, BadAuthRequest("参考设定不存在")
		}
		if !containsString(result, id) {
			result = append(result, id)
		}
	}
	return result, nil
}

// dramaShotCastIDs 返回镜头引用的全部设定：出场角色、关键道具、场景与造型行。
// 出视频时造型会替换本体参考图；放行/等待参考图时也必须包含造型，否则只带文字外观。
func dramaShotCastIDs(shot model.DramaShot) []string {
	ids := append(decodeStringList(shot.CastIDsJSON), decodeStringList(shot.PropIDsJSON)...)
	ids = append(ids, decodeStringList(shot.LookCastIDsJSON)...)
	if shot.SceneCastID != "" {
		ids = append(ids, shot.SceneCastID)
	}
	return ids
}

// dramaInboxSegmentListLimit 在已有待处理条目之外，最多再列出多少条失败剧情段，使列表总数不超过 limit。
func dramaInboxSegmentListLimit(existing, limit int) int {
	if limit <= 0 || existing >= limit {
		return 0
	}
	return limit - existing
}
