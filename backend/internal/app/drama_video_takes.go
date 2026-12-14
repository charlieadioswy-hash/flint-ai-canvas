package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"

	"gorm.io/gorm"
)

const dramaVideoTakePageSize = 50
const dramaVideoTakeSelectionLimit = 200

type DramaEpisodeVideoTake struct {
	ID           string   `json:"id"`
	OwnerID      string   `json:"ownerId"`
	ResourceID   string   `json:"resourceId,omitempty"`
	TaskID       string   `json:"taskId,omitempty"`
	Kind         string   `json:"kind"`
	ShotIDs      []string `json:"shotIds"`
	SegmentIndex *int     `json:"segmentIndex,omitempty"`
	Version      int      `json:"version"`
	DurationMs   int64    `json:"durationMs,omitempty"`
	Model        string   `json:"model,omitempty"`
	Status       string   `json:"status"`
	Current      bool     `json:"current"`
	CreatedAt    string   `json:"createdAt"`
}

type DramaEpisodeVideoTakePage struct {
	Takes            []DramaEpisodeVideoTake `json:"takes"`
	NextBeforeTakeID string                  `json:"nextBeforeTakeId,omitempty"`
}

func (s *Service) DramaEpisodeVideoTakes(userID, projectID, episodeID, beforeTakeID, groupMemberShotID string) (*DramaEpisodeVideoTakePage, error) {
	project, production, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return nil, err
	}
	episode, err := s.repo.DramaEpisode(project.ID, strings.TrimSpace(episodeID))
	if err != nil {
		return nil, dramaLookupError(err)
	}
	rows, err := s.repo.DramaEpisodeVideoTakesPage(userID, project.ID, episode.ID, beforeTakeID, groupMemberShotID, dramaVideoTakePageSize+1)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, NotFound("找不到本集的视频版本游标")
	}
	if err != nil {
		return nil, err
	}
	page := &DramaEpisodeVideoTakePage{Takes: make([]DramaEpisodeVideoTake, 0, min(len(rows), dramaVideoTakePageSize))}
	if len(rows) > dramaVideoTakePageSize {
		rows = rows[:dramaVideoTakePageSize]
		page.NextBeforeTakeID = rows[len(rows)-1].ID
	}
	resources, err := dramaTakeVideoResources(s.repo, userID, rows)
	if err != nil {
		return nil, err
	}
	labels := dramaModelLabels(parseDramaSettings(production.SettingsJSON).Models)
	for _, row := range rows {
		ids := []string{}
		kind := "segment"
		switch {
		case row.ShotID != "":
			kind, ids = "shot", []string{row.ShotID}
		case row.GroupShotIDsJSON != "":
			kind = "group"
			if err := json.Unmarshal([]byte(row.GroupShotIDsJSON), &ids); err != nil {
				return nil, err
			}
		}
		video := dramaSelectedVideo{}
		video.useResource(resources[row.ResourceID], row.DurationMs)
		view := DramaEpisodeVideoTake{
			ID: row.ID, OwnerID: row.OwnerID, TaskID: row.TaskID, Kind: kind, ShotIDs: ids, SegmentIndex: row.SegmentIndex,
			Version: row.Version, Model: firstNonEmpty(labels["m:"+row.Model], row.Model),
			Status: "unavailable", Current: row.Current, CreatedAt: row.CreatedAt.Format(time.RFC3339Nano),
		}
		switch {
		case video.Problem == "":
			view.Status, view.ResourceID, view.DurationMs = "ready", video.Resource.ID, video.DurationMs
		case row.TaskStatus == model.TaskStatusQueued || row.TaskStatus == model.TaskStatusRunning:
			view.Status = "generating"
		case row.TaskStatus == model.TaskStatusFailed || row.TaskStatus == model.TaskStatusCancelled:
			view.Status = "failed"
		}
		page.Takes = append(page.Takes, view)
	}
	return page, nil
}

func dramaTakeVideoResources(repo *repository.Repository, userID string, rows []repository.DramaEpisodeVideoTakeRow) (map[string]model.Resource, error) {
	ids := make([]string, 0, len(rows))
	for i := range rows {
		row := &rows[i]
		if row.TaskResultJSON != "" {
			// The take and the scoped successful task already bind the stored output even if registration failed.
			row.ResourceID = dramaTaskResource(&model.Task{Type: "canvas_video", ResultJSON: row.TaskResultJSON})
		}
		if row.ResourceID != "" {
			ids = append(ids, row.ResourceID)
		}
	}
	resources, err := repo.ResourcesForUserIDs(userID, ids)
	if err != nil {
		return nil, err
	}
	byID := make(map[string]model.Resource, len(resources))
	for _, resource := range resources {
		byID[resource.ID] = resource
	}
	return byID, nil
}

func validateDramaVideoTakeIDs(ids []string) error {
	if len(ids) == 0 || len(ids) > dramaVideoTakeSelectionLimit {
		return BadAuthRequest(fmt.Sprintf("请选择 1 至 %d 个视频版本", dramaVideoTakeSelectionLimit))
	}
	seen := make(map[string]bool, len(ids))
	for _, id := range ids {
		if strings.TrimSpace(id) == "" || len(id) > 36 || seen[id] {
			return BadAuthRequest("所选视频版本无效或重复，请重新选择")
		}
		seen[id] = true
	}
	return nil
}

type dramaVideoTakeSelection struct {
	Row   repository.DramaEpisodeVideoTakeRow
	Video dramaSelectedVideo
}

func selectedDramaVideoTakes(repo *repository.Repository, userID, projectID, episodeID string, ids []string, withTaskInput bool) ([]dramaVideoTakeSelection, error) {
	rows, err := repo.DramaEpisodeVideoTakesForIDs(userID, projectID, episodeID, ids, withTaskInput)
	if err != nil {
		return nil, err
	}
	if len(rows) != len(ids) {
		return nil, BadAuthRequest("所选视频版本中有版本不存在或不属于本集，请重新选择")
	}
	resources, err := dramaTakeVideoResources(repo, userID, rows)
	if err != nil {
		return nil, err
	}
	byID := make(map[string]repository.DramaEpisodeVideoTakeRow, len(rows))
	for _, row := range rows {
		byID[row.ID] = row
	}
	selected := make([]dramaVideoTakeSelection, 0, len(ids))
	for i, id := range ids {
		row := byID[id]
		video := dramaSelectedVideo{}
		video.useResource(resources[row.ResourceID], row.DurationMs)
		if video.Problem != "" {
			return nil, BadAuthRequest(fmt.Sprintf("所选的第 %d 个版本%s，请重新选择", i+1, video.Problem))
		}
		selected = append(selected, dramaVideoTakeSelection{Row: row, Video: video})
	}
	return selected, nil
}
