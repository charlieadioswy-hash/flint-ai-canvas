package app

import (
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"
)

type DramaGuideView struct {
	Step           string `json:"step"`
	CanConfirm     bool   `json:"canConfirm"`
	BlockingReason string `json:"blockingReason,omitempty"`
}

type UpdateDramaGuideSourceRequest struct {
	ExpectedRevision int64               `json:"expectedRevision"`
	Chapters         []DramaChapterInput `json:"chapters,omitempty"`
	SourceFormat     string              `json:"sourceFormat,omitempty"`
	ReferenceText    *string             `json:"referenceText,omitempty"`
	// 仅供旧客户端提交。引导根据本次正文或现有未移出章节建集。
	SelectedChapters []int `json:"selectedChapters,omitempty"`
}

type ConfirmDramaGuideRequest struct {
	ExpectedStep     string         `json:"expectedStep"`
	ExpectedRevision int64          `json:"expectedRevision"`
	Settings         *DramaSettings `json:"settings,omitempty"`
	EpisodeID        string         `json:"episodeId,omitempty"`
	PlanOnly         bool           `json:"planOnly,omitempty"`
}

func dramaGuideActive(p *model.DramaProduction) bool {
	return p.GuideStep != "" && p.GuideStep != model.DramaGuideCompleted
}

func dramaStoryboardConfigurationPending(p *model.DramaProduction) bool {
	return p.GuideStep == model.DramaGuideConfiguring || p.GuideStep == model.DramaGuideAssets && p.Stage == model.DramaStageBible
}

func dramaGuideAllowsJob(p *model.DramaProduction, kind string) bool {
	if kind == model.DramaJobSegmentVideo {
		return false
	}
	if !dramaGuideActive(p) {
		return true
	}
	switch p.GuideStep {
	case model.DramaGuideAssets:
		return kind == model.DramaJobBible || kind == model.DramaJobCastImage
	case model.DramaGuideStory:
		return kind == model.DramaJobPlan || kind == model.DramaJobScript || kind == model.DramaJobSegmentPrompt || kind == model.DramaJobCastImage || kind == model.DramaJobCastExtract
	default:
		return false
	}
}

func requireDramaGuideComplete(p *model.DramaProduction) error {
	if dramaGuideActive(p) {
		return BadAuthRequest("请先完成文字创作引导，再到制作台进行此操作")
	}
	return nil
}

func dramaGuideConflict(message string) error {
	return NewAppError(http.StatusConflict, message)
}

func dramaGuideError(err error) error {
	if errors.Is(err, repository.ErrDramaGuideChanged) {
		return dramaGuideConflict(err.Error())
	}
	return err
}

// withDramaGuideEdit shares the production revision across guided text edits only.
func (s *Service) withDramaGuideEdit(projectID string, expected *int64, rewindAssets bool, edit func(*repository.Repository) error) error {
	return s.withDramaRevisionEdit(projectID, expected, rewindAssets, false, edit)
}

// Production conversations use the same CAS as the guide without reopening completed guide stages.
func (s *Service) withDramaTextEdit(projectID string, expected *int64, rewindAssets bool, edit func(*repository.Repository) error) error {
	return s.withDramaRevisionEdit(projectID, expected, rewindAssets, true, edit)
}

func (s *Service) withDramaStoryboardEdit(projectID string, expected *int64, productionEdit bool, edit func(*repository.Repository) error) error {
	return s.withDramaRevisionEditDecision(projectID, expected, productionEdit, true, func(tx *repository.Repository) (bool, error) {
		return false, edit(tx)
	})
}

func (s *Service) withDramaRevisionEdit(projectID string, expected *int64, rewindAssets, productionEdit bool, edit func(*repository.Repository) error) error {
	return s.withDramaRevisionEditDecision(projectID, expected, productionEdit, false, func(tx *repository.Repository) (bool, error) {
		return rewindAssets, edit(tx)
	})
}

