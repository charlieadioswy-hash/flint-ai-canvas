package production

import (
	"slices"
	"strings"
	"testing"
)

func TestSourceDialogueLinesDistinguishesWrittenText(t *testing.T) {
	for _, tc := range []struct {
		format string
		source string
		want   []string
	}{
		{SourceNovel, "招牌上写着“今日歇业”，她说：“明天再来吧。”", []string{"明天再来吧。"}},
		{SourceScript, "匾额：太平客栈\n字幕：「十年以后」\n小林：记得回家吃饭。", []string{"记得回家吃饭。"}},
	} {
		if got := SourceDialogueLines(tc.source, tc.format); !slices.Equal(got, tc.want) {
			t.Errorf("%s dialogue = %q, want %q", tc.format, got, tc.want)
		}
	}
}

func TestScriptDialogueKeepsVoiceoverAndItsBracketedContinuation(t *testing.T) {
	const monologue = "我叫秦子文，他是我弟，秦子武。三天前，我们整个小区都穿越到这个诡异的地方。"
	const complaint = "哥，我他妈真受够了，这鬼日子什么时候是个头！"
	const goodnight = "没事了，睡吧。"
	const score = "你成功在荒野安全生存了一天，今日表现综合评分:3分"
	const reward = "你获得奖励:打火石*1、简易陷阱制作图纸(残页)*1"
	source := strings.Join([]string{
		"秦子文os：我叫秦子文，（转头）他是我弟，秦子武。（闪回开始）三天前，我们整个小区都穿越到这个诡异的地方。",
		"她听见门外有人喊，“大家快进来！”",
		"秦子武（崩溃）：" + complaint, "秦子文：" + goodnight,
		"系统vo：「" + score + "」", "[" + reward + "」",
		"[字幕：稍后返回]", "△秦子文看向屏幕。", "[屏幕:剩余时间三分钟]",
	}, "\n")
	lines := SourceDialogueLines(source, SourceScript)
	want := []string{monologue, "大家快进来！", complaint, goodnight, score, reward}
	if !slices.Equal(lines, want) {
		t.Fatalf("source dialogue = %q, want %q", lines, want)
	}
	shots := []string{"我叫秦子文，", "他是我弟，秦子武。", "大家快进来！", "「" + score + "」[" + reward + "」"}
	if missing := MissingDialogue(lines, shots); !slices.Equal(missing, []string{monologue, complaint, goodnight}) {
		t.Fatalf("draft with only the opening of the monologue and no bedside exchange: %q", missing)
	}
	shots = append(shots[:1], "他是我弟，秦子武。三天前，", "我们整个小区都穿越到这个诡异的地方。", "大家快进来！", complaint, goodnight, score, reward)
	if missing := MissingDialogue(lines, shots); len(missing) != 0 {
		t.Fatalf("complete dialogue split across shots: %q", missing)
	}
	shots[len(shots)-1] = strings.Replace(reward, "(残页)", "", 1)
	if missing := MissingDialogue(lines, shots); !slices.Equal(missing, []string{reward}) {
		t.Fatalf("omitting the spoken item qualifier must be reported: %q", missing)
	}
	if lines := SourceDialogueLines("系统VO：「"+reward+"」", SourceScript); !slices.Equal(lines, []string{reward}) {
		t.Fatalf("a quoted announcement on the speaker line must retain its item qualifier: %q", lines)
	}
	if lines := SourceDialogueLines("旁白：["+score+"]\n["+reward+"]\n[闪回结束]\n[屏幕:清单关闭]", SourceScript); !slices.Equal(lines, []string{score, reward}) {
		t.Fatalf("bracketed announcements and stage directions: %q", lines)
	}
}

func TestExtractJSONObjectToleratesFences(t *testing.T) {
	raw := "好的，结果如下：\n```json\n{\"a\":1}\n```"
	got, err := ExtractJSONObject(raw)
	if err != nil || got != `{"a":1}` {
		t.Fatalf("got %q err %v", got, err)
	}
	if _, err := ExtractJSONObject("没有 JSON"); err == nil {
		t.Fatal("expected error")
	}
}

func TestReferenceTokensNormalizeAndFlagUnknownNumbers(t *testing.T) {
	text := CleanWrittenPrompt("林逸（@参考图1）站在石碑（参考图 3）旁，王镇山（参考图5）冷笑。")
	if text != "林逸（参考图1）站在石碑（参考图3）旁，王镇山（参考图5）冷笑。" {
		t.Fatalf("tokens must be normalized: %q", text)
	}
	if unknown := UnknownReferenceTokens(text, 4); len(unknown) != 1 || unknown[0] != "参考图5" {
		t.Fatalf("only out-of-range references are unknown: %v", unknown)
	}
}

