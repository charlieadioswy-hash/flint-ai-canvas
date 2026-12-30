package platform

import (
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"time"
	"yingce/backend/internal/kernel"

	"yingce/backend/internal/model"

	"gorm.io/gorm"
)

const featureAvailabilitySettingKey = "feature_availability"

// 菜单还包含前端插件动态注册的命令，按稳定 ID 保存，不依赖显示名称和排序。
var canvasAddOptionID = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$`)

type CanvasAddOptions map[string]bool

// PATCH 按命令合并。拒绝 null，避免误清空所有开关或把单项误读为 false。
func (options *CanvasAddOptions) UnmarshalJSON(data []byte) error {
	var patch map[string]*bool
	if err := json.Unmarshal(data, &patch); err != nil || patch == nil {
		return errors.New("自由画布添加选项必须为开关对象")
	}
	if *options == nil {
		*options = make(CanvasAddOptions, len(patch))
	}
	for id, enabled := range patch {
		if enabled == nil {
			return errors.New("自由画布添加选项必须为布尔值")
		}
		(*options)[id] = *enabled
	}
	return nil
}

const (
	FeatureShortDrama            = "shortDrama"
	FeatureTaskCenter            = "taskCenter"
	FeatureCredits               = "credits"
	FeatureTeams                 = "teams"
	FeatureCustomChannels        = "customChannels"
	FeatureFrontendModels        = "frontendModels"
	FeaturePluginCenter          = "pluginCenter"
	FeatureSystemPlugins         = "systemPluginsVisibleToUsers"
	FeatureInspirationSources    = "inspirationSourcesVisible"
	FeatureTimelineTranscription = "timelineTranscription"
	FeatureImageWorkbench        = "imageWorkbench"
	FeatureVideoWorkbench        = "videoWorkbench"
	FeatureEcommerce             = "ecommerce"
	FeatureEcommerceVideo        = "ecommerceVideo"

	HomeHallModeInspirations = "inspirations"
	HomeHallModeDiscover     = "discover"
	HomeHallModeBoth         = "both"
)

func IsValidHomeHallMode(mode string) bool {
	switch strings.TrimSpace(mode) {
	case HomeHallModeInspirations, HomeHallModeDiscover, HomeHallModeBoth:
		return true
	default:
		return false
	}
}

type FeatureAvailability struct {
	WelcomeEnabled               bool   `json:"welcomeEnabled"`
	ShortDramaEnabled            bool   `json:"shortDramaEnabled"`
	TaskCenterEnabled            bool   `json:"taskCenterEnabled"`
	CreditsEnabled               bool   `json:"creditsEnabled"`
	TeamsEnabled                 bool   `json:"teamsEnabled"`
	CustomChannelsEnabled        bool   `json:"customChannelsEnabled"`
	FrontendModelsEnabled        bool   `json:"frontendModelsEnabled"`
	PluginCenterEnabled          bool   `json:"pluginCenterEnabled"`
	SystemPluginsVisibleToUsers  bool   `json:"systemPluginsVisibleToUsers"`
	InspirationSourcesVisible    bool   `json:"inspirationSourcesVisible"`
	TimelineTranscriptionEnabled bool   `json:"timelineTranscriptionEnabled"`
	ImageWorkbenchEnabled        bool   `json:"imageWorkbenchEnabled"`
	VideoWorkbenchEnabled        bool   `json:"videoWorkbenchEnabled"`
	EcommerceEnabled             bool   `json:"ecommerceEnabled"`
	EcommerceVideoEnabled        bool   `json:"ecommerceVideoEnabled"`
	HomeHallMode                 string `json:"homeHallMode"`

	FreeCanvasAddOptions CanvasAddOptions `json:"freeCanvasAddOptions"`
}

type PublicFeatureAvailability struct {
	FeatureAvailability
	Configured bool      `json:"configured"`
	UpdatedBy  string    `json:"updatedBy,omitempty"`
	UpdatedAt  time.Time `json:"updatedAt,omitempty"`
}

func DefaultFeatureAvailability() FeatureAvailability {
	// 缺少配置时沿用产品默认值。团队空间须由管理员明确开启。
	return FeatureAvailability{
		WelcomeEnabled:               true,
		ShortDramaEnabled:            true,
		TaskCenterEnabled:            true,
		CreditsEnabled:               true,
		TeamsEnabled:                 false,
		CustomChannelsEnabled:        false,
		FrontendModelsEnabled:        false,
		PluginCenterEnabled:          true,
		SystemPluginsVisibleToUsers:  true,
		InspirationSourcesVisible:    true,
		TimelineTranscriptionEnabled: true,
		ImageWorkbenchEnabled:        false,
		VideoWorkbenchEnabled:        false,
		EcommerceEnabled:             false,
		EcommerceVideoEnabled:        false,
		HomeHallMode:                 HomeHallModeInspirations,
		FreeCanvasAddOptions:         CanvasAddOptions{},
	}
}

func (s *Service) FeatureAvailability() (*PublicFeatureAvailability, error) {
	setting, value, err := s.readFeatureAvailability()
	if err != nil {
		return nil, err
	}
	return publicFeatureAvailability(setting, value), nil
}

func (s *Service) AdminFeatureAvailability(actor *model.User) (*PublicFeatureAvailability, error) {
	if err := s.requireAdmin(actor); err != nil {
		return nil, err
	}
	return s.FeatureAvailability()
}

func (s *Service) UpdateFeatureAvailability(actor *model.User, value FeatureAvailability) (*PublicFeatureAvailability, error) {
	if err := s.requireAdmin(actor); err != nil {
		return nil, err
	}
	value.CustomChannelsEnabled = false
	current, before, err := s.readFeatureAvailability()
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(value.HomeHallMode) == "" {
		value.HomeHallMode = before.HomeHallMode
		if !IsValidHomeHallMode(value.HomeHallMode) {
			value.HomeHallMode = HomeHallModeInspirations
		}
	} else if !IsValidHomeHallMode(value.HomeHallMode) {
		return nil, kernel.BadAuthRequest("首页发现板块模式无效")
	} else {
		value.HomeHallMode = strings.TrimSpace(value.HomeHallMode)
	}
	if len(value.FreeCanvasAddOptions) > 128 {
		return nil, kernel.BadAuthRequest("自由画布添加选项过多")
	}
	for id := range value.FreeCanvasAddOptions {
		if !canvasAddOptionID.MatchString(id) {
			return nil, kernel.BadAuthRequest("自由画布添加选项标识无效")
		}
	}
	if value.FreeCanvasAddOptions == nil {
		value.FreeCanvasAddOptions = CanvasAddOptions{}
	}
	encoded, err := json.Marshal(value)
	if err != nil {
		return nil, err
	}
	setting := model.SystemSetting{Key: featureAvailabilitySettingKey, ValueJSON: string(encoded), UpdatedBy: actor.ID}
	if current != nil {
		setting.CreatedAt = current.CreatedAt
	}
	if err := s.repo.SaveSystemSetting(&setting); err != nil {
		return nil, err
	}
	if err := s.appendAdminAudit(actor, "feature_availability.update", "system_setting", featureAvailabilitySettingKey, "更新功能开放配置", map[string]any{"before": before, "after": value}); err != nil {
		return nil, err
	}
	return publicFeatureAvailability(&setting, value), nil
}

func (s *Service) FeatureEnabled(feature string) (bool, error) {
	_, value, err := s.readFeatureAvailability()
	if err != nil {
		return false, err
	}
	return value.Enabled(feature)
}

func (value FeatureAvailability) Enabled(feature string) (bool, error) {
	switch feature {
	case FeatureShortDrama:
		return value.ShortDramaEnabled, nil
	case FeatureTaskCenter:
		return value.TaskCenterEnabled, nil
	case FeatureCredits:
		return value.CreditsEnabled, nil
	case FeatureTeams:
		return value.TeamsEnabled, nil
	case FeatureCustomChannels:
		return value.CustomChannelsEnabled, nil
	case FeatureFrontendModels:
		return value.FrontendModelsEnabled, nil
	case FeaturePluginCenter:
		return value.PluginCenterEnabled, nil
	case FeatureSystemPlugins:
		return value.SystemPluginsVisibleToUsers, nil
	case FeatureInspirationSources:
		return value.InspirationSourcesVisible, nil
	case FeatureTimelineTranscription:
		return value.TimelineTranscriptionEnabled, nil
	case FeatureImageWorkbench:
		return value.ImageWorkbenchEnabled, nil
	case FeatureVideoWorkbench:
		return value.VideoWorkbenchEnabled, nil
	case FeatureEcommerce:
		return value.EcommerceEnabled, nil
	case FeatureEcommerceVideo:
		return value.EcommerceVideoEnabled, nil
	default:
		return false, errors.New("未知功能开放配置")
	}
}

func (s *Service) RequireFeature(feature string) error {
	enabled, err := s.FeatureEnabled(feature)
	if err != nil {
		return err
	}
	if enabled {
		return nil
	}
	switch feature {
	case FeatureShortDrama:
		return kernel.Forbidden("短剧创作暂未开放")
	case FeatureTaskCenter:
		return kernel.Forbidden("任务中心暂未开放")
	case FeatureCredits:
		return kernel.Forbidden("积分功能暂未开放")
	case FeatureTeams:
		err := kernel.Forbidden("团队空间暂未开放")
		err.Reason = "team_feature_disabled"
		return err
	case FeatureCustomChannels:
		return kernel.Forbidden("自定义渠道暂未开放")
	case FeatureFrontendModels:
		return kernel.Forbidden("前台模型目录暂未开放")
	case FeaturePluginCenter:
		return kernel.Forbidden("插件中心暂未开放")
	case FeatureSystemPlugins:
		return kernel.Forbidden("系统插件暂未向普通用户展示")
	case FeatureInspirationSources:
		return kernel.Forbidden("素材来源说明暂未开放")
	case FeatureTimelineTranscription:
		return kernel.Forbidden("字幕转写暂未开放")
	case FeatureImageWorkbench:
		return kernel.Forbidden("生图暂未开放")
	case FeatureVideoWorkbench:
		return kernel.Forbidden("视频暂未开放")
	case FeatureEcommerce:
		return kernel.Forbidden("电商创作暂未开放")
	case FeatureEcommerceVideo:
		return kernel.Forbidden("电商视频暂未开放")
	default:
		return kernel.Forbidden("该功能暂未开放")
	}
}

func (s *Service) readFeatureAvailability() (*model.SystemSetting, FeatureAvailability, error) {
	setting, err := s.repo.SystemSetting(featureAvailabilitySettingKey)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, DefaultFeatureAvailability(), nil
	}
	if err != nil {
		return nil, FeatureAvailability{}, err
	}
	// 升级时缺少的字段沿用各自的产品默认值。
	value := DefaultFeatureAvailability()
	if strings.TrimSpace(setting.ValueJSON) == "" || json.Unmarshal([]byte(setting.ValueJSON), &value) != nil {
		return nil, FeatureAvailability{}, errors.New("功能开放配置格式无效")
	}
	if !IsValidHomeHallMode(value.HomeHallMode) {
		value.HomeHallMode = HomeHallModeInspirations
	}
	// Ignore personal channels enabled by an older deployment.
	value.CustomChannelsEnabled = false
	return setting, value, nil
}

func publicFeatureAvailability(setting *model.SystemSetting, value FeatureAvailability) *PublicFeatureAvailability {
	result := &PublicFeatureAvailability{FeatureAvailability: value, Configured: setting != nil}
	if setting != nil {
		result.UpdatedBy = setting.UpdatedBy
		result.UpdatedAt = setting.UpdatedAt
	}
	return result
}

// PublicFeatureAvailability projects the persisted feature flags without
// exposing the platform service internals to compatibility callers.
func ProjectFeatureAvailability(setting *model.SystemSetting, value FeatureAvailability) *PublicFeatureAvailability {
	return publicFeatureAvailability(setting, value)
}
