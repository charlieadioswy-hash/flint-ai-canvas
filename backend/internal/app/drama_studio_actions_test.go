package app

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func dramaStudioFixture(t *testing.T) (*Service, *fakeDramaBackend, string, DramaEpisodeDetail) {
	t.Helper()
	svc, fake := newDramaTestService(t)
	projectID := createTestDramaWithMedia(t, svc, DramaReviewEvery, DramaMediaManual).Project.ID
	runDramaTicks(t, svc, projectID, 20)
	summary, err := svc.DramaSummary("usr-drama", projectID)
	if err != nil {
		t.Fatal(err)
	}
	detail, err := svc.DramaEpisodeDetail("usr-drama", projectID, summary.Episodes[0].ID)
	if err != nil {
		t.Fatal(err)
	}
	return svc, fake, projectID, detail
}

func confirmedDramaStudioRequest(view DramaStudioActionPreflight) DramaStudioActionRequest {
	return DramaStudioActionRequest{Action: view.Action, TargetID: view.TargetID, EpisodeID: view.EpisodeID, TargetRevision: &view.TargetRevision, BaseRevision: &view.BaseRevision, ConfirmationToken: view.ConfirmationToken}
}

func TestDramaStudioSegmentVideoIsRetiredAndDoesNotGenerateMedia(t *testing.T) {
	svc, fake, projectID, detail := dramaStudioFixture(t)
	choice := DramaModelChoice{ChannelID: "ch", ModelKey: "video"}
	for _, req := range []DramaStudioActionRequest{
		{Action: "segment_video", TargetID: detail.Segments[0].ID, EpisodeID: detail.Episode.ID},
		{Action: "segment_video", TargetID: detail.Segments[1].ID, EpisodeID: detail.Episode.ID, VideoModel: &choice},
	} {
		var appErr *AppError
		if _, err := svc.PreflightDramaStudioAction("usr-drama", projectID, req); !errors.As(err, &appErr) || appErr.Status != 400 || !strings.Contains(err.Error(), "不再支持生成剧情段视频") {
			t.Fatalf("segment_video preflight must return 400: %v", err)
		}
		rev, base := detail.Segments[0].Revision, int64(1)
		req.TargetRevision, req.BaseRevision, req.ConfirmationToken = &rev, &base, "retired"
		if _, err := svc.ExecuteDramaStudioAction("usr-drama", projectID, req); !errors.As(err, &appErr) || appErr.Status != 400 || !strings.Contains(err.Error(), "不再支持生成剧情段视频") {
			t.Fatalf("segment_video execute must return 400: %v", err)
		}
	}
	if fake.byKind["video"] != 0 || fake.byKind["image"] != 0 {
		t.Fatalf("retired action generated media: %v", fake.byKind)
	}
	episode, _ := svc.repo.DramaEpisode(projectID, detail.Episode.ID)
	p, _ := svc.repo.DramaProduction(projectID)
	if episode.MediaReleased || episode.Approved || p.AssetsReleased {
		t.Fatalf("retired action released unrelated work: %+v %+v", episode, p)
	}
}