func TestRewriteReferenceTokensKeepsAssetIdentityWhenOrderChanges(t *testing.T) {
	prompt := "@参考图1站在参考图 2前，参考图10保持不变。"
	got := RewriteReferenceTokens(prompt, map[string]string{"参考图1": "参考图2", "参考图2": "参考图1"})
	if got != "参考图2站在参考图1前，参考图10保持不变。" {
		t.Fatalf("references must be rewritten once without collisions: %q", got)
	}
}

func TestSegmentVideoPromptKeepsReferencesForSameNameAssets(t *testing.T) {
	prompt := SegmentVideoPrompt(SegmentPromptInput{
		References: []SegmentReference{
			{Label: "参考图1", Kind: "character", Name: "同名", Detail: "白衣青年"},
			{Label: "参考图2", Kind: "prop", Name: "同名", Detail: "红色钥匙"},
			{Label: "参考图3", Kind: "scene", Name: "同名", Detail: "蓝色房间"},
		},
		Shots: []SegmentShot{{DurationMs: 3000, Action: "青年拿起钥匙"}},
	})
	for _, label := range []string{"参考图1", "参考图2", "参考图3"} {
		if !strings.Contains(prompt, "同名（"+label+"）") {
			t.Fatalf("same names must not overwrite reference labels: %s", prompt)
		}
	}
}

func TestParsePlanCoversEveryChapterInBatch(t *testing.T) {
	batch := []Chapter{{Index: 1, Title: "一", Text: "甲"}, {Index: 2, Title: "二", Text: "乙"}, {Index: 3, Title: "三", Text: "丙"}}
	raw := `{"episodes":[{"title":"开端","chapters":[1,"2",9],"synopsis":"开端剧情"}]}`
	episodes, err := ParsePlan(raw, batch)
	if err != nil {
		t.Fatal(err)
	}
	if len(episodes) != 2 {
		t.Fatalf("want 2 episodes (one planned + one gap fill), got %d", len(episodes))
	}
	if got := episodes[0].Chapters; len(got) != 2 || got[0] != 1 || got[1] != 2 {
		t.Fatalf("chapter 9 is outside the batch and must be dropped: %v", got)
	}
	if episodes[1].Chapters[0] != 3 {
		t.Fatalf("uncovered chapter must become its own episode: %+v", episodes[1])
	}
}

func TestParseBibleDeduplicatesNames(t *testing.T) {
	raw := `{"characters":[{"name":"萧炎"},{"name":" 萧炎 "},{"name":"药老"}],"scenes":[{"name":"萧家"},{"name":"萧家"}]}`
	bible, err := ParseBible(raw)
	if err != nil {
		t.Fatal(err)
	}
	if len(bible.Characters) != 2 || len(bible.Scenes) != 1 {
		t.Fatalf("unexpected bible: %+v", bible)
	}
}

func TestParseBibleDoesNotDuplicateBaseLook(t *testing.T) {
	raw := `{"characters":[{"name":"主角","gender":"男","age":"青年","appearance":"黑发，白衣。","looks":[
		{"name":"初始造型","appearance":"初次登场的白衣少年"},
		{"name":"日常","appearance":" 黑发 白衣 "},
		{"name":"初登场","appearance":"男，青年，黑发白衣"},
		{"name":"夜行","appearance":"黑色夜行衣，蒙面","fromChapter":5},
		{"name":"潜行","appearance":"黑色夜行衣 蒙面"}
	]},{"name":"配角","appearance":"红衣","looks":[]}]}`
	bible, err := ParseBible(raw)
	if err != nil {
		t.Fatal(err)
	}
	if len(bible.Characters[0].Looks) != 1 || bible.Characters[0].Looks[0].Name != "夜行" || len(bible.Characters[1].Looks) != 0 {
		t.Fatalf("only an actual costume change should create another look: %+v", bible.Characters)
	}
}

func TestParseScriptDropsEmptyShotsAndClearsSpeaker(t *testing.T) {
	raw := `{"shots":[{"action":"他抬头","speaker":"萧炎","dialogue":""},{"speaker":"x"}]}`
	shots, err := ParseScript(raw)
	if err != nil {
		t.Fatal(err)
	}
	if len(shots) != 1 || shots[0].Speaker != "" || shots[0].ImagePrompt != "他抬头" {
		t.Fatalf("unexpected shots: %+v", shots)
	}
}

