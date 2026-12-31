package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"

	"gorm.io/gorm"
)

// 短剧调度循环：每个运行中的项目按“同步任务结果 → 规划新工作 → 按优先级派发”推进。
// 所有状态都在数据库里，进程重启或多副本部署时由租约保证同一项目只被一个循环推进。

const (
	dramaTickInterval           = 3 * time.Second
	dramaLeaseTTL               = 2 * time.Minute
	dramaProjectsPerTick        = 20
	dramaEpisodeWindow          = 12
	dramaPlanBatchRunes         = 30000
	dramaPlanBatchChapters      = 12
	dramaBibleSampleRunes       = 40000
	dramaBudgetPauseReason      = "已达到预算上限，提高预算后可继续"
	dramaCreditsReason          = "积分不足，充值后点击继续制作"
	dramaPromptAutoRewriteLimit = 1
	dramaAttemptAutoRewrite     = "auto_rewrite"
)

var errDramaContinuationPaused = errors.New("制作已暂停，继续制作后自动精简")

var dramaWake = struct {
	once sync.Once
	ch   chan struct{}
}{}

func dramaWakeChannel() chan struct{} {
	dramaWake.once.Do(func() { dramaWake.ch = make(chan struct{}, 1) })
	return dramaWake.ch
}

func (s *Service) wakeDramaScheduler() {
	select {
	case dramaWakeChannel() <- struct{}{}:
	default:
	}
}

// wakeDramaAfterTask 在短剧任务进入终态后立即唤醒调度，回写结果和派发下一步不用等下一个轮询周期。
// 只看短剧提交的任务；分离式回查中的任务每 15 秒执行一次但仍未结束，不唤醒。
func (s *Service) wakeDramaAfterTask(taskID string, inputJSON string) {
	if !strings.Contains(inputJSON, `"drama_production"`) {
		return
	}
	task, err := s.repo.Task(taskID)
	if err != nil {
		return
	}
	switch task.Status {
	case model.TaskStatusSucceeded, model.TaskStatusFailed, model.TaskStatusCancelled:
		s.wakeDramaScheduler()
	}
}

func (s *Service) startDramaScheduler() {
	s.runWorkerLoop(func(ctx context.Context) {
		ticker := time.NewTicker(dramaTickInterval)
		defer ticker.Stop()
		for {
			s.tickDramaProductions(ctx)
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			case <-dramaWakeChannel():
			}
		}
	})
}

func (s *Service) tickDramaProductions(ctx context.Context) {
	if s.IsDraining() {
		return
	}
	s.finishDramaShotDeletions(ctx)
	productions, err := s.repo.RunningDramaProductions(dramaProjectsPerTick)
	if err != nil {
		slog.Warn("drama scheduler load failed", "error", err)
		return
	}
	for i := range productions {
		if ctx.Err() != nil {
			return
		}
		release, acquired, err := s.coordinator.Acquire(ctx, "drama:"+productions[i].ProjectID, 1, dramaLeaseTTL)
		if err != nil || !acquired {
			continue
		}
		if err := s.tickDrama(&productions[i]); err != nil {
			slog.Warn("drama tick failed", "project", productions[i].ProjectID, "error", err)
		}
		release()
	}
}

// dramaRun 是一次 tick 内的工作集，避免同一 tick 反复读库。
type dramaRun struct {
	s          *Service
	production *model.DramaProduction
	project    *model.Project
	settings   DramaSettings
	meta       dramaBibleMeta
	casts      []model.DramaCast
	castByID   map[string]*model.DramaCast
	active     map[string]bool
	// running 是各并发池（见 dramaDispatchPool）正在运行的作业数。
	running            map[string]int
	newJobs            []model.DramaJob
	episodeMedia       map[string]dramaEpisodeMediaSnapshot
	chapterOwners      dramaChapterOwners
	pendingShotDeletes map[string]bool
	// imageSizes 缓存本轮调度中“期望画幅 → 模型尺寸参数”的换算，避免每张参考图重复读取能力合同。
	imageSizes map[string]dramaImageRequest
}

type dramaEpisodeMediaSnapshot struct {
	requestedOnly bool
	released      bool
}

func dramaJobKey(kind, episodeID, shotID, castID string) string {
	if kind == model.DramaJobCastImage {
		// 主体图片仍是作品共享槽位，本集 ID 只记录生成配置来源。
		episodeID = ""
	}
	if kind == model.DramaJobCompose {
		kind = model.DramaJobRender
	}
	return kind + "|" + episodeID + "|" + shotID + "|" + castID
}

func (s *Service) tickDrama(productionRow *model.DramaProduction) error {
	fresh, err := s.repo.DramaProduction(productionRow.ProjectID)
	if err != nil {
		return err
	}
	productionRow = fresh
	project, err := s.repo.ProjectForUser(productionRow.UserID, productionRow.ProjectID)
	if err != nil {
		return err
	}
	run := &dramaRun{s: s, production: productionRow, project: project, settings: parseDramaSettings(productionRow.SettingsJSON), meta: parseDramaBibleMeta(productionRow.BibleJSON)}
	run.pendingShotDeletes, err = s.repo.PendingDramaShotEpisodes(project.ID)
	if err != nil {
		return err
	}
	if handled, err := run.tickAssetExtraction(); handled || err != nil {
		if err != nil {
			return err
		}
		return run.dispatchCompositions()
	}
	if productionRow.Status != model.DramaStatusRunning {
		// 暂停后已派发的任务仍会完成：照常回写结果（视频入库、抽尾帧），否则段会一直停在“生成中”，下一段也拿不到首帧。
		status := productionRow.Status
		if dramaGuideActive(productionRow) {
			if _, err := run.queuedJobsForGuide(); err != nil {
				return err
			}
		}
		if err := run.syncJobs(); err != nil {
			return err
		}
		if err := run.dispatchCompositions(); err != nil {
			return err
		}
		return run.saveProgress(status, run.production.Status != status)
	}
	previousStage, previousBible := run.production.Stage, run.production.BibleJSON
	if err := run.syncJobs(); err != nil {
		return err
	}
	if run.production.Status != model.DramaStatusRunning {
		if err := run.dispatchCompositions(); err != nil {
			return err
		}
		return run.saveProgress(model.DramaStatusRunning, true)
	}
	if run.production.Stage != previousStage || run.production.BibleJSON != previousBible {
		// 已收尾的文字任务不再回放，不能因后面的规划快照过期而丢失其作品进度。
		if err := s.repo.SaveDramaProductionProgress(run.production, model.DramaStatusRunning, false); err != nil {
			return err
		}
	}
	// 结果同步会递增引导版本；在读取规划输入前取得当前确认阶段与版本。
	current, err := s.repo.DramaProduction(run.project.ID)
	if err != nil {
		return err
	}
	run.production.GuideStep, run.production.Revision = current.GuideStep, current.Revision
	run.production.BudgetMicrocredits = current.BudgetMicrocredits
	run.production.MediaRequestsOnly, run.production.AssetsReleased = current.MediaRequestsOnly, current.AssetsReleased
	run.settings = parseDramaSettings(current.SettingsJSON)
	if err := run.loadCasts(); err != nil {
		return err
	}
	if err := run.plan(); err != nil {
		return err
	}
	if err := run.persistJobs(); errors.Is(err, repository.ErrDramaGuideChanged) {
		return nil
	} else if err != nil {
		return err
	}
	if err := run.dispatch(); err != nil {
		return err
	}
	now := time.Now()
	run.production.LastTickAt = &now
	return run.saveProgress(model.DramaStatusRunning, run.production.Status != model.DramaStatusRunning)
}

// 入队与引导编辑共用作品行锁：先编辑则旧规划作废，先入队则编辑会发现文字任务。
func (r *dramaRun) persistJobs() error {
	return r.persistPlannedJobs(false)
}

func (r *dramaRun) persistPlannedJobs(allowBudgetWaitingExtraction bool) error {
	return r.s.repo.Transaction(func(tx *repository.Repository) error {
		current, err := tx.DramaProductionForUpdate(r.project.ID)
		if err != nil {
			return err
		}
		if scoped, err := tx.DramaAssetExtractionJobs(r.project.ID, model.DramaJobQueued, model.DramaJobRunning); err != nil {
			return err
		} else if len(scoped) > 0 && (!allowBudgetWaitingExtraction || !dramaExtractionWaitingForBudget(scoped)) {
			return repository.ErrDramaGuideChanged
		}
		if allowBudgetWaitingExtraction && current.Status != model.DramaStatusRunning {
			return repository.ErrDramaGuideChanged
		}
		if (dramaGuideActive(current) || dramaGuideActive(r.production)) && (current.GuideStep != r.production.GuideStep || current.Revision != r.production.Revision) {
			return repository.ErrDramaGuideChanged
		}
		// Exact requests acquire this same lock. An auto plan built before their scope restriction must never enter the queue afterward.
		if current.MediaRequestsOnly != r.production.MediaRequestsOnly || current.AssetsReleased != r.production.AssetsReleased {
			return repository.ErrDramaGuideChanged
		}
		if r.episodeMedia != nil {
			episodes, err := tx.DramaEpisodes(r.project.ID)
			if err != nil {
				return err
			}
			for _, episode := range episodes {
				if snapshot, ok := r.episodeMedia[episode.ID]; ok && (snapshot.requestedOnly != episode.VideoRequestsOnly || snapshot.released != episode.MediaReleased) {
					return repository.ErrDramaGuideChanged
				}
			}
		}
		// 重试可能在 syncJobs 快照之后恢复原作业；入队时重新检查，避免同槽位重复派发和计费。
		activeJobs, err := tx.DramaJobsByStatus(r.project.ID, model.DramaJobQueued, model.DramaJobRunning)
		if err != nil {
			return err
		}
		active := make(map[string]bool, len(activeJobs))
		for _, job := range activeJobs {
			active[dramaJobKey(job.Kind, job.EpisodeID, job.ShotID, job.CastID)] = true
		}
		pending := make([]model.DramaJob, 0, len(r.newJobs))
		for _, job := range r.newJobs {
			key := dramaJobKey(job.Kind, job.EpisodeID, job.ShotID, job.CastID)
			if !active[key] {
				pending = append(pending, job)
				active[key] = true
			}
		}
		return tx.CreateDramaJobs(pending)
	})
}

func (r *dramaRun) loadCasts() error {
	if r.castByID != nil {
		return nil
	}
	casts, err := r.s.repo.DramaCasts(r.production.ProjectID)
	if err != nil {
		return err
	}
	r.casts = casts
	r.castByID = make(map[string]*model.DramaCast, len(casts))
	for i := range r.casts {
		r.castByID[r.casts[i].ID] = &r.casts[i]
	}
	return nil
}

// syncJobs 读取已派发任务的终态并写回业务对象。
func (r *dramaRun) syncJobs() error {
	jobs, err := r.s.repo.DramaJobsByStatus(r.project.ID, model.DramaJobQueued, model.DramaJobRunning, model.DramaJobFailed)
	if err != nil {
		return err
	}
	r.active = map[string]bool{}
	r.running = map[string]int{}
	for i := range jobs {
		job := &jobs[i]
		condenseHeld := false
		if job.Status == model.DramaJobFailed {
			// 暂停后掉出运行中列表的可恢复失败：拉回运行并重新排队下载/保存。
			if err := r.recoverFailedJobMedia(job); err != nil {
				var deferred *dramaSyncDeferred
				if !errors.As(err, &deferred) {
					return err
				}
				slog.Warn("drama recoverable job sync deferred", "project", r.project.ID, "job", job.ID, "error", deferred.err)
			}
		}
		if job.Status == model.DramaJobRunning {
			if err := r.syncRunningJob(job); err != nil {
				var deferred *dramaSyncDeferred
				if !errors.As(err, &deferred) {
					return err
				}
				// 任务或账单暂时读不到、或订单还没结算：本作业保持运行、下一轮再读，不按失败或 0 花费落账。
				// 不中断本轮，前面已回写的作业花费随本轮进度一起保存。等待结算与后台抽尾帧是正常过程，不记告警。
				var pending *dramaPendingBilling
				var tail *dramaPendingTail
				condenseHeld = errors.Is(deferred.err, errDramaContinuationPaused)
				if !errors.As(deferred.err, &pending) && !errors.As(deferred.err, &tail) && !errors.Is(deferred.err, repository.ErrDramaBudgetInsufficient) && !errors.Is(deferred.err, errDramaContinuationPaused) {
					slog.Warn("drama job sync deferred", "project", r.project.ID, "job", job.ID, "error", deferred.err)
				}
			}
		}
		if job.Status == model.DramaJobQueued || job.Status == model.DramaJobRunning {
			r.active[dramaJobKey(job.Kind, job.EpisodeID, job.ShotID, job.CastID)] = true
			if job.Status == model.DramaJobRunning && !condenseHeld {
				r.running[dramaDispatchPool(job.Kind)]++
			}
		}
	}
	return nil
}

// dramaTaskMediaRecoveryRetryable 表示失败任务仍有作品恢复检查点且未用尽自动重试窗口。
func (s *Service) dramaTaskMediaRecoveryRetryable(task *model.Task) bool {
	if task == nil || task.Status != model.TaskStatusFailed || strings.TrimSpace(task.MediaRecoveryJSON) == "" {
		return false
	}
	checkpoint, err := s.decodeMediaCheckpoint(task)
	if err != nil {
		return false
	}
	return checkpoint.Attempts < len(mediaRecoveryDelays) && time.Since(checkpoint.StartedAt) < 20*time.Minute
}

// recoverFailedJobMedia 把“上游已成功、本地保存失败”的作业重新置为运行并排队恢复下载。
func (r *dramaRun) recoverFailedJobMedia(job *model.DramaJob) error {
	if strings.TrimSpace(job.TaskID) == "" {
		return nil
	}
	task, err := r.s.repo.Task(job.TaskID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil
		}
		return &dramaSyncDeferred{err: err}
	}
	if !r.s.dramaTaskMediaRecoveryRetryable(task) {
		return nil
	}
	if err := r.s.repo.RequeueTaskMediaRecovery(task, task.MediaRecoveryJSON); err != nil {
		if errors.Is(err, repository.ErrTaskStateConflict) {
			return nil
		}
		return &dramaSyncDeferred{err: err}
	}
	job.Status, job.Error, job.FinishedAt = model.DramaJobRunning, "", nil
	if err := r.s.repo.SaveDramaJob(job); err != nil {
		return err
	}
	switch job.Kind {
	case model.DramaJobCastImage:
		var payload dramaRevisionPayload
		_ = json.Unmarshal([]byte(job.PayloadJSON), &payload)
		_, _ = r.s.repo.UpdateDramaCastImageRevision(job.CastID, payload.Revision, []string{model.DramaMediaFailed}, map[string]any{"image_status": model.DramaMediaRunning})
	case model.DramaJobSegmentVideo:
		var payload dramaRevisionPayload
		_ = json.Unmarshal([]byte(job.PayloadJSON), &payload)
		_, _ = r.s.repo.UpdateDramaSegmentVideoRevision(job.ShotID, payload.Revision, payload.VideoRevision, map[string]any{"video_status": model.DramaMediaRunning, "video_error": ""})
	}
	r.s.wakeTaskDispatcher()
	return nil
}

// dramaSyncDeferred 表示作业的任务或账单暂时读不到（如数据库繁忙），本轮跳过、下一轮重读。
type dramaSyncDeferred struct{ err error }

func (e *dramaSyncDeferred) Error() string { return e.err.Error() }

func (r *dramaRun) syncRunningJob(job *model.DramaJob) error {
	task, err := r.s.repo.Task(job.TaskID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		if dramaScriptRetrySource(job) != "" {
			return r.finishJobResult(job, r.applyScript(job, nil))
		}
		return r.failJob(job, "任务记录丢失")
	}
	if err != nil {
		// 读库出错不等于任务丢失：已付费的生成结果可能还在，不能直接判失败。
		return &dramaSyncDeferred{err: err}
	}
	switch task.Status {
	case model.TaskStatusSucceeded:
		if err := r.settleTaskAttempt(job, task, ""); err != nil {
			return err
		}
		if reading, err := dramaJobSkillReading(job); err != nil {
			return err
		} else if reading != nil {
			return r.queueDramaSkillWriter(job, reading, task.ID)
		}
		return r.finishJobResult(job, r.applyJob(job, task))
	case model.TaskStatusFailed, model.TaskStatusCancelled:
		// 上游已出结果、仅本地下载/保存失败：若仍有自动重试额度则重新排队恢复，
		// 不把设定/段标失败，也不因作品暂停而丢掉已付费结果。
		if task.Status == model.TaskStatusFailed && r.s.dramaTaskMediaRecoveryRetryable(task) {
			if err := r.s.repo.RequeueTaskMediaRecovery(task, task.MediaRecoveryJSON); err != nil {
				if !errors.Is(err, repository.ErrTaskStateConflict) {
					return &dramaSyncDeferred{err: err}
				}
			} else {
				r.s.wakeTaskDispatcher()
			}
			return nil
		}
		if err := r.settleTaskAttempt(job, task, firstNonEmpty(task.Error, "生成失败")); err != nil {
			return err
		}
		if dramaScriptRetrySource(job) != "" {
			return r.finishJobResult(job, r.applyScript(job, nil))
		}
		if retried, err := r.scheduleMediaRetry(job, task); err != nil || retried {
			return err
		}
		return r.failJob(job, firstNonEmpty(publicTaskMessage(task.Error, task.Model), "生成失败"))
	}
	return nil
}

func (r *dramaRun) finishJobResult(job *model.DramaJob, applyErr error) error {
	if applyErr != nil {
		var deferred *dramaSyncDeferred
		if errors.As(applyErr, &deferred) {
			return applyErr
		}
		var next *dramaJobContinued
		if errors.As(applyErr, &next) {
			if job.TaskID == next.taskID {
				return nil
			}
			previousTaskID := job.TaskID
			job.TaskID, job.CostMicrocredits = next.taskID, 0
			return r.s.repo.BindDramaJobTask(job, model.DramaJobRunning, previousTaskID)
		}
		var issue *dramaResultIssue
		if errors.As(applyErr, &issue) {
			return r.failJob(job, issue.message)
		}
		var textIssue *dramaTextOutputIssue
		if errors.As(applyErr, &textIssue) {
			return r.resolveInvalidTextOutput(job, textIssue)
		}
		return r.failJob(job, "结果处理失败（保留原任务，重试不重复生成）："+applyErr.Error())
	}
	now := time.Now()
	job.Status, job.FinishedAt, job.Error = model.DramaJobSucceeded, &now, ""
	return r.s.repo.SaveDramaJob(job)
}

