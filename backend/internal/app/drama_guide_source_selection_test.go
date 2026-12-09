package app

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
)

type guideChapterView struct {
	ID     string
	Title  string
	Text   string
	Status model.ProjectUnitStatus
}

type guideEpisodeView struct {
	ID           string
	SourceFormat string
	ChapterIDs   []string
	CreatedAt    time.Time
	Seconds      int
}

func loadGuideChapters(t *testing.T, svc *Service, projectID string) []guideChapterView {
	t.Helper()
	rows, err := svc.repo.DramaGuideSourceChapters(projectID)
	if err != nil {
		t.Fatal(err)
	}
	views := make([]guideChapterView, len(rows))
	for i, row := range rows {
		views[i] = guideChapterView{ID: row.ID, Title: row.Title, Text: row.SourceText, Status: row.Status}
	}
	return views
}

func loadGuideEpisodes(t *testing.T, svc *Service, summary DramaSummary) []guideEpisodeView {
	t.Helper()
	views := make([]guideEpisodeView, 0, len(summary.Episodes))
	for _, episode := range summary.Episodes {
		row, err := svc.repo.DramaEpisode(summary.Project.ID, episode.ID)
		if err != nil {
			t.Fatal(err)
		}
		views = append(views, guideEpisodeView{
			ID:           row.ID,
			SourceFormat: string(row.SourceFormat),
			ChapterIDs:   decodeStringList(row.ChapterIDsJSON),
			CreatedAt:    row.CreatedAt,
			Seconds:      parseDramaSettings(row.SettingsJSON).EpisodeSeconds,
		})
	}
	return views
}

func sameStrings(left, right []string) bool {
	if len(left) != len(right) {
		return false
	}
	for i := range left {
		if left[i] != right[i] {
			return false
		}
	}
	return true
}

func countDramaEpisodes(t *testing.T, fake *fakeDramaBackend, projectID string) int64 {
	t.Helper()
	var count int64
	if err := fake.db.Model(&model.DramaEpisode{}).Where("project_id = ?", projectID).Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	return count
}

// 只改素材类型时保留所有章 ID 与原文；旧客户端选章字段不再缩减分集目录。
func TestDramaGuideSourceSelectionSwitchesFormatWithoutLosingChapters(t *testing.T) {
	svc, fake := newDramaTestService(t)
	draft := createGuidedDrama(t, svc,
		DramaChapterInput{Title: "甲", Text: "甲原文"},
		DramaChapterInput{Title: "乙", Text: "乙原文"},
		DramaChapterInput{Title: "丙", Text: "丙原文"},
	)
	projectID := draft.Project.ID
	before := loadGuideChapters(t, svc, projectID)
	if len(before) != 3 || len(draft.Episodes) != 3 {
		t.Fatalf("guided project must start with one episode per chapter: chapters=%d episodes=%d", len(before), len(draft.Episodes))
	}
	if err := fake.db.Model(&model.DramaEpisode{}).Where("id = ?", draft.Episodes[0].ID).UpdateColumn("source_format", production.SourceStoryboard).Error; err != nil {
		t.Fatal(err)
	}
	requestsBefore := len(fake.requests)

	next, err := svc.UpdateDramaGuideSource("usr-drama", projectID, UpdateDramaGuideSourceRequest{
		ExpectedRevision: draft.Production.Revision,
		SourceFormat:     production.SourceScript,
		SelectedChapters: []int{0, 2},
	})
	if err != nil {
		t.Fatal(err)
	}
	if next.Production.Revision != draft.Production.Revision+1 {
		t.Fatalf("source save must bump the shared revision once: got %d want %d", next.Production.Revision, draft.Production.Revision+1)
	}
	if next.Production.GuideStep != draft.Production.GuideStep {
		t.Fatalf("source save must not change the guide step: before=%s after=%s", draft.Production.GuideStep, next.Production.GuideStep)
	}
	if next.Production.Settings.EpisodeMode != DramaEpisodeModeChapter || next.Production.Settings.ChaptersPerEpisode != 1 {
		t.Fatalf("script source must force one chapter per episode: %+v", next.Production.Settings)
	}
	if len(fake.requests) != requestsBefore {
		t.Fatalf("source save must not start generation: %d requests", len(fake.requests))
	}

	saved := guideSummary(t, svc, projectID)
	if saved.Production.Revision != next.Production.Revision || saved.Production.GuideStep != draft.Production.GuideStep {
		t.Fatalf("persisted production drifted: %+v", saved.Production)
	}
	if saved.Production.Settings.EpisodeMode != DramaEpisodeModeChapter || saved.Production.Settings.ChaptersPerEpisode != 1 {
		t.Fatalf("episode settings must be persisted: %+v", saved.Production.Settings)
	}
	after := loadGuideChapters(t, svc, projectID)
	wantStatus := []model.ProjectUnitStatus{model.ProjectUnitStatusReady, model.ProjectUnitStatusReady, model.ProjectUnitStatusReady}
	if len(after) != len(wantStatus) {
		t.Fatalf("metadata save must keep all chapters: %+v", after)
	}
	for i, row := range after {
		if row.ID != before[i].ID || row.Title != before[i].Title || row.Text != before[i].Text || row.Status != wantStatus[i] {
			t.Fatalf("chapter %d must keep its id and text in the complete catalog: before=%+v after=%+v", i, before[i], row)
		}
	}
	if len(saved.Episodes) != 3 || countDramaEpisodes(t, fake, projectID) != 3 {
		t.Fatalf("all three chapters must have episodes: summary=%d stored=%d", len(saved.Episodes), countDramaEpisodes(t, fake, projectID))
	}
	episodes := loadGuideEpisodes(t, svc, saved)
	wantRefs := []string{before[0].ID, before[1].ID, before[2].ID}
	for i, episode := range episodes {
		if episode.ID != draft.Episodes[i].ID || episode.SourceFormat != production.SourceScript || !sameStrings(episode.ChapterIDs, []string{wantRefs[i]}) {
			t.Fatalf("episode %d must reference its original script chapter: %+v", i, episode)
		}
		if _, err := svc.repo.DramaChaptersByIDs(projectID, episode.ChapterIDs); err != nil {
			t.Fatal(err)
		}
	}
	confirmed := confirmGuide(t, svc, saved)
	if len(confirmed.Episodes) != 3 {
		t.Fatalf("configuration confirmation lost catalog episodes: %+v", confirmed.Episodes)
	}
	runDramaTicks(t, svc, projectID, 2)
	if len(fake.requests) != 1 || fake.byKind["bible"] != 1 {
		t.Fatalf("configuration confirmation must enqueue one initial extraction: %+v", fake.byKind)
	}
	prompt := fake.requests[0].Prompt
	if !strings.Contains(prompt, "甲原文") || strings.Contains(prompt, "乙原文") || strings.Contains(prompt, "丙原文") {
		t.Fatal("initial extraction must read only the default selected episode while keeping the full catalog")
	}
}

