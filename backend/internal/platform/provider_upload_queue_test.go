package platform

import (
	"context"
	"errors"
	"testing"
	"time"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func TestProviderUploadQueuePacesAndHonorsLowerLimit(t *testing.T) {
	start := time.Now()
	queue := &providerUploadQueue{}
	for _, offset := range []time.Duration{0, 20 * time.Second, 40 * time.Second} {
		if delay := queue.admit(start.Add(offset), 3, 20*time.Second); delay != 0 {
			t.Fatalf("upload at %s delayed by %s", offset, delay)
		}
	}
	if delay := queue.admit(start.Add(41*time.Second), 3, 20*time.Second); delay != 19*time.Second {
		t.Fatalf("fourth upload delay = %s, want 19s", delay)
	}
	if delay := queue.admit(start.Add(41*time.Second), 2, 30*time.Second); delay != 39*time.Second {
		t.Fatalf("lowered limit must still count earlier uploads, got delay %s, want 39s", delay)
	}
	if delay := queue.admit(start.Add(80*time.Second), 2, 30*time.Second); delay != 0 {
		t.Fatalf("slot should be available when enough earlier uploads expire, got delay %s", delay)
	}
}

func TestProviderUploadQueueCancelsWaitingUpload(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.SystemSetting{}); err != nil {
		t.Fatal(err)
	}
	coordinator := NewCoordinatorWithRedis(nil, "")
	service := New(repository.New(db), coordinator, nil)
	if err := service.WaitForProviderUpload(t.Context(), ArkUploadPlatform, nil); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	if err := service.WaitForProviderUpload(ctx, ArkUploadPlatform, cancel); !errors.Is(err, context.Canceled) {
		t.Fatalf("queued upload = %v, want context.Canceled", err)
	}
	if starts := coordinator.providerUploadQueue(ArkUploadPlatform).starts; len(starts) != 1 {
		t.Fatalf("cancelled upload took a slot: %v", starts)
	}
	if err := service.WaitForProviderUpload(t.Context(), "another-provider", func() { t.Error("independent platform was queued") }); err != nil {
		t.Fatal(err)
	}
}
