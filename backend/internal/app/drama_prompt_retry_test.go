package app

import (
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
)

func TestDramaGuidePromptRetriesAreIndependent(t *testing.T) {
	svc, fake := newDramaTestService(t)
	video := dramaVideoFixture()
	video.Duration.Values = []int{5}
	setDramaVideoCapability(t, svc, fake, video)
	guide := createGuidedDrama(t, svc, DramaChapterInput{Title: "第一集", Text: "少年在雨夜踏进旧车站。"})
	projectID := guide.Project.ID
	p, _ := svc.repo.DramaProduction(projectID)
	settings := parseDramaSettings(p.SettingsJSON)
	settings.Storyboard.SegmentMode, settings.Storyboard.SegmentSeconds = production.SegmentFixed, 5
	if err := fake.db.Model(&model.DramaProduction{}).Where("project_id = ?", projectID).Update("settings_json", encodeDramaSettings(settings)).Error; err != nil {
		t.Fatal(err)
	}
	guide = guideSummary(t, svc, projectID)
	confirmGuide(t, svc, guide)
	runDramaTicks(t, svc, projectID, 8)
	confirmGuide(t, svc, guideSummary(t, svc, projectID))
	runDramaTicks(t, svc, projectID, 20)
	guide = guideSummary(t, svc, projectID)
	episodeID := guide.Episodes[0].ID
	segments, err := svc.repo.DramaSegments(episodeID)
	if err != nil || len(segments) < 2 || !guide.Guide.CanConfirm {
		t.Fatalf("expected completed text guide: %+v %+v %v", guide.Guide, segments, err)
	}
	for _, segment := range segments[:2] {
		if err := fake.db.Model(&model.DramaSegment{}).Where("id = ?", segment.ID).Updates(map[string]any{"prompt_status": model.DramaMediaFailed, "prompt_error": "模拟撰写失败"}).Error; err != nil {
			t.Fatal(err)
		}
	}
	custom := "保留用户手动填写的版本"
	if err := fake.db.Model(&model.DramaSegment{}).Where("id = ?", segments[0].ID).Update("video_prompt_override", custom).Error; err != nil {
		t.Fatal(err)
	}
	beforeCalls := fake.byKind[model.DramaJobSegmentPrompt]
	// 先让后一段运行，再重试前一段，保证不会连带作废已提交的后一段任务。
	queued, err := svc.RequestDramaSegmentPrompts("usr-drama", projectID, episodeID, GenerateDramaSegmentsRequest{Segments: []int{segments[1].SegmentIndex}})
	if err != nil || queued["queued"] != 1 {
		t.Fatalf("first retry: %+v %v", queued, err)
	}
	runDramaTicks(t, svc, projectID, 1)
	running, err := svc.repo.DramaSegment(projectID, segments[1].ID)
	if err != nil || running.PromptStatus != model.DramaMediaRunning {
		t.Fatalf("first retry should be in flight: %+v %v", running, err)
	}
	revision := guideSummary(t, svc, projectID).Production.Revision
	queued, err = svc.RequestDramaSegmentPrompts("usr-drama", projectID, episodeID, GenerateDramaSegmentsRequest{Segments: []int{segments[1].SegmentIndex}})
	if err != nil || queued["queued"] != 0 || guideSummary(t, svc, projectID).Production.Revision != revision {
		t.Fatalf("same in-flight segment must be a no-op: %+v %v", queued, err)
	}
	queued, err = svc.RequestDramaSegmentPrompts("usr-drama", projectID, episodeID, GenerateDramaSegmentsRequest{Segments: []int{segments[0].SegmentIndex, segments[0].SegmentIndex}})
	if err != nil || queued["queued"] != 1 {
		t.Fatalf("another failed segment should be accepted once: %+v %v", queued, err)
	}
	current, err := svc.repo.DramaSegment(projectID, running.ID)
	if err != nil || current.Revision != running.Revision || current.PromptStatus != model.DramaMediaRunning {
		t.Fatalf("independent retry must preserve in-flight segment: %+v %v", current, err)
	}
	latest := guideSummary(t, svc, projectID)
	if latest.Production.Revision != revision+1 || latest.Guide.CanConfirm {
		t.Fatalf("accepted retry must invalidate old proposals and block confirmation: %+v", latest)
	}
	camera := "新的机位"
	shots, err := svc.repo.DramaShots(episodeID)
	if err != nil || len(shots) == 0 {
		t.Fatalf("missing original shots: %+v %v", shots, err)
	}
	_, err = svc.UpdateDramaShot("usr-drama", projectID, shots[0].ID, UpdateDramaShotRequest{ExpectedRevision: &latest.Production.Revision, Camera: &camera})
	requireGuideConflict(t, err)
	_, err = svc.ConfirmDramaGuide("usr-drama", projectID, ConfirmDramaGuideRequest{ExpectedStep: model.DramaGuideStory, ExpectedRevision: latest.Production.Revision})
	if err == nil {
		t.Fatal("confirmation must remain blocked while prompts are in flight")
	}
	runDramaTicks(t, svc, projectID, 6)
	finished := guideSummary(t, svc, projectID)
	if !finished.Guide.CanConfirm || fake.byKind[model.DramaJobSegmentPrompt] != beforeCalls+2 {
		t.Fatalf("each segment should finish exactly once: %+v %v", finished.Guide, fake.byKind)
	}
	first, err := svc.repo.DramaSegment(projectID, segments[0].ID)
	if err != nil || first.VideoPromptOverride != custom || first.PromptError != "" || first.PromptStatus != model.DramaMediaReady {
		t.Fatalf("retry must preserve manual override and clear failure: %+v %v", first, err)
	}
	if fake.byKind["image"]+fake.byKind["video"]+fake.byKind["render"] != 0 {
		t.Fatalf("prompt retry must stay text-only: %v", fake.byKind)
	}
}

