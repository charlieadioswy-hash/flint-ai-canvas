package app

import (
	"context"
	"errors"
	"fmt"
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

// 逐集追加、插入与删除集、原文与镜头编辑、上传锁定参考图。修改只把受影响的下游标记过期，不会自动花钱重做媒体。

// AddDramaEpisode 新增一集：这段原文直接成为新的一集。简易制作台先存草稿，从主体开始制作。
// 不指定锚点时追加到末尾；指定时插到那一集之前或之后，后续集号顺延。
func (s *Service) AddDramaEpisode(userID, projectID string, req AddDramaEpisodeRequest) (DramaEpisodeDetail, error) {
	project, productionRow, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return DramaEpisodeDetail{}, err
	}
	if req.ExpectedRevision == nil {
		return DramaEpisodeDetail{}, BadAuthRequest("请刷新作品当前版本后再新建分集")
	}
	text := strings.TrimSpace(strings.ReplaceAll(req.Text, "\r\n", "\n"))
	runes := utf8.RuneCountInString(text)
	if runes == 0 {
		return DramaEpisodeDetail{}, BadAuthRequest("本集原文不能为空")
	}
	passthrough := parseDramaSettings(productionRow.SettingsJSON).Passthrough
	if req.Passthrough != nil {
		passthrough = *req.Passthrough
	}
	passthrough = passthrough && req.SourceFormat == production.SourceStoryboard
	if passthrough {
		if runes > dramaMaxChapterRunes {
			return DramaEpisodeDetail{}, BadAuthRequest("单集分镜表不能超过 6 万字")
		}
		if _, err := production.ParsePassthroughStoryboard(text); err != nil {
			return DramaEpisodeDetail{}, BadAuthRequest(err.Error())
		}
	} else if runes > production.ScriptSourceChapterRunes {
		return DramaEpisodeDetail{}, BadAuthRequest(fmt.Sprintf("本集原文 %d 字，单集不超过 %d 字，请拆成多集分别添加", runes, production.ScriptSourceChapterRunes))
	}
	title := strings.TrimSpace(req.Title)
	if utf8.RuneCountInString(title) > 60 {
		return DramaEpisodeDetail{}, BadAuthRequest("集标题不能超过 60 字")
	}
	var placement *repository.DramaEpisodePlacement
	if anchorID := strings.TrimSpace(req.AnchorEpisodeID); anchorID != "" {
		if req.Position != "before" && req.Position != "after" {
			return DramaEpisodeDetail{}, BadAuthRequest("请选择插入到这一集之前还是之后")
		}
		placement = &repository.DramaEpisodePlacement{AnchorEpisodeID: anchorID, Before: req.Position == "before"}
		if err := requireDramaGuideComplete(productionRow); err != nil {
			return DramaEpisodeDetail{}, err
		}
		// 插入会给后续集改号，继续与调度共用租约；末尾追加只需要作品行锁和版本校验。
		release, err := s.lockDramaSchedule(project.ID)
		if err != nil {
			return DramaEpisodeDetail{}, err
		}
		defer release()
	}
	// 标题留空时由事务按最终集号取默认标题。
	now := time.Now()
	chapter := model.ProjectUnit{ID: newID(), ProjectID: project.ID, Kind: model.ProjectUnitKindChapter, Title: title, SourceText: text, WordCount: runes, Status: model.ProjectUnitStatusReady, CreatedAt: now, UpdatedAt: now}
	episode := newDramaChapterEpisode(project.ID, 0, chapter, production.NormalizeSourceFormat(req.SourceFormat), now)
	episode.Passthrough = passthrough
	if req.CreateDraft {
		episode.Stage = model.DramaEpisodeDraft
	} else {
		episode.ScriptRequested = true
	}
	err = s.withDramaTextEdit(project.ID, req.ExpectedRevision, false, func(tx *repository.Repository) error {
		current, err := tx.DramaProduction(project.ID)
		if err != nil {
			return err
		}
		if current.UserID != userID {
			return dramaLookupError(gorm.ErrRecordNotFound)
		}
		if _, err := tx.ProjectForUser(userID, project.ID); err != nil {
			return dramaLookupError(err)
		}
		if placement != nil {
			if err := requireDramaGuideComplete(current); err != nil {
				return err
			}
		} else {
			switch current.GuideStep {
			case "", model.DramaGuideAssets, model.DramaGuideStory, model.DramaGuideCompleted:
			case model.DramaGuideConfiguring:
				if !req.CreateDraft {
					return BadAuthRequest("制作方案确认前只能追加分集草稿")
				}
			default:
				return BadAuthRequest("请先确认制作方案")
			}
		}
		episode.SettingsJSON = dramaInitialEpisodeSettingsJSON(*current)
		if current.GuideStep == model.DramaGuideConfiguring {
			episode.SettingsJSON = current.SettingsJSON
		}
		if err := tx.AddDramaEpisodeSource(project.ID, &chapter, &episode, placement); err != nil {
			return err
		}
		// 活动引导保留阶段门禁；已完成作品重新交给调度，暂停中的保持暂停。
		if !req.CreateDraft && !dramaGuideActive(current) && current.Status == model.DramaStatusCompleted {
			return tx.UpdateDramaGuideDraftFields(project.ID, map[string]any{"status": model.DramaStatusRunning, "stage": model.DramaStageProduce})
		}
		return nil
	})
	if err != nil {
		switch {
		case errors.Is(err, repository.ErrDramaPlanPending):
			if placement != nil {
				return DramaEpisodeDetail{}, BadAuthRequest("前面的章节还在分集规划，完成后再插入新的一集")
			}
			return DramaEpisodeDetail{}, BadAuthRequest("前面的章节还在分集规划，完成后再追加新的一集")
		case errors.Is(err, gorm.ErrRecordNotFound):
			return DramaEpisodeDetail{}, NewAppError(http.StatusNotFound, "要插入位置旁的那一集不存在或已删除，请刷新后重试")
		}
		return DramaEpisodeDetail{}, err
	}
	if !req.CreateDraft {
		s.wakeDramaScheduler()
	}
	return s.DramaEpisodeDetail(userID, projectID, episode.ID)
}