func (s *Service) withDramaRevisionEditDecision(projectID string, expected *int64, productionEdit, enterStory bool, edit func(*repository.Repository) (bool, error)) error {
	return dramaGuideError(s.repo.Transaction(func(tx *repository.Repository) error {
		p, err := tx.DramaProductionForUpdate(projectID)
		if err != nil {
			return err
		}
		if !dramaGuideActive(p) {
			if expected != nil && (!productionEdit || *expected != p.Revision) {
				return repository.ErrDramaGuideChanged
			}
			if _, err := edit(tx); err != nil {
				return err
			}
			if productionEdit {
				return tx.UpdateDramaGuideIf(projectID, p.Revision, p.GuideStep, map[string]any{})
			}
			return nil
		}
		if expected == nil || *expected != p.Revision {
			return repository.ErrDramaGuideChanged
		}
		if enterStory && dramaStoryboardConfigurationPending(p) {
			return BadAuthRequest("制作配置或本集初次资产提取尚未完成")
		}
		active, err := tx.DramaTextJobsActive(projectID)
		if err != nil {
			return err
		}
		if active {
			return dramaGuideConflict("文字任务正在进行，请完成后再应用修改")
		}
		rewindAssets, err := edit(tx)
		if err != nil {
			return err
		}
		fields := map[string]any{}
		if rewindAssets && p.GuideStep == model.DramaGuideStory {
			fields["guide_step"] = model.DramaGuideAssets
		} else if enterStory && p.GuideStep == model.DramaGuideAssets {
			fields["guide_step"] = model.DramaGuideStory
		}
		return tx.UpdateDramaGuideIf(projectID, p.Revision, p.GuideStep, fields)
	}))
}

func dramaGuideReadiness(repo *repository.Repository, p *model.DramaProduction) (bool, string, error) {
	if !dramaGuideActive(p) {
		return false, "", nil
	}
	active, err := repo.DramaTextJobsActive(p.ProjectID)
	if err != nil {
		return false, "", err
	}
	if active {
		return false, "文字任务正在进行，请稍候", nil
	}
	switch p.GuideStep {
	case model.DramaGuideConfiguring:
		chapters, err := repo.DramaChapters(p.ProjectID)
		if err != nil {
			return false, "", err
		}
		if len(chapters) == 0 {
			return false, "请先保存要改编的故事正文", nil
		}
		return true, "", nil
	case model.DramaGuideAssets:
		if p.Stage == model.DramaStageBible {
			return false, "资产文字设定尚未生成完成", nil
		}
		return true, "", nil
	case model.DramaGuideStory:
		if !p.PlanDone {
			return false, "分集规划尚未完成", nil
		}
		episodes, err := repo.DramaEpisodes(p.ProjectID)
		if err != nil {
			return false, "", err
		}
		if len(episodes) == 0 {
			return false, "尚无可确认的剧集", nil
		}
		started := 0
		for _, episode := range episodes {
			if episode.Stage == model.DramaEpisodeDraft {
				continue
			}
			started++
			if episode.Error != "" || episode.ShotCount == 0 || dramaStageOrder[episode.Stage] < dramaStageOrder[model.DramaEpisodePrompts] {
				return false, fmt.Sprintf("第 %d 集剧本与分镜尚未就绪", episode.Number), nil
			}
			segments, err := repo.DramaSegments(episode.ID)
			if err != nil {
				return false, "", err
			}
			if len(segments) == 0 {
				return false, fmt.Sprintf("第 %d 集尚无剧情段提示词", episode.Number), nil
			}
			for _, segment := range segments {
				if !dramaPromptReady(segment) {
					return false, fmt.Sprintf("第 %d 集视频提示词尚未就绪，请完成撰写或重试", episode.Number), nil
				}
			}
		}
		if started == 0 {
			return false, "请先为一集生成分镜，再确认制作成果", nil
		}
		return true, "", nil
	default:
		return false, "引导阶段无效", nil
	}
}

func (s *Service) dramaGuideView(p *model.DramaProduction) (*DramaGuideView, error) {
	if p.GuideStep == "" {
		return nil, nil
	}
	ready, reason, err := dramaGuideReadiness(s.repo, p)
	if err != nil {
		return nil, err
	}
	return &DramaGuideView{Step: p.GuideStep, CanConfirm: ready, BlockingReason: reason}, nil
}