func TestShotDurationFollowsDialogue(t *testing.T) {
	if got := ShotDurationMs(3, "台词"); got != 5000 {
		t.Fatalf("script hint is raised to the 5s minimum, got %d", got)
	}
	if got := ShotDurationMs(0, ""); got != 5000 {
		t.Fatalf("default duration, got %d", got)
	}
	if got := ShotDurationMs(7.5, ""); got != 7500 {
		t.Fatalf("script hint within the pacing range is preserved, got %d", got)
	}
	if got := ShotDurationMs(40, ""); got != 40000 {
		t.Fatalf("unrepaired script hint is retained, got %d", got)
	}
	if got := ShotDurationMs(5, strings.Repeat("话", 26)); got != 6077 {
		t.Fatalf("a line longer than 5s extends the generated shot, got %d", got)
	}
	if got := ShotDurationMs(0, strings.Repeat("话", 90)); got != 20300 {
		t.Fatalf("unrepaired duration should still accommodate the line, got %d", got)
	}
	if got := ShotDurationMs(100, ""); got != MaxStoryboardShotSeconds*1000 {
		t.Fatalf("unrepaired duration stays within the storyboard range, got %d", got)
	}
}

func TestImportedShotKeepsWrittenDuration(t *testing.T) {
	// Pin legacy-standard defaults so this asserts duration fitting, not site-wide create defaults.
	rules := StoryboardSettings{Pacing: PacingFast, Dialogue: DialogueStandard}
	if got := rules.ImportedShotMs(8, ""); got != 8000 {
		t.Fatalf("a storyboard's 8s shot must stay 8s instead of the 6s pacing cap, got %d", got)
	}
	if got := rules.ImportedShotMs(1, strings.Repeat("话", 18)); got != 4500 {
		t.Fatalf("written duration still grows to fit the verbatim line, got %d", got)
	}
	if got := rules.ImportedShotMs(0, ""); got != DefaultShotMs {
		t.Fatalf("a missing duration falls back to the pacing estimate, got %d", got)
	}
	if got := rules.ImportedShotMs(90, ""); got != MaxStoryboardShotSeconds*1000 {
		t.Fatalf("same 60s cap as manual edits, got %d", got)
	}
	defaultRules := StoryboardSettings{}
	if got := defaultRules.ImportedShotMs(15, ""); got != 15000 {
		t.Fatalf("the default pacing cap does not apply to imported shot hints, got %d", got)
	}
	if got := defaultRules.ImportedShotMs(0, strings.Repeat("话", 90)); got != 20300 {
		t.Fatalf("an imported shot without a hint still fits the full line, got %d", got)
	}
	if got := defaultRules.ImportedShotMs(0, strings.Repeat("话", 400)); got != MaxStoryboardShotSeconds*1000 {
		t.Fatalf("an imported shot without a hint still uses the 60s cap, got %d", got)
	}
}

func TestGeneratedShotDurationScriptPrompt(t *testing.T) {
	settings := Settings{EpisodeSeconds: 60, Storyboard: StoryboardSettings{Pacing: PacingFiveSeconds, Dialogue: DialogueDense}}
	ctx := ScriptContext{Settings: settings, Segment: settings.Storyboard.SegmentLimits(DurationOptions{})}
	for _, pacing := range []string{PacingFiveSeconds, PacingFast, PacingSlow} {
		ctx.Settings.Storyboard.Pacing = pacing
		prompt := ScriptPrompt(ctx)
		for _, want := range []string{"确定镜头数量和全片时长", "每镜约 5 秒为目标", "单镜不得超过 10 秒", `"durationSeconds":5`, "预计超过 10 秒", "单镜台词建议约 12 字", "按顺序拼接须与原文逐字一致"} {
			if !strings.Contains(prompt, want) {
				t.Fatalf("%s script prompt is missing %q:\n%s", pacing, want, prompt)
			}
		}
	}
	ctx.SourceFormat = SourceStoryboard
	if prompt := ScriptPrompt(ctx); strings.Contains(prompt, "单镜不得超过 10 秒") {
		t.Fatalf("transcription prompt must preserve the storyboard's written durations:\n%s", prompt)
	}
}