// settleTaskAttempt 在应用结果前先落库本次任务的去重记录与作业花费，中断恢复时不会重复记账。
// 写入冲突（作业已被取消或重试）或数据库错误时本轮跳过该作业，下一轮重新读取，不中断其他作业。
func (r *dramaRun) settleTaskAttempt(job *model.DramaJob, task *model.Task, reason string) error {
	if dramaAttemptRecorded(job, task.ID) {
		return nil
	}
	cost, err := r.taskCost(task)
	if err != nil {
		return &dramaSyncDeferred{err: err}
	}
	previousAttempts := job.AttemptsJSON
	job.CostMicrocredits = cost
	recordDramaAttempt(job, task.ID, string(task.Status), reason, cost)
	// 先原子保存去重记录与作品花费，再处理结果；中断恢复只重做结果应用。
	if err := r.s.repo.RecordDramaJobCost(job, previousAttempts); err != nil {
		job.AttemptsJSON = previousAttempts
		return &dramaSyncDeferred{err: err}
	}
	r.production.SpentMicrocredits += cost
	return nil
}

// dramaResultIssue 是生成结果本身不合格（例如参考图画幅不符）：任务已成功结算，失败原因原样展示给用户。
type dramaResultIssue struct{ message string }

func (e *dramaResultIssue) Error() string { return e.message }

// dramaJobContinued 表示结果需要同一作业再跑一轮（例如段提示词超长时自动精简），taskID 是已提交的新任务。
type dramaJobContinued struct{ taskID string }

func (e *dramaJobContinued) Error() string { return "作业继续运行：" + e.taskID }

// dramaTextOutputIssue 表示文本模型已经返回结果，但分镜或段提示词需要重新生成。
// 这类错误只允许自动重写一次，额度、权限和模型能力错误仍进入待处理。
type dramaTextOutputIssue struct {
	message           string
	condenseExhausted bool
	timingConflict    bool
}

func (e *dramaTextOutputIssue) Error() string { return e.message }

func (r *dramaRun) resolveInvalidTextOutput(job *model.DramaJob, issue *dramaTextOutputIssue) error {
	var payload dramaRevisionPayload
	if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil {
		return err
	}
	next := *job
	retainScript := job.Kind == model.DramaJobScript && (payload.TimingFailed || issue.timingConflict)
	if retainScript {
		payload.TimingFailed = true
		encoded, err := json.Marshal(payload)
		if err != nil {
			return err
		}
		next.PayloadJSON = string(encoded)
	} else {
		next.TaskID = ""
	}
	if !retainScript && job.Attempt < dramaPromptAutoRewriteLimit && !issue.condenseExhausted {
		next.Status, next.Error, next.StartedAt, next.FinishedAt = model.DramaJobQueued, "", nil, nil
		next.Attempt++
		recordDramaAttempt(&next, "", dramaAttemptAutoRewrite, issue.message, 0)
	} else {
		now := time.Now()
		next.Status, next.Error, next.FinishedAt = model.DramaJobFailed, issue.message, &now
		if job.Attempt > 0 && !retainScript {
			next.Error = "自动重写后仍未通过：" + issue.message
		}
	}
	var err error
	if job.Kind == model.DramaJobScript {
		err = r.s.repo.WithDramaEpisodeRevision(job.ProjectID, job.EpisodeID, payload.Revision, func(repo *repository.Repository) error {
			if err := repo.BindDramaJobTask(&next, job.Status, job.TaskID); err != nil {
				return err
			}
			if next.Status == model.DramaJobFailed {
				_, err := repo.UpdateDramaEpisodeIfRevision(job.EpisodeID, payload.Revision, map[string]any{"error": truncateRunes(next.Error, 300)})
				return err
			}
			return nil
		})
	} else {
		err = r.s.repo.ResolveInvalidDramaPrompt(&next, job.TaskID, payload.Revision)
	}
	if errors.Is(err, repository.ErrDramaSegmentChanged) || errors.Is(err, repository.ErrDramaEpisodeRevisionConflict) {
		next = *job
		now := time.Now()
		next.Status, next.FinishedAt = model.DramaJobCanceled, &now
		err = r.s.repo.BindDramaJobTask(&next, job.Status, job.TaskID)
	}
	if err != nil {
		return &dramaSyncDeferred{err: err}
	}
	*job = next
	return nil
}