func TestDramaGuideSourceSelectionRejectsInvalidUpdates(t *testing.T) {
	svc, fake := newDramaTestService(t)
	draft := createGuidedDrama(t, svc,
		DramaChapterInput{Title: "甲", Text: "甲原文"},
		DramaChapterInput{Title: "乙", Text: "乙原文"},
		DramaChapterInput{Title: "丙", Text: "丙原文"},
	)
	projectID := draft.Project.ID
	chaptersBefore := loadGuideChapters(t, svc, projectID)
	episodesBefore := loadGuideEpisodes(t, svc, draft)
	requestsBefore := len(fake.requests)
	assertUnchanged := func(t *testing.T) {
		t.Helper()
		current := guideSummary(t, svc, projectID)
		if current.Production.Revision != draft.Production.Revision || current.Production.GuideStep != draft.Production.GuideStep {
			t.Fatalf("rejected source update changed production: %+v", current.Production)
		}
		if !sameChapterViews(chaptersBefore, loadGuideChapters(t, svc, projectID)) {
			t.Fatalf("rejected source update changed chapters: %+v", loadGuideChapters(t, svc, projectID))
		}
		if !sameEpisodeViews(episodesBefore, loadGuideEpisodes(t, svc, current)) || countDramaEpisodes(t, fake, projectID) != int64(len(episodesBefore)) {
			t.Fatalf("rejected source update changed episodes: %+v", loadGuideEpisodes(t, svc, current))
		}
		if len(fake.requests) != requestsBefore {
			t.Fatalf("rejected source update started generation: %d requests", len(fake.requests))
		}
	}

	t.Run("unknown format", func(t *testing.T) {
		_, err := svc.UpdateDramaGuideSource("usr-drama", projectID, UpdateDramaGuideSourceRequest{
			ExpectedRevision: draft.Production.Revision,
			SourceFormat:     "comic",
			SelectedChapters: []int{0},
		})
		if err == nil {
			t.Fatal("unknown source format must be rejected")
		}
		assertUnchanged(t)
	})
	t.Run("empty replacement", func(t *testing.T) {
		_, err := svc.UpdateDramaGuideSource("usr-drama", projectID, UpdateDramaGuideSourceRequest{
			ExpectedRevision: draft.Production.Revision,
			Chapters:         []DramaChapterInput{},
		})
		if err == nil {
			t.Fatal("empty source replacement must be rejected")
		}
		assertUnchanged(t)
	})
	t.Run("foreign owner", func(t *testing.T) {
		_, err := svc.UpdateDramaGuideSource("other-user", projectID, UpdateDramaGuideSourceRequest{
			ExpectedRevision: draft.Production.Revision,
			Chapters:         []DramaChapterInput{{Title: "替换", Text: "新正文"}},
		})
		if err == nil {
			t.Fatal("a foreign owner cannot replace source")
		}
		assertUnchanged(t)
	})
	t.Run("stale revision", func(t *testing.T) {
		_, err := svc.UpdateDramaGuideSource("usr-drama", projectID, UpdateDramaGuideSourceRequest{
			ExpectedRevision: draft.Production.Revision - 1,
			SourceFormat:     production.SourceScript,
			SelectedChapters: []int{0},
		})
		requireGuideConflict(t, err)
		assertUnchanged(t)
	})
	t.Run("wrong stage", func(t *testing.T) {
		if err := fake.db.Model(&model.DramaProduction{}).Where("project_id = ?", projectID).Update("guide_step", model.DramaGuideAssets).Error; err != nil {
			t.Fatal(err)
		}
		_, err := svc.UpdateDramaGuideSource("usr-drama", projectID, UpdateDramaGuideSourceRequest{
			ExpectedRevision: draft.Production.Revision,
			SourceFormat:     production.SourceScript,
			SelectedChapters: []int{0},
		})
		if err == nil {
			t.Fatal("source metadata must remain locked after configuration")
		}
		current := guideSummary(t, svc, projectID)
		if current.Production.Revision != draft.Production.Revision || current.Production.GuideStep != model.DramaGuideAssets {
			t.Fatalf("stage rejection must not write source changes: %+v", current.Production)
		}
		if !sameChapterViews(chaptersBefore, loadGuideChapters(t, svc, projectID)) || !sameEpisodeViews(episodesBefore, loadGuideEpisodes(t, svc, current)) {
			t.Fatal("stage rejection must leave chapters and episodes untouched")
		}
		if len(fake.requests) != requestsBefore {
			t.Fatalf("stage rejection started generation: %d requests", len(fake.requests))
		}
	})
}