func TestStoryboardRules(t *testing.T) {
	fast := StoryboardSettings{Pacing: PacingFast, Dialogue: DialogueDense, SegmentMode: SegmentFixed, SegmentSeconds: 10}
	if got := fast.ShotMs(9, ""); got != 9000 {
		t.Fatalf("fast pacing keeps a valid duration, got %d", got)
	}
	if got := fast.ShotMs(15, strings.Repeat("话", 91)); got != 20522 {
		t.Fatalf("fast pacing preserves the unrepaired spoken duration, got %d", got)
	}
	if got := fast.ShotTarget(300); got != 60 {
		t.Fatalf("5 minutes of 5s shots is 60 shots, got %d", got)
	}
	if got := fast.LineTarget(300); got != 60 {
		t.Fatalf("dense dialogue target allows one line per 5-second shot, got %d", got)
	}
	upTo15 := DurationOptions{Max: 15}
	if got := fast.SegmentLimits(upTo15); got != (SegmentLimits{Mode: SegmentFixed, MinMs: 10000, MaxMs: 10000}) {
		t.Fatalf("fixed segment keeps its length under the model max: %+v", got)
	}
	if got := (StoryboardSettings{SegmentMode: SegmentFixed, SegmentSeconds: 30}).SegmentLimits(upTo15); got.MaxMs != 15000 {
		t.Fatalf("fixed segment is capped by the model max: %+v", got)
	}
	if got := (StoryboardSettings{}).SegmentLimits(upTo15); got != (SegmentLimits{Mode: SegmentStory, MinMs: 10000}) {
		t.Fatalf("default story segment should have only a 10s minimum: %+v", got)
	}
	if got := (StoryboardSettings{SegmentMode: SegmentRange, SegmentMinSeconds: 20, SegmentMaxSeconds: 8}).SegmentLimits(upTo15); got != (SegmentLimits{Mode: SegmentRange, MinMs: 8000, MaxMs: 15000}) {
		t.Fatalf("range is ordered and capped by the model max: %+v", got)
	}
	// 模型下限在每种模式下都生效，智能模式也不例外；设置的上限低于模型下限时抬到模型下限。
	fiveToTen := DurationOptions{Values: []int{10, 5}}
	if got := (StoryboardSettings{SegmentMode: SegmentAuto}).SegmentLimits(fiveToTen); got != (SegmentLimits{Mode: SegmentAuto, MinMs: 5000, MaxMs: 10000}) {
		t.Fatalf("auto segment uses the model min and max: %+v", got)
	}
	if got := (StoryboardSettings{SegmentMode: SegmentFixed, SegmentSeconds: 4}).SegmentLimits(fiveToTen); got != (SegmentLimits{Mode: SegmentFixed, MinMs: 5000, MaxMs: 5000}) {
		t.Fatalf("fixed segment is raised to the model min: %+v", got)
	}
	if got := (StoryboardSettings{SegmentMode: SegmentRange, SegmentMinSeconds: 4, SegmentMaxSeconds: 8}).SegmentLimits(DurationOptions{Min: 6, Max: 30, Step: 1}); got != (SegmentLimits{Mode: SegmentRange, MinMs: 6000, MaxMs: 8000}) {
		t.Fatalf("range minimum is raised to the model min: %+v", got)
	}
	if got := (StoryboardSettings{SegmentMode: SegmentRange, SegmentMinSeconds: 4, SegmentMaxSeconds: 4}).SegmentLimits(DurationOptions{Min: 5, Max: 30, Step: 1}); got != (SegmentLimits{Mode: SegmentRange, MinMs: 5000, MaxMs: 5000}) {
		t.Fatalf("range below the model min becomes the model min: %+v", got)
	}
	if auto := (StoryboardSettings{SegmentMode: SegmentAuto}).PromptRules(300, (StoryboardSettings{SegmentMode: SegmentAuto}).SegmentLimits(fiveToTen), SourceScript, 0, false); !strings.Contains(auto, "单段 5–10 秒") || !strings.Contains(auto, "最短 5 秒") {
		t.Fatalf("auto prompt rules must state the model minimum:\n%s", auto)
	}
	rules := fast.PromptRules(300, fast.SegmentLimits(upTo15), SourceScript, 0, false)
	for _, want := range []string{"每 10 秒一个剧情段", "单镜不得超过 10 秒", "每 5 秒一句", "逐字取自原文"} {
		if !strings.Contains(rules, want) {
			t.Fatalf("prompt rules missing %q:\n%s", want, rules)
		}
	}
	forced := StoryboardSettings{Transition: TransitionBlack}
	if forced.EffectiveTransition("cut", false) != TransitionBlack || forced.EffectiveTransition("", true) != TransitionCut {
		t.Fatalf("forced transition applies to every cut but never before the first shot")
	}
	if (StoryboardSettings{}).EffectiveTransition("闪白", false) != TransitionWhite {
		t.Fatalf("auto mode keeps the script transition")
	}
	if strings.Contains(rules, "全集约") {
		t.Fatal("smart pacing must not impose a duration-based total number of lines")
	}
}

