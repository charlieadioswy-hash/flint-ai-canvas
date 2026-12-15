package handler

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/service"
)

func TestPersonalTaskSubmissionHTTPReplayAndConflict(t *testing.T) {
	router, db := newCanvasOperationsHTTPTest(t)
	capability, err := json.Marshal(service.DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceChatCompletion), "text-test"))
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range []any{
		&model.ModelChannel{ID: "channel", Scope: model.ChannelScopeSystem, Enabled: true, Name: "测试渠道"},
		&model.ChannelModel{ID: "cm", ChannelID: "channel", ModelKey: "text-test", Capability: "text", Protocol: model.ChannelInterfaceChatCompletion, CapabilityConfigJSON: string(capability), BillingMode: "fixed_request", UnitPriceMicrocredits: 100, PriceConfigured: true, Enabled: true},
		&model.ChannelModelPriceTier{ID: "tier", ChannelModelID: "cm", SelectorKey: "{}", SelectorJSON: "{}", BillingMode: "fixed_request", UnitPriceMicrocredits: 100, PriceConfigured: true, Enabled: true},
		&model.CreditAccount{UserID: "user", AvailableMicrocredits: 10000},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	submit := func(body string, status int) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(http.MethodPost, "/api/tasks", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.AddCookie(&http.Cookie{Name: service.SessionCookieName, Value: "session.test-token"})
		out := httptest.NewRecorder()
		router.ServeHTTP(out, req)
		if out.Code != status {
			t.Fatalf("POST /api/tasks = %d, want %d: %s", out.Code, status, out.Body.String())
		}
		return out
	}
	const body = `{"type":"canvas_text","clientOperationId":"screen-chat:1","model":"text-test","prompt":"暖光","input":{"mode":"text","prompt":"暖光","config":{"channelId":"channel","model":"text-test"}}}`
	submit(body, http.StatusOK)
	submit(body, http.StatusOK)
	conflict := submit(strings.ReplaceAll(body, "暖光", "冷光"), http.StatusConflict)
	if failure := decodeFailureEnvelope(t, conflict); failure.Code != service.CodeConflict || failure.Reason != string(service.ReasonConflict) {
		t.Fatalf("conflict response = %+v", failure)
	}
	submit(`{"clientOperationId":"screen-chat:2"}`, http.StatusBadRequest)
	var count int64
	if err := db.Model(&model.BillingOrder{}).Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("billing order count = %d, error = %v", count, err)
	}
}
