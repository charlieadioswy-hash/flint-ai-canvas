package app

import (
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"slices"
	"strconv"
	"strings"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func (s *Service) DramaShotMedia(userID, projectID, shotID, kind string) (DramaShotMediaView, error) {
	shot, p, err := s.dramaShotMediaScope(userID, projectID, shotID, kind)
	if err != nil {
		return DramaShotMediaView{}, err
	}
	row, config, err := s.loadDramaShotMedia(s.repo, *shot, *p, kind)
	if err != nil {
		return DramaShotMediaView{}, err
	}
	views, total, err := s.dramaShotMediaTakeViews(userID, &row)
	if err != nil {
		return DramaShotMediaView{}, err
	}
	if row.ID != "" {
		fresh, freshConfig, err := s.loadDramaShotMedia(s.repo, *shot, *p, kind)
		if err != nil {
			return DramaShotMediaView{}, err
		}
		row, config = fresh, freshConfig
	}
	if references, ok := config.GroupReferences["reference_to_video"]; ok {
		// Expose the current adopted images without changing the stored identity used to rebase the group prompt.
		candidate := references.applyTo(DramaShotMediaConfig{Operation: "reference_to_video"})
		resolved, _, err := s.resolveDramaShotMediaReferences(s.repo, userID, *shot, *p, "video", candidate)
		if err != nil {
			return DramaShotMediaView{}, err
		}
		config.GroupReferences["reference_to_video"] = references.withResolvedConfig(resolved)
	}
	return dramaShotMediaView(row, config, views, total, dramaShotScriptHash(*shot)), nil
}

func (s *Service) dramaShotMediaTakeViews(userID string, row *model.DramaShotMedia) ([]DramaShotMediaTakeView, int, error) {
	takes, total, err := s.repo.DramaTakesWithTotal(row.ProjectID, row.ShotID, "shot_"+row.Kind)
	if err != nil {
		return nil, 0, err
	}
	views, err := s.dramaShotMediaTakeViewsFor(userID, row, takes)
	return views, total, err
}

func (s *Service) dramaShotMediaTakeViewsFor(userID string, row *model.DramaShotMedia, takes []model.DramaTake) ([]DramaShotMediaTakeView, error) {
	views := make([]DramaShotMediaTakeView, 0, len(takes))
	for _, take := range takes {
		view := DramaShotMediaTakeView{DramaTake: take, Status: "ready"}
		if take.TaskID != "" {
			task, err := s.repo.TaskForUser(userID, take.TaskID)
			if err != nil {
				return nil, err
			}
			view.Status, view.Error, view.Model = string(task.Status), publicTaskMessage(task.Error, task.Model), task.Model
			// 旧回写可能已保存视频，但因解绑角色使媒体版本递增，未能清除待处理状态。
			pendingVideo := row.Kind == "video" && row.GroupShotIDsJSON == "" && row.PendingTakeID == take.ID && row.TaskID == task.ID
			// 已回写的首版可能先于采用操作结束。仅重试仍绑定原任务的空槽，沿用完整的脚本、配置和参考素材校验。
			recoverFirst := row.Kind == "video" && row.GroupShotIDsJSON == "" && row.TaskID == task.ID &&
				row.PendingTakeID == "" && row.CurrentTakeID == "" && row.ResourceID == "" &&
				take.ResourceID != "" && take.ResourceID == dramaTaskResource(task)
			if task.Status == model.TaskStatusSucceeded && (take.ResourceID == "" || pendingVideo || recoverFirst) {
				if _, err := s.RegisterDramaShotMediaTaskOutput(*task); err != nil && !recoverFirst {
					return nil, err
				}
				stored, err := s.repo.DramaShotMediaTake(row.ProjectID, row.ShotID, row.Kind, take.ID)
				if err != nil {
					return nil, err
				}
				view.DramaTake = *stored
			}
			if view.ResourceID != "" && task.Status == model.TaskStatusSucceeded {
				view.Status = "ready"
			}
		}
		views = append(views, view)
	}
	return views, nil
}

func dramaShotMediaView(row model.DramaShotMedia, config DramaShotMediaConfig, views []DramaShotMediaTakeView, total int, sourceHash string) DramaShotMediaView {
	result := DramaShotMediaView{DramaShotMedia: row, Config: config, Takes: views, TotalTakes: total}
	for index := range result.Takes {
		take := &result.Takes[index]
		take.Current = take.ID == row.CurrentTakeID && take.ResourceID != "" && take.ResourceID == row.ResourceID
		if take.TaskID != "" && take.TaskID == row.TaskID {
			// 单镜重做成功只增加历史版本，当前版本是否仍可用以回写后的槽位状态为准。
			if row.Kind == "video" && row.GroupShotIDsJSON == "" && row.CurrentTakeID != "" && take.Status == model.DramaMediaReady {
				continue
			}
			result.Status, result.Error = take.Status, take.Error
			if take.Status == "ready" && row.ResourceID != take.ResourceID {
				result.Status = "stale"
				if row.Kind == "audio" {
					result.Status = "awaiting_adoption"
				}
			}
		}
	}
	pending := result.Status == model.DramaMediaQueued || result.Status == model.DramaMediaRunning
	if !pending && row.ScriptHash != "" && row.ScriptHash != sourceHash && result.ResourceID != "" {
		result.Status = "stale"
	}
	return result
}

type DramaShotVideoSummary struct {
	ShotID          string `json:"shotId"`
	ResourceID      string `json:"resourceId,omitempty"`
	ImageResourceID string `json:"imageResourceId,omitempty"`
	Pending         bool   `json:"pending"`
}

func (s *Service) DramaShotVideoSummaries(userID, projectID, episodeID string, segmentIndex int) ([]DramaShotVideoSummary, error) {
	if segmentIndex < 0 {
		return nil, BadAuthRequest("剧情段序号无效")
	}
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return nil, err
	}
	episode, err := s.repo.DramaEpisode(project.ID, episodeID)
	if err != nil {
		return nil, dramaLookupError(err)
	}
	rows, err := s.repo.DramaSegmentShotMediaRows(userID, project.ID, episode.ID, segmentIndex)
	if err != nil {
		return nil, err
	}
	// Repair only successful, still-bound takes whose result was not written back.
	// Older takes remain the responsibility of the full history endpoint.
	var repaired bool
	for _, row := range rows {
		if row.RepairTaskID == "" {
			continue
		}
		task, err := s.repo.TaskForUser(userID, row.RepairTaskID)
		if err != nil {
			slog.Warn("drama shot summary task read failed", "project", project.ID, "shot", row.ShotID, "task", row.RepairTaskID, "error", err)
			continue
		}
		handled, err := s.RegisterDramaShotMediaTaskOutput(*task)
		if err != nil {
			slog.Warn("drama shot summary output backfill failed", "project", project.ID, "shot", row.ShotID, "task", row.RepairTaskID, "error", err)
			continue
		}
		repaired = repaired || handled
	}
	if repaired {
		rows, err = s.repo.DramaSegmentShotMediaRows(userID, project.ID, episode.ID, segmentIndex)
		if err != nil {
			return nil, err
		}
	}
	result := make([]DramaShotVideoSummary, 0, len(rows))
	for _, row := range rows {
		if len(result) == 0 || result[len(result)-1].ShotID != row.ShotID {
			result = append(result, DramaShotVideoSummary{ShotID: row.ShotID})
		}
		summary := &result[len(result)-1]
		switch row.Kind {
		case "video":
			summary.ResourceID = row.ResourceID
		case "image":
			summary.ImageResourceID = row.ResourceID
		}
		summary.Pending = summary.Pending || row.TaskStatus == model.TaskStatusQueued || row.TaskStatus == model.TaskStatusRunning
	}
	return result, nil
}