func TestDramaGuideSourceSelectionCannotHideOversizedChapter(t *testing.T) {
	svc, fake := newDramaTestService(t)
	longText := strings.Repeat("长", 13000)
	settings := DramaSettings{ReviewMode: DramaReviewAuto, MediaMode: DramaMediaManual, Models: fakeDramaModels, EpisodeMode: DramaEpisodeModeChapter, ChaptersPerEpisode: 1}
	_, err := svc.CreateDrama("usr-drama", CreateDramaRequest{
		Name:             "全量长度校验",
		Guided:           true,
		Settings:         settings,
		Chapters:         []DramaChapterInput{{Title: "短章", Text: "短正文"}, {Title: "长章", Text: longText}},
		SelectedChapters: []int{0},
	})
	if err == nil {
		t.Fatal("legacy selection cannot bypass the source length limit on creation")
	}
	created := createGuidedDrama(t, svc, DramaChapterInput{Title: "甲", Text: "甲原文"}, DramaChapterInput{Title: "乙", Text: "乙原文"})
	projectID := created.Project.ID
	chapters := loadGuideChapters(t, svc, projectID)
	episodes := loadGuideEpisodes(t, svc, created)
	requestsBefore := len(fake.requests)
	_, err = svc.UpdateDramaGuideSource("usr-drama", projectID, UpdateDramaGuideSourceRequest{
		ExpectedRevision: created.Production.Revision,
		SourceFormat:     production.SourceStoryboard,
		Chapters:         []DramaChapterInput{{Title: "短章", Text: "短正文"}, {Title: "长章", Text: longText}},
		SelectedChapters: []int{0},
	})
	if err == nil {
		t.Fatal("legacy selection cannot bypass the source length limit on replacement")
	}
	after := guideSummary(t, svc, projectID)
	if after.Production.Revision != created.Production.Revision || after.Production.GuideStep != created.Production.GuideStep {
		t.Fatalf("rejected source must roll back the production: %+v", after.Production)
	}
	if after.Production.Settings.EpisodeMode != created.Production.Settings.EpisodeMode || after.Production.Settings.ChaptersPerEpisode != created.Production.Settings.ChaptersPerEpisode || after.Project.SourceType != created.Project.SourceType {
		t.Fatalf("rejected source must keep original source format and episode settings: %+v", after)
	}
	if !sameChapterViews(chapters, loadGuideChapters(t, svc, projectID)) || !sameEpisodeViews(episodes, loadGuideEpisodes(t, svc, after)) {
		t.Fatal("rejected source must not change chapters or episode references")
	}
	if len(fake.requests) != requestsBefore {
		t.Fatalf("rejected source started generation: %d requests", len(fake.requests))
	}
}

