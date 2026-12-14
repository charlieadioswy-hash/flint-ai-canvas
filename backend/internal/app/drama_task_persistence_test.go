package app

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"
)

func TestDramaScriptTaskFallsBackToCurrentDefaultTextModel(t *testing.T) {
	const userID, projectID, episodeID = "user", "drama-project", "episode"
	const defaultModel, savedModel = "text-test", "text-saved"
	const savedLogicalID = "logical-saved"
	saved := DramaModelChoice{ChannelID: "channel", ModelKey: savedModel}
	for _, tc := range []struct {
		name                string
		choice              DramaModelChoice
		disableSaved        bool
		disableDefault      bool
		disableFrontend     bool
		disableAfterLookup  bool
		changeBeforeReserve map[string]any
		noProtocol          bool
		wantModel           string
		wantError           string
	}{
		{name: "model removed", choice: DramaModelChoice{ChannelID: "channel", ModelKey: "text-removed"}, wantModel: defaultModel},
		{name: "channel removed", choice: DramaModelChoice{ChannelID: "removed", ModelKey: savedModel}, wantModel: defaultModel},
		{name: "model disabled", choice: saved, disableSaved: true, wantModel: defaultModel},
		{name: "logical model removed", choice: DramaModelChoice{LogicalModelID: "removed-logical"}, wantModel: defaultModel},
		{name: "logical model route disabled", choice: DramaModelChoice{LogicalModelID: savedLogicalID}, disableSaved: true, wantModel: defaultModel},
		{name: "logical model catalog switched off", choice: DramaModelChoice{LogicalModelID: savedLogicalID}, disableFrontend: true, wantModel: defaultModel},
		{name: "logical model disabled after route lookup", choice: DramaModelChoice{LogicalModelID: savedLogicalID}, disableAfterLookup: true, wantModel: defaultModel},
		{name: "logical model disabled during admission", choice: DramaModelChoice{LogicalModelID: savedLogicalID}, changeBeforeReserve: map[string]any{"enabled": false}, wantModel: defaultModel},
		{name: "logical model revision changed during admission", choice: DramaModelChoice{LogicalModelID: savedLogicalID}, changeBeforeReserve: map[string]any{"active_revision_id": "new-revision"}, wantError: "所选模型已停用、归档或配置已更新"},
		{name: "model still available", choice: saved, wantModel: savedModel},
		{name: "protocol misconfigured", choice: saved, noProtocol: true, wantError: "指定的模型未配置请求协议"},
		{name: "no available default", choice: saved, disableSaved: true, disableDefault: true, wantError: "当前没有可用的默认文本模型"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, db, _, _ := creationTestService(t)
			if tc.choice.LogicalModelID != "" {
				features := defaultFeatureAvailability()
				features.FrontendModelsEnabled = true
				if _, err := s.UpdateFeatureAvailability(&model.User{ID: "admin", Role: model.UserRoleAdmin}, features); err != nil {
					t.Fatal(err)
				}
			}
			if tc.disableDefault {
				if err := db.Model(&model.ChannelModel{}).Where("id = ?", "cm").Update("enabled", false).Error; err != nil {
					t.Fatal(err)
				}
			}
			savedChannelModel := model.ChannelModel{
				ID: "cm-saved", ChannelID: "channel", ModelKey: savedModel, Capability: "text", SortOrder: 1,
				Protocol: model.ChannelInterfaceChatCompletion, Enabled: !tc.disableSaved,
				CapabilityConfigJSON: mustEncodeModelCapabilityConfig(t, DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceChatCompletion), savedModel)),
			}
			if tc.noProtocol {
				savedChannelModel.Protocol = ""
			}
			project := model.Project{ID: projectID, UserID: userID, Name: "分镜模型兜底", Status: model.ProjectStatusActive}
			p := model.DramaProduction{ProjectID: projectID, UserID: userID, GuideStep: model.DramaGuideStory, Status: model.DramaStatusRunning}
			settings := DramaSettings{Models: DramaModels{ScriptText: tc.choice}, TextThinking: DramaTextThinking{Script: "max"}}
			settings.Storyboard.SegmentMode = production.SegmentStory
			episode := model.DramaEpisode{ID: episodeID, ProjectID: projectID, Number: 1, Title: "第一集", Stage: model.DramaEpisodeScript,
				ChapterIDsJSON: `["chapter"]`, SettingsJSON: encodeDramaSettings(settings)}
			job := model.DramaJob{ID: "script-job", ProjectID: projectID, EpisodeID: episodeID, Kind: model.DramaJobScript, Status: model.DramaJobQueued}
			for _, row := range []any{
				&savedChannelModel,
				&model.ChannelModelPriceTier{ID: "tier-saved", ChannelModelID: savedChannelModel.ID, SelectorKey: "{}", SelectorJSON: "{}", BillingMode: "fixed_request", UnitPriceMicrocredits: 175, PriceConfigured: true, Enabled: true},
				&project, &p, &episode, &job,
				&model.ProjectUnit{ID: "chapter", ProjectID: projectID, Kind: model.ProjectUnitKindChapter, SourceText: "小林打开门，发现地上有一封信。"},
			} {
				if err := db.Create(row).Error; err != nil {
					t.Fatal(err)
				}
			}
			if tc.choice.LogicalModelID == savedLogicalID {
				logical := model.LogicalModel{
					ID: savedLogicalID, Code: savedLogicalID, Name: "Saved text model", Capability: "text",
					Enabled: true, ActiveRevisionID: "saved-revision", PricePolicy: "channel",
				}
				for _, row := range []any{
					&logical,
					&model.LogicalModelRevision{ID: logical.ActiveRevisionID, LogicalModelID: logical.ID, Version: 1, CapabilitySpecJSON: `{"version":1,"capability":"text"}`, DefaultOptionsJSON: `{}`},
					&model.LogicalModelRoute{ID: "saved-route", LogicalModelRevisionID: logical.ActiveRevisionID, ChannelModelID: savedChannelModel.ID, Enabled: true, Weight: 1},
				} {
					if err := db.Create(row).Error; err != nil {
						t.Fatal(err)
					}
				}
				s.routeCatalogTTL = time.Minute
				snapshot, err := s.routeCatalogSnapshot()
				if err != nil {
					t.Fatal(err)
				}
				cached, ok := snapshot.Models[savedLogicalID]
				wantRoutes := 1
				if tc.disableSaved {
					wantRoutes = 0
				}
				if !ok || len(cached.Routes) != wantRoutes {
					t.Fatalf("expected logical model in the directory with %d routes, got %+v", wantRoutes, cached)
				}
				if tc.disableAfterLookup {
					if err := db.Model(&logical).Update("enabled", false).Error; err != nil {
						t.Fatal(err)
					}
				}
				if tc.changeBeforeReserve != nil {
					changed := false
					if err := db.Callback().Query().After("gorm:query").Register("test:change-model-after-quote-route", func(tx *gorm.DB) {
						if changed || tx.Statement.Table != "logical_model_routes" || len(tx.Statement.Vars) != 1 || tx.Statement.Vars[0] != "saved-route" {
							return
						}
						changed = true
						if err := db.Model(&logical).Updates(tc.changeBeforeReserve).Error; err != nil {
							t.Error(err)
						}
					}); err != nil {
						t.Fatal(err)
					}
					t.Cleanup(func() {
						if !changed {
							t.Error("model did not change between pricing and reservation")
						}
					})
				}
				if tc.disableFrontend {
					features := defaultFeatureAvailability()
					features.FrontendModelsEnabled = false
					if _, err := s.UpdateFeatureAvailability(&model.User{ID: "admin", Role: model.UserRoleAdmin}, features); err != nil {
						t.Fatal(err)
					}
				}
			}
			run := &dramaRun{s: s, project: &project, production: &p, settings: parseDramaSettings(p.SettingsJSON)}
			task, skip, err := run.submitScript(&job, nil)
			var tasks []model.Task
			var orders []model.BillingOrder
			if readErr := db.Find(&tasks).Error; readErr != nil {
				t.Fatal(readErr)
			}
			if readErr := db.Find(&orders).Error; readErr != nil {
				t.Fatal(readErr)
			}
			if tc.wantError != "" {
				if skip || err == nil || !strings.Contains(err.Error(), tc.wantError) || len(tasks) != 0 || len(orders) != 0 {
					t.Fatalf("submit = %v, skip=%v, err=%v, tasks=%d, orders=%d", task, skip, err, len(tasks), len(orders))
				}
				return
			}
			if skip || err != nil || task == nil || len(tasks) != 1 || len(orders) != 1 {
				t.Fatalf("submit = %v, skip=%v, err=%v, tasks=%d, orders=%d", task, skip, err, len(tasks), len(orders))
			}
			storedTask, order := tasks[0], orders[0]
			var input canvasGenerationInput
			if err := json.Unmarshal([]byte(storedTask.InputJSON), &input); err != nil {
				t.Fatal(err)
			}
			if storedTask.Model != tc.wantModel || input.Config.ChannelID != "channel" || input.Config.Model != tc.wantModel || storedTask.LogicalModelID != "" {
				t.Fatalf("task model = %q, logical model = %q, provider config model = %q on %q", storedTask.Model, storedTask.LogicalModelID, input.Config.Model, input.Config.ChannelID)
			}
			if input.TextOptions.ThinkingLevel != "max" {
				t.Fatalf("task must keep the selected thinking level: %+v", input.TextOptions)
			}
			wantTier, wantPrice := "tier", int64(100)
			if tc.wantModel == savedModel {
				wantTier, wantPrice = "tier-saved", 175
			}
			if order.TaskID != task.ID || storedTask.BillingOrderID != order.ID || order.Model != tc.wantModel || order.PriceTierID != wantTier || order.AmountMicrocredits != wantPrice {
				t.Fatalf("billing order = model %q, tier %q, amount %d, task %q", order.Model, order.PriceTierID, order.AmountMicrocredits, order.TaskID)
			}
			storedEpisode, err := s.repo.DramaEpisode(projectID, episodeID)
			if err != nil || storedEpisode.SettingsJSON != episode.SettingsJSON {
				t.Fatalf("episode settings changed during task submission: %v", err)
			}
		})
	}
}

