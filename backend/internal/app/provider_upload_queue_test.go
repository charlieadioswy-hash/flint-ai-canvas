package app

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/platform"
	"yingce/backend/internal/protocol"
	"yingce/backend/internal/repository"
)

func TestArkUploadQueueDefersPreSubmissionAndResumesAfterRestart(t *testing.T) {
	for _, scenario := range []string{"resume", "cancel and refund", "expired audit and refund"} {
		t.Run(scenario, func(t *testing.T) {
			s, db, fake := arkPortraitTestService(t, func(setting *arkPrivateAssetSettingValue) {
				setting.Enabled = true
				setting.DefaultGroupID = "group-video"
			})
			s.activeCancels = make(map[string]context.CancelFunc)
			allowLoopbackProviderTest(t)
			features := defaultFeatureAvailability()
			saveAdmissionFeatures(t, s, features)

			const taskID = "ark-video-task"
			var generationPosts atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				generationPosts.Add(1)
				attempts, err := s.repo.RouteAttempts(taskID, 1)
				if err != nil || len(attempts) != 1 || attempts[0].DispatchState != "submission_unknown" {
					t.Errorf("attempt must be marked at dispatch: %+v, %v", attempts, err)
				}
				data, err := io.ReadAll(r.Body)
				if err != nil || r.Method != http.MethodPost || !strings.Contains(string(data), "asset://asset-") {
					t.Errorf("video request = %s %s: %s, %v", r.Method, r.URL.Path, data, err)
				}
				w.WriteHeader(http.StatusForbidden)
				_, _ = w.Write([]byte(`{"error":{"message":"fixture rejection"}}`))
			}))
			defer server.Close()
			if err := db.Create(&model.ModelChannel{ID: "system-channel", Scope: model.ChannelScopeSystem, Enabled: true, BaseURL: server.URL + "/api/v3", APIKey: "test-key"}).Error; err != nil {
				t.Fatal(err)
			}
			if err := db.Create(&model.ChannelModel{ID: "upload-model", ChannelID: "system-channel", ModelKey: "doubao-seedance-test", Capability: "video", Protocol: model.ChannelInterfaceVolcengineArkVideo, CapabilityConfigJSON: mustEncodeModelCapabilityConfig(t, DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceVolcengineArkVideo), "doubao-seedance-test")), Enabled: true}).Error; err != nil {
				t.Fatal(err)
			}
			input, err := json.Marshal(canvasGenerationInput{
				Mode: "video", Prompt: "主角回头",
				Config:          providerConfig{ChannelID: "system-channel", BaseURL: server.URL + "/api/v3", APIKey: "test-key", Model: "doubao-seedance-test", VideoSeconds: "5", Size: "16:9", VQuality: "720p", InterfaceType: string(model.ChannelInterfaceVolcengineArkVideo)},
				ReferenceImages: []providerMedia{{ID: "ref", StorageKey: "resource:portrait-res"}},
			})
			if err != nil {
				t.Fatal(err)
			}
			order := model.BillingOrder{ID: "video-order", UserID: "user", TaskID: taskID, IdempotencyKey: taskID, BillingMode: "fixed_request", AmountMicrocredits: 100, Status: model.BillingStatusReserved}
			if err := s.repo.ReserveBillingOrder(&order); err != nil {
				t.Fatal(err)
			}
			task := model.Task{ID: taskID, UserID: "user", Type: "canvas_video", Prompt: "主角回头", Status: model.TaskStatusQueued, InputJSON: string(input), BillingOrderID: order.ID, RouteRun: 1}
			if err := db.Create(&task).Error; err != nil {
				t.Fatal(err)
			}
			if err := s.platformDomain().PauseProviderUploads(t.Context(), platform.ArkUploadPlatform, time.Minute); err != nil {
				t.Fatal(err)
			}
			if err := s.taskWorker().processNextTask(); err != nil {
				t.Fatal(err)
			}
			saved, err := s.repo.Task(taskID)
			if err != nil || saved.Status != model.TaskStatusRunning || saved.Stage != model.TaskStageWaitingProviderUpload || saved.LeaseOwner != "" || saved.NextPollAt == nil || saved.ProviderRequestID != "" {
				t.Fatalf("task did not yield while waiting for upload: %+v, %v", saved, err)
			}
			attempts, err := s.repo.RouteAttempts(taskID, task.RouteRun)
			if err != nil || len(attempts) != 1 || attempts[0].DispatchState != "not_sent" {
				t.Fatalf("queued attempt = %+v, %v", attempts, err)
			}
			scope := model.ArkAssetCredentialScope(arkSiteVolcengine, "cn-beijing", "portrait-project", "ak")
			binding, err := s.repo.ArkPrivateAssetBinding("portrait-res", "portrait-project", scope)
			if err != nil || binding.Status != arkPrivateAssetStatusQueued || binding.ArkAssetID != "" || generationPosts.Load() != 0 {
				t.Fatalf("queued binding = %+v, %v", binding, err)
			}
			if next, err := s.repo.ClaimNextTask("another-worker", time.Minute); err != nil || next != nil {
				t.Fatalf("claimed task before its upload is due: %+v, %v", next, err)
			}

			if scenario == "cancel and refund" {
				if err := db.Exec(`CREATE TRIGGER fixture_refund_failure BEFORE UPDATE OF status ON billing_orders
					WHEN NEW.status = 'refunded' BEGIN SELECT RAISE(ABORT, 'fixture refund failure'); END`).Error; err != nil {
					t.Fatal(err)
				}
				if _, err := s.CancelTask(t.Context(), task.UserID, task.ID); err == nil || !strings.Contains(err.Error(), "fixture refund failure") {
					t.Fatalf("cancel did not return the refund failure: %v", err)
				}
				stillQueued, err := s.repo.Task(task.ID)
				if err != nil || stillQueued.Status != model.TaskStatusRunning || stillQueued.Stage != model.TaskStageWaitingProviderUpload {
					t.Fatalf("failed refund did not roll back cancellation: %+v, %v", stillQueued, err)
				}
				if balance := arkTestBalance(t, db, task.UserID); balance.AvailableMicrocredits != 9900 || balance.ReservedMicrocredits != 100 {
					t.Fatalf("failed refund did not roll back the balance: %+v", balance)
				}
				if err := db.Exec("DROP TRIGGER fixture_refund_failure").Error; err != nil {
					t.Fatal(err)
				}
				cancelled, err := s.CancelTask(t.Context(), task.UserID, task.ID)
				if err != nil || cancelled.Status != model.TaskStatusCancelled {
					t.Fatalf("cancel while waiting: %+v, %v", cancelled, err)
				}
				refunded, err := s.repo.BillingOrder(order.ID)
				if err != nil || refunded.Status != model.BillingStatusRefunded {
					t.Fatalf("bill was not refunded: %+v, %v", refunded, err)
				}
				if balance := arkTestBalance(t, db, task.UserID); balance.AvailableMicrocredits != 10000 || balance.ReservedMicrocredits != 0 {
					t.Fatalf("refunded balance = %+v", balance)
				}
				return
			}

			restarted := &Service{
				repo: s.repo, dataDir: s.dataDir, workerID: "new-worker",
				coordinator: platform.NewCoordinatorWithRedis(nil, "upload-restart"), activeCancels: make(map[string]context.CancelFunc),
			}
			makeDue := func() {
				t.Helper()
				if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Update("next_poll_at", time.Now().Add(-time.Second)).Error; err != nil {
					t.Fatal(err)
				}
			}
			makeDue()
			if err := restarted.taskWorker().processNextTask(); err != nil {
				t.Fatal(err)
			}
			binding, err = restarted.repo.ArkPrivateAssetBinding("portrait-res", "portrait-project", scope)
			if err != nil || binding.Status != arkPrivateAssetStatusWait || binding.ArkAssetID == "" || generationPosts.Load() != 0 {
				t.Fatalf("binding awaiting Ark review = %+v, %v", binding, err)
			}
			saved, err = restarted.repo.Task(taskID)
			if err != nil || saved.Stage != model.TaskStageWaitingProviderUpload || saved.LeaseOwner != "" || saved.NextPollAt == nil {
				t.Fatalf("audit wait did not yield: %+v, %v", saved, err)
			}
			if scenario == "expired audit and refund" {
				raw, err := restarted.decryptSettingSecret(saved.ProviderUploadEncrypted)
				if err != nil {
					t.Fatal(err)
				}
				var checkpoint map[string]string
				key := "ark-audit-start:" + binding.ID
				if err := json.Unmarshal([]byte(raw), &checkpoint); err != nil || checkpoint[key] == "" {
					t.Fatalf("audit deadline was not checkpointed: %v", err)
				}
				checkpoint[key] = time.Now().Add(-arkPrivateAssetPollLimit - time.Second).Format(time.RFC3339Nano)
				checkpointJSON, err := json.Marshal(checkpoint)
				if err != nil {
					t.Fatal(err)
				}
				encrypted, err := restarted.encryptSettingSecret(string(checkpointJSON))
				if err != nil {
					t.Fatal(err)
				}
				if err := db.Model(&task).Update("provider_upload_encrypted", encrypted).Error; err != nil {
					t.Fatal(err)
				}
				makeDue()
				if err := restarted.taskWorker().processNextTask(); err == nil || !strings.Contains(err.Error(), "审核超时") {
					t.Fatalf("expired audit deadline was not recovered: %v", err)
				}
				refunded, err := restarted.repo.BillingOrder(order.ID)
				if err != nil || refunded.Status != model.BillingStatusRefunded || generationPosts.Load() != 0 {
					t.Fatalf("unsent task was not refunded after the audit timeout: %+v, %v", refunded, err)
				}
				return
			}
			fake.setAssetStatus("Active")
			makeDue()
			if err := db.Model(binding).Update("audit_next_poll_at", time.Now().Add(-time.Second)).Error; err != nil {
				t.Fatal(err)
			}
			if err := restarted.taskWorker().processNextTask(); err == nil || !strings.Contains(err.Error(), "fixture rejection") {
				t.Fatalf("generation did not reach the fixture: %v", err)
			}
			finished, err := restarted.repo.RouteAttempts(taskID, task.RouteRun)
			if err != nil || len(finished) != 1 || finished[0].ID != attempts[0].ID || finished[0].DispatchState != "rejected_no_job" {
				t.Fatalf("attempt changed after resuming: %+v, %v", finished, err)
			}
			fake.mu.Lock()
			defer fake.mu.Unlock()
			if fake.assetSeq != 1 || generationPosts.Load() != 1 {
				t.Fatalf("Ark asset uploads = %d, generation submits = %d", fake.assetSeq, generationPosts.Load())
			}
		})
	}
}

