package app

import (
	"errors"
	"strings"
	"testing"

	"yingce/backend/internal/model"
)

func TestPlatformModelNoticeAcrossTasks(t *testing.T) {
	const want = "「FW-6.3-Astra」模型的平台余额不足，请联系管理员为对应平台充值后再使用。"
	for _, kind := range []string{"canvas_text", "canvas_image", "canvas_video"} {
		for _, cause := range []error{
			providerHTTPError{StatusCode: 402, Body: "secret"},
			providerHTTPError{StatusCode: 403, Body: `{"error":{"message":"insufficient balance; request_id: private"}}`},
			providerHTTPError{StatusCode: 429, Body: `{"message":"渠道余额不足，剩余 1.25 元"}`},
			errors.New(providerPayloadErrorMessage(`{"error":{"code":"InsufficientBalance","message":"private"}}`)),
			errors.New("火山引擎账户欠费，请为该 API Key 所属账户充值并结清欠费后重试"),
		} {
			task := model.Task{Type: kind, Model: "CHANNEL_000001::other", Status: model.TaskStatusFailed}
			c := taskTerminalCoordinator{userFacingMessage: taskFailureMessage, billingModelName: func(*model.Task) string { return "FW-6.3-Astra" }}
			task.Error = c.failureMessage(&task, cause)
			agent, _ := cloudAgentModelFailure(&task)
			for _, got := range []string{taskSummaryForOutput(task).Error, taskForOutput(task).Error, agent, cloudAgentSafeMediaTaskError(&task), cloudAgentUserFailureMessage("run", errors.New(userFacingTaskFailure(&task)))} {
				if got != want {
					t.Fatalf("%s %q => %q", kind, task.Error, got)
				}
			}
		}
	}
}

func TestPlatformModelNoticePreservesLocalErrors(t *testing.T) {
	for _, raw := range []string{"当前积分余额不足", "用户余额不足", "项目预算不足", "积分不足，请先充值"} {
		if got := publicTaskMessage(raw, "test"); got != raw {
			t.Fatalf("%s => %s", raw, got)
		}
	}
	for _, raw := range []string{"HTTP 429", "insufficient tool messages following", "rate_limit_exceeded", "insufficient_quota", "HTTP 403", `{"error":{"message":"secret-trace sk-private123"}}`, "模型服务暂时不可用（HTTP 503）；上游：内部错误"} {
		got := publicTaskMessage(raw, "test")
		for _, bad := range []string{"充值", "HTTP", "secret", "private", "上游", "tool_call"} {
			if strings.Contains(got, bad) {
				t.Fatalf("%s => %s", raw, got)
			}
		}
	}
}

func TestPlatformModelNoticeRateLimit(t *testing.T) {
	for _, tc := range []struct{ body, want string }{
		{"Too many requests", "请求频率已达上限"},
		{"Rate limit reached on requests per min (RPM)", "每分钟请求数已达上限"},
		{"Rate limit reached on tokens per min (TPM)", "每分钟文本处理量已达上限"},
		{"Too many concurrent requests", "并发请求数已达上限"},
		{"insufficient balance", "平台余额不足"},
	} {
		task := model.Task{Model: "CHANNEL_1::internal", Type: "canvas_video", Status: model.TaskStatusFailed}
		c := taskTerminalCoordinator{userFacingMessage: taskFailureMessage, billingModelName: func(*model.Task) string { return "Kling-4.5" }}
		task.Error = c.failureMessage(&task, providerHTTPError{StatusCode: 429, Body: tc.body})
		agent, _ := cloudAgentModelFailure(&task)
		for _, got := range []string{taskSummaryForOutput(task).Error, agent, taskForOutput(task).Error} {
			if !strings.Contains(got, "「Kling-4.5」模型的"+tc.want) || strings.Contains(got, "繁忙") {
				t.Errorf("%s: %s", tc.body, got)
			}
		}
	}
}
