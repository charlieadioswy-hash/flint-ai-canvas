import { describe, expect, test } from "bun:test";
import { CONTENT_MODERATION_MESSAGE, generationErrorMessage, generationFailureMetadata } from "../src/lib/generation-error";
import { STORAGE_LIMIT_REASONS } from "../src/lib/workspace-storage";

test("Agent history quota explains recovery without offering file storage", () => {
    const reason = "agent_history_capacity_exceeded";
    expect(generationErrorMessage({ reason })).toContain("管理员");
    expect(generationErrorMessage({ reason })).not.toMatch(/充值|购买|素材/);
    expect(STORAGE_LIMIT_REASONS.has(reason)).toBe(false);
    expect(STORAGE_LIMIT_REASONS.has("storage_capacity_exceeded")).toBe(true);
});

describe("safe upstream error details", () => {
    const detail = "非常抱歉，生成的图片可能违反了关于裸露、色情或情色内容的防护限制。请重试或修改提示语。";
    test("drops upstream detail from the card", () => {
        const message = `模型服务拒绝了请求，请检查模型和参数；上游：${detail}`;
        expect(generationErrorMessage(new Error(message))).toBe("模型服务拒绝了请求，请检查模型和参数");
    });
    test("does not replace a safe upstream message with a generic HTTP hint", () => {
        const message = `模型服务暂时不可用（HTTP 500）；上游：${detail}`;
        expect(generationErrorMessage(message)).toBe("模型服务暂时不可用，请稍后再试。");
        expect(generationErrorMessage("模型服务暂时不可用（HTTP 500）")).toBe("模型服务暂时不可用，请稍后再试。");
    });
    test("keeps details when moderation metadata is stored", () => {
        const message = `内容审核未通过；上游：${detail}`;
        const metadata = generationFailureMetadata(message, "test prompt");
        expect(metadata.errorDetails).toBe(CONTENT_MODERATION_MESSAGE);
        expect(metadata.generationErrorCode).toBe("sensitive_words_detected");
    });
    test("gives actionable hints for known upstream failures", () => {
        expect(generationErrorMessage(`模型服务暂时不可用（HTTP 503）；上游：model_not_found request id abc`)).toContain("更换模型");
        expect(generationErrorMessage(`模型服务拒绝请求；上游：image file too large 25MB`)).toContain("压缩图片");
    });
    test("upstream marker does not bypass URL hiding", () => {
        expect(generationErrorMessage("模型服务请求失败；上游：https://private.test")).toBe("模型服务请求失败");
    });
});

describe("统一模型错误提示", () => {
    test("余额不足保留展示名，覆盖通用错误码并去除上游响应", () => {
        const safe = "「FW-6.3-Astra」模型的平台余额不足，请联系管理员为对应平台充值后再使用。";
        expect(generationErrorMessage({ reason: "provider_request_failed", message: safe })).toBe(safe);
        expect(generationErrorMessage('模型服务鉴权失败；上游：{"message":"insufficient balance","request_id":"private"}', "FW-6.3-Astra")).toBe(safe);
        expect(generationErrorMessage("HTTP 402", "CHANNEL_00001::0123456789abcdef0123456789abcdef")).toStartWith("当前模型");
    });
    test("区分账户积分、配额、限流和工具错误", () => {
        expect(generationErrorMessage("当前积分余额不足")).toBe("当前积分余额不足");
        expect(generationErrorMessage("insufficient_quota")).toContain("配额");
        expect(generationErrorMessage("rate_limit_exceeded")).toContain("请求频率已达上限");
        expect(generationErrorMessage("HTTP 429", "Kling-4.5")).toContain("「Kling-4.5」模型的请求频率已达上限");
        expect(generationErrorMessage("服务当前繁忙，请稍后重试。")).toContain("请求频率已达上限");
        expect(generationErrorMessage("HTTP 429: too many concurrent requests")).toContain("并发请求数");
        expect(generationErrorMessage("rate limit: TPM")).toContain("每分钟文本处理量");
        const rpm = generationErrorMessage("rate limit: RPM", "FW-6.3-Astra");
        expect(rpm).toContain("「FW-6.3-Astra」模型的每分钟请求数");
        expect(generationErrorMessage(rpm)).toBe(rpm);
        expect(generationErrorMessage("insufficient tool messages following")).not.toContain("余额");
        expect(generationErrorMessage('{"error":{"message":"失败，request_id: hidden sk-private123"}}')).not.toContain("private");
    });
});
