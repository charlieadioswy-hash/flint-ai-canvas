package app

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"yingce/backend/internal/model"
)

const (
	arkDefaultGroupDeleteLimit   = 20
	arkDefaultGroupDeleteTimeout = 45 * time.Second
	arkDefaultGroupDeleteLock    = "ark-default-group-delete"
	arkDefaultGroupDeleteLockTTL = time.Minute
	// 方舟 DeleteAsset 每秒最多 10 次，单个批次逐条发送。
	arkDefaultGroupDeleteInterval = time.Second / 10
)

type ArkDefaultGroupDeleteRequest struct {
	GroupID  string   `json:"groupId"`
	AssetIDs []string `json:"assetIds"`
}

type ArkDefaultGroupDeleteFailure struct {
	ID    string `json:"id"`
	Error string `json:"error"`
}

type ArkDefaultGroupDeleteResult struct {
	Deleted []string                       `json:"deleted"`
	Failed  []ArkDefaultGroupDeleteFailure `json:"failed"`
}

func (s *Service) AdminDeleteArkDefaultGroupAssets(ctx context.Context, actor *model.User, request ArkDefaultGroupDeleteRequest) (*ArkDefaultGroupDeleteResult, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	groupID := strings.TrimSpace(request.GroupID)
	if groupID == "" {
		return nil, BadAuthRequest("缺少默认可信素材组 ID")
	}
	if len(request.AssetIDs) == 0 || len(request.AssetIDs) > arkDefaultGroupDeleteLimit {
		return nil, BadAuthRequest("每次请选择 1–20 个方舟素材")
	}
	ids := make([]string, len(request.AssetIDs))
	seen := make(map[string]struct{}, len(request.AssetIDs))
	for index, id := range request.AssetIDs {
		id = strings.TrimSpace(id)
		if id == "" || len(id) > 120 {
			return nil, BadAuthRequest("方舟素材 ID 无效")
		}
		if _, duplicate := seen[id]; duplicate {
			return nil, BadAuthRequest("所选方舟素材 ID 重复")
		}
		ids[index] = id
		seen[id] = struct{}{}
	}

	ctx, cancel := context.WithTimeout(ctx, arkDefaultGroupDeleteTimeout)
	defer cancel()
	release, acquired, err := s.coordinator.Acquire(ctx, arkDefaultGroupDeleteLock, 1, arkDefaultGroupDeleteLockTTL)
	if err != nil {
		return nil, err
	}
	if !acquired {
		return nil, NewAppError(http.StatusConflict, "默认可信素材组正在清理，请稍后重试")
	}
	defer release()
	setting, err := s.arkCredentialSetting()
	if err != nil {
		return nil, err
	}
	if setting.DefaultGroupID != groupID {
		return nil, NewAppError(http.StatusConflict, "默认可信素材组已变更，请刷新后重新选择")
	}
	result := &ArkDefaultGroupDeleteResult{
		Deleted: make([]string, 0, len(ids)),
		Failed:  []ArkDefaultGroupDeleteFailure{},
	}
	for index, id := range ids {
		err := ctx.Err()
		if index > 0 && err == nil {
			err = sleepContext(ctx, arkDefaultGroupDeleteInterval)
		}
		if err == nil {
			err = s.deleteArkDefaultGroupAsset(ctx, actor, setting, id, nil)
		}
		if err != nil {
			result.Failed = append(result.Failed, ArkDefaultGroupDeleteFailure{ID: id, Error: arkDefaultGroupDeleteError(id, err)})
			continue
		}
		result.Deleted = append(result.Deleted, id)
	}
	return result, nil
}

func (s *Service) deleteArkDefaultGroupAsset(ctx context.Context, actor *model.User, setting arkPrivateAssetSettingValue, id string, beforeInvalidate func() error) error {
	payload := map[string]any{"Id": id, "ProjectName": setting.ProjectName}
	response, err := callArkPrivateAssetAPI(ctx, setting, "GetAsset", payload)
	if actor == nil {
		if settingErr := s.confirmArkDefaultGroupCleanupSetting(setting); settingErr != nil {
			return settingErr
		}
	}
	if err != nil {
		if arkDefaultGroupAssetNotFound(err) {
			return s.deleteArkDefaultGroupAssetBinding(ctx, actor, setting, id, nil, nil)
		}
		return WrapAppError(http.StatusBadGateway, "核对方舟素材所属组失败："+safeArkPortraitError(err), err)
	}
	asset, _ := response["Result"].(map[string]any)
	groupID := stringField(asset, "GroupId")
	if stringField(asset, "Id") != id || groupID == "" {
		return NewAppError(http.StatusBadGateway, "方舟返回的素材信息缺少有效 ID 或素材组")
	}
	if groupID != setting.DefaultGroupID {
		return NewAppError(http.StatusConflict, "该素材不属于当前默认可信素材组")
	}
	if actor == nil {
		switch strings.ToLower(stringField(asset, "AssetType")) {
		case "image":
		case "video", "audio":
			return arkDefaultGroupAssetProtectedError{NewAppError(http.StatusConflict, "自动清理仅删除图片素材")}
		default:
			return NewAppError(http.StatusBadGateway, "方舟返回的素材类型无效")
		}
		switch strings.ToLower(stringField(asset, "Status")) {
		case arkPrivateAssetStatusLive, arkPrivateAssetStatusFail:
		case arkPrivateAssetStatusWait:
			return arkDefaultGroupAssetProtectedError{NewAppError(http.StatusConflict, "方舟素材仍在审核，请稍后重试")}
		default:
			return NewAppError(http.StatusBadGateway, "方舟返回的素材状态无效")
		}
	}
	return s.deleteArkDefaultGroupAssetBinding(ctx, actor, setting, id, beforeInvalidate, func() error {
		response, err := callArkPrivateAssetAPI(ctx, setting, "DeleteAsset", payload)
		if err != nil {
			if arkDefaultGroupAssetNotFound(err) {
				return nil
			}
			return WrapAppError(http.StatusBadGateway, "删除方舟素材失败："+safeArkPortraitError(err), err)
		}
		if _, ok := response["Result"].(map[string]any); !ok {
			return NewAppError(http.StatusBadGateway, "方舟未返回有效的删除确认，请刷新后核对")
		}
		return nil
	})
}

func arkDefaultGroupAssetNotFound(err error) bool {
	var upstream arkPrivateAssetAPIError
	if !errors.As(err, &upstream) || upstream.upstream.StatusCode != http.StatusNotFound {
		return false
	}
	// ResourceNotFound 也可能表示凭据无权访问。只将素材 ID 对应的 404 视为已删除。
	code := upstream.code
	return code == "NotFound.Id" || (strings.Contains(code, "NotFound") && strings.Contains(code, "Asset") && !strings.Contains(code, "Group"))
}

func arkDefaultGroupDeleteError(id string, err error) string {
	if errors.Is(err, context.DeadlineExceeded) {
		return "等待方舟素材删除超时，请刷新后重试"
	}
	if errors.Is(err, context.Canceled) {
		return "删除请求已中断，请刷新后重试"
	}
	var appErr *AppError
	if errors.As(err, &appErr) {
		return appErr.Message
	}
	slog.Warn("ark default group asset delete failed", "asset", id, "error", err)
	return "处理素材删除记录失败，请刷新后重试"
}