// 派发期间作业被取消：任务与作业绑定在同一事务里，绑定落空时任务一起回滚，不留下无人认领的任务。
func TestPersistDramaTaskRollsBackWhenJobChanged(t *testing.T) {
	svc, fake := newDramaTestService(t)
	project := createTestDrama(t, svc, DramaReviewAuto).Project.ID
	job := model.DramaJob{ID: newID(), ProjectID: project, Status: model.DramaJobQueued, Kind: model.DramaJobBible, Label: "作品圣经"}
	if err := fake.db.Create(&job).Error; err != nil {
		t.Fatal(err)
	}
	stale := job
	if err := fake.db.Model(&model.DramaJob{}).Where("id = ?", job.ID).Update("status", model.DramaJobCanceled).Error; err != nil {
		t.Fatal(err)
	}
	orphan := &model.Task{ID: newID(), UserID: "usr-drama", ProjectID: project, Type: "canvas_text", Status: model.TaskStatusQueued, InputJSON: "{}"}
	if _, err := svc.persistDramaTask(&stale, orphan, nil); !errors.Is(err, repository.ErrDramaJobChanged) {
		t.Fatalf("persist on canceled job = %v", err)
	}
	var count int64
	if err := fake.db.Model(&model.Task{}).Where("id = ?", orphan.ID).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("task must roll back with the failed binding: count=%d err=%v", count, err)
	}
	var stored model.DramaJob
	if err := fake.db.First(&stored, "id = ?", job.ID).Error; err != nil || stored.Status != model.DramaJobCanceled || stored.TaskID != "" {
		t.Fatalf("canceled job overwritten: %+v %v", stored, err)
	}

	if err := fake.db.Model(&model.DramaJob{}).Where("id = ?", job.ID).Update("status", model.DramaJobQueued).Error; err != nil {
		t.Fatal(err)
	}
	fresh := job
	task := &model.Task{ID: newID(), UserID: "usr-drama", ProjectID: project, Type: "canvas_text", Status: model.TaskStatusQueued, InputJSON: "{}"}
	if _, err := svc.persistDramaTask(&fresh, task, nil); err != nil {
		t.Fatal(err)
	}
	if err := fake.db.First(&stored, "id = ?", job.ID).Error; err != nil {
		t.Fatal(err)
	}
	if stored.Status != model.DramaJobRunning || stored.TaskID != task.ID || stored.StartedAt == nil || fresh.TaskID != task.ID {
		t.Fatalf("binding not stored: %+v", stored)
	}
	startedAt := *stored.StartedAt

	// 精简续任务：作业已在运行，换绑新任务时保留原开始时间。
	next := &model.Task{ID: newID(), UserID: "usr-drama", ProjectID: project, Type: "canvas_text", Status: model.TaskStatusQueued, InputJSON: "{}"}
	if _, err := svc.persistDramaTask(&fresh, next, nil); err != nil {
		t.Fatal(err)
	}
	if err := fake.db.First(&stored, "id = ?", job.ID).Error; err != nil {
		t.Fatal(err)
	}
	if stored.TaskID != next.ID || stored.StartedAt == nil || !stored.StartedAt.Equal(startedAt) {
		t.Fatalf("continuation must keep start time: %+v want %v", stored, startedAt)
	}
}

