package production

import (
	"bytes"
	"cmp"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

// 台词核对：从原文提取应当逐字保留的台词，再与镜头台词逐句比对，找出被删掉或改写的台词。
// 只比较文字与数字，忽略标点、空白和镜头间的拆分，所以按标点拆到多个镜头的长句仍算保留。

var storyboardMetaKeys = map[string]bool{
	"场景": true, "场": true, "场次": true, "时间": true, "地点": true, "人物": true, "角色": true, "出场": true, "出场人物": true,
	"景别": true, "运镜": true, "镜头": true, "镜号": true, "画面": true, "动作": true, "时长": true, "备注": true, "字幕": true,
	"音效": true, "音乐": true, "bgm": true, "转场": true, "道具": true, "服装": true, "环境": true, "光线": true, "内景": true,
	"外景": true, "标题": true, "梗概": true, "简介": true, "剧情": true, "钩子": true, "悬念": true, "主题": true, "机位": true,
	"构图": true, "特效": true, "画面特效": true, "特写": true, "灯光": true, "闪回": true, "屏显": true, "弹窗": true, "系统提示": true, "公告": true, "提示词": true, "说明": true, "注": true, "集数": true, "本集": true, "第一幕": true, "幕": true,
}

func isStoryboardMetaKey(name string) bool {
	key := strings.ToLower(strings.TrimSpace(name))
	if storyboardMetaKeys[key] {
		return true
	}
	// “第3场”“第1集”“镜头5”这类编号标题不是说话人。
	return strings.HasPrefix(key, "第") || strings.HasPrefix(key, "镜头") || strings.HasPrefix(key, "场景")
}

var (
	parenthetical = regexp.MustCompile(`（[^）]*）|\([^)]*\)`)
	listMarker    = regexp.MustCompile(`^\s*(?:[-*•△▲]+|\d+[.、)）])\s*`)
)

// dialogueKey 只保留文字与数字，用于忽略标点和拆分差异的比较。
func dialogueKey(value string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(value) {
		if unicode.IsLetter(r) || unicode.IsNumber(r) {
			b.WriteRune(r)
		}
	}
	return b.String()
}

var writtenQuote = regexp.MustCompile(`(?:匾额|牌匾|招牌|门牌|路牌|牌子|标牌|告示|海报|横幅|纸条|字条|信纸|信件|屏幕|字幕|石碑|碑文|墙上|信上)(?:上|里|中)?\s*(?:赫然)?(?:(?:写|刻|印|标)(?:着|有|道)?|显示着?|[：:])\s*[：:]?\s*$`)
var spokenQuote = regexp.MustCompile(`“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"`)
var scriptQuote = regexp.MustCompile(parenthetical.String() + "|" + spokenQuote.String())
var speechVerb = regexp.MustCompile(`(?:说|喊|问|答|叫)(?:道)?$`)
var broadcastField = regexp.MustCompile(`(?:奖励|评分|得分|倒计时|剩余时间)$`)
var voiceDirection = regexp.MustCompile(`[（(](?:停顿|转头|快切|闪回(?:开始|结束)|(?:音效|动作)[：:][^）)]*)[）)]`)

// SourceSpeech 是原文中的一次发言。Start 是原文字节偏移，直接导入的分镜表使用 -1。
type SourceSpeech struct {
	Text    string
	Speaker string // 叙述中的引语没有明确角色行，留空。
	Start   int
}

func appendQuotedSpeeches(speeches []SourceSpeech, text string, offset int, pattern *regexp.Regexp) []SourceSpeech {
	previousEnd := 0
	for _, span := range pattern.FindAllStringIndex(text, -1) {
		context := text[previousEnd:span[0]]
		previousEnd = span[1]
		literal := text[span[0]:span[1]]
		content := trimQuotes(literal)
		if content == literal {
			continue // 剧本中的表演括注也被整段匹配，里面的引语不单独计入对白。
		}
		if i := strings.LastIndexAny(context, "，。！？；,.!?;\n"); i >= 0 {
			context = context[i:]
		}
		if writtenQuote.MatchString(context) {
			continue
		}
		length := utf8.RuneCountInString(dialogueKey(content))
		// 无说话人的短引语也可能只是“咚！”一类声响或专有名词。
		attributed := speechVerb.MatchString(strings.TrimRight(context, "：: \t"))
		if length >= 4 || length > 0 && attributed || length >= 2 && strings.ContainsAny(content, "，。！？…!?,~～、；") {
			speeches = append(speeches, SourceSpeech{Text: content, Start: offset + span[0]})
		}
	}
	return speeches
}

// 剧本可能用半角方括号开始播报续行，再用中文引号收尾。
func bracketedScriptText(line string) (string, bool) {
	for _, pair := range [][2]string{{"[", "]"}, {"[", "」"}, {"［", "］"}, {"【", "】"}} {
		if inner, ok := strings.CutPrefix(line, pair[0]); ok {
			if content, ok := strings.CutSuffix(inner, pair[1]); ok {
				return strings.TrimSpace(content), true
			}
		}
	}
	return "", false
}

// 剧本用“秦子文os”“系统VO”或“系统（VO）”标记发声方式，说话人仍是同一角色。
func scriptSpeaker(name, cue string) (string, bool) {
	if inner, ok := bracketedScriptText(name); ok {
		name = inner
	}
	lower := strings.ToLower(name)
	switch lower {
	case "画外音", "旁白", "系统音", "vo":
		return name, true
	}
	if len(name) > 2 && (strings.HasSuffix(lower, "vo") || strings.HasSuffix(lower, "os")) {
		base, mode := name[:len(name)-2], name[len(name)-2:]
		last, _ := utf8.DecodeLastRuneInString(base)
		if unicode.Is(unicode.Han, last) || mode == strings.ToUpper(mode) {
			return base, strings.HasSuffix(lower, "vo")
		}
	}
	cue = strings.Trim(strings.TrimSpace(cue), "（）() ")
	return name, strings.EqualFold(cue, "VO") || cue == "画外音" || cue == "旁白"
}

func voiceoverText(body string) string {
	// 括号、引号与开头的表演提示可互相套用。正文只移除明确的表演提示，保留“图纸(残页)”的限定词。
	for {
		if inner, ok := bracketedScriptText(body); ok {
			body = inner
		} else if inner := trimQuotes(body); inner != body {
			body = inner
		} else if cue := leadingCue.FindString(body); cue != "" {
			body = strings.TrimSpace(body[len(cue):])
		} else {
			return voiceDirection.ReplaceAllString(body, "")
		}
	}
}

// scriptSpeech 识别整行角色对白、播报续行或场面说明。只有未识别的叙述行再按引语解析。
func scriptSpeech(line, previousVoice string) (speech SourceSpeech, nextVoice string, classified bool) {
	content, bracketed := bracketedScriptText(line)
	if !bracketed {
		content = line
	}
	match := speakerPrefix.FindStringSubmatch(content)
	if match != nil {
		speaker, voice := scriptSpeaker(match[1], match[2])
		if !voice && (isStoryboardMetaKey(speaker) || writtenQuote.MatchString(speaker+"：")) {
			return SourceSpeech{}, "", true
		}
		if !bracketed || voice || !broadcastField.MatchString(speaker) {
			body := strings.TrimSpace(match[3])
			if voice {
				return SourceSpeech{Text: voiceoverText(body), Speaker: speaker}, speaker, true
			}
			if !bracketed && speechVerb.MatchString(speaker) && trimQuotes(body) != body {
				return SourceSpeech{}, "", false // “她低声说：‘……’”是叙述引语。
			}
			return SourceSpeech{Text: trimQuotes(parenthetical.ReplaceAllString(body, "")), Speaker: speaker}, "", true
		}
	}
	if bracketed {
		// 无角色标签的括注可续接明确画外音。无字段、无句读的“[闪回结束]”终止播报。
		if previousVoice != "" && (strings.ContainsAny(content, "：:。！？!?…") || strings.HasSuffix(line, "」")) {
			return SourceSpeech{Text: content, Speaker: previousVoice}, previousVoice, true
		}
		return SourceSpeech{}, "", true
	}
	return SourceSpeech{}, "", false
}

// SourceSpeeches 按原文位置提取发言，包括台词相同的不同轮次。
func SourceSpeeches(text string, format string) []SourceSpeech {
	format = NormalizeSourceFormat(format)
	var speeches []SourceSpeech
	if format == SourceStoryboard {
		if shots, err := ParseStoryboardSource(text); err == nil && shots != nil {
			for _, shot := range shots {
				if dialogueKey(shot.Dialogue) != "" {
					speeches = append(speeches, SourceSpeech{Text: shot.Dialogue, Speaker: shot.Speaker, Start: -1})
				}
			}
			return speeches
		}
	}
	if format == SourceNovel {
		return appendQuotedSpeeches(speeches, text, 0, spokenQuote)
	}
	quotes := spokenQuote.FindAllStringIndex(text, -1)
	start, end, proseStart := 0, 0, 0
	voice := ""
	for part := range strings.SplitAfterSeq(text, "\n") {
		end += len(part)
		for len(quotes) > 0 && quotes[0][1] <= end {
			quotes = quotes[1:]
		}
		if len(quotes) > 0 && quotes[0][0] < end {
			continue // 同一段带引号的对白可以换行，等到引号闭合后再识别说话人。
		}
		raw := text[start:end]
		line := listMarker.ReplaceAllString(strings.TrimLeftFunc(raw, unicode.IsSpace), "")
		speech, nextVoice, classified := scriptSpeech(strings.TrimSpace(line), voice)
		voice = nextVoice
		if classified {
			speeches = appendQuotedSpeeches(speeches, text[proseStart:start], proseStart, scriptQuote)
			if dialogueKey(speech.Text) != "" {
				speech.Start = end - len(line)
				speeches = append(speeches, speech)
			}
			proseStart = end
		}
		start = end
	}
	return appendQuotedSpeeches(speeches, text[proseStart:], proseStart, scriptQuote)
}

func SourceDialogueText(text string, format string) []string {
	return ScriptDialoguePlan{SourceSpeeches(text, format)}.Lines()
}

// MissingDialogueText 逐次核对发言，跨镜头拆开的台词可拼接。界面只标示遗漏或改写。
func MissingDialogueText(sourceLines []string, shotDialogues []string) []string {
	var joined bytes.Buffer
	shotBoundary := map[int]bool{0: true}
	for _, line := range shotDialogues {
		joined.WriteString(dialogueKey(line))
		shotBoundary[joined.Len()] = true
	}
	actual := joined.Bytes()
	keys := make([][]byte, len(sourceLines))
	order := make([]int, len(sourceLines))
	tail := actual
	inOrder := true
	for i, line := range sourceLines {
		keys[i] = []byte(dialogueKey(line))
		order[i] = i
		if inOrder {
			_, tail, inOrder = bytes.Cut(tail, keys[i])
		}
	}
	if inOrder {
		return []string{}
	}
	// 草稿可能缺句或调整顺序。优先认领长句，避免其中的“回家”抵扣另一次独立发言。
	slices.SortStableFunc(order, func(a, b int) int { return cmp.Compare(len(keys[b]), len(keys[a])) })
	for _, i := range order {
		if len(keys[i]) == 0 {
			continue
		}
		if at := spokenOccurrence(actual, keys[i], shotBoundary); at >= 0 {
			clear(actual[at : at+len(keys[i])])
			keys[i] = nil
		}
	}
	missing := []string{}
	for i, line := range sourceLines {
		if len(keys[i]) > 0 {
			missing = append(missing, line)
		}
	}
	return missing
}

// 同一句在多个位置成立时优先用完整镜头，避免挪用上一句末字来拼后一句的重复用词。
func spokenOccurrence(text, key []byte, shotBoundary map[int]bool) int {
	first := -1
	for start := 0; start <= len(text)-len(key); {
		at := bytes.Index(text[start:], key)
		if at < 0 {
			break
		}
		at += start
		if first < 0 {
			first = at
		}
		if shotBoundary[at] && shotBoundary[at+len(key)] {
			return at
		}
		start = at + 1
	}
	return first
}

var novelQuotes = regexp.MustCompile(`“([^”]+)”|「([^」]+)」|『([^』]+)』|"([^"]+)"`)
var quotePairs = map[rune]rune{'“': '”', '「': '」', '『': '』', '"': '"'}

type DialogueLine struct {
	Speaker string
	Text    string
}

func CheckAdaptedDialogueSources(chapters []string, shots []ScriptShot) (int, []string) {
	selected := 0
	var missing []string
	for index, shot := range shots {
		if strings.TrimSpace(shot.Dialogue) == "" {
			continue
		}
		selected++
		quote := strings.TrimSpace(shot.SourceQuote)
		found := false
		if dialogueKey(quote) != "" && utf8.RuneCountInString(quote) <= 300 {
			for _, chapter := range chapters {
				if strings.Contains(chapter, quote) {
					found = true
					break
				}
			}
		}
		if !found {
			missing = append(missing, fmt.Sprintf("第%d镜 %s：%s", index+1, shot.Speaker, shot.Dialogue))
		}
	}
	return selected, missing
}

func novelSpeaker(label string, characters *CastIndex) string {
	label = strings.TrimSpace(label)
	for _, verb := range []string{"说道", "问道", "答道", "喊道", "回道", "说", "问", "答", "喊", "道", ""} {
		if name, ok := strings.CutSuffix(label, verb); ok {
			if IsNarrator(name) {
				return "旁白"
			}
			if id, found := characters.Lookup(name); found {
				return id
			}
		}
	}
	return ""
}

func novelPassages(chapters []string, characters *CastIndex) []DialogueLine {
	var passages []DialogueLine
	add := func(speaker, text string) {
		if key := dialogueKey(text); key != "" {
			passages = append(passages, DialogueLine{Speaker: speaker, Text: key})
		}
	}
	addNarration := func(text string) {
		for _, paragraph := range strings.Split(text, "\n") {
			if match := speakerPrefix.FindStringSubmatch(paragraph); match != nil {
				if speaker := novelSpeaker(match[1], characters); speaker != "" {
					add(speaker, match[3])
					continue
				}
			}
			add("旁白", paragraph)
		}
	}
	for _, chapter := range chapters {
		position := 0
		for _, quote := range novelQuotes.FindAllStringIndex(chapter, -1) {
			prefix := chapter[position:quote[0]]
			addNarration(prefix)
			label := strings.TrimRight(strings.TrimSpace(prefix), "：:,，")
			if last := strings.LastIndexAny(label, "\n。？！；，,.!?;"); last >= 0 {
				_, width := utf8.DecodeRuneInString(label[last:])
				label = label[last+width:]
			}
			add(novelSpeaker(label, characters), chapter[quote[0]:quote[1]])
			position = quote[1]
		}
		addNarration(chapter[position:])
	}
	return passages
}

func CheckNovelDialogue(chapters []string, shots []DialogueLine, characters *CastIndex) (int, []string) {
	passages := novelPassages(chapters, characters)
	selected := 0
	missing := []string{}
	for _, shot := range shots {
		words := dialogueKey(shot.Text)
		if words == "" {
			continue
		}
		selected++
		speaker := novelSpeaker(shot.Speaker, characters)
		matched := false
		for index, passage := range passages {
			if passage.Speaker != "" && passage.Speaker != speaker {
				continue
			}
			before, after, found := strings.Cut(passage.Text, words)
			if found {
				passages[index].Text = before
				if after != "" {
					passages = append(passages, DialogueLine{Speaker: passage.Speaker, Text: after})
				}
				matched = true
				break
			}
		}
		if !matched {
			missing = append(missing, strings.TrimPrefix(shot.Speaker+"："+shot.Text, "："))
		}
	}
	return selected, missing
}

// quotedLines 返回引号内的话。不足 4 个字且不带句读的引号多是专有名词或强调（所谓的“天才”），不算台词。
func quotedLines(text string) []DialogueLine {
	var lines []DialogueLine
	runes := []rune(text)
	for i := 0; i < len(runes); i++ {
		closing, ok := quotePairs[runes[i]]
		if !ok {
			continue
		}
		end := -1
		for j := i + 1; j < len(runes) && j-i < 600; j++ {
			if runes[j] == closing {
				end = j
				break
			}
		}
		if end < 0 {
			continue
		}
		content := strings.TrimSpace(string(runes[i+1 : end]))
		i = end
		key := dialogueKey(content)
		if len([]rune(key)) < 2 {
			continue
		}
		if len([]rune(key)) < 4 && !strings.ContainsAny(content, "，。！？…!?,~～、；") {
			continue
		}
		lines = append(lines, DialogueLine{Text: content})
	}
	return lines
}

// SourceDialogueLines 保留原文台词的顺序、出现次数和明确标注的说话人。
func SourceDialogueLines(text string, format string) ([]DialogueLine, error) {
	format = NormalizeSourceFormat(format)
	if format == SourceNovel {
		return quotedLines(text), nil
	}
	var lines []DialogueLine
	if format == SourceStoryboard {
		shots, err := ParseStoryboardSource(text)
		if err != nil {
			return nil, err
		}
		if shots != nil {
			for _, shot := range shots {
				if dialogueKey(shot.Dialogue) != "" {
					speaker := shot.Speaker
					if shot.speakerInferred {
						speaker = ""
					}
					lines = append(lines, DialogueLine{Speaker: speaker, Text: shot.Dialogue})
				}
			}
			return lines, nil
		}
	}
	paragraphs := strings.Split(text, "\n")
	unlabelled := 0
	for index := 0; index < len(paragraphs); index++ {
		match := speakerPrefix.FindStringSubmatch(listMarker.ReplaceAllString(strings.TrimSpace(paragraphs[index]), ""))
		if match == nil || isStoryboardMetaKey(match[1]) {
			continue
		}
		lines = append(lines, quotedLines(strings.Join(paragraphs[unlabelled:index], "\n"))...)
		spoken := strings.TrimSpace(match[3])
		opening, width := utf8.DecodeRuneInString(spoken)
		if closing, quoted := quotePairs[opening]; quoted && !strings.ContainsRune(spoken[width:], closing) {
			for next := index + 1; next < len(paragraphs); next++ {
				if speakerPrefix.MatchString(strings.TrimSpace(paragraphs[next])) {
					break
				}
				if strings.ContainsRune(paragraphs[next], closing) {
					spoken += "\n" + strings.Join(paragraphs[index+1:next+1], "\n")
					index = next
					break
				}
			}
		}
		unlabelled = index + 1
		content := trimQuotes(parenthetical.ReplaceAllString(spoken, ""))
		if dialogueKey(content) != "" {
			lines = append(lines, DialogueLine{Speaker: match[1], Text: content})
		}
	}
	return append(lines, quotedLines(strings.Join(paragraphs[unlabelled:], "\n"))...), nil
}

// MissingDialogue 按原文顺序消耗镜头中的台词，同一说话人的连续镜头可共同匹配一句。
func MissingDialogue(source, shots []DialogueLine, characters *CastIndex) []string {
	speakerKey := func(name string) string {
		if IsNarrator(name) {
			return "旁白"
		}
		if id, ok := characters.Lookup(name); ok {
			return id
		}
		return NormalizeName(name)
	}
	var runs []DialogueLine
	var currentSpeaker string
	var words strings.Builder
	finishRun := func() {
		if words.Len() > 0 {
			runs = append(runs, DialogueLine{Speaker: currentSpeaker, Text: words.String()})
			words.Reset()
		}
	}
	for _, shot := range shots {
		speaker, text := speakerKey(shot.Speaker), dialogueKey(shot.Text)
		if currentSpeaker != speaker || text == "" {
			finishRun()
		}
		currentSpeaker = speaker
		words.WriteString(text)
	}
	finishRun()
	missing := []string{}
	for _, line := range source {
		speaker, text := speakerKey(line.Speaker), dialogueKey(line.Text)
		matched := false
		for index, run := range runs {
			if speaker != "" && run.Speaker != speaker {
				continue
			}
			if offset := strings.Index(run.Text, text); offset >= 0 {
				runs = runs[index:]
				runs[0].Text = run.Text[offset+len(text):]
				matched = true
				break
			}
		}
		if !matched {
			label := line.Text
			if line.Speaker != "" {
				label = line.Speaker + "：" + label
			}
			missing = append(missing, label)
		}
	}
	return missing
}