func TestDramaStudioPreflightValidatesTargetsAndFreshConfirmation(t *testing.T) {
	svc, _, projectID, detail := dramaStudioFixture(t)
	promptReq := DramaStudioActionRequest{Action: "segment_prompt", TargetID: detail.Segments[0].ID, EpisodeID: detail.Episode.ID}
	if _, err := svc.PreflightDramaStudioAction("other", projectID, promptReq); err == nil {
		t.Fatal("foreign owner accepted")
	}
	wrongEpisode := promptReq
	wrongEpisode.EpisodeID = "other"
	if _, err := svc.PreflightDramaStudioAction("usr-drama", projectID, wrongEpisode); err == nil {
		t.Fatal("wrong episode accepted")
	}
	if _, err := svc.ExecuteDramaStudioAction("usr-drama", projectID, promptReq); err == nil {
		t.Fatal("unconfirmed request accepted")
	}
	casts, _ := svc.repo.DramaCasts(projectID)
	if len(casts) == 0 {
		t.Fatal("fixture missing casts")
	}
	castReq := DramaStudioActionRequest{Action: "cast_image", TargetID: casts[0].ID}
	view, err := svc.PreflightDramaStudioAction("usr-drama", projectID, castReq)
	if err != nil || !view.Ready {
		t.Fatalf("cast preflight = %+v, %v", view, err)
	}
	if err := svc.repo.UpdateDramaCastFields(casts[0].ID, map[string]any{"appearance": "变更后的外观"}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ExecuteDramaStudioAction("usr-drama", projectID, confirmedDramaStudioRequest(view)); err == nil {
		t.Fatal("changed inputs accepted old confirmation")
	}
}

func TestDramaStudioCastGenerationDoesNotRetryOtherLooks(t *testing.T) {
	svc, fake, projectID, _ := dramaStudioFixture(t)
	casts, _ := svc.repo.DramaCasts(projectID)
	cast := casts[0]
	look := model.DramaCast{ID: "studio-failed-look", ProjectID: projectID, ParentID: cast.ID, Kind: "character", Name: "造型", ImageStatus: model.DramaMediaFailed}
	if err := fake.db.Create(&look).Error; err != nil {
		t.Fatal(err)
	}
	view, err := svc.PreflightDramaStudioAction("usr-drama", projectID, DramaStudioActionRequest{Action: "cast_image", TargetID: cast.ID})
	if err != nil || !view.Ready {
		t.Fatalf("cast preflight = %+v, %v", view, err)
	}
	if _, err := svc.ExecuteDramaStudioAction("usr-drama", projectID, confirmedDramaStudioRequest(view)); err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, svc, projectID, 5)
	if fake.byKind["image"] != 1 || fake.byKind["video"] != 0 {
		t.Fatalf("unexpected image scope: %v", fake.byKind)
	}
	gotLook, _ := svc.repo.DramaCast(projectID, look.ID)
	if gotLook.ImageStatus != model.DramaMediaFailed {
		t.Fatalf("unrequested look changed: %+v", gotLook)
	}
}

func TestDramaStudioCastImageAllowedBeforeStoryConfirmation(t *testing.T) {
	for _, step := range []string{model.DramaGuideAssets, model.DramaGuideStory} {
		t.Run(step, func(t *testing.T) {
			svc, fake, projectID, _ := dramaStudioFixture(t)
			casts, _ := svc.repo.DramaCasts(projectID)
			if err := fake.db.Model(&model.DramaProduction{}).Where("project_id = ?", projectID).Updates(map[string]any{"guide_step": step, "status": model.DramaStatusPaused}).Error; err != nil {
				t.Fatal(err)
			}
			view, err := svc.PreflightDramaStudioAction("usr-drama", projectID, DramaStudioActionRequest{Action: "cast_image", TargetID: casts[0].ID})
			if err != nil || !view.Ready {
				t.Fatalf("optional asset image blocked: %+v %v", view, err)
			}
			if _, err := svc.ExecuteDramaStudioAction("usr-drama", projectID, confirmedDramaStudioRequest(view)); err != nil {
				t.Fatal(err)
			}
			runDramaTicks(t, svc, projectID, 5)
			p, _ := svc.repo.DramaProduction(projectID)
			if p.GuideStep != step || fake.byKind["image"] != 1 || fake.byKind["video"] != 0 {
				t.Fatalf("asset image advanced stage or unrelated media: %+v %+v", p, fake.byKind)
			}
		})
	}
}