func (s *Service) validateDramaGuideSettings(userID string, settings DramaSettings) (DramaSettings, error) {
	if err := settings.ValidateStylePrompt(); err != nil {
		return settings, BadAuthRequest(err.Error())
	}
	if err := settings.TextThinking.validate(); err != nil {
		return settings, err
	}
	if err := settings.Storyboard.ValidateDirector(); err != nil {
		return settings, BadAuthRequest(err.Error())
	}
	if err := settings.validateDramaType(); err != nil {
		return settings, err
	}
	settings.MediaMode = DramaMediaManual
	settings = settings.normalized()
	if !production.ValidAspectRatio(settings.AspectRatio) {
		return settings, BadAuthRequest("不支持的画幅：" + settings.AspectRatio)
	}
	if problem := production.ValidateAssetPrompts(settings.Assets); problem != "" {
		return settings, BadAuthRequest(problem)
	}
	if err := s.validateDramaSkills(userID, settings); err != nil {
		return settings, err
	}
	if err := s.validateDramaModelOverrides(userID, settings.Models); err != nil {
		return settings, err
	}
	models, err := s.resolveDramaModels(userID, settings)
	if err != nil {
		return settings, err
	}
	settings.Models = models
	if missing := missingDramaCapabilities(models); len(missing) > 0 {
		return settings, BadAuthRequest("还没有可用的" + strings.Join(missing, "、") + "模型")
	}
	if err := s.validateDramaImageSettings(models, settings.Assets); err != nil {
		return settings, err
	}
	return settings, s.validateDramaVideoSettings(settings)
}

func (s *Service) ConfirmDramaGuide(userID, projectID string, req ConfirmDramaGuideRequest) (DramaSummary, error) {
	project, p, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return DramaSummary{}, err
	}
	settings := parseDramaSettings(p.SettingsJSON)
	selectedEpisodeID := strings.TrimSpace(req.EpisodeID)
	if req.PlanOnly && (req.ExpectedStep != model.DramaGuideAssets || selectedEpisodeID != "" || req.Settings != nil) {
		return DramaSummary{}, BadAuthRequest("自动分集只接受资产阶段与当前制作版本")
	}
	if req.Settings != nil {
		switch req.ExpectedStep {
		case model.DramaGuideConfiguring:
			previous := settings
			settings = *req.Settings
			if err := preserveDramaStyleSelection(&settings, previous); err != nil {
				return DramaSummary{}, err
			}
		case model.DramaGuideAssets:
			if selectedEpisodeID != "" {
				episode, err := s.repo.DramaEpisode(projectID, selectedEpisodeID)
				if err != nil {
					return DramaSummary{}, dramaLookupError(err)
				}
				settings = dramaEpisodeSettings(settings, *episode)
			}
			// 模式弹窗与编排剧本统一提交，只接收本页负责的生成参数。
			settings.Storyboard.GenerationMode = req.Settings.Storyboard.GenerationMode
			settings.Storyboard.DirectorTemplate = req.Settings.Storyboard.DirectorTemplate
			settings.Storyboard.ShotCountMode = req.Settings.Storyboard.ShotCountMode
			settings.Storyboard.TargetShotCount = req.Settings.Storyboard.TargetShotCount
			settings.Models.Image, settings.Models.Video = req.Settings.Models.Image, req.Settings.Models.Video
			settings.AspectRatio, settings.VideoResolution = req.Settings.AspectRatio, req.Settings.VideoResolution
			settings.VideoContinuity = req.Settings.VideoContinuity
		default:
			return DramaSummary{}, BadAuthRequest("只能在确认制作方案时更新设置")
		}
	}
	if req.ExpectedStep == model.DramaGuideConfiguring || req.ExpectedStep == model.DramaGuideAssets && req.Settings != nil {
		if settings, err = s.validateDramaGuideSettings(userID, settings); err != nil {
			return DramaSummary{}, err
		}
		if exhausted, err := s.dramaBudgetExhausted(p); err != nil {
			return DramaSummary{}, err
		} else if exhausted {
			return DramaSummary{}, BadAuthRequest("已达到预算上限，请先提高预算")
		}
	}
	err = s.repo.Transaction(func(tx *repository.Repository) error {
		current, err := tx.DramaProductionForUpdate(projectID)
		if err != nil {
			return err
		}
		if !dramaGuideActive(current) || current.GuideStep != req.ExpectedStep || current.Revision != req.ExpectedRevision {
			return repository.ErrDramaGuideChanged
		}
		ready, reason, err := dramaGuideReadiness(tx, current)
		if err != nil {
			return err
		}
		if !ready {
			return dramaGuideConflict(reason)
		}
		fields := map[string]any{}
		switch current.GuideStep {
		case model.DramaGuideConfiguring:
			var selected *model.DramaEpisode
			if selectedEpisodeID != "" {
				selected, err = tx.DramaEpisode(projectID, selectedEpisodeID)
				if err != nil {
					return dramaLookupError(err)
				}
			}
			chapters, err := tx.DramaChapters(projectID)
			if err != nil {
				return err
			}
			format := production.NormalizeSourceFormat(project.SourceType)
			if format != production.SourceNovel {
				settings.EpisodeMode, settings.ChaptersPerEpisode = DramaEpisodeModeChapter, 1
			}
			previousSettings := parseDramaSettings(current.SettingsJSON)
			episodes, err := rebuildDramaGuideEpisodes(tx, projectID, chapters, format, format, previousSettings, settings, time.Now())
			if err != nil {
				return err
			}
			if err := enqueueDramaInitialAssets(tx, projectID, chapters, episodes, selected); err != nil {
				return err
			}
			fields["settings_json"], fields["status"], fields["pause_reason"] = encodeDramaSettings(settings), model.DramaStatusRunning, ""
			fields["initial_settings_json"] = encodeDramaSettings(settings)
			fields["guide_step"] = model.DramaGuideAssets
		case model.DramaGuideAssets:
			if req.PlanOnly {
				if parseDramaSettings(current.SettingsJSON).EpisodeMode != DramaEpisodeModeAuto || current.PlanDone {
					return dramaGuideConflict("当前作品已不需要智能分集")
				}
				episodes, err := tx.DramaEpisodes(projectID)
				if err != nil {
					return err
				}
				if len(episodes) != 0 {
					return dramaGuideConflict("剧集目录已更新，请打开对应集继续制作")
				}
				// Opening the asset page may advance the guide while the production is paused.
				fields["guide_step"] = model.DramaGuideStory
				break
			}
			if req.Settings != nil && selectedEpisodeID != "" {
				episode, err := tx.DramaEpisode(projectID, selectedEpisodeID)
				if err != nil {
					return dramaLookupError(err)
				}
				if err := tx.UpdateDramaEpisodeSettings(projectID, episode.ID, episode.Revision, encodeDramaSettings(settings)); err != nil {
					return err
				}
			} else if req.Settings != nil {
				fields["settings_json"] = encodeDramaSettings(settings)
				previous := parseDramaSettings(dramaInitialEpisodeSettingsJSON(*current))
				nextInitial := dramaGuideEpisodeInitialSettings(previous, previous, settings)
				fields["initial_settings_json"] = encodeDramaSettings(nextInitial)
				episodes, err := tx.DramaEpisodes(projectID)
				if err != nil {
					return err
				}
				for _, episode := range episodes {
					effective := previous
					if strings.TrimSpace(episode.SettingsJSON) != "" {
						effective = parseDramaSettings(episode.SettingsJSON)
					}
					updated := dramaGuideEpisodeInitialSettings(effective, previous, nextInitial)
					if err := tx.UpdateDramaEpisodeSettings(projectID, episode.ID, episode.Revision, encodeDramaSettings(updated)); err != nil {
						return err
					}
				}
			}
			if err := s.startDramaGuideStoryboard(tx, current, selectedEpisodeID); err != nil {
				return err
			}
			fields["guide_step"] = model.DramaGuideStory
			fields["status"], fields["pause_reason"] = model.DramaStatusRunning, ""
		case model.DramaGuideStory:
			if err := tx.CompleteDramaGuideEpisodes(projectID); err != nil {
				return err
			}
			fields["guide_step"] = model.DramaGuideCompleted
		}
		return tx.UpdateDramaGuideIf(projectID, current.Revision, current.GuideStep, fields)
	})
	if err != nil {
		return DramaSummary{}, dramaGuideError(err)
	}
	s.wakeDramaScheduler()
	return s.DramaSummary(userID, projectID)
}

