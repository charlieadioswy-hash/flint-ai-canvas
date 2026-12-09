package app

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/model"
)

func TestRenderDramaEpisodeSelectedTakesWithFFmpeg(t *testing.T) {
	requireFFmpegTools(t)
	svc, fake, projectID, episode := readyDramaEpisodeForRender(t)
	svc.dramaTaskHook = nil
	svc.dataDir = t.TempDir()
	svc.activeCancels = make(map[string]context.CancelFunc)
	mediaDir := filepath.Join(svc.dataDir, "resources")
	if err := os.MkdirAll(mediaDir, 0o700); err != nil {
		t.Fatal(err)
	}
	shots, err := svc.repo.DramaShots(episode.ID)
	if err != nil {
		t.Fatal(err)
	}
	for i, source := range []struct {
		color      string
		durationMs int64
	}{{"red", 300}, {"blue", 700}} {
		name := source.color + ".mp4"
		path := filepath.Join(mediaDir, name)
		length := fmt.Sprintf("%.3f", float64(source.durationMs)/1000)
		if output, err := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color="+source.color+":s=144x256:r=30", "-t", length, "-c:v", "libx264", "-pix_fmt", "yuv420p", path).CombinedOutput(); err != nil {
			t.Fatalf("write %s fixture: %v %s", source.color, err, output)
		}
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		resource := model.Resource{ID: source.color, UserID: "usr-drama", Kind: "video", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: name, MimeType: "video/mp4", Size: info.Size(), DurationMs: source.durationMs}
		if err := fake.db.Create(&resource).Error; err != nil {
			t.Fatal(err)
		}
		take := model.DramaTake{ID: "take-" + source.color, ProjectID: projectID, OwnerID: shots[i].ID, Kind: "shot_video", ResourceID: resource.ID, DurationMs: source.durationMs}
		if err := fake.db.Create(&take).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := fake.db.Model(&episode).Updates(map[string]any{"stage": model.DramaEpisodeRender, "final_resource_id": "red", "duration_ms": 2300}).Error; err != nil {
		t.Fatal(err)
	}
	old := model.DramaJob{ID: newID(), ProjectID: projectID, EpisodeID: episode.ID, Kind: model.DramaJobRender, Status: model.DramaJobQueued}
	if err := svc.repo.CreateDramaJobs([]model.DramaJob{old}); err != nil {
		t.Fatal(err)
	}
	blue := filepath.Join(mediaDir, "blue.mp4")
	if err := os.Rename(blue, blue+".hidden"); err != nil {
		t.Fatal(err)
	}
	req := RenderDramaEpisodeRequest{ExpectedRevision: &episode.Revision, TakeIDs: []string{"take-blue", "take-red"}}
	var jobID string
	var detail DramaJobDetail
	for _, want := range []string{model.DramaJobFailed, model.DramaJobSucceeded} {
		queued, err := svc.RenderDramaEpisode("usr-drama", projectID, episode.ID, req)
		if err != nil || queued["jobs"] != 1 || queued["jobId"] == jobID {
			t.Fatalf("admit distinct export: %+v %v", queued, err)
		}
		jobID = queued["jobId"].(string)
		runDramaTicks(t, svc, projectID, 1)
		if err := svc.ProcessNextTask(); err != nil {
			t.Fatal(err)
		}
		runDramaTicks(t, svc, projectID, 2)
		detail, err = svc.DramaJobDetail("usr-drama", projectID, jobID)
		if err != nil || detail.Job.Status != want {
			t.Fatalf("render job state: %+v %v", detail, err)
		}
		prior, err := svc.repo.DramaJob(projectID, old.ID)
		if err != nil || prior.Status != model.DramaJobQueued || prior.TaskID != "" {
			t.Fatalf("independent export changed queued final render: %+v %v", prior, err)
		}
		current, err := svc.repo.DramaEpisode(projectID, episode.ID)
		if err != nil || current.FinalResourceID != "red" || current.Stage != model.DramaEpisodeRender || current.DurationMs != 2300 || current.Error != "" {
			t.Fatalf("independent export changed current episode: %+v %v", current, err)
		}
		if want == model.DramaJobFailed {
			if !strings.Contains(detail.Job.Error, "无法读取时间线引用的媒体") {
				t.Fatalf("the real worker must fail on a missing source: %+v", detail.Job)
			}
			if err := os.Rename(blue+".hidden", blue); err != nil {
				t.Fatal(err)
			}
		}
	}
	if len(detail.Attempts) != 1 || detail.Attempts[0].Task == nil || len(detail.Attempts[0].Task.ResourceIDs) != 1 {
		t.Fatalf("job must expose its persisted MP4: %+v", detail)
	}
	resourceID := detail.Attempts[0].Task.ResourceIDs[0]
	stream, err := svc.OpenResourceRange("usr-drama", resourceID, "")
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Body.Close()
	output, err := io.ReadAll(stream.Body)
	if err != nil || len(output) == 0 {
		t.Fatalf("read persisted download: %d bytes %v", len(output), err)
	}
	path := filepath.Join(t.TempDir(), "downloaded.mp4")
	if err := os.WriteFile(path, output, 0o600); err != nil {
		t.Fatal(err)
	}
	info, err := probeMediaFile(context.Background(), path)
	if err != nil || info.DurationMs < 960 || info.DurationMs > 1040 {
		t.Fatalf("expected about 1000ms in the downloadable MP4: %+v %v", info, err)
	}
	for _, sample := range []struct {
		timestamp string
		color     int
	}{{"0.2", 2}, {"0.6", 2}, {"0.85", 0}} {
		pixel, err := exec.Command("ffmpeg", "-v", "error", "-ss", sample.timestamp, "-i", path, "-frames:v", "1", "-vf", "scale=1:1", "-pix_fmt", "rgb24", "-threads", "1", "-f", "rawvideo", "-").Output()
		if err != nil || len(pixel) != 3 || pixel[sample.color] < 150 || pixel[2-sample.color] > 80 {
			t.Fatalf("wrong clip at %ss: rgb=%v err=%v", sample.timestamp, pixel, err)
		}
	}
}

