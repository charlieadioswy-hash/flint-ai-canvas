package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand/v2"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/platform"
	"yingce/backend/internal/repository"

	"github.com/volcengine/volc-sdk-golang/base"
	"gorm.io/gorm"
)

const (
	arkPrivateAssetAPIVersion       = "2024-01-01"
	arkPrivateAssetGroupType        = "AIGC"
	arkPrivateAssetStatusQueued     = "upload_queued"
	arkPrivateAssetStatusGroup      = "creating_group"
	arkPrivateAssetStatusNew        = "creating"
	arkPrivateAssetStatusWait       = "processing"
	arkPrivateAssetStatusLive       = "active"
	arkPrivateAssetStatusFail       = "failed"
	arkPrivateAssetPollLimit        = 3 * time.Minute
	arkPrivateAssetPollInterval     = 2 * time.Second
	arkPrivateAssetWriteAttempts    = 10
	arkPrivateAssetWriteRetryBudget = 2 * time.Minute
)

// 测试可以注入本地控制面服务；生产环境必须根据管理员显式配置的 Region 推导方舟控制面地址，
// 不能接受客户端传入任意控制面 URL。
var arkPrivateAssetAPIBaseURLOverride string

type taskExecutionIDContextKey struct{}

func withTaskExecutionID(ctx context.Context, taskID string) context.Context {
	return context.WithValue(ctx, taskExecutionIDContextKey{}, strings.TrimSpace(taskID))
}

func taskExecutionID(ctx context.Context) string {
	id, _ := ctx.Value(taskExecutionIDContextKey{}).(string)
	return strings.TrimSpace(id)
}

func withoutProviderAnalytics(ctx context.Context) context.Context {
	return context.WithValue(ctx, providerAnalyticsKey{}, providerAnalyticsContext{})
}

func (s *Service) prepareArkPrivateAssetReferences(ctx context.Context, userID string, input *canvasGenerationInput) error {
	// 可信素材 asset:// 仅方舟视频协议支持；Agent Plan Seedream 等图片渠道不能上传或改写。
	if input == nil || input.Mode != "video" || !isArkPrivateAssetVideoConfig(input.Config) {
		return nil
	}
	if _, isTeam := model.TeamIDFromContentKey(userID); isTeam {
		return nil
	}
	hasOwnedReference := false
	for _, reference := range input.ReferenceImages {
		if !strings.HasPrefix(strings.TrimSpace(reference.URL), "asset://") && arkPrivateAssetResourceID(reference) != "" {
			hasOwnedReference = true
			break
		}
	}
	if !hasOwnedReference {
		return nil
	}
	_, setting, err := s.readArkPrivateAssetSetting()
	if err != nil {
		return err
	}
	now := time.Now()
	hasUnsyncedReference := false
	for index := range input.ReferenceImages {
		reference := &input.ReferenceImages[index]
		if strings.HasPrefix(strings.TrimSpace(reference.URL), "asset://") {
			continue
		}
		resourceID := arkPrivateAssetResourceID(*reference)
		if resourceID == "" {
			continue
		}
		arkAssetID, err := s.resolveCertifiedArkAssetID(userID, resourceID, setting, now)
		if err != nil {
			return err
		}
		if arkAssetID != "" {
			reference.URL = "asset://" + arkAssetID
			reference.DataURL = ""
			continue
		}
		hasUnsyncedReference = true
	}
	if !hasUnsyncedReference || !parseBool(input.Config.ArkPrivateAssetUpload, true) {
		return nil
	}
	automaticSyncEnabled, err := arkPrivateAssetAutomaticSyncEnabled(setting)
	if err != nil {
		return err
	}
	if !automaticSyncEnabled {
		return nil
	}
	task, _ := ctx.Value(mediaExecutionTaskKey{}).(model.Task)
	if task.ID != "" {
		if err := s.repo.UpdateTaskProgressForLease(task.ID, task.LeaseOwner, "正在准备参考素材", 0); err != nil {
			return err
		}
	}
	for index := range input.ReferenceImages {
		reference := &input.ReferenceImages[index]
		if strings.HasPrefix(strings.TrimSpace(reference.URL), "asset://") {
			continue
		}
		resourceID := arkPrivateAssetResourceID(*reference)
		if resourceID == "" {
			continue
		}
		resource, err := s.Resource(userID, resourceID)
		if err != nil {
			return fmt.Errorf("读取方舟参考素材失败：%w", err)
		}
		if resource.Status != model.ResourceStatusReady {
			return errors.New("方舟参考素材尚未上传完成")
		}
		if !strings.HasPrefix(strings.ToLower(strings.TrimSpace(resource.MimeType)), "image/") {
			return errors.New("方舟可信素材库当前只支持上传图片参考素材")
		}
		assetID, err := s.ensureArkPrivateAsset(ctx, userID, resource, &setting)
		if err != nil {
			return err
		}
		reference.URL = "asset://" + assetID
		reference.DataURL = ""
	}
	if task.ID != "" {
		return s.repo.UpdateTaskProgressForLease(task.ID, task.LeaseOwner, "作品创作中", 0)
	}
	return nil
}

