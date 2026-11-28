package app

import (
	"fmt"
	"strings"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type dramaEpisodeVideos struct {
	Source   string
	Total    int
	Ready    int
	Timeline renderProject
	Selected []dramaSelectedVideo
}

type dramaSelectedVideo struct {
	ShotID            string
	SegmentIndex      int
	Resource          model.Resource
	DurationMs        int64
	DurationEstimated bool
	Stale             bool
	Problem           string
}

func dramaHasLegacySegmentVideo(segments []model.DramaSegment) bool {
	for _, segment := range segments {
		if segment.VideoResourceID != "" {
			return true
		}
	}
	return false
}

// 未出完段视频的旧集可以逐镜补齐剩余段，按原剧集顺序合成。
func dramaEpisodeVideoTimeline(repo *repository.Repository, userID, projectID, episodeID, aspect string, allowPartialSegments bool) (dramaEpisodeVideos, error) {
	shots, err := repo.DramaShots(episodeID)
	if err != nil {
		return dramaEpisodeVideos{}, err
	}
	segments, err := repo.DramaSegments(episodeID)
	if err != nil {
		return dramaEpisodeVideos{}, err
	}
	view, err := dramaShotVideoTimeline(repo, userID, projectID, episodeID, aspect, shots, segments, true)
	if view.Source != "segments" || err != nil {
		return view, err
	}
	view.Total = len(segments)
	durations, err := dramaSegmentSourceDurations(repo, userID, segments, allowPartialSegments)
	if err != nil {
		return view, err
	}
	for _, segment := range segments {
		if segment.VideoStatus == model.DramaMediaReady && segment.VideoResourceID != "" &&
			(durations[segment.VideoResourceID] > 0 || segment.VideoSeconds > 0) {
			view.Ready++
		}
	}
	view.Timeline, _, err = buildDramaTimeline(segments, aspect, durations, allowPartialSegments)
	if err != nil || allowPartialSegments {
		return view, err
	}
	byIndex := make(map[int]bool, len(segments))
	for _, segment := range segments {
		byIndex[segment.SegmentIndex] = true
	}
	for _, shot := range shots {
		if !byIndex[shot.SegmentIndex] {
			return view, fmt.Errorf("第 %d 段尚未就绪，请完成全部段视频后再合成", shot.SegmentIndex+1)
		}
	}
	return view, nil
}

func dramaShotVideoTimeline(repo *repository.Repository, userID, projectID, episodeID, aspect string, shots []model.DramaShot, segments []model.DramaSegment, buildTimeline bool) (dramaEpisodeVideos, error) {
	return dramaShotVideoTimelineWithOptions(repo, userID, projectID, episodeID, aspect, shots, segments, buildTimeline, false)
}

func dramaShotVideoTimelineWithOptions(repo *repository.Repository, userID, projectID, episodeID, aspect string, shots []model.DramaShot, segments []model.DramaSegment, buildTimeline bool, includeStale bool) (dramaEpisodeVideos, error) {
	view := dramaEpisodeVideos{Source: "segments"}
	rows, err := repo.DramaEpisodeShotVideoSlots(projectID, userID, episodeID)
	if err != nil {
		return view, err
	}
	byShot := make(map[string]repository.DramaShotVideoSlot, len(rows))
	for _, row := range rows {
		byShot[row.ShotID] = row
	}
	var resourceIDs []string
	shotSegments := make(map[int]bool)
	for _, shot := range shots {
		if shot.ProjectID != projectID {
			return view, fmt.Errorf("镜头不属于当前短剧，请重新载入分镜")
		}
		if row := byShot[shot.ID]; row.ResourceID != "" || row.CurrentTakeID != "" {
			view.Source = "shots"
			shotSegments[shot.SegmentIndex] = true
			if row.ResourceID != "" && row.CurrentTakeID != "" && (row.AdoptedScriptHash == dramaShotScriptHash(shot) || (includeStale && row.HasTake)) {
				resourceIDs = append(resourceIDs, row.ResourceID)
			}
		}
	}
	if view.Source == "segments" {
		if dramaHasLegacySegmentVideo(segments) {
			return view, nil
		}
		view.Source = "shots"
		if len(shots) == 0 {
			return view, fmt.Errorf("本集尚无分镜，请先完成剧本与分镜")
		}
	}
	legacyByIndex := dramaLegacySegmentsForShotComposition(segments, shotSegments)
	for _, segment := range legacyByIndex {
		resourceIDs = append(resourceIDs, segment.VideoResourceID)
	}
	resources, err := repo.ResourcesForUserIDs(userID, resourceIDs)
	if err != nil {
		return view, err
	}
	byResource := make(map[string]model.Resource, len(resources))
	for _, resource := range resources {
		byResource[resource.ID] = resource
	}
	if buildTimeline {
		width, height := dramaRenderSize(aspect)
		visible := true
		view.Timeline = renderProject{Version: 2, Width: width, Height: height, Tracks: []renderTrack{{ID: "video", Kind: "video", Visible: &visible}}}
	}
	var firstError error
	usedLegacy := make(map[int]bool, len(legacyByIndex))
	for index, shot := range shots {
		if segment, reuse := legacyByIndex[shot.SegmentIndex]; reuse {
			view.Source = "mixed"
			if !usedLegacy[shot.SegmentIndex] {
				usedLegacy[shot.SegmentIndex] = true
				video := dramaSelectedVideo{SegmentIndex: segment.SegmentIndex}
				video.useResource(byResource[segment.VideoResourceID], int64(segment.VideoSeconds)*1000)
				view.addSelectedVideo(video, "v-"+segment.ID, buildTimeline)
				if video.Problem != "" && firstError == nil {
					firstError = fmt.Errorf("第 %d 段%s，无法合成", segment.SegmentIndex+1, video.Problem)
				}
			}
			continue
		}
		video := dramaSelectedVideo{ShotID: shot.ID, SegmentIndex: shot.SegmentIndex}
		row := byShot[shot.ID]
		switch {
		case row.ResourceID == "" || row.CurrentTakeID == "":
			video.Problem = "尚未选用视频"
		case row.AdoptedScriptHash != dramaShotScriptHash(shot):
			if includeStale && row.HasTake {
				video.Stale = true
				video.useResource(byResource[row.ResourceID], row.TakeDurationMs)
			} else {
				video.Problem = "视频需要更新或仍在生成"
			}
		case !row.HasTake:
			video.Problem = "选用的视频资源不可用"
		default:
			video.useResource(byResource[row.ResourceID], row.TakeDurationMs)
		}
		view.addSelectedVideo(video, "shot-"+shot.ID, buildTimeline)
		if video.Problem != "" && firstError == nil {
			firstError = fmt.Errorf("第 %d 镜%s，请回到剧集分镜处理", index+1, video.Problem)
		}
	}
	return view, firstError
}

func (video *dramaSelectedVideo) useResource(resource model.Resource, fallbackMs int64) {
	if resource.Status != model.ResourceStatusReady || resource.Kind != "video" || !strings.HasPrefix(resource.MimeType, "video/") {
		video.Problem = "视频资源不可用"
		return
	}
	video.Resource = resource
	video.DurationMs = resource.DurationMs
	if video.DurationMs <= 0 {
		video.DurationMs, video.DurationEstimated = fallbackMs, true
	}
	if video.DurationMs <= 0 {
		video.Problem = "视频缺少有效时长"
	}
}

func (view *dramaEpisodeVideos) addSelectedVideo(video dramaSelectedVideo, clipID string, buildTimeline bool) {
	view.Total++
	if video.Problem == "" {
		view.Ready++
	}
	if buildTimeline {
		view.Selected = append(view.Selected, video)
		if video.Problem == "" {
			appendDramaVideoClip(&view.Timeline, clipID, video.Resource.ID, video.DurationMs)
		}
	}
}

func dramaLegacySegmentsForShotComposition(segments []model.DramaSegment, shotSegments map[int]bool) map[int]model.DramaSegment {
	var reusable map[int]model.DramaSegment
	unfinished := false
	for _, segment := range segments {
		if segment.VideoStatus != model.DramaMediaReady || segment.VideoResourceID == "" {
			unfinished = true
		} else if !shotSegments[segment.SegmentIndex] {
			if reusable == nil {
				reusable = make(map[int]model.DramaSegment)
			}
			reusable[segment.SegmentIndex] = segment
		}
	}
	if !unfinished {
		return nil
	}
	return reusable
}

func appendDramaVideoClip(timeline *renderProject, clipID, resourceID string, duration int64) {
	clip := renderClip{ID: clipID, Kind: "video", TrackID: "video", StartMs: timeline.DurationMs, DurationMs: duration, SourceDurationMs: duration, Volume: 1}
	clip.DirectMedia = &struct {
		ID         string `json:"id"`
		Kind       string `json:"kind"`
		StorageKey string `json:"storageKey"`
	}{resourceID, "video", "resource:" + resourceID}
	timeline.Clips = append(timeline.Clips, clip)
	timeline.DurationMs += duration
}