// taskCost 是任务实际扣费：已结算记实收（不含差额退回），已退回记 0。
// 订单还没结算时返回 dramaPendingBilling，由调用方推迟到下一轮；待人工核对（uncertain）或任务结束超过
// dramaBillingSettleGrace 仍未结算时按冻结额记，避免作业无限等待。读账单出错同样推迟，不按 0 记账。
func (r *dramaRun) taskCost(task *model.Task) (int64, error) {
	if task.BillingOrderID == "" {
		return 0, nil
	}
	order, err := r.s.repo.BillingOrder(task.BillingOrderID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	charged, held, settled := dramaOrderSpend(*order)
	if settled {
		return charged, nil
	}
	if order.Status != model.BillingStatusUncertain && time.Since(dramaTaskFinishedAt(task)) < dramaBillingSettleGrace {
		return 0, &dramaPendingBilling{orderID: order.ID}
	}
	return held, nil
}

// failJob 让失败落到具体镜头或设定上，进入“待处理”而不是卡住整条流水线。
func (r *dramaRun) failJob(job *model.DramaJob, reason string) error {
	previousStatus := job.Status
	now := time.Now()
	job.Status, job.FinishedAt, job.Error = model.DramaJobFailed, &now, truncateRunes(reason, 500)
	if err := r.s.repo.BindDramaJobTask(job, previousStatus, job.TaskID); err != nil {
		if errors.Is(err, repository.ErrDramaJobChanged) {
			return nil
		}
		return err
	}
	switch job.Kind {
	case model.DramaJobBible, model.DramaJobPlan:
		if scope, _ := dramaAssetExtraction(job); scope != nil {
			return nil
		}
		r.production.Status = model.DramaStatusPaused
		r.production.PauseReason = "作品改编失败：" + truncateRunes(reason, 200)
	case model.DramaJobCastImage:
		var payload dramaRevisionPayload
		if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil {
			return err
		}
		// 自动补图派发失败时，主体可能还没从空状态切到 running。
		_, err := r.s.repo.UpdateDramaCastImageRevision(job.CastID, payload.Revision, []string{"", model.DramaMediaQueued, model.DramaMediaRunning}, map[string]any{"image_status": model.DramaMediaFailed})
		return err
	case model.DramaJobSegmentPrompt:
		var payload dramaRevisionPayload
		_ = json.Unmarshal([]byte(job.PayloadJSON), &payload)
		_, err := r.s.repo.UpdateDramaSegmentRevision(job.ShotID, payload.Revision, map[string]any{"prompt_status": model.DramaMediaFailed, "prompt_error": truncateRunes(reason, 300)})
		return err
	case model.DramaJobScript, model.DramaJobRender, model.DramaJobCompose:
		if job.Kind == model.DramaJobScript {
			var payload dramaRevisionPayload
			if json.Unmarshal([]byte(job.PayloadJSON), &payload) == nil && payload.Preview {
				return nil
			}
		}
		if episode, err := r.s.repo.DramaEpisode(r.project.ID, job.EpisodeID); err == nil {
			var payload dramaRenderRevision
			if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil {
				return err
			}
			if job.Kind == model.DramaJobCompose && (payload.Incomplete || episode.Stage != model.DramaEpisodeRender) {
				return nil
			}
			_, err = r.s.repo.UpdateDramaEpisodeIfRevision(episode.ID, payload.Revision, map[string]any{"error": truncateRunes(reason, 300)})
			return err
		}
	case model.DramaJobSegmentVideo:
		var payload dramaRevisionPayload
		_ = json.Unmarshal([]byte(job.PayloadJSON), &payload)
		_, err := r.s.repo.UpdateDramaSegmentVideoRevision(job.ShotID, payload.Revision, payload.VideoRevision, map[string]any{"video_status": model.DramaMediaFailed, "video_error": truncateRunes(reason, 500)})
		return err
	}
	return nil
}

// recordDramaAttempt 追加一次提交记录；最多保留最近 20 次，供队列详情回看历次请求。
func recordDramaAttempt(job *model.DramaJob, taskID, status, reason string, cost int64) {
	var attempts []DramaJobAttempt
	_ = json.Unmarshal([]byte(job.AttemptsJSON), &attempts)
	if taskID != "" {
		for _, attempt := range attempts {
			if attempt.TaskID == taskID {
				return
			}
		}
	}
	attempts = append(attempts, DramaJobAttempt{TaskID: taskID, Status: status, Error: truncateRunes(reason, 500), CostMicrocredits: cost, At: time.Now().Format(time.RFC3339)})
	if len(attempts) > 20 {
		attempts = attempts[len(attempts)-20:]
	}
	encoded, _ := json.Marshal(attempts)
	job.AttemptsJSON = string(encoded)
}

func dramaAttemptRecorded(job *model.DramaJob, taskID string) bool {
	var attempts []DramaJobAttempt
	_ = json.Unmarshal([]byte(job.AttemptsJSON), &attempts)
	for _, a := range attempts {
		if a.TaskID == taskID {
			return true
		}
	}
	return false
}

func (r *dramaRun) enqueue(kind, episodeID, shotID, castID string, priority int, label string, payload any) (bool, error) {
	allowed, err := dramaGuideAllowsScopedJob(r.s.repo, r.production, model.DramaJob{Kind: kind, EpisodeID: episodeID, ShotID: shotID})
	if err != nil || !allowed {
		return false, err
	}
	if r.active == nil {
		r.active = map[string]bool{}
	}
	key := dramaJobKey(kind, episodeID, shotID, castID)
	if r.active[key] {
		return false, nil
	}
	r.active[key] = true
	now := time.Now()
	job := model.DramaJob{ID: newID(), ProjectID: r.project.ID, Status: model.DramaJobQueued, Kind: kind, EpisodeID: episodeID, ShotID: shotID, CastID: castID, Priority: priority, Label: truncateRunes(label, 200), CreatedAt: now, UpdatedAt: now}
	if payload != nil {
		encoded, _ := json.Marshal(payload)
		job.PayloadJSON = string(encoded)
	}
	r.newJobs = append(r.newJobs, job)
	return true, nil
}

type dramaPlanPayload struct {
	Start         int    `json:"start"`
	End           int    `json:"end"`
	InvalidOutput string `json:"invalidOutput,omitempty"`
}

// plan 根据业务对象的当前状态推导需要的工作；它是幂等的，重复执行只会跳过已排队项。
func (r *dramaRun) planCastImages(allowImplicit bool) error {
	for i := range r.casts {
		cast := &r.casts[i]
		// 旧版自动制作会留下版本为 0 的草稿。手工创建或导入的素材仍需用户明确请求生图。
		legacyDraft := cast.ImageStatus == model.DramaMediaDraft && cast.Revision == 0 && cast.SourceCastID == "" && !r.manualMedia() && !r.production.MediaRequestsOnly
		requested := cast.ImageStatus == model.DramaMediaQueued || (allowImplicit && (cast.ImageStatus == "" || legacyDraft) && r.assetsReleased() && !dramaGuideActive(r.production))
		if !requested || cast.Locked {
			continue
		}
		if cast.ImageStatus != model.DramaMediaQueued && !dramaCastHasImageDefinition(*cast) {
			// 仅在已有设计依据时自动补图，明确排队的旧任务仍可继续。
			continue
		}
		// 造型以角色本体参考图为底图：本体失败或已删除时直接落失败，避免每轮重复排队又被取消。
		if cast.ParentID != "" {
			base, baseErr := r.s.repo.DramaCast(r.project.ID, cast.ParentID)
			switch {
			case errors.Is(baseErr, gorm.ErrRecordNotFound):
				if err := r.failCastLook(cast, "角色本体已被删除，无法生成造型参考图"); err != nil {
					return err
				}
				continue
			case baseErr != nil:
				return baseErr
			case base.ImageStatus == model.DramaMediaFailed:
				if err := r.failCastLook(cast, "角色本体参考图生成失败，请先重试本体"); err != nil {
					return err
				}
				continue
			case base.ImageStatus != model.DramaMediaReady:
				// 本体排队、生成中或尚未请求：造型先不排队，等本体就绪后的下一轮再排。
				continue
			}
		}
		if _, err := r.enqueue(model.DramaJobCastImage, cast.ImageEpisodeID, "", cast.ID, castImagePriority(cast.Position), "参考图："+cast.Name, nil); err != nil {
			return err
		}
	}
	return nil
}

func (r *dramaRun) plan() error {
	p := r.production
	if p.GuideStep == model.DramaGuideConfiguring {
		return nil
	}
	if p.Stage == model.DramaStageBible {
		_, err := r.enqueue(model.DramaJobBible, "", "", "", dramaPriorityBible, "建立作品圣经：角色、场景与风格", nil)
		return err
	}
	if err := r.planCastImages(true); err != nil {
		return err
	}
	if p.GuideStep == model.DramaGuideAssets {
		return nil
	}
	chapters, err := r.s.repo.DramaChapterSummaries(r.project.ID)
	if err != nil {
		return err
	}
	if !p.PlanDone {
		if p.PlanCursor >= len(chapters) {
			p.PlanDone = true
		} else if r.settings.EpisodeMode == DramaEpisodeModeChapter {
			// 规划中途改成按章分集：剩余章节直接分组建集，在途的规划结果因游标前移作废。
			if err := r.groupRemainingChapters(chapters); err != nil {
				return err
			}
		} else if !r.active[dramaJobKey(model.DramaJobPlan, "", "", "")] {
			end, runes := p.PlanCursor, 0
			for end < len(chapters) && end-p.PlanCursor < dramaPlanBatchChapters && (runes == 0 || runes+chapters[end].WordCount <= dramaPlanBatchRunes) {
				runes += chapters[end].WordCount
				end++
			}
			if _, err := r.enqueue(model.DramaJobPlan, "", "", "", dramaPriorityPlan, fmt.Sprintf("分集规划：第 %d-%d 章", p.PlanCursor+1, end), dramaPlanPayload{Start: p.PlanCursor, End: end}); err != nil {
				return err
			}
		}
	}
	episodes, err := r.s.repo.DramaEpisodes(r.project.ID)
	if err != nil {
		return err
	}
	r.episodeMedia = make(map[string]dramaEpisodeMediaSnapshot, len(episodes))
	r.chapterOwners = make(dramaChapterOwners, len(chapters))
	for _, episode := range episodes {
		r.episodeMedia[episode.ID] = dramaEpisodeMediaSnapshot{requestedOnly: episode.VideoRequestsOnly, released: episode.MediaReleased}
		r.chapterOwners.add(episode.ID, episode.ChapterIDsJSON)
	}
	inFlight := 0

	for i := range episodes {
		episode := &episodes[i]
		// 等待放行生图或等待逐镜生成视频的集不占文本制作窗口，后续集剧本可以先写出来供审阅。
		if episode.Stage != model.DramaEpisodeDraft && episode.Stage != model.DramaEpisodeQueued && episode.Stage != model.DramaEpisodeDone && episode.Stage != model.DramaEpisodeReview && episode.Stage != model.DramaEpisodeVideo && !r.mediaHeld(episode) {
			inFlight++
		}
	}
	allDone := p.PlanDone && len(episodes) > 0
	started := 0
	for i := range episodes {
		episode := &episodes[i]
		if episode.Stage == model.DramaEpisodeDraft {
			continue
		}
		started++
		if episode.Stage != model.DramaEpisodeDone || episode.FinalStale {
			allDone = false
		}
		loadedStage := episode.Stage
		if r.pendingShotDeletes[episode.ID] {
			continue
		}
		if loadedStage == model.DramaEpisodeDone && !episode.FinalStale {
			continue
		}
		if episode.Stage == model.DramaEpisodeQueued {
			if inFlight >= dramaEpisodeWindow {
				continue
			}
			episode.Stage = model.DramaEpisodeScript
			inFlight++
		}
		if err := r.advanceEpisode(episode, loadedStage); err != nil {
			return err
		}
	}
	// 完整视频提示词只花文本费用，剧本一写好就撰写，不受手动生图放行限制。
	segments, err := r.s.repo.PendingDramaSegments(r.project.ID)
	if err != nil {
		return err
	}
	episodeByID := map[string]model.DramaEpisode{}
	for _, episode := range episodes {
		episodeByID[episode.ID] = episode
	}
	for _, segment := range segments {
		episode := episodeByID[segment.EpisodeID]
		if r.pendingShotDeletes[episode.ID] {
			continue
		}
		if episode.RewriteReviewRequired && episode.Stage == model.DramaEpisodeScript {
			continue
		}
		number := episode.Number
		if _, err := r.enqueue(model.DramaJobSegmentPrompt, segment.EpisodeID, segment.ID, "", segmentPriority(dramaRankPrompt, number, segment.SegmentIndex), fmt.Sprintf("第 %d 集第 %d 段 视频提示词", number, segment.SegmentIndex+1), nil); err != nil {
			return err
		}
		allDone = false
	}
	// 造型可能还在等待本体，尚未创建作业；已请求的资产与活跃作业都收尾后才能结束调度。
	for _, cast := range r.casts {
		if !cast.Locked && mediaBusyStatus(cast.ImageStatus) {
			allDone = false
			break
		}
	}
	if allDone && started > 0 && len(r.active) == 0 {
		p.Status, p.Stage = model.DramaStatusCompleted, model.DramaStageDone
	}
	return nil
}

// failCastLook 把等待本体的造型落为失败，并写一条失败作业供「待处理」展示原因；
// 按造型版本号更新，同一次失败只落一条记录。
func (r *dramaRun) failCastLook(cast *model.DramaCast, reason string) error {
	applied, err := r.s.repo.UpdateDramaCastRevision(cast.ID, cast.Revision, map[string]any{"image_status": model.DramaMediaFailed})
	if err != nil || !applied {
		return err
	}
	cast.ImageStatus = model.DramaMediaFailed
	now := time.Now()
	job := model.DramaJob{
		ID: newID(), ProjectID: r.project.ID, Status: model.DramaJobFailed, Kind: model.DramaJobCastImage, CastID: cast.ID,
		Priority: castImagePriority(cast.Position), Label: truncateRunes("参考图："+cast.Name, 200), Error: truncateRunes(reason, 500),
		CreatedAt: now, UpdatedAt: now, FinishedAt: &now,
	}
	r.newJobs = append(r.newJobs, job)
	return nil
}

func (r *dramaRun) manualMedia() bool { return r.settings.MediaMode == DramaMediaManual }

func (r *dramaRun) assetsReleased() bool {
	return (!r.manualMedia() && !r.production.MediaRequestsOnly) || r.production.AssetsReleased
}

// mediaHeld 表示用户尚未放行本集的参考图和段视频。
func (r *dramaRun) mediaHeld(episode *model.DramaEpisode) bool {
	return dramaMediaHeld(r.settings, r.production, episode)
}

func dramaMediaHeld(settings DramaSettings, p *model.DramaProduction, e *model.DramaEpisode) bool {
	return e.RewriteReviewRequired || (e.VideoRequestsOnly || ((settings.MediaMode == DramaMediaManual || p.MediaRequestsOnly) && !e.MediaReleased)) && (e.Stage == model.DramaEpisodePrompts || e.Stage == model.DramaEpisodeReview || e.Stage == model.DramaEpisodeVideo)
}

func (r *dramaRun) sampleBlocked(episode *model.DramaEpisode) bool {
	return r.settings.ReviewMode == DramaReviewSample && !r.production.SampleApproved && episode.Number != 1
}

func (r *dramaRun) needsReview(e *model.DramaEpisode) bool {
	return r.settings.ReviewMode == DramaReviewEvery && !e.Approved
}

// advanceEpisode 推进单集：剧本 → 段提示词 → 审阅 → 段视频 → 成片。
func (r *dramaRun) advanceEpisode(e *model.DramaEpisode, loadedStage string) error {
	label := fmt.Sprintf("第 %d 集", e.Number)
	segments, err := r.s.repo.DramaSegments(e.ID)
	if err != nil {
		return err
	}
	// 从画布采用的视频可能只写入了视频（Agent 在事务内采用不做存储 IO），尾帧在后台补抽，不阻塞调度循环；
	// 补抽结果按段版本写回，完成后唤醒调度，下一段在下一轮拿到首帧。
	started := false
	for _, segment := range segments {
		if segment.VideoStatus != model.DramaMediaReady || segment.VideoResourceID == "" || segment.TailFrameResourceID != "" {
			continue
		}
		s, userID, segment := r.s, r.project.UserID, segment
		started = s.startDramaTail(dramaTailSourceKey(segment.VideoResourceID, segment.VideoContentDurationMs), func() error {
			if err := s.backfillDramaSegmentTail(userID, segment); err != nil {
				slog.Warn("drama tail backfill failed", "project", segment.ProjectID, "segment", segment.ID, "error", err)
			}
			return nil
		}) || started
	}
	if started {
		// 后台执行器可能已同步跑完（测试），按最新状态推进本集。
		if segments, err = r.s.repo.DramaSegments(e.ID); err != nil {
			return err
		}
	}
	switch e.Stage {
	case model.DramaEpisodeScript:
		if e.RewriteReviewRequired || r.active[dramaJobKey(model.DramaJobScript, e.ID, "", "")] {
			break
		}
		if e.Error != "" {
			if strings.HasPrefix(e.Error, dramaLegacyMissingDialoguePrefix) {
				return r.applyLegacyMissingDialogueDraft(e)
			}
			break
		}
		handled, err := r.applyDirectStoryboard(e)
		if err != nil {
			return err
		}
		if handled {
			// 分镜已直接写入（阶段与版本由 ApplyDramaScript 更新）或已记录错误，本轮不再回写阶段。
			return nil
		}
		if _, err := r.enqueue(model.DramaJobScript, e.ID, "", "", episodePriority(dramaRankScript, e.Number), label+" 剧本与分镜", nil); err != nil {
			return err
		}
	case model.DramaEpisodePrompts:
		ready := len(segments) > 0
		for _, seg := range segments {
			if !dramaPromptReady(seg) {
				ready = false
			}
		}
		if ready {
			e.Stage = model.DramaEpisodeReview
		}
	case model.DramaEpisodeReview:
		if !r.mediaHeld(e) && !r.sampleBlocked(e) && !r.needsReview(e) {
			e.Stage = model.DramaEpisodeVideo
		}
	case model.DramaEpisodeVideo:
		if r.needsReview(e) {
			e.Stage = model.DramaEpisodeReview
			break
		}
		if !e.VideoRequestsOnly && !r.mediaHeld(e) && !r.sampleBlocked(e) {
			settings := dramaEpisodeSettings(r.settings, *e)
			videos, videoErr := dramaEpisodeVideoTimeline(r.s.repo, r.project.UserID, r.project.ID, e.ID, settings.AspectRatio, false)
			if videoErr == nil && videos.Total > 0 {
				e.Stage = model.DramaEpisodeRender
			}
		}
	case model.DramaEpisodeRender:
		if e.Error == "" {
			if _, err := r.enqueue(model.DramaJobRender, e.ID, "", "", episodePriority(dramaRankRender, e.Number), label+" 合成成片", nil); err != nil {
				return err
			}
		}
	case model.DramaEpisodeDone:
		if e.FinalStale {
			e.Stage = model.DramaEpisodeVideo
		}
	}
	if e.Stage != loadedStage {
		_, err = r.s.repo.UpdateDramaEpisodeIfRevision(e.ID, e.Revision, map[string]any{"stage": e.Stage})
	}
	return err
}

func (r *dramaRun) castLookup(id string) (model.DramaCast, bool) {
	cast := r.castByID[id]
	if cast == nil {
		return model.DramaCast{}, false
	}
	return *cast, true
}

// 清理过期排队作业不依赖可用并发、预算或运行状态，否则遗留文字作业仍会阻塞确认。
func (r *dramaRun) queuedJobsForGuide() ([]model.DramaJob, error) {
	var allowed []model.DramaJob
	err := r.s.repo.Transaction(func(tx *repository.Repository) error {
		current, err := tx.DramaProductionForUpdate(r.project.ID)
		if err != nil {
			return err
		}
		r.production.GuideStep = current.GuideStep
		queued, err := tx.DramaJobsByStatus(r.project.ID, model.DramaJobQueued)
		if err != nil {
			return err
		}
		var blocked []string
		for _, job := range queued {
			if job.Kind == model.DramaJobCompose || job.Kind == model.DramaJobVideoExport {
				allowed = append(allowed, job)
				continue
			}
			allowedJob, err := dramaGuideAllowsScopedJob(tx, current, job)
			if err != nil {
				return err
			}
			if allowedJob {
				allowed = append(allowed, job)
			} else {
				blocked = append(blocked, job.ID)
			}
		}
		if len(blocked) == 0 {
			return nil
		}
		return tx.CancelQueuedDramaJobs(r.project.ID, func(db *gorm.DB) *gorm.DB { return db.Where("id IN ?", blocked) })
	})
	return allowed, err
}

// dispatch 按优先级把排队工作提交为生成任务，受各并发池的同时生成数、账号并发与预算约束。
// 挡住提交的条件与 dramaDispatchWaits 同源，详情页和队列显示的等待原因就是这里的判断。
func (r *dramaRun) dispatch() error {
	queued, err := r.queuedJobsForGuide()
	if err != nil {
		return err
	}
	return r.dispatchJobs(queued)
}

// Compositions use already selected media and can run while model generation is paused.
func (r *dramaRun) dispatchCompositions() error {
	queued, err := r.s.repo.DramaJobsByStatus(r.project.ID, model.DramaJobQueued)
	if err != nil {
		return err
	}
	// 暂停时仍要让调度器识别本集重写所依赖的资产提取。只有同集提示词明确获准运行时才放行。
	compositions := slices.DeleteFunc(queued, func(job model.DramaJob) bool {
		return !job.ExplicitComposition() && !job.RunWhilePaused && !(r.production.Status != model.DramaStatusRunning && job.Kind == model.DramaJobCastExtract)
	})
	return r.dispatchJobs(compositions)
}

func (r *dramaRun) dispatchJobs(queued []model.DramaJob) error {
	allowGeneration := r.production.Status == model.DramaStatusRunning
	sortDramaJobsForDispatch(queued)
	scopedWork := !allowGeneration && slices.ContainsFunc(queued, func(job model.DramaJob) bool { return job.RunWhilePaused })
	if scopedWork {
		if err := r.loadCasts(); err != nil {
			return err
		}
	}
	waits, err := r.queuedVideoWaits(queued, nil)
	if err != nil {
		return err
	}
	r.applyPromptDependencies(queued, waits)
	// 预算按订单口径保守判断：流水线与画布精修的实收加上所有未结算订单的冻结额。每轮只汇总一次，
	// 本轮新提交任务的冻结额逐项累加；同时把流水线实收回写到 spent_microcredits 缓存。
	var committed int64
	budgeted, err := r.s.dramaBudgetEnabled(r.production.BudgetMicrocredits)
	if err != nil {
		return err
	}
	budgeted = budgeted && slices.ContainsFunc(queued, func(job model.DramaJob) bool {
		return dramaDispatchPool(job.Kind) != dramaPoolRender
	})
	if budgeted {
		totals, err := r.s.dramaBillingTotals(r.production)
		if err != nil {
			return err
		}
		committed = totals.ChargedMicrocredits() + totals.HeldMicrocredits()
		r.production.SpentMicrocredits = totals.PipelineChargedMicrocredits
	}
	for i := range queued {
		job := &queued[i]
		scope, _ := dramaAssetExtraction(job)
		if (!allowGeneration && !job.RunWhilePaused && !job.ExplicitComposition() && scope == nil) || waits[job.ID] != "" || (job.NextRetryAt != nil && time.Now().Before(*job.NextRetryAt)) {
			continue
		}
		pool := dramaDispatchPool(job.Kind)
		if r.pendingShotDeletes[job.EpisodeID] {
			continue
		}
		if r.running[pool] >= r.settings.poolLimit(pool) {
			continue
		}
		if budgeted && committed >= r.production.BudgetMicrocredits && pool != dramaPoolRender {
			if scope == nil {
				_ = r.pauseForBudget()
				continue
			}
			if err := r.s.repo.SetQueuedDramaJobWait(job, dramaBudgetPauseReason); err != nil {
				return err
			}
			continue
		}
		task, skip, err := r.submit(job)
		if errors.Is(err, repository.ErrDramaBudgetInsufficient) {
			if scope == nil {
				_ = r.pauseForBudget()
				continue
			}
			if err := r.s.repo.SetQueuedDramaJobWait(job, dramaBudgetPauseReason); err != nil {
				return err
			}
			continue
		}
		if errors.Is(err, repository.ErrDramaJobChanged) {
			// 派发期间作业被取消或重试：任务与计费预留已随绑定一起回滚，按最新状态在下一轮处理。
			continue
		}
		if err != nil {
			message := err.Error()
			switch {
			case strings.Contains(message, "同时排队或运行的任务最多"):
				if job.Error == dramaBudgetPauseReason {
					return r.s.repo.SetQueuedDramaJobWait(job, "")
				}
				return nil
			case strings.Contains(message, "积分不足"):
				if scope != nil {
					recordDramaAttempt(job, "", "rejected", message, 0)
					return r.failJob(job, message)
				}
				r.production.Status, r.production.PauseReason = model.DramaStatusPaused, dramaCreditsReason
				return nil
			case strings.Contains(message, "维护"):
				return nil
			}
			recordDramaAttempt(job, "", "rejected", message, 0)
			if failErr := r.failJob(job, message); failErr != nil {
				return failErr
			}
			continue
		}
		if skip {
			now := time.Now()
			job.Status, job.FinishedAt = model.DramaJobCanceled, &now
			if err := r.s.repo.BindDramaJobTask(job, model.DramaJobQueued, job.TaskID); err != nil && !errors.Is(err, repository.ErrDramaJobChanged) {
				return err
			}
			continue
		}
		if job.Status != model.DramaJobRunning {
			if err := r.s.repo.Transaction(func(repo *repository.Repository) error {
				return bindDramaRunningTask(repo, job, task.ID)
			}); err != nil {
				return err
			}
		}
		r.running[pool]++
		if budgeted && task.BillingOrderID != "" {
			order, err := r.s.repo.BillingOrder(task.BillingOrderID)
			if err != nil {
				// 读不到刚提交任务的冻结额时本轮不再派发，下一轮按订单重新汇总。
				slog.Warn("drama dispatch billing read failed", "project", r.project.ID, "task", task.ID, "error", err)
				return nil
			}
			charged, held, _ := dramaOrderSpend(*order)
			committed += charged + held
		}
	}
	return nil
}

func (r *dramaRun) pauseForBudget() error {
	r.production.Status, r.production.PauseReason = model.DramaStatusPaused, dramaBudgetPauseReason
	return nil
}

func (r *dramaRun) saveProgress(expectedStatus string, statusChanged bool) error {
	if statusChanged && r.production.Status == model.DramaStatusPaused && r.production.PauseReason == dramaBudgetPauseReason {
		return r.s.repo.SaveDramaProductionProgress(r.production, expectedStatus, true, r.production.BudgetMicrocredits)
	}
	return r.s.repo.SaveDramaProductionProgress(r.production, expectedStatus, statusChanged)
}

func bindDramaRunningTask(repo *repository.Repository, job *model.DramaJob, taskID string) error {
	bound := *job
	bound.NextRetryAt, bound.Error = nil, ""
	bound.Status, bound.TaskID, bound.CostMicrocredits = model.DramaJobRunning, taskID, 0
	if bound.StartedAt == nil {
		now := time.Now()
		bound.StartedAt = &now
	}
	if err := markDramaJobRunning(repo, job); err != nil {
		return err
	}
	if err := repo.BindDramaJobTask(&bound, job.Status, job.TaskID); err != nil {
		return err
	}
	*job = bound
	return nil
}

// ===== 结果回写 =====

func (r *dramaRun) applyJob(job *model.DramaJob, task *model.Task) error {
	switch job.Kind {
	case model.DramaJobBible:
		return r.applyBibleJob(job, task)
	case model.DramaJobPlan:
		return r.applyPlan(job, task)
	case model.DramaJobScript:
		return r.applyScript(job, task)
	case model.DramaJobCastImage:
		return r.applyCastImage(job, task)
	case model.DramaJobCastExtract:
		return r.applyCastExtract(job, task)
	case model.DramaJobSegmentVideo:
		return r.applySegmentVideo(job, task)
	case model.DramaJobRender, model.DramaJobCompose, model.DramaJobVideoExport:
		return r.applyRender(job, task)
	case model.DramaJobSegmentPrompt:
		return r.applySegmentPrompt(job, task)
	}
	return nil
}

func dramaTaskText(task *model.Task) (string, error) {
	var result struct {
		Text string `json:"text"`
	}
	if err := json.Unmarshal([]byte(task.ResultJSON), &result); err != nil || strings.TrimSpace(result.Text) == "" {
		return "", errors.New("模型没有返回文本结果")
	}
	return result.Text, nil
}

func (r *dramaRun) applyBible(task *model.Task) error {
	return r.applyBibleJob(nil, task)
}

func (r *dramaRun) applyBibleJob(job *model.DramaJob, task *model.Task) error {
	source, err := r.loadBibleSource(job)
	if err != nil {
		return err
	}
	text, err := dramaTaskText(task)
	if err != nil {
		return bibleResultIssue(job, task, err)
	}
	scope, chapters := source.extraction, source.chapters
	var bible, referenceAssets production.Bible
	if scope != nil {
		if source.reference != nil {
			chapters = append([]production.Chapter{*source.reference}, chapters...)
		}
		bible, err = production.ParseBibleForKind(text, scope.AssetKind, chapters...)
	} else if source.reference != nil {
		bible, referenceAssets, err = production.ParseBibleWithReference(text, *source.reference, chapters)
	} else {
		bible, err = production.ParseBible(text, chapters...)
	}
	if err != nil {
		return bibleResultIssue(job, task, fmt.Errorf("作品圣经解析失败：%w", err))
	}
	if scope != nil {
		return r.s.repo.Transaction(func(tx *repository.Repository) error {
			if _, err := tx.DramaProductionForUpdate(r.project.ID); err != nil {
				return err
			}
			// 只增量添加本类资产；共用版本仍代表正文与制作配置，其他类型的查漏不会使其失效。
			ids, err := r.applyBibleCasts(tx, bible, true, nil)
			if err != nil {
				return err
			}
			if len(scope.SourceEpisodeIDs) != 1 {
				return nil
			}
			return tx.MergeDramaEpisodeAssets(r.project.ID, scope.SourceEpisodeIDs, ids)
		})
	}
	var missingInitialAssets bool
	meta, _ := json.Marshal(dramaBibleMeta{Logline: bible.Logline, Tone: bible.Tone, VisualRules: bible.VisualRules, WorldAnchor: bible.WorldAnchor, StyleHash: dramaStyleHash(r.settings)})
	if source.initial != nil || source.reference != nil {
		if err := r.s.repo.Transaction(func(tx *repository.Repository) error {
			if _, err := tx.DramaProductionForUpdate(r.project.ID); err != nil {
				return err
			}
			ids, err := r.applyBibleCasts(tx, bible, false, job)
			if err != nil {
				return err
			}
			if source.reference != nil {
				missingInitialAssets = len(ids) == 0
				var acceptedJob *model.DramaJob
				if !missingInitialAssets {
					acceptedJob = job
				}
				if _, err := r.applyBibleCasts(tx, referenceAssets, true, acceptedJob); err != nil {
					return err
				}
			}
			if missingInitialAssets {
				return nil
			}
			if source.initial != nil {
				if err := tx.MergeDramaEpisodeAssets(r.project.ID, source.initial.SourceEpisodeIDs, ids); err != nil {
					return err
				}
			}
			if err := tx.UpdateDramaProduction(r.project.ID, map[string]any{"bible_json": string(meta), "stage": model.DramaStageProduce}); err != nil {
				return err
			}
			return tx.AdvanceDramaGuideRevision(r.project.ID)
		}); err != nil {
			return err
		}
	} else if _, err := r.applyBibleCasts(r.s.repo, bible, false, nil); err != nil {
		return err
	}
	if missingInitialAssets {
		return bibleResultIssue(job, task, errors.New("已保存作品参考资料中的资产，但未识别到正式正文中的资产，请重试首次资产提取"))
	}
	r.production.BibleJSON = string(meta)
	r.meta = parseDramaBibleMeta(string(meta))
	r.production.Stage = model.DramaStageProduce
	if source.initial != nil || source.reference != nil {
		return nil
	}
	return r.s.repo.AdvanceDramaGuideRevision(r.project.ID)
}

func bibleResultIssue(job *model.DramaJob, task *model.Task, cause error) error {
	if job != nil {
		if err := job.MarkResultUnusable(task.ID); err != nil {
			return err
		}
	}
	return &dramaResultIssue{message: cause.Error()}
}

// 首次建档期间只有这条作业能自动添加资料资产。自动建档版本从 0 开始，
// 人工新建和导入从 1 开始；工作台编辑会递增版本，其他写入也会更新修改时间。
func unchangedReferenceFromEarlierAttempt(cast model.DramaCast, job *model.DramaJob) bool {
	return job != nil && job.StartedAt != nil &&
		!cast.CreatedAt.Before(job.CreatedAt) && cast.CreatedAt.Before(*job.StartedAt) &&
		cast.Revision == 0 && cast.UpdatedAt.Equal(cast.CreatedAt) && cast.ImageStatus == model.DramaMediaDraft
}

func (r *dramaRun) applyBibleCasts(repo *repository.Repository, bible production.Bible, scoped bool, initialJob *model.DramaJob) ([]string, error) {
	existing, err := repo.DramaCasts(r.project.ID)
	if err != nil {
		return nil, err
	}
	// 提前手动创建或跨季导入的设定不能阻止本季提取其余素材；同类型同名只补缺失项。
	// 重名角色存在歧义时保留现状，不把模型提取的造型挂到任意一条角色上。
	byName := map[string][]model.DramaCast{}
	byDefinition := map[string][]model.DramaCast{}
	lookNames, lookCounts := map[string]map[string]bool{}, map[string]int{}
	looksByName := map[string]map[string][]model.DramaCast{}
	positions := map[string]int{}
	for _, cast := range existing {
		if cast.ParentID == "" {
			key := cast.Kind + "|" + production.NormalizeName(cast.Name)
			byName[key] = append(byName[key], cast)
			if scoped {
				for _, alias := range decodeStringList(cast.AliasesJSON) {
					aliasKey := cast.Kind + "|" + production.NormalizeName(alias)
					if aliasKey != key {
						byName[aliasKey] = append(byName[aliasKey], cast)
					}
				}
			}
			positions[cast.Kind] = max(positions[cast.Kind], cast.Position+1)
			if cast.Kind == "character" && strings.TrimSpace(cast.Description) != "" {
				byDefinition[cast.Description] = append(byDefinition[cast.Description], cast)
			}
		} else {
			if lookNames[cast.ParentID] == nil {
				lookNames[cast.ParentID] = map[string]bool{}
				looksByName[cast.ParentID] = map[string][]model.DramaCast{}
			}
			key := production.NormalizeName(cast.LookName)
			lookNames[cast.ParentID][key] = true
			looksByName[cast.ParentID][key] = append(looksByName[cast.ParentID][key], cast)
			lookCounts[cast.ParentID]++
		}
	}
	now := time.Now()
	casts := make([]model.DramaCast, 0, len(bible.Characters)+len(bible.Props)+len(bible.Scenes))
	assetIDs := []string{}
	linked := map[string]bool{}
	linkAsset := func(cast model.DramaCast) {
		if !linked[cast.ID] {
			linked[cast.ID] = true
			assetIDs = append(assetIDs, cast.ID)
		}
	}
	addBase := func(cast model.DramaCast) model.DramaCast {
		if scoped {
			cast.ImageStatus = model.DramaMediaDraft
		}
		cast.Position = positions[cast.Kind]
		positions[cast.Kind]++
		casts = append(casts, cast)
		key := cast.Kind + "|" + production.NormalizeName(cast.Name)
		byName[key] = append(byName[key], cast)
		linkAsset(cast)
		return cast
	}
	linkExisting := func(base model.DramaCast, character *production.BibleCharacter) error {
		linkAsset(base)
		if !unchangedReferenceFromEarlierAttempt(base, initialJob) {
			return nil
		}
		fields := map[string]any{}
		if !scoped {
			// 重试确认在正式正文出场后，此资产也参加作品的普通参考图流程。
			fields["image_status"] = ""
		}
		if character != nil && character.SourceDefinition != "" {
			fields["definition_json"] = dramaExtractedCharacterDefinition(*character).DefinitionJSON
			fields["description"] = character.SourceDefinition
			fields["role"] = truncateRunes(character.Role, 60)
			fields["aliases_json"] = encodeStringList(character.Aliases)
			fields["appearance"] = strings.Join(nonEmpty(character.Gender, character.Age, character.Appearance), "，")
			fields["voice_instructions"] = strings.Join(nonEmpty(character.Gender, character.Age, character.Voice), "，")
		}
		if len(fields) == 0 {
			return nil
		}
		current, err := repo.DramaCastForUpdate(base.ProjectID, base.ID)
		if err != nil {
			return err
		}
		if !unchangedReferenceFromEarlierAttempt(*current, initialJob) {
			return nil
		}
		return repo.UpdateDramaCastFields(base.ID, fields)
	}
	for index, character := range bible.Characters {
		name := truncateRunes(character.Name, 60)
		matches := byName["character|"+production.NormalizeName(name)]
		if len(matches) == 0 && character.SourceDefinition != "" {
			matches = byDefinition[character.SourceDefinition]
		}
		if len(matches) > 1 {
			continue
		}
		var base model.DramaCast
		if len(matches) == 1 {
			base = matches[0]
			if err := linkExisting(base, &character); err != nil {
				return nil, err
			}
		} else {
			instructions := strings.TrimSpace(strings.Join(nonEmpty(character.Gender, character.Age, character.Voice), "，"))
			description := truncateRunes(character.Description, 1000)
			appearance := truncateRunes(strings.Join(nonEmpty(character.Gender, character.Age, character.Appearance), "，"), 1000)
			if character.SourceDefinition != "" {
				description = character.SourceDefinition
				appearance = strings.Join(nonEmpty(character.Gender, character.Age, character.Appearance), "，")
			} else {
				instructions = truncateRunes(instructions, 500)
			}
			base = addBase(model.DramaCast{DramaCharacterDefinition: dramaExtractedCharacterDefinition(character), ID: newID(), ProjectID: r.project.ID, Kind: "character", Name: name, AliasesJSON: encodeStringList(character.Aliases), Role: truncateRunes(character.Role, 60), Description: description, Appearance: appearance, VoiceInstructions: instructions, Importance: len(bible.Characters) - index, CreatedAt: now, UpdatedAt: now})
		}
		if lookNames[base.ID] == nil {
			lookNames[base.ID] = map[string]bool{}
			looksByName[base.ID] = map[string][]model.DramaCast{}
		}
		for _, look := range character.Looks {
			key := production.NormalizeName(look.Name)
			if lookNames[base.ID][key] {
				if matches := looksByName[base.ID][key]; len(matches) == 1 {
					linkAsset(matches[0])
				}
				continue
			}
			if lookCounts[base.ID] >= production.MaxCharacterLooks {
				continue
			}
			lookCounts[base.ID]++
			lookNames[base.ID][key] = true
			cast := model.DramaCast{ID: newID(), ProjectID: r.project.ID, Kind: "character", ParentID: base.ID, Name: base.Name, LookName: truncateRunes(look.Name, 60), Appearance: truncateRunes(look.Appearance, 1000), LookFromChapter: int(look.FromChapter), LookToChapter: int(look.ToChapter), Position: base.Position*100 + lookCounts[base.ID], CreatedAt: now, UpdatedAt: now}
			if scoped {
				cast.ImageStatus = model.DramaMediaDraft
			}
			casts = append(casts, cast)
			looksByName[base.ID][key] = append(looksByName[base.ID][key], cast)
			linkAsset(cast)
		}
	}
	for _, prop := range bible.Props {
		name := truncateRunes(prop.Name, 60)
		matches := byName["prop|"+production.NormalizeName(name)]
		if len(matches) == 0 {
			addBase(model.DramaCast{ID: newID(), ProjectID: r.project.ID, Kind: "prop", Name: name, AliasesJSON: "[]", Description: truncateRunes(prop.Description, 1000), Appearance: truncateRunes(prop.Appearance, 1000), CreatedAt: now, UpdatedAt: now})
		} else if len(matches) == 1 {
			if err := linkExisting(matches[0], nil); err != nil {
				return nil, err
			}
		}
	}
	for _, scene := range bible.Scenes {
		name := truncateRunes(scene.Name, 60)
		matches := byName["scene|"+production.NormalizeName(name)]
		if len(matches) == 0 {
			addBase(model.DramaCast{ID: newID(), ProjectID: r.project.ID, Kind: "scene", Name: name, AliasesJSON: "[]", Description: truncateRunes(scene.Description, 1000), Appearance: truncateRunes(scene.Appearance, 1000), CreatedAt: now, UpdatedAt: now})
		} else if len(matches) == 1 {
			if err := linkExisting(matches[0], nil); err != nil {
				return nil, err
			}
		}
	}
	if err := repo.CreateDramaCasts(casts); err != nil {
		return nil, err
	}
	return assetIDs, nil
}

func nonEmpty(values ...string) []string {
	result := []string{}
	for _, value := range values {
		if strings.TrimSpace(value) != "" {
			result = append(result, strings.TrimSpace(value))
		}
	}
	return result
}

func (r *dramaRun) applyPlan(job *model.DramaJob, task *model.Task) error {
	var payload dramaPlanPayload
	if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil {
		return err
	}
	if payload.Start != r.production.PlanCursor {
		// 游标已被其他回写推进，本次结果作废。
		return nil
	}
	text, err := dramaTaskText(task)
	if err != nil {
		return err
	}
	chapters, err := r.s.repo.DramaChapterSummaries(r.project.ID)
	if err != nil {
		return err
	}
	if payload.End > len(chapters) {
		payload.End = len(chapters)
	}
	batchIDs := make([]string, 0, payload.End-payload.Start)
	for _, chapter := range chapters[payload.Start:payload.End] {
		batchIDs = append(batchIDs, chapter.ID)
	}
	batch, err := r.loadChapters(batchIDs)
	if err != nil {
		return err
	}
	chapterIDs := make(map[int]string, len(batch))
	for _, chapter := range batch {
		chapterIDs[chapter.Index] = chapter.ID
	}
	planned, err := production.ParsePlan(text, batch)
	if err != nil {
		payload.InvalidOutput = truncateRunes(err.Error(), 400)
		encoded, encodeErr := json.Marshal(payload)
		if encodeErr != nil {
			return encodeErr
		}
		job.PayloadJSON = string(encoded)
		return &dramaResultIssue{message: "分集规划未通过，请核对原文后重试分集：" + payload.InvalidOutput}
	}
	next, err := r.s.repo.MaxDramaEpisodeNumber(r.project.ID)
	if err != nil {
		return err
	}
	now := time.Now()
	episodes := make([]model.DramaEpisode, 0, len(planned))
	stage := model.DramaEpisodeQueued
	if r.production.GuideStep != "" {
		stage = model.DramaEpisodeDraft
	}
	for _, item := range planned {
		next++
		ids := make([]string, 0, len(item.Chapters))
		for _, index := range item.Chapters {
			ids = append(ids, chapterIDs[index])
		}
		episode := model.DramaEpisode{ID: newID(), ProjectID: r.project.ID, Number: next, Title: truncateRunes(item.Title, 60), Synopsis: truncateRunes(item.Synopsis, 1000), Hook: truncateRunes(item.Hook, 300), Cliffhanger: truncateRunes(item.Cliffhanger, 300), ChapterIDsJSON: encodeStringList(ids), SourceFormat: model.DramaSourceNovel, Stage: stage, Revision: 1, CreatedAt: now, UpdatedAt: now}
		if len(item.SourceWindows) > 0 {
			byID := make(map[string]production.SourceWindow, len(item.SourceWindows))
			for number, window := range item.SourceWindows {
				byID[chapterIDs[number]] = window
			}
			encoded, err := json.Marshal(byID)
			if err != nil {
				return err
			}
			episode.SourceWindowsJSON = string(encoded)
		}
		episodes = append(episodes, episode)
	}
	initializeDramaEpisodeSettings(episodes, dramaInitialEpisodeSettingsJSON(*r.production))
	expected := r.production.PlanCursor
	r.production.PlanCursor = payload.End
	r.production.PlanDone = payload.End >= len(chapters)
	if err := r.s.repo.AppendDramaEpisodes(r.production, episodes, expected); err != nil {
		return err
	}
	return r.s.repo.AdvanceDramaGuideRevision(r.project.ID)
}

// groupRemainingChapters 把尚未分集的章节按“每 N 章一集”直接建集，写入与模型规划同一游标 CAS。
func (r *dramaRun) groupRemainingChapters(chapters []model.ProjectUnit) error {
	next, err := r.s.repo.MaxDramaEpisodeNumber(r.project.ID)
	if err != nil {
		return err
	}
	stage := model.DramaEpisodeQueued
	if r.production.GuideStep != "" {
		stage = model.DramaEpisodeDraft
	}
	episodes, err := groupDramaChapterEpisodesForStage(r.project.ID, next+1, chapters[r.production.PlanCursor:], r.settings.ChaptersPerEpisode, model.DramaSourceNovel, time.Now(), stage)
	if err != nil {
		r.production.Status, r.production.PauseReason = model.DramaStatusPaused, "分集失败："+err.Error()
		return nil
	}
	initializeDramaEpisodeSettings(episodes, dramaInitialEpisodeSettingsJSON(*r.production))
	expected := r.production.PlanCursor
	r.production.PlanCursor, r.production.PlanDone = len(chapters), true
	if err := r.s.repo.AppendDramaEpisodes(r.production, episodes, expected); err != nil {
		return err
	}
	return r.s.repo.AdvanceDramaGuideRevision(r.project.ID)
}

func dramaScriptRetrySource(job *model.DramaJob) string {
	if job.Kind != model.DramaJobScript {
		return ""
	}
	var payload dramaRevisionPayload
	_ = json.Unmarshal([]byte(job.PayloadJSON), &payload)
	return payload.ShotRetrySourceTaskID
}

func (r *dramaRun) applyScript(job *model.DramaJob, task *model.Task) error {
	episode, err := r.s.repo.DramaEpisode(r.project.ID, job.EpisodeID)
	if err != nil {
		return err
	}
	var payload dramaRevisionPayload
	_ = json.Unmarshal([]byte(job.PayloadJSON), &payload)
	if episode.Revision != payload.Revision || (!payload.Preview && episode.Stage != model.DramaEpisodeScript) {
		return nil
	}
	if payload.Rewrite != nil {
		payload.Rewrite.runWhilePaused = job.RunWhilePaused
	}
	var retryText string
	if payload.ShotRetrySourceTaskID != "" {
		if task != nil {
			retryText, _ = dramaTaskText(task)
		}
		task, err = r.s.repo.Task(payload.ShotRetrySourceTaskID)
		if err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return &dramaResultIssue{message: "初稿任务记录丢失，请重试本集剧本"}
			}
			return &dramaSyncDeferred{err: err}
		}
	}
	text, err := dramaTaskText(task)
	if err != nil {
		return err
	}
	storyMode := payload.Story
	var scripted []production.ScriptShot
	imported := false
	if storyMode && production.NormalizeSourceFormat(episode.SourceFormat) == production.SourceStoryboard {
		chapters, err := r.loadChapters(decodeStringList(episode.ChapterIDsJSON))
		if err != nil {
			return err
		}
		scripted, err = readDramaStoryboardSource(episode, chapters)
		if err != nil {
			return &dramaResultIssue{message: err.Error()}
		}
		imported = scripted != nil
	}
	var groups []production.StorySegment
	if !imported {
		scripted, err = production.ParseScript(text)
	}
	if err == nil && storyMode {
		groups, err = production.ParseStorySegments(text)
		if groups == nil {
			groups = []production.StorySegment{}
		}
	}
	if err != nil {
		return &dramaResultIssue{message: "分镜脚本解析失败：" + err.Error() + "；请重试本集剧本"}
	}
	if payload.TimingFailed {
		if production.NormalizeSourceFormat(episode.SourceFormat) != production.SourceNovel {
			return &dramaTextOutputIssue{message: "本集素材类型已修改，无法沿用已有分镜，请确认后重新改编本集"}
		}
		unchanged, err := r.s.repo.DramaChaptersUnchangedSince(episode.ProjectID, decodeStringList(episode.ChapterIDsJSON), task.CreatedAt)
		if err != nil {
			return &dramaSyncDeferred{err: err}
		}
		if !unchanged {
			return &dramaTextOutputIssue{message: "原文已修改，无法沿用已有分镜，请确认后重新改编本集"}
		}
	}
	episode.NovelDialogueMode = payload.NovelDialogueMode
	if episode.NovelDialogueMode == production.NovelDialogueAdapted {
		chapters, err := r.loadEpisodeSources(episode)
		if err != nil {
			return err
		}
		texts := make([]string, len(chapters))
		for index, chapter := range chapters {
			texts[index] = chapter.Text
		}
		if _, missing := production.CheckAdaptedDialogueSources(texts, scripted); len(missing) > 0 {
			return &dramaTextOutputIssue{message: "改编台词需要本集原文中连续、可定位的 sourceQuote（1 至 300 字）：" + strings.Join(missing[:min(3, len(missing))], "、")}
		}
	}
	draft := dramaStoryboardDraft{ID: job.ID, Revision: payload.Revision, Snapshot: payload.Snapshot, Story: storyMode, Shots: scripted, Groups: groups, Hints: production.ParseScriptCast(text), Info: production.ParseScriptEpisode(text), Imported: imported}
	var applyErr error
	var retryPrompt string
	settings := dramaEpisodeSettings(r.settings, *episode)
	rules := settings.Storyboard
	sourceStoryboard := imported || production.NormalizeSourceFormat(episode.SourceFormat) == production.SourceStoryboard
	if !sourceStoryboard {
		draft.OriginalShotCount = len(scripted)
		if err := validateDramaGeneratedShotCount(rules, draft.OriginalShotCount); err != nil {
			applyErr = &dramaResultIssue{message: err.Error()}
		} else if payload.ShotRetrySourceTaskID != "" {
			draft.Shots, draft.Groups = rules.ApplyGeneratedShotRetry(scripted, groups, retryText, production.MaxScriptShots)
		} else if len(scripted) < production.MaxScriptShots && r.production.Status == model.DramaStatusRunning {
			retryPrompt = rules.GeneratedShotRetryPrompt(scripted)
		}
	}
	if draft.Story {
		durations := dramaStoryboardDurations(rules, draft.Shots, sourceStoryboard)
		draft.Groups = production.CompleteStorySegmentTail(draft.Groups, draft.Shots, durations)
		// Splitting long shots only remaps group boundaries. Any group under 10 seconds
		// cannot contain a shot that qualifies for splitting.
		if retryPrompt != "" && production.ValidateStorySegments(draft.Groups, durations) != nil {
			retryPrompt = ""
		}
	}
	if retryPrompt != "" {
		if err := r.retryScriptShots(job, task.ID, payload, settings, retryPrompt); err != nil {
			return err
		}
	}
	if applyErr == nil && payload.Preview {
		applyErr = r.saveStoryboardDraft(episode, draft)
	} else if applyErr == nil {
		applyErr = r.applyScriptShotsWithDraft(episode, draft.Shots, draft.Hints, draft.Info, imported, draft.Groups, nil, payload.Rewrite)
	}
	var issue *dramaResultIssue
	if errors.As(applyErr, &issue) {
		if !payload.Preview {
			draft.Snapshot, err = dramaStoryboardSnapshot(r.s.repo, episode)
			if err != nil {
				return err
			}
			if err := r.saveStoryboardDraft(episode, draft); err != nil {
				return err
			}
		}
		if err := job.MarkResultUnusable(firstNonEmpty(job.TaskID, task.ID)); err != nil {
			return err
		}
	}
	return applyErr
}