// resolveCertifiedArkAssetID 优先复用当前用户已认证通过或获平台授权的方舟素材 ID，
// 让快速创作、短剧工作台与 Agent 在仅携带 resource:<id> 时也能直传 asset://，避免已认证真人图回退走 AIGC 组被拒审。
func (s *Service) resolveCertifiedArkAssetID(userID, resourceID string, setting arkPrivateAssetSettingValue, now time.Time) (string, error) {
	if s == nil || s.repo == nil || userID == "" || resourceID == "" {
		return "", nil
	}
	if setting.credentialsReady() {
		arkAssetID, err := s.repo.ActiveArkPortraitAssetIDForResource(userID, resourceID, setting.Site, setting.Region, setting.ProjectName, now)
		if err != nil {
			return "", err
		}
		if arkAssetID != "" {
			return arkAssetID, nil
		}
	}
	payloads, err := s.repo.UserImageAssetPayloadsForResource(userID, resourceID)
	if err != nil || len(payloads) == 0 {
		return "", err
	}
	expectedKey := "resource:" + resourceID
	var firstErr error
	for _, raw := range payloads {
		var payload map[string]any
		if json.Unmarshal([]byte(raw), &payload) != nil || payload == nil {
			continue
		}
		data, _ := payload["data"].(map[string]any)
		storageKey, _ := data["storageKey"].(string)
		arkAssetID, _ := payload["arkAssetId"].(string)
		arkAssetID = strings.TrimSpace(arkAssetID)
		if strings.TrimSpace(storageKey) != expectedKey || !strings.HasPrefix(arkAssetID, "asset-") {
			continue
		}
		check := canvasGenerationInput{Mode: "video", ReferenceImages: []providerMedia{{URL: "asset://" + arkAssetID}}}
		if err := s.validateArkPortraitReferences(userID, &check); err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		return arkAssetID, nil
	}
	return "", firstErr
}

func isArkPrivateAssetVideoConfig(config providerConfig) bool {
	protocol := model.ChannelInterfaceType(strings.TrimSpace(config.InterfaceType))
	// Agent Plan 图片与视频共用 /api/plan/v3；图片协议不得进入可信素材同步。
	if model.IsVolcengineArkImageProtocol(protocol) {
		return false
	}
	return model.IsVolcengineArkVideoProtocol(protocol) || isArkPlanVideoConfig(config)
}

func arkPrivateAssetAutomaticSyncEnabled(setting arkPrivateAssetSettingValue) (bool, error) {
	// 可信素材同步是可选增强能力。管理员未启用时保持原始参考 URL，
	// 继续执行常规火山方舟视频请求。
	if !setting.Enabled {
		return false, nil
	}
	if setting.AccessKeyID == "" || setting.AccessKeySecret == "" {
		return false, errors.New("方舟可信素材库尚未配置，请由管理员在方舟素材库设置中填写启用的 IAM AK/SK")
	}
	return true, nil
}

func arkPrivateAssetResourceID(reference providerMedia) string {
	if !strings.HasPrefix(reference.StorageKey, "resource:") {
		return ""
	}
	return strings.TrimSpace(strings.TrimPrefix(reference.StorageKey, "resource:"))
}