func TestDramaStudioReprocessReusesSuccessfulTask(t *testing.T) {
	svc, fake, projectID, detail := dramaStudioFixture(t)
	paidRes := fake.resource("usr-drama", "video", "video/mp4")
	seg, _ := svc.repo.DramaSegment(projectID, detail.Segments[0].ID)
	task := model.Task{ID: newID(), ProjectID: projectID, UserID: "usr-drama", Type: "canvas_video", Status: model.TaskStatusSucceeded, ResultJSON: `{"mode":"video","video":{"resourceId":"` + paidRes + `"}}`}
	if err := fake.db.Create(&task).Error; err != nil {
		t.Fatal(err)
	}
	payload, _ := json.Marshal(dramaRevisionPayload{Revision: seg.Revision, VideoRevision: seg.VideoRevision, Seconds: 5})
	attempts, _ := json.Marshal([]DramaJobAttempt{{TaskID: task.ID, Status: string(model.TaskStatusSucceeded)}})
	job := model.DramaJob{ID: newID(), ProjectID: projectID, EpisodeID: seg.EpisodeID, ShotID: seg.ID, Kind: model.DramaJobSegmentVideo, Status: model.DramaJobFailed, TaskID: task.ID, PayloadJSON: string(payload), AttemptsJSON: string(attempts), Error: "尾帧处理失败"}
	if err := fake.db.Create(&job).Error; err != nil {
		t.Fatal(err)
	}
	if err := fake.db.Model(&model.DramaSegment{}).Where("id = ?", seg.ID).Updates(map[string]any{"video_status": model.DramaMediaFailed, "video_resource_id": paidRes, "video_error": "尾帧处理失败"}).Error; err != nil {
		t.Fatal(err)
	}
	view, err := svc.PreflightDramaStudioAction("usr-drama", projectID, DramaStudioActionRequest{Action: "segment_reprocess", TargetID: detail.Segments[0].ID})
	if err != nil || !view.Ready || !view.Reprocessable || view.AmountMicrocredits != 0 {
		t.Fatalf("reprocess preflight = %+v, %v", view, err)
	}
	svc.dramaTailFrameHook = func(userID, _ string, _ int64) (string, error) {
		return fake.resource(userID, "image", "image/png"), nil
	}
	if _, err := svc.ExecuteDramaStudioAction("usr-drama", projectID, confirmedDramaStudioRequest(view)); err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, svc, projectID, 5)
	segment, _ := svc.repo.DramaSegment(projectID, detail.Segments[0].ID)
	if fake.byKind["video"] != 0 || !dramaSegmentVideoDone(*segment) {
		t.Fatalf("reprocess generated new task or failed: %v %+v", fake.byKind, segment)
	}
}

func TestDramaStudioPromptRetryPreservesIndependentQueuedWork(t *testing.T) {
	svc, fake, projectID, detail := dramaStudioFixture(t)
	first, second := detail.Segments[0], detail.Segments[1]
	if err := fake.db.Model(&model.DramaSegment{}).Where("id = ?", first.ID).Updates(map[string]any{"prompt_status": model.DramaMediaFailed, "prompt_error": "临时失败"}).Error; err != nil {
		t.Fatal(err)
	}
	job := model.DramaJob{ID: "studio-other-prompt", ProjectID: projectID, EpisodeID: detail.Episode.ID, ShotID: second.ID, Kind: model.DramaJobSegmentPrompt, Status: model.DramaJobQueued}
	if err := fake.db.Create(&job).Error; err != nil {
		t.Fatal(err)
	}
	view, err := svc.PreflightDramaStudioAction("usr-drama", projectID, DramaStudioActionRequest{Action: "segment_prompt", TargetID: first.ID})
	if err != nil || !view.Ready {
		t.Fatalf("prompt preflight = %+v, %v", view, err)
	}
	if _, err := svc.ExecuteDramaStudioAction("usr-drama", projectID, confirmedDramaStudioRequest(view)); err != nil {
		t.Fatal(err)
	}
	var got model.DramaJob
	if err := fake.db.First(&got, "id = ?", job.ID).Error; err != nil || got.Status != model.DramaJobQueued {
		t.Fatalf("unrelated job canceled: %+v %v", got, err)
	}
	gotSecond, _ := svc.repo.DramaSegment(projectID, second.ID)
	if gotSecond.Revision != second.Revision || gotSecond.PromptStatus != second.PromptStatus {
		t.Fatalf("other segment changed: %+v", gotSecond)
	}
	if fake.byKind["image"] != 0 || fake.byKind["video"] != 0 {
		t.Fatal("prompt retry generated media")
	}
}