func TestDramaGuideSourceReplacementKeepsEveryChapterText(t *testing.T) {
	svc, fake := newDramaTestService(t)
	draft := createGuidedDrama(t, svc, DramaChapterInput{Title: "旧章节", Text: "旧正文"})
	projectID := draft.Project.ID
	oldEpisodeID := draft.Episodes[0].ID
	requestsBefore := len(fake.requests)
	next, err := svc.UpdateDramaGuideSource("usr-drama", projectID, UpdateDramaGuideSourceRequest{
		ExpectedRevision: draft.Production.Revision,
		SourceFormat:     production.SourceStoryboard,
		Chapters: []DramaChapterInput{
			{Title: "新一", Text: "保留甲"},
			{Title: "新二", Text: "选中乙"},
			{Title: "新三", Text: "保留丙"},
			{Title: "新四", Text: "选中丁"},
		},
		SelectedChapters: []int{1, 3},
	})
	if err != nil {
		t.Fatal(err)
	}
	if next.Production.Revision != draft.Production.Revision+1 || next.Production.GuideStep != draft.Production.GuideStep {
		t.Fatalf("replacement must bump revision without leaving configuration: %+v", next.Production)
	}
	if next.Production.Settings.EpisodeMode != DramaEpisodeModeChapter || next.Production.Settings.ChaptersPerEpisode != 1 {
		t.Fatalf("storyboard replacement must produce one episode per chapter: %+v", next.Production.Settings)
	}
	if len(fake.requests) != requestsBefore {
		t.Fatalf("replacement must not start generation: %d requests", len(fake.requests))
	}
	chapters := loadGuideChapters(t, svc, projectID)
	want := []guideChapterView{
		{Title: "新一", Text: "保留甲", Status: model.ProjectUnitStatusReady},
		{Title: "新二", Text: "选中乙", Status: model.ProjectUnitStatusReady},
		{Title: "新三", Text: "保留丙", Status: model.ProjectUnitStatusReady},
		{Title: "新四", Text: "选中丁", Status: model.ProjectUnitStatusReady},
	}
	if len(chapters) != len(want) {
		t.Fatalf("replacement must store every submitted chapter: %+v", chapters)
	}
	seen := map[string]bool{}
	for i, row := range chapters {
		if row.ID == "" || seen[row.ID] || row.Title != want[i].Title || row.Text != want[i].Text || row.Status != want[i].Status {
			t.Fatalf("chapter %d was not stored in the complete catalog: %+v", i, row)
		}
		seen[row.ID] = true
		if row.Text == "旧正文" {
			t.Fatal("replaced source text must not remain")
		}
	}
	saved := guideSummary(t, svc, projectID)
	if len(saved.Episodes) != 4 || countDramaEpisodes(t, fake, projectID) != 4 {
		t.Fatalf("all four replacement chapters must become episodes: %d", len(saved.Episodes))
	}
	for _, episode := range saved.Episodes {
		if episode.ID == oldEpisodeID {
			t.Fatal("replacement must not keep the previous episode reference")
		}
	}
	if _, err := svc.repo.DramaEpisode(projectID, oldEpisodeID); err == nil {
		t.Fatal("previous episode row must be removed with the replaced source")
	}
	episodes := loadGuideEpisodes(t, svc, saved)
	wantRefs := []string{chapters[0].ID, chapters[1].ID, chapters[2].ID, chapters[3].ID}
	for i, episode := range episodes {
		if episode.SourceFormat != string(production.SourceStoryboard) || !sameStrings(episode.ChapterIDs, []string{wantRefs[i]}) {
			t.Fatalf("episode %d must reference its storyboard chapter: %+v", i, episode)
		}
		if _, err := svc.repo.DramaChaptersByIDs(projectID, episode.ChapterIDs); err != nil {
			t.Fatal(err)
		}
	}
}