func TestPersistDramaTaskRejectsJobAfterGuideStepChanged(t *testing.T) {
	svc, fake := newDramaTestService(t)
	summary := createGuidedDrama(t, svc, DramaChapterInput{Title: "第一章", Text: "街区忽然来到森林。"})
	project := summary.Project.ID
	if err := fake.db.Model(&model.DramaProduction{}).Where("project_id = ?", project).Update("guide_step", model.DramaGuideStory).Error; err != nil {
		t.Fatal(err)
	}
	job := model.DramaJob{ID: newID(), ProjectID: project, Status: model.DramaJobQueued, Kind: model.DramaJobSegmentPrompt}
	if err := fake.db.Create(&job).Error; err != nil {
		t.Fatal(err)
	}
	// 调度已读到旧的排队作业，用户此时返回了资产阶段；不得提交属于剧本阶段的付费任务。
	if err := fake.db.Model(&model.DramaProduction{}).Where("project_id = ?", project).Update("guide_step", model.DramaGuideAssets).Error; err != nil {
		t.Fatal(err)
	}
	task := &model.Task{ID: newID(), UserID: "usr-drama", ProjectID: project, Type: "canvas_text", Status: model.TaskStatusQueued, InputJSON: "{}"}
	order := &model.BillingOrder{ID: newID(), UserID: task.UserID, TaskID: task.ID, IdempotencyKey: newID(), AmountMicrocredits: 100}
	if _, err := svc.persistDramaTask(&job, task, order); !errors.Is(err, repository.ErrDramaJobChanged) {
		t.Fatalf("wrong-step job must invalidate dispatch before task or billing writes: %v", err)
	}
	for _, row := range []any{&model.Task{}, &model.BillingOrder{}, &model.CreditLedgerEntry{}} {
		var count int64
		if err := fake.db.Model(row).Count(&count).Error; err != nil || count != 0 {
			t.Fatalf("wrong-step dispatch must not create task or billing rows: %T count=%d err=%v", row, count, err)
		}
	}
	var stored model.DramaJob
	if err := fake.db.First(&stored, "id = ?", job.ID).Error; err != nil || stored.Status != model.DramaJobQueued || stored.TaskID != "" {
		t.Fatalf("wrong-step dispatch must preserve the existing job: %+v %v", stored, err)
	}
}