func TestDramaStudioExactCastScopesAutoModeAndCanReleaseLater(t *testing.T) {
	svc, fake, projectID, detail := dramaStudioFixture(t)
	p, _ := svc.repo.DramaProduction(projectID)
	settings := parseDramaSettings(p.SettingsJSON)
	settings.MediaMode, settings.ReviewMode = DramaMediaAuto, DramaReviewAuto
	encoded, _ := json.Marshal(settings)
	if err := fake.db.Model(&model.DramaProduction{}).Where("project_id = ?", projectID).Update("settings_json", string(encoded)).Error; err != nil {
		t.Fatal(err)
	}
	casts, _ := svc.repo.DramaCasts(projectID)
	view, err := svc.PreflightDramaStudioAction("usr-drama", projectID, DramaStudioActionRequest{Action: "cast_image", TargetID: casts[0].ID})
	if err != nil || !view.Ready {
		t.Fatalf("preflight = %+v, %v", view, err)
	}
	if _, err := svc.ExecuteDramaStudioAction("usr-drama", projectID, confirmedDramaStudioRequest(view)); err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, svc, projectID, 10)
	p, _ = svc.repo.DramaProduction(projectID)
	secondCast, _ := svc.repo.DramaCast(projectID, casts[1].ID)
	if fake.byKind["image"] != 1 || fake.byKind["video"] != 0 || secondCast.ImageStatus == model.DramaMediaReady || !p.MediaRequestsOnly || fake.byKind["render"] != 0 {
		t.Fatalf("auto mode expanded scope: %v, %+v, %+v", fake.byKind, secondCast, p)
	}
	adoptedDramaShotVideos(t, svc, fake, projectID, detail.Episode.ID)
	if _, err := svc.ReleaseDramaMedia("usr-drama", projectID, ReleaseDramaMediaRequest{Target: "episodes", EpisodeIDs: []string{detail.Episode.ID}}); err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, svc, projectID, 10)
	episode, _ := svc.repo.DramaEpisode(projectID, detail.Episode.ID)
	if episode.VideoRequestsOnly || fake.byKind["video"] != 0 || fake.byKind["render"] != 1 {
		t.Fatalf("explicit full release failed: %v %+v", fake.byKind, episode)
	}
}

func TestDramaStudioPreservesPreviouslyQueuedAutomaticJob(t *testing.T) {
	svc, fake, projectID, _ := dramaStudioFixture(t)
	p, _ := svc.repo.DramaProduction(projectID)
	settings := parseDramaSettings(p.SettingsJSON)
	settings.MediaMode = DramaMediaAuto
	encoded, _ := json.Marshal(settings)
	if err := fake.db.Model(&model.DramaProduction{}).Where("project_id = ?", projectID).Update("settings_json", string(encoded)).Error; err != nil {
		t.Fatal(err)
	}
	casts, _ := svc.repo.DramaCasts(projectID)
	if err := fake.db.Model(&model.DramaCast{}).Where("id = ?", casts[1].ID).Update("image_status", model.DramaMediaQueued).Error; err != nil {
		t.Fatal(err)
	}
	job := model.DramaJob{ID: "previous-auto-cast", ProjectID: projectID, CastID: casts[1].ID, Kind: model.DramaJobCastImage, Status: model.DramaJobQueued}
	if err := svc.repo.CreateDramaJobs([]model.DramaJob{job}); err != nil {
		t.Fatal(err)
	}
	view, err := svc.PreflightDramaStudioAction("usr-drama", projectID, DramaStudioActionRequest{Action: "cast_image", TargetID: casts[0].ID})
	if err != nil || !view.Ready {
		t.Fatalf("cast preflight: %+v %v", view, err)
	}
	if _, err := svc.ExecuteDramaStudioAction("usr-drama", projectID, confirmedDramaStudioRequest(view)); err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, svc, projectID, 8)
	var saved model.DramaJob
	if err := fake.db.First(&saved, "id = ?", job.ID).Error; err != nil {
		t.Fatal(err)
	}
	if saved.Status != model.DramaJobSucceeded || fake.byKind["image"] != 2 || fake.byKind["video"] != 0 {
		t.Fatalf("old authorization lost or new scope expanded: %+v %v", saved, fake.byKind)
	}
}

