package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"

	"gorm.io/gorm"
)

const dramaVideoExportHistoryLimit = 20

type dramaVideoExportPayload struct {
	TakeIDs  []string      `json:"takeIds"`
	Timeline renderProject `json:"timeline"`
}

type DramaVideoExportReceipt struct {
	JobID                string   `json:"jobId"`
	TakeIDs              []string `json:"takeIds"`
	Status               string   `json:"status"`
	MatchesCurrentAspect bool     `json:"matchesCurrentAspect"`
	ResourceID           string   `json:"resourceId,omitempty"`
	Error                string   `json:"error,omitempty"`
}

func (s *Service) DramaEpisodeVideoExports(userID, projectID, episodeID, jobID string) (map[string][]DramaVideoExportReceipt, error) {
	project, production, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return nil, err
	}
	episode, err := s.repo.DramaEpisode(project.ID, strings.TrimSpace(episodeID))
	if err != nil {
		return nil, dramaLookupError(err)
	}
	active, err := s.repo.DramaVideoExportJobs(userID, project.ID, episode.ID, []string{model.DramaJobQueued, model.DramaJobRunning}, "", 0)
	if err != nil {
		return nil, err
	}
	finished, err := s.repo.DramaVideoExportJobs(userID, project.ID, episode.ID, []string{model.DramaJobSucceeded, model.DramaJobFailed, model.DramaJobCanceled}, "", dramaVideoExportHistoryLimit)
	if err != nil {
		return nil, err
	}
	width, height := dramaRenderSize(dramaEpisodeSettings(parseDramaSettings(production.SettingsJSON), *episode).AspectRatio)
	seen := make(map[string]bool, len(active))
	exports := make([]DramaVideoExportReceipt, 0, len(active)+len(finished))
	for _, job := range append(active, finished...) {
		if seen[job.ID] {
			continue
		}
		seen[job.ID] = true
		receipt, _, err := readDramaVideoExport(s.repo, userID, job, width, height)
		if err != nil {
			return nil, err
		}
		exports = append(exports, receipt)
	}
	// Failed or canceled jobs can fill the window while an older MP4 is still available.
	if len(finished) == dramaVideoExportHistoryLimit && !slices.ContainsFunc(exports, func(receipt DramaVideoExportReceipt) bool { return receipt.ResourceID != "" }) {
		succeeded, err := s.repo.DramaVideoExportJobs(userID, project.ID, episode.ID, []string{model.DramaJobSucceeded}, "", 0)
		if err != nil {
			return nil, err
		}
		for _, job := range succeeded {
			if seen[job.ID] {
				continue
			}
			receipt, resource, err := readDramaVideoExport(s.repo, userID, job, width, height)
			if err != nil {
				return nil, err
			}
			if resource != nil {
				exports = append(exports, receipt)
				seen[job.ID] = true
				break
			}
		}
	}
	if jobID = strings.TrimSpace(jobID); jobID != "" && !seen[jobID] {
		job, err := s.repo.DramaVideoExportJob(userID, project.ID, episode.ID, jobID)
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, err
		}
		if err == nil {
			receipt, _, err := readDramaVideoExport(s.repo, userID, job, width, height)
			if err != nil {
				return nil, err
			}
			exports = append(exports, receipt)
		}
	}
	return map[string][]DramaVideoExportReceipt{"exports": exports}, nil
}

func (s *Service) RecentDramaEpisodeVideoExport(userID, projectID, episodeID, jobID string) (DramaVideoExportReceipt, error) {
	project, production, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return DramaVideoExportReceipt{}, err
	}
	episode, err := s.repo.DramaEpisode(project.ID, strings.TrimSpace(episodeID))
	if err != nil {
		return DramaVideoExportReceipt{}, dramaLookupError(err)
	}
	width, height := dramaRenderSize(dramaEpisodeSettings(parseDramaSettings(production.SettingsJSON), *episode).AspectRatio)
	var jobs []repository.DramaVideoExportJob
	if jobID = strings.TrimSpace(jobID); jobID != "" {
		job, err := s.repo.DramaVideoExportJob(userID, project.ID, episode.ID, jobID)
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return DramaVideoExportReceipt{}, err
		}
		if err == nil {
			jobs = append(jobs, job)
		}
	} else {
		jobs, err = s.repo.DramaVideoExportJobs(userID, project.ID, episode.ID, []string{model.DramaJobSucceeded}, "", 0)
		if err != nil {
			return DramaVideoExportReceipt{}, err
		}
	}
	for _, job := range jobs {
		receipt, resource, err := readDramaVideoExport(s.repo, userID, job, width, height)
		if err != nil {
			return DramaVideoExportReceipt{}, err
		}
		if resource == nil {
			continue
		}
		readable, err := s.probeDramaVideoExport(userID, resource)
		if err != nil {
			return DramaVideoExportReceipt{}, err
		}
		if readable {
			return receipt, nil
		}
	}
	return DramaVideoExportReceipt{}, NotFound("暂无可下载的历史合成，请重新合成")
}

func (s *Service) probeDramaVideoExport(userID string, resource *model.Resource) (bool, error) {
	readable, err := s.probeDramaDraftResource(userID, resource)
	if err != nil {
		return false, WrapAppError(http.StatusBadGateway, "暂时无法读取已合成的视频，请稍后重试", err)
	}
	return readable, nil
}