func TestSnapVideoSeconds(t *testing.T) {
	if got := SnapVideoSeconds(4700, DurationOptions{Values: []int{10, 5}}); got != 5 {
		t.Fatalf("want 5, got %d", got)
	}
	if got := SnapVideoSeconds(5100, DurationOptions{Values: []int{5, 10}}); got != 10 {
		t.Fatalf("want 10, got %d", got)
	}
	if got := SnapVideoSeconds(3200, DurationOptions{Min: 2, Max: 12, Step: 1}); got != 4 {
		t.Fatalf("want 4, got %d", got)
	}
	if got := SnapVideoSeconds(20000, DurationOptions{Values: []int{5, 10}}); got != 10 {
		t.Fatalf("longest available, got %d", got)
	}
	wide := DurationOptions{Min: 4, Max: 199, Step: 2}
	if got := SnapVideoSeconds(149500, wide); got != 150 {
		t.Fatalf("range must use every supported step, got %d", got)
	}
	if got := SnapVideoSeconds(201000, wide); got != 198 {
		t.Fatalf("range should cap at its last valid step, got %d", got)
	}
	if min, max := wide.Bounds(); min != 4 || max != 198 {
		t.Fatalf("range bounds = %d–%d", min, max)
	}
	if got := SnapVideoSeconds(6200, DurationOptions{}); got != 10 {
		t.Fatalf("duration without a declaration should retain the fallback, got %d", got)
	}
}

func TestCastIndexMatchesAliases(t *testing.T) {
	index := NewCastIndex()
	index.Add("c1", "萧炎", "炎儿", "萧少爷")
	if id, ok := index.Lookup("炎儿"); !ok || id != "c1" {
		t.Fatal("alias lookup failed")
	}
	if _, ok := index.Lookup("药老"); ok {
		t.Fatal("unexpected match")
	}
}

func TestSampleNovelRespectsBudget(t *testing.T) {
	chapters := make([]Chapter, 100)
	for i := range chapters {
		chapters[i] = Chapter{Index: i + 1, Title: "章", Text: strings.Repeat("字", 2000)}
	}
	sample := SampleNovel(chapters, 10000)
	if n := len([]rune(sample)); n > 11000 {
		t.Fatalf("sample too long: %d", n)
	}
	if !strings.Contains(sample, "节选") {
		t.Fatal("later chapters should be sampled")
	}
}

func TestSegmentShotsGroupsScenesIntoReviewableBlocks(t *testing.T) {
	scenes := []string{"大厅", "大厅", "大厅", "大厅", "后山", "后山", "后山", "后山", "后山", "后山", "后山", "后山", "后山", "后山", "后山", "后山", "门口"}
	durations := make([]int64, len(scenes))
	for i := range durations {
		durations[i] = 2000
	}
	segments := SegmentShotsForVideo(scenes, durations, SegmentLimits{Mode: SegmentAuto})
	covered := 0
	for i, segment := range segments {
		size := segment.End - segment.Start
		if size > MaxSegmentShots {
			t.Fatalf("segment %d too large: %d", i, size)
		}
		if segment.Start != covered {
			t.Fatalf("segments must be contiguous: %+v", segments)
		}
		covered = segment.End
	}
	if covered != len(scenes) {
		t.Fatalf("segments must cover all shots: %d/%d", covered, len(scenes))
	}
	if segments[0].Title != "大厅" || segments[0].End != 4 {
		t.Fatalf("first scene should be its own segment: %+v", segments[0])
	}
	// 尾部只有 1 镜的“门口”必须并入前一段，而不是单独成段。
	last := segments[len(segments)-1]
	if last.End-last.Start < MinSegmentShots {
		t.Fatalf("tiny tail segment should be merged: %+v", segments)
	}
}