func TestDramaEpisodeVideoTakesPageIncludesHistoryAndMediaStates(t *testing.T) {
	svc, db := jianyingExportFixture(t)
	createdAt := time.Date(2026, time.December, 10, 1, 2, 3, 0, time.UTC)
	rows := make([]model.DramaTake, 0, 56)
	for i := 1; i <= 52; i++ {
		rows = append(rows, model.DramaTake{ID: fmt.Sprintf("take-%03d", i), OwnerID: "h0a", Kind: "shot_video", Version: i, ResourceID: "r0", CreatedAt: createdAt})
	}
	rows = append(rows,
		model.DramaTake{ID: "group", OwnerID: "group-slot", Kind: "shot_video", ResourceID: "r2", CreatedAt: createdAt.Add(time.Second)},
		model.DramaTake{ID: "segment-old", OwnerID: "s0", Kind: "video", Version: 1, ResourceID: "r0", CreatedAt: createdAt},
		model.DramaTake{ID: "segment-current", OwnerID: "s0", Kind: "video", Version: 2, ResourceID: "r0", CreatedAt: createdAt},
		model.DramaTake{ID: "pending", OwnerID: "h0a", Kind: "shot_video", TaskID: "pending-task", CreatedAt: createdAt},
		model.DramaTake{ID: "failed", OwnerID: "h0a", Kind: "shot_video", TaskID: "failed-task", CreatedAt: createdAt},
		model.DramaTake{ID: "missing", OwnerID: "h0a", Kind: "shot_video", ResourceID: "deleted", CreatedAt: createdAt},
		model.DramaTake{ID: "removed-shot", OwnerID: "removed-shot-id", Kind: "shot_video", ResourceID: "r0", CreatedAt: createdAt},
		model.DramaTake{ID: "wrong-episode", OwnerID: "other-shot", Kind: "shot_video", ResourceID: "r0", CreatedAt: createdAt},
		model.DramaTake{ID: "wrong-kind", OwnerID: "h0a", Kind: "shot_image", ResourceID: "r0", CreatedAt: createdAt},
	)
	for i := range rows {
		rows[i].ProjectID = "project"
	}
	if err := db.Create(&rows).Error; err != nil {
		t.Fatal(err)
	}
	for _, row := range []any{
		&model.DramaShotMedia{ID: "shot-slot", ProjectID: "project", EpisodeID: "episode", ShotID: "h0a", Kind: "video", CurrentTakeID: "take-001"},
		&model.DramaShotMedia{ID: "group-slot", ProjectID: "project", EpisodeID: "episode", ShotID: "group-slot", Kind: "video", CurrentTakeID: "group", GroupShotIDsJSON: `["h0b","h0a"]`},
		&model.DramaShotMedia{ID: "removed-slot", ProjectID: "project", EpisodeID: "episode", ShotID: "removed-shot-id", Kind: "video", CurrentTakeID: "removed-shot"},
		&model.DramaShot{ID: "other-shot", ProjectID: "project", EpisodeID: "other-episode"},
		&model.Task{ID: "pending-task", ProjectID: "project", UserID: "owner", Status: model.TaskStatusQueued, Model: "video-model"},
		&model.Task{ID: "failed-task", ProjectID: "project", UserID: "owner", Status: model.TaskStatusFailed, Model: "video-model"},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	first, err := svc.DramaEpisodeVideoTakes("owner", "project", "episode", "")
	if err != nil || len(first.Takes) != dramaVideoTakePageSize || first.NextBeforeTakeID != first.Takes[len(first.Takes)-1].ID {
		t.Fatalf("first page: %+v %v", first, err)
	}
	if group := first.Takes[0]; group.ID != "group" || group.Kind != "group" || !group.Current || !slices.Equal(group.ShotIDs, []string{"h0b", "h0a"}) {
		t.Fatalf("group metadata: %+v", group)
	}
	next, err := svc.DramaEpisodeVideoTakes("owner", "project", "episode", first.NextBeforeTakeID)
	if err != nil || next.NextBeforeTakeID != "" || len(first.Takes)+len(next.Takes) != len(rows)-2 {
		t.Fatalf("next page: %+v %v", next, err)
	}
	byID := make(map[string]DramaEpisodeVideoTake)
	for _, row := range append(first.Takes, next.Takes...) {
		if _, exists := byID[row.ID]; exists {
			t.Fatalf("repeated take %s", row.ID)
		}
		byID[row.ID] = row
	}
	if current, old := byID["segment-current"], byID["segment-old"]; current.Kind != "segment" || current.SegmentIndex == nil || *current.SegmentIndex != 0 || current.ShotIDs == nil || !current.Current || old.Current || old.Status != "ready" {
		t.Fatalf("legacy segment take versions: %+v %+v", current, old)
	}
	if current := byID["take-001"]; !current.Current || current.Kind != "shot" || !slices.Equal(current.ShotIDs, []string{"h0a"}) || current.DurationMs != 2500 {
		t.Fatalf("history lost adopted take: %+v", current)
	}
	if removed := byID["removed-shot"]; removed.Current || removed.Kind != "shot" || !slices.Equal(removed.ShotIDs, []string{"removed-shot-id"}) || removed.Status != "ready" {
		t.Fatalf("deleted shot history should remain exportable: %+v", removed)
	}
	if byID["pending"].Status != "generating" || byID["pending"].Model != "video-model" || byID["failed"].Status != "failed" || byID["missing"].Status != "unavailable" || byID["wrong-episode"].ID != "" || byID["wrong-kind"].ID != "" {
		t.Fatalf("media states or scope: %+v %+v %+v", byID["pending"], byID["failed"], byID["missing"])
	}
	for _, cursor := range []string{"wrong-episode", "wrong-kind"} {
		if _, err := svc.DramaEpisodeVideoTakes("owner", "project", "episode", cursor); !isAppErrorStatus(err, http.StatusNotFound) {
			t.Fatalf("invalid cursor %q: %v", cursor, err)
		}
	}
}

func TestRenderDramaEpisodeExportsSelectedTakeOrderIndependently(t *testing.T) {
	svc, fake, projectID, episode := readyDramaEpisodeForRender(t)
	shots, _, takes := adoptedDramaShotVideos(t, svc, fake, projectID, episode.ID)
	history := model.DramaTake{ID: newID(), ProjectID: projectID, OwnerID: shots[0].ID, Kind: "shot_video", Version: 2, ResourceID: fake.resource("usr-drama", "video", "video/mp4"), DurationMs: 5500}
	foreignResource := model.DramaTake{ID: newID(), ProjectID: projectID, OwnerID: shots[0].ID, Kind: "shot_video", Version: 3, ResourceID: fake.resource("other-user", "video", "video/mp4"), DurationMs: 1100}
	if err := fake.db.Create(&[]model.DramaTake{history, foreignResource}).Error; err != nil {
		t.Fatal(err)
	}
	req := RenderDramaEpisodeRequest{ExpectedRevision: &episode.Revision}
	for _, bad := range [][]string{{}, {history.ID, history.ID}, {"missing"}, {foreignResource.ID}} {
		req.TakeIDs = bad
		if _, err := svc.RenderDramaEpisode("usr-drama", projectID, episode.ID, req); !isAppErrorStatus(err, http.StatusBadRequest) {
			t.Fatalf("invalid selection %v: %v", bad, err)
		}
	}
	previousFinal := fake.resource("usr-drama", "video", "video/mp4")
	if err := fake.db.Model(&episode).Updates(map[string]any{"final_resource_id": previousFinal, "duration_ms": 7000}).Error; err != nil {
		t.Fatal(err)
	}
	req.TakeIDs = []string{takes[1].ID, history.ID, takes[0].ID}
	result, err := svc.RenderDramaEpisode("usr-drama", projectID, episode.ID, req)
	if err != nil || result["jobs"] != 1 || result["jobId"] == "" || result["jobId"] == nil {
		t.Fatalf("selected render: %+v %v", result, err)
	}
	jobID := result["jobId"].(string)
	repeated, err := svc.RenderDramaEpisode("usr-drama", projectID, episode.ID, req)
	if err != nil || repeated["jobs"] != 0 || repeated["jobId"] != jobID {
		t.Fatalf("selected render retry: %+v %v", repeated, err)
	}
	req.TakeIDs = []string{history.ID, takes[1].ID, takes[0].ID}
	if _, err := svc.RenderDramaEpisode("usr-drama", projectID, episode.ID, req); !isAppErrorStatus(err, http.StatusConflict) {
		t.Fatalf("a different order collided with an active export: %v", err)
	}
	if err := fake.db.Model(&episode).Update("revision", episode.Revision+1).Error; err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, svc, projectID, 8)
	if len(fake.renders) != 1 {
		t.Fatalf("want one render, got %d", len(fake.renders))
	}
	timeline := fake.renders[0]
	if len(timeline.Clips) != 3 {
		t.Fatalf("selected timeline: %+v", timeline.Clips)
	}
	var elapsed int64
	for i, take := range []model.DramaTake{takes[1], history, takes[0]} {
		clip := timeline.Clips[i]
		if clip.DirectMedia == nil || clip.DirectMedia.ID != take.ResourceID || clip.StartMs != elapsed || clip.DurationMs != take.DurationMs {
			t.Fatalf("clip %d: %+v", i, clip)
		}
		elapsed += take.DurationMs
	}
	detail, err := svc.DramaJobDetail("usr-drama", projectID, jobID)
	if err != nil || detail.Job.Status != model.DramaJobSucceeded || len(detail.Attempts) != 1 || detail.Attempts[0].Task == nil || len(detail.Attempts[0].Task.ResourceIDs) != 1 || detail.Attempts[0].Task.ResourceIDs[0] == previousFinal {
		t.Fatalf("independent render result: %+v %v", detail, err)
	}
	current, err := svc.repo.DramaEpisode(projectID, episode.ID)
	if err != nil || current.FinalResourceID != previousFinal || current.DurationMs != 7000 || current.Stage != episode.Stage {
		t.Fatalf("selected render changed the current final or stage: %+v %v", current, err)
	}
}

