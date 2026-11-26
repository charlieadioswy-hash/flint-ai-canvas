package app

import (
	"encoding/json"
	"strings"
	"testing"

	"yingce/backend/internal/model"
)

func adoptedDramaShotVideos(t *testing.T, svc *Service, fake *fakeDramaBackend, projectID, episodeID string) ([]model.DramaShot, []model.DramaShotMedia, []model.DramaTake) {
	t.Helper()
	shots, err := svc.repo.DramaShots(episodeID)
	if err != nil || len(shots) < 2 {
		t.Fatalf("need several ordered shots: %+v %v", shots, err)
	}
	rows := make([]model.DramaShotMedia, len(shots))
	takes := make([]model.DramaTake, len(shots))
	// Insertion order must not become playback order.
	for i := len(shots) - 1; i >= 0; i-- {
		resourceID := fake.resource("usr-drama", "video", "video/mp4")
		duration := int64(2157 + i*1131)
		resourceDuration := duration
		if i == 1 {
			resourceDuration = 0 // A persisted take duration can fill older resource metadata.
		}
		if err := fake.db.Model(&model.Resource{}).Where("id = ?", resourceID).Update("duration_ms", resourceDuration).Error; err != nil {
			t.Fatal(err)
		}
		takes[i] = model.DramaTake{ID: newID(), ProjectID: projectID, OwnerID: shots[i].ID, Kind: "shot_video", Version: 1, ResourceID: resourceID, DurationMs: duration}
		rows[i] = model.DramaShotMedia{ID: newID(), ProjectID: projectID, EpisodeID: episodeID, ShotID: shots[i].ID, Kind: "video", Revision: 1, ConfigJSON: "{}", CurrentTakeID: takes[i].ID, ResourceID: resourceID, Status: model.DramaMediaReady, ScriptHash: dramaShotScriptHash(shots[i])}
		for _, value := range []any{&takes[i], &rows[i]} {
			if err := fake.db.Create(value).Error; err != nil {
				t.Fatal(err)
			}
		}
	}
	return shots, rows, takes
}

func TestRenderDramaEpisodeUsesWholeShotOrderAndActualDurations(t *testing.T) {
	svc, fake, projectID, episode := readyDramaEpisodeForRender(t)
	shots, rows, takes := adoptedDramaShotVideos(t, svc, fake, projectID, episode.ID)
	readiness, err := svc.DramaWorkflowReadiness("usr-drama", projectID)
	if err != nil {
		t.Fatal(err)
	}
	var found bool
	for _, ready := range readiness.Episodes {
		if ready.EpisodeID == episode.ID {
			found = true
			if ready.RenderSource != "shots" || ready.RenderVideoCount != len(shots) || ready.RenderReadyVideos != len(shots) || !ready.CanRender {
				t.Fatalf("shot readiness = %+v", ready)
			}
		}
	}
	if !found {
		t.Fatal("episode readiness missing")
	}
	if _, err := svc.RenderDramaEpisode("usr-drama", projectID, episode.ID, RenderDramaEpisodeRequest{ExpectedRevision: &episode.Revision}); err != nil {
		t.Fatal(err)
	}
	if len(fake.renders) != 1 {
		t.Fatalf("want one real render submission, got %d", len(fake.renders))
	}
	timeline := fake.renders[0]
	if len(timeline.Clips) != len(shots) {
		t.Fatalf("clips = %+v", timeline.Clips)
	}
	var total int64
	for i, clip := range timeline.Clips {
		if clip.ID != "shot-"+shots[i].ID || clip.DirectMedia == nil || clip.DirectMedia.ID != rows[i].ResourceID || clip.StartMs != total || clip.DurationMs != takes[i].DurationMs || clip.SourceDurationMs != takes[i].DurationMs {
			t.Fatalf("shot %d assembled wrong source/order/duration: %+v", i, clip)
		}
		total += takes[i].DurationMs
	}
	if timeline.DurationMs != total {
		t.Fatalf("timeline duration = %d, want %d", timeline.DurationMs, total)
	}
	runDramaTicks(t, svc, projectID, 8)
	current, _ := svc.repo.DramaEpisode(projectID, episode.ID)
	if current.Stage != model.DramaEpisodeDone || current.DurationMs != total || current.FinalResourceID == "" || fake.byKind["video"]+fake.byKind["image"] != 0 {
		t.Fatalf("shot render did not complete independently: %+v calls=%v", current, fake.byKind)
	}
}

