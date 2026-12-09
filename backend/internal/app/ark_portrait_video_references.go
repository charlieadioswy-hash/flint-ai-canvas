package app

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"

	"yingce/backend/internal/model"
)

var arkPortraitVideoAssetID = regexp.MustCompile(`^asset-[A-Za-z0-9-]{1,114}$`)

func (s *Service) prepareArkPortraitVideoReferences(ctx context.Context, userID string, input *canvasGenerationInput, policy *providerMediaHydrationPolicy) error {
	if input.Mode != "video" || !isArkPrivateAssetVideoConfig(input.Config) {
		return nil
	}
	isDrama := metadataString(input.Metadata, "source") == "drama_shot_media"
	var resourceIDs, explicitIDs []string
	for _, ref := range input.ReferenceImages {
		if id, ok := strings.CutPrefix(strings.TrimSpace(ref.URL), "asset://"); ok {
			explicitIDs = append(explicitIDs, id)
		} else if id := arkPrivateAssetResourceID(ref); isDrama && id != "" {
			resourceIDs = append(resourceIDs, id)
		}
	}
	assets, err := s.repo.ArkPortraitAssetsForReferences(userID, resourceIDs, explicitIDs)
	if err != nil {
		return err
	}
	byID, byResource := map[string][]model.ArkPortraitAsset{}, map[string][]model.ArkPortraitAsset{}
	groupIDs := make([]string, 0, len(assets))
	for _, asset := range assets {
		byID[asset.ArkAssetID] = append(byID[asset.ArkAssetID], asset)
		if asset.UserID == userID && asset.Status == arkPortraitAssetActive && asset.AssetType == "Image" {
			byResource[asset.ResourceID] = append(byResource[asset.ResourceID], asset)
		}
		groupIDs = append(groupIDs, asset.GroupID)
	}
	copies, err := s.arkPortraitReferenceCopies(userID, resourceIDs, byResource)
	if err != nil {
		return err
	}
	copyIDs := make([]string, 0, len(copies))
	for _, copy := range copies {
		copyIDs = append(copyIDs, copy.assetID)
	}
	copyAssets, err := s.repo.ArkPortraitAssetsByIDs(copyIDs)
	if err != nil {
		return err
	}
	copyAssetsByID := make(map[string]model.ArkPortraitAsset, len(copyAssets))
	for _, asset := range copyAssets {
		copyAssetsByID[asset.ID] = asset
		groupIDs = append(groupIDs, asset.GroupID)
	}
	if len(groupIDs) == 0 {
		return nil
	}
	setting, err := s.arkCredentialSetting()
	if err != nil {
		return err
	}
	groups, err := s.repo.ArkPortraitGroupsByIDs(groupIDs)
	if err != nil {
		return err
	}
	var grantIDs []string
	for _, group := range groups {
		if group.Scope == arkGroupScopePlatform && !group.GrantAll && group.UserID != userID {
			grantIDs = append(grantIDs, group.ID)
		}
	}
	grants, err := s.repo.ArkPortraitGrantedGroupIDs(userID, grantIDs)
	if err != nil {
		return err
	}
	now := time.Now()
	checked := map[string]error{}
	policy.verifiedArkPortraitImages = map[int]bool{}
	for i := range input.ReferenceImages {
		ref := &input.ReferenceImages[i]
		assetID, explicit := strings.CutPrefix(strings.TrimSpace(ref.URL), "asset://")
		candidates := byID[assetID]
		var copy arkPortraitReferenceCopy
		if !explicit && isDrama {
			id := arkPrivateAssetResourceID(*ref)
			candidates = byResource[id]
			copy = copies[id]
			if copiedAsset, ok := copyAssetsByID[copy.assetID]; ok {
				candidates = []model.ArkPortraitAsset{copiedAsset}
			}
		}
		var rejected, missing error
		for _, asset := range candidates {
			group := groups[asset.GroupID]
			if err := validateArkPortraitVideoAsset(userID, asset, group, setting, grants[group.ID], now); err != nil {
				rejected = err
				continue
			}
			if copy.legacy {
				matches, err := s.arkLegacyPortraitCopyMatches(copy.resource, asset)
				if err != nil {
					return err
				}
				if !matches {
					break
				}
			}
			checkErr, ok := checked[asset.ID]
			if !ok {
				checkErr = verifyArkPortraitVideoAsset(ctx, setting, asset, group)
				checked[asset.ID] = checkErr
			}
			if checkErr != nil {
				// Only an automatic match by original image can switch to another certification.
				if explicit || copy.assetID != "" || !arkDefaultGroupAssetNotFound(checkErr) {
					return checkErr
				}
				if missing == nil {
					missing = checkErr
				}
				continue
			}
			ref.URL, ref.DataURL = "asset://"+asset.ArkAssetID, ""
			policy.verifiedArkPortraitImages[i] = true
			rejected, missing = nil, nil
			break
		}
		if missing != nil {
			return missing
		}
		if rejected != nil {
			return rejected
		}
	}
	return nil
}

type arkPortraitReferenceCopy struct {
	assetID  string
	resource *model.Resource
	legacy   bool
}