func TestDramaGuideSourceMetadataKeepsCompleteCatalog(t *testing.T) {
	svc, fake := newDramaTestService(t)
	settings := DramaSettings{ReviewMode: DramaReviewAuto, MediaMode: DramaMediaManual, Models: fakeDramaModels, EpisodeMode: DramaEpisodeModeChapter, ChaptersPerEpisode: 1}
	created, err := svc.CreateDrama("usr-drama", CreateDramaRequest{
		Name:             "保留完整目录",
		Guided:           true,
		Settings:         settings,
		Chapters:         []DramaChapterInput{{Title: "甲", Text: "甲原文"}, {Title: "乙", Text: "乙原文"}, {Title: "丙", Text: "丙原文"}},
		SelectedChapters: []int{1},
	})
	if err != nil {
		t.Fatal(err)
	}
	projectID := created.Project.ID
	before := loadGuideChapters(t, svc, projectID)
	if len(created.Episodes) != 3 || len(before) != 3 {
		t.Fatalf("legacy selection on create must not shrink the catalog: episodes=%d chapters=%+v", len(created.Episodes), before)
	}
	for _, chapter := range before {
		if chapter.Status != model.ProjectUnitStatusReady {
			t.Fatalf("every source chapter must be part of the catalog: %+v", chapter)
		}
	}
	requestsBefore := len(fake.requests)
	next, err := svc.UpdateDramaGuideSource("usr-drama", projectID, UpdateDramaGuideSourceRequest{
		ExpectedRevision: created.Production.Revision,
		SourceFormat:     production.SourceNovel,
	})
	if err != nil {
		t.Fatal(err)
	}
	if next.Production.Revision != created.Production.Revision+1 || next.Production.GuideStep != created.Production.GuideStep {
		t.Fatalf("omitted selection must still save format and revision: %+v", next.Production)
	}
	if len(fake.requests) != requestsBefore {
		t.Fatalf("format-only save must not generate: %d requests", len(fake.requests))
	}
	after := loadGuideChapters(t, svc, projectID)
	if len(after) != 3 {
		t.Fatalf("omitted selection must keep every chapter: %+v", after)
	}
	for i, row := range after {
		if row.ID != before[i].ID || row.Title != before[i].Title || row.Text != before[i].Text || row.Status != before[i].Status {
			t.Fatalf("omitted selection changed chapter %d: before=%+v after=%+v", i, before[i], row)
		}
	}
	saved := guideSummary(t, svc, projectID)
	episodes := loadGuideEpisodes(t, svc, saved)
	if len(episodes) != 3 || countDramaEpisodes(t, fake, projectID) != 3 {
		t.Fatalf("omitted selection must keep every catalog episode: %+v", episodes)
	}
	for i, episode := range episodes {
		if episode.SourceFormat != string(production.SourceNovel) || !sameStrings(episode.ChapterIDs, []string{before[i].ID}) {
			t.Fatalf("episode %d must keep its own source reference: %+v", i, episode)
		}
		if _, err := svc.repo.DramaChaptersByIDs(projectID, episode.ChapterIDs); err != nil {
			t.Fatal(err)
		}
	}
}