func TestRenderDramaEpisodeCompletesPartialLegacyEpisodeWithShotVideos(t *testing.T) {
	for _, entry := range []string{"render", "compose"} {
		t.Run(entry, func(t *testing.T) {
			svc, fake, projectID, episode := readyDramaEpisodeForRender(t)
			segments, err := svc.repo.DramaSegments(episode.ID)
			if err != nil || len(segments) < 2 {
				t.Fatalf("expected several segments: %+v %v", segments, err)
			}
			legacy := segments[0]
			// Only the first segment was produced before upgrading.
			for _, segment := range segments[1:] {
				if err := svc.repo.UpdateDramaSegmentFields(segment.ID, map[string]any{"video_status": "", "video_resource_id": "", "video_seconds": 0}); err != nil {
					t.Fatal(err)
				}
			}
			shots, rows, takes := adoptedDramaShotVideos(t, svc, fake, projectID, episode.ID)
			wantResources := []string{legacy.VideoResourceID}
			wantDurations := []int64{int64(legacy.VideoSeconds) * 1000}
			for i, shot := range shots {
				if shot.SegmentIndex == legacy.SegmentIndex {
					if err := fake.db.Delete(&model.DramaShotMedia{}, "id = ?", rows[i].ID).Error; err != nil {
						t.Fatal(err)
					}
					continue
				}
				wantResources = append(wantResources, rows[i].ResourceID)
				wantDurations = append(wantDurations, takes[i].DurationMs)
			}
			detail, err := svc.DramaEpisodeDetail("usr-drama", projectID, episode.ID)
			if err != nil || detail.ShotComposition == nil || detail.ShotComposition.Source != "mixed" ||
				detail.ShotComposition.Ready != len(wantResources) || detail.ShotComposition.Total != len(wantResources) {
				t.Fatalf("mixed composition is not ready in episode detail: %+v %v", detail.ShotComposition, err)
			}
			p, err := svc.repo.DramaProduction(projectID)
			if err != nil {
				t.Fatal(err)
			}
			readiness, err := dramaWorkflowEpisodeReadiness(svc.repo, p, &episode)
			if err != nil || !readiness.CanRender || readiness.RenderSource != "mixed" || readiness.RenderReadyVideos != len(wantResources) {
				t.Fatalf("mixed composition is not ready: %+v %v", readiness, err)
			}
			if summary := episodeCompletionRow(t, svc, projectID, episode.ID); !summary.VideoReady || summary.FinalResourceID != "" {
				t.Fatalf("mixed videos must complete the summary before assembly: %+v", summary)
			}
			for i, shot := range shots {
				if shot.SegmentIndex != legacy.SegmentIndex {
					continue
				}
				invalid := rows[i]
				invalid.CurrentTakeID = "missing-take"
				if err := fake.db.Create(&invalid).Error; err != nil {
					t.Fatal(err)
				}
				if summary := episodeCompletionRow(t, svc, projectID, episode.ID); summary.VideoReady {
					t.Fatalf("an invalid adopted take must block the legacy segment fallback: %+v", summary)
				}
				if err := fake.db.Delete(&invalid).Error; err != nil {
					t.Fatal(err)
				}
				break
			}
			if entry == "render" {
				_, err = svc.RenderDramaEpisode("usr-drama", projectID, episode.ID, RenderDramaEpisodeRequest{ExpectedRevision: &episode.Revision})
			} else {
				_, err = svc.ComposeDramaEpisode("usr-drama", projectID, episode.ID)
			}
			if err != nil {
				t.Fatal(err)
			}
			runDramaTicks(t, svc, projectID, 8)
			if len(fake.renders) != 1 || len(fake.renders[0].Clips) != len(wantResources) {
				t.Fatalf("unexpected render: %+v", fake.renders)
			}
			var elapsed int64
			for i, clip := range fake.renders[0].Clips {
				if clip.DirectMedia == nil || clip.DirectMedia.ID != wantResources[i] || clip.StartMs != elapsed || clip.DurationMs != wantDurations[i] {
					t.Fatalf("wrong clip at index %d: %+v", i, clip)
				}
				elapsed += wantDurations[i]
			}
			final, err := svc.repo.DramaEpisode(projectID, episode.ID)
			if err != nil || final.Stage != model.DramaEpisodeDone || final.DurationMs != elapsed || fake.byKind["video"] != 0 {
				t.Fatalf("mixed composition did not finish without generating media: %+v %v %v", final, fake.byKind, err)
			}
			if summary := episodeCompletionRow(t, svc, projectID, episode.ID); !summary.VideoReady {
				t.Fatalf("mixed summary must remain complete after assembly: %+v", summary)
			}
		})
	}
}