func (s *Service) ensureArkPrivateAsset(ctx context.Context, userID string, resource *model.Resource, setting *arkPrivateAssetSettingValue) (string, error) {
	scope := arkAssetCredentialScope(*setting)
	remaining := arkPrivateAssetWriteRetryBudget
	for ctx.Err() == nil {
		binding, err := s.repo.ArkPrivateAssetBinding(resource.ID, setting.ProjectName, scope)
		if errors.Is(err, gorm.ErrRecordNotFound) {
			err = s.createArkPrivateAssetBinding(ctx, &model.ArkPrivateAssetBinding{
				ID: newID(), UserID: userID, ResourceID: resource.ID, ProjectName: setting.ProjectName, ArkScope: scope,
				Status: arkPrivateAssetStatusQueued, AssetGroupID: setting.DefaultGroupID,
			})
			if err != nil {
				return "", err
			}
			continue
		}
		if err != nil {
			return "", err
		}
		if shouldResumeArkPrivateAssetPolling(binding) {
			// 素材已创建成功，只是旧版 GetAsset 参数错误导致轮询失败；恢复轮询，
			// 不重新上传素材，也不会创建重复的方舟资产。
			if _, err := s.repo.ClaimArkPrivateAssetBinding(binding, arkPrivateAssetStatusWait); err != nil {
				return "", err
			}
			continue
		}
		// Older versions recorded group failures without an asset group ID. A
		// configured group lets those bindings proceed without repeating the write.
		if binding.Status == arkPrivateAssetStatusFail && binding.ArkAssetID == "" &&
			((binding.AssetGroupID == "" && setting.DefaultGroupID != "") || strings.Contains(binding.Error, "方舟素材库上传限流")) {
			binding.AssetGroupID = firstNonEmpty(binding.AssetGroupID, setting.DefaultGroupID)
			binding.UploadRejections = 0
			if _, err := s.repo.ClaimArkPrivateAssetBinding(binding, arkPrivateAssetStatusQueued); err != nil {
				return "", err
			}
			continue
		}
		if binding.Status == arkPrivateAssetStatusQueued && firstNonEmpty(binding.AssetGroupID, setting.DefaultGroupID) == "" {
			if _, err := s.repo.ClaimArkPrivateAssetBinding(binding, arkPrivateAssetStatusGroup); err != nil {
				return "", err
			}
			continue
		}
		if binding.Status == arkPrivateAssetStatusGroup {
			groupID, err := s.ensureArkPrivateAssetGroup(ctx, setting)
			if delay := providerUploadDelay(err); delay > 0 && ctx.Value(providerUploadSchedulerKey{}) == nil {
				if err := sleepContext(ctx, delay); err != nil {
					return "", err
				}
				continue
			}
			if err != nil {
				return "", err
			}
			binding.AssetGroupID = groupID
			if _, err := s.repo.ClaimArkPrivateAssetBinding(binding, arkPrivateAssetStatusQueued); err != nil {
				return "", err
			}
			continue
		}
		if binding.Status != arkPrivateAssetStatusQueued {
			id, err := s.waitForArkPrivateAsset(ctx, binding, setting)
			if errors.Is(err, errArkBindingQueued) {
				continue
			}
			return id, err
		}
		binding.AssetGroupID = firstNonEmpty(binding.AssetGroupID, setting.DefaultGroupID)
		response, sent, err := s.sendArkAsset(ctx, *setting, resource, map[string]interface{}{
			"GroupId": binding.AssetGroupID, "AssetType": "Image",
			"Name": "ark-private-asset-" + resource.ID, "ProjectName": setting.ProjectName,
		}, func() error {
			// A worker may have reclaimed the task just before the previous
			// upload recorded its terminal result and released this binding.
			if attempt, _ := ctx.Value(taskRouteAttemptKey{}).(*model.RouteAttempt); attempt != nil {
				stored, err := s.repo.RouteAttempt(attempt.ID)
				if err != nil {
					return arkPrivateAssetUploadStateError{err: fmt.Errorf("核对方舟素材上传状态失败：%w", err)}
				}
				if err := arkUploadPreparationFailure(stored); err != nil {
					return err
				}
			}
			claimed, err := s.repo.ClaimArkPrivateAssetBinding(binding, arkPrivateAssetStatusNew)
			if err != nil {
				return err
			}
			if !claimed {
				return errArkBindingQueued
			}
			return nil
		})
		if errors.Is(err, errArkBindingQueued) {
			continue
		}
		if err != nil {
			if binding.Status != arkPrivateAssetStatusNew {
				return "", err
			}
			if !sent || arkAssetRequestRejected(err) {
				var limited arkPrivateAssetRateLimitError
				if errors.As(err, &limited) {
					scheduled := ctx.Value(providerUploadSchedulerKey{}) != nil
					delay, recordErr := s.recordArkUploadRejection(ctx, binding, limited, remaining, scheduled)
					if recordErr != nil {
						return "", recordErr
					}
					if scheduled {
						return "", providerUploadPending{delay: delay}
					}
					remaining -= delay
					continue
				}
				if releaseErr := s.releaseArkPrivateAssetBinding(binding, nil); releaseErr != nil {
					return "", errors.Join(err, arkPrivateAssetUploadStateError{err: releaseErr})
				}
				return "", err
			}
			return "", s.failArkPrivateAssetBinding(binding, err)
		}
		assetID := arkPrivateAssetResponseField(response, "AssetId", "AssetID", "asset_id", "Id", "ID", "id")
		if assetID == "" {
			return "", s.failArkPrivateAssetBinding(binding, errors.New("方舟素材库没有返回素材 ID"))
		}
		binding.ArkAssetID, binding.Status, binding.Error = assetID, arkPrivateAssetStatusWait, ""
		if err := s.repo.FinishArkPrivateAssetBindingUpload(binding, arkPrivateAssetStatusNew); err != nil {
			return "", err
		}
		return s.waitForArkPrivateAsset(ctx, binding, setting)
	}
	return "", ctx.Err()
}

func (s *Service) createArkPrivateAssetBinding(ctx context.Context, binding *model.ArkPrivateAssetBinding) error {
	release, acquired, err := s.acquireArkAssetBindingWrite(ctx, binding.ArkScope, binding.ResourceID)
	if err != nil {
		return err
	}
	if !acquired {
		return providerUploadPending{delay: arkPrivateAssetPollInterval}
	}
	defer release()
	_, err = s.repo.WithContext(ctx).CreateArkPrivateAssetBinding(binding)
	return err
}

var errArkBindingQueued = errors.New("方舟素材绑定已进入上传队列")