func TestDramaGuideConfiguringEpisodeEditsSurviveFormatSave(t *testing.T) {
	svc, fake := newDramaTestService(t)
	draft := createGuidedDrama(t, svc,
		DramaChapterInput{Title: "甲", Text: "甲原文"},
		DramaChapterInput{Title: "乙", Text: "乙原文"},
		DramaChapterInput{Title: "丙", Text: "丙原文"},
	)
	projectID := draft.Project.ID
	before := loadGuideChapters(t, svc, projectID)
	input := AddDramaEpisodeRequest{
		ExpectedRevision: &draft.Production.Revision,
		Title:            "丁",
		Text:             "丁原文",
		SourceFormat:     production.SourceStoryboard,
		CreateDraft:      true,
	}
	anchored := input
	anchored.AnchorEpisodeID, anchored.Position = draft.Episodes[0].ID, "after"
	if _, err := svc.AddDramaEpisode("usr-drama", projectID, anchored); !isAppErrorStatus(err, http.StatusBadRequest) {
		t.Fatalf("configuration must reject anchored draft insertion: %v", err)
	}

	added, err := svc.AddDramaEpisode("usr-drama", projectID, input)
	if err != nil {
		t.Fatal(err)
	}
	if added.Episode.Number != 4 || added.Episode.Stage != model.DramaEpisodeDraft || added.Episode.ScriptRequested || len(added.Chapters) != 1 || len(added.Jobs) != 0 {
		t.Fatalf("configuration append must only create a new draft: %+v", added)
	}
	afterAdd := guideSummary(t, svc, projectID)
	if len(afterAdd.Episodes) != 4 || afterAdd.Episodes[3].ID != added.Episode.ID || afterAdd.Production.Revision != draft.Production.Revision+1 ||
		afterAdd.Production.GuideStep != model.DramaGuideConfiguring || afterAdd.Production.Status != draft.Production.Status ||
		afterAdd.Production.Stage != draft.Production.Stage || afterAdd.Production.PlanCursor != 4 {
		t.Fatalf("configuration append did not preserve the guide or advance the catalog: %+v", afterAdd)
	}
	for index, old := range draft.Episodes {
		if afterAdd.Episodes[index].ID != old.ID {
			t.Fatalf("configuration append replaced episode %s", old.ID)
		}
	}

	if err := svc.DeleteDramaEpisode("usr-drama", projectID, draft.Episodes[1].ID, ""); err != nil {
		t.Fatal(err)
	}
	afterDelete := guideSummary(t, svc, projectID)
	if len(afterDelete.Episodes) != 3 || afterDelete.Episodes[1].ID != draft.Episodes[2].ID || afterDelete.Episodes[1].Number != 2 ||
		afterDelete.Episodes[2].ID != added.Episode.ID || afterDelete.Episodes[2].Number != 3 ||
		afterDelete.Production.Revision != afterAdd.Production.Revision+1 || afterDelete.Production.GuideStep != model.DramaGuideConfiguring || afterDelete.Production.PlanCursor != 3 {
		t.Fatalf("configuration deletion did not preserve and renumber surviving episodes: %+v", afterDelete)
	}
	outline, err := svc.DramaChapterOutline("usr-drama", projectID)
	if err != nil || len(outline) != 4 || outline[1].ID != before[1].ID || !outline[1].Removed || outline[1].Reserved || outline[1].EpisodeID != "" || outline[1].EpisodeNumber != 0 ||
		outline[2].Removed || outline[2].EpisodeID != draft.Episodes[2].ID || outline[2].EpisodeNumber != 2 {
		t.Fatalf("directory must distinguish removed source from surviving episodes: %+v %v", outline, err)
	}
	_, err = svc.UpdateDramaGuideSource("usr-drama", projectID, UpdateDramaGuideSourceRequest{ExpectedRevision: afterAdd.Production.Revision, SourceFormat: production.SourceScript})
	requireGuideConflict(t, err)
	survivors := loadGuideEpisodes(t, svc, afterDelete)

	// 格式更新仍把历史预留章节加入分集，但已明确移出的原文继续保留在制作范围外。
	legacy := model.ProjectUnit{ID: newID(), ProjectID: projectID, Kind: model.ProjectUnitKindChapter, Title: "历史预留", SourceText: "历史预留原文", WordCount: 6, Status: model.ProjectUnitStatusReserved, Position: 4}
	if err := fake.db.Create(&legacy).Error; err != nil {
		t.Fatal(err)
	}
	saved, err := svc.UpdateDramaGuideSource("usr-drama", projectID, UpdateDramaGuideSourceRequest{ExpectedRevision: afterDelete.Production.Revision, SourceFormat: production.SourceNovel})
	if err != nil {
		t.Fatal(err)
	}
	savedChapters := loadGuideChapters(t, svc, projectID)
	if len(savedChapters) != 5 || savedChapters[1].ID != before[1].ID || savedChapters[1].Text != before[1].Text || savedChapters[1].Status != model.ProjectUnitStatusRemoved ||
		savedChapters[4].ID != legacy.ID || savedChapters[4].Status != model.ProjectUnitStatusReady {
		t.Fatalf("format save must preserve removed source and rebuild existing reserved source: %+v", savedChapters)
	}
	wantChapterIDs := []string{before[0].ID, before[2].ID, added.Chapters[0].ID, legacy.ID}
	episodes := loadGuideEpisodes(t, svc, saved)
	if len(episodes) != len(wantChapterIDs) || saved.Production.PlanCursor != len(wantChapterIDs) || saved.Production.Revision != afterDelete.Production.Revision+1 || len(fake.requests) != 0 {
		t.Fatalf("format save must only rebuild included drafts: %+v", saved)
	}
	wantFormats := []string{production.SourceNovel, production.SourceNovel, production.SourceStoryboard, production.SourceNovel}
	for index, episode := range episodes {
		if episode.SourceFormat != wantFormats[index] || !sameStrings(episode.ChapterIDs, wantChapterIDs[index:index+1]) {
			t.Fatalf("same-format save changed the source of episode %d: %+v", index, episode)
		}
		if index < len(survivors) && (episode.ID != survivors[index].ID || !episode.CreatedAt.Equal(survivors[index].CreatedAt)) {
			t.Fatalf("same-format save replaced surviving episode %d: %+v", index, episode)
		}
	}
	settings := saved.Production.Settings
	settings.EpisodeSeconds += 10
	confirmed, err := svc.ConfirmDramaGuide("usr-drama", projectID, ConfirmDramaGuideRequest{
		ExpectedStep: saved.Production.GuideStep, ExpectedRevision: saved.Production.Revision, EpisodeID: added.Episode.ID, Settings: &settings,
	})
	if err != nil || len(confirmed.Episodes) != len(wantChapterIDs) {
		t.Fatalf("confirming configuration must retain the surviving catalog: %+v %v", confirmed.Episodes, err)
	}
	for index, episode := range loadGuideEpisodes(t, svc, confirmed) {
		if episode.ID != episodes[index].ID || !episode.CreatedAt.Equal(episodes[index].CreatedAt) ||
			episode.SourceFormat != wantFormats[index] || !sameStrings(episode.ChapterIDs, wantChapterIDs[index:index+1]) || episode.Seconds != settings.EpisodeSeconds {
			t.Fatalf("confirming must keep episode identity and source and apply final settings: %+v", episode)
		}
	}
}