func TestComposeDramaEpisodeUsesAdoptedShotsAndKeepsExplicitRender(t *testing.T) {
	svc, fake, projectID, episode := readyDramaEpisodeForRender(t)
	shots, rows, _ := adoptedDramaShotVideos(t, svc, fake, projectID, episode.ID)
	if err := fake.db.Model(episode).Updates(map[string]any{
		"stage": model.DramaEpisodeReview, "video_requests_only": true,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := fake.db.Model(&model.DramaSegment{}).Where("episode_id = ?", episode.ID).Update("video_resource_id", "").Error; err != nil {
		t.Fatal(err)
	}
	detail, err := svc.ComposeDramaEpisode("usr-drama", projectID, episode.ID)
	if err != nil || detail.ComposeJob == nil {
		t.Fatalf("compose adopted shots: %+v %v", detail.ComposeJob, err)
	}
	runDramaTicks(t, svc, projectID, 8)
	if len(fake.renders) != 1 || len(fake.renders[0].Clips) != len(shots) {
		t.Fatalf("rendered timelines: %+v", fake.renders)
	}
	var durationMs int64
	for i, clip := range fake.renders[0].Clips {
		if clip.DirectMedia == nil || clip.DirectMedia.ID != rows[i].ResourceID {
			t.Fatalf("shot %d: %+v", i, clip)
		}
		durationMs += clip.DurationMs
	}
	current, err := svc.repo.DramaEpisode(projectID, episode.ID)
	if err != nil || current.Stage != model.DramaEpisodeDone || current.FinalResourceID == "" || current.DurationMs != durationMs || durationMs <= 0 {
		t.Fatalf("manual compose did not finish the episode: %+v %v", current, err)
	}
	job := model.DramaJob{ID: newID(), ProjectID: projectID, EpisodeID: episode.ID, Kind: model.DramaJobRender, Status: model.DramaJobQueued, PayloadJSON: encodeDramaRevision(episode.Revision)}
	if err := fake.db.Create(&job).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ComposeDramaEpisode("usr-drama", projectID, episode.ID); !isAppErrorStatus(err, 409) {
		t.Fatalf("explicit render should take precedence: %v", err)
	}
	if err := fake.db.First(&job, "id = ?", job.ID).Error; err != nil || job.Status != model.DramaJobQueued {
		t.Fatalf("explicit render was changed: %+v %v", job, err)
	}
}

func TestRenderDramaEpisodeNeverFallsBackFromIncompleteShotSelection(t *testing.T) {
	for _, issue := range []string{"missing-slot", "missing-resource-marker", "missing-take-marker", "stale", "script-changed", "missing-resource", "foreign-resource", "wrong-mime", "missing-take", "foreign-take", "different-take-resource", "missing-duration"} {
		t.Run(issue, func(t *testing.T) {
			svc, fake, projectID, episode := readyDramaEpisodeForRender(t)
			_, rows, takes := adoptedDramaShotVideos(t, svc, fake, projectID, episode.ID)
			row := rows[len(rows)-1]
			fields := map[string]any{}
			switch issue {
			case "missing-slot":
				if err := fake.db.Delete(&model.DramaShotMedia{}, "id = ?", row.ID).Error; err != nil {
					t.Fatal(err)
				}
			case "missing-resource-marker":
				fields["resource_id"] = ""
			case "missing-take-marker":
				fields["current_take_id"] = ""
			case "stale":
				fields["status"] = model.DramaMediaStale
			case "script-changed":
				fields["script_hash"] = "old-script"
			case "missing-resource":
				if err := fake.db.Delete(&model.Resource{}, "id = ?", row.ResourceID).Error; err != nil {
					t.Fatal(err)
				}
			case "foreign-resource":
				if err := fake.db.Model(&model.Resource{}).Where("id = ?", row.ResourceID).Update("user_id", "other-user").Error; err != nil {
					t.Fatal(err)
				}
			case "wrong-mime":
				if err := fake.db.Model(&model.Resource{}).Where("id = ?", row.ResourceID).Update("mime_type", "image/png").Error; err != nil {
					t.Fatal(err)
				}
			case "missing-take":
				fields["current_take_id"] = "missing-take"
			case "foreign-take":
				if err := fake.db.Model(&model.DramaTake{}).Where("id = ?", row.CurrentTakeID).Update("project_id", "other-project").Error; err != nil {
					t.Fatal(err)
				}
			case "different-take-resource":
				fields["current_take_id"] = takes[0].ID
			case "missing-duration":
				if err := fake.db.Model(&model.Resource{}).Where("id = ?", row.ResourceID).Update("duration_ms", 0).Error; err != nil {
					t.Fatal(err)
				}
				if err := fake.db.Model(&model.DramaTake{}).Where("id = ?", row.CurrentTakeID).Update("duration_ms", 0).Error; err != nil {
					t.Fatal(err)
				}
			}
			if len(fields) > 0 {
				if err := fake.db.Model(&model.DramaShotMedia{}).Where("id = ?", row.ID).Updates(fields).Error; err != nil {
					t.Fatal(err)
				}
			}
			view, err := dramaEpisodeVideoTimeline(svc.repo, "usr-drama", projectID, episode.ID, "9:16", false)
			if err == nil || view.Source != "shots" || view.Ready >= view.Total {
				t.Fatalf("must report incomplete shot selection despite ready old segments: %+v %v", view, err)
			}
			if _, err := svc.RenderDramaEpisode("usr-drama", projectID, episode.ID, RenderDramaEpisodeRequest{ExpectedRevision: &episode.Revision}); err == nil || fake.byKind["render"] != 0 {
				t.Fatalf("invalid shots fell back to old segment videos: %v calls=%v", err, fake.byKind)
			}
		})
	}
}

func TestDramaShotAdoptionInvalidatesAlreadySubmittedRender(t *testing.T) {
	svc, fake, projectID, episode := readyDramaEpisodeForRender(t)
	_, rows, _ := adoptedDramaShotVideos(t, svc, fake, projectID, episode.ID)
	oldFinal := fake.resource("usr-drama", "video", "video/mp4")
	if err := fake.db.Model(&model.DramaEpisode{}).Where("id = ?", episode.ID).Update("final_resource_id", oldFinal).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RenderDramaEpisode("usr-drama", projectID, episode.ID, RenderDramaEpisodeRequest{ExpectedRevision: &episode.Revision}); err != nil {
		t.Fatal(err)
	}
	row := rows[0]
	resourceID := fake.resource("usr-drama", "video", "video/mp4")
	take := model.DramaTake{ID: newID(), ProjectID: projectID, OwnerID: row.ShotID, Kind: "shot_video", Version: 2, ResourceID: resourceID, DurationMs: 4321}
	if err := fake.db.Create(&take).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := svc.AdoptDramaShotMedia("usr-drama", projectID, row.ShotID, "video", DramaShotMediaAdoptRequest{ExpectedRevision: &row.Revision, TakeID: take.ID}); err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, svc, projectID, 8)
	current, _ := svc.repo.DramaEpisode(projectID, episode.ID)
	if current.Revision != episode.Revision+1 || current.Stage != model.DramaEpisodeReview || current.FinalResourceID != oldFinal || !current.FinalStale || !current.VideoRequestsOnly {
		t.Fatalf("old render replaced new selection or adoption failed to invalidate: %+v", current)
	}
	finals, err := svc.repo.DramaTakes(projectID, episode.ID, "final", 50)
	if err != nil || len(finals) == 0 || finals[0].ResourceID == oldFinal {
		t.Fatalf("paid/submitted old result must remain in history: %+v %v", finals, err)
	}
	if _, err := svc.RenderDramaEpisode("usr-drama", projectID, episode.ID, RenderDramaEpisodeRequest{ExpectedRevision: &current.Revision}); err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, svc, projectID, 8)
	current, _ = svc.repo.DramaEpisode(projectID, episode.ID)
	if current.FinalResourceID == oldFinal || current.FinalStale || current.Stage != model.DramaEpisodeDone || fake.byKind["render"] != 2 {
		t.Fatalf("new adopted timeline did not render: %+v calls=%v", current, fake.byKind)
	}
}