func TestPersistDramaTaskRejectsStaleScriptContinuation(t *testing.T) {
	svc, db, _, _ := creationTestService(t)
	const projectID, episodeID, sourceTaskID = "script-project", "script-episode", "initial-task"
	job := model.DramaJob{ID: newID(), ProjectID: projectID, EpisodeID: episodeID, Kind: model.DramaJobScript,
		Status: model.DramaJobRunning, TaskID: sourceTaskID, PayloadJSON: `{"revision":1,"preview":true}`}
	for _, row := range []any{
		&model.DramaProduction{ProjectID: projectID, Status: model.DramaStatusRunning, GuideStep: model.DramaGuideCompleted},
		&model.DramaEpisode{ID: episodeID, ProjectID: projectID, Stage: model.DramaEpisodePrompts, Revision: 2},
		&job,
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	continuation := job
	continuation.PayloadJSON = `{"revision":1,"preview":true,"shotRetrySourceTaskId":"initial-task"}`
	task := &model.Task{ID: newID(), ProjectID: projectID, UserID: "user", Status: model.TaskStatusQueued, Type: "canvas_text"}
	order := &model.BillingOrder{ID: newID(), TaskID: task.ID, UserID: task.UserID, IdempotencyKey: newID(), AmountMicrocredits: 100}
	if _, err := svc.persistDramaTask(&continuation, task, order); !errors.Is(err, repository.ErrDramaJobChanged) {
		t.Fatalf("a continuation for an obsolete revision must be rejected: %v", err)
	}
	for _, row := range []any{&model.Task{}, &model.BillingOrder{}, &model.CreditLedgerEntry{}} {
		var count int64
		if err := db.Model(row).Count(&count).Error; err != nil || count != 0 {
			t.Fatalf("obsolete continuation created %T rows: %d, %v", row, count, err)
		}
	}
	var stored model.DramaJob
	if err := db.First(&stored, "id = ?", job.ID).Error; err != nil || stored.TaskID != sourceTaskID || stored.PayloadJSON != job.PayloadJSON {
		t.Fatalf("the original task binding must be preserved: %+v, %v", stored, err)
	}
}

func TestPersistDramaTaskHonorsPauseAfterQueueRead(t *testing.T) {
	svc, fake := newDramaTestService(t)
	projectID := createTestDrama(t, svc, DramaReviewAuto).Project.ID
	ordinary := model.DramaJob{ID: newID(), ProjectID: projectID, Status: model.DramaJobQueued, Kind: model.DramaJobSegmentPrompt, ShotID: newID()}
	if err := svc.repo.CreateDramaJobs([]model.DramaJob{ordinary}); err != nil {
		t.Fatal(err)
	}
	queued, err := svc.repo.DramaJobsByStatus(projectID, model.DramaJobQueued)
	if err != nil || len(queued) != 1 {
		t.Fatalf("read ordinary queue: %+v, %v", queued, err)
	}
	if _, err := svc.SetDramaRunning("usr-drama", projectID, false); err != nil {
		t.Fatal(err)
	}
	if err := fake.db.Create(&model.CreditAccount{UserID: "usr-drama", AvailableMicrocredits: 100}).Error; err != nil {
		t.Fatal(err)
	}
	task := &model.Task{ID: newID(), UserID: "usr-drama", ProjectID: projectID, Type: "canvas_text", Status: model.TaskStatusQueued, InputJSON: "{}"}
	order := &model.BillingOrder{ID: newID(), UserID: task.UserID, TaskID: task.ID, IdempotencyKey: task.ID, AmountMicrocredits: 100, Status: model.BillingStatusReserved}
	if _, err := svc.persistDramaTask(&queued[0], task, order); !errors.Is(err, repository.ErrDramaJobChanged) {
		t.Fatalf("stale dispatch after pause: %v", err)
	}
	if _, err := svc.repo.Task(task.ID); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("ordinary task lookup: %v", err)
	}
	if _, err := svc.repo.BillingOrder(order.ID); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("ordinary order lookup: %v", err)
	}
	stored, err := svc.repo.DramaJob(projectID, ordinary.ID)
	if err != nil || stored.Status != model.DramaJobQueued || stored.TaskID != "" {
		t.Fatalf("ordinary job after pause: %+v, %v", stored, err)
	}
	selected := model.DramaJob{ID: newID(), ProjectID: projectID, Status: model.DramaJobQueued, Kind: model.DramaJobSegmentPrompt, ShotID: newID(), RunWhilePaused: true}
	if err := svc.repo.CreateDramaJobs([]model.DramaJob{selected}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.persistDramaTask(&selected, task, order); err != nil {
		t.Fatalf("persist selected task while paused: %v", err)
	}
	persisted, err := svc.repo.Task(task.ID)
	if err != nil || persisted.Status != model.TaskStatusQueued || persisted.BillingOrderID != order.ID {
		t.Fatalf("selected task: %+v, %v", persisted, err)
	}
	bill, err := svc.repo.BillingOrder(order.ID)
	if err != nil || bill.TaskID != task.ID || bill.ReservedAmountMicrocredits != order.AmountMicrocredits {
		t.Fatalf("selected reservation: %+v, %v", bill, err)
	}
}