// Bind the continuation and its source task in the same transaction. Submission
// failure leaves the source task bound so its result can be used immediately.
func (r *dramaRun) retryScriptShots(job *model.DramaJob, sourceTaskID string, payload dramaRevisionPayload, settings DramaSettings, prompt string) error {
	previousPayload := job.PayloadJSON
	payload.ShotRetrySourceTaskID = sourceTaskID
	encoded, _ := json.Marshal(payload)
	job.PayloadJSON = string(encoded)
	input := r.textInputWithSettings(job, "你负责重拆超时分镜。只返回指定格式的 JSON。", "duration", settings)
	choice := settings.Models.textFor(DramaStepScript)
	if payload.Rewrite != nil {
		choice = payload.Rewrite.Script.Model
	}
	task, err := r.createTaskWith(job, choice, "text", "text", prompt, input)
	if err != nil {
		job.PayloadJSON = previousPayload
		if errors.Is(err, repository.ErrDramaJobChanged) {
			return &dramaSyncDeferred{err: err}
		}
		return nil
	}
	return &dramaJobContinued{taskID: task.ID}
}

const (
	dramaDirectStoryboardErrorPrefix = "分镜导入失败："
	dramaDirectStoryboardRetry       = "请核对原文，修改后可点击「重新改编本集」再次导入"
)

