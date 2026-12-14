package app

import (
	"errors"
	"testing"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// 升级前已经入队的段视频仍可取消，不能再经由生成入口创建。
func seedLegacySegmentVideoJob(t *testing.T, service *Service, projectID, episodeID string, index int, contentMs int64) model.DramaJob {
	t.Helper()
	rows, err := service.repo.RequestDramaSegmentWork(projectID, episodeID, []int{index}, model.DramaJobSegmentVideo, nil)
	if err != nil || len(rows) != 1 {
		t.Fatalf("seed legacy video queue: %+v, %v", rows, err)
	}
	segment := rows[0]
	payload := dramaRevisionPayload{
		Revision: segment.Revision + 1, VideoRevision: segment.VideoRevision, Seconds: 5, ContentDurationMs: contentMs,
		PreviousWork: &dramaPreviousSegmentWork{Status: segment.VideoStatus, Error: segment.VideoError, VideoModelJSON: &segment.VideoModelJSON},
	}
	job := model.DramaJob{ID: newID(), ProjectID: projectID, EpisodeID: episodeID, ShotID: segment.ID,
		Kind: model.DramaJobSegmentVideo, Status: model.DramaJobQueued, RunWhilePaused: true, PayloadJSON: mustJSON(payload)}
	if err := service.repo.CreateDramaJobs([]model.DramaJob{job}); err != nil {
		t.Fatal(err)
	}
	return job
}

func TestDramaCancelLegacyVideoWaitingForDispatch(t *testing.T) {
	const userID = "usr-drama"
	service, upstream, projectID, detail := dramaStudioFixture(t)
	episodeID := detail.Episode.ID
	queued := seedLegacySegmentVideoJob(t, service, projectID, episodeID, 1, 0)
	detail, err := service.DramaEpisodeDetail(userID, projectID, episodeID)
	if err != nil {
		t.Fatal(err)
	}
	job := detail.Segments[1].VideoJob
	if job == nil || job.ID != queued.ID || !job.Cancelable || job.Status != model.DramaJobQueued || job.TaskID != "" || job.Wait != dramaSegmentVideoRetiredMessage {
		t.Fatalf("retired video must be cancelable before dispatch: %+v", job)
	}
	if err := service.repo.CreateDramaJobs([]model.DramaJob{{ID: newID(), ProjectID: projectID, Status: model.DramaJobSucceeded}}); err != nil {
		t.Fatal(err)
	}
	queue, err := service.DramaJobs(userID, projectID, 1)
	if err != nil || len(queue) != 1 || queue[0].ID != job.ID {
		t.Fatalf("history limit hid active waiting work: %+v, %v", queue, err)
	}
	if _, err := service.CancelDramaJob("other-user", projectID, job.ID); err == nil {
		t.Fatal("another user canceled a project job")
	}
	stale, err := service.repo.DramaJob(projectID, job.ID)
	if err != nil {
		t.Fatal(err)
	}
	canceled, err := service.CancelDramaJob(userID, projectID, job.ID)
	if err != nil || canceled.Status != model.DramaJobCanceled || canceled.Cancelable {
		t.Fatalf("cancel waiting video: %+v, %v", canceled, err)
	}
	if _, err := service.CancelDramaJob(userID, projectID, job.ID); err != nil {
		t.Fatalf("repeat cancellation: %v", err)
	}
	raceTask := &model.Task{ID: newID(), UserID: userID, ProjectID: projectID, Type: "canvas_video", Status: model.TaskStatusQueued}
	if _, err := service.persistDramaTask(stale, raceTask, nil); !errors.Is(err, repository.ErrDramaJobChanged) {
		t.Fatalf("old dispatch after cancellation: %v", err)
	}
	if _, err := service.repo.Task(raceTask.ID); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("canceled job left a bound task: %v", err)
	}
	requireRetiredSegmentVideo(t, service, projectID, episodeID, GenerateDramaSegmentsRequest{Segments: []int{1}, OnlySelected: true})
	runDramaTicks(t, service, projectID, 10)
	detail, err = service.DramaEpisodeDetail(userID, projectID, episodeID)
	if err != nil || upstream.byKind["video"] != 0 || detail.Segments[1].VideoStatus != model.DramaMediaSkipped {
		t.Fatalf("canceled video was requeued or changed: %+v, videos=%d, %v", detail.Segments, upstream.byKind["video"], err)
	}
}

