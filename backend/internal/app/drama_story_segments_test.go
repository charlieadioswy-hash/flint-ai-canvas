package app

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
)

func TestDramaStorySegmentsPreviewAndApplyWithoutVideoModelKeepsCurrentUntilConfirmed(t *testing.T) {
	f := newDramaGuideRevisionFixture(t, model.DramaGuideStory)
	projectID, episodeID := f.summary.Project.ID, f.shot.EpisodeID
	if err := f.svc.repo.UpdateDramaProduction(projectID, map[string]any{"status": model.DramaStatusRunning, "stage": model.DramaStageProduce, "plan_done": true}); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.repo.UpdateDramaEpisodeUser(episodeID, map[string]any{"shot_count": 1, "stage": model.DramaEpisodeReview}); err != nil {
		t.Fatal(err)
	}
	if err := f.fake.db.Model(&model.ChannelModel{}).Where("id = ?", "drama-video").Update("enabled", false).Error; err != nil {
		t.Fatal(err)
	}
	current, err := f.svc.PreviewDramaEpisodeStoryboard("usr-drama", projectID, episodeID)
	if err != nil || len(current.Shots) != 1 || current.Shots[0].ID != f.shot.ID {
		t.Fatalf("queue preview must preserve the current storyboard: %+v %v", current, err)
	}
	runDramaTicks(t, f.svc, projectID, 3)
	current, err = f.svc.DramaEpisodeDetail("usr-drama", projectID, episodeID)
	if err != nil || current.StoryboardDraft == nil || !current.StoryboardDraft.Story || current.StoryboardDraft.Error != "" || len(current.Shots) != 1 || current.Shots[0].ID != f.shot.ID {
		t.Fatalf("preview should expose the candidate and keep the current shots: %+v %v", current, err)
	}
	request := DramaStoryboardDraftRequest{ID: current.StoryboardDraft.ID, Groups: current.StoryboardDraft.Groups}
	invalid := DramaStoryboardDraftRequest{ID: request.ID, Groups: []production.StorySegment{{FirstShot: 1, LastShot: 1, Title: "只有五秒"}, {FirstShot: 2, LastShot: 2, Title: "另一段"}}}
	if _, err := f.svc.ApplyDramaStoryboardDraft("usr-drama", projectID, episodeID, invalid); err == nil {
		t.Fatal("applied a story group shorter than ten seconds")
	}
	applied, err := f.svc.ApplyDramaStoryboardDraft("usr-drama", projectID, episodeID, request)
	if err != nil || applied.StoryboardDraft != nil || len(applied.Shots) != 2 {
		t.Fatalf("application should replace the current shots: %+v %v", applied, err)
	}
	for i, duration := range []int64{5000, 8000} {
		if shot := applied.Shots[i]; shot.StoryIndex != 1 || shot.DurationMs != duration {
			t.Fatalf("expected a %dms shot in the first story: %+v", duration, shot)
		}
	}
	repeated, err := f.svc.ApplyDramaStoryboardDraft("usr-drama", projectID, episodeID, request)
	if err != nil || repeated.Episode.Revision != applied.Episode.Revision {
		t.Fatalf("re-applying the same draft should return the current episode: %+v %v", repeated, err)
	}
}

func TestDramaStorySegmentsMapOneToOneWithoutVideoModelCap(t *testing.T) {
	shots := make([]model.DramaShot, 9)
	for i := range shots {
		shots[i].DurationMs = 5000
	}
	groups := []production.StorySegment{{FirstShot: 1, LastShot: 7, Title: "从门口追到屋顶"}, {FirstShot: 8, LastShot: 9, Title: "回到警局"}}
	if err := assignDramaStorySegments(shots, groups); err != nil {
		t.Fatal(err)
	}
	if shots[0].StoryIndex != 1 || shots[6].StoryIndex != 1 || shots[0].SegmentIndex != 0 || shots[6].SegmentIndex != 0 || shots[7].StoryIndex != 2 || shots[7].SegmentIndex != 1 || shots[8].SegmentIndex != 1 {
		t.Fatalf("expected 1:1 story-to-segment mapping without clip splitting: %+v", shots)
	}
}