func (s *Service) UpdateDramaGuideSource(userID, projectID string, req UpdateDramaGuideSourceRequest) (DramaSummary, error) {
	project, p, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return DramaSummary{}, err
	}
	if p.GuideStep != model.DramaGuideConfiguring {
		return DramaSummary{}, BadAuthRequest("正文替换仅限制作方案确认前")
	}
	if req.Chapters == nil && req.ReferenceText != nil {
		return DramaSummary{}, BadAuthRequest("请将作品参考资料和正式正文一并提交")
	}
	previousFormat := production.NormalizeSourceFormat(project.SourceType)
	format := strings.TrimSpace(req.SourceFormat)
	if format == "" {
		format = previousFormat
	} else if format != production.SourceNovel && format != production.SourceScript && format != production.SourceStoryboard {
		return DramaSummary{}, BadAuthRequest("素材类型必须为小说、剧本或分镜")
	}
	expected := req.ExpectedRevision
	err = s.withDramaGuideEdit(projectID, &expected, false, func(tx *repository.Repository) error {
		current, err := tx.DramaProduction(projectID)
		if err != nil {
			return err
		}
		if current.GuideStep != model.DramaGuideConfiguring {
			return repository.ErrDramaGuideChanged
		}
		previousSettings := parseDramaSettings(current.SettingsJSON)
		settings := previousSettings
		if format != production.SourceNovel {
			settings.EpisodeMode, settings.ChaptersPerEpisode = DramaEpisodeModeChapter, 1
		}
		input := req.Chapters
		var existing []model.ProjectUnit
		if req.Chapters == nil {
			stored, err := tx.DramaGuideSourceChapters(projectID)
			if err != nil {
				return err
			}
			existing = make([]model.ProjectUnit, 0, len(stored))
			input = make([]DramaChapterInput, 0, len(stored))
			for _, chapter := range stored {
				if chapter.Status == model.ProjectUnitStatusRemoved {
					continue
				}
				existing = append(existing, chapter)
				input = append(input, DramaChapterInput{Title: chapter.Title, Text: chapter.SourceText})
			}
		}
		now := time.Now()
		chapters, err := prepareDramaGuideSourceChapters(projectID, input, existing, now)
		if err != nil {
			return err
		}
		if req.Chapters == nil {
			selectedIDs := make([]string, 0, len(chapters))
			for _, chapter := range chapters {
				selectedIDs = append(selectedIDs, chapter.ID)
			}
			if err := tx.SetDramaGuideChapterSelection(projectID, selectedIDs); err != nil {
				return err
			}
			if _, err := rebuildDramaGuideEpisodes(tx, projectID, chapters, previousFormat, format, previousSettings, settings, now); err != nil {
				return err
			}
		} else {
			episodes, cursor, done, err := buildDramaGuideDraftEpisodes(projectID, format, chapters, settings, nil, now)
			if err != nil {
				return err
			}
			if req.ReferenceText != nil {
				reference, err := dramaSourceReferenceUnit(projectID, *req.ReferenceText, now)
				if err != nil {
					return err
				}
				if reference != nil {
					chapters = append(chapters, *reference)
				}
			}
			if err := tx.ReplaceDramaGuideSource(projectID, format, chapters, episodes, cursor, done, req.ReferenceText != nil); err != nil {
				return err
			}
		}
		return tx.UpdateDramaGuideDraftFields(projectID, map[string]any{"settings_json": encodeDramaSettings(settings)})
	})
	if err != nil {
		return DramaSummary{}, err
	}
	return s.DramaSummary(userID, projectID)
}