func TestDramaGuideRebuildKeepsAppendedEpisodeSeparate(t *testing.T) {
	for _, operation := range []string{"save source format", "confirm settings"} {
		t.Run(operation, func(t *testing.T) {
			svc, _ := newDramaTestService(t)
			draft, err := svc.CreateDrama("usr-drama", CreateDramaRequest{
				Name:   "独立追加分集",
				Guided: true,
				Settings: DramaSettings{
					ReviewMode: DramaReviewAuto, MediaMode: DramaMediaManual, Models: fakeDramaModels,
					EpisodeMode: DramaEpisodeModeChapter, ChaptersPerEpisode: 2,
				},
				Chapters: []DramaChapterInput{{Title: "甲", Text: "甲原文"}, {Title: "乙", Text: "乙原文"}, {Title: "丙", Text: "丙原文"}},
			})
			if err != nil {
				t.Fatal(err)
			}
			projectID := draft.Project.ID
			added, err := svc.AddDramaEpisode("usr-drama", projectID, AddDramaEpisodeRequest{
				ExpectedRevision: &draft.Production.Revision, SourceFormat: production.SourceStoryboard,
				Title: "丁", Text: "丁原文", CreateDraft: true,
			})
			if err != nil {
				t.Fatal(err)
			}
			current := guideSummary(t, svc, projectID)
			before := loadGuideEpisodes(t, svc, current)
			if len(before) != 3 || len(before[0].ChapterIDs) != 2 || len(before[1].ChapterIDs) != 1 ||
				before[2].ID != added.Episode.ID || !sameStrings(before[2].ChapterIDs, []string{added.Chapters[0].ID}) {
				t.Fatalf("append must start a separate third episode: %+v", before)
			}
			var rebuilt DramaSummary
			if operation == "save source format" {
				rebuilt, err = svc.UpdateDramaGuideSource("usr-drama", projectID, UpdateDramaGuideSourceRequest{
					ExpectedRevision: current.Production.Revision, SourceFormat: production.SourceNovel,
				})
			} else {
				rebuilt, err = svc.ConfirmDramaGuide("usr-drama", projectID, ConfirmDramaGuideRequest{
					ExpectedStep: current.Production.GuideStep, ExpectedRevision: current.Production.Revision,
					EpisodeID: added.Episode.ID, Settings: &current.Production.Settings,
				})
			}
			if err != nil {
				t.Fatal(err)
			}
			after := loadGuideEpisodes(t, svc, rebuilt)
			if len(after) != len(before) {
				t.Fatalf("rebuild merged a separately appended episode: before=%+v after=%+v", before, after)
			}
			for i, episode := range after {
				if episode.ID != before[i].ID || !episode.CreatedAt.Equal(before[i].CreatedAt) ||
					episode.SourceFormat != before[i].SourceFormat || !sameStrings(episode.ChapterIDs, before[i].ChapterIDs) {
					t.Fatalf("rebuild changed the episode or its chapter group: before=%+v after=%+v", before[i], episode)
				}
			}
		})
	}
}

func TestDramaGuideConfirmOnlyReusesMatchingChapterGroups(t *testing.T) {
	svc, _ := newDramaTestService(t)
	draft := createGuidedDrama(t, svc,
		DramaChapterInput{Title: "甲", Text: "甲原文"},
		DramaChapterInput{Title: "乙", Text: "乙原文"},
		DramaChapterInput{Title: "丙", Text: "丙原文"},
	)
	before := loadGuideEpisodes(t, svc, draft)
	settings := draft.Production.Settings
	settings.ChaptersPerEpisode = 2
	confirmed, err := svc.ConfirmDramaGuide("usr-drama", draft.Project.ID, ConfirmDramaGuideRequest{
		ExpectedStep: draft.Production.GuideStep, ExpectedRevision: draft.Production.Revision, EpisodeID: before[1].ID, Settings: &settings,
	})
	if err != nil || len(confirmed.Episodes) != 2 {
		t.Fatalf("confirming with two chapters per episode must regroup: %+v %v", confirmed.Episodes, err)
	}
	after := loadGuideEpisodes(t, svc, confirmed)
	if !sameStrings(after[0].ChapterIDs, []string{before[0].ChapterIDs[0], before[1].ChapterIDs[0]}) ||
		after[0].ID == before[0].ID || after[0].ID == before[1].ID ||
		!sameStrings(after[1].ChapterIDs, before[2].ChapterIDs) || after[1].ID != before[2].ID || !after[1].CreatedAt.Equal(before[2].CreatedAt) {
		t.Fatalf("only the unchanged chapter group may retain an episode ID: before=%+v after=%+v", before, after)
	}
	payload := decodeInitialAssetsTestPayload(t, initialAssetsTestJob(t, svc, draft.Project.ID))
	if !sameStrings(payload.SourceEpisodeIDs, []string{after[0].ID}) || !sameStrings(payload.SourceChapterIDs, after[0].ChapterIDs) {
		t.Fatalf("initial extraction must follow the selected source chapter into its new episode: %+v", payload)
	}
}