func TestDramaStorySegmentsApplyReopensCompletedProductionAndChecksGuide(t *testing.T) {
	f := newDramaGuideRevisionFixture(t, model.DramaGuideCompleted)
	projectID, episodeID := f.summary.Project.ID, f.shot.EpisodeID
	if err := f.svc.repo.UpdateDramaProduction(projectID, map[string]any{"status": model.DramaStatusCompleted, "stage": model.DramaStageDone, "plan_done": true}); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.repo.UpdateDramaEpisodeUser(episodeID, map[string]any{"shot_count": 1, "stage": model.DramaEpisodeDone, "final_stale": false}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.PreviewDramaEpisodeStoryboard("usr-drama", projectID, episodeID); err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, f.svc, projectID, 4)
	prod, err := f.svc.repo.DramaProduction(projectID)
	if err != nil || prod.Status != model.DramaStatusCompleted {
		t.Fatalf("completed production should return to completed after preview finishes: %+v %v", prod, err)
	}
	detail, err := f.svc.DramaEpisodeDetail("usr-drama", projectID, episodeID)
	if err != nil || detail.StoryboardDraft == nil {
		t.Fatalf("expected pending draft: %+v %v", detail, err)
	}
	if err := f.svc.repo.UpdateDramaProduction(projectID, map[string]any{"guide_step": model.DramaGuideAssets, "stage": model.DramaStageBible}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.ApplyDramaStoryboardDraft("usr-drama", projectID, episodeID, DramaStoryboardDraftRequest{ID: detail.StoryboardDraft.ID, Groups: detail.StoryboardDraft.Groups}); err == nil {
		t.Fatal("applying draft should fail while initial asset extraction is pending")
	}
	if err := f.svc.repo.UpdateDramaProduction(projectID, map[string]any{"stage": model.DramaStageDone}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.ApplyDramaStoryboardDraft("usr-drama", projectID, episodeID, DramaStoryboardDraftRequest{ID: detail.StoryboardDraft.ID, Groups: detail.StoryboardDraft.Groups}); err != nil {
		t.Fatal(err)
	}
	prod, err = f.svc.repo.DramaProduction(projectID)
	if err != nil || prod.Status != model.DramaStatusRunning || prod.Stage != model.DramaStageProduce || prod.GuideStep != model.DramaGuideStory {
		t.Fatalf("applying draft must reopen a completed production without requiring asset approval: %+v %v", prod, err)
	}
}

func TestDramaStorySegmentsRetryClearsFailedDraftAndAvoidsGhostScriptError(t *testing.T) {
	f := newDramaGuideRevisionFixture(t, model.DramaGuideStory)
	projectID, episodeID := f.summary.Project.ID, f.shot.EpisodeID
	if err := f.fake.db.Where("episode_id = ?", episodeID).Delete(&model.DramaShot{}).Error; err != nil {
		t.Fatal(err)
	}
	if err := f.fake.db.Where("episode_id = ?", episodeID).Delete(&model.DramaSegment{}).Error; err != nil {
		t.Fatal(err)
	}
	if err := f.svc.repo.UpdateDramaProduction(projectID, map[string]any{"status": model.DramaStatusRunning, "stage": model.DramaStageProduce, "plan_done": true}); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.repo.UpdateDramaEpisodeUser(episodeID, map[string]any{"shot_count": 0, "stage": model.DramaEpisodeScript, "error": ""}); err != nil {
		t.Fatal(err)
	}
	episode, err := f.svc.repo.DramaEpisode(projectID, episodeID)
	if err != nil {
		t.Fatal(err)
	}
	prod, err := f.svc.repo.DramaProduction(projectID)
	if err != nil {
		t.Fatal(err)
	}
	project, err := f.svc.repo.ProjectForUser("usr-drama", projectID)
	if err != nil {
		t.Fatal(err)
	}
	payload, _ := json.Marshal(dramaRevisionPayload{Revision: episode.Revision, Story: true})
	badJob := model.DramaJob{ID: newID(), ProjectID: projectID, EpisodeID: episodeID, Kind: model.DramaJobScript, Status: model.DramaJobRunning, PayloadJSON: string(payload)}
	if err := f.fake.db.Create(&badJob).Error; err != nil {
		t.Fatal(err)
	}
	badResult, _ := json.Marshal(map[string]any{"mode": "text", "text": `{"storySegments":[{"firstShot":1,"lastShot":1,"title":"太短"},{"firstShot":2,"lastShot":2,"title":"也短"}],"shots":[{"scene":"客厅","action":"抬头","imagePrompt":"抬头"},{"scene":"客厅","action":"转身","imagePrompt":"转身"}]}`})
	badTask := &model.Task{ID: newID(), UserID: "usr-drama", Type: "canvas_text", Status: model.TaskStatusSucceeded, ResultJSON: string(badResult)}
	run := &dramaRun{s: f.svc, project: project, production: prod, settings: parseDramaSettings(prod.SettingsJSON)}
	if err := run.applyScript(&badJob, badTask); err == nil {
		t.Fatal("expected short story segment to fail initial applyScript")
	}
	if err := run.failJob(&badJob, "第 1 段太短"); err != nil {
		t.Fatal(err)
	}
	detail, err := f.svc.DramaEpisodeDetail("usr-drama", projectID, episodeID)
	if err != nil || detail.StoryboardDraft == nil || detail.StoryboardDraft.Error == "" || detail.ScriptJob == nil || detail.ScriptJob.Status != model.DramaJobFailed {
		t.Fatalf("failed non-preview story run should expose fixable draft and script error: %+v %v", detail, err)
	}
	// Branch 1: retrying text clears the stale failed draft and allows a fresh valid script to succeed even if settings changed.
	if _, err := f.svc.RetryFailedDramaEpisode("usr-drama", projectID, episodeID); err != nil {
		t.Fatal(err)
	}
	afterRetry, err := f.svc.repo.DramaEpisode(projectID, episodeID)
	if err != nil || afterRetry.StoryboardDraftJSON != "" {
		t.Fatalf("retry should clear stale failed draft: %+v %v", afterRetry, err)
	}
	// Even if a stale draft somehow existed while a fresh non-preview script runs, applyScriptShots must not treat it as draft-apply.
	if err := f.fake.db.Model(&model.DramaEpisode{}).Where("id = ?", episodeID).Update("storyboard_draft_json", `{"id":"old","snapshot":"mismatch","story":true}`).Error; err != nil {
		t.Fatal(err)
	}
	goodResult, _ := json.Marshal(map[string]any{"mode": "text", "text": `{"storySegments":[{"firstShot":1,"lastShot":2,"title":"完整剧情"}],"shots":[{"scene":"客厅","action":"抬头","imagePrompt":"抬头"},{"scene":"客厅","action":"转身","imagePrompt":"转身"}]}`})
	goodTask := &model.Task{ID: newID(), UserID: "usr-drama", Type: "canvas_text", Status: model.TaskStatusSucceeded, ResultJSON: string(goodResult)}
	goodJob := model.DramaJob{ID: newID(), ProjectID: projectID, EpisodeID: episodeID, Kind: model.DramaJobScript, Status: model.DramaJobRunning, PayloadJSON: string(payload)}
	if err := run.applyScript(&goodJob, goodTask); err != nil {
		t.Fatalf("fresh non-preview script must not fail on stale draft snapshot: %v", err)
	}
}

func TestDramaStorySegmentsFailedPreviewAndAppliedFailedDraftHideStaleScriptJob(t *testing.T) {
	f := newDramaGuideRevisionFixture(t, model.DramaGuideStory)
	projectID, episodeID := f.summary.Project.ID, f.shot.EpisodeID
	if err := f.svc.repo.UpdateDramaProduction(projectID, map[string]any{"status": model.DramaStatusRunning, "stage": model.DramaStageProduce, "plan_done": true}); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.repo.UpdateDramaEpisodeUser(episodeID, map[string]any{"shot_count": 1, "stage": model.DramaEpisodeReview}); err != nil {
		t.Fatal(err)
	}
	f.fake.fail = func(req CreateTaskRequest) bool { return req.Type == "canvas_text" }
	if _, err := f.svc.PreviewDramaEpisodeStoryboard("usr-drama", projectID, episodeID); err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, f.svc, projectID, 2)
	detail, err := f.svc.DramaEpisodeDetail("usr-drama", projectID, episodeID)
	if err != nil || detail.StoryboardPreview == nil || detail.StoryboardPreview.Status != model.DramaJobFailed || detail.ScriptJob != nil {
		t.Fatalf("failed preview job must appear only in StoryboardPreview, not ScriptJob: preview=%+v script=%+v err=%v", detail.StoryboardPreview, detail.ScriptJob, err)
	}
	// After the episode revision advances, the old failed preview job must not turn into a ghost ScriptJob error.
	if err := f.svc.repo.UpdateDramaEpisodeUser(episodeID, map[string]any{"title": "新标题"}); err != nil {
		t.Fatal(err)
	}
	detail, err = f.svc.DramaEpisodeDetail("usr-drama", projectID, episodeID)
	if err != nil || detail.StoryboardPreview != nil || detail.ScriptJob != nil {
		t.Fatalf("stale failed preview must not leak into ScriptJob after revision bump: preview=%+v script=%+v err=%v", detail.StoryboardPreview, detail.ScriptJob, err)
	}
}

func TestDramaStorySegmentsPreviewHonorsFixedSegmentModeAndFlagsStaleDraft(t *testing.T) {
	f := newDramaGuideRevisionFixture(t, model.DramaGuideStory)
	projectID, episodeID := f.summary.Project.ID, f.shot.EpisodeID
	if err := f.svc.repo.UpdateDramaProduction(projectID, map[string]any{"status": model.DramaStatusRunning, "stage": model.DramaStageProduce, "plan_done": true}); err != nil {
		t.Fatal(err)
	}
	prod, err := f.svc.repo.DramaProduction(projectID)
	if err != nil {
		t.Fatal(err)
	}
	fixed := parseDramaSettings(prod.SettingsJSON)
	fixed.Storyboard.SegmentMode, fixed.Storyboard.SegmentSeconds, fixed.Storyboard.Pacing = production.SegmentFixed, 10, production.PacingRapid
	if err := f.svc.repo.UpdateDramaEpisodeUser(episodeID, map[string]any{"shot_count": 1, "stage": model.DramaEpisodeReview, "settings_json": encodeDramaSettings(fixed)}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.PreviewDramaEpisodeStoryboard("usr-drama", projectID, episodeID); err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, f.svc, projectID, 3)
	detail, err := f.svc.DramaEpisodeDetail("usr-drama", projectID, episodeID)
	if err != nil || detail.StoryboardDraft == nil || detail.StoryboardDraft.Story {
		t.Fatalf("fixed segmentMode preview should keep Story=false: %+v %v", detail.StoryboardDraft, err)
	}
	// Modifying a shot while preview is pending marks the draft stale before user attempts to apply.
	if err := f.fake.db.Model(&model.DramaShot{}).Where("id = ?", f.shot.ID).Update("action", "已修改").Error; err != nil {
		t.Fatal(err)
	}
	staleDetail, err := f.svc.DramaEpisodeDetail("usr-drama", projectID, episodeID)
	if err != nil || staleDetail.StoryboardDraft == nil || !staleDetail.StoryboardDraft.Stale || !staleDetail.StoryboardDraft.Blocked {
		t.Fatalf("editing shot should mark pending draft stale and blocked: %+v %v", staleDetail.StoryboardDraft, err)
	}
	// Re-preview after the edit produces a fresh fixed-mode draft that applies without story index.
	if _, err := f.svc.PreviewDramaEpisodeStoryboard("usr-drama", projectID, episodeID); err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, f.svc, projectID, 3)
	freshDetail, err := f.svc.DramaEpisodeDetail("usr-drama", projectID, episodeID)
	if err != nil || freshDetail.StoryboardDraft == nil || freshDetail.StoryboardDraft.Stale || freshDetail.StoryboardDraft.Story {
		t.Fatalf("re-preview should produce a fresh fixed-mode draft: %+v %v", freshDetail.StoryboardDraft, err)
	}
	applied, err := f.svc.ApplyDramaStoryboardDraft("usr-drama", projectID, episodeID, DramaStoryboardDraftRequest{ID: freshDetail.StoryboardDraft.ID})
	if err != nil || len(applied.Shots) != 2 || applied.Shots[0].StoryIndex != 0 {
		t.Fatalf("fixed mode draft should apply without story index: %+v %v", applied.Shots, err)
	}
}

