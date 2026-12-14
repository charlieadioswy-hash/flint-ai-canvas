package app

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"slices"
	"sort"
	"strings"

	"yingce/backend/internal/jianying"
	"yingce/backend/internal/model"
	"yingce/backend/internal/production"

	"gorm.io/gorm"
)

// 预检只读元数据和每份媒体的首字节，不生成 ZIP 或保存用户本机目录。
type DramaJianyingSegmentPreview struct {
	Index             int    `json:"index"`
	TakeID            string `json:"takeId,omitempty"`
	ShotNumber        int    `json:"shotNumber,omitempty"`
	Title             string `json:"title"`
	Included          bool   `json:"included"`
	Stale             bool   `json:"stale"`
	Reason            string `json:"reason,omitempty"`
	DurationMs        int64  `json:"durationMs"`
	DurationEstimated bool   `json:"durationEstimated"`
}

type DramaJianyingDraftPreview struct {
	DraftRoot         string                        `json:"draftRoot"`
	Revision          string                        `json:"revision"`
	TotalSegments     int                           `json:"totalSegments"`
	AvailableSegments int                           `json:"availableSegments"`
	MissingSegments   int                           `json:"missingSegments"`
	StaleSegments     int                           `json:"staleSegments"`
	DurationMs        int64                         `json:"durationMs"`
	MediaBytes        int64                         `json:"mediaBytes"`
	CaptionCount      int                           `json:"captionCount"`
	Segments          []DramaJianyingSegmentPreview `json:"segments"`
	Warnings          []string                      `json:"warnings"`
}

type dramaJianyingMedia struct {
	Resource *model.Resource
	Clip     jianying.Clip
}

type dramaJianyingVideo struct {
	ContentDurationMs int64
	Item              DramaJianyingSegmentPreview
	Resource          *model.Resource
	Shots             []model.DramaShot
	CoverID           string
	CaptionsOmitted   bool
}

type dramaJianyingPlan struct {
	Preview         *DramaJianyingDraftPreview
	Project         *model.Project
	Episode         *model.DramaEpisode
	Width, Height   int
	Media           []dramaJianyingMedia
	Captions        []jianying.Caption
	CoverResourceID string
}

func (s *Service) PreviewDramaJianyingDraft(userID, projectID, episodeID string, req DramaJianyingDraftRequest) (*DramaJianyingDraftPreview, error) {
	plan, err := s.planDramaJianyingDraft(userID, projectID, episodeID, req)
	if err != nil {
		return nil, err
	}
	return plan.Preview, nil
}