// DeleteDramaEpisode 删除一集：剧本、分镜、剧情段、段视频与成片的版本和调度作业一并删除，后续集号前移一位；
// 原文保留在原著目录；引导和按章分集作品将本集独有的章节标记为移出制作。
// 这一集生成过视频时 confirm 必须是“第 N 集”（不计空白），否则返回 409 drama_episode_confirm_required。
func (s *Service) DeleteDramaEpisode(userID, projectID, episodeID, confirm string) error {
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return err
	}
	release, err := s.lockDramaSchedule(project.ID)
	if err != nil {
		return err
	}
	err = s.deleteDramaEpisode(project.ID, strings.TrimSpace(episodeID), confirm)
	release()
	if err != nil {
		return err
	}
	// 删掉的可能是最后一集未完成的，交给调度循环重新判断作品是否全部完成。
	s.wakeDramaScheduler()
	return nil
}

func (s *Service) deleteDramaEpisode(projectID, episodeID, confirm string) error {
	var want string
	err := s.repo.Transaction(func(tx *repository.Repository) error {
		current, err := tx.DramaProductionForUpdate(projectID)
		if err != nil {
			return err
		}
		episode, err := tx.DramaEpisode(projectID, episodeID)
		if err != nil {
			return err
		}
		want = model.DramaEpisodeDefaultTitle(episode.Number)
		confirmed := strings.TrimSpace(confirm) != ""
		// 集号可能刚因插入或删除变动：确认文字必须对上当前集号，对不上要求重新确认，不按旧集号删除。
		if confirmed && strings.Join(strings.Fields(confirm), "") != strings.Join(strings.Fields(want), "") {
			return dramaEpisodeConfirmError(want, fmt.Sprintf("确认文字不一致，请输入“%s”", want))
		}
		episodes, err := tx.DramaEpisodeChapterRefs(projectID)
		if err != nil {
			return err
		}
		shared := map[string]bool{}
		for _, other := range episodes {
			if other.ID == episode.ID {
				continue
			}
			for _, id := range decodeStringList(other.ChapterIDsJSON) {
				shared[id] = true
			}
		}
		var release []string
		for _, id := range decodeStringList(episode.ChapterIDsJSON) {
			if !shared[id] {
				release = append(release, id)
			}
		}
		if err := protectDramaInitialAssetsSource(tx, current, episodeID, release); err != nil {
			return err
		}
		return tx.DeleteDramaEpisode(current, episode, release, confirmed)
	})
	switch {
	case err == nil:
		return nil
	case errors.Is(err, gorm.ErrRecordNotFound):
		return NewAppError(http.StatusNotFound, "这一集不存在或已删除，请刷新后重试")
	case errors.Is(err, repository.ErrDramaPlanPending):
		return BadAuthRequest("前面的章节还在分集规划，完成后再删除")
	case errors.Is(err, repository.ErrDramaLastEpisode):
		return BadAuthRequest("作品至少保留一集；不再需要这部作品时，可以在作品列表里删除整部作品")
	case errors.Is(err, repository.ErrDramaEpisodeBusy):
		return NewAppError(http.StatusConflict, "本集还有已提交的生成任务在进行，等它们完成后再删除；暂停制作不会中断已提交的任务")
	case errors.Is(err, repository.ErrDramaEpisodeConfirmRequired):
		return dramaEpisodeConfirmError(want, fmt.Sprintf("%s生成过分镜视频，删除后视频与成片无法恢复；请输入“%s”确认删除", want, want))
	}
	return err
}

func protectDramaInitialAssetsSource(tx *repository.Repository, current *model.DramaProduction, episodeID string, releaseChapterIDs []string) error {
	if current.GuideStep != model.DramaGuideAssets || current.Stage != model.DramaStageBible {
		return nil
	}
	job, err := tx.LatestDramaJob(current.ProjectID, model.DramaJobBible, "")
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	switch job.Status {
	case model.DramaJobQueued, model.DramaJobRunning, model.DramaJobFailed:
	default:
		return nil
	}
	// 首次提取的集和原文只记录在作品级作业的 payload 中，失败后也会按原范围重试。
	source, err := dramaInitialAssets(job)
	if err != nil || source == nil {
		return err
	}
	losesSourceChapter := slices.ContainsFunc(releaseChapterIDs, func(id string) bool {
		return slices.Contains(source.SourceChapterIDs, id)
	})
	if slices.Contains(source.SourceEpisodeIDs, episodeID) || losesSourceChapter {
		return dramaGuideConflict("本集是首次资产提取的正文，请完成资产提取后再删除")
	}
	return nil
}

func dramaEpisodeConfirmError(confirmText, message string) *AppError {
	err := NewAppError(http.StatusConflict, message)
	err.Reason = ReasonDramaEpisodeConfirmRequired
	err.Details = map[string]any{"confirmText": confirmText}
	return err
}