func (s *Service) ensureArkPrivateAssetGroup(ctx context.Context, setting *arkPrivateAssetSettingValue) (string, error) {
	scope := arkAssetCredentialScope(*setting)
	for ctx.Err() == nil {
		record, current, err := s.readArkPrivateAssetSetting()
		if err != nil {
			return "", err
		}
		if arkAssetCredentialScope(current) != scope || !current.Enabled || !current.credentialsReady() {
			return "", errors.New("方舟素材库配置已变更，请重新提交任务")
		}
		*setting = current
		if current.DefaultGroupID != "" {
			return current.DefaultGroupID, nil
		}
		if started := current.DefaultGroupCreationStartedAt; started != nil {
			if time.Since(*started) < providerHTTPTimeout {
				return "", providerUploadPending{delay: arkPrivateAssetPollInterval}
			}
			return "", errors.New("方舟默认素材组创建结果未确认，请在后台填写已核对的默认素材组 ID")
		}
		groupID, err := s.createArkPrivateAssetDefaultGroup(ctx, record, current)
		if errors.Is(err, repository.ErrTaskStateConflict) {
			continue
		}
		if err == nil {
			setting.DefaultGroupID = groupID
		}
		return groupID, err
	}
	return "", ctx.Err()
}

func (s *Service) createArkPrivateAssetDefaultGroup(ctx context.Context, record *model.SystemSetting, current arkPrivateAssetSettingValue) (string, error) {
	call, cancel := context.WithTimeout(ctx, providerHTTPTimeout)
	defer cancel()
	req, err := newArkPrivateAssetRequest(call, current, "CreateAssetGroup", map[string]interface{}{
		"Name":        "ark-private-assets",
		"Description": "自动导入的方舟可信素材",
		"GroupType":   arkPrivateAssetGroupType,
		"ProjectName": current.ProjectName,
	})
	if err != nil {
		return "", err
	}
	started := time.Now()
	current.DefaultGroupCreationStartedAt = &started
	replacement := *record
	claimed, err := s.saveArkPrivateAssetSettingIfCurrent(&replacement, current, record)
	if err != nil {
		return "", err
	}
	if !claimed {
		return "", repository.ErrTaskStateConflict
	}
	response, err := doArkPrivateAssetRequest(req, "CreateAssetGroup")
	if err != nil {
		if arkAssetRequestRejected(err) {
			// An explicit rejection confirms that Ark did not create the group.
			_, clearErr := s.finishArkPrivateAssetDefaultGroup(current, "")
			return "", fmt.Errorf("创建方舟素材组失败：%w", errors.Join(err, clearErr))
		}
		return "", fmt.Errorf("方舟默认素材组创建结果未确认，请在后台填写已核对的默认素材组 ID：%w", err)
	}
	groupID := arkPrivateAssetResponseField(response, "GroupId", "GroupID", "group_id", "Id", "ID", "id")
	if groupID == "" {
		return "", errors.New("方舟默认素材组创建结果未确认，请在后台填写已核对的默认素材组 ID")
	}
	return s.finishArkPrivateAssetDefaultGroup(current, groupID)
}

func (s *Service) finishArkPrivateAssetDefaultGroup(claim arkPrivateAssetSettingValue, groupID string) (string, error) {
	for {
		record, current, err := s.readArkPrivateAssetSetting()
		if err != nil {
			return "", err
		}
		if arkAssetCredentialScope(claim) != arkAssetCredentialScope(current) {
			return "", errors.New("方舟素材库配置已变更，请重新提交任务")
		}
		if current.DefaultGroupID != "" {
			return current.DefaultGroupID, nil
		}
		if current.DefaultGroupCreationStartedAt == nil || !current.DefaultGroupCreationStartedAt.Equal(*claim.DefaultGroupCreationStartedAt) {
			return "", repository.ErrTaskStateConflict
		}
		current.DefaultGroupID, current.DefaultGroupCreationStartedAt = groupID, nil
		replacement := *record
		changed, err := s.saveArkPrivateAssetSettingIfCurrent(&replacement, current, record)
		if err != nil || changed {
			return groupID, err
		}
	}
}

func shouldResumeArkPrivateAssetPolling(binding *model.ArkPrivateAssetBinding) bool {
	if binding == nil || strings.ToLower(strings.TrimSpace(binding.Status)) != arkPrivateAssetStatusFail || binding.AssetGroupID == "" || binding.ArkAssetID == "" {
		return false
	}
	return strings.Contains(binding.Error, "MissingParameter.Id")
}