func (s *Service) planDramaJianyingDraft(userID, projectID, episodeID string, req DramaJianyingDraftRequest) (*dramaJianyingPlan, error) {
	root, err := jianying.NormalizeRoot(req.DraftRoot)
	if err != nil {
		return nil, BadAuthRequest(err.Error())
	}
	project, productionRow, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return nil, err
	}
	episode, err := s.repo.DramaEpisode(project.ID, strings.TrimSpace(episodeID))
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, NotFound("剧集不存在")
	}
	if err != nil {
		return nil, err
	}
	shots, err := s.repo.DramaShots(episode.ID)
	if err != nil {
		return nil, err
	}
	sort.SliceStable(shots, func(i, j int) bool { return shots[i].Position < shots[j].Position })
	byShots := dramaShotsBySegment(shots)
	settings := dramaEpisodeSettings(parseDramaSettings(productionRow.SettingsJSON), *episode)
	width, height := dramaRenderSize(settings.AspectRatio)
	var videos []dramaJianyingVideo
	if req.TakeIDs != nil {
		if err := validateDramaVideoTakeIDs(req.TakeIDs); err != nil {
			return nil, err
		}
		videos, err = s.dramaJianyingSelectedVideos(userID, project.ID, episode.ID, req.TakeIDs, shots, byShots, req.Captions)
	} else {
		segments, segmentsErr := s.repo.DramaSegments(episode.ID)
		if segmentsErr != nil {
			return nil, segmentsErr
		}
		videos, err = s.dramaJianyingVideos(userID, project.ID, episode.ID, settings.AspectRatio, shots, segments, byShots)
	}
	if err != nil {
		return nil, err
	}
	preview := &DramaJianyingDraftPreview{DraftRoot: root, TotalSegments: len(videos), Segments: []DramaJianyingSegmentPreview{}, Warnings: []string{}}
	plan := &dramaJianyingPlan{Preview: preview, Project: project, Episode: episode, Width: width, Height: height}
	// 只对实际交付相关字段作指纹：不受任务日志或轮询时间变化干扰，也不缓存任何路径令牌。
	fingerprints := []any{}
	if req.TakeIDs != nil {
		fingerprints = append(fingerprints, req.TakeIDs)
	}
	usesShots := slices.ContainsFunc(videos, func(video dramaJianyingVideo) bool { return video.Item.ShotNumber > 0 })
	omittedCaptions := 0
	for order, video := range videos {
		item, resource := video.Item, video.Resource
		if item.Reason == "" {
			switch {
			case resource == nil || resource.Size <= 0:
				item.Reason = "视频资源不可用"
			case item.DurationMs <= 0 || item.DurationMs > 24*60*60*1000:
				item.Reason = "视频时长未知或无效"
			case !s.dramaDraftResourceReadable(userID, resource):
				item.Reason = "视频文件暂不可读取，请检查存储或稍后重试"
			}
		}
		if item.Reason != "" {
			if req.TakeIDs != nil {
				return nil, BadAuthRequest(fmt.Sprintf("所选的第 %d 个版本无法导出：%s", order+1, item.Reason))
			}
			preview.MissingSegments++
			preview.Segments = append(preview.Segments, item)
			fingerprints = append(fingerprints, item)
			continue
		}
		if resource.Size > dramaArchiveMaxBytes-preview.MediaBytes {
			return nil, BadAuthRequest("本集导出超过 8GB，请先在素材库分批下载视频")
		}
		item.Included = true
		preview.AvailableSegments++
		if item.Stale {
			preview.StaleSegments++
		}
		sourceDurationMs := item.DurationMs
		if video.ContentDurationMs > 0 {
			item.DurationMs = min(sourceDurationMs, video.ContentDurationMs)
		}
		prefix := fmt.Sprintf("%02d", item.Index+1)
		if req.TakeIDs != nil || usesShots {
			prefix = fmt.Sprintf("%03d", order+1)
		}
		if item.ShotNumber > 0 {
			prefix += fmt.Sprintf("-镜%03d", item.ShotNumber)
		}
		fileName := fmt.Sprintf("%s-%s%s", prefix, jianying.SafeName(item.Title, "视频", 40), dramaResourceExtension(resource, ".mp4"))
		clip := jianying.Clip{FileName: fileName, Name: fileName, SourceDurationUs: sourceDurationMs * 1000, DurationUs: item.DurationMs * 1000, Width: resource.Width, Height: resource.Height}
		plan.Media = append(plan.Media, dramaJianyingMedia{Resource: resource, Clip: clip})
		if req.Captions {
			if video.CaptionsOmitted {
				omittedCaptions++
			}
			plan.Captions = append(plan.Captions, dramaSegmentCaptions(video.Shots, preview.DurationMs*1000, clip.DurationUs)...)
		}
		preview.DurationMs += item.DurationMs
		preview.MediaBytes += resource.Size
		if plan.CoverResourceID == "" {
			plan.CoverResourceID = video.CoverID
		}
		preview.Segments = append(preview.Segments, item)
		fingerprints = append(fingerprints, struct {
			Item                DramaJianyingSegmentPreview
			ID, ETag, ObjectKey string
			Size                int64
			Clip                jianying.Clip
		}{item, resource.ID, resource.ETag, resource.ObjectKey, resource.Size, clip})
	}
	preview.CaptionCount = len(plan.Captions)
	if preview.MissingSegments > 0 {
		preview.Warnings = append(preview.Warnings, fmt.Sprintf("%d 个视频将被跳过，剩余视频按原顺序相接，导出不完整", preview.MissingSegments))
	}
	if preview.StaleSegments > 0 {
		unit := "剧情段"
		if usesShots {
			unit = "分镜"
		}
		preview.Warnings = append(preview.Warnings, fmt.Sprintf("%d 个%s使用修改前的视频，不代表当前分镜已重新生成", preview.StaleSegments, unit))
	}
	for _, item := range preview.Segments {
		if item.Included && item.DurationEstimated {
			preview.Warnings = append(preview.Warnings, "部分视频未记录实测时长，草稿采用生成记录时长，请在剪映核对片段末尾")
			break
		}
	}
	if preview.CaptionCount > 0 {
		preview.Warnings = append(preview.Warnings, "台词字幕按分镜时长估算，不是语音识别；导入后请核对字幕时间")
	}
	if omittedCaptions > 0 {
		preview.Warnings = append(preview.Warnings, fmt.Sprintf("%d 个所选版本无法核对生成时的台词或部分台词，已省略对应字幕，可在剪映中识别字幕", omittedCaptions))
	}
	payload, err := json.Marshal([]any{userID, project.ID, project.Name, episode.ID, episode.Number, root, width, height, req.Captions, fingerprints, plan.Captions, omittedCaptions})
	if err != nil {
		return nil, err
	}
	digest := sha256.Sum256(payload)
	preview.Revision = hex.EncodeToString(digest[:])
	return plan, nil
}