// The binding is the reserved take in our own domain. Caller-supplied generic
// task metadata alone can never assign or activate a DramaShot output.
func (s *Service) RegisterDramaShotMediaTaskOutput(task model.Task) (bool, error) {
	var input struct {
		Config struct {
			VideoSeconds string `json:"videoSeconds"`
		} `json:"config"`
		ReferenceImages []providerMedia `json:"referenceImages"`
		ReferenceAudios []providerMedia `json:"referenceAudios"`
		Metadata        struct {
			Source              string `json:"source"`
			MediaID             string `json:"dramaShotMediaId"`
			MediaRevision       int64  `json:"dramaShotMediaRevision"`
			ScriptHash          string `json:"dramaShotScriptHash"`
			HashSource          string `json:"dramaShotHashSource"`
			PromptHash          string `json:"dramaShotPromptHash"`
			ReferenceHash       string `json:"dramaShotReferenceHash"`
			VideoSeconds        int    `json:"dramaShotVideoSeconds"`
			CameraVersion       int    `json:"dramaShotCameraPromptVersion"`
			VisualDirection     bool   `json:"dramaShotVisualDirection"`
			UnwrittenSegmentKey string `json:"dramaShotUnwrittenSegmentKey"`
		} `json:"metadata"`
	}
	if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil || input.Metadata.Source != "drama_shot_media" {
		return false, nil
	}
	if task.Status != model.TaskStatusSucceeded {
		return true, nil
	}
	take, err := s.repo.DramaShotMediaTakeForTask(task.ProjectID, task.ID)
	if err != nil {
		return true, err
	}
	if _, _, err := s.dramaForUser(task.UserID, task.ProjectID); err != nil {
		return true, err
	}
	kind := strings.TrimPrefix(take.Kind, "shot_")
	resourceID := dramaTaskResource(&task)
	if resourceID == "" {
		return true, errors.New("镜头任务结果缺少已保存资源")
	}
	resource, err := s.repo.ResourceForUser(task.UserID, resourceID)
	if err != nil || resource.Status != model.ResourceStatusReady || resource.Kind != kind || kind == "audio" && !isSupportedVoiceSampleMimeType(resource.MimeType) {
		return true, errors.New("镜头任务结果尚未就绪或媒体类型不匹配")
	}
	alreadyStored := take.ResourceID == resource.ID
	take.ResourceID, take.DurationMs = resource.ID, resource.DurationMs
	err = s.repo.Transaction(func(repo *repository.Repository) error {
		p, err := repo.DramaProductionForUpdate(task.ProjectID)
		if err != nil {
			return err
		}
		if err := repo.LockDramaCastImageReferences(task.UserID, []string{take.ResourceID}); err != nil {
			return err
		}
		resource, err := repo.ResourceForUser(task.UserID, take.ResourceID)
		if err != nil || resource.Status != model.ResourceStatusReady || resource.Kind != kind || kind == "audio" && !isSupportedVoiceSampleMimeType(resource.MimeType) {
			return errors.New("镜头任务结果尚未就绪或媒体类型不匹配")
		}
		row, err := repo.DramaShotMedia(task.ProjectID, take.OwnerID, kind)
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		if row == nil || row.ID != input.Metadata.MediaID {
			row = &model.DramaShotMedia{}
		}
		if row.GroupShotIDsJSON != "" {
			return s.withRepo(repo).completeDramaShotGroupMedia(repo, task.UserID, p, take, row, input.Metadata.MediaID, input.Metadata.MediaRevision, input.Metadata.ScriptHash)
		}
		shot, shotErr := repo.DramaShot(task.ProjectID, take.OwnerID)
		if shotErr != nil && !errors.Is(shotErr, gorm.ErrRecordNotFound) {
			return shotErr
		}
		revision := input.Metadata.MediaRevision
		activate := shot != nil && row.ID != "" && row.Revision == revision && dramaShotScriptHash(*shot) == input.Metadata.ScriptHash
		if kind == "video" {
			activate = activate && row.CurrentTakeID == ""
			// 解绑角色可能只修改配置。自动采用仍要求提交时的版本，结束原任务则按锁内最新版本、任务和待处理版本核对。
			revision = row.Revision
		}
		if activate && kind == "video" && input.Metadata.PromptHash != "" {
			scoped := s.withRepo(repo)
			switch version := input.Metadata.CameraVersion; version {
			case 0, dramaShotCameraPromptVersion:
				_, config, err := scoped.loadDramaShotMedia(repo, *shot, *p, kind)
				if err != nil {
					return err
				}
				// 回写时用提交任务的秒数核对提示词，模型档位变更不影响已生成结果。
				seconds := input.Metadata.VideoSeconds
				if seconds == 0 {
					seconds, _ = strconv.Atoi(input.Config.VideoSeconds)
				}
				durationChanged := seconds > 0 && config.Seconds != seconds
				if durationChanged {
					config.Seconds = seconds
				}
				if durationChanged || input.Metadata.UnwrittenSegmentKey != "" {
					config, err = scoped.enrichDramaShotMediaPrompt(repo, *shot, *p, kind, config, input.Metadata.UnwrittenSegmentKey)
					if err != nil {
						return err
					}
				}
				if !input.Metadata.VisualDirection {
					config.visualDirection = ""
				}
				currentInput, err := scoped.dramaShotMediaInputForCameraVersion(repo, task.UserID, *shot, kind, config, version)
				if err != nil {
					var invalid *AppError
					if !errors.As(err, &invalid) || invalid.Status != http.StatusBadRequest {
						return err
					}
					// Current references can become invalid after the paid result was produced.
					activate = false
					break
				}
				activate = dramaShotMediaDigest(stringValue(currentInput["prompt"])) == input.Metadata.PromptHash
				if activate && input.Metadata.ReferenceHash != "" {
					activate = dramaShotVideoReferenceHash(currentInput) == input.Metadata.ReferenceHash
				} else if activate && config.Operation == "reference_to_video" {
					// 旧任务仅在完整附件仍可核对时自动采用。已压缩的历史版本可手动采用。
					sameReference := func(submitted providerMedia, current any) bool {
						attachment := current.(map[string]any)
						return submitted.StorageKey == stringValue(attachment["storageKey"]) && submitted.Role == stringValue(attachment["role"])
					}
					currentImages := currentInput["referenceImages"].([]any)
					currentAudios, _ := currentInput["referenceAudios"].([]any)
					activate = len(input.ReferenceImages) > 0 && slices.EqualFunc(input.ReferenceImages, currentImages, sameReference) &&
						slices.EqualFunc(input.ReferenceAudios, currentAudios, sameReference)
				}
			default:
				activate = false
			}
		}
		if alreadyStored && kind == "video" && row.PendingTakeID == "" {
			if !activate || row.TaskID != task.ID || row.ResourceID != "" || input.Metadata.PromptHash == "" {
				return nil
			}
			row.ScriptHash = input.Metadata.ScriptHash
			return repo.AdoptDramaShotMediaTake(row, take, revision)
		}
		adoptedHash := ""
		if shot != nil && row.CurrentTakeID != "" && row.ResourceID != "" {
			if input.Metadata.HashSource == "adopted" {
				adoptedHash = row.ScriptHash
			} else if adoptedTake, takeErr := repo.DramaShotMediaTake(task.ProjectID, take.OwnerID, kind, row.CurrentTakeID); takeErr == nil && adoptedTake.ResourceID == row.ResourceID && adoptedTake.TaskID != "" {
				if originalTask, origErr := repo.TaskForUser(task.UserID, adoptedTake.TaskID); origErr == nil {
					var originalInput struct {
						Metadata struct {
							ScriptHash string `json:"dramaShotScriptHash"`
						} `json:"metadata"`
					}
					if json.Unmarshal([]byte(originalTask.InputJSON), &originalInput) == nil {
						adoptedHash = originalInput.Metadata.ScriptHash
					}
				}
			}
		}
		preserveReady := shot != nil && adoptedHash != "" && adoptedHash == dramaShotScriptHash(*shot)
		if shot == nil {
			shot = &model.DramaShot{}
		}
		row.ScriptHash = input.Metadata.ScriptHash
		return repo.CompleteDramaShotMediaTask(take, row, revision, shot.UpdatedAt, activate, preserveReady, adoptedHash)
	})
	return true, err
}