// 同一组原文章节沿用草稿集的身份。重建使用当前初始配置，作品素材类型不变时保留各集的类型。
func rebuildDramaGuideEpisodes(tx *repository.Repository, projectID string, chapters []model.ProjectUnit, previousFormat, format string, previousSettings, settings DramaSettings, now time.Time) ([]model.DramaEpisode, error) {
	if settings.EpisodeMode != DramaEpisodeModeChapter || len(chapters) == 0 {
		return nil, tx.ResetDramaGuideEpisodes(projectID, format, nil, 0, settings.EpisodeMode == DramaEpisodeModeChapter)
	}
	existing, err := tx.DramaEpisodes(projectID)
	if err != nil {
		return nil, err
	}
	var boundaries []int
	if previousFormat == format && previousSettings.EpisodeMode == settings.EpisodeMode && previousSettings.ChaptersPerEpisode == settings.ChaptersPerEpisode {
		boundaries = dramaGuideEpisodeBoundaries(chapters, existing, settings)
	}
	episodes, cursor, done, err := buildDramaGuideDraftEpisodes(projectID, format, chapters, settings, boundaries, now)
	if err != nil {
		return nil, err
	}
	byChapters := make(map[string]*model.DramaEpisode, len(existing))
	for i := range existing {
		episode := &existing[i]
		byChapters[encodeStringList(decodeStringList(episode.ChapterIDsJSON))] = episode
	}
	for i := range episodes {
		episode := &episodes[i]
		if previous := byChapters[episode.ChapterIDsJSON]; previous != nil {
			episode.ID, episode.CreatedAt = previous.ID, previous.CreatedAt
			episode.Revision = previous.Revision + 1
			if previousFormat == format {
				episode.SourceFormat = previous.SourceFormat
			}
		}
	}
	if err := tx.ResetDramaGuideEpisodes(projectID, format, episodes, cursor, done); err != nil {
		return nil, err
	}
	return episodes, nil
}

