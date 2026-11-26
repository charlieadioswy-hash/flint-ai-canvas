package app

import (
	"slices"
	"strings"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type dramaEpisodeCompletion struct {
	assetsReady, storyboardReady, videoReady bool
}

type dramaEpisodeExtractionEvidence struct {
	initialSucceeded bool
	kinds            map[string]bool
}

func matchingDramaExtractionChapters(episode model.DramaEpisode, sourceIDs []string) bool {
	current := decodeStringList(episode.ChapterIDsJSON)
	if len(current) == 0 || len(current) != len(sourceIDs) {
		return false
	}
	slices.Sort(current)
	source := slices.Clone(sourceIDs)
	slices.Sort(source)
	return slices.Equal(current, source)
}

func dramaEpisodeExtractionByID(episodes []model.DramaEpisode, chapters []model.ProjectUnit, jobs []model.DramaJob) map[string]dramaEpisodeExtractionEvidence {
	byID := make(map[string]model.DramaEpisode, len(episodes))
	for _, episode := range episodes {
		byID[episode.ID] = episode
	}
	result := make(map[string]dramaEpisodeExtractionEvidence, len(episodes))
	apply := func(episodeID string, chapters []string, kind string) {
		episode, exists := byID[episodeID]
		if !exists || !matchingDramaExtractionChapters(episode, chapters) {
			return
		}
		evidence := result[episodeID]
		if kind == "" {
			evidence.initialSucceeded = true
		} else {
			if evidence.kinds == nil {
				evidence.kinds = map[string]bool{}
			}
			evidence.kinds[kind] = true
		}
		result[episodeID] = evidence
	}
	var legacySourceCutoff time.Time
	for i := range jobs {
		job := &jobs[i]
		if job.Status != model.DramaJobSucceeded {
			continue
		}
		if strings.TrimSpace(job.PayloadJSON) == "" {
			// Legacy jobs extracted the whole production source. Their original creation time stays unchanged on retries.
			if job.CreatedAt.After(legacySourceCutoff) {
				legacySourceCutoff = job.CreatedAt
			}
			continue
		}
		if initial, err := dramaInitialAssets(job); err == nil && initial != nil {
			if len(initial.SourceEpisodeIDs) == 1 {
				apply(initial.SourceEpisodeIDs[0], initial.SourceChapterIDs, "")
			} else {
				// A plan-based project can extract its initial source before an episode exists.
				for _, episode := range episodes {
					apply(episode.ID, initial.SourceChapterIDs, "")
				}
			}
			continue
		}
		if scoped, err := dramaAssetExtraction(job); err == nil && scoped != nil && len(scoped.SourceEpisodeIDs) == 1 {
			apply(scoped.SourceEpisodeIDs[0], scoped.SourceChapterIDs, scoped.AssetKind)
		}
	}
	if !legacySourceCutoff.IsZero() {
		covered := make(map[string]model.ProjectUnit, len(chapters))
		for _, chapter := range chapters {
			if !chapter.CreatedAt.IsZero() && !chapter.CreatedAt.After(legacySourceCutoff) && chapter.Status != model.ProjectUnitStatusReserved && chapter.Status != model.ProjectUnitStatusRemoved {
				covered[chapter.ID] = chapter
			}
		}
		for _, episode := range episodes {
			ids := decodeStringList(episode.ChapterIDsJSON)
			if len(ids) == 0 || slices.ContainsFunc(ids, func(id string) bool {
				chapter, ok := covered[id]
				// For a later/planned episode, a later chapter update might be activation of formerly reserved source.
				return !ok || episode.CreatedAt.After(legacySourceCutoff) && chapter.UpdatedAt.After(legacySourceCutoff)
			}) {
				continue
			}
			evidence := result[episode.ID]
			evidence.initialSucceeded = true
			result[episode.ID] = evidence
		}
	}
	return result
}

func dramaEpisodeStageIncludesStoryboard(stage string) bool {
	switch stage {
	case model.DramaEpisodeDraft, model.DramaEpisodeQueued, model.DramaEpisodeScript:
		return false
	default:
		return true
	}
}

func (s *Service) dramaEpisodeCompletions(projectID, userID string, episodes []model.DramaEpisode, chapters []model.ProjectUnit, segmentStats map[string]repository.DramaSegmentStat) (map[string]dramaEpisodeCompletion, error) {
	result := make(map[string]dramaEpisodeCompletion, len(episodes))
	if len(episodes) == 0 {
		return result, nil
	}
	jobs, err := s.repo.DramaProjectAssetExtractionEvidence(projectID)
	if err != nil {
		return nil, err
	}
	assets := dramaEpisodeExtractionByID(episodes, chapters, jobs)
	scriptHistory, err := s.repo.DramaProjectSuccessfulScriptEpisodes(projectID)
	if err != nil {
		return nil, err
	}
	finals, err := s.repo.DramaProjectAvailableFinalVideos(projectID, userID)
	if err != nil {
		return nil, err
	}
	coverage, err := s.repo.DramaProjectShotCoverage(projectID)
	if err != nil {
		return nil, err
	}
	storyboards := make(map[string]repository.DramaEpisodeShotCoverage, len(coverage))
	for _, row := range coverage {
		storyboards[row.EpisodeID] = row
	}
	legacyVideos, err := s.repo.DramaProjectLegacyVideoSegments(projectID, userID)
	if err != nil {
		return nil, err
	}
	legacyByEpisode := make(map[string][]repository.DramaEpisodeVideoSegment)
	for _, segment := range legacyVideos {
		legacyByEpisode[segment.EpisodeID] = append(legacyByEpisode[segment.EpisodeID], segment)
	}
	adoptedShots, err := s.repo.DramaProjectAdoptedShots(projectID, userID)
	if err != nil {
		return nil, err
	}
	adoptedByEpisode := make(map[string]dramaEpisodeAdoptedVideos)
	for _, row := range adoptedShots {
		adopted := adoptedByEpisode[row.EpisodeID]
		if adopted.segments == nil {
			adopted.segments = make(map[int]bool)
		}
		adopted.segments[row.SegmentIndex] = true
		if row.AdoptedVideoScriptHash != "" && row.AdoptedVideoScriptHash == dramaShotScriptHash(row.DramaShot) {
			adopted.ready++
		}
		adoptedByEpisode[row.EpisodeID] = adopted
	}
	for _, episode := range episodes {
		coverage, totalSegments := storyboards[episode.ID], segmentStats[episode.ID].Total
		storyboardReady := dramaEpisodeStageIncludesStoryboard(episode.Stage) && episode.ShotCount > 0 && coverage.ShotCount == episode.ShotCount && totalSegments > 0 && coverage.CoveredSegments == totalSegments && coverage.UnassignedShots == 0
		assetWork := assets[episode.ID]
		finalAvailable := episode.FinalResourceID != "" && finals[episode.ID] == episode.FinalResourceID
		// Historical results still prove the episode reached production when recompiling clears the current storyboard.
		assetsReady := storyboardReady || scriptHistory[episode.ID] || finalAvailable || assetWork.initialSucceeded || len(assetWork.kinds) == 3
		videoReady := finalAvailable && !episode.FinalStale || storyboardReady &&
			dramaEpisodeVideosComplete(episode.ShotCount, totalSegments, legacyByEpisode[episode.ID], adoptedByEpisode[episode.ID])
		result[episode.ID] = dramaEpisodeCompletion{assetsReady: assetsReady, storyboardReady: storyboardReady, videoReady: videoReady}
	}
	return result, nil
}

type dramaEpisodeAdoptedVideos struct {
	segments map[int]bool
	ready    int
}

func dramaEpisodeVideosComplete(shotCount int, totalSegments int64, legacy []repository.DramaEpisodeVideoSegment, adopted dramaEpisodeAdoptedVideos) bool {
	if len(legacy) == 0 {
		return adopted.ready == shotCount
	}
	if int64(len(legacy)) != totalSegments {
		return false
	}
	if len(adopted.segments) == 0 {
		return !slices.ContainsFunc(legacy, func(segment repository.DramaEpisodeVideoSegment) bool { return !segment.VideoRenderable })
	}

	segments := make([]model.DramaSegment, len(legacy))
	for i, segment := range legacy {
		segments[i] = segment.DramaSegment
	}
	reused := dramaLegacySegmentsForShotComposition(segments, adopted.segments)
	for _, segment := range legacy {
		if _, ok := reused[segment.SegmentIndex]; ok {
			if !segment.VideoRenderable {
				return false
			}
			shotCount -= segment.ShotCount
		}
	}
	return adopted.ready == shotCount
}