func TestDramaGuidePromptRetryPreservesOtherQueuedSegments(t *testing.T) {
	fixture := newDramaGuideRevisionFixture(t, model.DramaGuideStory)
	projectID, episodeID := fixture.summary.Project.ID, fixture.shot.EpisodeID
	if err := fixture.fake.db.Model(&model.DramaSegment{}).Where("id = ?", fixture.segment.ID).Update("prompt_status", model.DramaMediaFailed).Error; err != nil {
		t.Fatal(err)
	}
	other := model.DramaSegment{ID: newID(), ProjectID: projectID, EpisodeID: episodeID, SegmentIndex: 1, Revision: 7}
	job := model.DramaJob{ID: newID(), ProjectID: projectID, EpisodeID: episodeID, ShotID: other.ID, Kind: model.DramaJobSegmentPrompt, Status: model.DramaJobQueued}
	for _, row := range []any{&other, &job} {
		if err := fixture.fake.db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	queued, err := fixture.svc.RequestDramaSegmentPrompts("usr-drama", projectID, episodeID, GenerateDramaSegmentsRequest{Segments: []int{fixture.segment.SegmentIndex}})
	if err != nil || queued["queued"] != 1 {
		t.Fatalf("failed segment retry: %+v %v", queued, err)
	}
	current, err := fixture.svc.repo.DramaSegment(projectID, other.ID)
	if err != nil || current.Revision != other.Revision || current.PromptStatus != other.PromptStatus {
		t.Fatalf("retry must preserve other queued segment: %+v %v", current, err)
	}
	var currentJob model.DramaJob
	if err := fixture.fake.db.First(&currentJob, "id = ?", job.ID).Error; err != nil || currentJob.Status != model.DramaJobQueued {
		t.Fatalf("retry must not cancel other queued prompt: %+v %v", currentJob, err)
	}
}

func TestDramaAssetsPromptRetryMarksOldVideoStale(t *testing.T) {
	svc, fake, projectID, episode := readyDramaEpisodeForRender(t)
	if err := svc.repo.UpdateDramaProduction(projectID, map[string]any{"guide_step": model.DramaGuideAssets, "status": model.DramaStatusRunning, "stage": model.DramaStageProduce}); err != nil {
		t.Fatal(err)
	}
	finalID := fake.resource("usr-drama", "video", "video/mp4")
	if err := fake.db.Model(&model.DramaEpisode{}).Where("id = ?", episode.ID).
		Updates(map[string]any{"final_resource_id": finalID, "final_stale": false, "video_requests_only": false}).Error; err != nil {
		t.Fatal(err)
	}
	segments, err := svc.repo.DramaSegments(episode.ID)
	if err != nil || len(segments) == 0 {
		t.Fatalf("expected adopted segment videos: %+v, %v", segments, err)
	}
	original := segments[0]
	result, err := svc.RequestDramaSegmentPrompts("usr-drama", projectID, episode.ID, GenerateDramaSegmentsRequest{Segments: []int{original.SegmentIndex}})
	if err != nil || result["queued"] != 1 {
		t.Fatalf("prompt retry must queue: %+v, %v", result, err)
	}
	segment, err := svc.repo.DramaSegment(projectID, original.ID)
	if err != nil || segment.VideoStatus != model.DramaMediaStale || segment.VideoResourceID != original.VideoResourceID || segment.PromptStatus != "" {
		t.Fatalf("prompt retry must invalidate the old video without removing it: %+v, %v", segment, err)
	}
	current, err := svc.repo.DramaEpisode(projectID, episode.ID)
	if err != nil || !current.FinalStale || current.FinalResourceID != finalID {
		t.Fatalf("prompt retry must invalidate the final without removing it: %+v, %v", current, err)
	}
	if current.VideoRequestsOnly {
		t.Fatal("guided batch prompt retry changed the episode's media scheduling mode")
	}
}

func TestDramaGuidedPromptRetryKeepsWritingLaterSegmentWithOldVideo(t *testing.T) {
	for _, entry := range []string{"editor", "studio"} {
		t.Run(entry, func(t *testing.T) {
			const userID = "usr-drama"
			svc, fake, projectID, episode := readyDramaEpisodeForRender(t)
			p, err := svc.repo.DramaProduction(projectID)
			if err != nil {
				t.Fatal(err)
			}
			settings := dramaEpisodeSettings(parseDramaSettings(p.SettingsJSON), episode)
			settings.VideoContinuity = DramaContinuityTailFrame
			if err := svc.repo.UpdateDramaEpisodeUser(episode.ID, map[string]any{"settings_json": encodeDramaSettings(settings)}); err != nil {
				t.Fatal(err)
			}
			if err := svc.repo.UpdateDramaProduction(projectID, map[string]any{"guide_step": model.DramaGuideStory, "status": model.DramaStatusRunning}); err != nil {
				t.Fatal(err)
			}
			segments, err := svc.repo.DramaSegments(episode.ID)
			if err != nil || len(segments) != 2 {
				t.Fatalf("expected two segments with adopted videos: %+v, %v", segments, err)
			}
			if err := svc.repo.UpdateDramaSegmentFields(segments[1].ID, map[string]any{"prompt_status": ""}); err != nil {
				t.Fatal(err)
			}
			beforeCalls := fake.byKind[model.DramaJobSegmentPrompt]
			runDramaTicks(t, svc, projectID, 1)
			later, err := svc.repo.DramaSegment(projectID, segments[1].ID)
			if err != nil || later.PromptStatus != model.DramaMediaRunning || later.VideoStatus != model.DramaMediaReady {
				t.Fatalf("later segment should be writing while its old video is adopted: %+v, %v", later, err)
			}
			var result map[string]any
			if entry == "editor" {
				result, err = svc.RequestDramaSegmentPrompts(userID, projectID, episode.ID, GenerateDramaSegmentsRequest{Segments: []int{segments[0].SegmentIndex}})
			} else {
				view, preflightErr := svc.PreflightDramaStudioAction(userID, projectID, DramaStudioActionRequest{Action: "segment_prompt", TargetID: segments[0].ID})
				if preflightErr != nil || !view.Ready {
					t.Fatalf("independent downstream writing must not block preflight: %+v, %v", view, preflightErr)
				}
				result, err = svc.ExecuteDramaStudioAction(userID, projectID, confirmedDramaStudioRequest(view))
			}
			if err != nil || result["queued"] != 1 {
				t.Fatalf("earlier prompt retry must queue: %+v, %v", result, err)
			}
			current, err := svc.repo.DramaSegment(projectID, later.ID)
			if err != nil || current.Revision != later.Revision || current.VideoRevision != later.VideoRevision+1 || current.PromptStatus != model.DramaMediaRunning || current.VideoStatus != model.DramaMediaStale || current.VideoResourceID != later.VideoResourceID {
				t.Fatalf("only the dependent video must become stale: %+v, %v", current, err)
			}
			if applied, err := svc.repo.UpdateDramaSegmentVideoRevision(later.ID, later.Revision, later.VideoRevision, map[string]any{"video_status": model.DramaMediaReady}); err != nil || applied {
				t.Fatalf("a result submitted with the old video revision must stay stale: applied=%v, %v", applied, err)
			}
			runDramaTicks(t, svc, projectID, 5)
			current, err = svc.repo.DramaSegment(projectID, later.ID)
			if err != nil || current.PromptStatus != model.DramaMediaReady || fake.byKind[model.DramaJobSegmentPrompt] != beforeCalls+2 {
				t.Fatalf("both prompts must finish once: %+v, %v, calls=%v", current, err, fake.byKind)
			}
		})
	}
}

func TestDramaGuidePromptRetryNoopAndStructuralGuards(t *testing.T) {
	for _, status := range []string{"", model.DramaMediaQueued, model.DramaMediaRunning} {
		t.Run("already-"+status, func(t *testing.T) {
			fixture := newDramaGuideRevisionFixture(t, model.DramaGuideStory)
			if err := fixture.fake.db.Model(&model.DramaSegment{}).Where("id = ?", fixture.segment.ID).Update("prompt_status", status).Error; err != nil {
				t.Fatal(err)
			}
			queued, err := fixture.svc.RequestDramaSegmentPrompts("usr-drama", fixture.summary.Project.ID, fixture.shot.EpisodeID, GenerateDramaSegmentsRequest{Segments: []int{0, 0}})
			if err != nil || queued["queued"] != 0 {
				t.Fatalf("pending segment should not be queued twice: %+v %v", queued, err)
			}
			production, _ := fixture.svc.repo.DramaProduction(fixture.summary.Project.ID)
			segment, _ := fixture.svc.repo.DramaSegment(fixture.summary.Project.ID, fixture.segment.ID)
			if production.Revision != fixture.summary.Production.Revision || segment.Revision != fixture.segment.Revision || segment.PromptStatus != status {
				t.Fatalf("no-op must not change revisions or status: %+v %+v", production, segment)
			}
		})
	}
	for _, kind := range []string{model.DramaJobBible, model.DramaJobPlan, model.DramaJobScript} {
		for _, status := range []string{model.DramaJobQueued, model.DramaJobRunning} {
			t.Run(kind+"-"+status, func(t *testing.T) {
				fixture := newDramaGuideRevisionFixture(t, model.DramaGuideStory)
				job := model.DramaJob{ID: newID(), ProjectID: fixture.summary.Project.ID, Kind: kind, Status: status}
				if err := fixture.fake.db.Create(&job).Error; err != nil {
					t.Fatal(err)
				}
				_, err := fixture.svc.RequestDramaSegmentPrompts("usr-drama", fixture.summary.Project.ID, fixture.shot.EpisodeID, GenerateDramaSegmentsRequest{Segments: []int{0}})
				requireGuideConflict(t, err)
				segment, _ := fixture.svc.repo.DramaSegment(fixture.summary.Project.ID, fixture.segment.ID)
				if segment.Revision != fixture.segment.Revision {
					t.Fatalf("structural task guard must keep the target unchanged: %+v", segment)
				}
			})
		}
	}
}

func TestDramaPromptRequestsResumeAfterInitialAssets(t *testing.T) {
	for _, entry := range []string{"editor", "single", "batch"} {
		t.Run(entry, func(t *testing.T) {
			svc, fake, projectID, detail := dramaStudioFixture(t)
			legacy := model.DramaEpisode{ID: newID(), ProjectID: projectID, Number: 3, Stage: model.DramaEpisodeQueued}
			if err := fake.db.Create(&legacy).Error; err != nil {
				t.Fatal(err)
			}
			if err := svc.repo.UpdateDramaProduction(projectID, map[string]any{
				"guide_step": model.DramaGuideAssets, "stage": model.DramaStageProduce, "status": model.DramaStatusPaused,
			}); err != nil {
				t.Fatal(err)
			}
			segment := detail.Segments[0]
			status := ""
			if entry == "editor" {
				status = model.DramaMediaFailed
			}
			if err := fake.db.Model(&model.DramaSegment{}).Where("id = ?", segment.ID).Update("prompt_status", status).Error; err != nil {
				t.Fatal(err)
			}
			beforeCalls := fake.byKind[model.DramaJobSegmentPrompt]
			before, err := svc.repo.DramaProduction(projectID)
			if err != nil {
				t.Fatal(err)
			}
			switch entry {
			case "editor":
				receipt, err := svc.RequestDramaSegmentPrompts("usr-drama", projectID, detail.Episode.ID, GenerateDramaSegmentsRequest{Segments: []int{segment.Index}})
				if err != nil || receipt["queued"] != 1 {
					t.Fatalf("editor prompt request: %+v %v", receipt, err)
				}
			case "single":
				view, err := svc.PreflightDramaStudioAction("usr-drama", projectID, DramaStudioActionRequest{Action: "segment_prompt", TargetID: segment.ID})
				if err != nil || !view.Ready {
					t.Fatalf("single prompt preflight: %+v %v", view, err)
				}
				receipt, err := svc.ExecuteDramaStudioAction("usr-drama", projectID, confirmedDramaStudioRequest(view))
				if err != nil || receipt["queued"] != 1 || receipt["dispatchPending"] != false {
					t.Fatalf("single prompt request: %+v %v", receipt, err)
				}
			case "batch":
				view, err := svc.PreflightDramaStudioBatch("usr-drama", projectID, DramaStudioBatchRequest{Action: "segment_prompt", TargetIDs: []string{segment.ID}})
				if err != nil || !view.Ready {
					t.Fatalf("batch prompt preflight: %+v %v", view, err)
				}
				receipt, err := svc.ExecuteDramaStudioBatch("usr-drama", projectID, confirmedDramaStudioBatch(view))
				if err != nil || receipt.Counts["queued"] != 1 || receipt.DispatchPending {
					t.Fatalf("batch prompt request: %+v %v", receipt, err)
				}
			}
			p, err := svc.repo.DramaProduction(projectID)
			if err != nil {
				t.Fatal(err)
			}
			if p.GuideStep != model.DramaGuideStory || p.Revision != before.Revision+2 || p.Status != model.DramaStatusRunning {
				t.Fatalf("guide transition and resume should each advance once: step=%s status=%s revision=%d, before=%d", p.GuideStep, p.Status, p.Revision, before.Revision)
			}
			runDramaTicks(t, svc, projectID, 8)
			stored, err := svc.repo.DramaSegment(projectID, segment.ID)
			if err != nil || !dramaPromptReady(*stored) || fake.byKind[model.DramaJobSegmentPrompt] != beforeCalls+1 {
				t.Fatalf("requested prompt should finish once: %+v %v calls=%+v", stored, err, fake.byKind)
			}
			unused, err := svc.repo.DramaEpisode(projectID, legacy.ID)
			if err != nil || unused.Stage != model.DramaEpisodeDraft || unused.ShotCount != 0 {
				t.Fatalf("unrequested episode should remain unopened: %+v %v", unused, err)
			}
		})
	}
}
