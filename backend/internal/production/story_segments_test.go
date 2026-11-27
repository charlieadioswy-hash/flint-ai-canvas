package production

import (
	"reflect"
	"strings"
	"testing"
)

func TestStorySegmentsKeepLongEventAndCheckExactMinimum(t *testing.T) {
	durations := []int64{5000, 5000, 5000, 5000, 5000, 5000, 5000, 5000, 5000}
	groups := []StorySegment{{FirstShot: 1, LastShot: 7, Title: "追逐怪鸟"}, {FirstShot: 8, LastShot: 9, Title: "问路"}}
	if err := ValidateStorySegments(groups, durations); err != nil {
		t.Fatal(err)
	}
	got := VideoClipsForStory(durations[:7], DurationOptions{Min: 5, Max: 15}, 15)
	if want := []Segment{{Start: 0, End: 3}, {Start: 3, End: 6}, {Start: 6, End: 7}}; !reflect.DeepEqual(got, want) {
		t.Fatalf("clips = %+v, want %+v", got, want)
	}
	durations[8]--
	if err := ValidateStorySegments(groups, durations); err == nil {
		t.Fatal("a 9999 ms story segment was accepted")
	}
}

func TestCompleteStorySegmentTail(t *testing.T) {
	prefix := []StorySegment{{FirstShot: 1, LastShot: 2, Title: "出门"}, {FirstShot: 3, LastShot: 4, Title: "追到街口"}}
	shots := []ScriptShot{{Scene: "屋内"}, {Scene: "屋内"}, {Scene: "街口"}, {Scene: "街口"}}
	for _, tc := range []struct {
		name string
		tail []ScriptShot
		want []StorySegment
	}{
		{
			name: "continue the preceding scene",
			tail: []ScriptShot{{Scene: "街口"}, {Scene: "街口"}},
			want: []StorySegment{{FirstShot: 1, LastShot: 2, Title: "出门"}, {FirstShot: 3, LastShot: 6, Title: "追到街口"}},
		},
		{
			name: "keep scene boundaries and join a short ending",
			tail: []ScriptShot{{Scene: "街口"}, {Scene: "车站"}, {Scene: "车站"}, {Scene: "站外"}},
			want: []StorySegment{{FirstShot: 1, LastShot: 2, Title: "出门"}, {FirstShot: 3, LastShot: 5, Title: "追到街口"}, {FirstShot: 6, LastShot: 8, Title: "车站"}},
		},
		{
			name: "keep black and white fades in the same scene",
			tail: []ScriptShot{{Scene: "街口", Transition: "黑场过渡"}, {Scene: "街口"}, {Scene: "街口", Transition: "flash"}, {Scene: "街口"}},
			want: []StorySegment{prefix[0], prefix[1], {FirstShot: 5, LastShot: 6, Title: "街口"}, {FirstShot: 7, LastShot: 8, Title: "街口"}},
		},
		{
			name: "join a short ending even after a fade",
			tail: []ScriptShot{{Scene: "街口"}, {Scene: "街口", Transition: TransitionWhite}},
			want: []StorySegment{prefix[0], {FirstShot: 3, LastShot: 6, Title: "追到街口"}},
		},
		{
			name: "use a generic title for unnamed scenes",
			tail: []ScriptShot{{}, {}},
			want: []StorySegment{prefix[0], prefix[1], {FirstShot: 5, LastShot: 6, Title: "后续镜头"}},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			allShots := append(append([]ScriptShot{}, shots...), tc.tail...)
			durations := make([]int64, len(allShots))
			for index := range durations {
				durations[index] = 5000
			}
			if err := ValidateStorySegments(prefix, durations); err == nil {
				t.Fatal("a grouping with uncovered shots must fail strict validation")
			}
			got := CompleteStorySegmentTail(prefix, allShots, durations)
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("completed groups = %+v, want %+v", got, tc.want)
			}
			if err := ValidateStorySegments(got, durations); err != nil {
				t.Fatal(err)
			}
			if prefix[1].LastShot != 4 {
				t.Fatal("completing the tail modified the supplied grouping")
			}
		})
	}
}

func TestCompleteStorySegmentTailPreservesInvalidGroupings(t *testing.T) {
	shots := make([]ScriptShot, 6)
	durations := []int64{5000, 5000, 5000, 5000, 5000, 5000}
	for _, groups := range [][]StorySegment{
		nil,
		{{FirstShot: 1, LastShot: 2, Title: "出门"}, {FirstShot: 4, LastShot: 5, Title: "跳过了第 3 镜"}},
		{{FirstShot: 1, LastShot: 1, Title: "不足 10 秒"}},
		{{FirstShot: 1, LastShot: 2}},
		{{FirstShot: 1, LastShot: 7, Title: "无效尾号"}},
		{{FirstShot: 1, LastShot: 6, Title: "已覆盖全片"}},
	} {
		if got := CompleteStorySegmentTail(groups, shots, durations); !reflect.DeepEqual(got, groups) {
			t.Fatalf("completed groups = %+v, want %+v", got, groups)
		}
	}
}

func TestStoryGroupingPromptSpecifiesFinalShotNumber(t *testing.T) {
	shots := make([]ScriptShot, 31)
	if got := StoryGroupingPrompt(shots, make([]int64, len(shots))); !strings.Contains(got, "最后一段的 lastShot 必须等于 31") {
		t.Fatal("grouping prompt must explicitly state the final shot number")
	}
}

func TestStoryVideoClipsChooseExactDiscreteDurationsAndKeepOverlongShots(t *testing.T) {
	options := DurationOptions{Values: []int{5, 10}}
	got := VideoClipsForStory([]int64{5000, 5000, 11000, 4000, 5000}, options, 10)
	if want := []Segment{{Start: 0, End: 2}, {Start: 2, End: 3}, {Start: 3, End: 5}}; !reflect.DeepEqual(got, want) {
		t.Fatalf("clips = %+v, want %+v", got, want)
	}
}