func (s *Service) waitForArkPrivateAsset(ctx context.Context, binding *model.ArkPrivateAssetBinding, setting *arkPrivateAssetSettingValue) (string, error) {
	scheduled := ctx.Value(providerUploadSchedulerKey{}) != nil
	var auditDeadline time.Time
	for {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		delay := arkPrivateAssetPollInterval
		switch binding.Status {
		case arkPrivateAssetStatusQueued:
			return "", errArkBindingQueued
		case arkPrivateAssetStatusLive:
			if strings.TrimSpace(binding.ArkAssetID) == "" {
				return "", errors.New("方舟可信素材记录缺少素材 ID")
			}
			return binding.ArkAssetID, nil
		case arkPrivateAssetStatusFail:
			if strings.Contains(binding.Error, "方舟素材库上传限流") || (binding.ArkAssetID == "" && strings.Contains(binding.Error, "HTTP 429")) {
				return "", arkPrivateAssetRateLimitError{
					upstream: providerHTTPError{StatusCode: http.StatusTooManyRequests},
					message:  defaultString(binding.Error, "方舟素材库上传限流，请稍后重试"),
				}
			}
			if binding.ArkAssetID == "" && strings.TrimSpace(binding.Error) != "" {
				return "", errors.New(binding.Error)
			}
			return "", fmt.Errorf("方舟可信素材审核失败：%s（若为真人肖像，请先前往「设置 → 方舟素材库」完成真人认证）", defaultString(binding.Error, "请更换拥有使用权的虚拟人物素材后重试"))
		case arkPrivateAssetStatusNew:
			if time.Since(binding.UpdatedAt) >= providerHTTPTimeout {
				return "", arkPrivateAssetUploadStateError{err: errors.New("方舟可信素材提交结果未确认，请核对方舟素材库")}
			}
		case arkPrivateAssetStatusWait:
			if binding.ArkAssetID == "" {
				return "", errors.New("方舟可信素材记录缺少素材 ID")
			}
			if auditDeadline.IsZero() {
				var err error
				auditDeadline, err = s.arkPrivateAssetAuditDeadline(ctx, binding.ID)
				if err != nil {
					return "", err
				}
			}
			if time.Until(auditDeadline) <= 0 {
				return "", errors.New("等待方舟可信素材审核超时，请稍后重新提交")
			}
			var err error
			delay, err = s.pollArkPrivateAsset(ctx, binding, setting, auditDeadline)
			if err != nil {
				return "", err
			}
			if delay == 0 {
				continue
			}
			delay = max(time.Millisecond, min(delay, time.Until(auditDeadline)))
		default:
			return "", fmt.Errorf("方舟可信素材状态无效：%s", binding.Status)
		}
		if scheduled {
			return "", providerUploadPending{delay: delay}
		}
		if err := sleepContext(ctx, delay); err != nil {
			return "", err
		}
		latest, err := s.repo.ArkPrivateAssetBinding(binding.ResourceID, binding.ProjectName, binding.ArkScope)
		if err != nil {
			return "", err
		}
		binding = latest
	}
}

type arkResourceSyncJobKey struct{}

func (s *Service) arkPrivateAssetAuditDeadline(ctx context.Context, bindingID string) (time.Time, error) {
	now := time.Now()
	if job, _ := ctx.Value(arkResourceSyncJobKey{}).(*model.ArkPortraitApprovalBatch); job != nil {
		if job.AuditStartedAt == nil {
			if err := s.repo.StartArkResourceSyncAudit(job, now); err != nil {
				return time.Time{}, err
			}
		}
		return job.AuditStartedAt.Add(arkPrivateAssetPollLimit), nil
	}
	checkpoint, err := loadTaskProviderUploads(ctx)
	if err != nil {
		return time.Time{}, err
	}
	key := "ark-audit-start:" + bindingID
	if saved := checkpoint.results[key]; saved != "" {
		started, err := time.Parse(time.RFC3339Nano, saved)
		return started.Add(arkPrivateAssetPollLimit), err
	}
	return now.Add(arkPrivateAssetPollLimit), checkpoint.save(key, now.Format(time.RFC3339Nano))
}