func (s *Service) dramaJianyingSelectedVideos(userID, projectID, episodeID string, ids []string, shots []model.DramaShot, byShots map[int][]model.DramaShot, captions bool) ([]dramaJianyingVideo, error) {
	takes, err := selectedDramaVideoTakes(s.repo, userID, projectID, episodeID, ids, captions)
	if err != nil {
		return nil, err
	}
	shotNumbers := make(map[string]int, len(shots))
	for i, shot := range shots {
		shotNumbers[shot.ID] = i + 1
	}
	videos := make([]dramaJianyingVideo, 0, len(takes))
	for _, take := range takes {
		row, video := take.Row, take.Video
		item := DramaJianyingSegmentPreview{Index: -1, TakeID: row.ID, DurationMs: video.DurationMs, DurationEstimated: video.DurationEstimated}
		var captionShots []model.DramaShot
		captionsOmitted := captions
		switch {
		case row.ShotID != "":
			item.ShotNumber = shotNumbers[row.ShotID]
			item.Title = "历史分镜"
			var shot *model.DramaShot
			if item.ShotNumber > 0 {
				shot = &shots[item.ShotNumber-1]
				item.Index = shot.SegmentIndex
				item.Title = firstNonEmpty(shot.Name, shot.Scene, fmt.Sprintf("分镜 %d", item.ShotNumber))
			}
			if captions {
				if dialogue, verified := dramaVideoTakeShotCaption(row.TaskInputJSON, row.Prompt, shot); verified {
					captionShots = []model.DramaShot{{Dialogue: dialogue}}
					captionsOmitted = false
				}
			}
		case row.GroupShotIDsJSON != "":
			item.Title = "连续镜头组"
			var shotIDs []string
			if err := json.Unmarshal([]byte(row.GroupShotIDsJSON), &shotIDs); err != nil {
				return nil, err
			}
			var members []model.DramaShot
			for _, id := range shotIDs {
				number := shotNumbers[id]
				if number == 0 {
					members = nil
					break
				}
				members = append(members, shots[number-1])
			}
			if len(members) > 0 {
				item.Index = members[0].SegmentIndex
				item.Title = fmt.Sprintf("连续镜头组（镜头 %d–%d）", shotNumbers[members[0].ID], shotNumbers[members[len(members)-1].ID])
			}
			if captions {
				captionShots, captionsOmitted = dramaVideoTakeGroupCaptions(row.TaskInputJSON, len(shotIDs))
			}
		case row.SegmentIndex != nil:
			item.Index = *row.SegmentIndex
			item.Title = dramaSegmentTitle(byShots[item.Index], item.Index)
		default:
			item.Title = "历史剧情段"
		}
		videos = append(videos, dramaJianyingVideo{Item: item, ContentDurationMs: row.ContentDurationMs, Resource: &video.Resource, Shots: captionShots, CaptionsOmitted: captionsOmitted})
	}
	return videos, nil
}