func TestDramaStorySegmentsFixedPreviewKeepsDurationWithShortVideoModel(t *testing.T) {
	f := newDramaGuideRevisionFixture(t, model.DramaGuideStory)
	projectID, episodeID := f.summary.Project.ID, f.shot.EpisodeID
	if err := f.svc.repo.UpdateDramaProduction(projectID, map[string]any{"status": model.DramaStatusRunning, "stage": model.DramaStageProduce, "plan_done": true}); err != nil {
		t.Fatal(err)
	}
	p, err := f.svc.repo.DramaProduction(projectID)
	if err != nil {
		t.Fatal(err)
	}
	settings := parseDramaSettings(p.SettingsJSON)
	settings.Storyboard.SegmentMode, settings.Storyboard.Pacing = production.SegmentFixed, production.PacingFiveSeconds
	if err := f.svc.repo.UpdateDramaEpisodeUser(episodeID, map[string]any{"shot_count": 1, "stage": model.DramaEpisodeReview, "settings_json": encodeDramaSettings(settings)}); err != nil {
		t.Fatal(err)
	}
	video := dramaVideoFixture()
	video.Duration = VideoDurationConfig{Selection: "enum", Values: []int{5}, Default: 5}
	setDramaVideoCapability(t, f.svc, f.fake, video)
	if _, err := f.svc.PreviewDramaEpisodeStoryboard("usr-drama", projectID, episodeID); err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, f.svc, projectID, 3)
	detail, err := f.svc.DramaEpisodeDetail("usr-drama", projectID, episodeID)
	if err != nil || detail.StoryboardDraft == nil || detail.StoryboardDraft.Blocked || detail.StoryboardDraft.Story ||
		len(detail.StoryboardDraft.Durations) != 2 || detail.StoryboardDraft.Durations[1] != 8000 ||
		!strings.Contains(detail.StoryboardDraft.VideoDurationWarning, "当前视频模型单次最长 5 秒") {
		t.Fatalf("preview should keep the 8s duration and warn about video model: %+v, %v", detail.StoryboardDraft, err)
	}
	applied, err := f.svc.ApplyDramaStoryboardDraft("usr-drama", projectID, episodeID, DramaStoryboardDraftRequest{ID: detail.StoryboardDraft.ID})
	if err != nil || len(applied.Shots) != 2 || applied.Shots[1].DurationMs != 8000 {
		t.Fatalf("apply should preserve the longer duration shown in preview: %+v, %v", applied.Shots, err)
	}
}

func TestDramaStorySegmentsEditAndDeleteEnforceTenSecondMinimum(t *testing.T) {
	f := newDramaGuideRevisionFixture(t, model.DramaGuideCompleted)
	projectID, episodeID := f.summary.Project.ID, f.shot.EpisodeID
	if err := f.fake.db.Model(&model.DramaShot{}).Where("id = ?", f.shot.ID).Updates(map[string]any{"duration_ms": 5000, "story_index": 1, "story_title": "追逐"}).Error; err != nil {
		t.Fatal(err)
	}
	second := model.DramaShot{ID: newID(), ProjectID: projectID, EpisodeID: episodeID, Position: 1, SegmentIndex: 0, StoryIndex: 1, StoryTitle: "追逐", DurationMs: 5000, Camera: "固定", Transition: "cut"}
	if err := f.fake.db.Create(&second).Error; err != nil {
		t.Fatal(err)
	}
	shortSec := 4.0
	if _, err := f.svc.UpdateDramaShot("usr-drama", projectID, f.shot.ID, UpdateDramaShotRequest{DurationSeconds: &shortSec}); err == nil {
		t.Fatal("UpdateDramaShot should reject shortening story segment below 10 seconds")
	}
	if err := f.svc.DeleteDramaShot("usr-drama", projectID, second.ID); err == nil {
		t.Fatal("DeleteDramaShot should reject dropping story segment below 10 seconds")
	}
}

