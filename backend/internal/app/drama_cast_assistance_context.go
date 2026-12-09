package app

import (
	"cmp"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"
)

type dramaCastAppearanceContext struct {
	StylePrompt       string                   `json:"-"`
	Sources           []string                 `json:"-"`
	CreativeBrief     string                   `json:"creativeBrief,omitempty"`
	ProjectLogline    string                   `json:"projectLogline,omitempty"`
	ProjectTone       string                   `json:"projectTone,omitempty"`
	ParentIdentity    *dramaAppearanceIdentity `json:"parentIdentity,omitempty"`
	Episode           *dramaAppearanceEpisode  `json:"episode,omitempty"`
	Shots             []dramaAppearanceShot    `json:"appearanceShots,omitempty"`
	SourceExcerpts    []dramaAppearanceExcerpt `json:"sourceExcerpts,omitempty"`
	ReferenceExcerpts []dramaAppearanceExcerpt `json:"projectReferenceExcerpts,omitempty"`
}

type dramaAppearanceIdentity struct {
	Description string `json:"description,omitempty"`
	Structured  string `json:"structuredDefinition,omitempty"`
	Appearance  string `json:"appearance,omitempty"`
}

type dramaAppearanceEpisode struct {
	Number   int    `json:"number"`
	Title    string `json:"title,omitempty"`
	Synopsis string `json:"synopsis,omitempty"`
}

type dramaAppearanceShot struct {
	EpisodeNumber int    `json:"episodeNumber"`
	ShotNumber    int    `json:"shotNumber"`
	Scene         string `json:"scene,omitempty"`
	Action        string `json:"action,omitempty"`
	Speaker       string `json:"speaker,omitempty"`
	Dialogue      string `json:"dialogue,omitempty"`
}

type dramaAppearanceExcerpt struct {
	Title string `json:"title,omitempty"`
	Text  string `json:"text"`
}

const (
	dramaAppearanceShotLimit      = 4
	dramaAppearanceChapterLimit   = 8
	dramaAppearanceExcerptLimit   = 3
	dramaAppearanceReferenceLimit = 2
	dramaAppearanceExcerptRunes   = 210
)