func (s *Service) pollArkPrivateAsset(ctx context.Context, binding *model.ArkPrivateAssetBinding, setting *arkPrivateAssetSettingValue, deadline time.Time) (time.Duration, error) {
	if binding.AuditNextPollAt != nil {
		if delay := time.Until(*binding.AuditNextPollAt); delay > 0 {
			return delay, nil
		}
	}
	if binding.AuditLeaseUntil != nil && time.Until(*binding.AuditLeaseUntil) > 0 {
		return arkPrivateAssetPollInterval, nil
	}
	now := time.Now().Truncate(time.Microsecond)
	requestDeadline := now.Add(providerHTTPTimeout)
	if deadline.Before(requestDeadline) {
		requestDeadline = deadline
	}
	claimed, err := s.repo.ClaimArkPrivateAssetAudit(binding, now, requestDeadline.Add(15*time.Second))
	if err != nil || !claimed {
		return arkPrivateAssetPollInterval, err
	}
	call, cancel := context.WithDeadline(ctx, requestDeadline)
	defer cancel()
	response, pollErr := callArkPrivateAssetAPI(call, *setting, "GetAsset", map[string]interface{}{
		"Id": binding.ArkAssetID, "ProjectName": setting.ProjectName,
	})
	delay := arkPrivateAssetPollInterval
	if pollErr != nil {
		var upstream providerHTTPError
		if errors.As(pollErr, &upstream) && upstream.StatusCode == http.StatusTooManyRequests {
			delay = max(delay, upstream.RetryAfter)
			pollErr = nil
		} else {
			pollErr = fmt.Errorf("查询方舟可信素材审核状态失败：%w", pollErr)
		}
	} else {
		switch strings.ToLower(arkPrivateAssetResponseField(response, "Status", "status")) {
		case "active":
			binding.Status, binding.Error, delay = arkPrivateAssetStatusLive, "", 0
		case "failed":
			message := arkPrivateAssetResponseField(response, "ErrorMessage", "Message", "message")
			binding.Status, binding.Error, delay = arkPrivateAssetStatusFail, defaultString(message, "方舟未通过素材审核"), 0
		case "":
			pollErr = errors.New("方舟可信素材状态缺失")
		}
	}
	binding.AuditNextPollAt = nil
	if delay > 0 {
		next := time.Now().Add(delay)
		binding.AuditNextPollAt = &next
	}
	finished, err := s.repo.FinishArkPrivateAssetAudit(binding)
	if err != nil {
		return 0, errors.Join(pollErr, err)
	}
	if !finished {
		return arkPrivateAssetPollInterval, nil
	}
	return delay, pollErr
}

func (s *Service) failArkPrivateAssetBinding(binding *model.ArkPrivateAssetBinding, reason error) error {
	binding.Status = arkPrivateAssetStatusFail
	binding.Error = "方舟可信素材提交结果未确认，请核对方舟素材库：" + safeArkPortraitError(reason)
	if err := s.repo.FinishArkPrivateAssetBindingUpload(binding, arkPrivateAssetStatusNew); err != nil {
		return errors.Join(reason, err)
	}
	return errors.New(binding.Error)
}

func (s *Service) recordArkUploadRejection(ctx context.Context, binding *model.ArkPrivateAssetBinding, limited arkPrivateAssetRateLimitError, remaining time.Duration, scheduled bool) (time.Duration, error) {
	attempt, _ := ctx.Value(taskRouteAttemptKey{}).(*model.RouteAttempt)
	checkpoint, err := loadTaskProviderUploads(ctx)
	if err != nil {
		return 0, s.stopArkUpload(binding, attempt, arkPrivateAssetUploadStateError{err: errors.Join(limited, err)})
	}
	// Video executions count their own rejections while sharing the uploaded
	// asset with other tasks. Manual syncs still use the binding's counter.
	count := binding.UploadRejections
	key := "ark-upload-rejections:" + binding.ID
	if checkpoint.service != nil {
		count = 0
		if value := checkpoint.results[key]; value != "" {
			count, err = strconv.Atoi(value)
			if err != nil {
				return 0, s.stopArkUpload(binding, attempt, arkPrivateAssetUploadStateError{err: errors.Join(limited, err)})
			}
		}
	}
	count++
	delay := arkUploadRetryDelay(limited, count)
	pause := func() error {
		return s.platformDomain().PauseProviderUploads(context.WithoutCancel(ctx), platform.ArkUploadPlatform, delay)
	}
	if count >= arkPrivateAssetWriteAttempts || (!scheduled && delay > remaining) {
		if checkpoint.service == nil {
			binding.UploadRejections = 0
		}
		// Persist the known upload outcome before depending on the cooldown service.
		terminal := s.stopArkUpload(binding, attempt, arkPrivateAssetUploadExhaustedError{upstream: limited.upstream})
		return 0, errors.Join(terminal, pause())
	}
	if err := pause(); err != nil {
		return 0, s.stopArkUpload(binding, attempt, arkPrivateAssetUploadStateError{err: errors.Join(limited, err)})
	}
	var persist func(*repository.Repository) error
	if checkpoint.service != nil {
		checkpoint.results[key] = strconv.Itoa(count)
		persist = checkpoint.persist
	} else {
		binding.UploadRejections = count
	}
	if err := s.releaseArkPrivateAssetBinding(binding, persist); err != nil {
		failure := fmt.Errorf("保存方舟素材上传重试状态失败：%w", err)
		return 0, s.stopArkUpload(binding, attempt, arkPrivateAssetUploadStateError{err: errors.Join(limited, failure)})
	}
	return delay, nil
}

func (s *Service) stopArkUpload(binding *model.ArkPrivateAssetBinding, attempt *model.RouteAttempt, terminal error) error {
	if attempt == nil {
		return errors.Join(terminal, s.releaseArkPrivateAssetBinding(binding, nil))
	}
	now := time.Now()
	final := *attempt
	final.Status, final.DispatchState, final.CompletedAt = "failed", "rejected_no_job", &now
	final.FailureCode, final.FailureMessage = routeFailureCode(terminal), truncateRunes(taskFailureMessage(terminal), 1000)
	// The binding must not become uploadable until the original route has
	// recorded its stop, even if its worker has already lost the task lease.
	err := s.releaseArkPrivateAssetBinding(binding, func(repo *repository.Repository) error {
		return repo.RecordRoutePreparationFailure(&final)
	})
	if err == nil {
		*attempt = final
	}
	return errors.Join(terminal, err)
}