// dramaScheduleLockWait 是插入、删除集等待调度循环让出作品租约的上限；一轮调度通常在秒级内结束。
const dramaScheduleLockWait = 10 * time.Second

// lockDramaSchedule 取得与调度循环相同的作品租约，结构性修改期间不会有一轮调度基于旧的集列表派发或回写。
func (s *Service) lockDramaSchedule(projectID string) (func(), error) {
	ctx, cancel := context.WithTimeout(context.Background(), dramaScheduleLockWait)
	defer cancel()
	release, err := s.coordinator.AcquireWithWait(ctx, "drama:"+projectID, 1, dramaLeaseTTL)
	if errors.Is(err, context.DeadlineExceeded) {
		return nil, NewAppError(http.StatusConflict, "调度正在处理这部作品，请稍后再试")
	}
	if err != nil {
		return nil, err
	}
	return release, nil
}

// DramaChapterOutline 返回原著目录及章节关联的分集。共享章节列出全部关联，其余章节只返回第一集。
func (s *Service) DramaChapterOutline(userID, projectID string) ([]DramaChapterRef, error) {
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return nil, err
	}
	units, err := s.repo.DramaChapterOutline(project.ID)
	if err != nil {
		return nil, err
	}
	episodes, err := s.repo.DramaEpisodes(project.ID)
	if err != nil {
		return nil, err
	}
	episodesByChapter := map[string][]*model.DramaEpisode{}
	for i := range episodes {
		episode := &episodes[i]
		for _, id := range decodeStringList(episode.ChapterIDsJSON) {
			episodesByChapter[id] = append(episodesByChapter[id], episode)
		}
	}
	result := make([]DramaChapterRef, 0, len(units))
	for _, unit := range units {
		chapter := DramaChapterRef{
			ID: unit.ID, Title: unit.Title, Position: unit.Position, WordCount: unit.WordCount,
			Reserved: unit.Status == model.ProjectUnitStatusReserved, Removed: unit.Status == model.ProjectUnitStatusRemoved,
		}
		owners := episodesByChapter[unit.ID]
		if len(owners) > 0 {
			chapter.EpisodeID, chapter.EpisodeNumber = owners[0].ID, owners[0].Number
		}
		if len(owners) > 1 {
			chapter.EpisodeIDs = make([]string, len(owners))
			for i, owner := range owners {
				chapter.EpisodeIDs[i] = owner.ID
			}
		}
		result = append(result, chapter)
	}
	return result, nil
}

// ProduceDramaChapters 把预留的原著章节加入制作：按章节顺序建成新的集追加在末尾，调度循环随后为它们写剧本；
// 引导中服从当前阶段门禁，不重做作品圣经；新资产在剧本阶段即时建档。暂停中的制作保持暂停。
func (s *Service) ProduceDramaChapters(userID, projectID string, req ProduceDramaChaptersRequest) (ProduceDramaChaptersResult, error) {
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return ProduceDramaChaptersResult{}, err
	}
	if req.ExpectedRevision == nil {
		return ProduceDramaChaptersResult{}, BadAuthRequest("请刷新作品当前版本后再加入制作")
	}
	if len(req.ChapterIDs) == 0 || len(req.ChapterIDs) > dramaMaxChapters {
		return ProduceDramaChaptersResult{}, BadAuthRequest("请选择要加入制作的章节")
	}
	if req.ChaptersPerEpisode < 0 || req.ChaptersPerEpisode > dramaMaxChaptersPerEpisode {
		return ProduceDramaChaptersResult{}, BadAuthRequest(fmt.Sprintf("每集章数需为 1 到 %d", dramaMaxChaptersPerEpisode))
	}
	wanted := make(map[string]bool, len(req.ChapterIDs))
	for _, id := range req.ChapterIDs {
		if id == "" || id != strings.TrimSpace(id) || wanted[id] {
			return ProduceDramaChaptersResult{}, BadAuthRequest("章节范围包含空白或重复项")
		}
		wanted[id] = true
	}
	result := ProduceDramaChaptersResult{}
	err = s.withDramaTextEdit(project.ID, req.ExpectedRevision, false, func(tx *repository.Repository) error {
		current, err := tx.DramaProduction(project.ID)
		if err != nil {
			return err
		}
		if current.UserID != userID {
			return dramaLookupError(gorm.ErrRecordNotFound)
		}
		currentProject, err := tx.ProjectForUser(userID, project.ID)
		if err != nil {
			return dramaLookupError(err)
		}
		if current.GuideStep != "" && current.GuideStep != model.DramaGuideAssets && current.GuideStep != model.DramaGuideStory && current.GuideStep != model.DramaGuideCompleted {
			return BadAuthRequest("请先确认制作方案；配置阶段请保存制作范围")
		}
		units, err := tx.DramaChapterOutline(project.ID)
		if err != nil {
			return err
		}
		passthrough := parseDramaSettings(current.SettingsJSON).Passthrough && currentProject.SourceType == production.SourceStoryboard
		chosen := make([]model.ProjectUnit, 0, len(wanted))
		for _, unit := range units {
			if !wanted[unit.ID] {
				continue
			}
			if unit.Status != model.ProjectUnitStatusReserved {
				return BadAuthRequest(fmt.Sprintf("“%s”已在制作中", unit.Title))
			}
			if passthrough {
				full, err := tx.ProjectUnit(project.ID, unit.ID)
				if err != nil {
					return err
				}
				if _, err := production.ParsePassthroughStoryboard(full.SourceText); err != nil {
					return BadAuthRequest(unit.Title + "：" + err.Error())
				}
			} else if unit.WordCount > production.ScriptSourceChapterRunes {
				return BadAuthRequest(fmt.Sprintf("第 %d 章原文 %d 字，单章不超过 %d 字，请先修改原文拆开", unit.Position+1, unit.WordCount, production.ScriptSourceChapterRunes))
			}
			chosen = append(chosen, unit)
		}
		if len(chosen) == 0 || len(chosen) != len(wanted) {
			return BadAuthRequest("选择的章节不存在，请刷新后重试")
		}
		perEpisode := req.ChaptersPerEpisode
		if perEpisode == 0 {
			perEpisode = max(1, parseDramaSettings(current.SettingsJSON).ChaptersPerEpisode)
		}
		format := production.NormalizeSourceFormat(currentProject.SourceType)
		if format != production.SourceNovel {
			perEpisode = 1
		}
		episodes, err := groupDramaChapterEpisodes(project.ID, 0, chosen, perEpisode, format, time.Now())
		if err != nil {
			return err
		}
		for i := range episodes {
			episodes[i].Passthrough = passthrough
			episodes[i].ScriptRequested = true
		}
		initializeDramaEpisodeSettings(episodes, dramaInitialEpisodeSettingsJSON(*current))
		ids := make([]string, 0, len(chosen))
		for _, unit := range chosen {
			ids = append(ids, unit.ID)
		}
		if err := tx.ProduceDramaChapters(project.ID, ids, episodes); err != nil {
			if errors.Is(err, repository.ErrDramaPlanPending) {
				return BadAuthRequest("分集规划尚未完成，请完成后再加入预留章节")
			}
			if errors.Is(err, repository.ErrDramaChaptersChanged) {
				return dramaGuideConflict("章节状态已变化，请刷新后重试")
			}
			return err
		}
		if !dramaGuideActive(current) && current.Status == model.DramaStatusCompleted {
			if err := tx.UpdateDramaGuideDraftFields(project.ID, map[string]any{"status": model.DramaStatusRunning, "stage": model.DramaStageProduce}); err != nil {
				return err
			}
		}
		result.EpisodeIDs, result.Revision = make([]string, 0, len(episodes)), current.Revision+1
		for _, episode := range episodes {
			result.EpisodeIDs = append(result.EpisodeIDs, episode.ID)
		}
		return nil
	})
	if err != nil {
		return ProduceDramaChaptersResult{}, err
	}
	s.wakeDramaScheduler()
	return result, nil
}