// applyDirectStoryboard 用户上传的分镜能直接解析时跳过文本模型，镜头与台词原样入库。返回是否已处理。
func (r *dramaRun) applyDirectStoryboard(e *model.DramaEpisode) (bool, error) {
	if production.NormalizeSourceFormat(e.SourceFormat) != production.SourceStoryboard || (!e.Passthrough && dramaEpisodeSettings(r.settings, *e).Storyboard.SegmentMode == production.SegmentStory) {
		return false, nil
	}
	chapters, err := r.loadEpisodeSources(e)
	if err != nil || len(chapters) == 0 {
		return false, err
	}
	scripted, err := readDramaStoryboardSource(e, chapters)
	if err == nil {
		if scripted == nil {
			return false, nil
		}
		err = r.applyScriptShots(e, scripted, nil, production.ScriptEpisode{}, true, nil)
	}
	if err != nil {
		return true, r.s.repo.UpdateDramaEpisodeUser(e.ID, map[string]any{"error": dramaDirectStoryboardErrorPrefix + err.Error() + "。" + dramaDirectStoryboardRetry})
	}
	return true, nil
}

// applyScriptShots 把镜头表写入本集：解析角色、道具与场景引用，按分镜规则计时并切分剧情段。
// hints 是剧本给出的新设定外观，用于即时建档；info 补齐逐集追加时缺少的梗概。
// imported 表示镜头来自用户分镜：写明的时长照写执行，只有模型写的剧本才按镜头节奏夹紧。
func (r *dramaRun) applyScriptShots(episode *model.DramaEpisode, scripted []production.ScriptShot, hints []production.ScriptCast, info production.ScriptEpisode, imported bool, groups []production.StorySegment) error {
	if !imported && production.NormalizeSourceFormat(episode.SourceFormat) != production.SourceStoryboard {
		if err := validateDramaGeneratedShotCount(dramaEpisodeSettings(r.settings, *episode).Storyboard, len(scripted)); err != nil {
			return &dramaResultIssue{message: err.Error()}
		}
	}
	return r.applyScriptShotsWithDraft(episode, scripted, hints, info, imported, groups, nil, nil)
}

func (r *dramaRun) applyScriptShotsWithDraft(episode *model.DramaEpisode, scripted []production.ScriptShot, hints []production.ScriptCast, info production.ScriptEpisode, imported bool, groups []production.StorySegment, applyDraft *dramaStoryboardDraft, rewrite *dramaRewriteSteps) error {
	settings := dramaEpisodeSettings(r.settings, *episode)
	shotMs := settings.Storyboard.ShotMs
	sourceStoryboard := imported || production.NormalizeSourceFormat(episode.SourceFormat) == production.SourceStoryboard
	if sourceStoryboard {
		shotMs = settings.Storyboard.ImportedShotMs
	}
	casts, err := r.s.repo.DramaCasts(r.project.ID)
	if err != nil {
		return err
	}
	// 本集对应的原著章节序号（从 1 起），用于按章节选默认造型。
	chapterNumbers, err := r.dramaEpisodeChapterNumbers(episode)
	if err != nil {
		return err
	}
	hintByKey := map[string]production.ScriptCast{}
	lookHints := map[string]production.ScriptCast{}
	for _, hint := range hints {
		if hint.Kind == "look" {
			lookHints[production.NormalizeName(hint.Name)+"|"+production.NormalizeName(hint.Look)] = hint
			continue
		}
		hintByKey[hint.Kind+"|"+production.NormalizeName(hint.Name)] = hint
	}
	characters, props, scenes := dramaKindIndex(casts, "character"), dramaKindIndex(casts, "prop"), dramaKindIndex(casts, "scene")
	now := time.Now()
	var created []model.DramaCast
	position := len(casts)
	// looksByCharacter 既含作品圣经建的造型，也含本集剧本即时建的造型；按名称找本镜要用的造型行。
	looksByCharacter := map[string][]model.DramaCast{}
	for _, cast := range casts {
		if cast.Kind == "character" && cast.ParentID != "" {
			looksByCharacter[cast.ParentID] = append(looksByCharacter[cast.ParentID], cast)
		}
	}
	resolve := func(index *production.CastIndex, kind string, name string) string {
		name = strings.TrimSpace(name)
		if name == "" || production.IsNarrator(name) {
			return ""
		}
		if id, ok := index.Lookup(name); ok {
			return id
		}
		// 剧本里首次出现的人物或地点即时建档，后续集通过别名归并复用；剧本给了外观就一并写入，参考图才有依据。
		cast := model.DramaCast{ID: newID(), ProjectID: r.project.ID, Kind: kind, Name: truncateRunes(name, 60), AliasesJSON: "[]", Position: position, CreatedAt: now, UpdatedAt: now}
		if hint, ok := hintByKey[kind+"|"+production.NormalizeName(name)]; ok {
			cast.Appearance = truncateRunes(hint.Appearance, 1000)
			if kind == "character" {
				cast.VoiceInstructions = truncateRunes(hint.Voice, 500)
			}
		}
		position++
		created = append(created, cast)
		index.Add(cast.ID, cast.Name)
		return cast.ID
	}
	// resolveLook 为出镜角色挑出本镜造型行 ID：先看镜头指定的造型名，再看本集默认造型；
	// 剧本给了新造型名（looks 里有、设定表没有）时即时建一行造型。chapters 是本集章节序号。
	resolveLook := func(characterID, chosen string) string {
		if characterID == "" {
			return ""
		}
		existing := looksByCharacter[characterID]
		if id := dramaResolveShotLook(model.DramaCast{ID: characterID}, existing, chosen, chapterNumbers); id != "" {
			return id
		}
		name := strings.TrimSpace(chosen)
		if name == "" || production.IsBaseLookName(name) || len(existing) >= production.MaxCharacterLooks {
			return ""
		}
		hint, ok := lookHints[dramaLookHintKey(casts, characterID)+"|"+production.NormalizeName(name)]
		if !ok || strings.TrimSpace(hint.Appearance) == "" {
			return ""
		}
		appearanceKey := production.NormalizeName(hint.Appearance)
		for _, cast := range append(append([]model.DramaCast{}, casts...), created...) {
			if cast.ID == characterID && production.NormalizeName(cast.Appearance) == appearanceKey {
				return ""
			}
			if cast.ParentID == characterID && production.NormalizeName(cast.Appearance) == appearanceKey {
				return cast.ID
			}
		}
		look := model.DramaCast{ID: newID(), ProjectID: r.project.ID, Kind: "character", ParentID: characterID, Name: dramaCastName(casts, created, characterID), LookName: truncateRunes(name, 60), Appearance: truncateRunes(hint.Appearance, 1000), Position: position, CreatedAt: now, UpdatedAt: now}
		position++
		created = append(created, look)
		looksByCharacter[characterID] = append(looksByCharacter[characterID], look)
		return look.ID
	}
	shots := make([]model.DramaShot, 0, len(scripted))
	for index, item := range scripted {
		// 剧本列出的人物与道具全部挂到镜头上；每段实际发几张参考图由“每段最多参考图”和模型上限决定，人物优先。
		castIDs := []string{}
		lookIDs := []string{}
		resolveCharacter := func(name string) {
			id := resolve(characters, "character", name)
			if id == "" || containsString(castIDs, id) {
				return
			}
			castIDs = append(castIDs, id)
			if lookID := resolveLook(id, item.Looks[strings.TrimSpace(name)]); lookID != "" && !containsString(lookIDs, lookID) {
				lookIDs = append(lookIDs, lookID)
			}
		}
		for _, name := range item.Characters {
			resolveCharacter(name)
		}
		resolveCharacter(item.Speaker)
		propIDs := []string{}
		for _, name := range item.Props {
			if id := resolve(props, "prop", name); id != "" && !containsString(propIDs, id) {
				propIDs = append(propIDs, id)
			}
		}
		scripted[index].SceneCastID = resolve(scenes, "scene", item.Scene)
		shot := model.DramaShot{ID: newID(), ProjectID: r.project.ID, EpisodeID: episode.ID, Position: index, Scene: truncateRunes(item.Scene, 120), SceneCastID: scripted[index].SceneCastID, CastIDsJSON: encodeStringList(castIDs), LookCastIDsJSON: encodeStringList(lookIDs), PropIDsJSON: encodeStringList(propIDs), Speaker: truncateRunes(item.Speaker, 60), Dialogue: item.Dialogue, Action: truncateRunes(item.Action, 1000), ShotSize: truncateRunes(item.ShotSize, 30), Camera: truncateRunes(item.Camera, 60), DurationMs: shotMs(item.DurationSeconds, item.Dialogue), ImagePrompt: truncateRunes(item.ImagePrompt, 2000), VideoPrompt: truncateRunes(item.VideoPrompt, 2000), SourceQuote: truncateRunes(item.SourceQuote, 300), Transition: production.NormalizeTransition(item.Transition), CreatedAt: now, UpdatedAt: now}
		if imported && episode.Passthrough {
			shot.SourceNumber, shot.Dialogue, shot.Action = item.SourceNumber, item.Dialogue, item.Action
			shot.ImagePrompt, shot.VideoPrompt = item.ImagePrompt, item.VideoPrompt
			shot.Scene, shot.Speaker, shot.ShotSize, shot.Camera, shot.SourceQuote = item.Scene, item.Speaker, item.ShotSize, item.Camera, item.SourceQuote
		}
		shots = append(shots, shot)
	}
	var segments []production.Segment
	locked := imported && episode.Passthrough
	if locked {
		var durations []int64
		durations, segments = production.PassthroughTiming(scripted)
		for index, segment := range segments {
			for position := segment.Start; position < segment.End; position++ {
				shots[position].SegmentIndex = index
				shots[position].SegmentTitle = segment.Title
				shots[position].DurationMs = durations[position]
			}
		}
	} else if groups == nil {
		profile, err := r.s.dramaVideoProfile(settings.Models.Video)
		if err != nil {
			return err
		}
		// 默认生成节奏保留新稿的镜头时长，逐镜出片时再校验模型能否覆盖。
		if limit := int64(profile.maxSeconds()) * 1000; limit > 0 && sourceStoryboard {
			for i := range shots {
				shots[i].DurationMs = min(shots[i].DurationMs, limit)
			}
		}
		if settings.Storyboard.SegmentMode == production.SegmentStory {
			settings.Storyboard.SegmentMode = production.SegmentFixed
		}
		if applyDraft == nil && (settings.Storyboard.Pacing != production.PacingFiveSeconds || imported) {
			durations, planned, timingErr := dramaScriptTiming(settings, scripted, episode.SourceFormat, imported, profile)
			if timingErr != nil {
				var modelTiming *production.EpisodeModelTimingError
				return &dramaTextOutputIssue{message: timingErr.Error(), timingConflict: errors.As(timingErr, &modelTiming)}
			}
			for index, group := range planned {
				for i := group.Start; i < group.End; i++ {
					shots[i].SegmentIndex = index
					shots[i].SegmentTitle = truncateRunes(group.Title, 120)
					shots[i].DurationMs = durations[i]
				}
			}
		} else {
			assignDramaSegments(shots, settings.Storyboard.SegmentLimits(profile.Durations))
		}
	} else if err := assignDramaStorySegments(shots, groups); err != nil {
		return &dramaResultIssue{message: err.Error()}
	}
	var total int64
	for _, shot := range shots {
		total += shot.DurationMs
	}
	extraction, err := lateAssetExtractJob(episode, created)
	if err != nil {
		return err
	}
	fields := map[string]any{"shot_count": len(shots), "duration_ms": total, "stage": model.DramaEpisodePrompts, "error": "", "approved": false, "storyboard_draft_json": ""}
	fields["novel_dialogue_mode"] = episode.NovelDialogueMode
	if rewrite != nil {
		fields["final_stale"] = episode.FinalResourceID != ""
		for index := range created {
			if r.assetsReleased() {
				created[index].ImageStatus = model.DramaMediaQueued
			} else {
				created[index].ImageStatus = model.DramaMediaDraft
			}
		}
	}
	if applyDraft != nil {
		fields["revision"] = episode.Revision + 1
		fields["final_stale"] = episode.FinalResourceID != ""
		fields["media_released"] = false
	}
	if strings.TrimSpace(episode.Synopsis) == "" && info.Synopsis != "" {
		fields["synopsis"], fields["hook"], fields["cliffhanger"] = truncateRunes(info.Synopsis, 1000), truncateRunes(info.Hook, 300), truncateRunes(info.Cliffhanger, 300)
	}
	queued := false
	err = r.s.repo.Transaction(func(tx *repository.Repository) error {
		current, err := tx.DramaProductionForUpdate(r.project.ID)
		if err != nil {
			return err
		}
		if applyDraft != nil {
			if dramaStoryboardConfigurationPending(current) {
				return dramaGuideConflict("制作配置或本集初次资产提取尚未完成")
			}
			var stored dramaStoryboardDraft
			latest, err := tx.DramaEpisode(r.project.ID, episode.ID)
			if err != nil {
				return err
			}
			if latest.StoryboardDraftJSON != episode.StoryboardDraftJSON || json.Unmarshal([]byte(latest.StoryboardDraftJSON), &stored) != nil || stored.ID != applyDraft.ID {
				return repository.ErrDramaGuideChanged
			}
			snapshot, err := dramaStoryboardSnapshot(tx, latest)
			if err != nil {
				return err
			}
			if stored.Snapshot != snapshot {
				return dramaGuideConflict(dramaStoryboardStaleMessage)
			}
			fields["storyboard_applied_id"] = stored.ID
			if err := tx.CancelQueuedDramaJobs(r.project.ID, func(db *gorm.DB) *gorm.DB {
				return db.Where("episode_id = ? AND kind <> ?", episode.ID, model.DramaJobVideoExport)
			}); err != nil {
				return err
			}
		}
		enterStory := applyDraft != nil && current.GuideStep == model.DramaGuideAssets
		if enterStory {
			if err := deferUnstartedDramaStoryboards(tx, current, episode.ID); err != nil {
				return err
			}
			if err := tx.UpdateDramaGuideIf(r.project.ID, current.Revision, current.GuideStep, map[string]any{"guide_step": model.DramaGuideStory}); err != nil {
				return err
			}
			current.GuideStep = model.DramaGuideStory
		}
		revision := episode.Revision
		applied, err := tx.ApplyDramaScript(episode.ID, &revision, fields, shots)
		if err != nil {
			return err
		}
		if !applied {
			if applyDraft != nil {
				return repository.ErrDramaGuideChanged
			}
			return nil
		}
		if err := tx.CreateDramaCasts(created); err != nil {
			return err
		}
		if locked {
			rows, err := tx.DramaSegments(episode.ID)
			if err != nil {
				return err
			}
			for _, row := range rows {
				group := segments[row.SegmentIndex]
				var parts []string
				var span int64
				for _, shot := range shots[group.Start:group.End] {
					body := shot.VideoPrompt
					if body == "" {
						body = strings.Join(nonEmpty(shot.Scene, shot.ShotSize, shot.Camera, shot.ImagePrompt, shot.Action), "\n")
					}
					if shot.Dialogue != "" && !strings.Contains(body, shot.Dialogue) {
						body = strings.Join(nonEmpty(body, strings.Join(nonEmpty(shot.Speaker, shot.Dialogue), "：")), "\n")
					}
					parts = append(parts, body)
					span += shot.DurationMs
				}
				if err := tx.UpdateDramaSegmentFields(row.ID, map[string]any{"video_prompt_override": strings.Join(parts, "\n"), "prompt_status": model.DramaMediaReady, "prompt_content_duration_ms": span}); err != nil {
					return err
				}
			}
		}
		if rewrite != nil {
			rows, err := tx.DramaSegments(episode.ID)
			if err != nil {
				return err
			}
			if err := queueEpisodeRewritePrompts(tx, episode, rows, rewrite); err != nil {
				return err
			}
		}
		if extraction != nil && dramaGuideAllowsJob(current, extraction.Kind) {
			if err := tx.CreateDramaJobs([]model.DramaJob{*extraction}); err != nil {
				return err
			}
			queued = true
		}
		if enterStory {
			return nil
		}
		return tx.AdvanceDramaGuideRevision(r.project.ID)
	})
	if err == nil && queued {
		if r.active == nil {
			r.active = make(map[string]bool)
		}
		r.active[dramaJobKey(extraction.Kind, extraction.EpisodeID, extraction.ShotID, extraction.CastID)] = true
	}
	return err
}

// dramaMaxDialogueRunes 限制手动编辑单镜台词的长度。
const dramaMaxDialogueRunes = 500

// dramaEpisodeChapterNumbers 返回本集引用的原著章节序号（从 1 起，即 position+1），按序号升序去重。
func (r *dramaRun) dramaEpisodeChapterNumbers(episode *model.DramaEpisode) ([]int, error) {
	ids := decodeStringList(episode.ChapterIDsJSON)
	if len(ids) == 0 {
		return nil, nil
	}
	units, err := r.s.repo.DramaChaptersByIDs(r.project.ID, ids)
	if err != nil {
		return nil, err
	}
	numbers := make([]int, 0, len(units))
	for _, unit := range units {
		numbers = append(numbers, unit.Position+1)
	}
	return numbers, nil
}

// dramaLookHintKey 返回角色的标准名归一后作为造型提示键的前缀；造型提示按角色名 + 造型名归并。
func dramaLookHintKey(casts []model.DramaCast, characterID string) string {
	for _, cast := range casts {
		if cast.ID == characterID {
			return production.NormalizeName(cast.Name)
		}
	}
	return ""
}

// dramaCastName 在已入库与本轮新建的设定里找角色名，供造型行沿用。
func dramaCastName(casts, created []model.DramaCast, characterID string) string {
	for _, cast := range append(append([]model.DramaCast{}, casts...), created...) {
		if cast.ID == characterID {
			return cast.Name
		}
	}
	return ""
}

func dramaKindIndex(casts []model.DramaCast, kind string) *production.CastIndex {
	index := production.NewCastIndex()
	for _, cast := range casts {
		if cast.Kind == kind {
			index.Add(cast.ID, append([]string{cast.Name}, decodeStringList(cast.AliasesJSON)...)...)
		}
	}
	return index
}