func (s *Service) releaseArkPrivateAssetBinding(binding *model.ArkPrivateAssetBinding, record func(*repository.Repository) error) error {
	released := *binding
	released.Status, released.Error = arkPrivateAssetStatusQueued, ""
	if record == nil {
		return s.repo.FinishArkPrivateAssetBindingUpload(&released, arkPrivateAssetStatusNew)
	}
	return s.repo.Transaction(func(repo *repository.Repository) error {
		if err := repo.FinishArkPrivateAssetBindingUpload(&released, arkPrivateAssetStatusNew); err != nil {
			return err
		}
		return record(repo)
	})
}

func (s *Service) sendArkAsset(ctx context.Context, setting arkPrivateAssetSettingValue, resource *model.Resource, payload map[string]interface{}, claim func() error) (map[string]interface{}, bool, error) {
	resourceURL, err := s.providerResourceURL(resource, time.Now().Add(time.Hour))
	if err != nil {
		return nil, false, fmt.Errorf("生成方舟素材临时地址失败：%w", err)
	}
	payload["URL"] = resourceURL
	call, cancel := context.WithTimeout(ctx, providerHTTPTimeout)
	defer cancel()
	sent := false
	call = context.WithValue(call, providerUploadPlatformKey{}, providerUploadRequest{
		service: s, platform: platform.ArkUploadPlatform, onDispatch: func() { sent = true },
	})
	req, err := newArkPrivateAssetRequest(call, setting, "CreateAsset", payload)
	if err != nil {
		return nil, false, err
	}
	if err := call.Err(); err != nil {
		return nil, false, err
	}
	if err := claim(); err != nil {
		return nil, false, err
	}
	response, err := doArkPrivateAssetRequest(req, "CreateAsset")
	return response, sent, err
}

func arkAssetRequestRejected(err error) bool {
	var upstream providerHTTPError
	return errors.As(err, &upstream) && upstream.StatusCode >= 400 && upstream.StatusCode < 500 && upstream.StatusCode != http.StatusRequestTimeout
}

func arkUploadRetryDelay(limited arkPrivateAssetRateLimitError, attempt int) time.Duration {
	if delay := limited.upstream.RetryAfter; delay > 0 {
		return delay
	}
	return time.Duration(attempt)*30*time.Second + rand.N(5*time.Second)
}

func (s *Service) pauseAfterArkUploadRejection(ctx context.Context, limited arkPrivateAssetRateLimitError, attempt int) (time.Duration, error) {
	delay := arkUploadRetryDelay(limited, attempt)
	return delay, s.platformDomain().PauseProviderUploads(ctx, platform.ArkUploadPlatform, delay)
}

type arkPrivateAssetRateLimitError struct {
	upstream providerHTTPError
	message  string
}

func (e arkPrivateAssetRateLimitError) Error() string { return e.message }
func (e arkPrivateAssetRateLimitError) Unwrap() error { return e.upstream }

type arkPrivateAssetUploadExhaustedError struct{ upstream providerHTTPError }

func (e arkPrivateAssetUploadExhaustedError) Error() string {
	return "方舟素材库上传限流，请稍后重试"
}
func (e arkPrivateAssetUploadExhaustedError) Unwrap() error { return e.upstream }

type arkPrivateAssetUploadStateError struct{ err error }

func (e arkPrivateAssetUploadStateError) Error() string { return e.err.Error() }
func (e arkPrivateAssetUploadStateError) Unwrap() error { return e.err }

type arkPrivateAssetAPIError struct {
	upstream providerHTTPError
	code     string
	message  string
}

func (e arkPrivateAssetAPIError) Error() string { return e.message }
func (e arkPrivateAssetAPIError) Unwrap() error { return e.upstream }

func callArkPrivateAssetAPI(ctx context.Context, setting arkPrivateAssetSettingValue, action string, payload map[string]interface{}) (map[string]interface{}, error) {
	req, err := newArkPrivateAssetRequest(ctx, setting, action, payload)
	if err != nil {
		return nil, err
	}
	return doArkPrivateAssetRequest(req, action)
}

func newArkPrivateAssetRequest(ctx context.Context, setting arkPrivateAssetSettingValue, action string, payload map[string]interface{}) (*http.Request, error) {
	// 素材库控制面调用不是模型生成；不能继承视频任务的请求审计或账单上下文，
	// 否则创建素材组、上传素材和审核查询会被误记为可计费的视频调用。
	ctx = withoutProviderAnalytics(ctx)
	if action == "CreateAsset" {
		ctx = withProviderRequestKind(ctx, "upload")
	}
	data, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	baseURL, err := arkPrivateAssetControlPlaneURL(setting.Site, setting.Region)
	if err != nil {
		return nil, err
	}
	endpoint, err := url.Parse(baseURL)
	if err != nil {
		return nil, err
	}
	query := endpoint.Query()
	query.Set("Action", action)
	query.Set("Version", arkPrivateAssetAPIVersion)
	endpoint.RawQuery = query.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint.String(), bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	credentials := base.Credentials{
		AccessKeyID:     setting.AccessKeyID,
		SecretAccessKey: setting.AccessKeySecret,
		Region:          setting.Region,
		Service:         "ark",
	}
	return credentials.Sign(req), nil
}