func (s *Service) AdoptDramaShotMedia(userID, projectID, shotID, kind string, req DramaShotMediaAdoptRequest) (DramaShotMediaView, error) {
	_, _, err := s.dramaShotMediaScope(userID, projectID, shotID, kind)
	if err != nil {
		return DramaShotMediaView{}, err
	}
	if req.ExpectedRevision == nil || strings.TrimSpace(req.TakeID) == "" {
		return DramaShotMediaView{}, BadAuthRequest("请指定版本和当前镜头媒体修订号")
	}
	take, err := s.repo.DramaShotMediaTake(projectID, shotID, kind, req.TakeID)
	if err != nil {
		return DramaShotMediaView{}, err
	}
	resource, err := s.repo.ResourceForUser(userID, take.ResourceID)
	if err != nil || resource.Status != model.ResourceStatusReady || resource.Kind != kind || kind == "audio" && !isSupportedVoiceSampleMimeType(resource.MimeType) {
		return DramaShotMediaView{}, BadAuthRequest("只能采用已保存且类型相符的镜头产物")
	}
	err = s.repo.Transaction(func(repo *repository.Repository) error {
		if _, err := repo.DramaProductionForUpdate(projectID); err != nil {
			return err
		}
		shot, err := repo.DramaShot(projectID, shotID)
		if err != nil {
			return err
		}
		if err := repo.LockDramaCastImageReferences(userID, []string{take.ResourceID}); err != nil {
			return BadAuthRequest("镜头产物已变化，请重新载入")
		}
		resource, err := repo.ResourceForUser(userID, take.ResourceID)
		if err != nil || resource.Status != model.ResourceStatusReady || resource.Kind != kind || kind == "audio" && !isSupportedVoiceSampleMimeType(resource.MimeType) {
			return BadAuthRequest("只能采用已保存且类型相符的镜头产物")
		}
		row, err := repo.DramaShotMedia(projectID, shotID, kind)
		if err != nil {
			return err
		}
		row.ScriptHash = dramaShotScriptHash(*shot)
		return repo.AdoptDramaShotMediaTake(row, take, *req.ExpectedRevision)
	})
	if err != nil {
		return DramaShotMediaView{}, dramaShotMediaError(err)
	}
	return s.DramaShotMedia(userID, projectID, shotID, kind)
}

func taskHasDramaShotMediaOrigin(raw string) bool {
	var input struct {
		Metadata struct {
			Source string `json:"source"`
		} `json:"metadata"`
	}
	return json.Unmarshal([]byte(raw), &input) == nil && input.Metadata.Source == "drama_shot_media"
}