// dramaTaskResource 从任务结果中取第一个媒体资源 ID；兼容 storageKey 与裸 resourceId 两种写法。
func dramaTaskResource(task *model.Task) string {
	if id, _ := taskOutputResource(task.ResultJSON, task.Type); id != "" {
		return id
	}
	var value any
	if json.Unmarshal([]byte(task.ResultJSON), &value) != nil {
		return ""
	}
	var find func(any) string
	find = func(node any) string {
		switch item := node.(type) {
		case map[string]any:
			if id, ok := item["resourceId"].(string); ok && strings.TrimSpace(id) != "" {
				return strings.TrimSpace(id)
			}
			for _, child := range item {
				if id := find(child); id != "" {
					return id
				}
			}
		case []any:
			for _, child := range item {
				if id := find(child); id != "" {
					return id
				}
			}
		}
		return ""
	}
	return find(value)
}

func (r *dramaRun) applyCastImage(job *model.DramaJob, task *model.Task) error {
	resourceID, err := dramaCastImageResource(task)
	if err != nil {
		if markErr := job.MarkResultUnusable(task.ID); markErr != nil {
			return markErr
		}
		return &dramaResultIssue{message: err.Error()}
	}
	// 可用图片先登记为历史版本；只有槽位仍在等待本任务时才切换当前参考图。
	var resource *model.Resource
	err = r.s.repo.Transaction(func(tx *repository.Repository) error {
		// 与手动采用共用作品行锁，在分配版本号前等已有历史写入提交。
		if _, err := tx.DramaProductionForUpdate(r.project.ID); err != nil {
			return err
		}
		if err := tx.LockDramaCastImageReferences(r.project.UserID, []string{resourceID}); err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return &dramaResultIssue{message: "生成结果的图片已不存在或无权使用，请重新生成"}
			}
			return err
		}
		image, err := tx.ResourceForUser(r.project.UserID, resourceID)
		if err != nil {
			return err
		}
		if image.Status != model.ResourceStatusReady || !strings.HasPrefix(image.MimeType, "image/") {
			return &dramaResultIssue{message: "生成结果没有可用的图片，请重新生成"}
		}
		resource = image
		return tx.CreateDramaTake(&model.DramaTake{ID: newID(), ProjectID: r.project.ID, OwnerID: job.CastID, Kind: "cast", ResourceID: resourceID, TaskID: task.ID, Prompt: truncateRunes(task.Prompt, 2000), CreatedAt: time.Now()})
	})
	if err != nil {
		var issue *dramaResultIssue
		if errors.As(err, &issue) {
			if markErr := job.MarkResultUnusable(task.ID); markErr != nil {
				return markErr
			}
		}
		return err
	}
	// 有的模型会无视尺寸参数出方图：画幅明显不符时不设为当前参考图（否则会带进每个剧情段），
	// 结果保留在版本记录里，设定标记失败并写明实际尺寸。
	cast, err := r.s.repo.DramaCast(r.project.ID, job.CastID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		// 主体目录移除后，已经生成的图片仍保留在历史记录中。
		return nil
	}
	if err != nil {
		return err
	}
	ratio, err := r.castImageResultRatio(job, task, *cast)
	if err != nil {
		return err
	}
	if dramaImageRatioMismatch(resource.Width, resource.Height, ratio) {
		return &dramaResultIssue{message: fmt.Sprintf("图片模型返回了 %d×%d（%s）的参考图，与要求的 %s 不符；结果已保留在版本记录中，请换用支持 %s 的图片模型后重新生成", resource.Width, resource.Height, dramaRatioLabel(fmt.Sprintf("%dx%d", resource.Width, resource.Height)), ratio, ratio)}
	}
	var payload dramaRevisionPayload
	_ = json.Unmarshal([]byte(job.PayloadJSON), &payload)
	_, err = r.s.repo.UpdateDramaCastImageRevision(job.CastID, payload.Revision, []string{model.DramaMediaQueued, model.DramaMediaRunning}, map[string]any{"image_resource_id": resourceID, "image_status": model.DramaMediaReady, "image_version": gorm.Expr("image_version + 1")})
	return err
}

func (r *dramaRun) castImageResultRatio(job *model.DramaJob, task *model.Task, cast model.DramaCast) (string, error) {
	var input struct {
		Metadata struct {
			AssetRatio string `json:"assetRatio"`
		} `json:"metadata"`
	}
	if strings.TrimSpace(task.InputJSON) != "" {
		if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
			return "", &dramaResultIssue{message: "图片任务配置无法读取；结果已保留在版本记录中"}
		}
	}
	// 回写验收以提交时的快照为准，避免后来修改作品或本集画幅误拒已付费结果。
	if ratio := strings.TrimSpace(input.Metadata.AssetRatio); ratio != "" {
		return ratio, nil
	}
	settings := r.settings
	if job.EpisodeID != "" {
		episode, err := r.s.repo.DramaEpisode(r.project.ID, job.EpisodeID)
		if err != nil {
			return "", err
		}
		settings = dramaEpisodeSettings(settings, *episode)
	}
	options, err := parseDramaCastImageOptions(cast.ImageOptionsJSON)
	if err != nil {
		return "", err
	}
	if options.Ratio != "" {
		return options.Ratio, nil
	}
	if cast.Kind == "character" {
		return settings.Assets.CharacterRatio, nil
	}
	return production.AssetImageRatio, nil
}

func (r *dramaRun) applyRender(job *model.DramaJob, task *model.Task) error {
	var result timelineRenderResult
	if err := json.Unmarshal([]byte(task.ResultJSON), &result); err != nil || result.ResourceID == "" {
		return errors.New("成片渲染没有返回视频")
	}
	// 所选版本生成独立导出，任务保留产物，本集仍使用当前采用的成片。
	if job.Kind == model.DramaJobVideoExport {
		return nil
	}
	var payload dramaRenderRevision
	if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil {
		return err
	}
	episode, err := r.s.repo.DramaEpisode(r.project.ID, job.EpisodeID)
	if err != nil {
		return err
	}
	if err := r.s.repo.CreateDramaTake(&model.DramaTake{ID: newID(), ProjectID: r.project.ID, OwnerID: episode.ID, Kind: "final", ResourceID: result.ResourceID, TaskID: task.ID, DurationMs: result.DurationMs, CreatedAt: time.Now()}); err != nil {
		return err
	}
	if episode.Revision != payload.Revision || (job.Kind == model.DramaJobRender && episode.Stage != model.DramaEpisodeRender) {
		return nil
	}
	shotComposition := false
	if job.Kind == model.DramaJobCompose {
		var compose dramaComposePayload
		if err := json.Unmarshal([]byte(job.PayloadJSON), &compose); err != nil {
			return err
		}
		if !r.dramaCompositionAspectMatches(*episode, compose.Timeline) {
			return nil
		}
		shotComposition = compose.Source == "shots" || compose.Source == "mixed"
	}
	if payload.Incomplete {
		return r.s.repo.ApplyPartialDramaFinal(episode.ID, episode.Revision, payload.PreviousFinalResourceID, result.ResourceID, result.SubtitleSRT)
	}
	fields := map[string]any{"final_resource_id": result.ResourceID, "subtitle_srt": result.SubtitleSRT, "final_stale": false}
	if shotComposition || episode.Stage == model.DramaEpisodeRender || episode.Stage == model.DramaEpisodeDone || (episode.Stage == model.DramaEpisodeVideo && !r.needsReview(episode) && !r.mediaHeld(episode) && !r.sampleBlocked(episode)) {
		fields["duration_ms"], fields["stage"], fields["error"] = result.DurationMs, model.DramaEpisodeDone, ""
	}
	_, err = r.s.repo.UpdateDramaEpisodeIfRevision(episode.ID, episode.Revision, fields)
	return err
}

// ===== 任务构建 =====

// submit 在派发时构建任务请求；skip=true 表示目标已不再需要该工作。
func (r *dramaRun) submit(job *model.DramaJob) (*model.Task, bool, error) {
	reading, err := dramaJobSkillReading(job)
	if err != nil {
		return nil, false, err
	}
	if reading != nil {
		if err := setDramaJobSkillReading(job, nil); err != nil {
			return nil, false, err
		}
		if reading.PlanTaskID == "" {
			reading = nil
		}
	}
	switch job.Kind {
	case model.DramaJobBible:
		return r.submitBible(job, reading)
	case model.DramaJobPlan:
		return r.submitPlan(job, reading)
	case model.DramaJobScript:
		return r.submitScript(job, reading)
	case model.DramaJobCastImage:
		cast, err := r.s.repo.DramaCast(r.project.ID, job.CastID)
		if err != nil {
			return nil, false, err
		}
		if job.EpisodeID != cast.ImageEpisodeID {
			return nil, true, nil
		}
		if job.AutoRetry == 0 {
			job.PayloadJSON = encodeDramaRevision(cast.Revision)
		}
		return r.submitCastImage(job)
	case model.DramaJobCastExtract:
		return r.submitCastExtract(job, reading)
	case model.DramaJobSegmentVideo:
		return r.submitSegmentVideo(job)
	case model.DramaJobRender, model.DramaJobCompose, model.DramaJobVideoExport:
		return r.submitRender(job)
	case model.DramaJobSegmentPrompt:
		return r.submitSegmentPrompt(job, reading)
	}
	return nil, true, nil
}

// submitSegmentPrompt 让文本模型按镜头表把一个剧情段写成完整视频提示词。
func (r *dramaRun) submitSegmentPrompt(job *model.DramaJob, reading *dramaSkillReading) (*model.Task, bool, error) {
	segment, err := r.s.repo.DramaSegment(r.project.ID, job.ShotID)
	if err != nil {
		return nil, false, err
	}
	var payload dramaRevisionPayload
	if job.PayloadJSON != "" {
		if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil {
			return nil, false, err
		}
		if (job.Attempt > 0 || payload.Rewrite != nil || reading != nil) && payload.Revision != segment.Revision {
			return nil, true, nil
		}
		if payload.Revision != segment.Revision {
			payload.PreviousWork = nil
		}
	}
	payload.Revision = segment.Revision
	initial, _ := json.Marshal(payload)
	job.PayloadJSON = string(initial)
	if segment.PromptStatus != "" && !(payload.Rewrite != nil && segment.PromptStatus == model.DramaMediaQueued) && !(reading != nil && segment.PromptStatus == model.DramaMediaRunning) {
		return nil, true, nil
	}
	shots, err := r.s.repo.DramaShots(segment.EpisodeID)
	if err != nil {
		return nil, false, err
	}
	castByID := make(map[string]model.DramaCast, len(r.casts))
	for _, cast := range r.casts {
		castByID[cast.ID] = cast
	}
	rows, err := r.s.repo.DramaSegments(segment.EpisodeID)
	if err != nil {
		return nil, false, err
	}
	episode, err := r.s.repo.DramaEpisode(r.project.ID, segment.EpisodeID)
	if err != nil {
		return nil, false, err
	}
	settings, meta := dramaEpisodeStyleSettings(r.settings, r.meta, *episode)
	drafts := buildDramaSegmentDrafts(settings, meta, shots, castByID, rows)
	for position, draft := range drafts {
		if draft.view.Index != segment.SegmentIndex {
			continue
		}
		previous := ""
		if position > 0 && !draft.input.NewScene {
			priorShots := drafts[position-1].input.Shots
			previous = priorShots[len(priorShots)-1].ContinuityRecord()
		}
		profile, err := r.s.dramaVideoProfile(segmentVideoChoice(*segment, settings.Models.Video))
		if err != nil {
			return nil, false, err
		}
		seconds := max(1, int((draft.view.DurationMs+999)/1000))
		if maxSec := profile.maxSeconds(); maxSec == 0 || draft.view.DurationMs <= int64(maxSec)*1000 {
			if snapped := production.SnapVideoSeconds(draft.view.DurationMs, profile.Durations); int64(snapped)*1000 >= draft.view.DurationMs {
				seconds = snapped
			}
		}
		draft.passthrough = episode.Passthrough
		draft.input.TrailingHandleMs = int64(seconds)*1000 - draft.view.DurationMs
		payload.ContentDurationMs = 0
		if draft.input.TrailingHandleMs > 0 {
			payload.ContentDurationMs = draft.view.DurationMs
		}
		preview := r.segmentPromptPreview(settings, draft, segment, rows, castByID)
		draft.input.GenerateAudio = preview.GenerateAudio
		draft.input.FirstFrame = !preview.TailFrameAsReference && (preview.FirstFramePending || preview.FirstFrameResourceID != "")
		draft.input.TailFrameAsReference = preview.TailFrameAsReference
		maxChars, err := segmentPromptBudget(profile, preview)
		if err != nil {
			return nil, false, err
		}
		// 文本模型数字数常常超出要求，写作目标比硬上限再留一成；硬上限在结果回写时校验。
		draft.input.MaxChars = maxChars * 9 / 10
		// A custom attachment selection does not remove the actual cast
		// from the writer's source. These additional labels are authorship only.
		writerRefs := dramaSegmentAuthoringReferences(settings, meta, draft, castByID)
		for _, ref := range writerRefs[len(draft.view.Request.References):] {
			subject := dramaShotSubjectReference(castByID[ref.CastID], castByID)
			subject.Label = ref.Label
			draft.input.References = append(draft.input.References, subject)
		}
		if preview.ReferenceAttachmentsOnly {
			draft.input = segmentPromptInputWithAvailableReferences(draft.input, preview)
		}
		payload.PromptReferences = dramaSegmentPromptLabels(writerRefs)
		payload.Seconds, payload.MaxChars, payload.Condensed = seconds, maxChars, 0
		encoded, _ := json.Marshal(payload)
		job.PayloadJSON = string(encoded)
		modelChoice, skillRef := settings.Models.textFor(DramaStepPrompt), settings.PromptSkill
		if payload.Rewrite != nil {
			modelChoice, skillRef = payload.Rewrite.Prompt.Model, payload.Rewrite.Prompt.Skill
		}
		method, err := r.writingMethod(modelChoice, skillRef, DramaStepPrompt, "视频提示词", &profile, reading)
		if err != nil {
			return nil, false, err
		}
		video := segmentVideoChoice(*segment, settings.Models.Video)
		method.focus = fmt.Sprintf("《%s》第 %d 段，%d 秒，共 %d 镜，视频模型 %s，运镜动感 %d/10。%s", draft.input.Title, draft.input.Index+1, seconds, len(draft.input.Shots), firstNonEmpty(video.Label, video.ModelKey, video.LogicalModelID), draft.input.CameraMotion, production.SegmentSoundDirection(draft.input.GenerateAudio, draft.input.SoundMode))
		prompt := production.SegmentWriterPrompt(draft.input, previous, method.promptSkill())
		if job.Attempt > 0 {
			prompt += "\n上次输出为空或正文过短。请根据本段镜头和对白，重新输出完整可用的视频提示词正文。"
		}
		task, err := r.createWritingTask(job, method, prompt, production.SegmentWriterSystemPrompt(), settings)
		return task, false, err
	}
	return nil, true, nil
}

// dramaPromptCondenseAttempts 是段提示词超出视频模型上限时自动精简的次数上限。
const dramaPromptCondenseAttempts = 2

// dramaMinPromptBudget 是段提示词正文至少要有的字符数；参考图说明占掉太多时直接报错，不写一段注定被拒的提示词。
const dramaMinPromptBudget = 300

func (r *dramaRun) segmentPromptBudget(settings DramaSettings, profile dramaVideoProfile, draft dramaSegmentDraft, segment *model.DramaSegment, casts map[string]model.DramaCast) (int, error) {
	request, _, _, _ := r.s.prepareDramaSegment(settings, draft, *segment, nil, casts)
	return segmentPromptBudget(profile, request)
}

const dramaMaxSegmentPromptRunes = 12000

func (r *dramaRun) segmentPromptPreview(settings DramaSettings, draft dramaSegmentDraft, segment *model.DramaSegment, rows []model.DramaSegment, casts map[string]model.DramaCast) DramaSegmentRequest {
	var previous *model.DramaSegment
	for i := range rows {
		if rows[i].ID == segment.ID && i > 0 && !settings.parallelVideo() {
			previous = &rows[i-1]
		}
	}
	// 预演失败（如画幅不符）不阻止撰写：提交视频时会报出同一原因，届时也会再核对一次字数。
	request, _, _, _ := r.s.prepareDramaSegment(settings, draft, *segment, previous, casts)
	return request
}

// segmentPromptInputWithAvailableReferences keeps the logical labels that will
// actually be sent with the video request. Other assets remain available as
// text context without giving the text model a reference number it cannot use.
func segmentPromptInputWithAvailableReferences(input production.SegmentPromptInput, request DramaSegmentRequest) production.SegmentPromptInput {
	sent := make(map[string]bool, len(request.References))
	for _, reference := range request.References {
		sent[reference.Label] = reference.Sent
	}
	input.References = slices.Clone(input.References)
	for index := range input.References {
		label := input.References[index].Label
		input.References[index].AttachmentOnly = request.ReferenceAttachmentsOnly && label != "" && sent[label]
		if !sent[label] || request.ReferenceAttachmentsOnly {
			input.References[index].Label = ""
		}
	}
	return input
}

// segmentPromptBudget 取制作台正文上限与模型扣除参考图说明后的可用字数中的较小值。
func segmentPromptBudget(profile dramaVideoProfile, request DramaSegmentRequest) (int, error) {
	if profile.PromptMaxChars <= 0 {
		return dramaMaxSegmentPromptRunes, nil
	}
	header := utf8.RuneCountInString(request.Header)
	budget := profile.PromptMaxChars - header - 2
	if budget < dramaMinPromptBudget {
		return 0, fmt.Errorf("开头的画风与素材说明占用 %d 个字符，所选视频模型的提示词上限只有 %d 个字符，放不下本段正文；请精简画风、减少本段参考图，或换用提示词上限更大的视频模型", header, profile.PromptMaxChars)
	}
	return min(budget, dramaMaxSegmentPromptRunes), nil
}