func buildDramaCastAppearanceContext(repo *repository.Repository, p *model.DramaProduction, cast *model.DramaCast, episodeID string) (dramaCastAppearanceContext, error) {
	var result dramaCastAppearanceContext
	definition, err := parseDramaCharacterDefinition(cast.DefinitionJSON)
	if err != nil {
		return result, err
	}
	hasDefinition := firstNonEmpty(dramaDefinitionText(definition, "sourceDefinition"), dramaCharacterStructuredText(*cast, false), cast.Description, cast.Appearance, cast.ImagePrompt) != ""
	definitionSource := "资产设定"
	if cast.Kind == "character" {
		definitionSource = "角色设定"
	}
	settings := parseDramaSettings(p.SettingsJSON)
	styleSource := "作品画风"
	var episodes []model.DramaEpisode
	var shots []model.DramaShot
	if episodeID != "" {
		episode, err := repo.DramaEpisode(p.ProjectID, episodeID)
		if err != nil {
			return result, dramaLookupError(err)
		}
		episodes = []model.DramaEpisode{*episode}
		shots, err = repo.DramaShots(episode.ID)
		if err != nil {
			return result, err
		}
		episodeSettings := dramaEpisodeSettings(settings, *episode)
		if style := firstNonEmpty(episodeSettings.StylePrompt, episodeSettings.StyleName); strings.TrimSpace(episode.SettingsJSON) != "" && style != "" {
			settings = episodeSettings
			styleSource = "本集画风"
		}
		result.Episode = &dramaAppearanceEpisode{Number: episode.Number, Title: dramaAppearanceText(episode.Title, 60), Synopsis: dramaAppearanceText(episode.Synopsis, 360)}
	} else {
		episodes, err = repo.DramaEpisodes(p.ProjectID)
		if err != nil {
			return result, err
		}
		shots, err = repo.DramaCharacterUsageShots(p.ProjectID)
		if err != nil {
			return result, err
		}
	}
	style := firstNonEmpty(settings.StylePrompt, settings.StyleName)
	direction := dramaVisualDirection(settings, "", "")
	if dramaCastHasImageStyle(*cast) {
		style, styleSource = firstNonEmpty(cast.ImageStylePrompt, cast.ImageStyleName, "写实电影感"), "资产画风"
		direction = dramaVisualDirection(settings, cast.ImageStyleName, style)
	}
	result.StylePrompt = firstNonEmpty(direction, production.StripFrameDirectives(style))
	result.CreativeBrief = dramaAppearanceText(p.CreativeBrief, 320)
	bible := parseDramaBibleMeta(p.BibleJSON)
	result.ProjectLogline, result.ProjectTone = dramaAppearanceText(bible.Logline, 240), dramaAppearanceText(bible.Tone, 120)

	casts, err := repo.DramaCasts(p.ProjectID)
	if err != nil {
		return result, err
	}
	var looks []model.DramaCast
	if cast.ParentID != "" {
		base, err := repo.DramaCast(p.ProjectID, cast.ParentID)
		if err != nil {
			return result, dramaLookupError(err)
		}
		parentDefinition, err := parseDramaCharacterDefinition(base.DefinitionJSON)
		if err != nil {
			return result, err
		}
		identity := dramaAppearanceIdentity{
			Description: dramaAppearanceText(firstNonEmpty(dramaDefinitionText(parentDefinition, "sourceDefinition"), base.Description), 400),
			Structured:  dramaAppearanceText(dramaCharacterStructuredText(*base, false), 250),
			Appearance:  dramaAppearanceText(base.Appearance, 200),
		}
		if identity != (dramaAppearanceIdentity{}) {
			result.ParentIdentity = &identity
		}
	} else if cast.Kind == "character" {
		looks = dramaLooksForCharacter(casts, cast.ID)
	}
	episodeOrder := make(map[string]int, len(episodes))
	for _, episode := range episodes {
		episodeOrder[episode.ID] = episode.Number
	}
	slices.SortFunc(shots, func(a, b model.DramaShot) int {
		return cmp.Or(cmp.Compare(episodeOrder[a.EpisodeID], episodeOrder[b.EpisodeID]), cmp.Compare(a.Position, b.Position), cmp.Compare(a.ID, b.ID))
	})
	appears := make(map[string]bool)
	for _, shot := range shots {
		number, valid := episodeOrder[shot.EpisodeID]
		if !valid || shot.ProjectID != p.ProjectID || !dramaAppearanceShotMatches(shot, cast, looks) {
			continue
		}
		appears[shot.EpisodeID] = true
		if len(result.Shots) >= dramaAppearanceShotLimit {
			continue
		}
		scene, action := dramaAppearanceText(shot.Scene, 70), dramaAppearanceText(shot.Action, 110)
		dialogue, speaker := dramaAppearanceText(shot.Dialogue, 80), dramaAppearanceText(shot.Speaker, 30)
		if scene != "" || action != "" || dialogue != "" {
			result.Shots = append(result.Shots, dramaAppearanceShot{number, shot.Position + 1, scene, action, speaker, dialogue})
		}
	}

	chapterIDs := make([]string, 0, dramaAppearanceChapterLimit)
	addChapters := func(episode model.DramaEpisode) {
		for _, id := range decodeStringList(episode.ChapterIDsJSON) {
			if len(chapterIDs) == dramaAppearanceChapterLimit {
				break
			}
			if !slices.Contains(chapterIDs, id) {
				chapterIDs = append(chapterIDs, id)
			}
		}
	}
	for _, episode := range episodes {
		if appears[episode.ID] || episodeID != "" {
			addChapters(episode)
		}
	}
	if len(chapterIDs) == 0 && episodeID == "" && cast.ParentID == "" {
		for _, episode := range episodes {
			if slices.Contains(decodeStringList(episode.AssetIDsJSON), cast.ID) {
				addChapters(episode)
			}
		}
	}
	if len(chapterIDs) == 0 && episodeID == "" {
		// Source text can be present before the first episode is assigned a chapter.
		summaries, err := repo.DramaChapterSummaries(p.ProjectID)
		if err != nil {
			return result, err
		}
		slices.SortFunc(summaries, func(a, b model.ProjectUnit) int {
			return cmp.Or(cmp.Compare(a.Position, b.Position), cmp.Compare(a.ID, b.ID))
		})
		if index, ok := definition["sourceChapterIndex"].(json.Number); ok {
			if number, err := index.Int64(); err == nil && number > 0 {
				for _, chapter := range summaries {
					if int64(chapter.Position)+1 == number {
						chapterIDs = append(chapterIDs, chapter.ID)
						break
					}
				}
			}
		}
		for _, chapter := range summaries {
			if len(chapterIDs) == dramaAppearanceChapterLimit {
				break
			}
			number := chapter.Position + 1
			if cast.ParentID != "" && ((cast.LookFromChapter > 0 && number < cast.LookFromChapter) || (cast.LookToChapter > 0 && number > cast.LookToChapter)) {
				continue
			}
			if !slices.Contains(chapterIDs, chapter.ID) {
				chapterIDs = append(chapterIDs, chapter.ID)
			}
		}
	}
	chapters, err := repo.DramaChaptersByIDs(p.ProjectID, chapterIDs)
	if err != nil {
		return result, err
	}
	chapterOrder := make(map[string]int, len(chapterIDs))
	for index, id := range chapterIDs {
		chapterOrder[id] = index
	}
	slices.SortFunc(chapters, func(a, b model.ProjectUnit) int {
		return cmp.Compare(chapterOrder[a.ID], chapterOrder[b.ID])
	})
	reference, err := repo.DramaSourceReference(p.ProjectID)
	if err != nil {
		return result, err
	}
	patterns := dramaAppearanceSourcePatterns(*cast, casts)
	result.SourceExcerpts = dramaAppearanceExcerpts(chapters, patterns, cast.ID, dramaAppearanceExcerptLimit)
	if reference != nil {
		result.ReferenceExcerpts = dramaAppearanceExcerpts([]model.ProjectUnit{*reference}, patterns, cast.ID, dramaAppearanceReferenceLimit)
	}
	var episodeLabel string
	if result.Episode != nil {
		episodeLabel = fmt.Sprintf("第 %d 集", result.Episode.Number)
	}
	for _, source := range []struct {
		label string
		used  bool
	}{
		{definitionSource, hasDefinition},
		{"角色本体设定", result.ParentIdentity != nil},
		{styleSource, result.StylePrompt != ""},
		{"创作简述", result.CreativeBrief != ""},
		{"作品背景", result.ProjectLogline != "" || result.ProjectTone != ""},
		{episodeLabel + "梗概", result.Episode != nil && result.Episode.Synopsis != ""},
		{episodeLabel + "出镜片段", len(result.Shots) > 0},
		{episodeLabel + "关联原文", len(result.SourceExcerpts) > 0},
		{"作品参考资料", len(result.ReferenceExcerpts) > 0},
	} {
		if source.used {
			result.Sources = append(result.Sources, source.label)
		}
	}
	return result, nil
}

