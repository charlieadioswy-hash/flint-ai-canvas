package app

import (
	"encoding/json"
	"reflect"
	"slices"
	"strings"
	"testing"
	"unicode/utf8"

	"yingce/backend/internal/model"
)

func TestBuildDramaCastAppearanceContextScopesStyleAndStory(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	projectStyle := strings.Repeat("低饱和", 450) + "保持银饰低反光"
	p := model.DramaProduction{ProjectID: "show", SettingsJSON: `{"stylePrompt":"` + projectStyle + `"}`, CreativeBrief: "九十年代悬疑", BibleJSON: `{"logline":"失踪案件","tone":"沉静"}`}
	base := model.DramaCast{ID: "base", ProjectID: p.ProjectID, Kind: "character", Name: "小岚", Description: "小岚生于旧城。", AliasesJSON: `["岚姐"]`}
	look := model.DramaCast{ID: "look", ProjectID: p.ProjectID, Kind: "character", Name: "小岚", ParentID: base.ID, LookName: "上台造型", ImageStylePrompt: "独立画风"}
	episode := model.DramaEpisode{ID: "z-first", ProjectID: p.ProjectID, Number: 1, Title: "登台", Synopsis: "观众到场", ChapterIDsJSON: `["one"]`, SettingsJSON: `{"stylePrompt":"本集舞台风"}`}
	later := model.DramaEpisode{ID: "a-second", ProjectID: p.ProjectID, Number: 2, Title: "返家", ChapterIDsJSON: `["two"]`, SettingsJSON: `{"stylePrompt":"后续画风"}`}
	foreign := model.DramaEpisode{ID: "foreign", ProjectID: "other", Number: 1, SettingsJSON: `{"stylePrompt":"他人画风"}`}
	for _, row := range []any{
		&base, &look, &episode, &later, &foreign,
		&model.DramaShot{ID: "base-first", ProjectID: p.ProjectID, EpisodeID: episode.ID, Position: 1, CastIDsJSON: `["base"]`, Action: "查看观众席", SourceQuote: "未核实引文不会送入模型"},
		&model.DramaShot{ID: "look-first", ProjectID: p.ProjectID, EpisodeID: episode.ID, Position: 2, CastIDsJSON: `["base"]`, LookCastIDsJSON: `["look"]`, Action: "上台戴亮片帽"},
		&model.DramaShot{ID: "base-second", ProjectID: p.ProjectID, EpisodeID: later.ID, Position: 1, CastIDsJSON: `["base"]`, Action: "走进旧楼"},
		&model.ProjectUnit{ID: "one", ProjectID: p.ProjectID, Kind: model.ProjectUnitKindChapter, Title: "第一章", SourceText: "无关段落\n\n岚姐坐在观众席。\n她戴着范银耳环。\n\n上台造型戴着一顶亮片帽。"},
		&model.ProjectUnit{ID: "two", ProjectID: p.ProjectID, Kind: model.ProjectUnitKindChapter, Position: 1, Title: "第二章", SourceText: "小岚回到老家。"},
		&model.ProjectUnit{ID: "reference", ProjectID: p.ProjectID, Kind: model.ProjectUnitKindSourceReference, Title: "参考", SourceText: "小岚从小在旧城生活。\n\n上台造型只戴一顶帽子。"},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}

	current, err := buildDramaCastAppearanceContext(s.repo, &p, &base, episode.ID)
	if err != nil {
		t.Fatal(err)
	}
	if current.StylePrompt != "本集舞台风" || current.Episode == nil || current.Episode.Synopsis != "观众到场" || len(current.Shots) != 1 || current.Shots[0].Action != "查看观众席" {
		t.Fatalf("current context = %+v", current)
	}
	if !reflect.DeepEqual(current.SourceExcerpts, []dramaAppearanceExcerpt{{Title: "第一章", Text: "岚姐坐在观众席。\n她戴着范银耳环。"}}) || len(current.ReferenceExcerpts) != 1 {
		t.Fatalf("current excerpts = %+v, %+v", current.SourceExcerpts, current.ReferenceExcerpts)
	}
	if want := []string{"角色设定", "本集画风", "创作简述", "作品背景", "第 1 集梗概", "第 1 集出镜片段", "第 1 集关联原文", "作品参考资料"}; !slices.Equal(current.Sources, want) {
		t.Fatalf("current sources = %+v", current.Sources)
	}
	encoded, err := json.Marshal(current)
	if err != nil {
		t.Fatal(err)
	}
	for _, dropped := range []string{"本集舞台风", "未核实引文", "上台戴亮片帽", "走进旧楼", "无关段落"} {
		if strings.Contains(string(encoded), dropped) {
			t.Fatalf("%q unexpectedly sent in %s", dropped, encoded)
		}
	}

	general, err := buildDramaCastAppearanceContext(s.repo, &p, &base, "")
	if err != nil {
		t.Fatal(err)
	}
	if general.Episode != nil || general.StylePrompt != projectStyle || len(general.Shots) != 2 || general.Shots[0].EpisodeNumber != 1 || general.Shots[1].EpisodeNumber != 2 {
		t.Fatalf("general context = %+v", general)
	}

	costume, err := buildDramaCastAppearanceContext(s.repo, &p, &look, episode.ID)
	if err != nil {
		t.Fatal(err)
	}
	if costume.StylePrompt != "独立画风" || len(costume.Shots) != 1 || costume.Shots[0].Action != "上台戴亮片帽" || costume.ParentIdentity == nil || costume.ParentIdentity.Description != base.Description ||
		len(costume.SourceExcerpts) != 1 || costume.SourceExcerpts[0].Text != "上台造型戴着一顶亮片帽。" ||
		len(costume.ReferenceExcerpts) != 1 || costume.ReferenceExcerpts[0].Text != "上台造型只戴一顶帽子。" {
		t.Fatalf("look context = %+v", costume)
	}
	look.ImageStyleID, look.ImageStylePrompt = "independent", ""
	styleIDOnly, err := buildDramaCastAppearanceContext(s.repo, &p, &look, episode.ID)
	if err != nil || styleIDOnly.StylePrompt != "写实电影感" || !slices.Contains(styleIDOnly.Sources, "资产画风") {
		t.Fatalf("independent style with ID only = %+v, %v", styleIDOnly, err)
	}
	if _, err := buildDramaCastAppearanceContext(s.repo, &p, &base, foreign.ID); err == nil {
		t.Fatal("foreign episode was accepted")
	}
}

