package production

import (
	"reflect"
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

func TestStoryVideoClipsChooseExactDiscreteDurationsAndKeepOverlongShots(t *testing.T) {
	options := DurationOptions{Values: []int{5, 10}}
	got := VideoClipsForStory([]int64{5000, 5000, 11000, 4000, 5000}, options, 10)
	if want := []Segment{{Start: 0, End: 2}, {Start: 2, End: 3}, {Start: 3, End: 5}}; !reflect.DeepEqual(got, want) {
		t.Fatalf("clips = %+v, want %+v", got, want)
	}
}
