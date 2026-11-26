package app

import (
	"net/http"
	"slices"
	"strings"
	"testing"

	"yingce/backend/internal/model"
)

func TestCreateDramaAssetBatchAppendsOnlyNewAssetsToSelectedEpisode(t *testing.T) {
	svc, fake, summary := newDramaExtractionSource(t, model.DramaGuideStory, model.DramaStatusPaused)
	projectID, episodeID := summary.Project.ID, summary.Episodes[0].ID
	existing := []model.DramaCast{
		{ID: "keep-scene", ProjectID: projectID, Kind: "scene", Name: " Lab ", Position: 3, Description: "已有内容", Revision: 7},
		{ID: "keep-prop", ProjectID: projectID, Kind: "prop", Name: "观察窗", Position: 8, Description: "既有道具", Revision: 5},
	}
	if err := svc.repo.CreateDramaCasts(existing); err != nil {
		t.Fatal(err)
	}
	if err := svc.repo.MergeDramaEpisodeAssets(projectID, []string{episodeID}, []string{existing[0].ID}); err != nil {
		t.Fatal(err)
	}
	before, err := svc.repo.DramaEpisode(projectID, episodeID)
	if err != nil {
		t.Fatal(err)
	}
	req := CreateDramaAssetBatchRequest{
		Kind: "scene", EpisodeID: episodeID, ExpectedRevision: &summary.Production.Revision,
		Assets: []DramaAssetBatchItem{
			{Kind: "scene", Name: "lab", Description: "不能覆盖"},
			{Kind: "scene", Name: " 观察窗 ", Description: " 室内 ", Visual: " 磨砂玻璃 "},
			{Kind: "scene", Name: "观察窗", Description: "批内重复"},
			{Kind: "scene", Name: "观察窗-A"},
		},
	}
	result, err := svc.CreateDramaAssetBatch("usr-drama", projectID, req)
	if err != nil || result != (CreateDramaAssetBatchResult{Created: 2, Skipped: 2}) {
		t.Fatalf("unexpected batch result: %+v %v", result, err)
	}
	casts, err := svc.repo.DramaCasts(projectID)
	if err != nil || len(casts) != 4 {
		t.Fatalf("expected four assets after append: %+v %v", casts, err)
	}
	byName := make(map[string]model.DramaCast, len(casts))
	for _, cast := range casts {
		byName[cast.Kind+"/"+cast.Name] = cast
	}
	preserved := byName["scene/ Lab "]
	if preserved.ID != existing[0].ID || preserved.Description != existing[0].Description || preserved.Revision != existing[0].Revision || byName["prop/观察窗"].ID != existing[1].ID {
		t.Fatalf("existing assets changed: %+v", casts)
	}
	first, second := byName["scene/观察窗"], byName["scene/观察窗-A"]
	if first.ID == "" || first.Position != 4 || first.Appearance != "磨砂玻璃" || first.Description != "室内" || first.AliasesJSON != "[]" || first.ParentID != "" || first.Revision != 1 || first.ImageStatus != "" {
		t.Fatalf("unexpected first new asset: %+v", first)
	}
	if second.ID == "" || second.Position != 5 || second.ImageStatus != model.DramaMediaDraft {
		t.Fatalf("unexpected second new asset: %+v", second)
	}
	after, err := svc.repo.DramaEpisode(projectID, episodeID)
	wantIDs := []string{existing[0].ID, first.ID, second.ID}
	if err != nil || after.Revision != before.Revision || !slices.Equal(decodeStringList(after.AssetIDsJSON), wantIDs) {
		t.Fatalf("unexpected selected-episode membership: %+v %v", after, err)
	}
	other, err := svc.repo.DramaEpisode(projectID, summary.Episodes[1].ID)
	if err != nil || other.AssetIDsJSON != "" || len(fake.requests) != 0 {
		t.Fatalf("unexpected changes outside selected episode: %+v %v", other, err)
	}
	production, err := svc.repo.DramaProduction(projectID)
	if err != nil || production.GuideStep != model.DramaGuideAssets || production.Revision != *req.ExpectedRevision+1 {
		t.Fatalf("expected one revision and a return to asset confirmation: %+v %v", production, err)
	}
	if _, err := svc.CreateDramaAssetBatch("usr-drama", projectID, req); !isAppErrorStatus(err, http.StatusConflict) {
		t.Fatalf("stale submission must return a revision conflict: %v", err)
	}
	req.ExpectedRevision = &production.Revision
	result, err = svc.CreateDramaAssetBatch("usr-drama", projectID, req)
	if err != nil || result != (CreateDramaAssetBatchResult{Skipped: 4}) {
		t.Fatalf("repeat should skip existing names: %+v %v", result, err)
	}
	repeated, err := svc.repo.DramaProduction(projectID)
	if err != nil || repeated.Revision != production.Revision {
		t.Fatalf("repeat advanced the revision: %+v %v", repeated, err)
	}
}

func TestCreateDramaAssetBatchRejectsInvalidRowsAndScope(t *testing.T) {
	svc, fake, summary := newDramaExtractionSource(t, model.DramaGuideAssets, model.DramaStatusPaused)
	projectID := summary.Project.ID
	if err := fake.db.Create(&model.DramaEpisode{ID: "foreign-episode", ProjectID: "foreign-project", Number: 1}).Error; err != nil {
		t.Fatal(err)
	}
	req := CreateDramaAssetBatchRequest{
		Kind: "prop", ExpectedRevision: &summary.Production.Revision,
		Assets: []DramaAssetBatchItem{{Kind: "prop", Name: "怀表"}, {Kind: "prop", Name: "雨伞"}},
	}
	if _, err := svc.CreateDramaAssetBatch("another-user", projectID, req); !isAppErrorStatus(err, http.StatusNotFound) {
		t.Fatalf("foreign user must be rejected: %v", err)
	}
	req.EpisodeID = "foreign-episode"
	if _, err := svc.CreateDramaAssetBatch("usr-drama", projectID, req); !isAppErrorStatus(err, http.StatusNotFound) {
		t.Fatalf("foreign episode must be rejected: %v", err)
	}
	req.EpisodeID = ""
	for _, invalid := range []DramaAssetBatchItem{
		{Name: "没有分类"},
		{Kind: "scene", Name: "楼厅"},
		{Kind: "prop", Name: " "},
		{Kind: "prop", Name: strings.Repeat("物", 61)},
		{Kind: "prop", Name: "长柄伞", Visual: strings.Repeat("红", 1001)},
	} {
		req.Assets[1] = invalid
		if _, err := svc.CreateDramaAssetBatch("usr-drama", projectID, req); !isAppErrorStatus(err, http.StatusBadRequest) {
			t.Fatalf("invalid batch must be rejected: %v", err)
		}
	}
	casts, err := svc.repo.DramaCasts(projectID)
	if err != nil || len(casts) != 0 {
		t.Fatalf("invalid batch persisted assets: %+v %v", casts, err)
	}
}