func TestDramaGuideConfirmRegroupsAfterSettingsSavedSeparately(t *testing.T) {
	svc, _ := newDramaTestService(t)
	draft, err := svc.CreateDrama("usr-drama", CreateDramaRequest{
		Name:   "先保存再确认分集设置",
		Guided: true,
		Settings: DramaSettings{
			ReviewMode: DramaReviewAuto, MediaMode: DramaMediaManual, Models: fakeDramaModels,
			EpisodeMode: DramaEpisodeModeChapter, ChaptersPerEpisode: 2,
		},
		Chapters: []DramaChapterInput{{Title: "甲", Text: "甲原文"}, {Title: "乙", Text: "乙原文"}, {Title: "丙", Text: "丙原文"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(draft.Episodes) != 2 {
		t.Fatalf("expected episodes with two and one chapters: %+v", draft.Episodes)
	}
	selected := loadGuideEpisodes(t, svc, draft)[1]
	settings := draft.Production.Settings
	settings.ChaptersPerEpisode = 1
	saved, err := svc.UpdateDramaSettings("usr-drama", draft.Project.ID, UpdateDramaSettingsRequest{
		ExpectedRevision: &draft.Production.Revision, Settings: &settings,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(saved.Episodes) != len(draft.Episodes) || saved.Production.Settings.ChaptersPerEpisode != 1 {
		t.Fatalf("saving settings must leave the directory pending its rebuild: %+v", saved)
	}
	confirmed, err := svc.ConfirmDramaGuide("usr-drama", draft.Project.ID, ConfirmDramaGuideRequest{
		ExpectedStep: saved.Production.GuideStep, ExpectedRevision: saved.Production.Revision, EpisodeID: selected.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(confirmed.Episodes) != 3 || confirmed.Episodes[2].ID != selected.ID {
		t.Fatalf("confirming must regroup using the settings saved before confirmation: %+v", confirmed.Episodes)
	}
	payload := decodeInitialAssetsTestPayload(t, initialAssetsTestJob(t, svc, draft.Project.ID))
	if !sameStrings(payload.SourceEpisodeIDs, []string{selected.ID}) || !sameStrings(payload.SourceChapterIDs, selected.ChapterIDs) {
		t.Fatalf("initial extraction must follow the selected episode after renumbering: %+v", payload)
	}
}

func TestDramaGuideSourceSelectionLegacyFieldsCannotShrinkCatalog(t *testing.T) {
	for _, tc := range []struct {
		name     string
		selected []int
	}{
		{name: "omitted"},
		{name: "empty", selected: []int{}},
		{name: "partial", selected: []int{1}},
		{name: "obsolete indexes", selected: []int{-1, 99}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc, fake := newDramaTestService(t)
			created := createGuidedDrama(t, svc, DramaChapterInput{Title: "旧", Text: "旧原文"})
			updated, err := svc.UpdateDramaGuideSource("usr-drama", created.Project.ID, UpdateDramaGuideSourceRequest{
				ExpectedRevision: created.Production.Revision,
				Chapters:         []DramaChapterInput{{Title: "甲", Text: "甲原文"}, {Title: "乙", Text: "乙原文"}, {Title: "丙", Text: "丙原文"}},
				SelectedChapters: tc.selected,
			})
			if err != nil {
				t.Fatal(err)
			}
			if len(updated.Episodes) != 3 || updated.Production.ChapterCount != 3 || updated.Production.ReservedChapterCount != 0 || updated.Production.Revision != created.Production.Revision+1 {
				t.Fatalf("legacy selection cannot change the full-source contract: %+v", updated)
			}
			chapters := loadGuideChapters(t, svc, created.Project.ID)
			episodes := loadGuideEpisodes(t, svc, updated)
			for i, chapter := range chapters {
				if chapter.Status != model.ProjectUnitStatusReady || !sameStrings(episodes[i].ChapterIDs, []string{chapter.ID}) {
					t.Fatalf("every source needs its matching catalog episode: chapter=%+v episode=%+v", chapter, episodes[i])
				}
			}
			if len(fake.requests) != 0 {
				t.Fatal("saving the complete catalog must not invoke models")
			}
		})
	}
}

func sameChapterViews(left, right []guideChapterView) bool {
	if len(left) != len(right) {
		return false
	}
	for i := range left {
		if left[i] != right[i] {
			return false
		}
	}
	return true
}

func sameEpisodeViews(left, right []guideEpisodeView) bool {
	if len(left) != len(right) {
		return false
	}
	for i := range left {
		if left[i].ID != right[i].ID || left[i].SourceFormat != right[i].SourceFormat || !sameStrings(left[i].ChapterIDs, right[i].ChapterIDs) {
			return false
		}
	}
	return true
}
