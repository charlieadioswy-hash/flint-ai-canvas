package production

import (
	"slices"
	"strings"
	"testing"
)

func TestSourceDialogueOccurrences(t *testing.T) {
	long := strings.Repeat("再讲一遍，", 125) + "我会等你回来。"
	for _, tc := range []struct {
		name, format, source string
		want                 []string
	}{
		{"repeated replies", SourceScript, "门外有人喊，“大家快回家！”\n小林：「快回家！」\n小林：快回家！", []string{"大家快回家！", "快回家！", "快回家！"}},
		{"short explicit speech", SourceScript, "小林：走！\n小兰：好。", []string{"走！", "好。"}},
		{"short attributed quotes", SourceNovel, "她问：“去吗？”他答：“好。”门外传来“咚”的一声。", []string{"去吗？", "好。"}},
		{"quoted stage directions", SourceScript, "画面特效：「四周逐渐褪色。」\n小林：（他望向贴着“紧急出口”的大门）快点跟我走。", []string{"快点跟我走。"}},
		{"stage sound and action text", SourceScript, "△“咚！”玻璃震响。\n△她走到门前（镜头对准写着“紧急出口”的门牌），有人喊，“快点跟我走！”", []string{"快点跟我走！"}},
		{"attributed bracketed narration", SourceScript, "【旁白：三年前，雨下得很大。】\n系统VO：「正在启动系统。」\n【旁白：天已经亮了。】", []string{"三年前，雨下得很大。", "正在启动系统。", "天已经亮了。"}},
		{"VO cue and visual directions", SourceScript, "系统（VO）：「正在启动系统。」\n[你获得奖励：打火石(残页)*1」\n[特写：指针缓缓转动。]\n[音效：叮！]", []string{"正在启动系统。", "你获得奖励：打火石(残页)*1"}},
		{"normal brackets after VO", SourceScript, "旁白：钟声响起。\n[请在三十秒内完成撤离！]\n[你获得奖励：打火石。]\n[闪回结束]\n[剩余时间：三分钟]", []string{"钟声响起。", "请在三十秒内完成撤离！", "你获得奖励：打火石。"}},
		{"system prose and screen notice", SourceScript, "系统VO：「正在启动（停顿）等待完成，奖励为功法(残页)一本。」\n【公告：今日停业。】", []string{"正在启动等待完成，奖励为功法(残页)一本。"}},
		{"explicitly voiced notice", SourceScript, "系统提示（VO）：请确认领取奖励。\n【系统提示：已关闭】", []string{"请确认领取奖励。"}},
		{"bracketed character and VO stage note", SourceScript, "[小林：我在等你。]\n系统 VO：奖励为功法(残页)一本。\n[小林：我在等你。]\n旁白：[（低声）我到家了。]", []string{"我在等你。", "奖励为功法(残页)一本。", "我在等你。", "我到家了。"}},
		{"multiline character dialogue", SourceScript, "小林：“我先说第一句，\n然后回家。”\n小兰：好！", []string{"我先说第一句，\n然后回家。", "好！"}},
		{"long quoted novel dialogue", SourceNovel, "她说：“" + long + "”", []string{long}},
		{"imported repetitions", SourceStoryboard, "动作\t角色台词\n他开门\t小林：快回家！\n她招手\t小兰：快回家！", []string{"快回家！", "快回家！"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := SourceDialogueText(tc.source, tc.format); !slices.Equal(got, tc.want) {
				t.Errorf("got %q, want %q", got, tc.want)
			}
		})
	}
}

func TestMissingDialogueUsesEachSpokenOccurrenceOnce(t *testing.T) {
	for _, tc := range []struct {
		name          string
		source, shots []string
		want          []string
	}{
		{"omitted repetition", []string{"快走！", "等我，马上来。", "快走！"}, []string{"等我，", "马上来。", "快走。"}, []string{"快走！"}},
		{"repeated short replies in longer call", []string{"大家快回家！", "快回家！", "快回家！"}, []string{"大家快回", "家！", "快回家！"}, []string{"快回家！"}},
		{"covered in another order", []string{"快走！", "等我，马上来。", "快走！"}, []string{"等我，", "马上来。", "快走！快走！"}, nil},
		{"whole line before contained line", []string{"回家！", "大家快回家！"}, []string{"大家快回家！"}, []string{"回家！"}},
		{"complete split repeated dialogue", []string{"大家快回家！", "快回家！", "快回家！"}, []string{"大家快回", "家！", "快回家！", "快回", "家！"}, nil},
		{"complete takes beside missing line", []string{"好，哥！", "哥、哥、哥！", "我回来了。"}, []string{"好，哥！", "哥！", "哥、哥！"}, []string{"我回来了。"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := MissingDialogueText(tc.source, tc.shots); !slices.Equal(got, tc.want) {
				t.Errorf("missing %q, want %q", got, tc.want)
			}
		})
	}
}

func TestSourceSpeechesLocateEachSpeakerAndQuote(t *testing.T) {
	source := "△“咚！”玻璃震响。\r\n  - 【小林】：快回家。\n她低声说：“快点\n回来！”\n小林os：好！\n系统（VO）：「物资已发放。」\n[你获得奖励：图纸(残页)*1」"
	want := []SourceSpeech{
		{Text: "快回家。", Speaker: "小林", Start: strings.Index(source, "【小林】")},
		{Text: "快点\n回来！", Start: strings.Index(source, "“快点")},
		{Text: "好！", Speaker: "小林", Start: strings.Index(source, "小林os")},
		{Text: "物资已发放。", Speaker: "系统", Start: strings.Index(source, "系统（VO）")},
		{Text: "你获得奖励：图纸(残页)*1", Speaker: "系统", Start: strings.Index(source, "[你获得")},
	}
	if got := SourceSpeeches(source, SourceScript); !slices.Equal(got, want) {
		t.Fatalf("got %+v, want %+v", got, want)
	}
	if got := SourceSpeeches("动作\t角色台词\n他开门\t小林：快回家！", SourceStoryboard); !slices.Equal(got, []SourceSpeech{{Text: "快回家！", Speaker: "小林", Start: -1}}) {
		t.Fatalf("imported row: %+v", got)
	}
}