func (r *dramaRun) applySegmentPrompt(job *model.DramaJob, task *model.Task) error {
	text, err := dramaTaskText(task)
	if err != nil {
		return &dramaTextOutputIssue{message: err.Error()}
	}
	prompt := production.CleanWrittenPrompt(text)
	if utf8.RuneCountInString(prompt) < 50 {
		return &dramaTextOutputIssue{message: "模型返回的视频提示词过短"}
	}
	var payload dramaRevisionPayload
	if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil {
		return err
	}
	if payload.MaxChars <= 0 || payload.MaxChars > dramaMaxSegmentPromptRunes {
		payload.MaxChars = dramaMaxSegmentPromptRunes
	}
	chars := utf8.RuneCountInString(prompt)
	tooLong := chars > payload.MaxChars
	if tooLong && payload.Condensed < dramaPromptCondenseAttempts {
		return r.condenseSegmentPrompt(job, payload, prompt, chars)
	}
	stored := dramaSegmentEditorPrompt(prompt, payload.PromptReferences)
	fields := map[string]any{"video_prompt": stored, "prompt_seconds": payload.Seconds, "prompt_content_duration_ms": production.ConfirmedSegmentEditPoint(prompt, payload.ContentDurationMs)}
	if !tooLong {
		fields["prompt_status"], fields["prompt_error"] = model.DramaMediaReady, ""
	}
	segment, err := r.s.repo.DramaSegment(r.project.ID, job.ShotID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	if segment.Revision != payload.Revision {
		return nil
	}
	if !tooLong && r.production != nil && !dramaGuideActive(r.production) && strings.TrimSpace(segment.VideoPromptOverride) != "" {
		fields["prompt_status"] = model.DramaPromptReview
		fields["prompt_error"] = "AI 新稿已生成，原手写内容仍保留。可采用 AI 版本，或核对后确认使用当前提示词。"
	}
	if payload.PromptReferences != nil {
		segment.VideoPrompt = ""
		snapshot := dramaSegmentStoredLabels(*segment, payload.PromptReferences)
		if dramaSegmentPromptHasReferences(stored) {
			snapshot[dramaShotMediaDigest(stored)] = payload.PromptReferences
		}
		encoded, err := json.Marshal(snapshot)
		if err != nil {
			return err
		}
		fields["reference_labels_json"] = string(encoded)
	}
	if payload.Rewrite != nil && !tooLong {
		return r.s.repo.ApplyDramaRewritePrompt(job.ProjectID, job.EpisodeID, job.ShotID, payload.Revision, fields)
	}
	applied, err := r.s.repo.UpdateDramaSegmentRevision(job.ShotID, payload.Revision, fields)
	if err != nil {
		return err
	}
	if !applied {
		return nil
	}
	if err := r.s.repo.AdvanceDramaGuideRevision(r.project.ID); err != nil {
		return err
	}
	if tooLong {
		return &dramaTextOutputIssue{message: fmt.Sprintf("视频提示词 %d 个字符，自动精简 %d 次后仍超过本段上限 %d 个字符，请手动精简或重新撰写", chars, payload.Condensed, payload.MaxChars), condenseExhausted: true}
	}
	return nil
}

// condenseSegmentPrompt 让文本模型把超长的段提示词精简到上限内。同一作业换成精简任务继续运行，
// 撰写状态保持“撰写中”，精简结果回写时按同一上限再校验一次。
func (r *dramaRun) condenseSegmentPrompt(job *model.DramaJob, payload dramaRevisionPayload, prompt string, chars int) error {
	segment, err := r.s.repo.DramaSegment(r.project.ID, job.ShotID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	if segment.Revision != payload.Revision {
		// 撰写期间镜头或参考图已改，这一版作废，调度会按新素材重写。
		return nil
	}
	if r.production.Status != model.DramaStatusRunning && !job.RunWhilePaused {
		return &dramaSyncDeferred{err: errDramaContinuationPaused}
	}
	episode, err := r.s.repo.DramaEpisode(r.project.ID, segment.EpisodeID)
	if err != nil {
		return err
	}
	settings := dramaEpisodeSettings(r.settings, *episode)
	// 计数随绑定一起落库；提交失败时恢复原值，不占用用户重试时的精简次数。
	previousPayload := job.PayloadJSON
	payload.Condensed++
	encoded, _ := json.Marshal(payload)
	job.PayloadJSON = string(encoded)
	modelChoice := settings.Models.textFor(DramaStepPrompt)
	if payload.Rewrite != nil {
		modelChoice = payload.Rewrite.Prompt.Model
	}
	task, err := r.createTaskWith(job, modelChoice, "text", "text", production.SegmentCondensePrompt(prompt, payload.MaxChars), r.textInputWithSettings(job, production.SegmentCondenseSystemPrompt(), "condense", settings))
	if err != nil {
		job.PayloadJSON = previousPayload
		if errors.Is(err, repository.ErrDramaBudgetInsufficient) {
			r.production.Status, r.production.PauseReason = model.DramaStatusPaused, dramaBudgetPauseReason
			return &dramaSyncDeferred{err: err}
		}
		if errors.Is(err, repository.ErrDramaJobChanged) || errors.Is(err, errDramaContinuationPaused) {
			return &dramaSyncDeferred{err: err}
		}
		return &dramaResultIssue{message: fmt.Sprintf("视频提示词 %d 个字符，超过本段上限 %d 个字符，自动精简未能提交：%s", chars, payload.MaxChars, err.Error())}
	}
	return &dramaJobContinued{taskID: task.ID}
}

func (r *dramaRun) metadata(job *model.DramaJob) map[string]any {
	return map[string]any{"source": "drama_production", "dramaJobId": job.ID, "domainProjectId": r.project.ID, "episodeId": job.EpisodeID, "shotId": job.ShotID}
}

func (r *dramaRun) createTaskWith(job *model.DramaJob, choice DramaModelChoice, capability string, operation string, prompt string, input map[string]any) (*model.Task, error) {
	managed := false
	if capability == "text" {
		step, _ := input["dramaTextStep"].(string)
		delete(input, "dramaTextStep")
		var routeErr error
		var level string
		choice, managed, routeErr = dramaRoute(r.s.repo, step, choice, &level)
		applyWorkflowLevel(input, level)
		if routeErr != nil {
			return nil, routeErr
		}
	}
	if choice.Empty() {
		return nil, fmt.Errorf("没有可用的%s模型", map[string]string{"text": "文本", "image": "图片", "video": "视频"}[capability])
	}
	baseConfig, _ := input["config"].(map[string]any)
	submit := func(selected DramaModelChoice) (*model.Task, error) {
		config := maps.Clone(baseConfig)
		if config == nil {
			config = map[string]any{}
		}
		if selected.ChannelID != "" {
			config["channelId"], config["model"], config["channelModelKey"] = selected.ChannelID, selected.ModelKey, selected.ModelKey
		}
		taskInput := maps.Clone(input)
		taskInput["config"], taskInput["mode"], taskInput["prompt"] = config, capability, prompt
		req := CreateTaskRequest{ProjectID: r.project.ID, Type: "canvas_" + capability, Operation: operation, Prompt: prompt, LogicalModelID: selected.LogicalModelID, Model: selected.ModelKey, Input: taskInput}
		return r.s.submitDramaTask(r.project.UserID, req, job)
	}
	task, err := submit(choice)
	// 原模型下线或失去全部启用线路时，准入尚未创建任务或冻结积分，可改用默认文本模型。
	if !managed && capability == "text" && errors.Is(err, errTaskModelUnavailable) {
		options, _, lookupErr := r.s.dramaModelOptions(r.project.UserID, capability)
		if lookupErr != nil {
			return nil, WrapAppError(500, "读取默认文本模型失败，请稍后重试", errors.Join(err, lookupErr))
		}
		options = slices.DeleteFunc(options, func(option DramaModelOption) bool {
			return dramaChoiceCacheKey(option.Choice) == dramaChoiceCacheKey(choice)
		})
		fallback, ok := preferredDramaOption(options, r.settings)
		if !ok {
			name := firstNonEmpty(choice.ModelKey, choice.LogicalModelID, choice.Label)
			unavailable := NewModelError(ErrCodeInvalidModelSelection, fmt.Sprintf("文本模型「%s」不可用，当前没有可用的默认文本模型，请联系管理员检查文本模型配置", name))
			unavailable.Cause = err
			return nil, unavailable
		}
		choice = fallback.Choice
		task, err = submit(choice)
	}
	// 准入只说“指定的模型不存在”；作品里可能选了多个模型，点名是哪一个、去哪里改。
	var modelErr *ModelError
	if errors.As(err, &modelErr) && modelErr.ErrorCode == ErrCodeInvalidModelSelection {
		return nil, dramaModelUnavailable(capability, choice, "不可用（"+modelErr.Error()+"）")
	}
	return task, err
}

// imageRequest 把某类参考图的期望画幅与分辨率换算到该类所用图片模型真正支持的尺寸；一轮调度内按模型、画幅与档位缓存。
func (r *dramaRun) imageRequest(kind string) dramaImageRequest {
	if r.imageSizes == nil {
		r.imageSizes = map[string]dramaImageRequest{}
	}
	choice, ratio, tier := r.settings.Models.imageFor(kind), r.castImageRatio(kind), r.settings.Assets.ResolutionFor(kind)
	key := dramaChoiceCacheKey(choice) + "|" + ratio + "|" + tier
	request, cached := r.imageSizes[key]
	if !cached {
		request = r.s.dramaImageRequestFor(choice, ratio, tier)
		r.imageSizes[key] = request
	}
	return request
}

func dramaChoiceCacheKey(choice DramaModelChoice) string {
	if choice.LogicalModelID != "" {
		return "l:" + choice.LogicalModelID
	}
	return "c:" + choice.ChannelID + ":" + choice.ModelKey
}

// castImageRatio 是设定参考图的期望画幅：场景与道具统一横版 16:9，角色按参考图方案。
func (r *dramaRun) castImageRatio(kind string) string {
	if kind == "character" {
		return r.settings.Assets.CharacterRatio
	}
	return production.AssetImageRatio
}

// textInput 让上游以流式返回：剧本与分镜这类长输出在非流式下要等全部写完才回第一个字节，
// 中转站前的网关（如 Cloudflare 约 100 秒无响应）会先断开并报 524；流式边写边回，连接一直有数据。
// 结果仍在流结束后整段写入任务结果，模型声明不支持流式时由执行层改走非流式。
func (r *dramaRun) textInput(job *model.DramaJob, systemPrompt string, step string) map[string]any {
	return r.textInputWithSettings(job, systemPrompt, step, r.settings)
}

func (r *dramaRun) textInputWithSettings(job *model.DramaJob, systemPrompt string, step string, settings DramaSettings) map[string]any {
	thinkingStep := step
	switch step {
	case "duration", "group":
		thinkingStep = DramaStepScript
	case "condense":
		thinkingStep = DramaStepPrompt
	}
	return map[string]any{
		"dramaTextStep": step, "config": map[string]any{"systemPrompt": systemPrompt},
		"textOptions": map[string]any{"stream": true, "thinkingLevel": settings.TextThinking.levelFor(thinkingStep)},
		"metadata":    r.metadata(job),
	}
}

func (r *dramaRun) loadChapters(ids []string) ([]production.Chapter, error) {
	var units []model.ProjectUnit
	var err error
	if ids == nil {
		units, err = r.s.repo.DramaChapters(r.project.ID)
	} else {
		units, err = r.s.repo.DramaChaptersByIDs(r.project.ID, ids)
	}
	if err != nil {
		return nil, err
	}
	return dramaSourceChapters(units), nil
}

func dramaSourceChapters(units []model.ProjectUnit) []production.Chapter {
	chapters := make([]production.Chapter, 0, len(units))
	for _, unit := range units {
		chapters = append(chapters, production.Chapter{ID: unit.ID, Index: unit.Position + 1, Title: unit.Title, Text: unit.SourceText})
	}
	return chapters
}

func (r *dramaRun) submitBible(job *model.DramaJob, reading *dramaSkillReading) (*model.Task, bool, error) {
	source, err := r.loadBibleSource(job)
	if err != nil {
		return nil, false, err
	}
	scope, chapters := source.extraction, source.chapters
	method, err := r.writingMethod(r.settings.Models.textFor(DramaStepBible), r.settings.BibleSkill, DramaStepBible, "资产提取", nil, reading)
	if err != nil {
		return nil, false, err
	}
	if len(chapters) > 0 {
		method.focus = fmt.Sprintf("从《%s》到《%s》共 %d 章提取角色、造型、道具与场景。作品画风《%s》。", chapters[0].Title, chapters[len(chapters)-1].Title, len(chapters), r.settings.StyleName)
	}
	skill := method.promptSkill()
	var prompt string
	systemPrompt := production.BibleSystemPrompt()
	settings := dramaPromptSettings(r.settings)
	if scope != nil {
		prompt = production.BibleExtractionSourcePrompt(r.project.Name, settings, chapters, dramaBibleSampleRunes, skill, scope.AssetKind, source.reference)
		systemPrompt = production.BibleExtractionSystemPrompt(scope.AssetKind)
	} else if source.reference != nil {
		prompt = production.BibleWithReferencePrompt(r.project.Name, settings, chapters, dramaBibleSampleRunes, skill, *source.reference, source.initial != nil)
	} else {
		prompt = production.BiblePrompt(r.project.Name, settings, chapters, dramaBibleSampleRunes, skill)
	}
	if notes := strings.TrimSpace(r.settings.WorldNotes); notes != "" {
		prompt = "【作者指定的作品世界锚卡】\n" + notes + "\n本卡优先于画风和推测。\n" + prompt
	}
	task, err := r.createWritingTask(job, method, prompt, systemPrompt, r.settings)
	return task, false, err
}

func (r *dramaRun) bibleSummary() string {
	var b strings.Builder
	if direction := r.settings.worldDirection(r.meta); direction != "" {
		b.WriteString("世界锚卡：" + direction + "\n")
	}
	if r.meta.Logline != "" {
		b.WriteString("卖点：" + r.meta.Logline + "\n")
	}
	if r.meta.Tone != "" {
		b.WriteString("基调：" + r.meta.Tone + "\n")
	}
	b.WriteString(r.castSummary("character", 24, nil))
	return b.String()
}

func (r *dramaRun) castSummary(kind string, limit int, chapters []int) string {
	var b strings.Builder
	count := 0
	for _, cast := range r.casts {
		if cast.Kind != kind || cast.ParentID != "" || count >= limit {
			continue
		}
		count++
		aliases := decodeStringList(cast.AliasesJSON)
		line := "- " + cast.Name
		if len(aliases) > 0 {
			line += "（又称 " + strings.Join(aliases, "、") + "）"
		}
		if kind == "character" {
			if len(chapters) > 0 {
				looks := dramaLooksForCharacter(r.casts, cast.ID)
				defaultLook := production.DefaultLook(dramaLookRanges(looks), chapters)
				for _, look := range looks {
					line += " · 造型：" + look.LookName
					if look.ID == defaultLook {
						line += "（本集默认）"
					}
				}
			}
			b.WriteString(line + "\n")
			if cast.Role != "" {
				b.WriteString("定位：" + cast.Role + "\n")
			}
			if cast.Description != "" {
				b.WriteString("角色说明：\n" + cast.Description + "\n")
			}
			if cast.Appearance != "" {
				b.WriteString("外观：" + cast.Appearance + "\n")
			}
			if cast.VoiceInstructions != "" {
				b.WriteString("声音：" + cast.VoiceInstructions + "\n")
			}
			if structured := dramaCharacterStructuredText(cast, false); structured != "" {
				b.WriteString("已保存的人物补充设定（与旧描述冲突时以此处为准）：\n" + structured + "\n")
			}
			continue
		}
		if detail := firstNonEmpty(cast.Role, cast.Description); detail != "" {
			line += "：" + truncateRunes(detail, 60)
		}
		if cast.Appearance != "" {
			line += " · 外观：" + truncateRunes(cast.Appearance, 100)
		}
		b.WriteString(line + "\n")
	}
	return b.String()
}

func (r *dramaRun) submitPlan(job *model.DramaJob, reading *dramaSkillReading) (*model.Task, bool, error) {
	var payload dramaPlanPayload
	if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil {
		return nil, false, err
	}
	if payload.Start != r.production.PlanCursor {
		return nil, true, nil
	}
	chapters, err := r.loadChapters(nil)
	if err != nil {
		return nil, false, err
	}
	if payload.End > len(chapters) {
		payload.End = len(chapters)
	}
	next, err := r.s.repo.MaxDramaEpisodeNumber(r.project.ID)
	if err != nil {
		return nil, false, err
	}
	previous := ""
	if last, err := r.s.repo.LastDramaEpisode(r.project.ID); err == nil && last != nil {
		previous = last.Cliffhanger
	}
	method, err := r.writingMethod(r.settings.Models.textFor(DramaStepPlan), r.settings.PlanSkill, DramaStepPlan, "分集规划", nil, reading)
	if err != nil {
		return nil, false, err
	}
	prompt := production.PlanPrompt(r.project.Name, r.settings.Settings, r.bibleSummary(), chapters[payload.Start:payload.End], next+1, previous, method.promptSkill())
	method.focus = fmt.Sprintf("为第 %d 至 %d 章规划分集，下一集编号 %d，目标单集 %d 秒。上集悬念：%s", payload.Start+1, payload.End, next+1, r.settings.EpisodeSeconds, dramaSkillExcerpt(previous))
	if payload.InvalidOutput != "" {
		prompt += "\n【上一版分集需要纠正】\n" + payload.InvalidOutput + "\n请按本批原文纠正取材范围，并为有意回看的内容交代用途。"
		payload.InvalidOutput = ""
		encoded, err := json.Marshal(payload)
		if err != nil {
			return nil, false, err
		}
		method.writerPayload = string(encoded)
	}
	task, err := r.createWritingTask(job, method, prompt, production.PlanSystemPrompt(), r.settings)
	return task, false, err
}

func (r *dramaRun) submitScript(job *model.DramaJob, reading *dramaSkillReading) (*model.Task, bool, error) {
	episode, err := r.s.repo.DramaEpisode(r.project.ID, job.EpisodeID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, true, nil
		}
		return nil, false, err
	}
	var payload dramaRevisionPayload
	_ = json.Unmarshal([]byte(job.PayloadJSON), &payload)
	if (payload.Preview && episode.Revision != payload.Revision) || (!payload.Preview && episode.Stage != model.DramaEpisodeScript) {
		return nil, true, nil
	}
	settings, meta := dramaEpisodeStyleSettings(r.settings, r.meta, *episode)
	payload.Story = settings.Storyboard.SegmentMode == production.SegmentStory && !episode.Passthrough
	modelChoice, skillRef := settings.Models.textFor(DramaStepScript), settings.ScriptSkill
	if payload.Rewrite != nil {
		if payload.Revision != episode.Revision || !episode.RewriteReviewRequired {
			return nil, true, nil
		}
		modelChoice, skillRef = payload.Rewrite.Script.Model, payload.Rewrite.Script.Skill
	} else {
		if episode.RewriteReviewRequired || (reading != nil && payload.Revision != episode.Revision) {
			return nil, true, nil
		}
		payload.Revision = episode.Revision
	}
	if production.NormalizeSourceFormat(episode.SourceFormat) == production.SourceNovel {
		payload.NovelDialogueMode = settings.NovelDialogueMode
	} else {
		payload.NovelDialogueMode = ""
	}
	encodedPayload, err := json.Marshal(payload)
	if err != nil {
		return nil, false, err
	}
	job.PayloadJSON = string(encodedPayload)
	chapters, err := r.loadEpisodeSources(episode)
	if err != nil {
		return nil, false, err
	}
	var videoDurations production.DurationOptions
	var profile dramaVideoProfile
	if payload.Story {
		scripted, err := readDramaStoryboardSource(episode, chapters)
		if err != nil {
			return nil, false, err
		}
		if scripted != nil {
			prompt := production.StoryGroupingPrompt(scripted, dramaStoryboardDurations(settings.Storyboard, scripted, true))
			task, err := r.createTaskWith(job, modelChoice, "text", "text", prompt, r.textInputWithSettings(job, "你按剧情给已定稿分镜分组。只返回符合指定结构的 JSON。", "group", settings))
			return task, false, err
		}
	} else {
		profile, err = r.s.dramaVideoProfile(settings.Models.Video)
		if err != nil {
			return nil, false, err
		}
		videoDurations = profile.Durations
	}
	var dialogue production.ScriptDialoguePlan
	if len(chapters) > 0 && production.NormalizeSourceFormat(episode.SourceFormat) != production.SourceStoryboard {
		if r.chapterOwners == nil {
			r.chapterOwners, err = loadDramaChapterOwners(r.s.repo, r.project.ID)
			if err != nil {
				return nil, false, err
			}
		}
		dialogue = r.chapterOwners.sourceDialogue(episode, chapters)
	}
	method, err := r.writingMethod(modelChoice, skillRef, DramaStepScript, "分镜拆分", &profile, reading)
	if err != nil {
		return nil, false, err
	}
	method.focus = fmt.Sprintf("第 %d 集《%s》，目标 %d 秒，素材 %s，小说对白模式 %s，镜头节奏 %s、运镜动感 %d/10。%s", episode.Number, episode.Title, settings.EpisodeSeconds, episode.SourceFormat, payload.NovelDialogueMode, settings.Storyboard.Pacing, settings.Storyboard.CameraMotion, dramaSkillExcerpt(episode.Synopsis))
	chapterNumbers := make([]int, 0, len(chapters))
	for _, chapter := range chapters {
		chapterNumbers = append(chapterNumbers, chapter.Index)
	}
	prompt := production.ScriptPrompt(production.ScriptContext{
		Segment: settings.Storyboard.SegmentLimits(videoDurations), VideoDurations: videoDurations,
		Title: r.project.Name, Settings: dramaPromptSettings(settings), VisualRules: meta.VisualRules, WorldDirection: settings.worldDirection(meta),
		EpisodeNumber: episode.Number, EpisodeTitle: episode.Title, Synopsis: episode.Synopsis, Hook: episode.Hook, Cliffhanger: episode.Cliffhanger,
		CastSummary: r.castSummary("character", 30, chapterNumbers), PropSummary: r.castSummary("prop", 20, nil), SceneSummary: r.castSummary("scene", 20, nil), SourceChapters: chapters,
		SourceFormat: episode.SourceFormat, SourceDialogue: dialogue, Skill: method.promptSkill(),
	})
	if job.Attempt > 0 {
		var attempts []DramaJobAttempt
		if err := json.Unmarshal([]byte(job.AttemptsJSON), &attempts); err != nil {
			return nil, false, err
		}
		for _, attempt := range slices.Backward(attempts) {
			if attempt.Status == dramaAttemptAutoRewrite {
				prompt += "\n【上一版分镜需要纠正】\n" + attempt.Error + "\n请重新依据原文和本集大纲编排，遵守本次素材与对白规则，同时满足整集预算和视频模型的段时长。"
				break
			}
		}
	}
	systemPrompt := production.ScriptSystemPrompt(episode.SourceFormat, payload.NovelDialogueMode)
	if dialogue.ValidateSpeakerTurns(settings.Storyboard) != nil {
		// More speaker changes than there are available shots cannot be transcribed verbatim.
		systemPrompt += "如果原文的发言轮次数超过可用镜头数，仍按要求完成镜头和剧情分段。优先保留推动剧情的完整原句和原有发言顺序；放不下的台词由用户在镜头编辑中补充。"
	}
	task, err := r.createWritingTask(job, method, prompt, systemPrompt, settings)
	return task, false, err
}

func (r *dramaRun) submitCastImage(job *model.DramaJob) (*model.Task, bool, error) {
	cast, err := r.s.repo.DramaCast(r.project.ID, job.CastID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, true, nil
		}
		return nil, false, err
	}
	// 槽位处于 running 可能是本工作的上一轮尝试，只有已就绪、已失败（终态）或锁定时才不再需要。
	if cast.Locked || cast.ImageStatus == model.DramaMediaReady || cast.ImageStatus == model.DramaMediaFailed {
		return nil, true, nil
	}
	if job.AutoRetry > 0 {
		var submitted dramaRevisionPayload
		if err := json.Unmarshal([]byte(job.PayloadJSON), &submitted); err != nil {
			return nil, false, err
		}
		if submitted.Revision != cast.Revision {
			return nil, true, nil
		}
	}
	if cast.ImageStatus != model.DramaMediaQueued && !dramaCastHasImageDefinition(*cast) {
		return nil, true, nil
	}
	settings, meta := r.settings, r.meta
	if job.EpisodeID != "" {
		episode, err := r.s.repo.DramaEpisode(r.project.ID, job.EpisodeID)
		if err != nil {
			return nil, false, dramaLookupError(err)
		}
		settings, meta = dramaEpisodeStyleSettings(settings, meta, *episode)
	}
	assets := settings.Assets
	// 造型以所属角色参考图识别身份，年龄、体态和服装按本次造型，仍使用作品的参考图方案。
	var baseImage *model.DramaCast
	if cast.ParentID != "" {
		base, baseErr := r.s.repo.DramaCast(r.project.ID, cast.ParentID)
		if baseErr != nil {
			return nil, false, baseErr
		}
		// 底图还没生成：等角色本体参考图就绪后再排造型，保证同一张脸。
		if base.ImageStatus != model.DramaMediaReady || base.ImageResourceID == "" {
			return nil, true, nil
		}
		baseImage = base
	}
	prompt := buildDramaCastImagePrompt(settings, meta, *cast)
	plan, err := r.s.dramaCastImagePlanFor(r.s.repo, r.project.UserID, settings, *cast)
	if err != nil {
		return nil, false, err
	}
	metadata := r.metadata(job)
	metadata["assetMode"], metadata["assetRatio"] = assets.Mode, plan.Ratio
	metadata["subjectReferenceIds"], metadata["styleReferenceIds"] = plan.Options.SubjectReferenceIDs, plan.Options.StyleReferenceIDs
	if assets.SourceSkillID != "" {
		metadata["assetSourceSkillId"], metadata["assetSourcePath"] = assets.SourceSkillID, assets.SourcePath
	}
	config := map[string]any{"count": "1"}
	plan.Request.apply(config)
	input := map[string]any{"config": config, "metadata": metadata}
	refs := []any{}
	if baseImage != nil {
		if _, err := r.s.repo.ResourceForUser(r.project.UserID, baseImage.ImageResourceID); err != nil {
			return nil, false, err
		}
		ref, refErr := r.s.dramaResourceReference(baseImage.ImageResourceID, "参考图1", "reference_image")
		if refErr != nil {
			return nil, false, refErr
		}
		refs = append(refs, ref)
	}
	for _, resource := range plan.Resources {
		ref, err := r.s.dramaResourceReference(resource.ID, fmt.Sprintf("参考图%d", len(refs)+1), "reference_image")
		if err != nil {
			return nil, false, err
		}
		refs = append(refs, ref)
	}
	if len(refs) > 0 {
		input["referenceImages"] = refs
	}
	task, err := r.createTaskWith(job, plan.Choice, "image", plan.Intent.Operation, prompt, input)
	return task, false, err
}

