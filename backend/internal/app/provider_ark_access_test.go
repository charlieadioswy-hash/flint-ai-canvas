package app

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"yingce/backend/internal/model"
)

func TestArkOverdueImage(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusForbidden)
		fmt.Fprint(w, `{"error":{"code":"AccountOverdueError","message":"The request failed because your account has an overdue balance. Request id: private-id"}}`)
	}))
	defer server.Close()
	ctx := withProtocolRegistry(context.Background(), loadOfficialFallbackRegistry())
	_, err := runImageTask(ctx, canvasGenerationInput{
		Mode: "image", Prompt: "A gray circle",
		Config: providerConfig{InterfaceType: "volcengine-ark-image", BaseURL: server.URL + "/api/v3", APIKey: "test-only", Model: "doubao-seedream-5-5-261028", Size: "2048x2048", Count: "1"},
	})
	if got := providerUserFacingErrorMessage(err); !strings.Contains(got, "火山引擎账户欠费") || strings.Contains(got, "private-id") {
		t.Fatalf("unexpected image test message: %s (%v)", got, err)
	}
}

func TestArkAccessMessages(t *testing.T) {
	for _, tc := range []struct {
		protocol, code, want string
		status               int
	}{
		{"volcengine-ark-image", "AccountOverdueError", "火山引擎账户欠费", 403},
		{"volcengine-ark-video", "AccountOverdueError", "火山引擎账户欠费", 403},
		{"volcengine-ark-image", "InvalidApiKey", "身份验证失败", 401},
		{"volcengine-ark-video", "AccessDenied", "调用权限", 403},
		{"volcengine-ark-image", "Unknown", "模型服务鉴权失败", 403},
		{"other", "AccountOverdueError", "模型服务鉴权失败", 403},
		{"volcengine-ark-image", "AccountOverdueError", "暂时不可用", 503},
	} {
		raw := fmt.Sprintf(`{"error":{"code":%q,"message":"AccountOverdueError: overdue balance. Request id: private-id"}}`, tc.code)
		err := providerHTTPError{StatusCode: tc.status, ProtocolID: tc.protocol, Body: raw}
		got := providerUserFacingErrorMessage(fmt.Errorf("test: %w", err))
		if !strings.Contains(got, tc.want) || strings.Contains(got, "private-id") {
			t.Errorf("%s %s: %s", tc.protocol, tc.code, got)
		}
	}
}

func TestArkOverdueLogSummary(t *testing.T) {
	raw := []byte(`{"error":{"code":"AccountOverdueError","message":"The request failed because your account has an overdue balance. Request id: private-id"}}`)
	row := model.ApiCallLog{Status: model.ApiCallStatusFailed, StatusCode: http.StatusForbidden, Error: "模型服务鉴权失败"}
	row.ProtocolProviderID = "volcengine-ark-image"
	(&Service{}).enrichAPICallLogFailureSummary(&row, raw)
	if !strings.Contains(row.Error, "欠费") || strings.Contains(row.Error, "鉴权失败") || strings.Contains(row.Error, "private-id") {
		t.Fatal(row.Error)
	}
}