func dramaAppearanceShotMatches(shot model.DramaShot, cast *model.DramaCast, looks []model.DramaCast) bool {
	switch cast.Kind {
	case "character":
		lookIDs := decodeStringList(shot.LookCastIDsJSON)
		if cast.ParentID != "" {
			return slices.Contains(lookIDs, cast.ID)
		}
		for _, look := range looks {
			if slices.Contains(lookIDs, look.ID) {
				return false
			}
		}
		return slices.Contains(decodeStringList(shot.CastIDsJSON), cast.ID)
	case "scene":
		return shot.SceneCastID == cast.ID
	case "prop":
		return slices.Contains(decodeStringList(shot.PropIDsJSON), cast.ID)
	}
	return false
}

func dramaAppearanceText(text string, limit int) string {
	text = strings.TrimSpace(text)
	count := 0
	for index := range text {
		if count == limit {
			return strings.TrimSpace(text[:index])
		}
		count++
	}
	return text
}

func dramaAppearanceSourcePatterns(cast model.DramaCast, casts []model.DramaCast) []dramaSourceAssetName {
	patterns := dramaSourceAssetPatterns(casts)[cast.Kind]
	if cast.Kind != "character" {
		return patterns
	}
	namesByParent := make(map[string][]string)
	for _, pattern := range patterns {
		if len(pattern.ids) == 1 {
			for id := range pattern.ids {
				namesByParent[id] = append(namesByParent[id], pattern.name)
			}
		}
	}
	lookNames := []model.DramaCast{}
	for _, look := range casts {
		if look.Kind != "character" || look.ParentID == "" || strings.TrimSpace(look.LookName) == "" {
			continue
		}
		// Common labels such as “少年造型” can be shared. Explicitly naming the
		// owner as part of the label identifies the look without relying on proximity.
		var qualified []string
		for _, name := range namesByParent[look.ParentID] {
			qualified = append(qualified, name+"的"+look.LookName, name+"·"+look.LookName, name+"("+look.LookName+")")
		}
		name := look.LookName
		if cast.ParentID == "" {
			// Explicit look labels should also prevent contained base names from
			// selecting costume-only passages for the base character.
			name = ""
		}
		lookNames = append(lookNames, model.DramaCast{ID: look.ID, Kind: look.Kind, Name: name, AliasesJSON: encodeStringList(qualified)})
	}
	if cast.ParentID == "" {
		if len(lookNames) == 0 {
			return patterns
		}
		lookNames = append(lookNames, casts...)
	}
	return dramaSourceAssetPatterns(lookNames)[cast.Kind]
}

