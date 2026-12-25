package app

import (
	"gorm.io/gorm"
	"strings"
	"testing"
	"yingce/backend/internal/model"
)

func setDramaTestCredits(t *testing.T, s *Service, enabled bool) {
	t.Helper()
	value := `{"creditsEnabled":false}`
	if enabled {
		value = `{"creditsEnabled":true}`
	}
	if err := s.repo.SaveSystemSetting(&model.SystemSetting{Key: featureAvailabilitySettingKey, ValueJSON: value}); err != nil {
		t.Fatal(err)
	}
}

func zeroDramaWallet(t *testing.T, db *gorm.DB, user string) {
	t.Helper()
	result := db.Model(&model.CreditAccount{}).Where("user_id = ?", user).Update("available_microcredits", 0)
	if result.Error != nil || result.RowsAffected != 1 {
		t.Fatalf("wallet setup: %v", result.Error)
	}
}

func TestDramaCreditsSwitchBatch(t *testing.T) {
	s, f, id, _ := dramaStudioFixture(t)
	seedDramaStudioBatchImagePrice(t, f)
	zeroDramaWallet(t, f.db, "usr-drama")
	casts, err := s.repo.DramaCasts(id)
	if err != nil {
		t.Fatal(err)
	}
	req := DramaStudioBatchRequest{Action: "cast_image", TargetIDs: []string{casts[0].ID, casts[1].ID}}
	for _, enabled := range []bool{true, false, true} {
		setDramaTestCredits(t, s, enabled)
		view, err := s.PreflightDramaStudioBatch("usr-drama", id, req)
		if err != nil {
			t.Fatal(err)
		}
		if enabled {
			if view.Ready || !strings.Contains(view.Items[0].Reason, "积分不足") {
				t.Fatalf("paid batch: %+v", view)
			}
		} else if !view.Ready || !view.Priced || view.AmountMicrocredits != 0 || view.Counts["ready"] != 2 {
			t.Fatalf("free batch: %+v", view)
		}
	}
}

func TestDramaCreditsSwitchCastView(t *testing.T) {
	s, db, row := castViewsFixture(t)
	zeroDramaWallet(t, db, "user")
	setDramaTestCredits(t, s, false)
	v, err := s.PreflightDramaCastView("user", "view-project", "view-cast", row.ID, DramaCastViewActionRequest{})
	if err != nil || !v.Ready || !v.Priced || v.AmountMicrocredits != 0 {
		t.Fatalf("view: %+v %v", v, err)
	}
	req := DramaCastViewActionRequest{ExpectedRevision: &v.Revision, ViewRevision: &v.ViewRevision, ConfirmationToken: v.ConfirmationToken, ClientOperationID: "free-view"}
	task, err := s.ExecuteDramaCastView("user", "view-project", "view-cast", row.ID, req)
	if err != nil {
		t.Fatal(err)
	}
	completeCastView(t, s, db, task.ID, "free-view-result")
	checkNoDramaOrder(t, s, db, task.ID)
}
func checkNoDramaOrder(t *testing.T, s *Service, db *gorm.DB, id string) {
	t.Helper()
	stored, err := s.repo.Task(id)
	if err != nil || stored.BillingOrderID != "" {
		t.Fatalf("unexpected billing order: %v", err)
	}
	var count int64
	if err := db.Model(&model.BillingOrder{}).Where("task_id = ?", id).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("billing orders %d: %v", count, err)
	}
	wallet, err := s.repo.CreditAccount("user")
	if err != nil || wallet.AvailableMicrocredits != 0 || wallet.ReservedMicrocredits != 0 {
		t.Fatalf("wallet changed: %+v %v", wallet, err)
	}
}

func TestDramaCreditsSwitchVideo(t *testing.T) {
	s, db, _ := shotMediaFixture(t)
	zeroDramaWallet(t, db, "user")
	setDramaTestCredits(t, s, false)
	v, err := s.PreflightDramaShotMedia("user", "drama-project", "real-shot", "video", DramaShotMediaActionRequest{})
	if err != nil || !v.Ready || !v.Priced || v.AmountMicrocredits != 0 {
		t.Fatalf("video: %+v %v", v, err)
	}
	req := DramaShotMediaActionRequest{ExpectedRevision: &v.Revision, BaseRevision: &v.BaseRevision, ConfirmationToken: v.ConfirmationToken, ClientOperationID: "free-video"}
	setDramaTestCredits(t, s, true)
	if _, err := s.ExecuteDramaShotMedia("user", "drama-project", "real-shot", "video", req); err == nil {
		t.Fatal("stale free quote accepted")
	}
	setDramaTestCredits(t, s, false)
	req.ClientOperationID = "free-video-new"
	task, err := s.ExecuteDramaShotMedia("user", "drama-project", "real-shot", "video", req)
	if err != nil {
		t.Fatal(err)
	}
	checkNoDramaOrder(t, s, db, task.ID)
}