// UpdateDramaChapter 修改原文；已写好的剧本保持不变，用户确认后点重新改编才会按新原文重写。
func (s *Service) UpdateDramaChapter(userID, projectID, chapterID string, req UpdateDramaChapterRequest) (model.ProjectUnit, error) {
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return model.ProjectUnit{}, err
	}
	unit, err := s.repo.ProjectUnit(project.ID, chapterID)
	if err != nil {
		return model.ProjectUnit{}, err
	}
	if unit.Kind != model.ProjectUnitKindChapter {
		return model.ProjectUnit{}, BadAuthRequest("只能修改原文章节")
	}
	fields := map[string]any{}
	if req.Title != nil {
		title := strings.TrimSpace(*req.Title)
		if title == "" || utf8.RuneCountInString(title) > 200 {
			return model.ProjectUnit{}, BadAuthRequest("章节标题需为 1 到 200 字")
		}
		fields["title"], unit.Title = title, title
	}
	if req.Text != nil {
		text := strings.TrimSpace(strings.ReplaceAll(*req.Text, "\r\n", "\n"))
		runes := utf8.RuneCountInString(text)
		if runes == 0 {
			return model.ProjectUnit{}, BadAuthRequest("原文不能为空")
		}
		limit := max(production.ScriptSourceChapterRunes, unit.WordCount)
		episodes, err := s.repo.DramaEpisodes(project.ID)
		if err != nil {
			return model.ProjectUnit{}, err
		}
		for _, ep := range episodes {
			if ep.Passthrough && containsString(decodeStringList(ep.ChapterIDsJSON), chapterID) {
				limit = dramaMaxChapterRunes
				if _, err := production.ParsePassthroughStoryboard(text); err != nil {
					return model.ProjectUnit{}, BadAuthRequest(err.Error())
				}
				break
			}
		}
		if runes > limit {
			return model.ProjectUnit{}, BadAuthRequest(fmt.Sprintf("原文 %d 字，超过单集上限 %d 字，请拆成多集", runes, limit))
		}
		fields["source_text"], fields["word_count"] = text, runes
		unit.SourceText, unit.WordCount = text, runes
	}
	if len(fields) == 0 {
		return *unit, nil
	}
	if err := s.withDramaTextEdit(projectID, req.ExpectedRevision, false, func(tx *repository.Repository) error {
		active, err := tx.DramaTextJobsActive(projectID)
		if err != nil {
			return err
		}
		if active {
			return dramaGuideConflict("文字任务正在进行，请完成后再修改正文")
		}
		return tx.UpdateDramaChapterSource(project.ID, unit.ID, fields)
	}); err != nil {
		return model.ProjectUnit{}, err
	}
	return *unit, nil
}