// 结算记录按 attempts_json 乐观锁写入：旧行的 NULL 也能匹配；已被改动的作业返回冲突，不改作品花费缓存。
func TestRecordDramaJobCostUsesOptimisticAttempts(t *testing.T) {
	svc, fake := newDramaTestService(t)
	project := createTestDrama(t, svc, DramaReviewAuto).Project.ID
	job := model.DramaJob{ID: newID(), ProjectID: project, Status: model.DramaJobRunning, Kind: model.DramaJobBible, TaskID: "task-a", Label: "作品圣经"}
	if err := fake.db.Create(&job).Error; err != nil {
		t.Fatal(err)
	}
	if err := fake.db.Exec("UPDATE drama_jobs SET attempts_json = NULL WHERE id = ?", job.ID).Error; err != nil {
		t.Fatal(err)
	}
	before := mustDramaProduction(t, svc, project).SpentMicrocredits
	recordDramaAttempt(&job, "task-a", string(model.TaskStatusSucceeded), "", 40)
	job.CostMicrocredits = 40
	if err := svc.repo.RecordDramaJobCost(&job, ""); err != nil {
		t.Fatalf("legacy NULL attempts must match: %v", err)
	}
	var stored model.DramaJob
	if err := fake.db.First(&stored, "id = ?", job.ID).Error; err != nil || stored.CostMicrocredits != 40 || !dramaAttemptRecorded(&stored, "task-a") {
		t.Fatalf("attempt not stored: %+v %v", stored, err)
	}
	if err := svc.repo.RecordDramaJobCost(&job, ""); !errors.Is(err, repository.ErrDramaJobChanged) {
		t.Fatalf("stale attempts must conflict: %v", err)
	}
	if after := mustDramaProduction(t, svc, project).SpentMicrocredits; after != before {
		t.Fatalf("job cost must not touch the production spend cache: %d -> %d", before, after)
	}
}