func TestBuildDramaCastAppearanceContextFindsOriginalBeforeEpisodeAssignment(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	p := model.DramaProduction{ProjectID: "draft-show", SettingsJSON: "{}"}
	cast := model.DramaCast{ID: "draft-cast", ProjectID: p.ProjectID, Kind: "character", Name: "小林", AliasesJSON: `["林老师"]`}
	chapter := model.ProjectUnit{ID: "chapter", ProjectID: p.ProjectID, Kind: model.ProjectUnitKindChapter, Status: model.ProjectUnitStatusReady, Title: "初遇", SourceText: "林老师推门。\n他披着一件深色雨衣。"}
	if err := db.Create(&cast).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&chapter).Error; err != nil {
		t.Fatal(err)
	}
	context, err := buildDramaCastAppearanceContext(s.repo, &p, &cast, "")
	if err != nil {
		t.Fatal(err)
	}
	if context.Episode != nil || !slices.Equal(context.Sources, []string{"关联原文"}) || !reflect.DeepEqual(context.SourceExcerpts, []dramaAppearanceExcerpt{{Title: "初遇", Text: chapter.SourceText}}) {
		t.Fatalf("early draft context = %+v", context)
	}
}

func TestDramaAppearanceExcerptsPreserveMatchingTextAndBoundLength(t *testing.T) {
	long := strings.Repeat("前", 350) + "Alice   Smith（本名）" + strings.Repeat("后", 500)
	chapters := []model.ProjectUnit{
		{Status: model.ProjectUnitStatusRemoved, SourceText: "Ann 戴帽。"},
		{Title: "入场", SourceText: "Anna 和 Annabel 早就到了。\n" + long},
	}
	cast := model.DramaCast{ID: "target", Kind: "character", Name: "Ann", AliasesJSON: `["Alice Smith(本名)"]`}
	excerpts := dramaAppearanceExcerpts(chapters, dramaAppearanceSourcePatterns(cast, []model.DramaCast{cast}), cast.ID, 1)
	if len(excerpts) != 1 || excerpts[0].Title != "入场" || !strings.Contains(excerpts[0].Text, "Alice Smith（本名）") || utf8.RuneCountInString(excerpts[0].Text) > 210 {
		t.Fatalf("matched excerpts = %+v", excerpts)
	}
}

