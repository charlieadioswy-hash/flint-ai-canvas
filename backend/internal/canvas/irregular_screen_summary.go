package canvas

import (
	"sort"
	"time"
)

type screenLibraryVersion struct {
	TaskID     string `json:"taskId"`
	StorageKey string `json:"storageKey"`
	CreatedAt  string `json:"createdAt,omitempty"`
	Number     int    `json:"number"`
}

type screenLibrarySummary struct {
	AgentMode      bool                   `json:"agentMode,omitempty"`
	Step           int                    `json:"step,omitempty"`
	CoverKey       string                 `json:"coverKey,omitempty"`
	VersionCount   int                    `json:"versionCount"`
	RecentVersions []screenLibraryVersion `json:"recentVersions"`
}

type screenLibraryScene struct {
	NodeIDs struct {
		ControlImage string `json:"controlImage"`
		Generation   string `json:"generation"`
	} `json:"nodeIds"`
	Workflow struct {
		AgentMode     bool   `json:"agentMode"`
		ActiveDraftID string `json:"activeDraftId"`
		Drafts        map[string]struct {
			Step int `json:"step"`
			UV   struct {
				StorageKey string `json:"storageKey"`
			} `json:"uv"`
		} `json:"drafts"`
	} `json:"workflow"`
}

func summarizeScreenScene(scene screenLibraryScene, nodes []map[string]any) *screenLibrarySummary {
	draft := scene.Workflow.Drafts[scene.Workflow.ActiveDraftID]
	summary := &screenLibrarySummary{AgentMode: scene.Workflow.AgentMode, CoverKey: draft.UV.StorageKey, RecentVersions: []screenLibraryVersion{}}
	if draft.Step >= 1 && draft.Step <= 6 {
		summary.Step = draft.Step
	}
	seen := make(map[string]bool)
	for _, node := range nodes {
		meta, _ := node["metadata"].(map[string]any)
		key, _ := meta["storageKey"].(string)
		if key == "" || len(key) > 512 {
			continue
		}
		if summary.CoverKey == "" && node["id"] == scene.NodeIDs.ControlImage {
			summary.CoverKey = key
		}
		taskID, _ := meta["taskId"].(string)
		archiveID, _ := meta["screenVersionId"].(string)
		if taskID == "" {
			taskID = archiveID
		}
		assetID, _ := meta["assetId"].(string)
		if node["type"] != "image" || meta["status"] != "success" || taskID == "" || (assetID == "" && archiveID == "") || seen[taskID] {
			continue
		}
		if node["id"] != scene.NodeIDs.Generation && archiveID == "" && !isSavedScreenVersion(meta) {
			continue
		}
		seen[taskID] = true
		createdAt, _ := meta["taskCompletedAt"].(string)
		if createdAt == "" {
			createdAt, _ = node["updatedAt"].(string)
		}
		summary.RecentVersions = append(summary.RecentVersions, screenLibraryVersion{TaskID: taskID, StorageKey: key, CreatedAt: createdAt})
	}
	versions := summary.RecentVersions
	sort.SliceStable(versions, func(i, j int) bool {
		left := screenVersionTime(versions[i].CreatedAt)
		right := screenVersionTime(versions[j].CreatedAt)
		if left.Equal(right) {
			return versions[i].TaskID > versions[j].TaskID
		}
		return left.After(right)
	})
	summary.VersionCount = len(versions)
	if len(versions) > 0 {
		summary.CoverKey = versions[0].StorageKey
		summary.RecentVersions = versions[:min(3, len(versions))]
		for i := range summary.RecentVersions {
			summary.RecentVersions[i].Number = len(versions) - i
		}
	}
	return summary
}

func screenVersionTime(value string) time.Time {
	layout := time.RFC3339Nano
	// 导入的项目可以只记录 ISO 日期，在 UTC 零点参与最近出图排序。
	if len(value) == len(time.DateOnly) {
		layout = time.DateOnly
	}
	stamp, _ := time.Parse(layout, value)
	return stamp
}

func isSavedScreenVersion(meta map[string]any) bool {
	if snapshot, ok := meta["screenVersionSnapshot"].(map[string]any); ok && snapshot != nil {
		return true
	}
	spec, _ := meta["generationSpec"].(map[string]any)
	options, _ := spec["options"].(map[string]any)
	mask, _ := options["outputMask"].(map[string]any)
	if mask == nil {
		mask, _ = meta["outputMask"].(map[string]any)
	}
	return mask["bindingId"] == "screen-output-mask"
}