func TestDramaOrdinaryPromptCondensationWaitsForResume(t *testing.T) {
	service, upstream := newDramaTestService(t)
	const owner = "usr-drama"
	projectID := createTestDramaWithMedia(t, service, DramaReviewAuto, DramaMediaManual).Project.ID
	var promptJob model.DramaJob
	for range 20 {
		runDramaTicks(t, service, projectID, 1)
		jobs, err := service.repo.DramaJobsByStatus(projectID, model.DramaJobRunning)
		if err != nil {
			t.Fatal(err)
		}
		for _, job := range jobs {
			if job.Kind == model.DramaJobSegmentPrompt {
				promptJob = job
				break
			}
		}
		if promptJob.ID != "" {
			break
		}
	}
	if promptJob.ID == "" {
		t.Fatal("expected a submitted automatic prompt job")
	}
	result, err := json.Marshal(map[string]string{"text": strings.Repeat("字", dramaMaxSegmentPromptRunes+1)})
	if err != nil {
		t.Fatal(err)
	}
	if err := upstream.db.Model(&model.Task{}).Where("id = ?", promptJob.TaskID).Update("result_json", string(result)).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := service.SetDramaRunning(owner, projectID, false); err != nil {
		t.Fatal(err)
	}
	before := len(upstream.requests)
	runDramaTicks(t, service, projectID, 2)
	held, err := service.repo.DramaJob(projectID, promptJob.ID)
	if err != nil || held.TaskID != promptJob.TaskID || held.Status != model.DramaJobRunning || len(upstream.requests) != before {
		t.Fatalf("automatic condensation spent a task or lost the result during pause: %+v, %v", held, err)
	}
	if _, err := service.SetDramaRunning(owner, projectID, true); err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, service, projectID, 1)
	continued, err := service.repo.DramaJob(projectID, promptJob.ID)
	if err != nil || continued.TaskID == promptJob.TaskID || continued.Status != model.DramaJobRunning {
		t.Fatalf("automatic condensation did not continue from the saved result: %+v, %v", continued, err)
	}
}