func TestDramaFailedLegacyShotReplacementUsesAdoptedTaskScript(t *testing.T) {
	for _, tc := range []struct {
		name         string
		originalHash bool
		editScript   bool
	}{
		{"same-script", true, false},
		{"changed-script", true, true},
		{"missing-origin", false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			const user = "usr-drama"
			svc, fake, projectID, episode := readyDramaEpisodeForRender(t)
			shots, rows, takes := adoptedDramaShotVideos(t, svc, fake, projectID, episode.ID)
			shot, row := shots[0], rows[0]
			if tc.originalHash {
				input, _ := json.Marshal(map[string]any{"metadata": map[string]string{"dramaShotScriptHash": row.ScriptHash}})
				task := model.Task{ID: newID(), ProjectID: projectID, UserID: user, Status: model.TaskStatusSucceeded, InputJSON: string(input)}
				if err := fake.db.Create(&task).Error; err != nil {
					t.Fatal(err)
				}
				if err := fake.db.Model(&takes[0]).Update("task_id", task.ID).Error; err != nil {
					t.Fatal(err)
				}
			}
			if tc.editScript {
				shot.Action = "人物转身离开房间"
				if err := fake.db.Model(&shot).Update("action", shot.Action).Error; err != nil {
					t.Fatal(err)
				}
			}
			// 旧版入队时无条件写入重做脚本的指纹，当前采用的 take 仍然是上一版。
			row.ScriptHash = dramaShotScriptHash(shot)
			input, _ := json.Marshal(map[string]any{"metadata": map[string]string{"dramaShotScriptHash": row.ScriptHash}})
			retry := model.Task{ID: newID(), ProjectID: projectID, UserID: user, Status: model.TaskStatusFailed, InputJSON: string(input)}
			if err := fake.db.Create(&retry).Error; err != nil {
				t.Fatal(err)
			}
			pending := model.DramaTake{ID: newID(), ProjectID: projectID, OwnerID: shot.ID, Kind: "shot_video", TaskID: retry.ID}
			if err := svc.repo.BindDramaShotMediaTask(&row, &pending, row.Revision); err != nil {
				t.Fatal(err)
			}
			ready := tc.originalHash && !tc.editScript
			if got := episodeCompletionRow(t, svc, projectID, episode.ID).VideoReady; got != ready {
				t.Fatalf("summary videoReady = %v, want %v", got, ready)
			}
			if !ready {
				if _, err := svc.ComposeDramaEpisode(user, projectID, episode.ID); !isAppErrorStatus(err, 400) || !strings.Contains(err.Error(), "第 1 镜") {
					t.Fatalf("unverified clip reached composition: %v", err)
				}
				revision := row.Revision + 1
				if _, err := svc.AdoptDramaShotMedia(user, projectID, shot.ID, "video", DramaShotMediaAdoptRequest{ExpectedRevision: &revision, TakeID: row.CurrentTakeID}); err != nil {
					t.Fatal(err)
				}
				if !episodeCompletionRow(t, svc, projectID, episode.ID).VideoReady {
					t.Fatal("manual adoption did not restore summary readiness")
				}
			}
			if _, err := svc.ComposeDramaEpisode(user, projectID, episode.ID); err != nil {
				t.Fatalf("verified clip blocked at composition: %v", err)
			}
		})
	}
}