func TestDramaJianyingExportsSelectedTakeOrderAndValidatesTheManifest(t *testing.T) {
	svc, db := jianyingExportFixture(t)
	if err := db.Create(&[]model.DramaTake{
		{ID: "segment-a", ProjectID: "project", OwnerID: "s0", Kind: "video", ResourceID: "r0"},
		{ID: "segment-b", ProjectID: "project", OwnerID: "s0", Kind: "video", ResourceID: "r2"},
		{ID: "segment-c", ProjectID: "project", OwnerID: "s0", Kind: "video", ResourceID: "r0"},
	}).Error; err != nil {
		t.Fatal(err)
	}
	req := DramaJianyingDraftRequest{DraftRoot: "/Users/editor/Drafts", TakeIDs: []string{"segment-c", "segment-b", "segment-a"}}
	preview, err := svc.PreviewDramaJianyingDraft("owner", "project", "episode", req)
	if err != nil || preview.AvailableSegments != 3 || preview.DurationMs != 11000 || preview.MissingSegments != 0 {
		t.Fatalf("selected preview: %+v %v", preview, err)
	}
	req.Revision = preview.Revision
	archive, err := svc.PrepareDramaJianyingDraft("owner", "project", "episode", req)
	if err != nil {
		t.Fatal(err)
	}
	for i, resourceID := range []string{"r0", "r2", "r0"} {
		entry := archive.entries[i]
		if entry.resourceID != resourceID || !strings.Contains(entry.path, fmt.Sprintf("/materials/%03d-", i+1)) {
			t.Fatalf("archive entry %d: %+v", i, entry)
		}
	}
	// Swapping two versions that point to the same file must still invalidate the old preview.
	req.TakeIDs[0], req.TakeIDs[2] = req.TakeIDs[2], req.TakeIDs[0]
	if _, err := svc.PrepareDramaJianyingDraft("owner", "project", "episode", req); !isAppErrorStatus(err, http.StatusConflict) {
		t.Fatalf("reordered selections reused old preview: %v", err)
	}
	if err := os.Remove(filepath.Join(svc.dataDir, "resources", "r2.mp4")); err != nil {
		t.Fatal(err)
	}
	req.AllowIncomplete = true
	if _, err := svc.PrepareDramaJianyingDraft("owner", "project", "episode", req); !isAppErrorStatus(err, http.StatusBadRequest) {
		t.Fatalf("selected draft silently dropped the unreadable media: %v", err)
	}
}