func TestArkVideoUploadStopsAtExhaustedReference(t *testing.T) {
	const (
		maxUploadAttempts = 10
		firstResourceID   = "portrait-res"
		limitedResourceID = "limited-ref"
		laterResourceID   = "later-ref"
	)
	s, db, fake := arkPortraitTestService(t, func(setting *arkPrivateAssetSettingValue) {
		setting.Enabled = true
		setting.DefaultGroupID = "group-video"
	})
	s.activeCancels = make(map[string]context.CancelFunc)
	allowLoopbackProviderTest(t)
	features := defaultFeatureAvailability()
	saveAdmissionFeatures(t, s, features)
	firstResource, err := s.Resource("user", firstResourceID)
	if err != nil {
		t.Fatal(err)
	}
	var references []providerMedia
	for _, id := range []string{firstResourceID, limitedResourceID, laterResourceID} {
		if id != firstResourceID {
			resource := *firstResource
			resource.ID = id
			if err := db.Create(&resource).Error; err != nil {
				t.Fatal(err)
			}
		}
		references = append(references, providerMedia{ID: id, StorageKey: "resource:" + id})
	}
	var generationPosts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		generationPosts.Add(1)
		w.WriteHeader(http.StatusForbidden)
	}))
	defer server.Close()
	if err := db.Create(&model.ModelChannel{ID: "system-channel", Scope: model.ChannelScopeSystem, Enabled: true, BaseURL: server.URL + "/api/v3", APIKey: "test-key"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.ChannelModel{ID: "upload-model", ChannelID: "system-channel", ModelKey: "doubao-seedance-test", Capability: "video", Protocol: model.ChannelInterfaceVolcengineArkVideo, CapabilityConfigJSON: mustEncodeModelCapabilityConfig(t, DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceVolcengineArkVideo), "doubao-seedance-test")), Enabled: true}).Error; err != nil {
		t.Fatal(err)
	}
	input, err := json.Marshal(canvasGenerationInput{
		Mode: "video", Prompt: "主角回头",
		Config:          providerConfig{ChannelID: "system-channel", BaseURL: server.URL + "/api/v3", APIKey: "test-key", Model: "doubao-seedance-test", VideoSeconds: "5", Size: "16:9", VQuality: "720p", InterfaceType: string(model.ChannelInterfaceVolcengineArkVideo)},
		ReferenceImages: references,
	})
	if err != nil {
		t.Fatal(err)
	}
	task := model.Task{ID: "ark-video-task", UserID: "user", Type: "canvas_video", Status: model.TaskStatusQueued, InputJSON: string(input), BillingOrderID: "video-order", RouteRun: 1}
	order := model.BillingOrder{ID: task.BillingOrderID, UserID: task.UserID, TaskID: task.ID, IdempotencyKey: task.ID, BillingMode: "fixed_request", AmountMicrocredits: 100, Status: model.BillingStatusReserved}
	if err := s.repo.ReserveBillingOrder(&order); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&task).Error; err != nil {
		t.Fatal(err)
	}
	if err := s.taskWorker().processNextTask(); err != nil {
		t.Fatal(err)
	}
	scope := model.ArkAssetCredentialScope(arkSiteVolcengine, "cn-beijing", "portrait-project", "ak")
	first, err := s.repo.ArkPrivateAssetBinding(firstResourceID, "portrait-project", scope)
	if err != nil || first.Status != arkPrivateAssetStatusWait {
		t.Fatalf("first reference should be awaiting review: %+v, %v", first, err)
	}
	fake.setAssetStatus("Active")
	fake.mu.Lock()
	fake.assetWriteRetryAfter = "45"
	fake.mu.Unlock()
	if err := db.Model(first).Update("audit_next_poll_at", time.Now().Add(-time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	wantUploads := []string{"ark-private-asset-" + firstResourceID}
	for attempt := 1; attempt <= maxUploadAttempts; attempt++ {
		if err := db.Model(&task).Update("next_poll_at", time.Now().Add(-time.Second)).Error; err != nil {
			t.Fatal(err)
		}
		// A fresh in-memory coordinator advances past the cooldown without sleeping.
		worker := &Service{repo: s.repo, dataDir: s.dataDir, workerID: newID(), coordinator: platform.NewCoordinatorWithRedis(nil, "upload-restart"), activeCancels: make(map[string]context.CancelFunc)}
		err := worker.taskWorker().processNextTask()
		wantUploads = append(wantUploads, "ark-private-asset-"+limitedResourceID)
		if attempt == maxUploadAttempts {
			if err == nil || !strings.Contains(err.Error(), "限流") {
				t.Fatalf("exhausted upload did not fail: %v", err)
			}
			break
		}
		if err != nil {
			t.Fatalf("upload %d failed before the retry limit: %v", attempt, err)
		}
		waiting, err := s.repo.Task(task.ID)
		if err != nil || waiting.Stage != model.TaskStageWaitingProviderUpload || waiting.NextPollAt == nil {
			t.Fatalf("upload %d was not scheduled again: %+v, %v", attempt, waiting, err)
		}
	}
	failed, err := s.repo.Task(task.ID)
	if err != nil || failed.Status != model.TaskStatusFailed || failed.ProviderRequestID != "" || failed.NextPollAt != nil || generationPosts.Load() != 0 {
		t.Fatalf("exhausted task did not stop before video submission: %+v, %v", failed, err)
	}
	if next, err := s.repo.ClaimNextTask("another-worker", time.Minute); err != nil || next != nil {
		t.Fatalf("exhausted task was still claimable: %+v, %v", next, err)
	}
	refunded, err := s.repo.BillingOrder(order.ID)
	if err != nil || refunded.Status != model.BillingStatusRefunded {
		t.Fatalf("unsubmitted video was not refunded: %+v, %v", refunded, err)
	}
	var laterBindings int64
	if err := db.Model(&model.ArkPrivateAssetBinding{}).Where("resource_id = ?", laterResourceID).Count(&laterBindings).Error; err != nil || laterBindings != 0 {
		t.Fatalf("later reference was touched: %d bindings, %v", laterBindings, err)
	}
	fake.mu.Lock()
	defer fake.mu.Unlock()
	var uploads []string
	for index, action := range fake.actions {
		if action == "CreateAsset" {
			name, _ := fake.bodies[index]["Name"].(string)
			uploads = append(uploads, name)
		}
	}
	if !reflect.DeepEqual(uploads, wantUploads) {
		t.Fatalf("CreateAsset uploads = %v, want %v", uploads, wantUploads)
	}
}

func TestArkUploadRejectionBudgetAndTerminalReceiptSurviveHandoff(t *testing.T) {
	s, db := newMediaRecoveryTestService(t)
	s.coordinator = platform.NewCoordinatorWithRedis(nil, "ark-handoff")
	binding := &model.ArkPrivateAssetBinding{
		ID: "shared-binding", ResourceID: "reference", ProjectName: "ark-project",
		Status: arkPrivateAssetStatusQueued, UploadRejections: 8,
	}
	if _, err := s.repo.CreateArkPrivateAssetBinding(binding); err != nil {
		t.Fatal(err)
	}
	createRoute := func(id string) (*model.Task, *model.RouteAttempt) {
		t.Helper()
		lease := time.Now().Add(time.Minute)
		task := &model.Task{
			ID: id, UserID: "user", Type: "canvas_video", LogicalModelID: "logical-video",
			Status: model.TaskStatusRunning, RouteRun: 1, LeaseOwner: "worker-a", LeaseExpiresAt: &lease,
		}
		if err := db.Create(task).Error; err != nil {
			t.Fatal(err)
		}
		attempt := &model.RouteAttempt{ID: id + "-attempt", TaskID: id, RouteRun: task.RouteRun, AttemptNumber: 1, Status: "selected", DispatchState: "not_sent"}
		if err := s.repo.CreateRouteAttempt(attempt); err != nil {
			t.Fatal(err)
		}
		return task, attempt
	}
	first, firstRoute := createRoute("first")
	second, secondRoute := createRoute("second")
	limited := arkPrivateAssetRateLimitError{upstream: providerHTTPError{StatusCode: http.StatusTooManyRequests, RetryAfter: time.Second}}
	record := func(task *model.Task, attempt *model.RouteAttempt) (time.Duration, error) {
		t.Helper()
		stored, err := s.repo.ArkPrivateAssetBinding(binding.ResourceID, binding.ProjectName, binding.ArkScope)
		if err != nil {
			t.Fatal(err)
		}
		if claimed, err := s.repo.ClaimArkPrivateAssetBinding(stored, arkPrivateAssetStatusNew); err != nil || !claimed {
			t.Fatalf("claim shared binding: %v, %v", claimed, err)
		}
		ctx := context.WithValue(t.Context(), providerUploadSchedulerKey{}, true)
		ctx = context.WithValue(ctx, mediaExecutionTaskKey{}, *task)
		ctx = context.WithValue(ctx, taskRouteAttemptKey{}, attempt)
		ctx = withProviderAnalytics(ctx, s, *task)
		return s.recordArkUploadRejection(ctx, stored, limited, 0, true)
	}
	for rejected := 1; rejected < 10; rejected++ {
		if delay, err := record(first, firstRoute); err != nil || delay != time.Second {
			t.Fatalf("first task rejection %d: %v, %v", rejected, delay, err)
		}
		var err error
		first, err = s.repo.Task(first.ID)
		if err != nil {
			t.Fatal(err)
		}
	}
	if delay, err := record(second, secondRoute); err != nil || delay != time.Second {
		t.Fatalf("second task inherited another task's retry budget: %v, %v", delay, err)
	}
	// The original uploader can receive the 10th 429 after another worker
	// already claimed the task. The new worker must see the known rejection.
	if err := db.Model(first).Update("lease_owner", "worker-b").Error; err != nil {
		t.Fatal(err)
	}
	staleRoute := *firstRoute
	var exhausted arkPrivateAssetUploadExhaustedError
	if delay, err := record(first, firstRoute); !errors.As(err, &exhausted) || delay != 0 {
		t.Fatalf("late rejection did not exhaust the first task: %v, %v", delay, err)
	}
	resumed, err := s.repo.Task(first.ID)
	if err != nil {
		t.Fatal(err)
	}
	if attempt, err := s.beginTaskRouteAttempt(resumed); !errors.As(err, &exhausted) || attempt != nil {
		t.Fatalf("recovery did not see the terminal rejection: %+v, %v", attempt, err)
	}
	if err := s.markRouteAttemptDispatching(resumed, &staleRoute); !errors.As(err, &exhausted) {
		t.Fatalf("a worker that read the original route could still dispatch: %v", err)
	}
	stored, err := s.repo.ArkPrivateAssetBinding(binding.ResourceID, binding.ProjectName, binding.ArkScope)
	if err != nil || stored.Status != arkPrivateAssetStatusQueued || stored.UploadRejections != 8 {
		t.Fatalf("terminal video receipt changed the reusable binding's manual counter: %+v, %v", stored, err)
	}
	if err := db.Exec(`CREATE TRIGGER reject_ark_retry_checkpoint BEFORE UPDATE OF provider_upload_encrypted ON tasks
		BEGIN SELECT RAISE(ABORT, 'test checkpoint write failure'); END`).Error; err != nil {
		t.Fatal(err)
	}
	second, err = s.repo.Task(second.ID)
	if err != nil {
		t.Fatal(err)
	}
	var accounting arkPrivateAssetUploadStateError
	if delay, err := record(second, secondRoute); !errors.As(err, &accounting) || delay != 0 {
		t.Fatalf("checkpoint write failure should stop upload: %v, %v", delay, err)
	}
	if next, err := s.nextRouteAttemptAfterFailure(second, secondRoute, accounting); err != nil || next != nil {
		t.Fatalf("checkpoint write failure allowed fallback: %+v, %v", next, err)
	}
	if next, err := s.beginTaskRouteAttempt(second); !errors.As(err, &accounting) || next != nil {
		t.Fatalf("worker recovery lost the accounting failure: %+v, %v", next, err)
	}
}

func TestStaleTaskLeaseCannotDispatchOrFinishRouteAttempt(t *testing.T) {
	s, db := newMediaRecoveryTestService(t)
	task := seedMediaTask(t, db, providerConfig{})
	attempt := &model.RouteAttempt{ID: "leased-attempt", TaskID: task.ID, RouteRun: task.RouteRun, AttemptNumber: 1,
		DispatchState: "not_sent", Status: "selected", StartedAt: time.Now()}
	if err := s.repo.CreateRouteAttempt(attempt); err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Update("lease_owner", "worker-b").Error; err != nil {
		t.Fatal(err)
	}
	if err := s.markRouteAttemptDispatching(task, attempt); !isRouteDispatchUncertain(err) {
		t.Fatalf("former worker dispatched a request: %v", err)
	}
	if err := s.finishTaskRouteAttempt(attempt, task, errors.New("stale worker")); !errors.Is(err, repository.ErrTaskStateConflict) {
		t.Fatalf("former worker finalized the route attempt: %v", err)
	}
	current, err := s.repo.Task(task.ID)
	if err != nil {
		t.Fatal(err)
	}
	stored, err := s.repo.LatestRouteAttempt(task.ID)
	if err != nil || stored.DispatchState != "not_sent" || stored.CompletedAt != nil {
		t.Fatalf("stale worker changed the route attempt: %+v, %v", stored, err)
	}
	if err := s.markRouteAttemptDispatching(current, stored); err != nil {
		t.Fatal(err)
	}
}

func TestDeclarativeTextUploadYieldsBeforeDispatchAndResumesStreaming(t *testing.T) {
	allowLoopbackProviderTest(t)
	s, db, _, _ := creationTestService(t)
	s.activeCancels = make(map[string]context.CancelFunc)
	s.coordinator = platform.NewCoordinatorWithRedis(nil, "text-upload")
	s.platform = platform.New(s.repo, s.coordinator, platformHost{svc: s})
	features := defaultFeatureAvailability()
	saveAdmissionFeatures(t, s, features)
	const providerID = "text-upload-fixture"
	manifest := []byte(`{
		"apiVersion":"yingce.plugin/v2","id":"text-upload-fixture","version":"1.0.0","name":"Text fixture","author":"Test","documentation":"# Text fixture",
		"contributes":{"providers":[{"id":"text-upload-fixture","label":"Text fixture","capabilities":["text"],"scopes":["canvas"],
		"upload":{"kinds":["image"],"method":"POST","path":"/v1/upload","contentType":"application/json","body":{"url":{"$ref":"media.url"}},"id":{"$ref":"response.id"}},
		"create":{"method":"POST","path":"/v1/chat/completions","contentType":"application/json","body":{"model":{"$ref":"request.model"},"messages":[{"role":"user","content":{"$ref":"request.prompt"}}]}},
		"response":{"text":{"$ref":"response.choices.0.message.content"}}}]}}`)
	adapters, err := protocol.LoadInstalledProviders(manifest, nil)
	if err != nil {
		t.Fatal(err)
	}
	registry, err := protocol.NewRegistry(adapters...)
	if err != nil {
		t.Fatal(err)
	}
	s.pluginRuntime = &pluginRuntime{registry: registry}
	const taskID = "text-with-upload"
	var uploads, generations atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/upload":
			uploads.Add(1)
			attempt, err := s.repo.LatestRouteAttempt(taskID)
			if err != nil || attempt.DispatchState != "not_sent" {
				t.Errorf("generation was marked before the upload: %+v, %v", attempt, err)
			}
			_, _ = io.WriteString(w, `{"id":"uploaded-reference"}`)
		case "/v1/chat/completions":
			generations.Add(1)
			attempt, err := s.repo.LatestRouteAttempt(taskID)
			if err != nil || attempt.DispatchState != "submission_unknown" {
				t.Errorf("generation request was sent without a durable dispatch mark: %+v, %v", attempt, err)
			}
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"hello\"}}]}\n\ndata: [DONE]\n\n")
		default:
			t.Errorf("unexpected endpoint %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	if err := db.Create(&model.ModelChannel{ID: "system-channel", Scope: model.ChannelScopeSystem, Enabled: true, BaseURL: server.URL, APIKey: "test-key"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.ChannelModel{ID: "upload-model", ChannelID: "system-channel", ModelKey: "test-model", Capability: "text", Protocol: providerID, CapabilityConfigJSON: mustEncodeModelCapabilityConfig(t, DefaultModelCapabilityConfig("chat-completion")), Enabled: true}).Error; err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(canvasGenerationInput{Mode: "text", Prompt: "test",
		Config:          providerConfig{ChannelID: "system-channel", BaseURL: server.URL, APIKey: "test-key", Model: "test-model", InterfaceType: providerID},
		ReferenceImages: []providerMedia{{URL: "https://example.test/ref.png"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	task := model.Task{ID: taskID, UserID: "user", Type: "canvas_text", Status: model.TaskStatusQueued, InputJSON: string(raw), RouteRun: 1}
	if err := db.Create(&task).Error; err != nil {
		t.Fatal(err)
	}
	if err := s.platformDomain().PauseProviderUploads(t.Context(), "protocol:"+providerID, time.Minute); err != nil {
		t.Fatal(err)
	}
	if err := s.taskWorker().processNextTask(); err != nil {
		t.Fatal(err)
	}
	saved, err := s.repo.Task(taskID)
	if err != nil || saved.Stage != model.TaskStageWaitingProviderUpload || saved.LeaseOwner != "" || uploads.Load() != 0 || generations.Load() != 0 {
		t.Fatalf("text upload did not yield before submission: %+v, %v", saved, err)
	}
	selected, err := s.repo.LatestRouteAttempt(taskID)
	if err != nil || selected.DispatchState != "not_sent" {
		t.Fatalf("waiting text attempt = %+v, %v", selected, err)
	}
	if err := db.Model(&task).Update("next_poll_at", time.Now().Add(-time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	restarted := &Service{repo: s.repo, dataDir: s.dataDir, workerID: "text-resumed", activeCancels: make(map[string]context.CancelFunc),
		coordinator: platform.NewCoordinatorWithRedis(nil, "text-resume"), pluginRuntime: s.pluginRuntime}
	if err := restarted.taskWorker().processNextTask(); err != nil {
		t.Fatal(err)
	}
	saved, err = restarted.repo.Task(taskID)
	if err != nil || saved.Status != model.TaskStatusSucceeded || !strings.Contains(saved.ResultJSON, "hello") || uploads.Load() != 1 || generations.Load() != 1 {
		t.Fatalf("text task did not resume successfully: %+v, %v", saved, err)
	}
	finished, err := restarted.repo.LatestRouteAttempt(taskID)
	if err != nil || finished.ID != selected.ID || finished.Status != "succeeded" {
		t.Fatalf("text dispatch used a different attempt: %+v, %v", finished, err)
	}
}

func TestProtocolUploadAdmitsAfterMultipartPreparationAndReusesCheckpoint(t *testing.T) {
	allowLoopbackProviderTest(t)
	s, db := newMediaRecoveryTestService(t)
	s.coordinator = platform.NewCoordinatorWithRedis(nil, "upload-test")
	policy := defaultRuntimePolicy()
	policy.Request.ProviderUploadPerMinute = 1
	if _, err := s.UpdateRuntimePolicySetting(&model.User{ID: "admin", Role: model.UserRoleAdmin}, policy); err != nil {
		t.Fatal(err)
	}
	var downloads atomic.Int32
	uploaded := make(chan string, 4)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/ref-"):
			downloads.Add(1)
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write([]byte(r.URL.Path))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/uploads/images":
			file, _, err := r.FormFile("image")
			if err != nil {
				t.Errorf("read multipart: %v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			defer file.Close()
			defer r.MultipartForm.RemoveAll()
			data, err := io.ReadAll(file)
			if err != nil {
				t.Errorf("read upload bytes: %v", err)
			}
			uploaded <- string(data)
			_, _ = w.Write([]byte(`{"data":[{"url":"https://provider.example/uploaded` + string(data) + `"}]}`))
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	adapter := loadOfficialProtocolAdapterForTest(t, "seedance-mini1.yingce-plugin")
	platformName := "protocol:" + adapter.Metadata().ID
	input := canvasGenerationInput{Config: providerConfig{BaseURL: server.URL + "/v1", APIKey: "test-key"}}
	task := seedMediaTask(t, db, input.Config)
	attempt := &model.RouteAttempt{ID: "persisted-attempt", TaskID: task.ID}
	run := func(service *Service) (protocol.GenerationRequest, error) {
		t.Helper()
		saved, err := service.repo.Task(task.ID)
		if err != nil {
			t.Fatal(err)
		}
		ctx := withProviderSubmissionKey(withProviderAnalytics(t.Context(), service, *saved), attempt)
		ctx = context.WithValue(ctx, providerUploadSchedulerKey{}, true)
		ctx = context.WithValue(ctx, mediaExecutionTaskKey{}, *saved)
		request := protocol.GenerationRequest{Images: []protocol.MediaReference{
			{Kind: "image", URL: server.URL + "/ref-first.png?worker=" + service.workerID, Metadata: map[string]any{"storageKey": "resource:first"}},
			{Kind: "image", URL: server.URL + "/ref-second.png?worker=" + service.workerID, Metadata: map[string]any{"storageKey": "resource:second"}},
		}}
		err = uploadProtocolMedia(ctx, input, adapter, &request)
		return request, err
	}
	if err := s.platformDomain().PauseProviderUploads(t.Context(), platformName, time.Minute); err != nil {
		t.Fatal(err)
	}
	if _, err := run(s); providerUploadDelay(err) <= 0 || downloads.Load() != 1 || len(uploaded) != 0 {
		t.Fatalf("upload admission ran before multipart preparation: downloads=%d uploads=%d err=%v", downloads.Load(), len(uploaded), err)
	}
	pacingWorker := &Service{repo: s.repo, dataDir: s.dataDir, workerID: "pacing", coordinator: platform.NewCoordinatorWithRedis(nil, "upload-pacing")}
	if _, err := run(pacingWorker); providerUploadDelay(err) <= 0 || len(uploaded) != 1 {
		t.Fatalf("second upload did not yield: uploads=%d err=%v", len(uploaded), err)
	}
	saved, err := s.repo.Task(task.ID)
	if err != nil || saved.ProviderUploadEncrypted == "" || strings.Contains(saved.ProviderUploadEncrypted, "provider.example") {
		t.Fatalf("task upload checkpoint is missing or exposed: %v", err)
	}
	restarted := &Service{repo: s.repo, dataDir: s.dataDir, workerID: "resumed", coordinator: platform.NewCoordinatorWithRedis(nil, "upload-resume")}
	request, err := run(restarted)
	if err != nil || len(uploaded) != 2 || downloads.Load() != 4 {
		t.Fatalf("resumed upload repeated previous work: downloads=%d uploads=%d err=%v", downloads.Load(), len(uploaded), err)
	}
	files := []string{<-uploaded, <-uploaded}
	if want := []string{"/ref-first.png", "/ref-second.png"}; !reflect.DeepEqual(files, want) {
		t.Fatalf("uploaded files = %v, want %v", files, want)
	}
	for i, image := range request.Images {
		if id := image.Metadata[protocol.MediaUploadIDKey]; id != "https://provider.example/uploaded"+files[i] {
			t.Fatalf("image %d uploaded id = %v", i, id)
		}
	}
}