// 现有分集按集号覆盖完整正文时保留边界，避免把显式追加的草稿并回前一集。
func dramaGuideEpisodeBoundaries(chapters []model.ProjectUnit, episodes []model.DramaEpisode, settings DramaSettings) []int {
	boundaries := make([]int, 0, len(episodes))
	covered := 0
	for _, episode := range episodes {
		// 单独保存制作设置不重建目录，已有集的快照才是生成该分组时的设置。
		if episode.SettingsJSON != "" {
			previous := parseDramaSettings(episode.SettingsJSON)
			if previous.EpisodeMode != settings.EpisodeMode || previous.ChaptersPerEpisode != settings.ChaptersPerEpisode {
				return nil
			}
		}
		ids := decodeStringList(episode.ChapterIDsJSON)
		if len(ids) == 0 || covered+len(ids) > len(chapters) {
			return nil
		}
		for i, id := range ids {
			if chapters[covered+i].ID != id {
				return nil
			}
		}
		covered += len(ids)
		boundaries = append(boundaries, covered)
	}
	if covered != len(chapters) {
		return nil
	}
	return boundaries
}

func buildDramaGuideDraftEpisodes(projectID, format string, chapters []model.ProjectUnit, settings DramaSettings, boundaries []int, now time.Time) ([]model.DramaEpisode, int, bool, error) {
	if settings.EpisodeMode != DramaEpisodeModeChapter {
		return nil, 0, false, nil
	}
	var episodes []model.DramaEpisode
	if len(boundaries) == 0 {
		var err error
		episodes, err = groupDramaChapterEpisodesForStage(projectID, 1, chapters, settings.ChaptersPerEpisode, format, now, model.DramaEpisodeDraft)
		if err != nil {
			return nil, 0, false, err
		}
	} else {
		episodes = make([]model.DramaEpisode, 0, len(boundaries))
		start := 0
		for i, end := range boundaries {
			episode, err := newDramaChapterGroupEpisode(projectID, i+1, chapters[start:end], format, now, model.DramaEpisodeDraft)
			if err != nil {
				return nil, 0, false, err
			}
			episodes = append(episodes, episode)
			start = end
		}
	}
	initializeDramaEpisodeSettings(episodes, encodeDramaSettings(settings))
	return episodes, len(chapters), true, nil
}

func prepareDramaGuideSourceChapters(projectID string, input []DramaChapterInput, existing []model.ProjectUnit, now time.Time) ([]model.ProjectUnit, error) {
	if len(input) == 0 || len(input) > dramaMaxChapters {
		return nil, BadAuthRequest("章节数量必须在 1 到 3000 之间")
	}
	chapters := make([]model.ProjectUnit, 0, len(input))
	totalRunes := 0
	for index, item := range input {
		text := strings.TrimSpace(strings.ReplaceAll(item.Text, "\r\n", "\n"))
		runes := utf8.RuneCountInString(text)
		if runes > dramaMaxChapterRunes {
			return nil, BadAuthRequest("单章不能超过 6 万字，请检查章节拆分")
		}
		if runes > production.ScriptSourceChapterRunes {
			return nil, BadAuthRequest(fmt.Sprintf("第 %d 章原文 %d 字，单章不超过 %d 字，请检查章节拆分", index+1, runes, production.ScriptSourceChapterRunes))
		}
		totalRunes += runes
		chapter := model.ProjectUnit{ID: newID(), ProjectID: projectID, Kind: model.ProjectUnitKindChapter, Title: truncateRunes(firstNonEmpty(strings.TrimSpace(item.Title), fmt.Sprintf("第 %d 章", index+1)), 200), SourceText: text, WordCount: runes, Status: model.ProjectUnitStatusReady, Position: index, CreatedAt: now, UpdatedAt: now}
		if existing != nil {
			// 元数据重建沿用原始位置，跳过已移出的原文也不会合并原本不相邻的章节。
			chapter.ID, chapter.CreatedAt, chapter.Position = existing[index].ID, existing[index].CreatedAt, existing[index].Position
		}
		chapters = append(chapters, chapter)
	}
	if totalRunes == 0 {
		return nil, BadAuthRequest("原文为空")
	}
	if totalRunes > dramaMaxNovelRunes {
		return nil, BadAuthRequest("原文不能超过 600 万字")
	}
	return chapters, nil
}