func doArkPrivateAssetRequest(req *http.Request, action string) (map[string]interface{}, error) {
	var response map[string]interface{}
	if err := doJSON(req, &response); err != nil {
		// doJSON 对非 2xx 响应只按状态码生成通用提示（401/403 会被说成“模型服务鉴权失败”），
		// 方舟把真实原因（如 SubscriptionRequired）放在响应体的 ResponseMetadata.Error 里，必须还原。
		var httpErr providerHTTPError
		if errors.As(err, &httpErr) {
			if strings.TrimSpace(httpErr.Body) != "" {
				var body map[string]interface{}
				if json.Unmarshal([]byte(httpErr.Body), &body) == nil {
					if code, detail := arkPrivateAssetUpstreamError(body); detail != "" {
						message := fmt.Sprintf("方舟素材库请求失败（HTTP %d）：%s", httpErr.StatusCode, detail)
						if action == "CreateAsset" && httpErr.StatusCode == http.StatusTooManyRequests {
							return nil, arkPrivateAssetRateLimitError{upstream: httpErr, message: message}
						}
						return nil, arkPrivateAssetAPIError{upstream: httpErr, code: code, message: message}
					}
				}
			}
			if action == "CreateAsset" && httpErr.StatusCode == http.StatusTooManyRequests {
				return nil, arkPrivateAssetRateLimitError{upstream: httpErr, message: "方舟素材库上传限流，请稍后重试"}
			}
			return nil, arkPrivateAssetAPIError{upstream: httpErr, message: err.Error()}
		}
		return nil, err
	}
	if _, detail := arkPrivateAssetUpstreamError(response); detail != "" {
		return nil, errors.New(detail)
	}
	return response, nil
}

// arkPrivateAssetUpstreamError 保留方舟 ResponseMetadata.Error 的错误码与展示文案。
func arkPrivateAssetUpstreamError(response map[string]interface{}) (code, detail string) {
	metadata, _ := response["ResponseMetadata"].(map[string]interface{})
	upstream, _ := metadata["Error"].(map[string]interface{})
	if upstream == nil {
		return "", ""
	}
	code = stringField(upstream, "Code")
	message := stringField(upstream, "Message")
	detail = strings.TrimSpace(strings.Join([]string{code, message}, " "))
	if detail == "" {
		detail = "方舟素材库请求失败"
	}
	return code, detail
}

// arkPrivateAssetControlPlaneURL 按站点和 Region 推导方舟控制面（OpenAPI）地址：
// 火山引擎为 ark.<region>.volcengineapi.com，BytePlus 海外站为 ark.<region>.byteplusapi.com。
// 两个站点使用相同的 HMAC-SHA256 签名与 2024-01-01 接口版本。
func arkPrivateAssetControlPlaneURL(site, region string) (string, error) {
	if override := strings.TrimSpace(arkPrivateAssetAPIBaseURLOverride); override != "" {
		return override, nil
	}
	host := "volcengineapi.com"
	switch strings.ToLower(strings.TrimSpace(site)) {
	case "", arkSiteVolcengine:
	case arkSiteBytePlus:
		host = "byteplusapi.com"
	default:
		return "", errors.New("方舟站点无效")
	}
	region = strings.ToLower(strings.TrimSpace(region))
	if region == "" {
		return "", errors.New("方舟素材库未配置 Region")
	}
	for _, char := range region {
		if !(char >= 'a' && char <= 'z') && !(char >= '0' && char <= '9') && char != '-' {
			return "", errors.New("方舟素材库 Region 格式无效")
		}
	}
	return "https://ark." + region + "." + host, nil
}

func arkPrivateAssetResponseField(response map[string]interface{}, keys ...string) string {
	for _, source := range arkPrivateAssetResponseMaps(response) {
		for _, key := range keys {
			if value := strings.TrimSpace(fmt.Sprint(source[key])); value != "" && value != "<nil>" {
				return value
			}
		}
	}
	return ""
}

func arkPrivateAssetResponseMaps(response map[string]interface{}) []map[string]interface{} {
	result := []map[string]interface{}{response}
	for _, key := range []string{"Result", "Asset", "Group", "Data"} {
		if value, ok := response[key].(map[string]interface{}); ok {
			result = append(result, value)
			for _, nestedKey := range []string{"Asset", "Group", "Data"} {
				if nested, ok := value[nestedKey].(map[string]interface{}); ok {
					result = append(result, nested)
				}
			}
		}
	}
	return result
}