func TestDramaAppearanceExcerptsRejectAmbiguousNamesAndQualifySharedLooks(t *testing.T) {
	first := model.DramaCast{ID: "first", Kind: "character", Name: "王明", AliasesJSON: `["老王","王"]`}
	second := model.DramaCast{ID: "second", Kind: "character", Name: "王强", AliasesJSON: `["老王"]`}
	firstLook := model.DramaCast{ID: "first-look", Kind: "character", ParentID: first.ID, LookName: "少年造型"}
	secondLook := model.DramaCast{ID: "second-look", Kind: "character", ParentID: second.ID, LookName: "少年造型"}
	casts := []model.DramaCast{first, second, firstLook, secondLook}
	chapters := []model.ProjectUnit{{SourceText: "老王穿黑大衣。\n\n王强穿白罩衫。\n\n王明戴旧帽。\n\n少年造型穿着蓝制服。\n\n王强的少年造型穿白制服。\n\n王明（少年造型）穿着粗布衣。"}}
	excerpts := dramaAppearanceExcerpts(chapters, dramaAppearanceSourcePatterns(first, casts), first.ID, 3)
	if !reflect.DeepEqual(excerpts, []dramaAppearanceExcerpt{{Text: "王明戴旧帽。"}}) {
		t.Fatalf("base excerpts picked ambiguous or overlapping names: %+v", excerpts)
	}
	excerpts = dramaAppearanceExcerpts(chapters, dramaAppearanceSourcePatterns(firstLook, casts), firstLook.ID, 3)
	if !reflect.DeepEqual(excerpts, []dramaAppearanceExcerpt{{Text: "王明（少年造型）穿着粗布衣。"}}) {
		t.Fatalf("look excerpts picked another character's look: %+v", excerpts)
	}
}

func TestBuildDramaCastAppearanceContextUsesEffectiveVisualDirection(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	projectSettings := typedPromptSettings(DramaSettings{}, "comic")
	episodeSettings := projectSettings
	episodeSettings.StyleName, episodeSettings.StylePrompt = "本集画风", "真人实拍，使用深蓝逆光"
	p := model.DramaProduction{ProjectID: "styled-show", SettingsJSON: encodeDramaSettings(projectSettings)}
	episode := model.DramaEpisode{ID: "styled-episode", ProjectID: p.ProjectID, Number: 1, SettingsJSON: encodeDramaSettings(episodeSettings)}
	if err := db.Create(&episode).Error; err != nil {
		t.Fatal(err)
	}
	cast := model.DramaCast{ID: "styled-cast", ProjectID: p.ProjectID, Kind: "character", Name: "萧平"}
	for _, tc := range []struct {
		name, episodeID, assetStyleID, assetStyle, wantStyle, wantSource string
	}{
		{name: "project", wantStyle: projectSettings.StylePrompt, wantSource: "作品画风"},
		{name: "episode overrides default", episodeID: episode.ID, wantStyle: episodeSettings.StylePrompt, wantSource: "本集画风"},
		{name: "asset overrides episode", episodeID: episode.ID, assetStyle: "民国胶片", wantStyle: "民国胶片", wantSource: "资产画风"},
		{name: "saved asset style ID", episodeID: episode.ID, assetStyleID: "custom-legacy-style", wantStyle: "写实电影感", wantSource: "资产画风"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			target := cast
			target.ImageStyleID, target.ImageStylePrompt = tc.assetStyleID, tc.assetStyle
			context, err := buildDramaCastAppearanceContext(s.repo, &p, &target, tc.episodeID)
			if err != nil {
				t.Fatal(err)
			}
			assertDramaVisualPrompt(t, context.StylePrompt, "漫剧", tc.wantStyle)
			if !slices.Equal(context.Sources, []string{tc.wantSource}) {
				t.Fatalf("sources = %v", context.Sources)
			}
			if tc.wantSource == "资产画风" && strings.Contains(context.StylePrompt, episodeSettings.StylePrompt) {
				t.Fatalf("asset style mixed with episode style: %s", context.StylePrompt)
			}
		})
	}
}