func readDramaVideoExport(repo *repository.Repository, userID string, row repository.DramaVideoExportJob, width, height int) (DramaVideoExportReceipt, *model.Resource, error) {
	var manifest dramaVideoExportPayload
	if err := json.Unmarshal([]byte(row.PayloadJSON), &manifest); err != nil {
		return DramaVideoExportReceipt{}, nil, err
	}
	receipt := DramaVideoExportReceipt{JobID: row.ID, TakeIDs: manifest.TakeIDs, Status: row.Status, Error: row.Error,
		MatchesCurrentAspect: manifest.Timeline.Width == width && manifest.Timeline.Height == height}
	if row.Status != model.DramaJobSucceeded {
		return receipt, nil, nil
	}
	receipt.Error = "已合成的成片不可用，请重新合成"
	var result timelineRenderResult
	if err := json.Unmarshal([]byte(row.TaskResultJSON), &result); err != nil || result.ResourceID == "" {
		return receipt, nil, nil
	}
	resource, err := repo.ResourceForUser(userID, result.ResourceID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return receipt, nil, nil
	}
	if err != nil {
		return receipt, nil, err
	}
	if resource.Status != model.ResourceStatusReady || resource.Kind != "video" || resource.MimeType != "video/mp4" || resource.Size <= 0 ||
		resource.Width != manifest.Timeline.Width || resource.Height != manifest.Timeline.Height {
		return receipt, nil, nil
	}
	receipt.ResourceID, receipt.Error = resource.ID, ""
	return receipt, resource, nil
}

func (s *Service) renderSelectedDramaVideoTakes(userID, projectID, episodeID string, revision int64, takeIDs []string) (map[string]any, error) {
	if err := validateDramaVideoTakeIDs(takeIDs); err != nil {
		return nil, err
	}
	jobID := newID()
	var receipt DramaVideoExportReceipt
	probed := map[string]bool{}
	idsJSON, _ := json.Marshal(takeIDs)
	for {
		var probe *model.Resource
		err := s.repo.Transaction(func(tx *repository.Repository) error {
			production, err := tx.DramaProductionForUpdate(projectID)
			if err != nil {
				return err
			}
			episode, err := tx.DramaEpisode(projectID, episodeID)
			if err != nil {
				return dramaLookupError(err)
			}
			if episode.Revision != revision {
				return repository.ErrDramaJobChanged
			}
			width, height := dramaRenderSize(dramaEpisodeSettings(parseDramaSettings(production.SettingsJSON), *episode).AspectRatio)
			active, err := tx.DramaVideoExportJobs(userID, projectID, episodeID, []string{model.DramaJobQueued, model.DramaJobRunning}, "", 0)
			if err != nil {
				return err
			}
			for _, row := range active {
				var manifest dramaVideoExportPayload
				if err := json.Unmarshal([]byte(row.PayloadJSON), &manifest); err != nil {
					return err
				}
				if slices.Equal(manifest.TakeIDs, takeIDs) && manifest.Timeline.Width == width && manifest.Timeline.Height == height {
					receipt = DramaVideoExportReceipt{JobID: row.ID, TakeIDs: manifest.TakeIDs, Status: row.Status, Error: row.Error, MatchesCurrentAspect: true}
					return nil
				}
			}
			finished, err := tx.DramaVideoExportJobs(userID, projectID, episodeID, []string{model.DramaJobSucceeded}, string(idsJSON), 0)
			if err != nil {
				return err
			}
			for _, row := range finished {
				existing, resource, err := readDramaVideoExport(tx, userID, row, width, height)
				if err != nil {
					return err
				}
				if resource == nil || !existing.MatchesCurrentAspect || !slices.Equal(existing.TakeIDs, takeIDs) {
					continue
				}
				if readable, checked := probed[resource.ID]; checked {
					if !readable {
						continue
					}
				} else {
					probe = resource
				}
				receipt = existing
				return nil
			}
			if len(active) > 0 {
				return repository.ErrDramaJobChanged
			}
			selected, err := selectedDramaVideoTakes(tx, userID, projectID, episodeID, takeIDs, false)
			if err != nil {
				return err
			}
			visible := true
			timeline := renderProject{Version: 2, Width: width, Height: height, Tracks: []renderTrack{{ID: "video", Kind: "video", Visible: &visible}}}
			for _, take := range selected {
				appendDramaVideoClip(&timeline, "v-"+take.Row.ID, take.Video.Resource.ID, take.Video.DurationMs)
			}
			manifest, err := json.Marshal(dramaVideoExportPayload{TakeIDs: takeIDs, Timeline: timeline})
			if err != nil {
				return err
			}
			job := model.DramaJob{ID: jobID, ProjectID: projectID, EpisodeID: episodeID, Kind: model.DramaJobVideoExport, Status: model.DramaJobQueued,
				Label: fmt.Sprintf("第 %d 集 合成所选版本（%d 段）", episode.Number, len(selected)), Priority: episodePriority(dramaRankRender, episode.Number), PayloadJSON: string(manifest)}
			receipt = DramaVideoExportReceipt{JobID: job.ID, TakeIDs: takeIDs, Status: job.Status, MatchesCurrentAspect: true}
			return tx.CreateDramaJobs([]model.DramaJob{job})
		})
		if errors.Is(err, repository.ErrDramaJobChanged) {
			return nil, dramaGuideConflict("本集已有选中版本导出任务或内容已修改，请刷新后重试")
		}
		if err != nil {
			return nil, err
		}
		if probe == nil {
			break
		}
		// The object may be remote. Recheck the job and current episode in
		// the next transaction before reusing the resource or admitting work.
		readable, err := s.probeDramaVideoExport(userID, probe)
		if err != nil {
			return nil, err
		}
		probed[probe.ID] = readable
	}
	jobs := 0
	if receipt.JobID == jobID {
		jobs = 1
		s.wakeDramaScheduler()
	}
	return map[string]any{"jobs": jobs, "jobId": receipt.JobID, "export": receipt}, nil
}