func TestDramaStudioExactRequestRejectsOlderAutomaticPlan(t *testing.T) {
	for _, planKind := range []string{"cast_image", "render"} {
		t.Run(planKind, func(t *testing.T) {
			svc, fake, projectID, detail := dramaStudioFixture(t)
			p, _ := svc.repo.DramaProduction(projectID)
			settings := parseDramaSettings(p.SettingsJSON)
			settings.MediaMode, settings.ReviewMode = DramaMediaAuto, DramaReviewAuto
			encoded, _ := json.Marshal(settings)
			if err := fake.db.Model(&model.DramaProduction{}).Where("project_id = ?", projectID).Updates(map[string]any{"settings_json": string(encoded), "media_requests_only": false}).Error; err != nil {
				t.Fatal(err)
			}
			if planKind == "render" {
				adoptedDramaShotVideos(t, svc, fake, projectID, detail.Episode.ID)
				if err := fake.db.Model(&model.DramaEpisode{}).Where("id = ?", detail.Episode.ID).Updates(map[string]any{"stage": model.DramaEpisodeRender, "media_released": true}).Error; err != nil {
					t.Fatal(err)
				}
			}
			p, _ = svc.repo.DramaProduction(projectID)
			project, _ := svc.repo.ProjectForUser("usr-drama", projectID)
			run := &dramaRun{s: svc, project: project, production: p, settings: parseDramaSettings(p.SettingsJSON), meta: parseDramaBibleMeta(p.BibleJSON)}
			if err := run.syncJobs(); err != nil {
				t.Fatal(err)
			}
			if err := run.loadCasts(); err != nil {
				t.Fatal(err)
			}
			if err := run.plan(); err != nil {
				t.Fatal(err)
			}
			if len(run.newJobs) == 0 {
				t.Fatal("fixture did not prepare an automatic plan")
			}
			casts, _ := svc.repo.DramaCasts(projectID)
			view, err := svc.PreflightDramaStudioAction("usr-drama", projectID, DramaStudioActionRequest{Action: "cast_image", TargetID: casts[0].ID})
			if err != nil || !view.Ready {
				t.Fatalf("preflight = %+v %v", view, err)
			}
			if _, err := svc.ExecuteDramaStudioAction("usr-drama", projectID, confirmedDramaStudioRequest(view)); err != nil {
				t.Fatal(err)
			}
			if err := run.persistJobs(); !errors.Is(err, repository.ErrDramaGuideChanged) {
				t.Fatalf("stale automatic plan persisted: %v, jobs=%+v", err, run.newJobs)
			}
			var queued int64
			if err := fake.db.Model(&model.DramaJob{}).Where("project_id = ? AND kind IN ? AND status = ?", projectID, []string{model.DramaJobCastImage, model.DramaJobRender}, model.DramaJobQueued).Count(&queued).Error; err != nil || queued != 0 {
				t.Fatalf("stale media entered queue: %d %v", queued, err)
			}
			if planKind == "cast_image" {
				runDramaTicks(t, svc, projectID, 8)
				if fake.byKind["image"] != 1 || fake.byKind["video"] != 0 || fake.byKind["render"] != 0 {
					t.Fatalf("scope leaked after interleaving: %v", fake.byKind)
				}
			}
		})
	}
}
