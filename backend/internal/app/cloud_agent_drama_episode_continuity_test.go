package app

import (
	"encoding/json"
	"strings"
	"testing"

	"yingce/backend/internal/model"
)

func TestCloudAgentDramaAdoptPreservesLaterSegments(t *testing.T) {
	for _, tc := range []struct {
		name, projectMode, episodeMode string
	}{
		{"episode tail frame overrides parallel project", DramaContinuityParallel, DramaContinuityTailFrame},
		{"episode parallel overrides tail frame project", DramaContinuityTailFrame, DramaContinuityParallel},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc, fake := newDramaTestService(t)
			projectID := newDramaMaterialProject(t, svc, "adoption review")
			p, err := svc.repo.DramaProduction(projectID)
			if err != nil {
				t.Fatal(err)
			}
			settings := parseDramaSettings(p.SettingsJSON)
			settings.VideoContinuity = tc.projectMode
			if err := svc.repo.UpdateDramaProduction(projectID, map[string]any{"settings_json": encodeDramaSettings(settings)}); err != nil {
				t.Fatal(err)
			}
			settings.VideoContinuity = tc.episodeMode
			episode := model.DramaEpisode{ID: "adopt-episode", ProjectID: projectID, Number: 1, Stage: model.DramaEpisodeVideo, Revision: 1, SettingsJSON: encodeDramaSettings(settings)}
			segments := []model.DramaSegment{
				{ID: "adopt-first", ProjectID: projectID, EpisodeID: episode.ID, SegmentIndex: 0, Revision: 1, VideoStatus: model.DramaMediaReady, VideoResourceID: "old-first"},
				{ID: "adopt-later", ProjectID: projectID, EpisodeID: episode.ID, SegmentIndex: 1, Revision: 1, VideoStatus: model.DramaMediaReady, VideoResourceID: "old-later"},
			}
			resourceID := fake.resource("usr-drama", "video", "video/mp4")
			payload, _ := json.Marshal(map[string]any{"id": "adopt-canvas", "nodes": []any{map[string]any{"id": "video-node", "type": "video", "metadata": map[string]any{"storageKey": "resource:" + resourceID}}}, "connections": []any{}})
			canvas := model.CanvasProject{ID: "adopt-canvas", UserID: "usr-drama", ProjectID: projectID, PayloadJSON: string(payload)}
			for _, row := range []any{&episode, &segments, &canvas} {
				if err := fake.db.Create(row).Error; err != nil {
					t.Fatal(err)
				}
			}
			call := cloudAgentCall{ID: "adopt-episode-video"}
			call.Function.Name = "drama_adopt_canvas_media"
			call.Function.Arguments = `{"nodeId":"video-node","episodeId":"adopt-episode","segmentIndex":0,"cascade":true}`
			preview, err := cloudAgentPreviewDramaAdopt(svc.repo, "usr-drama", canvas.ID, call)
			if err != nil {
				t.Fatal(err)
			}
			details := strings.Join(preview.Items[0].Details, " ")
			if !strings.Contains(details, "已有成片会标记为待更新") || strings.Contains(details, "重新排队") {
				t.Fatalf("preview must describe a single adopted video: %s", details)
			}
			if _, err := applyCloudAgentDramaAdopt(svc.repo, "usr-drama", canvas.ID, call, RuntimePolicySetting{}); err != nil {
				t.Fatal(err)
			}
			first, err := svc.repo.DramaSegment(projectID, segments[0].ID)
			if err != nil || first.VideoResourceID != resourceID || first.VideoStatus != model.DramaMediaReady {
				t.Fatalf("selected segment did not adopt video: %+v %v", first, err)
			}
			later, err := svc.repo.DramaSegment(projectID, segments[1].ID)
			if err != nil || later.VideoStatus != model.DramaMediaReady || later.VideoResourceID != segments[1].VideoResourceID || later.Revision != segments[1].Revision {
				t.Fatalf("later segment changed: %+v %v", later, err)
			}
			if len(fake.requests) != 0 {
				t.Fatal("approval execution submitted a model request instead of only enqueueing")
			}
		})
	}
}

func TestAdoptDramaSegmentVideoPreservesLegacyEpisodeComposition(t *testing.T) {
	svc, fake, projectID, episode := readyDramaEpisodeForRender(t)
	segments, err := svc.repo.DramaSegments(episode.ID)
	if err != nil || len(segments) < 2 {
		t.Fatalf("fixture must have multiple segments: %+v %v", segments, err)
	}
	resourceID := fake.resource("usr-drama", "video", "video/mp4")
	if err := fake.db.Model(&model.Resource{}).Where("id = ?", resourceID).Update("duration_ms", 5000).Error; err != nil {
		t.Fatal(err)
	}
	result, err := svc.AdoptDramaSegmentVideo("usr-drama", projectID, episode.ID, segments[0].SegmentIndex, AdoptDramaSegmentVideoRequest{
		ResourceID: resourceID, Cascade: true, ExpectedRevision: &segments[0].Revision,
	})
	if err != nil || result["adopted"] != true {
		t.Fatalf("failed to adopt selected video: %+v %v", result, err)
	}
	current, err := svc.repo.DramaEpisode(projectID, episode.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RenderDramaEpisode("usr-drama", projectID, episode.ID, RenderDramaEpisodeRequest{ExpectedRevision: &current.Revision}); err != nil {
		t.Fatal(err)
	}
	if len(fake.renders) != 1 || len(fake.renders[0].Clips) != len(segments) {
		t.Fatalf("expected a complete render, got %+v", fake.renders)
	}
	for i, clip := range fake.renders[0].Clips {
		want := segments[i].VideoResourceID
		if i == 0 {
			want = resourceID
		}
		if clip.DirectMedia == nil || clip.DirectMedia.ID != want {
			t.Fatalf("clip %d: expected resource %s, got %+v", i, want, clip.DirectMedia)
		}
	}
	// Recompiling the episode removes the old segment. Its adopted video must
	// remain selectable without a segment generation job.
	if err := fake.db.Delete(&segments[0]).Error; err != nil {
		t.Fatal(err)
	}
	page, err := svc.DramaEpisodeVideoTakes("usr-drama", projectID, episode.ID, "", "")
	if err != nil || len(page.Takes) != 1 || page.Takes[0].ResourceID != resourceID || page.Takes[0].Current || page.Takes[0].SegmentIndex != nil {
		t.Fatalf("removed segment lost its adopted take: %+v, %v", page, err)
	}
}