func TestDramaCancelBoundVideoRefundsQueuedTask(t *testing.T) {
	const userID = "usr-drama"
	for _, claimed := range []bool{false, true} {
		name := "waiting for worker"
		if claimed {
			name = "claimed by worker"
		}
		t.Run(name, func(t *testing.T) {
			service, upstream, projectID, detail := dramaStudioFixture(t)
			job := seedLegacySegmentVideoJob(t, service, projectID, detail.Episode.ID, 0, 0)
			if err := upstream.db.Create(&model.CreditAccount{UserID: userID, AvailableMicrocredits: 100}).Error; err != nil {
				t.Fatal(err)
			}
			task := &model.Task{ID: newID(), UserID: userID, ProjectID: projectID, Type: "canvas_video", Status: model.TaskStatusQueued}
			order := &model.BillingOrder{ID: newID(), UserID: userID, TaskID: task.ID, IdempotencyKey: task.ID, AmountMicrocredits: 100, Status: model.BillingStatusReserved}
			task.BillingOrderID = order.ID
			if err := service.repo.CreateTaskWithCreditReservation(task, order, 8); err != nil {
				t.Fatal(err)
			}
			if err := bindDramaRunningTask(service.repo, &job, task.ID); err != nil {
				t.Fatal(err)
			}
			if claimed {
				workerTask, err := service.repo.ClaimNextTask("test-drama-worker", time.Minute)
				if err != nil || workerTask == nil || workerTask.ID != task.ID {
					t.Fatalf("worker failed to claim task: %+v, %v", workerTask, err)
				}
			}
			view, err := service.DramaJobDetail(userID, projectID, job.ID)
			if err != nil || view.Job.Cancelable == claimed {
				t.Fatalf("cancelability at claimed=%t: %+v, %v", claimed, view.Job, err)
			}
			canceled, cancelErr := service.CancelDramaJob(userID, projectID, job.ID)
			storedTask, err := service.repo.Task(task.ID)
			if err != nil {
				t.Fatal(err)
			}
			storedOrder, err := service.repo.BillingOrder(order.ID)
			if err != nil {
				t.Fatal(err)
			}
			if claimed {
				var conflict *AppError
				if !errors.As(cancelErr, &conflict) || conflict.Status != 409 || storedTask.Status != model.TaskStatusRunning || storedOrder.Status != model.BillingStatusReserved {
					t.Fatalf("claimed task was cancelable: err=%v, task=%s, billing=%s", cancelErr, storedTask.Status, storedOrder.Status)
				}
				return
			}
			if cancelErr != nil || canceled.Status != model.DramaJobCanceled || storedTask.Status != model.TaskStatusCancelled || storedTask.CancellationSource != model.TaskCancellationUserRequest || storedOrder.Status != model.BillingStatusRefunded || storedOrder.RefundedAmountMicrocredits != 100 {
				t.Fatalf("queued cancellation did not refund: %v, job=%s, task=%s, billing=%s", cancelErr, canceled.Status, storedTask.Status, storedOrder.Status)
			}
			segment, err := service.repo.DramaSegment(projectID, job.ShotID)
			if err != nil || segment.VideoStatus != model.DramaMediaSkipped || !dramaPromptReady(*segment) {
				t.Fatalf("cancel should withdraw only video work: %+v, %v", segment, err)
			}
		})
	}
}