func TestSegmentVideoPrompt(t *testing.T) {
	prompt := SegmentVideoPrompt(SegmentPromptInput{
		Index: 2, Count: 4, Title: "神丹入腹", AspectRatio: "9:16", Style: "国漫3D", Language: "中文", FirstFrame: true,
		References: []SegmentReference{{Label: "参考图1", Kind: "character", Name: "陆沉", Detail: "18岁少年，粗麻道袍", Voice: "低沉青年音"}, {Label: "参考图2", Kind: "scene", Name: "演武台", Detail: "汉白玉浮空台"}},
		Shots: []SegmentShot{
			{ShotSize: "特写", Camera: "推", ImagePrompt: "陆沉趴在泥里", Action: "陆沉吞下神丹", Speaker: "二狗", Dialogue: "张嘴！", DurationMs: 5500},
			{ShotSize: "中景", Camera: "固定", Action: "金色气浪炸开", DurationMs: 6000, Transition: TransitionBlack},
		},
	})
	for _, want := range []string{
		"严格从第2段视频末尾的站位", "第3段视频《神丹入腹》", "11.5秒｜9:16｜国漫3D｜中文对白｜无字幕｜2个镜头",
		"首帧即第2段视频最后一帧（随请求附带）", "陆沉（参考图1）", "演武台（参考图2）", "资产外观与固定声线以随请求提供的最新资产设定为准",
		"【00.00—05.50秒｜镜头一：特写·推】", "85mm特写，缓慢推近。", "二狗：“张嘴！”",
		"【05.50—11.50秒｜镜头二：中景】", "本镜从黑场淡入。", "无台词。", "作为第4段的接续基准",
	} {
		if !strings.Contains(prompt, want) {
			t.Fatalf("segment prompt missing %q:\n%s", want, prompt)
		}
	}
	pending := SegmentVideoPrompt(SegmentPromptInput{Index: 1, Count: 4, Shots: []SegmentShot{{DurationMs: 3000, ImagePrompt: "雨夜"}}})
	if strings.Contains(pending, "最后一帧（随请求附带）") || !strings.Contains(pending, "上一段视频尚未生成") {
		t.Fatalf("without a tail frame the prompt must not claim one is attached:\n%s", pending)
	}
	last := SegmentVideoPrompt(SegmentPromptInput{Index: 3, Count: 4, Shots: []SegmentShot{{DurationMs: 3000}}})
	if strings.Contains(last, "接续基准") {
		t.Fatal("the last segment must not freeze for a next segment")
	}
}

func TestSegmentPromptKeepsDialogueAndDefersVoiceToAssets(t *testing.T) {
	prompt := SegmentVideoPrompt(SegmentPromptInput{Index: 0, Count: 2, Language: "中文", Shots: []SegmentShot{{Speaker: "林逸", Dialogue: "我来守护你。", DurationMs: 5000}}, References: []SegmentReference{{Kind: "character", Name: "林逸", Voice: "少年低沉", Label: "参考图1"}}})
	for _, text := range []string{"我来守护你。", "林逸（参考图1）", "最新资产设定", "口型与台词同步", "末0.5秒"} {
		if !strings.Contains(prompt, text) {
			t.Fatalf("missing %s: %s", text, prompt)
		}
	}
	if strings.Contains(prompt, "少年低沉") {
		t.Fatal("segment draft must not freeze a character's asset voice")
	}
}

func TestSegmentShotsForVideoRespectsModelLimit(t *testing.T) {
	scenes := []string{"大殿", "大殿", "大殿", "大殿", "后山", "后山"}
	durations := []int64{5000, 5000, 5000, 5000, 4000, 4000}
	segments := SegmentShotsForVideo(scenes, durations, SegmentLimits{Mode: SegmentAuto, MaxMs: 15000})
	// 大殿第 4 镜超出 15 秒被切出，只有 1 镜，可与后山合并（5+8=13 秒 ≤ 15 秒）。
	want := []Segment{{Start: 0, End: 3, Title: "大殿"}, {Start: 3, End: 6, Title: "大殿 / 后山"}}
	if len(segments) != len(want) {
		t.Fatalf("segments = %+v", segments)
	}
	for i := range want {
		if segments[i] != want[i] {
			t.Fatalf("segment %d = %+v, want %+v", i, segments[i], want[i])
		}
	}
	long := SegmentShotsForVideo([]string{"a", "a"}, []int64{20000, 3000}, SegmentLimits{Mode: SegmentAuto, MaxMs: 15000})
	if len(long) != 2 || long[0].End != 1 {
		t.Fatalf("a shot longer than the limit must stand alone: %+v", long)
	}
	// 固定 10 秒：跨场景也按时长装箱，不在场景切换处断开。
	fixed := SegmentShotsForVideo(scenes, durations, SegmentLimits{Mode: SegmentFixed, MinMs: 10000, MaxMs: 10000})
	if len(fixed) != 3 || fixed[0].End != 2 || fixed[1].End != 4 || fixed[2].End != 6 || fixed[2].Title != "后山" {
		t.Fatalf("fixed segments pack by duration: %+v", fixed)
	}
	// 范围 12–20 秒：大殿 20 秒成段；后山 8 秒不足下限且并入会超过上限，从大殿末尾挪一镜过来（15 秒 + 13 秒）。
	ranged := SegmentShotsForVideo(scenes, durations, SegmentLimits{Mode: SegmentRange, MinMs: 12000, MaxMs: 20000})
	if len(ranged) != 2 || ranged[0].End != 3 || ranged[1].Start != 3 || ranged[1].Title != "大殿 / 后山" {
		t.Fatalf("a short trailing range segment borrows shots from the previous one: %+v", ranged)
	}
	// 范围 12–20 秒、场景很碎：未达到下限时不在场景切换处断开。
	choppy := SegmentShotsForVideo([]string{"a", "b", "c", "d", "e", "f"}, []int64{4000, 4000, 4000, 4000, 4000, 4000}, SegmentLimits{Mode: SegmentRange, MinMs: 12000, MaxMs: 20000})
	if len(choppy) != 2 || choppy[0].End != 3 || choppy[0].Title != "a / b / c" {
		t.Fatalf("range segments wait for the minimum before a scene break: %+v", choppy)
	}
}

