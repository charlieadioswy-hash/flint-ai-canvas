package app

import (
	"strings"
	"testing"

	"yingce/backend/internal/model"
)

func TestDramaGlobalRetrySkipsRetiredSegmentVideosAndRetriesFailedPrompts(t *testing.T) {
	svc, fake, projectID, detail := dramaStudioFixture(t)
	if err := fake.db.Model(&model.DramaSegment{}).Where("id = ?", detail.Segments[0].ID).Updates(map[string]any{
		"prompt_status": model.DramaMediaFailed, "prompt_error": "撰写失败",
		"video_status": model.DramaMediaFailed, "video_error": "旧段视频失败",
	}).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RetryFailedDrama("usr-drama", projectID); err != nil {
		t.Fatal(err)
	}
	after, err := svc.repo.DramaSegment(projectID, detail.Segments[0].ID)
	if err != nil || after.PromptStatus != "" || after.VideoStatus != model.DramaMediaFailed {
		t.Fatalf("global retry must reset failed prompts without requeuing retired segment videos: %+v %v", after, err)
	}
	runDramaTicks(t, svc, projectID, 8)
	if fake.byKind["video"] != 0 {
		t.Fatalf("retired segment video must never run on global retry: %v", fake.byKind)
	}
}

func TestDramaGlobalRetryClearsFailedFirstStoryboardDraft(t *testing.T) {
	const userID = "usr-drama"
	f, failed := compileFirstDramaStoryboard(t, "她说：「请把最后一封信交给我。」")
	projectID, episodeID := f.summary.Project.ID, f.shot.EpisodeID
	if failed.Episode.Error == "" || failed.StoryboardDraft == nil {
		t.Fatalf("expected failed first compilation with a reviewable draft: %+v", failed)
	}
	if _, err := f.svc.RetryFailedDrama(userID, projectID); err != nil {
		t.Fatal(err)
	}
	retried, err := f.svc.DramaEpisodeDetail(userID, projectID, episodeID)
	if err != nil || retried.Episode.Error != "" || retried.Episode.Revision != failed.Episode.Revision || retried.StoryboardDraft != nil {
		t.Fatalf("global retry must clear the rejected draft without advancing the revision: %+v %v", retried, err)
	}

	// The next script result includes the previously omitted line.
	submit := f.svc.dramaTaskHook
	f.svc.dramaTaskHook = func(userID string, request CreateTaskRequest, timeline *renderProject) (*model.Task, error) {
		beforeScripts := f.fake.byKind["script"]
		task, err := submit(userID, request, timeline)
		if err != nil || f.fake.byKind["script"] == beforeScripts {
			return task, err
		}
		task.ResultJSON = strings.Replace(task.ResultJSON, "我今日来，是要退婚。", "请把最后一封信交给我。", 1)
		return task, f.fake.db.Model(task).Update("result_json", task.ResultJSON).Error
	}
	runDramaTicks(t, f.svc, projectID, 8)
	compiled, err := f.svc.DramaEpisodeDetail(userID, projectID, episodeID)
	if err != nil || len(compiled.Shots) != 2 || len(compiled.Segments) == 0 || compiled.Episode.Error != "" || compiled.StoryboardDraft != nil {
		t.Fatalf("retried first compilation must save the corrected storyboard: %+v %v", compiled, err)
	}
}

func TestDramaGlobalRetryPreservesStoryboardPreview(t *testing.T) {
	const userID = "usr-drama"
	f := newDramaGuideRevisionFixture(t, model.DramaGuideStory)
	projectID, episodeID := f.summary.Project.ID, f.shot.EpisodeID
	if err := f.svc.repo.UpdateDramaProduction(projectID, map[string]any{"status": model.DramaStatusRunning, "stage": model.DramaStageProduce, "plan_done": true}); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.repo.UpdateDramaEpisodeUser(episodeID, map[string]any{"shot_count": 1, "stage": model.DramaEpisodeReview}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.PreviewDramaEpisodeStoryboard(userID, projectID, episodeID); err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, f.svc, projectID, 8)
	preview, err := f.svc.DramaEpisodeDetail(userID, projectID, episodeID)
	if err != nil || preview.StoryboardDraft == nil || preview.StoryboardDraft.Stale {
		t.Fatalf("expected a current preview draft: %+v %v", preview, err)
	}
	if updated, err := f.svc.repo.UpdateDramaEpisodeIfRevision(episodeID, preview.Episode.Revision, map[string]any{"error": "集处理失败"}); err != nil || !updated {
		t.Fatalf("setting the episode error: updated=%v err=%v", updated, err)
	}
	if _, err := f.svc.RetryFailedDrama(userID, projectID); err != nil {
		t.Fatal(err)
	}
	retried, err := f.svc.DramaEpisodeDetail(userID, projectID, episodeID)
	if err != nil || retried.Episode.Error != "" || retried.StoryboardDraft == nil ||
		retried.StoryboardDraft.ID != preview.StoryboardDraft.ID || retried.StoryboardDraft.Stale {
		t.Fatalf("global retry must keep deliberate previews current: %+v %v", retried, err)
	}
}

func TestDramaGlobalRetryReplaysCompatibleStoryboardResult(t *testing.T) {
	const userID = "usr-drama"
	f, initial := compileFirstDramaStoryboard(t, "院子里一片寂静，没有人说话。")
	projectID, episodeID := f.summary.Project.ID, f.shot.EpisodeID
	job, err := f.svc.repo.LatestDramaJob(projectID, model.DramaJobScript, episodeID)
	if err != nil || job.Status != model.DramaJobSucceeded || job.TaskID == "" || len(initial.Shots) == 0 {
		t.Fatalf("expected a successfully generated storyboard: %+v %v", job, err)
	}
	for _, row := range []any{&model.DramaShot{}, &model.DramaSegment{}} {
		if err := f.fake.db.Where("episode_id = ?", episodeID).Delete(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	failed := map[string]any{"stage": model.DramaEpisodeScript, "shot_count": 0, "error": "写入分镜失败"}
	if updated, err := f.svc.repo.UpdateDramaEpisodeIfRevision(episodeID, initial.Episode.Revision, failed); err != nil || !updated {
		t.Fatalf("setting the episode error: updated=%v err=%v", updated, err)
	}
	if err := f.fake.db.Model(job).Updates(map[string]any{"status": model.DramaJobFailed, "error": "写入分镜失败"}).Error; err != nil {
		t.Fatal(err)
	}
	scriptCalls := f.fake.byKind["script"]
	if _, err := f.svc.RetryFailedDrama(userID, projectID); err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, f.svc, projectID, 8)
	retried, err := f.svc.DramaEpisodeDetail(userID, projectID, episodeID)
	if err != nil || retried.Episode.Error != "" || len(retried.Shots) != len(initial.Shots) ||
		retried.ScriptJob == nil || retried.ScriptJob.TaskID != job.TaskID || f.fake.byKind["script"] != scriptCalls {
		t.Fatalf("retry must reuse an already generated compatible result: %+v %v", retried, err)
	}
}