// UpdateDramaEpisode 修改集标题或素材类型；素材类型在下次重新改编时生效。
func (s *Service) UpdateDramaEpisode(userID, projectID, episodeID string, req UpdateDramaEpisodeRequest) (model.DramaEpisode, error) {
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return model.DramaEpisode{}, err
	}
	episode, err := s.repo.DramaEpisode(project.ID, episodeID)
	if err != nil {
		return model.DramaEpisode{}, err
	}
	fields := map[string]any{}
	if req.Title != nil {
		title := strings.TrimSpace(*req.Title)
		if title == "" || utf8.RuneCountInString(title) > 60 {
			return model.DramaEpisode{}, BadAuthRequest("集标题需为 1 到 60 字")
		}
		fields["title"], episode.Title = title, title
	}
	if req.SourceFormat != nil {
		format := strings.TrimSpace(*req.SourceFormat)
		if format != production.SourceNovel && format != production.SourceScript && format != production.SourceStoryboard {
			return model.DramaEpisode{}, BadAuthRequest("素材类型无效")
		}
		fields["source_format"], episode.SourceFormat = format, format
		if format != production.SourceStoryboard {
			fields["passthrough"], episode.Passthrough = false, false
		}
	}
	if len(fields) == 0 {
		return *episode, nil
	}
	if err := s.withDramaGuideEdit(projectID, req.ExpectedRevision, false, func(tx *repository.Repository) error {
		return tx.UpdateDramaEpisodeMeta(episode.ID, fields)
	}); err != nil {
		return model.DramaEpisode{}, err
	}
	return *episode, nil
}

// InsertDramaShot 在指定镜头前或后插入一个空镜头，沿用其场景与出场角色，归入同一剧情段。
func (s *Service) InsertDramaShot(userID, projectID, shotID string, req InsertDramaShotRequest) (model.DramaShot, error) {
	project, productionRow, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return model.DramaShot{}, err
	}
	if req.Position != "after" && req.Position != "before" && req.Position != "segment_after" {
		return model.DramaShot{}, BadAuthRequest("请选择插入到镜头之前还是之后")
	}
	var shot model.DramaShot
	if err := s.repo.Transaction(func(tx *repository.Repository) error {
		currentProduction, err := tx.DramaProductionForUpdate(project.ID)
		if err != nil {
			return err
		}
		anchor, err := tx.DramaShot(project.ID, shotID)
		if err != nil {
			return err
		}
		position := anchor.Position
		if req.Position == "after" {
			position++
		}
		shots, err := tx.DramaShots(anchor.EpisodeID)
		if err != nil {
			return err
		}
		if len(shots) >= production.MaxScriptShots {
			return BadAuthRequest(fmt.Sprintf("单集最多 %d 个镜头", production.MaxScriptShots))
		}
		episode, err := tx.DramaEpisode(project.ID, anchor.EpisodeID)
		if err != nil {
			return err
		}
		settings := dramaEpisodeSettings(parseDramaSettings(currentProduction.SettingsJSON), *episode)
		now := time.Now()
		shot = model.DramaShot{
			ID: newID(), ProjectID: project.ID, EpisodeID: anchor.EpisodeID, Position: position, SegmentIndex: anchor.SegmentIndex, SegmentTitle: anchor.SegmentTitle,
			StoryIndex: anchor.StoryIndex, StoryTitle: anchor.StoryTitle,
			Scene: anchor.Scene, SceneCastID: anchor.SceneCastID, CastIDsJSON: firstNonEmpty(anchor.CastIDsJSON, "[]"), PropIDsJSON: "[]",
			ShotSize: anchor.ShotSize, Camera: "固定", Transition: production.TransitionCut, DurationMs: settings.Storyboard.ShotMs(0, ""), CreatedAt: now, UpdatedAt: now,
		}
		if req.Position == "segment_after" {
			for _, item := range shots {
				if item.SegmentIndex == anchor.SegmentIndex {
					shot.Position = item.Position + 1
				}
			}
			shot.SegmentIndex++
			shot.SegmentTitle = ""
			shot.SourceNumber = ""
			if err := tx.InsertDramaSegmentShot(shot); err != nil {
				return err
			}
			return tx.AdvanceDramaGuideRevision(project.ID)
		}
		if err := tx.InsertDramaShot(shot); err != nil {
			return err
		}
		return tx.AdvanceDramaGuideRevision(project.ID)
	}); err != nil {
		return model.DramaShot{}, err
	}
	return shot, s.reopenDrama(productionRow)
}

// DeleteDramaShot 删除一个镜头，空段和后续序号在同一个事务内更新。
func (s *Service) DeleteDramaShot(userID, projectID, shotID string) error {
	project, productionRow, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return err
	}
	if err := s.repo.Transaction(func(tx *repository.Repository) error {
		if _, err := tx.DramaProductionForUpdate(project.ID); err != nil {
			return err
		}
		shot, err := tx.DramaShot(project.ID, shotID)
		if err != nil {
			return err
		}
		shots, err := tx.DramaShots(shot.EpisodeID)
		if err != nil {
			return err
		}
		inSegment := 0
		for _, item := range shots {
			if item.SegmentIndex == shot.SegmentIndex {
				inSegment++
			}
		}
		if inSegment <= 1 {
			return BadAuthRequest("这是当前剧情段唯一的镜头，可以修改镜头，或重新编排本集")
		}
		if err := checkDramaStoryEdit(shots, shot.StoryIndex, -shot.DurationMs); err != nil {
			return err
		}
		if err := tx.DeleteDramaShot(*shot); err != nil {
			return err
		}
		return tx.AdvanceDramaGuideRevision(project.ID)
	}); err != nil {
		return err
	}
	return s.reopenDrama(productionRow)
}

