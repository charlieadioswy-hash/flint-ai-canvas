package production

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

func TestGeneratedShotRetryPromptIncludesOnlyOverlongShots(t *testing.T) {
	rules := StoryboardSettings{Dialogue: DialogueDense}
	line := strings.Repeat("话", 91)
	shots := []ScriptShot{
		{Action: "普通镜头", DurationSeconds: 10},
		{Action: "超时动作", DurationSeconds: 12},
		{Action: "超时对白", Dialogue: line, DurationSeconds: 5},
	}
	if prompt := rules.GeneratedShotRetryPrompt(shots[:1]); prompt != "" {
		t.Fatalf("a shot exactly ten seconds long should not retry: %q", prompt)
	}
	prompt := rules.GeneratedShotRetryPrompt(shots)
	for _, want := range []string{`"shotNumber":2`, `"shotNumber":3`, `"dialogueSeconds":20.522`, "超时动作", line, "每镜以约 5 秒为目标", "不得超过 10 秒"} {
		if !strings.Contains(prompt, want) {
			t.Errorf("retry prompt is missing %q: %s", want, prompt)
		}
	}
	if strings.Contains(prompt, shots[0].Action) {
		t.Fatalf("retry prompt contains an in-range shot: %s", prompt)
	}
}

func TestApplyGeneratedShotRetryPreservesDialogueAssetsAndStoryBounds(t *testing.T) {
	left := strings.Repeat("甲", 24) + "， "
	right := strings.Repeat("乙", 24) + "。"
	original := ScriptShot{Scene: "车站", Characters: []string{"阿宁"}, Props: []string{"信封"}, Speaker: "阿宁", Dialogue: left + right, Action: "告别", DurationSeconds: 8, Looks: LookChoices{"阿宁": "雨衣"}, Transition: TransitionBlack}
	shots := []ScriptShot{{Action: "开门"}, original, {Action: "回头", DurationSeconds: 14}}
	groups := []StorySegment{{FirstShot: 1, LastShot: 2, Title: "相遇"}, {FirstShot: 3, LastShot: 3, Title: "告别"}}
	retry := map[string]any{"replacements": []map[string]any{
		{"shotNumber": 1, "shots": []ScriptShot{{Action: "不应替换"}, {Action: "不应替换"}}},
		{"shotNumber": 2, "shots": []ScriptShot{
			{Speaker: original.Speaker, Dialogue: left, Action: "递信", DurationSeconds: 6, Scene: "模型多填的场景"},
			{Speaker: original.Speaker, Dialogue: right, Action: "挥手", DurationSeconds: 6},
		}},
		{"shotNumber": 3, "shots": []ScriptShot{{Action: "回头", DurationSeconds: 12}, {Action: "挥手", DurationSeconds: 5}}},
	}}
	encoded, err := json.Marshal(retry)
	if err != nil {
		t.Fatal(err)
	}
	rules := StoryboardSettings{Dialogue: DialogueDense}
	result, segments := rules.ApplyGeneratedShotRetry(shots, groups, string(encoded), MaxScriptShots)
	if len(result) != 4 || !reflect.DeepEqual(result[0], shots[0]) || !reflect.DeepEqual(result[3], shots[2]) {
		t.Fatalf("only the usable replacement should expand the original shots: %+v", result)
	}
	if result[1].Dialogue+result[2].Dialogue != original.Dialogue || result[1].Transition != TransitionBlack || result[2].Transition != TransitionCut {
		t.Fatalf("expected exact original dialogue and continuous transitions: %+v", result[1:3])
	}
	for _, shot := range result[1:3] {
		if shot.Speaker != original.Speaker || shot.Scene != original.Scene || !reflect.DeepEqual(shot.Characters, original.Characters) ||
			!reflect.DeepEqual(shot.Props, original.Props) || !reflect.DeepEqual(shot.Looks, original.Looks) || rules.GeneratedShotOverLimit(shot) {
			t.Errorf("replacement should keep asset references and fit the duration: %+v", shot)
		}
	}
	wantGroups := []StorySegment{{FirstShot: 1, LastShot: 3, Title: "相遇"}, {FirstShot: 4, LastShot: 4, Title: "告别"}}
	if !reflect.DeepEqual(segments, wantGroups) || groups[1].FirstShot != 3 {
		t.Fatalf("story segments = %+v, want %+v", segments, wantGroups)
	}
	if originalShots, originalGroups := rules.ApplyGeneratedShotRetry(shots, groups, string(encoded), len(shots)); !reflect.DeepEqual(originalShots, shots) || !reflect.DeepEqual(originalGroups, groups) {
		t.Fatalf("a replacement that exceeds the shot budget should keep all originals")
	}
}

func TestApplyGeneratedShotRetryKeepsOriginalWhenRetryIsUnusable(t *testing.T) {
	rules := StoryboardSettings{}
	shots := []ScriptShot{{Speaker: "甲", Dialogue: "原文", DurationSeconds: 13, Action: "离开"}}
	for label, text := range map[string]string{
		"invalid JSON": "{oops}",
		"single shot":  `{"replacements":[{"shotNumber":1,"shots":[{"speaker":"甲","dialogue":"原文","durationSeconds":5}]}]}`,
		"changed text": `{"replacements":[{"shotNumber":1,"shots":[{"speaker":"甲","dialogue":"改","durationSeconds":5},{"speaker":"甲","dialogue":"文","durationSeconds":5}]}]}`,
		"new speaker":  `{"replacements":[{"shotNumber":1,"shots":[{"speaker":"乙","dialogue":"原","durationSeconds":5},{"speaker":"甲","dialogue":"文","durationSeconds":5}]}]}`,
	} {
		t.Run(label, func(t *testing.T) {
			result, groups := rules.ApplyGeneratedShotRetry(shots, nil, text, MaxScriptShots)
			if !reflect.DeepEqual(result, shots) || groups != nil || rules.ShotMs(result[0].DurationSeconds, result[0].Dialogue) != 13000 {
				t.Fatalf("unusable retry must keep the original shot at its original duration: %+v", result)
			}
		})
	}
}

func TestApplyGeneratedShotRetryRejectsOnlyReplacementThatFailsValidation(t *testing.T) {
	rules := StoryboardSettings{}
	original := []ScriptShot{
		{Action: "站起", DurationSeconds: 12},
		{Action: "出门", DurationSeconds: 12},
	}
	raw := `{"replacements":[
		{"shotNumber":1,"shots":[{"action":"超出限制的动作描述","durationSeconds":5},{"action":"站起","durationSeconds":5}]},
		{"shotNumber":2,"shots":[{"action":"开门","durationSeconds":5},{"action":"走出","durationSeconds":5}]}
	]}`
	accept := func(shot ScriptShot) bool { return len([]rune(shot.Action)) <= 4 }
	result, _ := rules.ApplyGeneratedShotRetryWithValidation(original, nil, raw, 3, accept)
	if len(result) != 3 || !reflect.DeepEqual(result[0], original[0]) || result[1].Action != "开门" || result[2].Action != "走出" {
		t.Fatalf("invalid replacement should keep one original and leave room for valid replacement: %+v", result)
	}
}
