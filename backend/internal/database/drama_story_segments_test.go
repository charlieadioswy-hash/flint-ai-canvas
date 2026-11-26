package database

import (
	"strings"
	"testing"

	"yingce/backend/internal/model"
)

func TestDramaStorySegmentsMigrationKeepsExistingShotAndVideo(t *testing.T) {
	db := schemaBranchFixture(t, "local", 135)
	const previousDefaults = `{"storyboard":{"segmentMode":"fixed","segmentSeconds":10,"pacing":"rapid"},"styleName":"旧风格"}`
	episode := model.DramaEpisode{ID: "episode", ProjectID: "project", Number: 1, FinalResourceID: "old-final", Revision: 4, SettingsJSON: previousDefaults}
	shot := model.DramaShot{ID: "shot", ProjectID: "project", EpisodeID: episode.ID, DurationMs: 3000, Scene: "原场景"}
	segment := model.DramaSegment{ID: "clip", ProjectID: "project", EpisodeID: episode.ID, VideoResourceID: "old-video"}
	draft := model.DramaEpisode{ID: "draft", ProjectID: "project", Number: 2, Stage: model.DramaEpisodeDraft, SettingsJSON: previousDefaults}
	project := model.DramaProduction{ProjectID: "project", SettingsJSON: previousDefaults, InitialSettingsJSON: previousDefaults}
	for _, row := range []any{&project, &episode, &draft, &shot, &segment} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Exec("ALTER TABLE drama_episodes DROP COLUMN storyboard_draft_json").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Exec("ALTER TABLE drama_episodes DROP COLUMN storyboard_applied_id").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Exec("ALTER TABLE drama_shots DROP COLUMN story_index").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Exec("ALTER TABLE drama_shots DROP COLUMN story_title").Error; err != nil {
		t.Fatal(err)
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	if err := db.First(&episode, "id = ?", episode.ID).Error; err != nil || episode.FinalResourceID != "old-final" || episode.Revision != 4 || episode.StoryboardDraftJSON != "" || episode.SettingsJSON != previousDefaults {
		t.Fatalf("existing episode changed: %+v, %v", episode, err)
	}
	if err := db.First(&shot, "id = ?", shot.ID).Error; err != nil || shot.DurationMs != 3000 || shot.Scene != "原场景" || shot.StoryIndex != 0 {
		t.Fatalf("existing shot changed: %+v, %v", shot, err)
	}
	if err := db.First(&segment, "id = ?", segment.ID).Error; err != nil || segment.VideoResourceID != "old-video" {
		t.Fatalf("existing video changed: %+v, %v", segment, err)
	}
	if err := db.First(&draft, "id = ?", draft.ID).Error; err != nil || !strings.Contains(draft.SettingsJSON, `"segmentMode":"story"`) || !strings.Contains(draft.SettingsJSON, `"pacing":"five_seconds"`) {
		t.Fatalf("draft did not adopt new defaults: %+v, %v", draft, err)
	}
	if err := db.First(&project, "project_id = ?", project.ProjectID).Error; err != nil || project.InitialSettingsJSON != draft.SettingsJSON || !strings.Contains(project.SettingsJSON, `"styleName":"旧风格"`) {
		t.Fatalf("project defaults did not migrate: %+v, %v", project, err)
	}
}

func TestDramaStorySegmentsMigrationCancelsQueuedVideosAndUnlocksSegments(t *testing.T) {
	db := schemaBranchFixture(t, "local", 135)
	segments := []model.DramaSegment{
		{ID: "queued", ProjectID: "p", EpisodeID: "e", SegmentIndex: 0, VideoStatus: model.DramaMediaQueued, VideoError: "旧错误"},
		{ID: "orphan", ProjectID: "p", EpisodeID: "e", SegmentIndex: 1, VideoStatus: model.DramaMediaQueued, VideoResourceID: "old-video", VideoTakeID: "old-take", VideoSeconds: 5},
		{ID: "running", ProjectID: "p", EpisodeID: "e", SegmentIndex: 2, VideoStatus: model.DramaMediaRunning},
		{ID: "bound", ProjectID: "p", EpisodeID: "e", SegmentIndex: 3, VideoStatus: model.DramaMediaQueued},
		{ID: "dangling", ProjectID: "p", EpisodeID: "e", SegmentIndex: 4, VideoStatus: model.DramaMediaQueued, VideoResourceID: "last-video", VideoTakeID: "last-take", VideoSeconds: 10},
	}
	jobs := []model.DramaJob{
		{ID: "queued-video", ProjectID: "p", EpisodeID: "e", ShotID: "queued", Kind: model.DramaJobSegmentVideo, Status: model.DramaJobQueued},
		{ID: "running-video", ProjectID: "p", EpisodeID: "e", ShotID: "running", Kind: model.DramaJobSegmentVideo, Status: model.DramaJobRunning, TaskID: "submitted"},
		{ID: "queued-prompt", ProjectID: "p", EpisodeID: "e", ShotID: "orphan", Kind: model.DramaJobSegmentPrompt, Status: model.DramaJobQueued},
		{ID: "bound-video", ProjectID: "p", EpisodeID: "e", ShotID: "bound", Kind: model.DramaJobSegmentVideo, Status: model.DramaJobQueued, TaskID: "bound-task"},
		{ID: "dangling-video", ProjectID: "p", EpisodeID: "e", ShotID: "dangling", Kind: model.DramaJobSegmentVideo, Status: model.DramaJobQueued, TaskID: "missing-task"},
	}
	for _, rows := range []any{&segments, &jobs, &model.Task{ID: "bound-task", UserID: "user", ProjectID: "p", Status: model.TaskStatusQueued}} {
		if err := db.Create(rows).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	for i, want := range []string{"", model.DramaMediaStale, model.DramaMediaRunning, model.DramaMediaQueued, model.DramaMediaStale} {
		var segment model.DramaSegment
		if err := db.First(&segment, "id = ?", segments[i].ID).Error; err != nil || segment.VideoStatus != want || segment.VideoError != "" {
			t.Fatalf("want segment status %q, got %+v, %v", want, segment, err)
		}
		if original := segments[i]; segment.VideoResourceID != original.VideoResourceID || segment.VideoTakeID != original.VideoTakeID || segment.VideoSeconds != original.VideoSeconds {
			t.Fatalf("video history lost: %+v", segment)
		}
	}
	for i, want := range []string{model.DramaJobCanceled, model.DramaJobRunning, model.DramaJobQueued, model.DramaJobRunning, model.DramaJobCanceled} {
		var job model.DramaJob
		if err := db.First(&job, "id = ?", jobs[i].ID).Error; err != nil || job.Status != want || job.TaskID != jobs[i].TaskID {
			t.Fatalf("want job status %q, got %+v, %v", want, job, err)
		}
	}
}