// SetDramaCastImage 设置视频使用的主体参考图。采用素材库、上传或画布图片会锁定参考图，采用历史版本沿用当前锁定状态。
func (s *Service) SetDramaCastImage(userID, projectID, castID string, req SetDramaCastImageRequest) (map[string]any, error) {
	project, err := s.repo.ProjectForUser(userID, strings.TrimSpace(projectID))
	if err != nil {
		return nil, dramaLookupError(err)
	}
	if takeID := strings.TrimSpace(req.TakeID); takeID != "" {
		return s.adoptDramaCastImageTake(userID, project.ID, castID, takeID, req)
	}
	if strings.TrimSpace(req.SourceViewID) != "" {
		return nil, BadAuthRequest("请指定要采用的历史版本")
	}
	source := strings.TrimSpace(req.Source)
	resourceID := strings.TrimSpace(req.ResourceID)
	if resourceID == "" {
		return nil, BadAuthRequest("请先上传图片")
	}
	if source != "" && source != "upload" && source != "canvas" {
		return nil, BadAuthRequest("参考图来源无效")
	}
	var cast *model.DramaCast
	affected, unchanged := 0, false
	err = s.repo.Transaction(func(tx *repository.Repository) error {
		productionRow, err := tx.DramaProductionForUpdate(project.ID)
		if err != nil {
			return dramaLookupError(err)
		}
		switch {
		case source == "canvas":
			err = requireDramaGuideComplete(productionRow)
		case dramaGuideActive(productionRow):
			err = requireDramaGuideAssetEdit(productionRow)
		}
		if err != nil {
			return err
		}
		cast, err = tx.DramaCastForUpdate(project.ID, castID)
		if err != nil {
			return dramaLookupError(err)
		}
		resource, err := tx.ResourceForUserForUpdate(userID, resourceID)
		if err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return BadAuthRequest("图片不存在或无权使用")
			}
			return err
		}
		if resource.Status != model.ResourceStatusReady || !strings.HasPrefix(resource.MimeType, "image/") {
			return BadAuthRequest("请上传已完成的图片文件")
		}
		if cast.ImageResourceID == resource.ID && cast.ImageStatus == model.DramaMediaReady && cast.Locked {
			// 重复采用同一张图（双击、Agent 重放）不再新增版本，也不再让剧情段过期。
			unchanged = true
			return nil
		}
		if req.ExpectedImageVersion != nil && *req.ExpectedImageVersion != cast.ImageVersion {
			return dramaGuideConflict("参考图版本已变化，请刷新后重新选择")
		}
		// 排队中的生图不再需要；生成中的结果回写时槽位已是 ready，只会进版本记录，不会覆盖手动采用的图。
		if err := tx.CancelQueuedDramaJobs(project.ID, func(db *gorm.DB) *gorm.DB {
			return db.Where("cast_id = ? AND kind = ?", cast.ID, model.DramaJobCastImage)
		}); err != nil {
			return err
		}
		take := &model.DramaTake{ID: newID(), ProjectID: project.ID, OwnerID: cast.ID, Kind: "cast", ResourceID: resource.ID, Prompt: dramaTakeUploadPrompt, CreatedAt: time.Now()}
		if source == "canvas" {
			take.Prompt = dramaTakeCanvasPrompt
			if task := s.withRepo(tx).dramaCanvasSourceTask(userID, req.TaskID, resource.ID); task != nil {
				take.TaskID, take.Prompt = task.ID, truncateRunes(firstNonEmpty(strings.TrimSpace(task.Prompt), dramaTakeCanvasPrompt), 2000)
			}
		}
		if err := tx.CreateDramaTake(take); err != nil {
			return err
		}
		if err := tx.UpdateDramaCastFields(cast.ID, map[string]any{"image_resource_id": resource.ID, "image_status": model.DramaMediaReady, "image_version": gorm.Expr("image_version + 1"), "locked": true}); err != nil {
			return err
		}
		if req.RestyleSegments {
			if affected, err = s.withRepo(tx).restyleDramaCastSegments(project.ID, cast.ID); err != nil {
				return err
			}
		}
		if productionRow.Status == model.DramaStatusCompleted {
			if err := tx.UpdateDramaProduction(project.ID, map[string]any{"status": model.DramaStatusRunning, "stage": model.DramaStageProduce}); err != nil {
				return err
			}
		}
		cast, err = tx.DramaCast(project.ID, castID)
		return err
	})
	if err != nil {
		return nil, err
	}
	if unchanged {
		return map[string]any{"cast": cast, "affectedSegments": 0, "unchanged": true}, nil
	}
	s.wakeDramaScheduler()
	return map[string]any{"cast": cast, "affectedSegments": affected}, nil
}

