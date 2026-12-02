package production

import (
	"fmt"
	"strings"
)

// ScriptDialoguePlan 按章保留发言及其原文位置。nil 表示无法将来源归到本集。
type ScriptDialoguePlan [][]SourceSpeech

func NewScriptDialoguePlan(chapters []Chapter, format string) ScriptDialoguePlan {
	plan := make(ScriptDialoguePlan, len(chapters))
	for i, chapter := range chapters {
		plan[i] = SourceSpeeches(chapter.ScriptText(), format)
	}
	return plan
}

func (p ScriptDialoguePlan) Lines() []string {
	lines := []string{}
	for _, chapter := range p {
		for _, speech := range chapter {
			lines = append(lines, speech.Text)
		}
	}
	return lines
}

// 一镜只有一名说话人。只用明确署名的发言计算硬下限；同一人续说或未署名的引语不额外占镜。
func (p ScriptDialoguePlan) ValidateSpeakerTurns(rules StoryboardSettings) error {
	turns, previous := 0, ""
	for _, chapter := range p {
		for _, speech := range chapter {
			if speech.Speaker != "" && !strings.EqualFold(speech.Speaker, previous) {
				turns++
				previous = speech.Speaker
			}
		}
	}
	if turns > MaxScriptShots {
		return fmt.Errorf("按原文说话顺序，至少需要 %d 镜才能保留全部台词，单集最多 %d 镜，请拆分原文", turns, MaxScriptShots)
	}
	if rules.HasFixedShotCount() && turns > rules.TargetShotCount {
		return fmt.Errorf("按原文说话顺序，至少需要 %d 镜才能保留全部台词，当前固定为 %d 镜，请增加目标镜数或选择智能分镜", turns, rules.TargetShotCount)
	}
	return nil
}

func (p ScriptDialoguePlan) writeInstructions(b *strings.Builder, rules StoryboardSettings, sceneSplit bool) int {
	lines := p.Lines()
	if len(lines) == 0 {
		return 0
	}
	b.WriteString("【原文台词清单】\n")
	if sceneSplit {
		b.WriteString("按所选镜头中的 dialogue 和 speaker 逐条分配镜头。")
	} else {
		b.WriteString("完整原文中以〔台词序号〕标出每次发言的位置。序号和表演括注只用于对照。")
	}
	b.WriteString("依原文顺序为每次发言分配镜头，每次换人另起一镜，动作间的短句也写进 dialogue。跨镜的长独白按顺序拼接后须读出整句。只写在 sourceQuote、action 或提示词里的文字不会被说出来。\n")
	var totalMs int64
	for i, line := range lines {
		ms := rules.SpokenMs(line)
		totalMs += ms
		if ms > GeneratedShotMaxMs {
			fmt.Fprintf(b, "第 %d 条约 %d 秒，可分到连续镜头。\n", i+1, (ms+999)/1000)
		}
	}
	fmt.Fprintf(b, "按当前语速，仅读完上述台词约需 %d 秒。另为动作和反应留足时间。输出前逐条对照实际 dialogue 核对至最后一个字。\n", (totalMs+999)/1000)
	return len(lines)
}