func dramaAppearanceExcerpts(chapters []model.ProjectUnit, patterns []dramaSourceAssetName, targetID string, limit int) []dramaAppearanceExcerpt {
	var targetNames []string
	for _, pattern := range patterns {
		if _, present := pattern.ids[targetID]; present && len(pattern.ids) == 1 {
			targetNames = append(targetNames, pattern.name)
		}
	}
	if len(targetNames) == 0 {
		return nil
	}
	var excerpts []dramaAppearanceExcerpt
	seen := make(map[string]bool)
	for _, chapter := range chapters {
		if chapter.Status == model.ProjectUnitStatusRemoved {
			continue
		}
		lines := strings.Split(chapter.SourceText, "\n")
		for row, paragraph := range lines {
			normalized := dramaNormalizeSourceAssetText(paragraph)
			if !slices.ContainsFunc(targetNames, func(name string) bool { return strings.Contains(normalized, name) }) {
				continue
			}
			index := -1
			dramaSourceAssetMentions(normalized, patterns, func(id string, start int) {
				if id == targetID && (index == -1 || start < index) {
					index = start
				}
			})
			if index < 0 {
				continue
			}
			excerpt := dramaAppearanceLineExcerpt(lines, row, utf8.RuneCountInString(normalized[:index]))
			if !seen[excerpt] {
				seen[excerpt] = true
				excerpts = append(excerpts, dramaAppearanceExcerpt{Title: dramaAppearanceText(chapter.Title, 50), Text: excerpt})
			}
			if len(excerpts) == limit {
				return excerpts
			}
		}
	}
	return excerpts
}

func dramaAppearanceLineExcerpt(lines []string, row, match int) string {
	// Whitespace and case normalization preserve the rune offsets after collapsing whitespace.
	original := []rune(strings.Join(strings.Fields(lines[row]), " "))
	if len(original) >= dramaAppearanceExcerptRunes {
		start := min(max(0, match-60), len(original)-dramaAppearanceExcerptRunes)
		return strings.TrimSpace(string(original[start : start+dramaAppearanceExcerptRunes]))
	}
	budget := dramaAppearanceExcerptRunes - len(original)
	excerpt := string(original)
	// Include the nearest adjacent action lines within the same paragraph.
	if row > 0 && budget > 1 {
		previous := []rune(strings.TrimSpace(lines[row-1]))
		length := min(len(previous), budget/2, 60)
		if length > 0 {
			excerpt = string(previous[len(previous)-length:]) + "\n" + excerpt
			budget -= length + 1
		}
	}
	if row+1 < len(lines) && budget > 1 {
		next := dramaAppearanceText(lines[row+1], budget-1)
		if next != "" {
			excerpt += "\n" + next
		}
	}
	return excerpt
}
