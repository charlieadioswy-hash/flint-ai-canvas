package app

import "testing"

func TestMotionThinkingLock(t *testing.T) {
	for _, source := range []string{"motion-plan", "motion-vision", "other"} {
		options := map[string]any{"thinkingLevel": "high", "stream": false}
		input := map[string]any{"mode": "text", "metadata": map[string]any{"source": source}, "textOptions": options}
		lockMotionThinking(input)
		want := ThinkingLevelOff
		if source == "other" {
			want = "high"
		}
		if options["thinkingLevel"] != want || options["stream"] != false {
			t.Fatalf("%s: unexpected options %v", source, options)
		}
	}
}
