package app

import (
	"context"
	"math"
	"net/http"
	"net/url"

	"yingce/backend/internal/model"
)

// 方舟 ListAssets 的页码分页只支持 PageNumber * PageSize <= 20000。
const arkAssetPageWindow = 20_000

type ArkDefaultGroupAssetsQuery struct {
	Page        int
	PageSize    int
	Cursor      bool
	NextToken   string
	oldestFirst bool
}

type ArkDefaultGroupAssetPage struct {
	GroupID   string                 `json:"groupId"`
	Items     []ArkDefaultGroupAsset `json:"items"`
	Total     *int                   `json:"total,omitempty"`
	Page      *int                   `json:"page,omitempty"`
	PageSize  int                    `json:"pageSize"`
	NextToken string                 `json:"nextToken,omitempty"`
}

type ArkDefaultGroupAsset struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	AssetType string `json:"assetType"`
	Status    string `json:"status"`
	URL       string `json:"url,omitempty"`
	CreatedAt string `json:"createdAt,omitempty"`
}

type ArkProjectAssetCount struct {
	Configured bool `json:"configured"`
	Total      int  `json:"total"`
}

func (s *Service) AdminArkProjectAssetCount(ctx context.Context, actor *model.User) (*ArkProjectAssetCount, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	_, setting, err := s.readArkPrivateAssetSetting()
	if err != nil {
		return nil, err
	}
	if !setting.credentialsReady() {
		return &ArkProjectAssetCount{}, nil
	}
	total, err := arkProjectAssetCount(ctx, setting)
	if err != nil {
		return nil, err
	}
	return &ArkProjectAssetCount{Configured: true, Total: total}, nil
}

func arkProjectAssetCount(ctx context.Context, setting arkPrivateAssetSettingValue) (int, error) {
	query := ArkDefaultGroupAssetsQuery{Page: 1, PageSize: 1}
	var total int
	for _, groupType := range []string{arkPrivateAssetGroupType, arkPortraitGroupType} {
		page, err := listArkAssets(ctx, setting, groupType, "", query)
		if err != nil {
			return 0, err
		}
		if *page.Total > math.MaxInt-total {
			return 0, NewAppError(http.StatusBadGateway, "方舟返回的素材总数超出范围")
		}
		total += *page.Total
	}
	return total, nil
}

func (s *Service) AdminArkDefaultGroupAssets(ctx context.Context, actor *model.User, query ArkDefaultGroupAssetsQuery) (*ArkDefaultGroupAssetPage, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	if query.PageSize > 100 {
		return nil, BadAuthRequest("方舟素材每页最多显示 100 条")
	}
	if !query.Cursor && (query.Page > arkAssetPageWindow || query.Page*query.PageSize > arkAssetPageWindow) {
		return nil, BadAuthRequest("方舟素材页码分页最多支持查询前 20000 条素材，请使用游标分页")
	}
	_, setting, err := s.readArkPrivateAssetSetting()
	if err != nil {
		return nil, err
	}
	return listArkDefaultGroupAssets(ctx, setting, query)
}

func listArkDefaultGroupAssets(ctx context.Context, setting arkPrivateAssetSettingValue, query ArkDefaultGroupAssetsQuery) (*ArkDefaultGroupAssetPage, error) {
	if setting.DefaultGroupID == "" {
		return newArkAssetPage("", query), nil
	}
	return listArkAssets(ctx, setting, arkPrivateAssetGroupType, setting.DefaultGroupID, query)
}

func newArkAssetPage(groupID string, query ArkDefaultGroupAssetsQuery) *ArkDefaultGroupAssetPage {
	result := &ArkDefaultGroupAssetPage{GroupID: groupID, Items: []ArkDefaultGroupAsset{}, PageSize: query.PageSize}
	if !query.Cursor {
		result.Page, result.Total = &query.Page, new(int)
	}
	return result
}

func listArkAssets(ctx context.Context, setting arkPrivateAssetSettingValue, groupType, groupID string, query ArkDefaultGroupAssetsQuery) (*ArkDefaultGroupAssetPage, error) {
	if !setting.credentialsReady() {
		return nil, BadAuthRequest("请在方舟素材库配置中填写 Region、Ark ProjectName 和 IAM 凭据")
	}
	result := newArkAssetPage(groupID, query)
	filter := map[string]any{"GroupType": groupType}
	if groupID != "" {
		filter["GroupIds"] = []string{groupID}
	}
	payload := map[string]any{
		"ProjectName": setting.ProjectName,
		"Filter":      filter,
	}
	if query.oldestFirst {
		payload["SortBy"] = "CreateTime"
		payload["SortOrder"] = "Asc"
	}
	if query.Cursor {
		payload["MaxResults"] = query.PageSize
		if query.NextToken != "" {
			payload["NextToken"] = query.NextToken
		}
	} else {
		payload["PageNumber"] = query.Page
		payload["PageSize"] = query.PageSize
	}
	response, err := callArkPrivateAssetAPI(ctx, setting, "ListAssets", payload)
	if err != nil {
		return nil, WrapAppError(http.StatusBadGateway, "查询方舟素材列表失败："+safeArkPortraitError(err), err)
	}
	upstream, _ := response["Result"].(map[string]any)
	items, ok := upstream["Items"].([]any)
	if !ok {
		return nil, NewAppError(http.StatusBadGateway, "方舟返回的素材列表格式无效")
	}
	if query.Cursor {
		result.NextToken, err = optionalJSONString(upstream, "NextToken")
		if err != nil {
			return nil, WrapAppError(http.StatusBadGateway, "方舟返回的素材分页游标格式无效", err)
		}
	} else {
		total, ok := upstream["TotalCount"].(float64)
		if !ok || total < 0 || total != float64(int(total)) {
			return nil, NewAppError(http.StatusBadGateway, "方舟返回的素材总数格式无效")
		}
		if len(items) > int(total) || (query.Page == 1 && total > 0 && len(items) == 0) {
			return nil, NewAppError(http.StatusBadGateway, "方舟返回的素材总数与列表不一致")
		}
		*result.Total = int(total)
	}
	for _, item := range items {
		asset, _ := item.(map[string]any)
		id, err := requireJSONString(asset, "Id")
		if err != nil {
			return nil, WrapAppError(http.StatusBadGateway, "方舟返回的素材缺少有效 ID", err)
		}
		result.Items = append(result.Items, ArkDefaultGroupAsset{
			ID:        id,
			Name:      stringField(asset, "Name"),
			AssetType: stringField(asset, "AssetType"),
			Status:    stringField(asset, "Status"),
			URL:       arkAssetPreviewURL(stringField(asset, "URL")),
			CreatedAt: stringField(asset, "CreateTime"),
		})
	}
	return result, nil
}

func arkAssetPreviewURL(raw string) string {
	parsed, err := url.ParseRequestURI(raw)
	if err != nil || parsed.Scheme != "https" || parsed.Hostname() == "" || parsed.User != nil {
		return ""
	}
	return raw
}
