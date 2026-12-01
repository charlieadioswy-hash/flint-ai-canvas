package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
)

const dramaAssetRetryUser = "user"
const dramaAssetRetryProject = "scene-project"

type dramaAssetRetryResponse struct {
	result PreviewDramaAssetBatchResult
	err    error
}

func startDramaAssetRetryPreview(ctx context.Context, svc *Service, req PreviewDramaAssetBatchRequest) <-chan dramaAssetRetryResponse {
	done := make(chan dramaAssetRetryResponse, 1)
	go func() {
		result, err := svc.PreviewDramaAssetBatch(ctx, dramaAssetRetryUser, dramaAssetRetryProject, req)
		done <- dramaAssetRetryResponse{result: result, err: err}
	}()
	return done
}

func awaitDramaAssetRetryPreview(t *testing.T, ctx context.Context, done <-chan dramaAssetRetryResponse) dramaAssetRetryResponse {
	t.Helper()
	select {
	case response := <-done:
		return response
	case <-ctx.Done():
		t.Fatal("asset preview did not finish")
		return dramaAssetRetryResponse{}
	}
}

func awaitDramaAssetRetryTask(t *testing.T, ctx context.Context, db *gorm.DB, done <-chan dramaAssetRetryResponse) model.Task {
	t.Helper()
	ticker := time.NewTicker(15 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case response := <-done:
			t.Fatalf("asset preview finished before creating its next task: %v", response.err)
		case <-ctx.Done():
			t.Fatal("asset preview did not create its next task")
		case <-ticker.C:
			var tasks []model.Task
			if err := db.Where("project_id = ? AND type = ? AND status = ?", dramaAssetRetryProject, "canvas_text", model.TaskStatusQueued).Find(&tasks).Error; err != nil {
				t.Fatal(err)
			}
			if len(tasks) == 0 {
				continue
			}
			if len(tasks) > 1 || tasks[0].BillingOrderID == "" {
				t.Fatalf("expected one queued billed task, got %d", len(tasks))
			}
			return tasks[0]
		}
	}
}

func completeDramaAssetRetryTask(t *testing.T, svc *Service, task *model.Task, output string) {
	t.Helper()
	payload, err := json.Marshal(map[string]string{"text": output})
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.repo.SettleBillingOrder(task.BillingOrderID, "response-"+task.ID); err != nil {
		t.Fatalf("settle billed preview task: %v", err)
	}
	if err := svc.saveTaskCompletionWithinStorageQuota(task, payload, nil, false); err != nil {
		t.Fatalf("persist preview task result: %v", err)
	}
}

func TestPreviewDramaAssetBatchRetryReusesCompletedBilledChunks(t *testing.T) {
	for _, scenario := range []struct {
		name     string
		badJSON  bool
		smaller  bool
		received int64
	}{
		{name: "failed-task", received: 200},
		{name: "invalid-result", badJSON: true, received: 300},
		{name: "smaller-model-budget", smaller: true, received: 300},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			svc, db, _ := sceneSplitFixture(t)
			sqlDB, err := db.DB()
			if err != nil {
				t.Fatal(err)
			}
			// Serialize the simulated worker's SQLite settlement transaction with task admission.
			sqlDB.SetMaxOpenConns(1)
			ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
			defer cancel()
			firstChunk := "货仓" + strings.Repeat("文", dramaAssetBatchChunkRunes-3) + "。"
			const secondChunk = "车站在城外。"
			req := PreviewDramaAssetBatchRequest{
				PreviewID: "retry-preview", Kind: "scene", Text: firstChunk + secondChunk,
			}
			response := startDramaAssetRetryPreview(ctx, svc, req)
			first := awaitDramaAssetRetryTask(t, ctx, db, response)
			completeDramaAssetRetryTask(t, svc, &first, `{"assets":[{"kind":"scene","name":"货仓"}]}`)
			second := awaitDramaAssetRetryTask(t, ctx, db, response)
			if scenario.badJSON {
				completeDramaAssetRetryTask(t, svc, &second, `{"assets":null}`)
			} else {
				if err := svc.repo.RefundBillingOrder(second.BillingOrderID, "provider failed"); err != nil {
					t.Fatal(err)
				}
				if err := db.Model(&model.Task{}).Where("id = ?", second.ID).Updates(map[string]any{
					"status": model.TaskStatusFailed, "error": "provider failed", "input_json": compactTaskInputJSON(second.InputJSON),
				}).Error; err != nil {
					t.Fatal(err)
				}
			}
			initial := awaitDramaAssetRetryPreview(t, ctx, response)
			if initial.err == nil || (scenario.badJSON && !isAppErrorStatus(initial.err, http.StatusBadGateway)) {
				t.Fatalf("expected the failed preview request to surface its error: %v", initial.err)
			}
			var firstInput, secondInput struct{ Text string }
			if err := json.Unmarshal([]byte(first.Prompt), &firstInput); err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal([]byte(second.Prompt), &secondInput); err != nil {
				t.Fatal(err)
			}
			if firstInput.Text+secondInput.Text != req.Text {
				t.Fatal("test source must fit in two chunks")
			}
			if scenario.smaller {
				capability := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceChatCompletion), "text-test")
				capability.Text.References.PromptMaxChars = 5000
				if err := db.Model(&model.ChannelModel{}).Where("id = ?", "cm").Update("capability_config_json", mustEncodeModelCapabilityConfig(t, capability)).Error; err != nil {
					t.Fatal(err)
				}
			}

			retry := startDramaAssetRetryPreview(ctx, svc, req)
			concurrentRetry := startDramaAssetRetryPreview(ctx, svc, req)
			third := awaitDramaAssetRetryTask(t, ctx, db, retry)
			if third.ID == second.ID || third.BillingOrderID == second.BillingOrderID {
				t.Fatalf("expected a fresh attempt for the second chunk, got task %s and order %s", third.ID, third.BillingOrderID)
			}
			completeDramaAssetRetryTask(t, svc, &third, `{"assets":[{"kind":"scene","name":"车站"}]}`)
			expectedTasks := 3
			if scenario.smaller {
				fourth := awaitDramaAssetRetryTask(t, ctx, db, retry)
				var thirdInput, fourthInput struct{ Text string }
				if err := json.Unmarshal([]byte(third.Prompt), &thirdInput); err != nil {
					t.Fatal(err)
				}
				if err := json.Unmarshal([]byte(fourth.Prompt), &fourthInput); err != nil {
					t.Fatal(err)
				}
				if thirdInput.Text == "" || fourthInput.Text == "" || thirdInput.Text+fourthInput.Text != secondInput.Text {
					t.Fatal("the smaller model must only split the source after the completed first chunk")
				}
				completeDramaAssetRetryTask(t, svc, &fourth, `{"assets":[]}`)
				expectedTasks++
			} else if third.Prompt != second.Prompt {
				t.Fatal("the retry should reuse the same source when model capacity matches")
			}
			for _, waiting := range []<-chan dramaAssetRetryResponse{retry, concurrentRetry, startDramaAssetRetryPreview(ctx, svc, req)} {
				got := awaitDramaAssetRetryPreview(t, ctx, waiting)
				if got.err != nil || len(got.result.Assets) != 2 || got.result.Assets[0].Name != "货仓" || got.result.Assets[1].Name != "车站" {
					t.Fatalf("retry should combine the first saved result and the repaired chunk: %+v, %v", got.result, got.err)
				}
			}

			var tasks []model.Task
			if err := db.Where("project_id = ? AND type = ?", dramaAssetRetryProject, "canvas_text").Find(&tasks).Error; err != nil || len(tasks) != expectedTasks {
				t.Fatalf("expected %d total chunk task attempts, got %d: %v", expectedTasks, len(tasks), err)
			}
			account, err := svc.repo.CreditAccount(dramaAssetRetryUser)
			if err != nil || account.AvailableMicrocredits != 10000-scenario.received || account.ReservedMicrocredits != 0 {
				t.Fatalf("retry charged the wrong total: %+v, %v", account, err)
			}
		})
	}
}