func (s *Service) arkPortraitReferenceCopies(userID string, resourceIDs []string, originals map[string][]model.ArkPortraitAsset) (map[string]arkPortraitReferenceCopy, error) {
	resources, err := s.repo.ResourcesForUserIDs(userID, resourceIDs)
	if err != nil {
		return nil, err
	}
	copies := map[string]arkPortraitReferenceCopy{}
	legacyKeys := map[string]*model.Resource{}
	var storageKeys []string
	for i := range resources {
		resource := &resources[i]
		if resource.Kind != "image" || resource.Status != model.ResourceStatusReady || resource.UploadKey == nil || len(originals[resource.ID]) != 0 {
			continue
		}
		if id, ok := strings.CutPrefix(*resource.UploadKey, arkPortraitCopyKeyPrefix); ok {
			copies[resource.ID] = arkPortraitReferenceCopy{assetID: id, resource: resource}
			continue
		}
		storageKey := "resource:" + resource.ID
		legacyKeys[storageKey] = resource
		storageKeys = append(storageKeys, storageKey)
	}
	hints, err := s.repo.ArkPortraitLibraryCopyHints(userID, storageKeys)
	if err != nil {
		return nil, err
	}
	for _, hint := range hints {
		var payload struct {
			Data          struct{ StorageKey string }
			Certification struct{ PortraitAssetID string } `json:"arkCertification"`
		}
		if err := json.Unmarshal([]byte(hint.PayloadJSON), &payload); err != nil {
			return nil, err
		}
		id := payload.Certification.PortraitAssetID
		resource := legacyKeys[payload.Data.StorageKey]
		if id != "" && resource != nil && hint.ID == arkSharedLibraryAssetID(id, userID) &&
			*resource.UploadKey == *normalizedResourceUploadKey([]string{"ark-portrait:" + id}) {
			copies[resource.ID] = arkPortraitReferenceCopy{assetID: id, resource: resource, legacy: true}
		}
	}
	return copies, nil
}

func (s *Service) arkLegacyPortraitCopyMatches(copy *model.Resource, asset model.ArkPortraitAsset) (bool, error) {
	original, err := s.repo.ResourceForUser(asset.UserID, asset.ResourceID)
	if err != nil {
		return false, fmt.Errorf("读取方舟认证原图失败：%w", err)
	}
	if copy.Size != original.Size || original.Kind != "image" || original.Size > arkPortraitMaxImageBytes {
		return false, nil
	}
	source, err := s.readArkPortraitCopy(original)
	if err != nil {
		return false, fmt.Errorf("读取方舟认证原图失败：%w", err)
	}
	data, err := s.readArkPortraitCopy(copy)
	if err != nil {
		return false, fmt.Errorf("读取方舟认证副本失败：%w", err)
	}
	return len(source) <= arkPortraitMaxImageBytes && bytes.Equal(source, data), nil
}

func validateArkPortraitVideoAsset(userID string, asset model.ArkPortraitAsset, group model.ArkPortraitGroup, setting arkPrivateAssetSettingValue, granted bool, now time.Time) error {
	if !canUseArkPortraitGroup(userID, group.UserID, group.Scope, group.GrantAll, granted) {
		return Forbidden("参考素材包含未授权给你的方舟素材，不能用于生成")
	}
	if arkGroupExpired(group, now) {
		return Forbidden("参考素材所在的真人素材组授权已过期，请重新认证后再生成")
	}
	if !arkPortraitGroupAvailable(group, setting) {
		return BadAuthRequest("参考素材所属的方舟站点、区域或项目已变更，请在当前方舟素材库重新提交认证")
	}
	if asset.Status != arkPortraitAssetActive || asset.AssetType != "Image" || !arkPortraitVideoAssetID.MatchString(asset.ArkAssetID) {
		return BadAuthRequest("方舟参考图片尚未通过认证，请在方舟素材库核对后再生成")
	}
	return nil
}

func verifyArkPortraitVideoAsset(ctx context.Context, setting arkPrivateAssetSettingValue, asset model.ArkPortraitAsset, group model.ArkPortraitGroup) error {
	response, err := callArkPrivateAssetAPI(ctx, setting, "GetAsset", map[string]any{"Id": asset.ArkAssetID, "ProjectName": group.ProjectName})
	if err != nil {
		if arkDefaultGroupAssetNotFound(err) {
			return WrapAppError(http.StatusBadRequest, fmt.Sprintf("参考素材「%s」在方舟已不存在，请由素材组管理者移除旧条目并用原图重新提交认证", firstNonEmpty(asset.Name, asset.ArkAssetID)), err)
		}
		return WrapAppError(http.StatusBadGateway, "查询方舟参考素材失败："+safeArkPortraitError(err), err)
	}
	details, _ := response["Result"].(map[string]any)
	if stringField(details, "Id") != asset.ArkAssetID || stringField(details, "GroupId") != group.GroupID {
		return BadAuthRequest("方舟返回的参考素材与认证记录不一致，请在方舟素材库核对")
	}
	if !strings.EqualFold(stringField(details, "Status"), arkPortraitAssetActive) {
		return BadAuthRequest("方舟参考素材当前不可用，请在方舟素材库核对审核状态后再生成")
	}
	return nil
}