func TestSegmentShotsForVideoRebalancesShortTrailingSegment(t *testing.T) {
	same := []string{"a", "a", "a", "a"}
	// 4+4+4=12 秒装满上限，最后 1 秒并不进前一段；挪一镜后两段为 8 秒与 5 秒，都不低于 5 秒下限。
	balanced := SegmentShotsForVideo(same, []int64{4000, 4000, 4000, 1000}, SegmentLimits{Mode: SegmentRange, MinMs: 5000, MaxMs: 12000})
	if len(balanced) != 2 || balanced[0] != (Segment{Start: 0, End: 2, Title: "a"}) || balanced[1] != (Segment{Start: 2, End: 4, Title: "a"}) {
		t.Fatalf("short trailing segment must borrow from the previous one: %+v", balanced)
	}
	// 挪走一镜会让前一段跌破 6 秒下限：保持原样，由提交时按模型档位补足。
	kept := SegmentShotsForVideo(same[:3], []int64{5000, 5000, 1000}, SegmentLimits{Mode: SegmentRange, MinMs: 6000, MaxMs: 10000})
	if len(kept) != 2 || kept[0].End != 2 || kept[1].Start != 2 {
		t.Fatalf("rebalancing must not push the previous segment below the minimum: %+v", kept)
	}
	// 前一段 9 秒的单镜挪过来会超过 10 秒上限：保持原样。
	overflow := SegmentShotsForVideo(same, []int64{5000, 5000, 9000, 2000}, SegmentLimits{Mode: SegmentRange, MinMs: 3000, MaxMs: 10000})
	if len(overflow) != 3 || overflow[2] != (Segment{Start: 3, End: 4, Title: "a"}) {
		t.Fatalf("rebalancing must not exceed the maximum: %+v", overflow)
	}
	// 智能模式同样按模型下限补足最后一段：后山 3 秒不足 4 秒下限，从前一段借一镜（4 秒 + 7 秒）。
	auto := SegmentShotsForVideo([]string{"a", "a", "b", "b"}, []int64{4000, 4000, 2000, 1000}, SegmentLimits{Mode: SegmentAuto, MinMs: 4000, MaxMs: 10000})
	if len(auto) != 2 || auto[0] != (Segment{Start: 0, End: 1, Title: "a"}) || auto[1] != (Segment{Start: 1, End: 4, Title: "a / b"}) {
		t.Fatalf("auto mode must rebalance to the model minimum: %+v", auto)
	}
}

