package app

import (
	"context"
	"encoding/json"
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
	"yingce/backend/internal/storage"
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
	var jobID, failedJobID string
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
			failedJobID = jobID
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
	reused, err := svc.RenderDramaEpisode("usr-drama", projectID, episode.ID, req)
	if err != nil || reused["jobs"] != 0 || reused["jobId"] != jobID {
		t.Fatalf("same readable export should be reused: %+v %v", reused, err)
	}
	if err := os.Remove(filepath.Join(mediaDir, stream.Resource.ObjectKey)); err != nil {
		t.Fatal(err)
	}
	replacement, err := svc.RenderDramaEpisode("usr-drama", projectID, episode.ID, req)
	if err != nil || replacement["jobs"] != 1 || replacement["jobId"] == jobID {
		t.Fatalf("missing export object should queue a replacement: %+v %v", replacement, err)
	}
	runDramaTicks(t, svc, projectID, 1)
	if err := svc.ProcessNextTask(); err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, svc, projectID, 2)
	p, err := svc.repo.DramaProduction(projectID)
	if err != nil {
		t.Fatal(err)
	}
	settings := dramaEpisodeSettings(parseDramaSettings(p.SettingsJSON), episode)
	settings.AspectRatio = "16:9"
	if stream.Resource.Width > stream.Resource.Height {
		settings.AspectRatio = "9:16"
	}
	if err := fake.db.Model(&model.DramaEpisode{}).Where("id = ?", episode.ID).Updates(map[string]any{
		"settings_json": encodeDramaSettings(settings), "revision": episode.Revision + 1,
	}).Error; err != nil {
		t.Fatal(err)
	}
	succeeded, err := svc.repo.DramaJob(projectID, replacement["jobId"].(string))
	if err != nil {
		t.Fatal(err)
	}
	// The original result still has a ready resource record but no file.
	if err := fake.db.Model(&model.DramaJob{}).Where("id = ?", jobID).Update("created_at", succeeded.CreatedAt.Add(time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	failed := make([]model.DramaJob, dramaVideoExportHistoryLimit)
	for i := range failed {
		failed[i] = model.DramaJob{
			ID: newID(), ProjectID: projectID, EpisodeID: episode.ID, Kind: model.DramaJobVideoExport,
			Status: model.DramaJobFailed, PayloadJSON: succeeded.PayloadJSON, CreatedAt: succeeded.CreatedAt.Add(time.Duration(i+2) * time.Second),
		}
	}
	if err := svc.repo.CreateDramaJobs(failed); err != nil {
		t.Fatal(err)
	}
	history, err := svc.DramaEpisodeVideoExports("usr-drama", projectID, episode.ID, failedJobID)
	if err != nil || len(history["exports"]) != dramaVideoExportHistoryLimit+2 {
		t.Fatalf("history should include the requested finished job outside the window: %+v %v", history, err)
	}
	if requested := history["exports"][dramaVideoExportHistoryLimit+1]; requested.JobID != failedJobID || requested.Status != model.DramaJobFailed {
		t.Fatalf("expected the requested job's actual terminal status: %+v", requested)
	}
	previous, err := svc.RecentDramaEpisodeVideoExport("usr-drama", projectID, episode.ID, "")
	if err != nil || previous.JobID != succeeded.ID || previous.ResourceID == "" || previous.MatchesCurrentAspect {
		t.Fatalf("expected the readable MP4 in its original aspect: %+v %v", previous, err)
	}
	byID, err := svc.RecentDramaEpisodeVideoExport("usr-drama", projectID, episode.ID, succeeded.ID)
	if err != nil || byID.JobID != previous.JobID || byID.ResourceID != previous.ResourceID || byID.MatchesCurrentAspect {
		t.Fatalf("the historical job remains readable by ID: %+v %v", byID, err)
	}
	if _, err := svc.RecentDramaEpisodeVideoExport("usr-drama", projectID, episode.ID, jobID); !isAppErrorStatus(err, http.StatusNotFound) {
		t.Fatalf("a named missing object must not fall back to a different download: %v", err)
	}
	if _, err := svc.RenderDramaEpisode("usr-drama", projectID, episode.ID, req); !isAppErrorStatus(err, http.StatusConflict) {
		t.Fatalf("only creating an export requires a current episode revision: %v", err)
	}
	newRevision := episode.Revision + 1
	req.ExpectedRevision = &newRevision
	updated, err := svc.RenderDramaEpisode("usr-drama", projectID, episode.ID, req)
	if err != nil || updated["jobs"] != 1 || updated["jobId"] == replacement["jobId"] || !updated["export"].(DramaVideoExportReceipt).MatchesCurrentAspect {
		t.Fatalf("new export must use the current aspect: %+v %v", updated, err)
	}
}

func readyRemoteDramaVideoExport(t *testing.T, takeIDs []string) (*Service, *fakeDramaBackend, string, model.DramaEpisode) {
	t.Helper()
	const userID = "usr-drama"
	svc, fake, projectID, episode := readyDramaEpisodeForRender(t)
	svc.dataDir = t.TempDir()
	if err := os.WriteFile(filepath.Join(svc.dataDir, ".settings-key"), make([]byte, 32), 0o600); err != nil {
		t.Fatal(err)
	}
	storage := ossSettingValue{Enabled: true, Provider: aliyunOSSProvider, Endpoint: "https://oss-cn-hangzhou.aliyuncs.com", Bucket: "test-bucket", AccessKeyID: "test-id", AccessKeySecret: "test-secret"}
	encoded, err := json.Marshal(storage)
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.repo.SaveSystemSetting(&model.SystemSetting{Key: ossSettingKey, ValueJSON: string(encoded)}); err != nil {
		t.Fatal(err)
	}
	production, err := svc.repo.DramaProduction(projectID)
	if err != nil {
		t.Fatal(err)
	}
	width, height := dramaRenderSize(dramaEpisodeSettings(parseDramaSettings(production.SettingsJSON), episode).AspectRatio)
	manifest, err := json.Marshal(dramaVideoExportPayload{TakeIDs: takeIDs, Timeline: renderProject{Width: width, Height: height}})
	if err != nil {
		t.Fatal(err)
	}
	resource := model.Resource{ID: "remote-export", UserID: userID, Kind: "video", Status: model.ResourceStatusReady, Provider: storage.Provider, Endpoint: storage.Endpoint, Bucket: storage.Bucket, ObjectKey: "export.mp4", MimeType: "video/mp4", Size: 1, Width: width, Height: height}
	for _, row := range []any{
		&resource,
		&model.Task{ID: "export-task", ProjectID: projectID, UserID: userID, Status: model.TaskStatusSucceeded, ResultJSON: `{"resourceId":"remote-export"}`},
		&model.DramaJob{ID: "old-export", ProjectID: projectID, EpisodeID: episode.ID, Kind: model.DramaJobVideoExport, Status: model.DramaJobSucceeded, TaskID: "export-task", PayloadJSON: string(manifest)},
	} {
		if err := fake.db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	return svc, fake, projectID, episode
}

func TestDramaVideoExportStorageErrorDoesNotQueueReplacement(t *testing.T) {
	const userID = "usr-drama"
	takeIDs := []string{"previous-take"}
	svc, fake, projectID, episode := readyRemoteDramaVideoExport(t, takeIDs)
	shots, err := svc.repo.DramaShots(episode.ID)
	if err != nil || len(shots) == 0 {
		t.Fatalf("missing fixture shots: %v", err)
	}
	clip := model.Resource{ID: "source-clip", UserID: userID, Kind: "video", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "clip.mp4", MimeType: "video/mp4", DurationMs: 5000, Size: 1}
	for _, row := range []any{
		&clip,
		&model.DramaTake{ID: takeIDs[0], ProjectID: projectID, Kind: "shot_video", OwnerID: shots[0].ID, ResourceID: clip.ID, DurationMs: clip.DurationMs},
	} {
		if err := fake.db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	request := RenderDramaEpisodeRequest{ExpectedRevision: &episode.Revision, TakeIDs: takeIDs}
	originalGet := getOriginOSSObjectRange
	defer func() { getOriginOSSObjectRange = originalGet }()
	for name, upstreamErr := range map[string]error{
		"timeout":        context.DeadlineExceeded,
		"unavailable":    &storage.HTTPStatusError{StatusCode: http.StatusServiceUnavailable, Code: "ServiceUnavailable"},
		"missing bucket": &storage.HTTPStatusError{StatusCode: http.StatusNotFound, Code: "NoSuchBucket"},
	} {
		t.Run(name, func(t *testing.T) {
			getOriginOSSObjectRange = func(_ ossSettingValue, _, _ string) (*ossObjectStream, error) { return nil, upstreamErr }
			if result, err := svc.RenderDramaEpisode(userID, projectID, episode.ID, request); result != nil || !isAppErrorStatus(err, http.StatusBadGateway) {
				t.Fatalf("storage failure must not queue another job: %v %v", result, err)
			}
			for _, jobID := range []string{"", "old-export"} {
				if _, err := svc.RecentDramaEpisodeVideoExport(userID, projectID, episode.ID, jobID); !isAppErrorStatus(err, http.StatusBadGateway) {
					t.Fatalf("storage failure must not be reported as a missing file: %v", err)
				}
			}
		})
	}
	getOriginOSSObjectRange = func(_ ossSettingValue, _, _ string) (*ossObjectStream, error) {
		return nil, &storage.HTTPStatusError{StatusCode: http.StatusNotFound, Code: "NoSuchKey"}
	}
	if _, err := svc.RecentDramaEpisodeVideoExport(userID, projectID, episode.ID, "old-export"); !isAppErrorStatus(err, http.StatusNotFound) {
		t.Fatalf("missing files must return 404: %v", err)
	}
	if result, err := svc.RenderDramaEpisode(userID, projectID, episode.ID, request); err != nil || result["jobs"] != 1 {
		t.Fatalf("a confirmed missing file should queue a replacement: %v %v", result, err)
	}
}

func TestDramaVideoExportReuseReleasesDatabaseAndSchedulerBeforeReading(t *testing.T) {
	const userID = "usr-drama"
	takeIDs := []string{"previous-take"}
	svc, fake, projectID, episode := readyRemoteDramaVideoExport(t, takeIDs)
	reading, allowRead := make(chan struct{}), make(chan struct{})
	originalGet := getOriginOSSObjectRange
	getOriginOSSObjectRange = func(_ ossSettingValue, _, _ string) (*ossObjectStream, error) {
		close(reading)
		<-allowRead
		return &ossObjectStream{Body: io.NopCloser(strings.NewReader("x")), StatusCode: http.StatusPartialContent, ContentLength: 1}, nil
	}
	finished := make(chan error, 1)
	go func() {
		_, err := svc.RenderDramaEpisode(userID, projectID, episode.ID, RenderDramaEpisodeRequest{ExpectedRevision: &episode.Revision, TakeIDs: takeIDs})
		finished <- err
	}()
	var renderErr error
	var exited bool
	defer func() {
		close(allowRead)
		if !exited {
			<-finished
		}
		getOriginOSSObjectRange = originalGet
	}()
	select {
	case <-reading:
	case renderErr = <-finished:
		exited = true
		t.Fatalf("render exited before reading the previous export: %v", renderErr)
	case <-time.After(5 * time.Second):
		t.Fatal("render did not start reading the export")
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	release, acquired, err := svc.coordinator.Acquire(ctx, "drama:"+projectID, 1, dramaLeaseTTL)
	if err != nil || !acquired {
		t.Fatalf("the pending read occupied the scheduler lease: acquired=%v %v", acquired, err)
	}
	release()
	if err := fake.db.WithContext(ctx).Model(&model.DramaEpisode{}).Where("id = ?", episode.ID).Update("revision", episode.Revision+1).Error; err != nil {
		t.Fatalf("the pending read blocked an episode update: %v", err)
	}
	allowRead <- struct{}{}
	renderErr = <-finished
	exited = true
	if !isAppErrorStatus(renderErr, http.StatusConflict) {
		t.Fatalf("the changed revision must be rechecked after reading: %v", renderErr)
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
		model.DramaTake{ID: "unregistered", OwnerID: "h0a", Kind: "shot_video", TaskID: "completed-task", CreatedAt: createdAt},
		model.DramaTake{ID: "removed-shot", OwnerID: "removed-shot-id", Kind: "shot_video", ResourceID: "r0", CreatedAt: createdAt},
		model.DramaTake{ID: "removed-segment", OwnerID: "removed-segment-id", SegmentEpisodeID: "episode", Kind: "video", ResourceID: "r2", CreatedAt: createdAt},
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
		&model.Task{ID: "completed-task", ProjectID: "project", UserID: "owner", Status: model.TaskStatusSucceeded, ResultJSON: `{"video":{"storageKey":"resource:r0"}}`},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	first, err := svc.DramaEpisodeVideoTakes("owner", "project", "episode", "", "")
	if err != nil || len(first.Takes) != dramaVideoTakePageSize || first.NextBeforeTakeID != first.Takes[len(first.Takes)-1].ID {
		t.Fatalf("first page: %+v %v", first, err)
	}
	if group := first.Takes[0]; group.ID != "group" || group.Kind != "group" || !group.Current || !slices.Equal(group.ShotIDs, []string{"h0b", "h0a"}) {
		t.Fatalf("group metadata: %+v", group)
	}
	next, err := svc.DramaEpisodeVideoTakes("owner", "project", "episode", first.NextBeforeTakeID, "")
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
	if removed := byID["removed-segment"]; removed.Current || removed.SegmentIndex != nil || removed.Kind != "segment" || removed.Status != "ready" {
		t.Fatalf("removed segment from this episode should remain exportable: %+v", removed)
	}
	if unregistered := byID["unregistered"]; unregistered.Status != "ready" || unregistered.ResourceID != "r0" || unregistered.DurationMs != 2500 {
		t.Fatalf("successful generation should remain selectable when take registration is incomplete: %+v", unregistered)
	}
	preview, err := svc.PreviewDramaJianyingDraft("owner", "project", "episode", DramaJianyingDraftRequest{
		DraftRoot: "/Users/editor/Drafts", TakeIDs: []string{"removed-segment", "unregistered"}, Captions: true,
	})
	if err != nil || preview.AvailableSegments != 2 || preview.DurationMs != 8500 || preview.CaptionCount != 0 || !strings.Contains(strings.Join(preview.Warnings, " "), "2 个所选版本无法核对生成时的台词") {
		t.Fatalf("historical clips should export with a warning when their subtitles are unavailable: %+v, %v", preview, err)
	}
	if byID["pending"].Status != "generating" || byID["pending"].Model != "video-model" || byID["failed"].Status != "failed" || byID["missing"].Status != "unavailable" || byID["wrong-episode"].ID != "" || byID["wrong-kind"].ID != "" {
		t.Fatalf("media states or scope: %+v %+v %+v", byID["pending"], byID["failed"], byID["missing"])
	}
	for _, cursor := range []string{"wrong-episode", "wrong-kind"} {
		if _, err := svc.DramaEpisodeVideoTakes("owner", "project", "episode", cursor, ""); !isAppErrorStatus(err, http.StatusNotFound) {
			t.Fatalf("invalid cursor %q: %v", cursor, err)
		}
	}
}

func TestDramaEpisodeVideoTakesFilterGroupsBeforePaging(t *testing.T) {
	svc, db := jianyingExportFixture(t)
	groups := []model.DramaShotMedia{
		{ID: "left", ProjectID: "project", EpisodeID: "episode", ShotID: "left", Kind: "video", GroupShotIDsJSON: `["h0a","h0b"]`},
		{ID: "right", ProjectID: "project", EpisodeID: "episode", ShotID: "right", Kind: "video", GroupShotIDsJSON: `["h0b","deleted"]`},
		{ID: "similar", ProjectID: "project", EpisodeID: "episode", ShotID: "similar", Kind: "video", GroupShotIDsJSON: `["h0b1","h0a"]`},
		{ID: "other", ProjectID: "project", EpisodeID: "elsewhere", ShotID: "other", Kind: "video", GroupShotIDsJSON: `["h0b","h1"]`},
	}
	if err := db.Create(&groups).Error; err != nil {
		t.Fatal(err)
	}
	var rows []model.DramaTake
	add := func(owner string, version int) {
		rows = append(rows, model.DramaTake{ID: fmt.Sprintf("%s-%d", owner, version), ProjectID: "project", OwnerID: owner, Kind: "shot_video", Version: version, ResourceID: "r0", CreatedAt: time.Unix(int64(len(rows)+1), 0)})
	}
	add("right", 1)
	for version := 1; version <= dramaVideoTakePageSize; version++ {
		add("left", version)
		add("h0b", version)
	}
	add("similar", 1)
	add("other", 1)
	if err := db.Create(&rows).Error; err != nil {
		t.Fatal(err)
	}
	first, err := svc.DramaEpisodeVideoTakes("owner", "project", "episode", "", "h0b")
	if err != nil || len(first.Takes) != dramaVideoTakePageSize || first.NextBeforeTakeID != "left-1" {
		t.Fatalf("filtered first page: %+v %v", first, err)
	}
	for _, take := range first.Takes {
		if take.Kind != "group" || take.OwnerID != "left" {
			t.Fatalf("unrelated version: %+v", take)
		}
	}
	next, err := svc.DramaEpisodeVideoTakes("owner", "project", "episode", first.NextBeforeTakeID, "h0b")
	if err != nil || len(next.Takes) != 1 || next.Takes[0].OwnerID != "right" || next.NextBeforeTakeID != "" {
		t.Fatalf("historical group with a removed shot: %+v %v", next, err)
	}
	if _, err := svc.DramaEpisodeVideoTakes("owner", "project", "episode", "similar-1", "h0b"); !isAppErrorStatus(err, http.StatusNotFound) {
		t.Fatalf("unrelated group cursor accepted: %v", err)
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
	dialogue := "已经修改的台词"
	if _, err := svc.UpdateDramaShot("usr-drama", projectID, shots[0].ID, UpdateDramaShotRequest{Dialogue: &dialogue}); err != nil {
		t.Fatal(err)
	}
	edited, err := svc.repo.DramaEpisode(projectID, episode.ID)
	if err != nil || edited.Revision == episode.Revision {
		t.Fatalf("shot edit must invalidate the episode revision: %+v %v", edited, err)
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
	if err != nil || current.FinalResourceID != previousFinal || current.DurationMs != edited.DurationMs || current.Stage != edited.Stage {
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

func TestDramaJianyingSelectedShotCaptionsUseTheSubmittedPrompt(t *testing.T) {
	svc, db := jianyingExportFixture(t)
	shot, err := svc.repo.DramaShot("project", "h0a")
	if err != nil {
		t.Fatal(err)
	}
	for _, example := range []struct {
		id, prompt, verified string
	}{
		{id: "matching", prompt: "旁白（画外音）：“先一句”"},
		{id: "edited", prompt: "旁白（画外音）：“先一句”\n这一镜只念关门，不念前面的台词。"},
		{id: "frozen", prompt: "旁白（画外音）：“旧版本的已核对台词”", verified: "旧版本的已核对台词"},
	} {
		metadata := map[string]string{"source": "drama_shot_media", "dramaShotScriptHash": dramaShotScriptHash(*shot)}
		if example.verified != "" {
			metadata["dramaShotVerifiedDialogue"], metadata["dramaShotScriptHash"] = example.verified, "previous-script-hash"
		}
		input, err := json.Marshal(map[string]any{"metadata": metadata})
		if err != nil {
			t.Fatal(err)
		}
		task := model.Task{ID: "task-" + example.id, UserID: "owner", ProjectID: "project", Status: model.TaskStatusSucceeded, Prompt: example.prompt, InputJSON: string(input)}
		if err := db.Create(&task).Error; err != nil {
			t.Fatal(err)
		}
		take := model.DramaTake{ID: example.id, ProjectID: "project", Kind: "shot_video", OwnerID: shot.ID, TaskID: task.ID, ResourceID: "r0", Prompt: task.Prompt}
		if err := db.Create(&take).Error; err != nil {
			t.Fatal(err)
		}
	}
	plan, err := svc.planDramaJianyingDraft("owner", "project", "episode", DramaJianyingDraftRequest{
		DraftRoot: "/Users/editor/Drafts", Captions: true, TakeIDs: []string{"matching", "edited", "frozen"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if plan.Preview.AvailableSegments != 3 || plan.Preview.DurationMs != 7500 || len(plan.Captions) != 2 ||
		plan.Captions[0].Text != "先一句" || plan.Captions[0].StartUs != 0 ||
		plan.Captions[1].Text != "旧版本的已核对台词" || plan.Captions[1].StartUs != 5_000_000 ||
		!strings.Contains(strings.Join(plan.Preview.Warnings, " "), "1 个所选版本无法核对生成时的台词") {
		t.Fatalf("export should preserve verified captions and video lengths only: %+v %+v", plan.Preview, plan.Captions)
	}
}
