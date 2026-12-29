package app

import (
	"encoding/json"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

const dramaTextKey = "drama_text_routes_v1"

var dramaTextSteps = []struct {
	Key   string `json:"key"`
	Label string `json:"label"`
}{
	{DramaStepPlan, "分集规划"}, {DramaStepBible, "角色、场景与道具提取"}, {"batch", "批量提取资产"},
	{"fill_description", "AI 补写外观"}, {"image_prompt", "图片反推提示词"},
	{DramaStepScript, "剧本与分镜拆分"}, {"split", "场景重拆"}, {"duration", "超时分镜重拆"}, {"group", "分镜分组"},
	{DramaStepPrompt, "视频提示词"}, {"condense", "提示词精简"},
}

type DramaTextRoute struct {
	ThinkingLevel string `json:"thinkingLevel,omitempty"`
	Enabled       bool   `json:"enabled"`
	ChannelID     string `json:"channelId"`
	ModelKey      string `json:"modelKey"`
}
type DramaTextRoutes map[string]DramaTextRoute

func readDramaRoutes(repo *repository.Repository) (DramaTextRoutes, error) {
	row, err := repo.SystemSettingOptional(dramaTextKey)
	if err != nil || row == nil {
		return nil, err
	}
	var routes DramaTextRoutes
	if err = json.Unmarshal([]byte(row.ValueJSON), &routes); err != nil {
		return nil, err
	}
	if len(routes) != len(dramaTextSteps) {
		return nil, BadAuthRequest("短剧文本配置不完整，请重新保存")
	}
	return routes, nil
}
func dramaRoute(repo *repository.Repository, step string, old DramaModelChoice, level *string) (DramaModelChoice, bool, error) {
	routes, err := readDramaRoutes(repo)
	if err != nil || routes == nil {
		return old, false, err
	}
	route, ok := routes[step]
	if !ok || !route.Enabled {
		for _, s := range dramaTextSteps {
			if s.Key == step {
				return old, true, BadAuthRequest("管理员已关闭短剧「" + s.Label + "」文本调用")
			}
		}
		return old, true, BadAuthRequest("未配置短剧文本环节")
	}
	choice := DramaModelChoice{ChannelID: route.ChannelID, ModelKey: route.ModelKey, Label: route.ModelKey}
	if choice.Empty() {
		return old, true, BadAuthRequest("短剧文本模型未配置")
	}
	if route.ThinkingLevel != "" {
		*level = route.ThinkingLevel
	}
	return choice, true, nil
}

func (s *Service) AdminDramaText(actor *model.User, update *DramaTextRoutes) (any, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	options, _, err := s.dramaModelOptions(actor.ID, "text")
	if err != nil {
		return nil, err
	}
	levels := map[string][]string{}
	choices := []DramaModelChoice{}
	for _, o := range options {
		c := o.Choice
		if c.ChannelID == "" {
			continue
		}
		ch, e := s.repo.SystemChannel(c.ChannelID)
		if e != nil {
			return nil, e
		}
		c.Label = ch.Name + " · " + c.ModelKey
		available, e := s.workflowLevels(c.ChannelID, c.ModelKey)
		if e != nil {
			return nil, e
		}
		levels[c.ChannelID+"::"+c.ModelKey] = available
		choices = append(choices, c)
	}
	var routes DramaTextRoutes
	if update == nil {
		routes, err = readDramaRoutes(s.repo)
		if err != nil {
			return nil, err
		}
	} else {
		routes = *update
		if len(routes) != len(dramaTextSteps) {
			return nil, BadAuthRequest("请刷新后配置所有短剧环节")
		}
		for _, step := range dramaTextSteps {
			r, ok := routes[step.Key]
			if !ok {
				return nil, BadAuthRequest("缺少配置：" + step.Label)
			}
			if !r.Enabled {
				continue
			}
			if e := validateWorkflowLevel(r.ThinkingLevel, levels[r.ChannelID+"::"+r.ModelKey]); e != nil {
				return nil, e
			}
			found := false
			for _, c := range choices {
				if c.ChannelID == r.ChannelID && c.ModelKey == r.ModelKey {
					found = true
					break
				}
			}
			if !found {
				return nil, BadAuthRequest(step.Label + "：请选择已启用的文本模型")
			}
		}
		raw, e := json.Marshal(routes)
		if e != nil {
			return nil, e
		}
		row := model.SystemSetting{Key: dramaTextKey, ValueJSON: string(raw), UpdatedBy: actor.ID}
		if previous, e := s.repo.SystemSettingOptional(dramaTextKey); e != nil {
			return nil, e
		} else if previous != nil {
			row.CreatedAt = previous.CreatedAt
		}
		if e := s.repo.SaveSystemSetting(&row); e != nil {
			return nil, e
		}
	}
	return map[string]any{"steps": dramaTextSteps, "routes": routes, "choices": choices, "levels": levels}, nil
}