func dramaVideoTakeShotCaption(taskInputJSON, prompt string, shot *model.DramaShot) (string, bool) {
	var input struct {
		Metadata struct {
			Source           string  `json:"source"`
			ScriptHash       string  `json:"dramaShotScriptHash"`
			VerifiedDialogue *string `json:"dramaShotVerifiedDialogue"`
		} `json:"metadata"`
	}
	if json.Unmarshal([]byte(taskInputJSON), &input) != nil || input.Metadata.Source != "drama_shot_media" {
		return "", false
	}
	if input.Metadata.VerifiedDialogue != nil {
		return *input.Metadata.VerifiedDialogue, true
	}
	if shot != nil && input.Metadata.ScriptHash == dramaShotScriptHash(*shot) && production.ShotVideoPromptConfirmsDialogue(prompt, shot.Speaker, shot.Dialogue, false) {
		return shot.Dialogue, true
	}
	return "", false
}

func dramaVideoTakeGroupCaptions(taskInputJSON string, count int) ([]model.DramaShot, bool) {
	var input struct {
		Metadata struct {
			Source   string                  `json:"source"`
			Captions []dramaShotGroupCaption `json:"dramaShotGroupCaptions"`
		} `json:"metadata"`
	}
	if json.Unmarshal([]byte(taskInputJSON), &input) != nil || input.Metadata.Source != "drama_shot_media" || len(input.Metadata.Captions) != count {
		return nil, true
	}
	shots := make([]model.DramaShot, count)
	omitted := false
	for i, caption := range input.Metadata.Captions {
		shots[i].DurationMs = caption.DurationMs
		if caption.Verified {
			shots[i].Dialogue = caption.Dialogue
		} else {
			omitted = true
		}
	}
	return shots, omitted
}