func (s *Service) adoptDramaCastImageTake(userID, projectID, castID, takeID string, req SetDramaCastImageRequest) (map[string]any, error) {
	if strings.TrimSpace(req.ResourceID) != "" || strings.TrimSpace(req.Source) != "" || strings.TrimSpace(req.TaskID) != "" {
		return nil, BadAuthRequest("请单独提交要采用的历史版本")
	}
	if req.ExpectedCastRevision == nil || req.ExpectedImageVersion == nil {
		return nil, BadAuthRequest("请提供当前资产修订号和图片版本")
	}
	var cast *model.DramaCast
	affected, unchanged := 0, false
	err := func() error {
		release, err := s.lockDramaSchedule(projectID)
		if err != nil {
			return err
		}
		defer release()
		return s.repo.Transaction(func(tx *repository.Repository) error {
			productionRow, err := tx.DramaProductionForUpdate(projectID)
			if err != nil {
				return dramaLookupError(err)
			}
			if dramaGuideActive(productionRow) {
				if err := requireDramaGuideAssetEdit(productionRow); err != nil {
					return err
				}
			}
			cast, err = tx.DramaCastForUpdate(projectID, castID)
			if err != nil {
				return dramaLookupError(err)
			}
			if mediaBusyStatus(cast.ImageStatus) {
				return dramaGuideConflict("资产图片正在生成或排队，请完成后再采用历史版本")
			}
			jobs, err := tx.DramaJobsByStatus(projectID, model.DramaJobQueued, model.DramaJobRunning)
			if err != nil {
				return err
			}
			for _, job := range jobs {
				if job.Kind == model.DramaJobCastImage && job.CastID == castID {
					return dramaGuideConflict("资产图片正在生成或排队，请完成后再采用历史版本")
				}
			}
			sourceViewID := strings.TrimSpace(req.SourceViewID)
			take, err := dramaAssetImageTake(tx, projectID, cast.ID, sourceViewID, takeID)
			if err != nil {
				return err
			}
			if err := requireDramaAssetImageTakeReady(tx, userID, *take); err != nil {
				return err
			}
			createTake := false
			if sourceViewID != "" {
				take, createTake, err = dramaAssetImageTakeForTarget(tx, *take, cast.ID, "cast")
				if err != nil {
					return err
				}
			}
			if !createTake && cast.ImageResourceID == take.ResourceID && cast.ImageStatus == model.DramaMediaReady {
				currentID := cast.ImageTakeID
				if currentID == "" {
					current, err := tx.LatestDramaResourceTake(projectID, cast.ID, "cast", take.ResourceID)
					if err != nil {
						return err
					}
					currentID = current.ID
				}
				if currentID == take.ID {
					unchanged = true
					return nil
				}
			}
			if cast.Revision != *req.ExpectedCastRevision || cast.ImageVersion != *req.ExpectedImageVersion {
				return dramaGuideConflict("资产或参考图已改变，请刷新后重新采用")
			}
			imageChanged := cast.ImageResourceID != take.ResourceID || cast.ImageStatus != model.DramaMediaReady
			if cast.ImageResourceID != take.ResourceID {
				if err := tx.PreserveDramaCastImage(*cast); err != nil {
					return err
				}
			}
			if createTake {
				if err := tx.CreateDramaTake(take); err != nil {
					return err
				}
			}
			if err := tx.SetDramaCastImageTake(*cast, *take); err != nil {
				return err
			}
			if imageChanged {
				affected, err = invalidateDramaCastImageTakeVideos(tx, projectID, cast.ID, req.RestyleSegments)
				if err != nil {
					return err
				}
			}
			if imageChanged && productionRow.Status == model.DramaStatusCompleted {
				if err := tx.UpdateDramaProduction(projectID, map[string]any{"status": model.DramaStatusRunning, "stage": model.DramaStageProduce}); err != nil {
					return err
				}
			}
			cast, err = tx.DramaCast(projectID, cast.ID)
			return err
		})
	}()
	if err != nil {
		return nil, err
	}
	if unchanged {
		return map[string]any{"cast": cast, "affectedSegments": 0, "unchanged": true}, nil
	}
	s.wakeDramaScheduler()
	return map[string]any{"cast": cast, "affectedSegments": affected}, nil
}

func invalidateDramaCastImageTakeVideos(tx *repository.Repository, projectID, castID string, restyle bool) (int, error) {
	shots, segments, err := tx.DramaProjectImageBindings(projectID)
	if err != nil || len(segments) == 0 {
		return 0, err
	}
	casts, err := tx.DramaCasts(projectID)
	if err != nil {
		return 0, err
	}
	castByID := make(map[string]model.DramaCast, len(casts))
	for _, cast := range casts {
		castByID[cast.ID] = cast
	}
	type segmentKey struct {
		episodeID string
		index     int
	}
	groups := make(map[segmentKey][]model.DramaShot)
	for _, shot := range shots {
		key := segmentKey{shot.EpisodeID, shot.SegmentIndex}
		groups[key] = append(groups[key], shot)
	}
	byEpisode := make(map[string][]int)
	for _, segment := range segments {
		key := segmentKey{segment.EpisodeID, segment.SegmentIndex}
		ids := dramaSegmentImageCastIDs(groups[key], castByID, segment.ReferenceCastIDsJSON)
		if containsString(ids, castID) {
			byEpisode[segment.EpisodeID] = append(byEpisode[segment.EpisodeID], segment.SegmentIndex)
		}
	}
	affected := 0
	for episodeID, indexes := range byEpisode {
		marked, err := tx.InvalidateDramaEpisodeImageVideos(episodeID, indexes, restyle)
		if err != nil {
			return 0, err
		}
		affected += marked
	}
	return affected, nil
}

func dramaDialogueCheckWithRepo(repo *repository.Repository, projectID string, episode *model.DramaEpisode, chapters []model.ProjectUnit, dialogues []string) (*DramaDialogueCheck, error) {
	if len(chapters) == 0 {
		return nil, nil
	}
	owners, err := loadDramaChapterOwners(repo, projectID)
	if err != nil {
		return nil, err
	}
	plan := owners.sourceDialogue(episode, dramaSourceChapters(chapters))
	if plan == nil {
		return nil, nil
	}
	lines := plan.Lines()
	missing := production.MissingDialogueText(lines, dialogues)
	check := &DramaDialogueCheck{SourceLines: len(lines), MissingCount: len(missing), Missing: missing}
	if len(check.Missing) > 30 {
		check.Missing = check.Missing[:30]
	}
	return check, nil
}

