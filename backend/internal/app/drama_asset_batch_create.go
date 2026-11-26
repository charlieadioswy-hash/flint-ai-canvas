package app

import (
	"fmt"
	"slices"
	"strings"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type CreateDramaAssetBatchRequest struct {
	Kind             string                `json:"kind"`
	Assets           []DramaAssetBatchItem `json:"assets"`
	EpisodeID        string                `json:"episodeId,omitempty"`
	ExpectedRevision *int64                `json:"expectedRevision,omitempty"`
}

type CreateDramaAssetBatchResult struct {
	Created int `json:"created"`
	Skipped int `json:"skipped"`
}

func (s *Service) CreateDramaAssetBatch(userID, projectID string, req CreateDramaAssetBatchRequest) (CreateDramaAssetBatchResult, error) {
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return CreateDramaAssetBatchResult{}, err
	}
	kind := strings.TrimSpace(req.Kind)
	if !validDramaCastKind(kind) {
		return CreateDramaAssetBatchResult{}, BadAuthRequest("资产类型必须为角色、场景或道具")
	}
	if len(req.Assets) == 0 || len(req.Assets) > DramaAssetBatchMaxItems {
		return CreateDramaAssetBatchResult{}, BadAuthRequest(fmt.Sprintf("每批可新增 1 到 %d 项资产", DramaAssetBatchMaxItems))
	}
	episodeID := strings.TrimSpace(req.EpisodeID)
	candidates := make([]model.DramaCast, 0, len(req.Assets))
	for i, asset := range req.Assets {
		if strings.TrimSpace(asset.Kind) != kind {
			return CreateDramaAssetBatchResult{}, BadAuthRequest(fmt.Sprintf("第 %d 项资产的类型与当前分类不一致", i+1))
		}
		cast, err := newDramaCastFromRequest(project.ID, CreateDramaCastRequest{
			Kind: kind, Name: asset.Name, Description: asset.Description, Appearance: asset.Visual,
		})
		if err != nil {
			return CreateDramaAssetBatchResult{}, err
		}
		candidates = append(candidates, cast)
	}

	var result CreateDramaAssetBatchResult
	err = s.repo.Transaction(func(tx *repository.Repository) error {
		// 与单项新增共用作品行锁，连续提交对照同一份已保存的资产。
		current, err := tx.DramaProductionForUpdate(project.ID)
		if err != nil {
			return err
		}
		guided := dramaGuideActive(current)
		if (guided && req.ExpectedRevision == nil) || (req.ExpectedRevision != nil && *req.ExpectedRevision != current.Revision) {
			return repository.ErrDramaGuideChanged
		}
		if guided {
			if err := requireDramaGuideAssetEdit(current); err != nil {
				return err
			}
			active, err := tx.DramaTextJobsActive(project.ID)
			if err != nil {
				return err
			}
			if active {
				return dramaGuideConflict("文字任务正在进行，请完成后再应用修改")
			}
		}
		if episodeID != "" {
			if _, err := tx.DramaEpisode(project.ID, episodeID); err != nil {
				return err
			}
		}
		existing, err := tx.DramaCasts(project.ID)
		if err != nil {
			return err
		}
		var names []string
		position := 0
		for _, cast := range existing {
			if cast.Kind != kind {
				continue
			}
			position = max(position, cast.Position+1)
			if cast.ParentID == "" {
				names = append(names, strings.TrimSpace(cast.Name))
			}
		}
		added := make([]model.DramaCast, 0, len(candidates))
		assetIDs := make([]string, 0, len(candidates))
		for _, cast := range candidates {
			if slices.ContainsFunc(names, func(name string) bool { return strings.EqualFold(name, cast.Name) }) {
				continue
			}
			if guided && dramaCastHasImageDefinition(cast) {
				cast.ImageStatus = ""
			}
			cast.Position = position
			position++
			added = append(added, cast)
			assetIDs = append(assetIDs, cast.ID)
			names = append(names, cast.Name)
		}
		result = CreateDramaAssetBatchResult{Created: len(added), Skipped: len(candidates) - len(added)}
		if result.Created == 0 {
			return nil
		}
		if err := tx.CreateDramaCasts(added); err != nil {
			return err
		}
		if episodeID != "" {
			if err := tx.MergeDramaEpisodeAssets(project.ID, []string{episodeID}, assetIDs); err != nil {
				return err
			}
		}
		fields := map[string]any{}
		if current.GuideStep == model.DramaGuideStory {
			fields["guide_step"] = model.DramaGuideAssets
		}
		return tx.UpdateDramaGuideIf(project.ID, current.Revision, current.GuideStep, fields)
	})
	if err != nil {
		return CreateDramaAssetBatchResult{}, dramaGuideError(dramaLookupError(err))
	}
	return result, nil
}