func TestPreviewDramaAssetBatchDisconnectKeepsTaskForRetry(t *testing.T) {
	svc, db, _ := sceneSplitFixture(t)
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	firstCtx, disconnect := context.WithCancel(ctx)
	defer disconnect()
	req := PreviewDramaAssetBatchRequest{PreviewID: "shared-preview", Kind: "scene", Text: "仓库在城外。"}

	type retryContextKey struct{}
	waiting := make(chan struct{})
	var seen sync.Once
	if err := db.Callback().Query().After("gorm:query").Register("test:preview-retry-waiting", func(tx *gorm.DB) {
		if tx.Statement.Context.Value(retryContextKey{}) == true && tx.Statement.Table == "tasks" &&
			len(tx.Statement.Selects) == 1 && tx.Statement.Selects[0] == "status" {
			seen.Do(func() { close(waiting) })
		}
	}); err != nil {
		t.Fatal(err)
	}
	first := startDramaAssetRetryPreview(firstCtx, svc, req)
	task := awaitDramaAssetRetryTask(t, ctx, db, first)
	retry := startDramaAssetRetryPreview(context.WithValue(ctx, retryContextKey{}, true), svc, req)
	select {
	case <-waiting:
	case <-ctx.Done():
		t.Fatal("retry did not start waiting for the accepted task")
	}
	disconnect()
	if response := awaitDramaAssetRetryPreview(t, ctx, first); !errors.Is(response.err, context.Canceled) {
		t.Fatalf("disconnected request returned %v", response.err)
	}
	stored, err := svc.repo.Task(task.ID)
	if err != nil || stored.Status != model.TaskStatusQueued {
		t.Fatalf("accepted task was interrupted: %+v, %v", stored, err)
	}

	completeDramaAssetRetryTask(t, svc, &task, `{"assets":[{"kind":"scene","name":"仓库"}]}`)
	response := awaitDramaAssetRetryPreview(t, ctx, retry)
	if response.err != nil || len(response.result.Assets) != 1 || response.result.Assets[0].Name != "仓库" {
		t.Fatalf("retry did not reuse the accepted result: %+v, %v", response.result, response.err)
	}
	var tasks, orders int64
	if err := db.Model(&model.Task{}).Count(&tasks).Error; err != nil || tasks != 1 {
		t.Fatalf("expected one task, got %d, %v", tasks, err)
	}
	if err := db.Model(&model.BillingOrder{}).Count(&orders).Error; err != nil || orders != 1 {
		t.Fatalf("expected one billing order, got %d, %v", orders, err)
	}
}

func TestPreviewDramaAssetBatchDeadlineReturnsGatewayTimeout(t *testing.T) {
	svc, _, _ := sceneSplitFixture(t)
	ctx, cancel := context.WithTimeout(t.Context(), 600*time.Millisecond)
	defer cancel()
	_, err := svc.PreviewDramaAssetBatch(ctx, dramaAssetRetryUser, dramaAssetRetryProject, PreviewDramaAssetBatchRequest{
		PreviewID: "timeout-preview", Kind: "scene", Text: "空仓库。",
	})
	if !isAppErrorStatus(err, http.StatusGatewayTimeout) {
		t.Fatalf("preview deadline must return HTTP 504: %v", err)
	}
}
