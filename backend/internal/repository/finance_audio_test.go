package repository

import (
	"testing"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"yingce/backend/internal/model"
)

func TestAudioBillingAmountRoundsUp(t *testing.T) {
	amount, err := audioBillingAmount(100, 3, 10_000)
	if err != nil || amount != 300 {
		t.Fatalf("audioBillingAmount() = %d, %v; want 300", amount, err)
	}
}

func TestSettleAudioPerSecondOrderUsesMeasuredDuration(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:finance-audio-settle?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.CreditAccount{}, &model.BillingOrder{}, &model.CreditLedgerEntry{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.CreditAccount{UserID: "user-audio", AvailableMicrocredits: 1_000, ReservedMicrocredits: 100}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.BillingOrder{
		ID: "audio-order", UserID: "user-audio", IdempotencyKey: "audio-task", Capability: "audio", BillingMode: "per_second",
		UnitPriceMicrocredits: 100, MultiplierBasisPoints: 10_000, Quantity: 1, AmountMicrocredits: 100,
		BillingCostSnapshot:        model.BillingCostSnapshot{CostBillingMode: "per_second", CostQuantity: 1},
		ReservedAmountMicrocredits: 100, Status: model.BillingStatusRunning,
	}).Error; err != nil {
		t.Fatal(err)
	}

	repo := &Repository{db: db}
	if err := repo.SettleBillingOrderWithAudioDuration("audio-order", "", 2_100); err != nil {
		t.Fatalf("SettleBillingOrderWithAudioDuration() error = %v", err)
	}
	var order model.BillingOrder
	if err := db.First(&order, "id = ?", "audio-order").Error; err != nil {
		t.Fatal(err)
	}
	if order.Status != model.BillingStatusSettled || order.Quantity != 3 || order.ActualAmountMicrocredits != 300 || order.RefundedAmountMicrocredits != 0 || order.CostQuantity != 3 {
		t.Fatalf("settled audio order = %#v", order)
	}
	var account model.CreditAccount
	if err := db.First(&account, "user_id = ?", "user-audio").Error; err != nil {
		t.Fatal(err)
	}
	if account.AvailableMicrocredits != 800 || account.ReservedMicrocredits != 0 {
		t.Fatalf("settled audio account = %#v; want available=800 reserved=0", account)
	}
}

func TestSettleAudioPerSecondOrderRequiresMeasuredDuration(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:finance-audio-duration-required?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.CreditAccount{}, &model.BillingOrder{}, &model.CreditLedgerEntry{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.CreditAccount{UserID: "user-audio", ReservedMicrocredits: 100}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.BillingOrder{
		ID: "audio-order", UserID: "user-audio", IdempotencyKey: "audio-task", Capability: "audio", BillingMode: "per_second",
		UnitPriceMicrocredits: 100, MultiplierBasisPoints: 10_000, Quantity: 1, AmountMicrocredits: 100,
		ReservedAmountMicrocredits: 100, Status: model.BillingStatusRunning,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := (&Repository{db: db}).SettleBillingOrderWithAudioDuration("audio-order", "", 0); err == nil {
		t.Fatal("expected missing duration to fail")
	}
}

func TestSettleAudioTokenOrderWithPerSecondCost(t *testing.T) {
	for _, tc := range []struct {
		name       string
		durationMs int64
		wantCost   int64
	}{
		{name: "measured", durationMs: 2100, wantCost: 3},
		{name: "unknown", wantCost: 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db, err := gorm.Open(sqlite.Open("file:finance-audio-token-"+tc.name+"?mode=memory&cache=shared"), &gorm.Config{})
			if err != nil {
				t.Fatal(err)
			}
			if err := db.AutoMigrate(&model.CreditAccount{}, &model.BillingOrder{}, &model.CreditLedgerEntry{}, &model.ApiCallLog{}); err != nil {
				t.Fatal(err)
			}
			order := model.BillingOrder{
				ID: "audio-order", UserID: "user-audio", IdempotencyKey: "audio-token-task", Capability: "audio", BillingMode: "token",
				OutputTokenPriceMicrocredits: 1_000_000, MultiplierBasisPoints: 10_000, Quantity: 1, AmountMicrocredits: 100,
				BillingCostSnapshot:        model.BillingCostSnapshot{CostBillingMode: "per_second", CostQuantity: 7},
				ReservedAmountMicrocredits: 100, Status: model.BillingStatusRunning,
			}
			for _, record := range []any{
				&model.CreditAccount{UserID: order.UserID, ReservedMicrocredits: 100},
				&order,
				&model.ApiCallLog{ID: "token-usage", BillingOrderID: order.ID, Status: model.ApiCallStatusSucceeded, OutputTokens: 25, UsageAvailable: true},
			} {
				if err := db.Create(record).Error; err != nil {
					t.Fatal(err)
				}
			}
			repo := New(db)
			if err := repo.SettleBillingOrderWithAudioDuration(order.ID, "", tc.durationMs); err != nil {
				t.Fatal(err)
			}
			var settled model.BillingOrder
			if err := db.First(&settled, "id = ?", order.ID).Error; err != nil {
				t.Fatal(err)
			}
			if settled.Status != model.BillingStatusSettled || settled.ActualAmountMicrocredits != 25 || settled.CostQuantity != tc.wantCost {
				t.Fatalf("token settlement must record the measured cost quantity %d: %+v", tc.wantCost, settled)
			}
		})
	}
}
