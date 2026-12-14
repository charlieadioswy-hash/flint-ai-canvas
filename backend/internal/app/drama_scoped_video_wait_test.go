package app

import (
	"errors"
	"strings"
	"testing"

	"yingce/backend/internal/model"
)

// 模拟升级时已从上游收到的段视频，走正常结果回写及尾帧处理，避免重新请求模型。
func seedPaidSegmentVideoResult(t *testing.T, service *Service, upstream *fakeDramaBackend, projectID, episodeID string, index int, contentMs int64) model.DramaJob {
	t.Helper()
	job := seedLegacySegmentVideoJob(t, service, projectID, episodeID, index, contentMs)
	resourceID := upstream.resource("usr-drama", "video", "video/mp4")
	task := seedDramaBillingOrder(t, upstream.db, projectID, job.ID, model.BillingOrder{AmountMicrocredits: 100, ActualAmountMicrocredits: 100, Status: model.BillingStatusSettled})
	result := `{"mode":"video","video":{"resourceId":"` + resourceID + `"}}`
	if err := upstream.db.Model(task).Update("result_json", result).Error; err != nil {
		t.Fatal(err)
	}
	if err := bindDramaRunningTask(service.repo, &job, task.ID); err != nil {
		t.Fatal(err)
	}
	return job
}

func TestDramaPausedLegacySegmentStaysBlockedAfterPaidPreviousTailArrives(t *testing.T) {
	const owner = "usr-drama"
	service, upstream, projectID, detail := dramaStudioFixture(t)
	summary, err := service.SetDramaRunning(owner, projectID, false)
	if err != nil {
		t.Fatal(err)
	}
	episodeID := detail.Episode.ID
	requestStart := len(upstream.requests)
	seedPaidSegmentVideoResult(t, service, upstream, projectID, episodeID, 0, 0)
	waitingJob := seedLegacySegmentVideoJob(t, service, projectID, episodeID, 1, 0)
	runDramaTicks(t, service, projectID, 8)
	detail, err = service.DramaEpisodeDetail(owner, projectID, episodeID)
	if err != nil {
		t.Fatal(err)
	}
	first, second := detail.Segments[0], detail.Segments[1]
	if first.VideoStatus != model.DramaMediaReady || first.TailFrameResourceID == "" || len(upstream.requests) != requestStart {
		t.Fatalf("previous paid video should finish without submitting another task: %+v, %v", first, upstream.byKind)
	}
	if second.VideoJob == nil || second.VideoJob.ID != waitingJob.ID || second.VideoJob.Status != model.DramaJobQueued || second.VideoJob.TaskID != "" || second.VideoWait != dramaSegmentVideoRetiredMessage || second.VideoJob.Wait != second.VideoWait {
		t.Fatalf("retired video queued before upgrade must stay blocked: %+v", second)
	}
	production, err := service.repo.DramaProduction(projectID)
	if err != nil || production.Status != model.DramaStatusPaused || detail.Episode.MediaReleased || detail.Episode.Stage != summary.Episodes[0].Stage {
		t.Fatalf("single-segment requests released the production or episode: %+v, %+v, %v", production, detail.Episode, err)
	}
}

func TestDramaPausedRetiredSegmentKeepsOverLimitPrompt(t *testing.T) {
	service, upstream := newDramaTestService(t)
	const owner = "usr-drama"
	projectID := createTestDramaWithMedia(t, service, DramaReviewAuto, DramaMediaManual).Project.ID
	runDramaTicks(t, service, projectID, 20)
	summary, err := service.SetDramaRunning(owner, projectID, false)
	if err != nil {
		t.Fatal(err)
	}
	episodeID := summary.Episodes[0].ID
	segments, err := service.repo.DramaSegments(episodeID)
	if err != nil {
		t.Fatal(err)
	}
	if err := service.repo.UpdateDramaSegmentFields(segments[0].ID, map[string]any{"video_prompt": strings.Repeat("镜", DefaultVideoPromptMaxChars+1)}); err != nil {
		t.Fatal(err)
	}
	before := len(upstream.requests)
	requireRetiredSegmentVideo(t, service, projectID, episodeID, GenerateDramaSegmentsRequest{Segments: []int{0}})
	runDramaTicks(t, service, projectID, 3)
	segment, err := service.repo.DramaSegment(projectID, segments[0].ID)
	if err != nil {
		t.Fatal(err)
	}
	if segment.VideoStatus != segments[0].VideoStatus || segment.VideoError != segments[0].VideoError || segment.VideoPrompt != strings.Repeat("镜", DefaultVideoPromptMaxChars+1) || segment.PromptStatus != model.DramaMediaReady || len(upstream.requests) != before {
		t.Fatalf("over-limit video %s (%s), prompt %s, upstream submissions %d", segment.VideoStatus, segment.VideoError, segment.PromptStatus, len(upstream.requests)-before)
	}
}

func TestDramaPausedSegmentReprocessOnlyRecoversPaidResult(t *testing.T) {
	service, upstream := newDramaTestService(t)
	service.dramaTailFrameHook = func(string, string, int64) (string, error) { return "", errors.New("尾帧读取失败") }
	const owner = "usr-drama"
	projectID := createTestDrama(t, service, DramaReviewAuto).Project.ID
	runDramaTicks(t, service, projectID, 20)
	summary, err := service.SetDramaRunning(owner, projectID, false)
	if err != nil {
		t.Fatal(err)
	}
	before := len(upstream.requests)
	episodeID := summary.Episodes[0].ID
	job := seedPaidSegmentVideoResult(t, service, upstream, projectID, episodeID, 0, 0)
	runDramaTicks(t, service, projectID, 3)
	failed, err := service.repo.DramaSegment(projectID, job.ShotID)
	if err != nil || failed.VideoStatus != model.DramaMediaFailed || failed.VideoResourceID == "" || !strings.Contains(failed.VideoError, "尾帧读取失败") {
		t.Fatalf("paid result lost on initial post-processing failure: %+v, %v", failed, err)
	}
	service.dramaTailFrameHook = func(userID, resourceID string, _ int64) (string, error) {
		return upstream.resource(userID, "image", "image/png"), nil
	}
	if _, err := service.ReprocessDramaSegmentVideo(owner, projectID, episodeID, 0); err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, service, projectID, 5)
	segments, err := service.repo.DramaSegments(episodeID)
	if err != nil {
		t.Fatal(err)
	}
	production, err := service.repo.DramaProduction(projectID)
	if err != nil || production.Status != model.DramaStatusPaused || !dramaSegmentVideoDone(segments[0]) || segments[0].VideoResourceID != failed.VideoResourceID || segments[0].VideoTakeID != failed.VideoTakeID || len(upstream.requests) != before {
		t.Fatalf("paid result recovery should finish only the selected segment: %+v, %+v, upstream submissions %d, %v", production, segments[0], len(upstream.requests)-before, err)
	}
	recovered, err := service.repo.DramaJob(projectID, job.ID)
	if err != nil || recovered.TaskID != job.TaskID || recovered.Status != model.DramaJobSucceeded || recovered.CostMicrocredits != 100 {
		t.Fatalf("reprocessing changed the original paid job: %+v, %v", recovered, err)
	}
}
