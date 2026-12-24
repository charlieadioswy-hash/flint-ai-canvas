package canvas

import (
	"encoding/json"
	"fmt"
	"testing"
)

func TestScreenLibrarySummaryIncludesDeliveryStep(t *testing.T) {
	for _, step := range []int{5, 6, 7} {
		var scene screenLibraryScene
		if err := json.Unmarshal([]byte(fmt.Sprintf(`{"workflow":{"activeDraftId":"main","drafts":{"main":{"step":%d}}}}`, step)), &scene); err != nil {
			t.Fatal(err)
		}
		want := step
		if step > 6 {
			want = 0
		}
		if got := summarizeScreenScene(scene, nil).Step; got != want {
			t.Fatalf("draft step %d: got %d, want %d", step, got, want)
		}
	}
}

func TestScreenLibrarySummaryDateOnlyImportAmongFourVersions(t *testing.T) {
	var nodes []map[string]any
	for i, stamp := range []string{"2026-11-27T09:00:00Z", "2026-11-28T09:00:00Z", "2026-11-29T23:59:59Z", "2026-11-30"} {
		id := fmt.Sprint(i + 1)
		nodes = append(nodes, map[string]any{"id": id, "type": "image", "metadata": map[string]any{
			"screenVersionId": id, "status": "success", "storageKey": "resource:" + id, "taskCompletedAt": stamp,
		}})
	}
	got := summarizeScreenScene(screenLibraryScene{}, nodes)
	if got.VersionCount != 4 || len(got.RecentVersions) != 3 || got.CoverKey != "resource:4" {
		t.Fatalf("wrong cover or count for imported screen: %+v", got)
	}
	for i, want := range []string{"4", "3", "2"} {
		if v := got.RecentVersions[i]; v.TaskID != want || v.Number != 4-i {
			t.Fatalf("recent version at %d = %+v, want %s", i, v, want)
		}
	}
}

func TestScreenLibrarySummaryUsesSuccessfulTasksAndBranchDraft(t *testing.T) {
	var scene screenLibraryScene
	if err := json.Unmarshal([]byte(`{"nodeIds":{"controlImage":"uv","generation":"active"},"workflow":{"agentMode":true,"activeDraftId":"from-2","drafts":{"main":{"step":1},"from-2":{"step":4,"uv":{"storageKey":"resource:draft-uv"}}}}}`), &scene); err != nil {
		t.Fatal(err)
	}
	uv := map[string]any{"id": "uv", "type": "image", "metadata": map[string]any{"storageKey": "resource:old-uv"}}
	empty := summarizeScreenScene(scene, []map[string]any{uv})
	if !empty.AgentMode || empty.Step != 4 || empty.CoverKey != "resource:draft-uv" || empty.VersionCount != 0 || len(empty.RecentVersions) != 0 {
		t.Fatalf("empty draft summary = %+v", empty)
	}
	nodes := []map[string]any{uv}
	for _, n := range []int{1, 2, 3, 4, 2} {
		meta := map[string]any{"storageKey": fmt.Sprintf("resource:%d", n), "assetId": "asset", "status": "success", "taskId": fmt.Sprint(n), "taskCompletedAt": fmt.Sprintf("2026-12-0%dT00:00:00Z", n)}
		id := fmt.Sprintf("image-%d", n)
		switch n {
		case 1:
			id = "active"
		case 2:
			meta["generationSpec"] = map[string]any{"options": map[string]any{"outputMask": map[string]any{"bindingId": "screen-output-mask"}}}
		case 3:
			meta["outputMask"] = map[string]any{"bindingId": "screen-output-mask"}
		case 4:
			meta["screenVersionSnapshot"] = map[string]any{"prompt": "stairway"}
		}
		nodes = append(nodes, map[string]any{"id": id, "type": "image", "metadata": meta})
	}
	nodes = append(nodes, map[string]any{"id": "standalone", "type": "image", "metadata": map[string]any{"storageKey": "resource:unrelated", "assetId": "asset", "status": "success", "taskId": "unrelated"}})
	nodes = append(nodes, map[string]any{"type": "image", "metadata": map[string]any{"storageKey": "resource:old", "assetId": "asset", "status": "loading", "taskId": "5"}})
	got := summarizeScreenScene(scene, nodes)
	if got.Step != 4 || got.VersionCount != 4 || got.CoverKey != "resource:4" || len(got.RecentVersions) != 3 || got.RecentVersions[0].TaskID != "4" || got.RecentVersions[2].Number != 2 {
		t.Fatalf("summary = %+v", got)
	}
	imported := map[string]any{"id": "archive", "type": "image", "metadata": map[string]any{"storageKey": "resource:imported", "screenVersionId": "archived-task", "status": "success"}}
	if summary := summarizeScreenScene(scene, []map[string]any{imported}); summary.VersionCount != 1 || summary.RecentVersions[0].TaskID != "archived-task" {
		t.Fatalf("imported history = %+v", summary)
	}
	legacy := screenLibraryScene{}
	legacy.NodeIDs.ControlImage = "uv"
	got = summarizeScreenScene(legacy, []map[string]any{uv})
	if got.Step != 0 || got.CoverKey != "resource:old-uv" {
		t.Fatalf("legacy summary = %+v", got)
	}
}