func dramaScriptTiming(settings DramaSettings, shots []production.ScriptShot, sourceFormat string, imported bool, profile dramaVideoProfile) ([]int64, []production.Segment, error) {
	format := production.NormalizeSourceFormat(sourceFormat)
	if !imported && format == production.SourceNovel {
		return settings.Storyboard.PlanEpisodeTiming(shots, settings.EpisodeSeconds, profile.Durations)
	}
	return settings.Storyboard.PlanWrittenTiming(shots, imported || format == production.SourceStoryboard, profile.Durations)
}

func dramaRenderSize(aspect string) (int, int) {
	switch aspect {
	case "16:9":
		return 1920, 1080
	case "1:1":
		return 1080, 1080
	case "3:4":
		return 1080, 1440
	case "4:3":
		return 1440, 1080
	}
	return 1080, 1920
}

// buildDramaTimeline 把一集镜头装配为时间线：按各段视频文件实测时长首尾相接。
// sourceDurationMs 优先（resource.DurationMs）；没有探测时长时回退到入库的 video_seconds。
// 故意裁切留给画布「到画布精剪」多轨时间线，自动成片不再按设定秒 trim/tpad。
func buildDramaTimeline(segments []model.DramaSegment, aspect string, sourceDurationMs map[string]int64, allowIncomplete bool) (renderProject, bool, error) {
	width, height := dramaRenderSize(aspect)
	visible := true
	timeline := renderProject{Version: 2, Width: width, Height: height, Tracks: []renderTrack{{ID: "video", Kind: "video", Visible: &visible}}}
	incomplete := false
	for _, seg := range segments {
		if seg.VideoStatus != model.DramaMediaReady || seg.VideoResourceID == "" {
			if !allowIncomplete {
				return timeline, false, errors.New("自动合成需要所有剧情段视频就绪")
			}
			incomplete = true
			if seg.VideoStatus != model.DramaMediaStale || seg.VideoResourceID == "" {
				continue
			}
		}
		duration := sourceDurationMs[seg.VideoResourceID]
		if duration <= 0 {
			duration = int64(seg.VideoSeconds) * 1000
		}
		if duration <= 0 {
			return timeline, incomplete, fmt.Errorf("第 %d 段视频缺少时长，无法合成", seg.SegmentIndex+1)
		}
		appendDramaVideoClip(&timeline, "v-"+seg.ID, seg.VideoResourceID, duration)
	}
	if len(timeline.Clips) == 0 {
		return timeline, incomplete, errors.New("还没有可合成的段视频")
	}
	return timeline, incomplete, nil
}

// dramaSegmentSourceDurations validates selected clips and reads their measured durations.
func dramaSegmentSourceDurations(repo *repository.Repository, userID string, segments []model.DramaSegment, allowIncomplete bool) (map[string]int64, error) {
	durations := make(map[string]int64, len(segments))
	for _, segment := range segments {
		if segment.VideoResourceID == "" || (segment.VideoStatus != model.DramaMediaReady &&
			!(allowIncomplete && segment.VideoStatus == model.DramaMediaStale)) {
			continue
		}
		if _, seen := durations[segment.VideoResourceID]; seen {
			continue
		}
		resource, err := repo.ResourceForUser(userID, segment.VideoResourceID)
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, err
		}
		if resource == nil || resource.Status != model.ResourceStatusReady || resource.Kind != "video" || !strings.HasPrefix(resource.MimeType, "video/") {
			return nil, BadAuthRequest(fmt.Sprintf("第 %d 段视频资源不可用，请先生成或采用有效视频", segment.SegmentIndex+1))
		}
		durations[resource.ID] = resource.DurationMs
	}
	return durations, nil
}

func (r *dramaRun) submitRender(job *model.DramaJob) (*model.Task, bool, error) {
	episode, err := r.s.repo.DramaEpisode(r.project.ID, job.EpisodeID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, true, nil
	}
	if err != nil {
		return nil, false, err
	}
	if job.Kind == model.DramaJobVideoExport {
		var payload dramaVideoExportPayload
		if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil {
			return nil, false, err
		}
		return r.s.createDramaRenderTask(r.project, payload.Timeline, job)
	}
	if job.Kind == model.DramaJobCompose {
		var payload dramaComposePayload
		if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil {
			return nil, false, err
		}
		if episode.Revision != payload.Revision || !r.dramaCompositionAspectMatches(*episode, payload.Timeline) {
			return nil, true, nil
		}
		if err := checkDramaCompositionTextJobs(r.s.repo, r.production, episode.ID, nil); err != nil {
			return nil, false, err
		}
		return r.s.createDramaRenderTask(r.project, payload.Timeline, job)
	}
	if episode.Stage != model.DramaEpisodeRender {
		return nil, true, nil
	}
	if job.PayloadJSON != "" {
		var expected dramaRevisionPayload
		if json.Unmarshal([]byte(job.PayloadJSON), &expected) != nil || expected.Revision != episode.Revision {
			return nil, true, nil
		}
	}
	// 先记下版本：时间线装配失败时 failJob 要按这个版本把原因写到本集上，否则本集没有错误、每轮重新排队合成。
	job.PayloadJSON = encodeDramaRevision(episode.Revision)
	settings := dramaEpisodeSettings(r.settings, *episode)
	videos, err := dramaEpisodeVideoTimeline(r.s.repo, r.project.UserID, r.project.ID, episode.ID, settings.AspectRatio, false)
	if err != nil {
		return nil, false, err
	}
	return r.s.createDramaRenderTask(r.project, videos.Timeline, job)
}

func (r *dramaRun) dramaCompositionAspectMatches(episode model.DramaEpisode, timeline renderProject) bool {
	width, height := dramaRenderSize(dramaEpisodeSettings(r.settings, episode).AspectRatio)
	return width == timeline.Width && height == timeline.Height
}

func (s *Service) submitDramaTask(userID string, req CreateTaskRequest, job *model.DramaJob) (*model.Task, error) {
	if s.dramaTaskHook != nil {
		return s.dramaTaskHook(userID, req, nil)
	}
	prepare := &creationTaskPreparation{}
	req.creationPrepare = prepare
	task, err := s.CreateTask(userID, req)
	if err != nil {
		return nil, err
	}
	var input map[string]any
	if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		return nil, err
	}
	if err := s.protectTaskSecrets(input); err != nil {
		return nil, err
	}
	encoded, err := json.Marshal(input)
	if err != nil {
		return nil, err
	}
	task.InputJSON = string(encoded)
	return s.persistDramaTask(job, task, prepare.Order)
}

func (s *Service) persistDramaTask(job *model.DramaJob, task *model.Task, order *model.BillingOrder) (*model.Task, error) {
	policy, err := s.RuntimePolicy()
	if err != nil {
		return nil, err
	}
	if order != nil {
		task.BillingOrderID = order.ID
	}
	// 任务与计费预留、作业绑定在同一事务中提交，提交前不会唤醒 dispatcher。绑定只在作业仍是派发前
	// 读到的状态时生效；期间被取消或重试则整笔回滚，不留下已扣费却没人认领的任务。
	s.storageMu.Lock()
	err = s.repo.Transaction(func(repo *repository.Repository) error {
		current, err := repo.DramaProductionForUpdate(job.ProjectID)
		if err != nil {
			return err
		}
		if (job.Kind == model.DramaJobSegmentPrompt || job.Kind == model.DramaJobScript) && job.Status == model.DramaJobRunning && current.Status != model.DramaStatusRunning && !job.RunWhilePaused {
			return errDramaContinuationPaused
		}
		if job.Kind != model.DramaJobCompose && job.Kind != model.DramaJobVideoExport {
			allowed, err := dramaGuideAllowsScopedJob(repo, current, *job)
			if err != nil {
				return err
			}
			scope, _ := dramaAssetExtraction(job)
			if !allowed || (current.Status != model.DramaStatusRunning && !job.RunWhilePaused && !job.ExplicitComposition() && scope == nil) {
				return repository.ErrDramaJobChanged
			}
		}
		if err := createTaskWithStorageQuotaRepository(repo, task, order, policy); err != nil {
			return err
		}
		return bindDramaRunningTask(repo, job, task.ID)
	})
	s.storageMu.Unlock()
	if errors.Is(err, repository.ErrActiveTaskLimit) {
		return nil, BadAuthRequest(fmt.Sprintf("同时排队或运行的任务最多 %d 个，请等待已有任务完成", policy.Task.ActiveTaskLimit))
	}
	if errors.Is(err, repository.ErrInsufficientCredits) {
		return nil, BadAuthRequest("积分不足，请先使用兑换码充值")
	}
	if errors.Is(err, repository.ErrLogicalModelUnavailable) {
		unavailable := BadAuthRequest("所选模型已停用、归档或配置已更新，请重新选择")
		unavailable.Cause = err
		if errors.Is(err, repository.ErrLogicalModelInactive) {
			unavailable.Cause = errors.Join(errTaskModelUnavailable, err)
		}
		return nil, unavailable
	}
	if err != nil {
		return nil, err
	}
	s.recordActivity(task.UserID, "task", 1)
	_ = s.log(task.UserID, task.ID, "info", "短剧任务已进入队列并绑定作业", "")
	s.wakeTaskDispatcher()
	return taskForOutput(*task), nil
}

func assignDramaSegments(shots []model.DramaShot, limits production.SegmentLimits) {
	scenes := make([]string, len(shots))
	durations := make([]int64, len(shots))
	for i := range shots {
		scenes[i] = shots[i].Scene
		durations[i] = shots[i].DurationMs
		// 过长的镜头独占一段，保留原镜时长，在逐镜出片时校验模型能力。
		if limits.MaxMs > 0 {
			durations[i] = min(durations[i], limits.MaxMs)
		}
	}
	for index, seg := range production.SegmentShotsForVideo(scenes, durations, limits) {
		for i := seg.Start; i < seg.End; i++ {
			shots[i].SegmentIndex = index
			shots[i].SegmentTitle = truncateRunes(seg.Title, 120)
		}
	}
}

func (s *Service) createDramaRenderTask(project *model.Project, timeline renderProject, job *model.DramaJob) (*model.Task, bool, error) {
	if s.dramaTaskHook != nil {
		task, err := s.dramaTaskHook(project.UserID, CreateTaskRequest{Type: model.TaskTypeTimelineRender}, &timeline)
		return task, false, err
	}
	task, err := s.CreateTimelineRenderTask(project.UserID, TimelineRenderCreateRequest{ProjectID: project.ID, Timeline: timeline, prepareOnly: true})
	if err != nil {
		return nil, false, err
	}
	task, err = s.persistDramaTask(job, task, nil)
	return task, false, err
}

func markDramaJobRunning(repo *repository.Repository, job *model.DramaJob) error {
	var err error
	switch job.Kind {
	case model.DramaJobSegmentPrompt:
		var payload dramaRevisionPayload
		_ = json.Unmarshal([]byte(job.PayloadJSON), &payload)
		_, err = repo.UpdateDramaSegmentRevision(job.ShotID, payload.Revision, map[string]any{"prompt_status": model.DramaMediaRunning})
	case model.DramaJobCastImage:
		var payload dramaRevisionPayload
		_ = json.Unmarshal([]byte(job.PayloadJSON), &payload)
		_, err = repo.UpdateDramaCastImageRevision(job.CastID, payload.Revision, []string{"", model.DramaMediaDraft, model.DramaMediaQueued}, map[string]any{"image_status": model.DramaMediaRunning})
	case model.DramaJobSegmentVideo:
		var payload dramaRevisionPayload
		_ = json.Unmarshal([]byte(job.PayloadJSON), &payload)
		_, err = repo.UpdateDramaSegmentVideoRevision(job.ShotID, payload.Revision, payload.VideoRevision, map[string]any{"video_status": model.DramaMediaRunning})
	}
	return err
}