func TestStripFrameDirectivesRemovesWorkFrameRules(t *testing.T) {
	for _, tc := range []struct {
		in       string
		unwanted []string
		wanted   []string
	}{
		{"真人实拍质感，竖屏构图主体突出。横版构图，主体完整。9:16竖屏构图，冷灰蓝色调；16:9画幅比例。", []string{"竖屏", "横版", "9:16", "16:9", "画幅"}, []string{"真人实拍质感", "主体突出", "主体完整", "冷灰蓝色调"}},
		{"9:16 竖屏，人物居中", []string{"9:16", "竖屏"}, []string{"人物居中"}},
		{"画面比例为 9：16，冷色调；竖向构图", []string{"9：16", "比例", "竖向"}, []string{"冷色调"}},
		// 不是画幅要求的文字不动：短剧题材、相机画幅、时间。
		{"竖屏短剧风格，全画幅相机质感，12:30 的暖光", []string{"竖屏"}, []string{"短剧风格", "全画幅相机质感", "12:30 的暖光"}},
	} {
		got := StripFrameDirectives(tc.in)
		for _, item := range tc.unwanted {
			if strings.Contains(got, item) {
				t.Fatalf("StripFrameDirectives(%q) = %q, still contains %q", tc.in, got, item)
			}
		}
		for _, item := range tc.wanted {
			if !strings.Contains(got, item) {
				t.Fatalf("StripFrameDirectives(%q) = %q, lost %q", tc.in, got, item)
			}
		}
		if strings.HasPrefix(got, "，") || strings.Contains(got, "，，") || strings.Contains(got, "。。") {
			t.Fatalf("StripFrameDirectives(%q) left dangling punctuation: %q", tc.in, got)
		}
	}
	if got := StripFrameDirectives("9:16竖屏构图"); got != "" {
		t.Fatalf("a rule made only of frame directives must become empty, got %q", got)
	}
	if got := WithAssetRatio("横版构图，人物完整。", "9:16"); !strings.Contains(got, "最终输出画幅必须为 9:16，竖版，高度大于宽度") {
		t.Fatalf("portrait ratio was not appended: %s", got)
	}
	if got := WithAssetRatio("道具设定图", "16:9"); !strings.HasSuffix(got, "最终输出画幅必须为 16:9，横版，宽度大于高度；不得改成其他比例。") {
		t.Fatalf("landscape ratio was not appended: %s", got)
	}
}

// 设定和方案模板里的文字不经过画幅清理：角色设定里的“1:1 比例复刻”“竖向条纹”原样发给模型。
func TestCastImagePromptKeepsCastDescription(t *testing.T) {
	prompt := CastImagePrompt(AssetSettings{Mode: AssetModeCloseupTurnaround}, "prop", "城堡模型", "按 1:1 比例复刻的城堡模型，竖向条纹底座", StripFrameDirectives("写实，9:16 竖屏构图"), StripFrameDirectives("冷色调；竖屏"))
	for _, wanted := range []string{"按 1:1 比例复刻的城堡模型", "竖向条纹底座", "横版构图", "写实", "冷色调"} {
		if !strings.Contains(prompt, wanted) {
			t.Fatalf("cast prompt lost %q: %s", wanted, prompt)
		}
	}
	if strings.Contains(prompt, "9:16") || strings.Contains(prompt, "竖屏") {
		t.Fatalf("work frame rules leaked into the asset prompt: %s", prompt)
	}
}

// 道具模板和场景一样存进作品设置：没存过用默认模板，存了按存的渲染，未知变量保存时拒绝。
func TestCastImagePromptUsesPropTemplate(t *testing.T) {
	if got := (AssetSettings{}).Normalized().PropPrompt; got != DefaultPropPrompt() {
		t.Fatalf("empty prop prompt must fall back to the default template, got %q", got)
	}
	custom := AssetSettings{PropPrompt: "{{项目画风}}｜{{道具名称}}｜{{道具设定}}"}
	if got := CastImagePrompt(custom, "prop", "短斧", "黑色斧刃", "国漫3D", ""); got != "国漫3D｜短斧｜黑色斧刃" {
		t.Fatalf("prop prompt must render the saved template, got %q", got)
	}
	if problem := ValidateAssetPrompts(AssetSettings{PropPrompt: "{{道具名称}}{{角色名称}}"}.Normalized()); !strings.Contains(problem, "道具参考图提示词") || !strings.Contains(problem, "{{角色名称}}") {
		t.Fatalf("unknown prop placeholder must be rejected, got %q", problem)
	}
}

func TestSegmentWriterUsesSkill(t *testing.T) {
	in := SegmentPromptInput{Index: 0, Count: 2, Shots: []SegmentShot{{DurationMs: 5000, Dialogue: "醒了"}}}
	plain := SegmentWriterPrompt(in, "素材", "", nil)
	if strings.Contains(plain, "【写作技能") {
		t.Fatal("no skill selected must not mention a skill")
	}
	withSkill := SegmentWriterPrompt(in, "素材", "", &WritingSkill{Name: "老李分镜", Path: "SKILL.md", Content: "每段先写承接，再写五镜"})
	for _, want := range []string{"【写作技能：老李分镜】", "SKILL.md", "每段先写承接，再写五镜", "【硬性规则】始终适用"} {
		if !strings.Contains(withSkill, want) {
			t.Fatalf("skill prompt missing %q", want)
		}
	}
}
