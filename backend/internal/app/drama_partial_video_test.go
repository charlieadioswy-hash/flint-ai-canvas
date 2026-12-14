package app

import (
	"errors"
	"strings"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
)

func TestDramaSegmentSelectionCoversFullEpisode(t *testing.T) {
	indexes := make([]int, production.MaxScriptShots)
	for index := range indexes {
		indexes[index] = index
	}
	selected, err := (GenerateDramaSegmentsRequest{Segments: indexes, OnlySelected: true}).segmentIndexes()
	if err != nil || len(selected) != len(indexes) {
		t.Fatalf("full episode selection = %d segments, %v", len(selected), err)
	}
}

func requireRetiredSegmentVideo(t *testing.T, service *Service, projectID, episodeID string, request GenerateDramaSegmentsRequest) {
	t.Helper()
	var appErr *AppError
	if _, err := service.GenerateDramaSegments("usr-drama", projectID, episodeID, request); !errors.As(err, &appErr) || appErr.Status != 400 || appErr.Message != dramaSegmentVideoRetiredMessage {
		t.Fatalf("expected retired segment video rejection, got %v", err)
	}
}

func TestDramaReadySegmentsNeverGenerateVideoWhenAnotherPromptFails(t *testing.T) {
	const userID = "usr-drama"
	for _, testCase := range []struct{ review, media string }{{DramaReviewAuto, DramaMediaAuto}, {DramaReviewEvery, DramaMediaManual}} {
		t.Run(testCase.review, func(t *testing.T) {
			service, upstream := newDramaTestService(t)
			projectID := createTestDramaWithMedia(t, service, testCase.review, testCase.media).Project.ID
			promptCount := map[string]int{}
			service.dramaTaskHook = func(userID string, request CreateTaskRequest, timeline *renderProject) (*model.Task, error) {
				task, err := upstream.submit(userID, request, timeline)
				config, ok := request.Input["config"].(map[string]any)
				if err != nil || request.Type != "canvas_text" || !ok || !strings.Contains(stringValue(config["systemPrompt"]), "整段视频提示词") {
					return task, err
				}
				episodeID := stringValue(request.Input["metadata"].(map[string]any)["episodeId"])
				promptCount[episodeID]++
				if promptCount[episodeID] == 2 {
					task.Status, task.Error = model.TaskStatusFailed, "上游撰写失败"
					return task, upstream.db.Save(task).Error
				}
				return task, nil
			}
			runDramaTicks(t, service, projectID, 24)
			summary, err := service.DramaSummary(userID, projectID)
			if err != nil || len(summary.Episodes) != 2 {
				t.Fatalf("load episode summaries: %+v, %v", summary.Episodes, err)
			}
			episode := summary.Episodes[0]
			if testCase.media == DramaMediaManual {
				if _, err := service.ApproveDramaEpisode(userID, projectID, episode.ID, ApproveDramaEpisodeRequest{}); err == nil {
					t.Fatal("an episode with a failed prompt accepted whole-episode review")
				}
			}
			before := len(upstream.requests)
			requireRetiredSegmentVideo(t, service, projectID, episode.ID, GenerateDramaSegmentsRequest{Segments: []int{0}, OnlySelected: true})
			runDramaTicks(t, service, projectID, 12)
			updated, err := service.DramaSummary(userID, projectID)
			if err != nil || len(upstream.requests) != before || upstream.byKind["video"] != 0 || updated.Episodes[0].MediaReleased != episode.MediaReleased || updated.Episodes[0].Approved != episode.Approved {
				t.Fatalf("retired request changed episode or submitted tasks: %+v, %v, %v", updated.Episodes, upstream.byKind, err)
			}
			segments, err := service.repo.DramaSegments(episode.ID)
			if err != nil || len(segments) != 2 || !dramaPromptReady(segments[0]) || segments[1].PromptStatus != model.DramaMediaFailed || segments[0].VideoResourceID != "" || segments[1].VideoResourceID != "" {
				t.Fatalf("expected one ready prompt and one failure, without segment videos: %+v, %v", segments, err)
			}
		})
	}
}