func (s *Service) dramaJianyingVideos(userID, projectID, episodeID, aspect string, shots []model.DramaShot, segments []model.DramaSegment, byShots map[int][]model.DramaShot) ([]dramaJianyingVideo, error) {
	bySegment := make(map[int]model.DramaSegment, len(segments))
	for _, segment := range segments {
		bySegment[segment.SegmentIndex] = segment
	}
	if len(shots) > 0 {
		view, err := dramaShotVideoTimelineWithOptions(s.repo, userID, projectID, episodeID, aspect, shots, segments, true, true)
		if err != nil && len(view.Selected) == 0 {
			return nil, err
		}
		if view.Source != "segments" {
			shotNumbers := make(map[string]int, len(shots))
			for i, shot := range shots {
				shotNumbers[shot.ID] = i + 1
			}
			videos := make([]dramaJianyingVideo, 0, len(view.Selected))
			for _, selected := range view.Selected {
				index := selected.SegmentIndex
				sourceShots := byShots[index]
				title := dramaSegmentTitle(sourceShots, index)
				coverID := bySegment[index].TailFrameResourceID
				contentDurationMs := bySegment[index].VideoContentDurationMs
				number := shotNumbers[selected.ShotID]
				if number > 0 {
					contentDurationMs = 0
					shot := shots[number-1]
					sourceShots = shots[number-1 : number]
					title = firstNonEmpty(shot.Name, shot.Scene, fmt.Sprintf("分镜 %d", number))
					coverID = ""
				}
				item := DramaJianyingSegmentPreview{Index: index, ShotNumber: number, Title: title, Stale: selected.Stale, Reason: selected.Problem, DurationMs: selected.DurationMs, DurationEstimated: selected.DurationEstimated}
				videos = append(videos, dramaJianyingVideo{Item: item, ContentDurationMs: contentDurationMs, Resource: &selected.Resource, Shots: sourceShots, CoverID: coverID})
			}
			return videos, nil
		}
	}
	ordered := make([]int, 0, len(segments)+len(byShots))
	for index := range byShots {
		ordered = append(ordered, index)
	}
	for index := range bySegment {
		if len(byShots[index]) == 0 {
			ordered = append(ordered, index)
		}
	}
	sort.Ints(ordered)
	videos := make([]dramaJianyingVideo, 0, len(ordered))
	for _, index := range ordered {
		segment, sourceShots := bySegment[index], byShots[index]
		item := DramaJianyingSegmentPreview{Index: index, Title: dramaSegmentTitle(sourceShots, index), Stale: segment.VideoStatus == model.DramaMediaStale}
		var resource *model.Resource
		switch {
		case len(sourceShots) == 0:
			item.Reason = "镜头信息缺失"
		case segment.VideoResourceID == "" || (segment.VideoStatus != model.DramaMediaReady && segment.VideoStatus != model.DramaMediaStale):
			item.Reason = "视频尚未就绪"
		default:
			var err error
			resource, err = s.repo.ResourceForUser(userID, segment.VideoResourceID)
			if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
				return nil, err
			}
			if resource == nil || resource.Status != model.ResourceStatusReady || (resource.Kind != "video" && !strings.HasPrefix(resource.MimeType, "video/")) || resource.Size <= 0 {
				item.Reason = "视频资源不可用"
			} else {
				item.DurationMs = resource.DurationMs
				if item.DurationMs <= 0 {
					item.DurationMs = int64(segment.VideoSeconds) * 1000
					item.DurationEstimated = true
				}
			}
		}
		videos = append(videos, dramaJianyingVideo{Item: item, ContentDurationMs: segment.VideoContentDurationMs, Resource: resource, Shots: sourceShots, CoverID: segment.TailFrameResourceID})
	}
	return videos, nil
}

func (s *Service) dramaDraftResourceReadable(userID string, resource *model.Resource) bool {
	readable, _ := s.probeDramaDraftResource(userID, resource)
	return readable
}

func (s *Service) probeDramaDraftResource(userID string, resource *model.Resource) (bool, error) {
	stream, err := s.OpenResourceRange(userID, resource.ID, "bytes=0-0")
	if err != nil {
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, gorm.ErrRecordNotFound) {
			return false, nil
		}
		failure := classifyStorageError(err)
		if failure.Code == "NoSuchKey" || failure.StatusCode == http.StatusNotFound && (failure.Code == "" || failure.Code == "NotFound") {
			return false, nil
		}
		return false, err
	}
	defer stream.Body.Close()
	if stream.StatusCode == http.StatusRequestedRangeNotSatisfiable {
		// The first byte was requested, so this object cannot contain the saved video.
		return false, nil
	}
	if stream.StatusCode < http.StatusOK || stream.StatusCode >= http.StatusMultipleChoices {
		return false, fmt.Errorf("读取媒体返回 HTTP %d", stream.StatusCode)
	}
	if file, ok := stream.Body.(*os.File); ok {
		info, err := file.Stat()
		if err != nil {
			return false, err
		}
		if !info.Mode().IsRegular() || info.Size() != resource.Size {
			return false, nil
		}
	}
	_, err = io.CopyN(io.Discard, stream.Body, 1)
	return err == nil, err
}