func TestDramaStorySegmentsChapterSourceEditInvalidatesPendingDraft(t *testing.T) {
	f := newDramaGuideRevisionFixture(t, model.DramaGuideStory)
	projectID, episodeID := f.summary.Project.ID, f.shot.EpisodeID
	if err := f.svc.repo.UpdateDramaProduction(projectID, map[string]any{"status": model.DramaStatusRunning, "stage": model.DramaStageProduce, "plan_done": true}); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.repo.UpdateDramaEpisodeUser(episodeID, map[string]any{"shot_count": 1, "stage": model.DramaEpisodeReview}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.PreviewDramaEpisodeStoryboard("usr-drama", projectID, episodeID); err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, f.svc, projectID, 3)
	detail, err := f.svc.DramaEpisodeDetail("usr-drama", projectID, episodeID)
	if err != nil || detail.StoryboardDraft == nil || detail.StoryboardDraft.Stale {
		t.Fatalf("expected fresh draft before chapter edit: %+v %v", detail.StoryboardDraft, err)
	}
	draftID := detail.StoryboardDraft.ID
	groups := detail.StoryboardDraft.Groups
	episode, err := f.svc.repo.DramaEpisode(projectID, episodeID)
	if err != nil {
		t.Fatal(err)
	}
	chapterIDs := decodeStringList(episode.ChapterIDsJSON)
	if len(chapterIDs) == 0 {
		t.Fatal("fixture episode has no chapter")
	}
	updatedText := "她把信烧了，转身离开大厅。"
	prod, err := f.svc.repo.DramaProduction(projectID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.UpdateDramaChapter("usr-drama", projectID, chapterIDs[0], UpdateDramaChapterRequest{Text: &updatedText, ExpectedRevision: &prod.Revision}); err != nil {
		t.Fatal(err)
	}
	stale, err := f.svc.DramaEpisodeDetail("usr-drama", projectID, episodeID)
	if err != nil || stale.StoryboardDraft == nil || !stale.StoryboardDraft.Stale || !stale.StoryboardDraft.Blocked {
		t.Fatalf("editing chapter source text must mark draft stale and blocked: %+v %v", stale.StoryboardDraft, err)
	}
	if _, err := f.svc.ApplyDramaStoryboardDraft("usr-drama", projectID, episodeID, DramaStoryboardDraftRequest{ID: draftID, Groups: groups}); !isAppErrorStatus(err, 409) {
		t.Fatalf("applying stale draft after chapter edit must fail with 409, got %v", err)
	}
}

func prepareFirstDramaStoryboard(t *testing.T, source string) dramaGuideRevisionFixture {
	t.Helper()
	f := newDramaGuideRevisionFixture(t, model.DramaGuideStory)
	projectID, episodeID := f.summary.Project.ID, f.shot.EpisodeID
	for _, row := range []any{&model.DramaShot{}, &model.DramaSegment{}} {
		if err := f.fake.db.Where("episode_id = ?", episodeID).Delete(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := f.svc.repo.UpdateDramaProduction(projectID, map[string]any{"status": model.DramaStatusRunning, "stage": model.DramaStageProduce, "plan_done": true}); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.repo.UpdateDramaEpisodeUser(episodeID, map[string]any{"shot_count": 0, "stage": model.DramaEpisodeDraft, "source_format": production.SourceNovel}); err != nil {
		t.Fatal(err)
	}
	p, err := f.svc.repo.DramaProduction(projectID)
	if err != nil {
		t.Fatal(err)
	}
	chapters, err := f.svc.repo.DramaChapters(projectID)
	if err != nil || len(chapters) != 1 {
		t.Fatalf("fixture chapters: %+v %v", chapters, err)
	}
	if _, err := f.svc.UpdateDramaChapter("usr-drama", projectID, chapters[0].ID, UpdateDramaChapterRequest{Text: &source, ExpectedRevision: &p.Revision}); err != nil {
		t.Fatal(err)
	}
	return f
}

func compileFirstDramaStoryboard(t *testing.T, source string) (dramaGuideRevisionFixture, DramaEpisodeDetail) {
	t.Helper()
	f := prepareFirstDramaStoryboard(t, source)
	projectID, episodeID := f.summary.Project.ID, f.shot.EpisodeID
	if _, err := f.svc.EnsureDramaEpisodeStoryboard("usr-drama", projectID, episodeID); err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, f.svc, projectID, 8)
	detail, err := f.svc.DramaEpisodeDetail("usr-drama", projectID, episodeID)
	if err != nil {
		t.Fatal(err)
	}
	return f, detail
}

func seedLegacyDramaStoryboardDraft(t *testing.T, source, failure string) (dramaGuideRevisionFixture, DramaEpisodeDetail) {
	t.Helper()
	f := prepareFirstDramaStoryboard(t, source)
	shots := []production.ScriptShot{{Scene: "大厅", Action: "抬头", DurationSeconds: 5}, {Scene: "大厅", Action: "转身", DurationSeconds: 5}}
	groups := []production.StorySegment{{FirstShot: 1, LastShot: 2, Title: "屋内对话"}}
	text, err := json.Marshal(map[string]any{"shots": shots, "storySegments": groups})
	if err != nil {
		t.Fatal(err)
	}
	episode, task, job := seedDramaScriptRetry(t, f, string(text), failure)
	payload := dramaRevisionPayload{Revision: episode.Revision, Story: true}
	encodedPayload, _ := json.Marshal(payload)
	job.PayloadJSON = string(encodedPayload)
	if err := job.MarkResultUnusable(task.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.repo.SaveDramaJob(&job); err != nil {
		t.Fatal(err)
	}
	snapshot, err := dramaStoryboardSnapshot(f.svc.repo, &episode)
	if err != nil {
		t.Fatal(err)
	}
	draft := dramaStoryboardDraft{ID: job.ID, Shots: shots, Groups: groups, Story: true, OriginalShotCount: len(shots), Revision: episode.Revision, Snapshot: snapshot}
	run := &dramaRun{s: f.svc}
	if err := run.saveStoryboardDraft(&episode, draft); err != nil {
		t.Fatal(err)
	}
	detail, err := f.svc.DramaEpisodeDetail(task.UserID, episode.ProjectID, episode.ID)
	if err != nil {
		t.Fatal(err)
	}
	return f, detail
}

func TestDramaTextRetryResumesPausedLegacyMissingDialogueDraft(t *testing.T) {
	for _, test := range []struct {
		name  string
		retry func(*Service, string, string, string) (map[string]any, error)
	}{
		{"episode", (*Service).RetryFailedDramaEpisode},
		{"project", func(s *Service, userID, projectID, _ string) (map[string]any, error) {
			return s.RetryDramaProjectText(userID, projectID)
		}},
	} {
		t.Run(test.name, func(t *testing.T) {
			const userID = "usr-drama"
			f, failed := seedLegacyDramaStoryboardDraft(t, "她说：「请把最后一封信交给我。」", "新稿遗漏 1 句原文台词")
			projectID, episodeID := failed.Episode.ProjectID, failed.Episode.ID
			if _, err := f.svc.SetDramaRunning(userID, projectID, false); err != nil {
				t.Fatal(err)
			}
			if production, err := f.svc.repo.DramaProduction(projectID); err != nil || production.Status != model.DramaStatusPaused {
				t.Fatalf("expected a paused production: %+v %v", production, err)
			}
			if result, err := test.retry(f.svc, userID, projectID, episodeID); err != nil || result["jobs"] != 1 {
				t.Fatalf("the existing draft should count as a recovery: %+v %v", result, err)
			}
			runDramaTicks(t, f.svc, projectID, 8)
			compiled, err := f.svc.DramaEpisodeDetail(userID, projectID, episodeID)
			if err != nil || len(compiled.Shots) != 2 || compiled.Shots[0].Action != "抬头" || len(compiled.Segments) != 1 ||
				compiled.Segments[0].PromptStatus != model.DramaMediaReady || compiled.Episode.Error != "" || compiled.StoryboardDraft != nil ||
				compiled.DialogueCheck == nil || compiled.DialogueCheck.MissingCount != 1 || f.fake.byKind["script"] != 0 {
				t.Fatalf("retry should publish the draft and continue prompts without regenerating the script: %+v %v", compiled, err)
			}
			if result, err := test.retry(f.svc, userID, projectID, episodeID); err != nil || result["jobs"] != 0 {
				t.Fatalf("recovered draft should no longer be pending: %+v %v", result, err)
			}
		})
	}
}

func TestDramaStorySegmentsFirstCompilationIgnoresSignText(t *testing.T) {
	_, detail := compileFirstDramaStoryboard(t, "匾额上刻着「太平客栈」四个字。院子里一片寂静，没有人说话。")
	if len(detail.Shots) != 2 || len(detail.Segments) == 0 || detail.StoryboardDraft != nil || detail.Episode.Error != "" {
		t.Fatalf("on-screen text must not block first compilation: %+v", detail)
	}
}

func TestDramaStoryboardDialoguePlanUsesOnlyExclusiveChapterText(t *testing.T) {
	const spoken = "没事了，睡吧。"
	const sign = "请保持安静"
	for _, name := range []string{"exclusive", "shared"} {
		t.Run(name, func(t *testing.T) {
			shared := name == "shared"
			f := newDramaGuideRevisionFixture(t, model.DramaGuideStory)
			projectID, episodeID := f.summary.Project.ID, f.shot.EpisodeID
			episode, err := f.svc.repo.DramaEpisode(projectID, episodeID)
			if err != nil {
				t.Fatal(err)
			}
			ids := decodeStringList(episode.ChapterIDsJSON)
			if err := f.fake.db.Model(&model.ProjectUnit{}).Where("id = ?", ids[0]).Update("source_text", "门牌上写着「"+sign+"」。\n秦子文："+spoken).Error; err != nil {
				t.Fatal(err)
			}
			if shared {
				other := model.DramaEpisode{ID: newID(), ProjectID: projectID, Number: 2, Stage: model.DramaEpisodeDraft, ChapterIDsJSON: episode.ChapterIDsJSON}
				if err := f.fake.db.Create(&other).Error; err != nil {
					t.Fatal(err)
				}
			}
			if err := f.svc.repo.UpdateDramaEpisodeUser(episodeID, map[string]any{"source_format": production.SourceScript, "stage": model.DramaEpisodeReview, "shot_count": 1}); err != nil {
				t.Fatal(err)
			}
			if err := f.svc.repo.UpdateDramaProduction(projectID, map[string]any{"status": model.DramaStatusRunning, "stage": model.DramaStageProduce, "plan_done": true}); err != nil {
				t.Fatal(err)
			}
			if _, err := f.svc.PreviewDramaEpisodeStoryboard("usr-drama", projectID, episodeID); err != nil {
				t.Fatal(err)
			}
			runDramaTicks(t, f.svc, projectID, 3)
			var instructions, source string
			for _, request := range f.fake.requests {
				before, after, found := strings.Cut(request.Prompt, "【对应原文】\n")
				if found {
					instructions, source = before, after
				}
			}
			if instructions == "" || strings.Contains(instructions, sign) || !strings.Contains(source, sign) ||
				strings.Contains(source, "〔台词1〕秦子文："+spoken) == shared || strings.Contains(source, "〔台词2〕") || strings.Count(source, spoken) != 1 {
				t.Fatalf("shared=%t: incorrect dialogue plan in the actual generation request", shared)
			}
			detail, err := f.svc.DramaEpisodeDetail("usr-drama", projectID, episodeID)
			if err != nil || detail.StoryboardDraft == nil {
				t.Fatalf("shared=%t: missing preview: %v", shared, err)
			}
			check := detail.StoryboardDraft.DialogueCheck
			if shared && check != nil || !shared && (check == nil || check.MissingCount != 1 || len(check.Missing) != 1 || check.Missing[0] != spoken) {
				t.Fatalf("shared=%t: draft dialogue check differs from the generation plan: %+v", shared, check)
			}
		})
	}
}

func TestDramaStorySegmentsRetriesLongDialogueOnce(t *testing.T) {
	for _, name := range []string{"valid retry", "overlong retry", "failed retry", "failed retry with very long dialogue", "submission rejected", "omitted dialogue", "invalid story boundary"} {
		t.Run(name, func(t *testing.T) {
			line := strings.Repeat("话", 91)
			wantFallbackDuration := int64(20522)
			if name == "failed retry with very long dialogue" {
				line = strings.Repeat("话", dramaMaxDialogueRunes) + "尾"
				wantFallbackDuration = production.MaxStoryboardShotSeconds * 1000
			}
			group := production.StorySegment{FirstShot: 1, LastShot: 1, Title: "屋内对话"}
			if name == "invalid story boundary" {
				group.FirstShot, group.LastShot = 2, 2
			}
			text, _ := json.Marshal(map[string]any{
				"shots":         []production.ScriptShot{{Scene: "屋内", Speaker: "旁白", Dialogue: line, DurationSeconds: 10}, {Scene: "屋内", Action: "转身", DurationSeconds: 5}},
				"storySegments": []production.StorySegment{group},
			})
			f := newDramaGuideRevisionFixture(t, model.DramaGuideStory)
			episode, firstTask, job := seedDramaScriptRetry(t, f, string(text), "")
			chapterIDs := decodeStringList(episode.ChapterIDsJSON)
			if len(chapterIDs) != 1 {
				t.Fatalf("expected one source chapter, got %v", chapterIDs)
			}
			const omittedLine = "请帮我关上这扇门。"
			source := "她说：「" + line + "」"
			if name == "omitted dialogue" {
				source += " 他回答：「" + omittedLine + "」"
			}
			if err := f.fake.db.Model(&model.ProjectUnit{}).Where("id = ?", chapterIDs[0]).Update("source_text", source).Error; err != nil {
				t.Fatal(err)
			}
			p, err := f.svc.repo.DramaProduction(episode.ProjectID)
			if err != nil {
				t.Fatal(err)
			}
			settings := dramaEpisodeSettings(parseDramaSettings(p.SettingsJSON), episode)
			settings.Storyboard.ShotCountMode, settings.Storyboard.TargetShotCount = production.ShotCountFixed, 2
			if err := f.svc.repo.UpdateDramaEpisodeUser(episode.ID, map[string]any{"settings_json": encodeDramaSettings(settings)}); err != nil {
				t.Fatal(err)
			}
			updated, err := f.svc.repo.DramaEpisode(episode.ProjectID, episode.ID)
			if err != nil {
				t.Fatal(err)
			}
			payload, _ := json.Marshal(dramaRevisionPayload{Revision: updated.Revision, Story: true})
			job.Status, job.PayloadJSON = model.DramaJobRunning, string(payload)
			if err := f.svc.repo.SaveDramaJob(&job); err != nil {
				t.Fatal(err)
			}
			var calls int
			f.svc.dramaTaskHook = func(_ string, request CreateTaskRequest, _ *renderProject) (*model.Task, error) {
				calls++
				if !strings.Contains(request.Prompt, line) || strings.Contains(request.Prompt, "转身") {
					t.Fatalf("retry should only include the overlong shot: %s", request.Prompt)
				}
				if name == "submission rejected" {
					return nil, errors.New("model is unavailable")
				}
				parts := []production.ScriptShot{}
				for _, count := range []int{23, 23, 23, 22} {
					parts = append(parts, production.ScriptShot{Speaker: "旁白", Dialogue: strings.Repeat("话", count), Action: "说话", DurationSeconds: 6})
				}
				if name == "overlong retry" {
					parts[0].DurationSeconds = 11
				}
				response, _ := json.Marshal(map[string]any{"replacements": []any{map[string]any{"shotNumber": 1, "shots": parts}}})
				result, _ := json.Marshal(map[string]string{"text": string(response)})
				retry := &model.Task{ID: newID(), ProjectID: episode.ProjectID, UserID: firstTask.UserID, Status: model.TaskStatusSucceeded, ResultJSON: string(result)}
				if name == "failed retry" || name == "failed retry with very long dialogue" {
					retry.Status, retry.Error = model.TaskStatusFailed, "upstream failed"
				}
				return retry, f.fake.db.Create(retry).Error
			}
			run := &dramaRun{s: f.svc, project: &f.summary.Project, production: p, settings: parseDramaSettings(p.SettingsJSON)}
			if err := run.syncRunningJob(&job); err != nil {
				t.Fatal(err)
			}
			if name == "invalid story boundary" {
				detail, err := f.svc.DramaEpisodeDetail(firstTask.UserID, episode.ProjectID, episode.ID)
				if err != nil || calls != 0 || job.Status != model.DramaJobFailed || detail.StoryboardDraft == nil ||
					!strings.Contains(detail.StoryboardDraft.Error, "请从第 1 镜开始") {
					t.Fatalf("invalid boundary must keep the draft without dispatching: status=%s, draft=%+v, calls=%d, error=%v", job.Status, detail.StoryboardDraft, calls, err)
				}
				return
			}
			if name != "submission rejected" {
				if err := f.fake.db.First(&job, "id = ?", job.ID).Error; err != nil {
					t.Fatal(err)
				}
				if job.Status != model.DramaJobRunning || dramaScriptRetrySource(&job) != firstTask.ID || job.TaskID == firstTask.ID {
					t.Fatalf("retry must retain its original task across scheduler runs: %+v", job)
				}
				if err := run.syncRunningJob(&job); err != nil {
					t.Fatal(err)
				}
			}
			shots, err := f.svc.repo.DramaShots(episode.ID)
			if err != nil || job.Status != model.DramaJobSucceeded || calls != 1 {
				t.Fatalf("the storyboard must complete after one retry: %+v, %d submissions, %v", job, calls, err)
			}
			if name == "valid retry" || name == "omitted dialogue" {
				if len(shots) != 5 {
					t.Fatalf("expected four dialogue shots and one action shot: %+v", shots)
				}
				var dialogue strings.Builder
				for _, shot := range shots {
					if shot.StoryIndex != 1 || shot.DurationMs < 5000 || shot.DurationMs > 10000 {
						t.Fatalf("invalid replacement shot: %+v", shot)
					}
					dialogue.WriteString(shot.Dialogue)
				}
				if dialogue.String() != line {
					t.Fatal("replacement lost original dialogue")
				}
				if name == "omitted dialogue" {
					detail, err := f.svc.DramaEpisodeDetail(firstTask.UserID, episode.ProjectID, episode.ID)
					if err != nil || detail.DialogueCheck == nil || detail.DialogueCheck.MissingCount != 1 ||
						detail.DialogueCheck.Missing[0] != omittedLine || detail.StoryboardDraft != nil || detail.Episode.Error != "" {
						t.Fatalf("omission must remain visible after compiling: %+v, %v", detail, err)
					}
				}
			} else if len(shots) != 2 || shots[0].Dialogue != line || shots[0].DurationMs != wantFallbackDuration {
				t.Fatalf("failed retry must preserve original shot and spoken duration: %+v", shots)
			}
			if shots[len(shots)-1].StoryIndex != 1 {
				t.Fatalf("the final action shot must be grouped after the retry: %+v", shots)
			}
		})
	}
}

func TestDramaStorySegmentsCompletesTailOfStoredDraft(t *testing.T) {
	const tailError = "第 3 镜起的分镜尚未划入剧情段"
	f, detail := seedLegacyDramaStoryboardDraft(t, "她说：「请把最后一封信交给我。」", tailError)
	projectID, episodeID := f.summary.Project.ID, f.shot.EpisodeID
	if detail.StoryboardDraft == nil {
		t.Fatal("expected a stored draft")
	}
	episode, err := f.svc.repo.DramaEpisode(projectID, episodeID)
	if err != nil {
		t.Fatal(err)
	}
	var stored dramaStoryboardDraft
	if err := json.Unmarshal([]byte(episode.StoryboardDraftJSON), &stored); err != nil {
		t.Fatal(err)
	}
	stored.OriginalShotCount = 3
	stored.Shots = append(stored.Shots, production.ScriptShot{Scene: stored.Shots[1].Scene, Action: "关门", DurationSeconds: 5})
	encoded, err := json.Marshal(stored)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.fake.db.Model(&model.DramaEpisode{}).Where("id = ?", episodeID).Updates(map[string]any{
		"storyboard_draft_json": string(encoded),
		"error":                 tailError,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := f.fake.db.Model(&model.DramaJob{}).Where("id = ?", stored.ID).Update("error", tailError).Error; err != nil {
		t.Fatal(err)
	}
	preview, err := f.svc.DramaEpisodeDetail("usr-drama", projectID, episodeID)
	if err != nil || preview.StoryboardDraft == nil || !preview.StoryboardDraft.TailCompleted || len(preview.StoryboardDraft.Groups) != 1 || preview.StoryboardDraft.Groups[0].LastShot != 3 {
		t.Fatalf("preview must group the third shot: %+v, %v", preview.StoryboardDraft, err)
	}
	if result, err := f.svc.RetryFailedDramaEpisode("usr-drama", projectID, episodeID); err != nil || result["jobs"] != 0 {
		t.Fatalf("episode retry must keep the recoverable draft: %+v, %v", result, err)
	}
	if result, err := f.svc.RetryDramaProjectText("usr-drama", projectID); err != nil || result["jobs"] != 0 {
		t.Fatalf("project text retry must keep the recoverable draft: %+v, %v", result, err)
	}
	if _, err := f.svc.RetryFailedDrama("usr-drama", projectID); err != nil {
		t.Fatal(err)
	}
	afterRetry, err := f.svc.repo.DramaEpisode(projectID, episodeID)
	if err != nil || afterRetry.StoryboardDraftJSON != string(encoded) {
		t.Fatalf("ordinary retries must retain the original paid draft: %+v, %v", afterRetry, err)
	}
	request := DramaStoryboardDraftRequest{ID: stored.ID, Groups: stored.Groups}
	if _, err := f.svc.ApplyDramaStoryboardDraft("usr-drama", projectID, episodeID, request); !isAppErrorStatus(err, 400) {
		t.Fatalf("an explicit grouping with an uncovered tail must still be rejected: %v", err)
	}
	request.Groups = nil
	applied, err := f.svc.ApplyDramaStoryboardDraft("usr-drama", projectID, episodeID, request)
	if err != nil || len(applied.Shots) != 3 || applied.Shots[2].StoryIndex != 1 || applied.Shots[2].Action != "关门" {
		t.Fatalf("expected the repaired draft to be applied: %+v, %v", applied.Shots, err)
	}
}

func TestDramaStorySegmentsFirstCompilationKeepsGroupsWhenLastShotExceedsTotal(t *testing.T) {
	const shotCount, split = 41, 16
	shots := make([]production.ScriptShot, shotCount)
	for i := range shots {
		shots[i] = production.ScriptShot{Scene: "原场景", Action: "在大厅调查", DurationSeconds: 5}
	}
	shots[shotCount-1].Action = "关门离开"
	groups := []production.StorySegment{
		{FirstShot: 1, LastShot: split, Title: "走访现场"},
		{FirstShot: split + 1, LastShot: 44, Title: "寻找线索"},
	}
	text, err := json.Marshal(map[string]any{"shots": shots, "storySegments": groups})
	if err != nil {
		t.Fatal(err)
	}
	f := prepareFirstDramaStoryboard(t, "她在大厅调查，找到线索后关门离开。")
	episode, task, job := seedDramaScriptRetry(t, f, string(text), "")
	payload, _ := json.Marshal(dramaRevisionPayload{Revision: episode.Revision, Story: true})
	job.Status, job.PayloadJSON = model.DramaJobRunning, string(payload)
	if err := f.svc.repo.SaveDramaJob(&job); err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, f.svc, episode.ProjectID, 1)
	detail, err := f.svc.DramaEpisodeDetail(task.UserID, episode.ProjectID, episode.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(detail.Shots) != shotCount || len(detail.Segments) != len(groups) || detail.StoryboardDraft != nil || detail.Episode.Error != "" {
		t.Fatalf("expected %d shots in %d segments and no draft, got %d shots, %d segments, draft present %t, episode error %q",
			shotCount, len(groups), len(detail.Shots), len(detail.Segments), detail.StoryboardDraft != nil, detail.Episode.Error)
	}
	for i, shot := range detail.Shots {
		group := 0
		if i >= split {
			group = 1
		}
		if shot.StoryIndex != group+1 || shot.StoryTitle != groups[group].Title || shot.Action != shots[i].Action {
			t.Fatalf("shot %d changed content or grouping: %+v", i+1, shot)
		}
	}
}

func TestDramaStorySegmentsFirstCompilationDoesNotWaitForOmittedDialogue(t *testing.T) {
	f, detail := compileFirstDramaStoryboard(t, "她说：「请把最后一封信交给我。」")
	if len(detail.Shots) != 2 || len(detail.Segments) != 1 || detail.Segments[0].PromptStatus != model.DramaMediaReady ||
		detail.StoryboardDraft != nil || detail.Episode.Error != "" ||
		detail.DialogueCheck == nil || detail.DialogueCheck.MissingCount != 1 || f.fake.byKind["script"] != 1 {
		t.Fatalf("first compilation should publish shots, segments and an omission notice: %+v", detail)
	}
}

func TestDramaStorySegmentsRecoveredDraftUsesFiveToTenSecondShots(t *testing.T) {
	line := strings.Repeat("话", 26)
	f, detail := seedLegacyDramaStoryboardDraft(t, "她说：「"+line+"」", "旧版台词时长错误")
	projectID, episodeID := f.summary.Project.ID, f.shot.EpisodeID
	episode, err := f.svc.repo.DramaEpisode(projectID, episodeID)
	if err != nil {
		t.Fatal(err)
	}
	var stored dramaStoryboardDraft
	if err := json.Unmarshal([]byte(episode.StoryboardDraftJSON), &stored); err != nil {
		t.Fatal(err)
	}
	if len(stored.Shots) != 2 || len(detail.Shots) != 0 {
		t.Fatalf("fixture must have two draft shots and no applied shots: %+v", detail)
	}
	setDialogue := func(dialogue, episodeError string) {
		t.Helper()
		stored.Shots[0].Dialogue = dialogue
		stored.Shots[0].DurationSeconds = 5
		encoded, err := json.Marshal(stored)
		if err != nil {
			t.Fatal(err)
		}
		if err := f.fake.db.Model(&model.DramaEpisode{}).Where("id = ?", episodeID).Updates(map[string]any{
			"storyboard_draft_json": string(encoded),
			"error":                 episodeError,
		}).Error; err != nil {
			t.Fatal(err)
		}
	}
	req := DramaStoryboardDraftRequest{ID: stored.ID}
	setDialogue(strings.Repeat("话", 91), "第 1 镜台词约需 20.522 秒，超过单镜 10 秒上限，请在原文停顿处拆到连续镜头")
	longDraft, err := f.svc.DramaEpisodeDetail("usr-drama", projectID, episodeID)
	if err != nil || longDraft.StoryboardDraft == nil || longDraft.StoryboardDraft.Blocked || longDraft.StoryboardDraft.Error != "" || longDraft.StoryboardDraft.Durations[0] != 20522 {
		t.Fatalf("the old draft should allow preview with its actual long duration: %+v %v", longDraft.StoryboardDraft, err)
	}
	if result, err := f.svc.RetryFailedDramaEpisode("usr-drama", projectID, episodeID); err != nil || result["jobs"] != 0 {
		t.Fatalf("single-episode retry must preserve the repaired draft: %+v %v", result, err)
	}
	legacyError := "第 1 镜台词约需 6.1 秒，请在原文停顿处拆到连续镜头"
	setDialogue(strings.Repeat("另", 26), legacyError)
	missingLine, err := f.svc.DramaEpisodeDetail("usr-drama", projectID, episodeID)
	if err != nil || missingLine.StoryboardDraft == nil || !missingLine.StoryboardDraft.Recovered ||
		missingLine.StoryboardDraft.Blocked || missingLine.StoryboardDraft.Error != "" ||
		missingLine.StoryboardDraft.DialogueCheck == nil || missingLine.StoryboardDraft.DialogueCheck.MissingCount != 1 {
		t.Fatalf("recovered draft must report the missing dialogue: %+v %v", missingLine.StoryboardDraft, err)
	}
	setDialogue(line, legacyError)
	preview, err := f.svc.DramaEpisodeDetail("usr-drama", projectID, episodeID)
	if err != nil || preview.StoryboardDraft == nil || preview.StoryboardDraft.Blocked || preview.StoryboardDraft.Error != "" || !preview.StoryboardDraft.Recovered || preview.StoryboardDraft.TailCompleted {
		t.Fatalf("existing draft should be applicable and marked recovered without fake tailCompleted: %+v %v", preview.StoryboardDraft, err)
	}
	want := preview.StoryboardDraft.Durations[0]
	if want <= 5000 || want >= 10000 {
		t.Fatalf("preview should extend the shot to fit the dialogue, got %d ms", want)
	}
	if result, err := f.svc.RetryFailedDramaEpisode("usr-drama", projectID, episodeID); err != nil || result["jobs"] != 0 {
		t.Fatalf("single-episode retry must preserve the usable draft: %+v %v", result, err)
	}
	otherEpisode := model.DramaEpisode{ID: newID(), ProjectID: projectID, Number: 2, Stage: model.DramaEpisodeScript, Revision: 1, Error: "模型没有返回可解析的 JSON"}
	otherJob := model.DramaJob{ID: newID(), ProjectID: projectID, EpisodeID: otherEpisode.ID, Kind: model.DramaJobScript, Status: model.DramaJobFailed, PayloadJSON: encodeDramaRevision(otherEpisode.Revision), Error: otherEpisode.Error}
	for _, row := range []any{&otherEpisode, &otherJob} {
		if err := f.fake.db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	if result, err := f.svc.RetryDramaProjectText("usr-drama", projectID); err != nil || result["jobs"] != 1 {
		t.Fatalf("project retry should only retry the other episode: %+v %v", result, err)
	}
	if _, err := f.svc.RetryFailedDrama("usr-drama", projectID); err != nil {
		t.Fatal(err)
	}
	current, err := f.svc.repo.DramaEpisode(projectID, episodeID)
	if err != nil || current.StoryboardDraftJSON == "" || current.Error == "" {
		t.Fatalf("all retry entry points must preserve the original draft and error until apply: %+v %v", current, err)
	}
	applied, err := f.svc.ApplyDramaStoryboardDraft("usr-drama", projectID, episodeID, req)
	if err != nil || len(applied.Shots) != 2 || applied.Shots[0].DurationMs != want ||
		applied.Shots[0].Dialogue != line || applied.StoryboardDraft != nil || applied.Episode.Error != "" {
		t.Fatalf("apply should keep the full dialogue and clear the previous episode error: %+v %v", applied, err)
	}
}

func TestDramaStorySegmentsDraftReportsMissingDialogueWithoutBlockingApply(t *testing.T) {
	f := newDramaGuideRevisionFixture(t, model.DramaGuideStory)
	projectID, episodeID := f.summary.Project.ID, f.shot.EpisodeID
	if err := f.svc.repo.UpdateDramaProduction(projectID, map[string]any{"status": model.DramaStatusRunning, "stage": model.DramaStageProduce, "plan_done": true}); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.repo.UpdateDramaEpisodeUser(episodeID, map[string]any{"shot_count": 1, "stage": model.DramaEpisodeReview}); err != nil {
		t.Fatal(err)
	}
	episode, err := f.svc.repo.DramaEpisode(projectID, episodeID)
	if err != nil {
		t.Fatal(err)
	}
	chapterIDs := decodeStringList(episode.ChapterIDsJSON)
	sourceWithLine := "林雪盯着信封说：「请把最后一封信交给我。」"
	prod, err := f.svc.repo.DramaProduction(projectID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.UpdateDramaChapter("usr-drama", projectID, chapterIDs[0], UpdateDramaChapterRequest{Text: &sourceWithLine, ExpectedRevision: &prod.Revision}); err != nil {
		t.Fatal(err)
	}
	// Preview generates 2 shots without that line.
	if _, err := f.svc.PreviewDramaEpisodeStoryboard("usr-drama", projectID, episodeID); err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, f.svc, projectID, 3)
	detail, err := f.svc.DramaEpisodeDetail("usr-drama", projectID, episodeID)
	if err != nil || detail.StoryboardDraft == nil || detail.StoryboardDraft.DialogueCheck == nil || detail.StoryboardDraft.DialogueCheck.MissingCount != 1 {
		t.Fatalf("draft preview must surface missing source dialogue: %+v %v", detail.StoryboardDraft, err)
	}
	if len(detail.StoryboardDraft.DialogueCheck.Missing) != 1 || detail.StoryboardDraft.DialogueCheck.Missing[0] != "请把最后一封信交给我。" {
		t.Fatalf("missing line mismatch: %+v", detail.StoryboardDraft.DialogueCheck.Missing)
	}
	req := DramaStoryboardDraftRequest{ID: detail.StoryboardDraft.ID, Groups: detail.StoryboardDraft.Groups}
	if detail.StoryboardDraft.Error != "" || len(detail.Shots) != 1 || detail.Shots[0].ID != f.shot.ID {
		t.Fatalf("preview must keep the previous shots visible until applied: %+v", detail)
	}
	// Split long sentence across consecutive shots passes dialogue check with zero missing lines.
	var stored dramaStoryboardDraft
	ep, _ := f.svc.repo.DramaEpisode(projectID, episodeID)
	if err := json.Unmarshal([]byte(ep.StoryboardDraftJSON), &stored); err != nil {
		t.Fatal(err)
	}
	stored.Shots[0].Dialogue = "请把最后一封信"
	stored.Shots[1].Dialogue = "交给我。"
	encodedSplit, _ := json.Marshal(stored)
	if err := f.fake.db.Model(&model.DramaEpisode{}).Where("id = ?", episodeID).Update("storyboard_draft_json", string(encodedSplit)).Error; err != nil {
		t.Fatal(err)
	}
	splitDetail, err := f.svc.DramaEpisodeDetail("usr-drama", projectID, episodeID)
	if err != nil || splitDetail.StoryboardDraft == nil || splitDetail.StoryboardDraft.DialogueCheck == nil || splitDetail.StoryboardDraft.DialogueCheck.MissingCount != 0 {
		t.Fatalf("split dialogue across consecutive shots should pass: %+v %v", splitDetail.StoryboardDraft, err)
	}
	// Restore the omission and apply without an additional confirmation.
	stored.Shots[0].Dialogue = ""
	stored.Shots[1].Dialogue = ""
	encodedMissing, _ := json.Marshal(stored)
	if err := f.fake.db.Model(&model.DramaEpisode{}).Where("id = ?", episodeID).Update("storyboard_draft_json", string(encodedMissing)).Error; err != nil {
		t.Fatal(err)
	}
	applied, err := f.svc.ApplyDramaStoryboardDraft("usr-drama", projectID, episodeID, req)
	if err != nil || len(applied.Shots) != 2 || applied.DialogueCheck == nil || applied.DialogueCheck.MissingCount != 1 || applied.Episode.Error != "" {
		t.Fatalf("an omitted line should stay editable after apply: %+v %v", applied, err)
	}
}

func TestDramaStorySegmentsInsertAndLongSegmentIgnoreVideoModelMaxAndRetireSegmentVideo(t *testing.T) {
	f := newDramaGuideRevisionFixture(t, model.DramaGuideCompleted)
	projectID, episodeID := f.summary.Project.ID, f.shot.EpisodeID
	// Configure video model with 10s max duration.
	video := dramaVideoFixture()
	video.Duration.Values, video.Duration.Default = []int{5, 10}, 5
	setDramaVideoCapability(t, f.svc, f.fake, video)
	if err := f.fake.db.Model(&model.DramaShot{}).Where("id = ?", f.shot.ID).Updates(map[string]any{"duration_ms": 5000, "story_index": 1, "story_title": "对峙"}).Error; err != nil {
		t.Fatal(err)
	}
	second := model.DramaShot{ID: newID(), ProjectID: projectID, EpisodeID: episodeID, Position: 1, SegmentIndex: 0, StoryIndex: 1, StoryTitle: "对峙", DurationMs: 5000, Camera: "固定", Transition: "cut"}
	if err := f.fake.db.Create(&second).Error; err != nil {
		t.Fatal(err)
	}
	// Inserting a 3rd 5s shot into a 10s story segment must succeed (segment becomes 15s, exceeding 10s model max).
	inserted, err := f.svc.InsertDramaShot("usr-drama", projectID, second.ID, InsertDramaShotRequest{Position: "after"})
	if err != nil || inserted.SegmentIndex != 0 || inserted.StoryIndex != 1 {
		t.Fatalf("inserting 3rd shot into 10s story segment should succeed: %+v %v", inserted, err)
	}
	detail, err := f.svc.DramaEpisodeDetail("usr-drama", projectID, episodeID)
	if err != nil || len(detail.Shots) != 3 || len(detail.Segments) != 1 || detail.Segments[0].DurationMs != 15000 {
		t.Fatalf("expected single 15s story segment with 3 shots: %+v %v", detail.Segments, err)
	}
	if detail.Segments[0].Request.Warning != "" {
		t.Fatalf("over-10s story segment must not emit duration limit warning: %+v", detail.Segments[0].Request)
	}
	if detail.ShotComposition == nil || detail.ShotComposition.Total != 3 || detail.ShotComposition.Ready != 0 {
		t.Fatalf("new episode without legacy segment video must default to shot composition: %+v", detail.ShotComposition)
	}
	// All segment video generation entrypoints must be rejected.
	if _, err := f.svc.GenerateDramaSegments("usr-drama", projectID, episodeID, GenerateDramaSegmentsRequest{Segments: []int{0}}); !isAppErrorStatus(err, 400) {
		t.Fatalf("GenerateDramaSegments must reject: %v", err)
	}
	if _, err := f.svc.PreflightDramaStudioAction("usr-drama", projectID, DramaStudioActionRequest{Action: "segment_video", TargetID: detail.Segments[0].ID}); !isAppErrorStatus(err, 400) {
		t.Fatalf("studio segment_video preflight must reject: %v", err)
	}
	if _, err := f.svc.PreflightDramaStudioBatch("usr-drama", projectID, DramaStudioBatchRequest{Action: "segment_video", TargetIDs: []string{detail.Segments[0].ID}}); !isAppErrorStatus(err, 400) {
		t.Fatalf("batch segment_video preflight must reject: %v", err)
	}
}