// dramaDialogueCheck 核对小说入选台词的出处，或剧本和分镜的全文台词。忠实转录共用章节时无法归集。
func (s *Service) dramaDialogueCheck(projectID string, episode *model.DramaEpisode, chapters []model.ProjectUnit, shots []model.DramaShot, casts []model.DramaCast) (*DramaDialogueCheck, error) {
	if len(shots) == 0 || len(chapters) == 0 {
		return nil, nil
	}
	if production.NormalizeSourceFormat(episode.SourceFormat) == production.SourceNovel && episode.NovelDialogueMode != production.NovelDialogueAdapted && shots[0].StoryIndex > 0 {
		text := make([]string, len(shots))
		for i, shot := range shots {
			text[i] = shot.Dialogue
		}
		check, err := dramaDialogueCheckWithRepo(s.repo, projectID, episode, chapters, text)
		if err != nil {
			return nil, err
		}
		if check != nil && check.SourceLines > 0 {
			check.Mode = production.NovelDialogueVerbatim
			return check, nil
		}
	}
	dialogues := make([]production.DialogueLine, 0, len(shots))
	for _, shot := range shots {
		dialogues = append(dialogues, production.DialogueLine{Speaker: shot.Speaker, Text: shot.Dialogue})
	}
	characters := dramaKindIndex(casts, "character")
	check := &DramaDialogueCheck{Mode: "transcription"}
	if production.NormalizeSourceFormat(episode.SourceFormat) == production.SourceNovel {
		texts := make([]string, len(chapters))
		for index, chapter := range chapters {
			texts[index] = chapter.SourceText
		}
		if episode.NovelDialogueMode == production.NovelDialogueAdapted {
			check.Mode = production.NovelDialogueAdapted
			adapted := make([]production.ScriptShot, len(shots))
			for index, shot := range shots {
				adapted[index] = production.ScriptShot{Speaker: shot.Speaker, Dialogue: shot.Dialogue, SourceQuote: shot.SourceQuote}
			}
			check.SourceLines, check.Missing = production.CheckAdaptedDialogueSources(texts, adapted)
		} else {
			check.Mode = production.NovelDialogueVerbatim
			check.SourceLines, check.Missing = production.CheckNovelDialogue(texts, dialogues, characters)
		}
	} else {
		episodes, err := s.repo.DramaEpisodes(projectID)
		if err != nil {
			return nil, err
		}
		mine := map[string]bool{}
		for _, id := range decodeStringList(episode.ChapterIDsJSON) {
			mine[id] = true
		}
		for _, other := range episodes {
			if other.ID == episode.ID {
				continue
			}
			for _, id := range decodeStringList(other.ChapterIDsJSON) {
				if mine[id] {
					return nil, nil
				}
			}
		}
		var lines []production.DialogueLine
		for _, chapter := range chapters {
			var source []production.DialogueLine
			var err error
			if episode.Passthrough {
				var imported []production.ScriptShot
				imported, err = production.ParsePassthroughStoryboard(chapter.SourceText)
				for _, shot := range imported {
					if shot.Dialogue != "" {
						source = append(source, production.DialogueLine{Speaker: shot.Speaker, Text: shot.Dialogue})
					}
				}
			} else {
				source, err = production.SourceDialogueLines(chapter.SourceText, episode.SourceFormat)
			}
			if err != nil {
				return &DramaDialogueCheck{Issue: chapter.Title + "：" + err.Error(), Missing: []string{}}, nil
			}
			lines = append(lines, source...)
		}
		check.SourceLines, check.Missing = len(lines), production.MissingDialogue(lines, dialogues, characters)
	}
	check.MissingCount = len(check.Missing)
	if len(check.Missing) > 30 {
		check.Missing = check.Missing[:30]
	}
	return check, nil
}

// 空的归属 ID 表示该章已被不同的集引用。
type dramaChapterOwners map[string]string

func (owners dramaChapterOwners) add(episodeID, chapterIDsJSON string) {
	for _, id := range decodeStringList(chapterIDsJSON) {
		if owner, exists := owners[id]; exists && owner != episodeID {
			owners[id] = ""
		} else {
			owners[id] = episodeID
		}
	}
}

func loadDramaChapterOwners(repo *repository.Repository, projectID string) (dramaChapterOwners, error) {
	refs, err := repo.DramaEpisodeChapterRefs(projectID)
	if err != nil {
		return nil, err
	}
	owners := make(dramaChapterOwners, len(refs))
	for _, ref := range refs {
		owners.add(ref.ID, ref.ChapterIDsJSON)
	}
	return owners, nil
}

// 生成清单和应用前校对使用同一份本集原文。章节共用时无法归属台词，返回 nil。
func (owners dramaChapterOwners) sourceDialogue(episode *model.DramaEpisode, chapters []production.Chapter) production.ScriptDialoguePlan {
	for _, id := range decodeStringList(episode.ChapterIDsJSON) {
		if owner, exists := owners[id]; exists && owner != episode.ID {
			return nil
		}
	}
	return production.NewScriptDialoguePlan(chapters, episode.SourceFormat)
}