func TestDramaCancelRedoPreservesPreviousSegmentWork(t *testing.T) {
	const userID = "usr-drama"
	for _, test := range []struct {
		name, kind string
		stale      bool
		restyled   bool
	}{
		{name: "ready video", kind: model.DramaJobSegmentVideo},
		{name: "stale video", kind: model.DramaJobSegmentVideo, stale: true},
		{name: "video restyled while queued", kind: model.DramaJobSegmentVideo, restyled: true},
		{name: "ready prompt", kind: model.DramaJobSegmentPrompt},
		{name: "conflicting prompt", kind: model.DramaJobSegmentPrompt, stale: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			service, upstream, projectID, episode := readyDramaEpisodeForRender(t)
			episodeID := episode.ID
			detail, err := service.DramaEpisodeDetail(userID, projectID, episodeID)
			if err != nil {
				t.Fatal(err)
			}
			if test.stale {
				if test.kind == model.DramaJobSegmentVideo {
					prompt := detail.Segments[0].VideoPrompt + "固定机位"
					if err := service.UpdateDramaSegment(userID, projectID, episodeID, 0, UpdateDramaSegmentRequest{VideoPromptOverride: &prompt}); err != nil {
						t.Fatal(err)
					}
				} else {
					camera := "缓慢推近"
					if _, err := service.UpdateDramaShot(userID, projectID, detail.Shots[0].ID, UpdateDramaShotRequest{Camera: &camera}); err != nil {
						t.Fatal(err)
					}
				}
			}
			before, err := service.repo.DramaSegments(episodeID)
			if err != nil {
				t.Fatal(err)
			}
			if test.kind == model.DramaJobSegmentVideo {
				seedLegacySegmentVideoJob(t, service, projectID, episodeID, 0, 0)
			} else {
				_, err = service.RequestDramaSegmentPrompts(userID, projectID, episodeID, GenerateDramaSegmentsRequest{Segments: []int{0}, OnlySelected: true})
			}
			if err != nil {
				t.Fatal(err)
			}
			jobs, err := service.repo.ActiveDramaEpisodeJobs(projectID, episodeID, 10)
			if err != nil || len(jobs) != 1 || jobs[0].Kind != test.kind {
				t.Fatalf("expected one redo job: %+v, %v", jobs, err)
			}
			job := jobs[0]
			if test.restyled {
				changed, err := service.repo.MarkDramaSegmentVideoStale(episodeID, 0)
				if err != nil || !changed {
					t.Fatalf("restyling did not invalidate the previous video: %v", err)
				}
			}
			if !test.stale && !test.restyled {
				task := &model.Task{ID: newID(), UserID: userID, ProjectID: projectID, Type: "canvas_video", Status: model.TaskStatusQueued}
				if test.kind == model.DramaJobSegmentPrompt {
					task.Type = "canvas_text"
				}
				if err := upstream.db.Create(task).Error; err != nil {
					t.Fatal(err)
				}
				if err := bindDramaRunningTask(service.repo, &job, task.ID); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := service.CancelDramaJob(userID, projectID, job.ID); err != nil {
				t.Fatal(err)
			}
			restored, err := service.repo.DramaSegment(projectID, job.ShotID)
			original := before[0]
			videoStatus := original.VideoStatus
			if test.kind == model.DramaJobSegmentPrompt || test.restyled {
				videoStatus = model.DramaMediaStale
			}
			if err != nil || restored.PromptStatus != original.PromptStatus || restored.PromptError != original.PromptError || restored.VideoPrompt != original.VideoPrompt || restored.VideoPromptOverride != original.VideoPromptOverride || restored.VideoStatus != videoStatus || restored.VideoResourceID != original.VideoResourceID || restored.TailFrameResourceID != original.TailFrameResourceID {
				t.Fatalf("canceling redo changed existing work: %+v, original %+v, %v", restored, original, err)
			}
			if upstream.byKind["video"] != 0 {
				t.Fatalf("canceling previous work submitted a new video: %v", upstream.byKind)
			}
		})
	}
}
