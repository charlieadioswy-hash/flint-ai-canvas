package inspirations

import "testing"

func TestSeedanceVideo(t *testing.T) {
	const video = "https://media.goodcase.ai/cases/abc.mp4"
	for _, tc := range []struct{ kind, url, want string }{
		{"video", video, video}, {"image", video, ""}, {"video", "", ""}, {"video", "https://media.goodcase.ai.example.org/sample.mp4", ""}, {"video", "https://media.goodcase.ai/poster.jpg", ""},
	} {
		if got := seedanceVideo(seedanceCase{MediaType: tc.kind, MediaURL: tc.url}); got != tc.want {
			t.Errorf("%s %s: got %q", tc.kind, tc.url, got)
		}
	}
}
