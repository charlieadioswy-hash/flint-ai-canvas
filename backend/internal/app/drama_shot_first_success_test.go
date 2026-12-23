package app

import (
	"testing"
	"yingce/backend/internal/model"
)

func TestDramaShotVideoFirstSuccessAfterFailures(t *testing.T) {
	s, db, _ := shotMediaFixture(t)
	for _, op := range []string{"upload-limited", "provider-rejected"} {
		id := submitShotVideo(t, s, op)
		if err := db.Model(&model.Task{}).Where("id = ?", id).Update("status", model.TaskStatusFailed).Error; err != nil {
			t.Fatal(err)
		}
		if view := mustShotMedia(t, s); view.CurrentTakeID != "" || view.ResourceID != "" {
			t.Fatal("failed take selected")
		}
	}
	completeShotMedia(t, s, db, submitShotVideo(t, s, "first-success"), "video-third")
	view := mustShotMedia(t, s)
	if len(view.Takes) != 3 || view.Takes[0].Version != 3 || view.CurrentTakeID != view.Takes[0].ID || view.ResourceID != "video-third" || !view.Takes[0].Current || view.PendingTakeID != "" || view.Status != model.DramaMediaReady {
		t.Fatalf("first successful take not selected: %+v", view)
	}
	completeShotMedia(t, s, db, submitShotVideo(t, s, "another-success"), "video-fourth")
	next := mustShotMedia(t, s)
	if next.CurrentTakeID != view.CurrentTakeID || next.ResourceID != view.ResourceID || len(next.Takes) != 4 || next.Takes[0].Current || !next.Takes[1].Current {
		t.Fatal("regeneration replaced the adopted version")
	}
}
