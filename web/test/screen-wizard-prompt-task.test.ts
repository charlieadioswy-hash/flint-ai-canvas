import { expect, mock, spyOn, test } from "bun:test";
import { optimizeScreenWizardPrompts, screenPromptOptimizationChoices, screenPromptOptimizationModel, type ScreenPromptReference } from "../src/pages/screen-creation/screen-wizard-prompt-task";
import { runBackendGenerationTask } from "../src/services/api/generation-task";
import { ApiError, apiClient } from "../src/services/api/request";
import * as taskCenter from "../src/services/api/task-center";
import type { CreateTaskInput, GenerationTask } from "../src/services/api/task-center";
import { createModelChannel, defaultConfig, encodeChannelModel } from "../src/stores/use-config-store";

const channel = createModelChannel({
    id: "text-channel",
    scope: "system",
    name: "System text models",
    baseUrl: "https://provider.example",
    apiKey: "system",
    interfaceType: "chat-completion",
    models: ["screen-plain", "screen-vision", "screen-vision-pair"],
    modelCosts: ["screen-plain", "screen-vision", "screen-vision-pair"].map((model, index) => ({
        model,
        capability: "text",
        protocol: "chat-completion",
        billingMode: "token",
        inputTokenPriceMicrocredits: 0,
        outputTokenPriceMicrocredits: 0,
        cachedTokenPriceMicrocredits: 0,
        capabilityConfig: {
            version: 1,
            text: {
                contextWindowTokens: 32768,
                maxOutputTokens: 4096,
                references: { promptMaxChars: 32768, maxImages: index, maxImageBytes: 1024 * 1024, maxVideos: 0, maxVideoBytes: 0 },
            },
        },
    })),
});
const plain = encodeChannelModel(channel.id, "screen-plain");
const vision = encodeChannelModel(channel.id, "screen-vision");
const visionPair = encodeChannelModel(channel.id, "screen-vision-pair");
const config = { ...defaultConfig, channels: [channel], textModel: plain };

test("prefers a text model that can inspect the structure and falls back to text-only inputs", () => {
    expect(screenPromptOptimizationModel(config, ["structure"])).toMatchObject({ model: vision, referenceRoles: ["structure"] });
    expect(screenPromptOptimizationModel(config, [])).toMatchObject({ model: plain, referenceRoles: [] });
    const textOnly = { ...config, channels: [{ ...channel, models: ["screen-plain"] }] };
    expect(screenPromptOptimizationModel(textOnly, ["structure"])).toMatchObject({ model: plain, referenceRoles: [] });
    expect(screenPromptOptimizationModel({ ...config, channels: [] }, ["structure"])).toBeUndefined();
});

test("requires the subject photo and uses both references when the model supports them", () => {
    const roles = ["subject", "structure"] as const;
    const choose = (maxImages: number) => screenPromptOptimizationModel({ ...config, textModel: vision, channels: [{ ...channel, models: channel.models.slice(0, maxImages + 1) }] }, roles);
    expect(choose(2)).toMatchObject({ model: visionPair, referenceRoles: ["structure", "subject"] });
    expect(choose(1)).toMatchObject({ model: vision, referenceRoles: ["subject"] });
    expect(choose(0)).toBeUndefined();
});

test("keeps the explicitly chosen text model and adapts attachments to its visual capacity", () => {
    const roles = ["structure", "subject"] as const;
    expect(screenPromptOptimizationModel(config, roles)).toEqual({ model: visionPair, referenceRoles: ["structure", "subject"] });
    expect(screenPromptOptimizationModel(config, roles, plain)).toBeUndefined();
    expect(screenPromptOptimizationModel(config, ["structure"], plain)).toEqual({ model: plain, referenceRoles: [] });
    expect(screenPromptOptimizationModel(config, roles, vision)).toEqual({ model: vision, referenceRoles: ["subject"] });
});

test("lists ready text models for optimization choices", () => {
    const unready = { ...channel, id: "unready-channel", apiKey: "" };
    const images = createModelChannel({ id: "image-channel", scope: "system", baseUrl: "https://provider.example", apiKey: "system", interfaceType: "openai-image", models: ["gpt-image-2"] });
    expect(new Set(screenPromptOptimizationChoices({ ...config, channels: [channel, unready, images] }))).toEqual(new Set([plain, vision, visionPair]));
    expect(screenPromptOptimizationChoices({ ...config, channels: [unready, images] })).toEqual([]);
});

test("requires a new selection when the chosen text model leaves the catalog", () => {
    const available = { ...config, channels: [{ ...channel, models: channel.models.filter((model) => model !== "screen-plain") }] };
    expect(screenPromptOptimizationModel(available, ["structure"], plain)).toBeUndefined();
    expect(screenPromptOptimizationModel(available, ["structure"], vision)?.model).toBe(vision);
});

test("submits the optimizer as a backend text task with the existing screen image resource", async () => {
    let submitted: CreateTaskInput | undefined;
    const response = { positive: "Two carved wooden dancers at the center of the raised pedestal.", negative: "Blur, watermarks." };
    const completed: GenerationTask = { id: "text-task", type: "canvas_text", status: "succeeded", prompt: "", attempts: 1, createdAt: "", updatedAt: "", resultJson: JSON.stringify({ text: JSON.stringify(response) }) };
    const signal = new AbortController().signal;
    const result = await optimizeScreenWizardPrompts(
        config,
        vision,
        { positive: "圆台中央双人木雕\nWood grain", negative: "模糊", structure: "mask", geometry: { width: 1280, height: 720, hasMask: true } },
        [{ role: "structure", prepare: async () => ({ storageKey: "resource:screen-mask", url: "", name: "屏幕蒙版", mimeType: "image/png", width: 1280, height: 720 }) }],
        signal,
        (options) =>
            runBackendGenerationTask(options, {
                createId: () => "optimizer-operation",
                createTask: async (input) => {
                    submitted = input;
                    return { ...completed, status: "queued" };
                },
                waitTask: async (_id, options) => {
                    expect(options?.signal).toBe(signal);
                    return completed;
                },
            }),
    );

    expect(submitted).toMatchObject({
        type: "canvas_text",
        model: vision,
        input: {
            textOptions: { stream: false },
            referenceImages: [{ storageKey: "resource:screen-mask" }],
            metadata: { source: "irregular-screen-prompt-optimize" },
        },
    });
    expect(submitted?.prompt).toContain("The mask defines the physical display silhouette");
    expect(submitted?.prompt).toContain("Wood grain");
    expect(result).toEqual(response);
});

test("attaches the line drawing and subject with distinct roles and readable fallback names", async () => {
    const references = (["subject", "structure"] as const).map((role): ScreenPromptReference => ({ role, prepare: async () => ({ storageKey: "resource:" + role, url: "", width: 1280, height: 720 }) }));
    const positive = "Two light carved wooden dancers embrace on the pedestal, cheek to cheek. The front lip overlaps the center fold.";
    const result = await optimizeScreenWizardPrompts(config, visionPair, { positive: "一对木雕舞者在圆台上", negative: "", structure: "uv", supportsNegative: false }, references, new AbortController().signal, async (options) => {
        expect(options.mode).toBe("text");
        expect(options.referenceImages?.map(({ storageKey }) => storageKey)).toEqual(["resource:structure", "resource:subject"]);
        expect(options.referenceImages?.map(({ name }) => name)).toEqual(["屏幕线稿图", "主体参考"]);
        expect(options.prompt).toContain("Image 1 is the UV projection guide");
        expect(options.prompt).toContain("Image 2 is the subject reference for this text step only");
        expect(options.prompt).toContain("Use self-contained English prose");
        return { text: JSON.stringify({ positive, negative: "" }) };
    });
    expect(result).toEqual({ positive, negative: "" });
});

test("保留风格与主体，图片名额不足时仅允许线稿降级为实测结构", async () => {
    const roles = ["style", "structure", "subject"] as const;
    expect(screenPromptOptimizationModel(config, roles, vision)).toBeUndefined();
    expect(screenPromptOptimizationModel(config, roles, visionPair)?.referenceRoles).toEqual(["subject", "style"]);
    expect(screenPromptOptimizationModel(config, ["style", "structure"], vision)?.referenceRoles).toEqual(["style"]);
    const references = (["style", "subject"] as const).map((role): ScreenPromptReference => ({ role, prepare: async () => ({ storageKey: "resource:" + role, url: "", width: 960, height: 720 }) }));
    await optimizeScreenWizardPrompts(config, visionPair, { positive: "水彩木雕", negative: "", structure: "uv" }, references, new AbortController().signal, async (options) => {
        expect(options.referenceImages?.map(({ name }) => name)).toEqual(["主体参考", "风格参考"]);
        expect(options.prompt).toContain("Image 1 is the subject reference");
        expect(options.prompt).toContain("Image 2 is the visual style reference");
        return { text: JSON.stringify({ positive: "Wood in watercolor.", negative: "" }) };
    });
});

test("resumes the original optimizer task after a lost response without preparing references again", async () => {
    const clientOperationId = "screen-prompt-resume";
    const input = { positive: "木雕舞者", negative: "", structure: "uv" as const, supportsNegative: false };
    const response = { positive: "A carved wooden dancer.", negative: "" };
    const existing: GenerationTask = { id: "text-task", clientOperationId, type: "canvas_text", status: "running", prompt: "", attempts: 1, createdAt: "", updatedAt: "" };
    const signal = new AbortController().signal;
    const prepare = mock(async () => ({ storageKey: "resource:screen-uv", url: "", width: 1280, height: 720 }));
    const references: ScreenPromptReference[] = [{ role: "structure", prepare }];
    const run = mock(async () => {
        throw new Error("response lost");
    });
    const tracking = { clientOperationId };
    await expect(optimizeScreenWizardPrompts(config, vision, input, references, signal, run, tracking)).rejects.toThrow("response lost");
    expect(prepare).toHaveBeenCalledTimes(1);
    prepare.mockRejectedValue(new Error("reference upload unavailable"));

    const originalAdapter = apiClient.defaults.adapter;
    const wait = spyOn(taskCenter, "waitForGenerationTask").mockResolvedValue({ ...existing, status: "succeeded", resultJson: JSON.stringify({ text: JSON.stringify(response) }) });
    apiClient.defaults.adapter = async (request) => {
        expect(request.method).toBe("get");
        expect(request.url).toBe("/tasks");
        expect(request.params).toEqual({ pageSize: 1, projectId: "", clientOperationId });
        return { config: request, status: 200, statusText: "OK", headers: {}, data: { code: 0, data: [existing] } };
    };
    try {
        expect(await optimizeScreenWizardPrompts({ ...config, channels: [] }, vision, input, references, signal, run, { ...tracking, resume: true })).toEqual(response);
        expect(prepare).toHaveBeenCalledTimes(1);
        expect(run).toHaveBeenCalledTimes(1);
        expect(wait).toHaveBeenCalledWith(existing.id, { signal, initialTask: existing });

        wait.mockResolvedValue({ ...existing, status: "succeeded", resultJson: "" });
        await expect(optimizeScreenWizardPrompts(config, vision, input, references, signal, run, { ...tracking, resume: true })).rejects.toThrow("后端任务没有返回结果");
        expect(prepare).toHaveBeenCalledTimes(1);
        expect(run).toHaveBeenCalledTimes(1);
    } finally {
        apiClient.defaults.adapter = originalAdapter;
        wait.mockRestore();
    }
});

test("reuses the submission ID when a resumed optimizer task has no recorded receipt", async () => {
    const clientOperationId = "screen-prompt-retry";
    const input = { positive: "木雕舞者", negative: "", structure: "uv" as const, supportsNegative: false };
    const response = { positive: "A carved wooden dancer.", negative: "" };
    const completed: GenerationTask = { id: "text-task", type: "canvas_text", status: "succeeded", prompt: "", attempts: 1, createdAt: "", updatedAt: "", resultJson: JSON.stringify({ text: JSON.stringify(response) }) };
    const prepare = mock(async () => ({ storageKey: "resource:screen-uv", url: "", width: 1280, height: 720 }));
    const references: ScreenPromptReference[] = [{ role: "structure", prepare }];
    const requests: CreateTaskInput[] = [];
    const run: typeof runBackendGenerationTask = (options) =>
        runBackendGenerationTask(options, {
            createId: () => "new-id",
            createTask: async (request) => {
                requests.push(request);
                if (requests.length === 1) throw new Error("connection lost before receipt");
                return completed;
            },
            waitTask: async () => completed,
        });
    const signal = new AbortController().signal;
    await expect(optimizeScreenWizardPrompts(config, vision, input, references, signal, run, { clientOperationId })).rejects.toThrow("connection lost before receipt");

    const originalAdapter = apiClient.defaults.adapter;
    apiClient.defaults.adapter = async (request) => {
        expect(prepare).toHaveBeenCalledTimes(1);
        return { config: request, status: 200, statusText: "OK", headers: {}, data: { code: 0, data: [] } };
    };
    try {
        expect(await optimizeScreenWizardPrompts(config, vision, input, references, signal, run, { clientOperationId, resume: true })).toEqual(response);
        expect(prepare).toHaveBeenCalledTimes(2);
        expect(requests).toHaveLength(2);
        expect(requests[0]?.clientOperationId).toBe(clientOperationId);
        expect(requests[1]).toEqual(requests[0]);
    } finally {
        apiClient.defaults.adapter = originalAdapter;
    }
});

test("keeps a succeeded submission receipt when fetching the result fails", async () => {
    const clientOperationId = "screen-prompt-result-interrupted";
    const input = { positive: "木雕舞者", negative: "", structure: "uv" as const, supportsNegative: false };
    const receipt: GenerationTask = { id: "text-task", clientOperationId, type: "canvas_text", status: "succeeded", prompt: "", attempts: 1, createdAt: "", updatedAt: "" };
    const signal = new AbortController().signal;
    const run: typeof runBackendGenerationTask = (options) =>
        runBackendGenerationTask(options, {
            createId: () => "new-id",
            createTask: async (request) => {
                expect(request.clientOperationId).toBe(clientOperationId);
                return receipt;
            },
            waitTask: async (id, waitOptions) => {
                expect(id).toBe(receipt.id);
                expect(waitOptions?.initialTask).toBe(receipt);
                throw new Error("result lookup interrupted");
            },
        });

    await expect(optimizeScreenWizardPrompts(config, plain, input, [], signal, run, { clientOperationId })).rejects.toThrow("result lookup interrupted");
});

test("a completed unusable result advances to the same retry identity for each caller", async () => {
    const input = { positive: "木雕舞者", negative: "", structure: "uv" as const, supportsNegative: false };
    const signal = new AbortController().signal;
    const tracking = { projectId: "screen", clientOperationId: "screen-prompt-invalid", resume: true, retryFailed: true };
    const completed: GenerationTask = {
        id: "text-task",
        projectId: tracking.projectId,
        clientOperationId: tracking.clientOperationId,
        type: "canvas_text",
        status: "succeeded",
        prompt: "",
        attempts: 1,
        createdAt: "",
        updatedAt: "",
        resultJson: JSON.stringify({ text: "not JSON" }),
    };
    const lookup = spyOn(taskCenter, "findGenerationTaskByClientOperation").mockImplementation(async (projectId, operationId) => {
        if (projectId === tracking.projectId && operationId === tracking.clientOperationId) return completed;
    });
    const wait = spyOn(taskCenter, "waitForGenerationTask").mockResolvedValue(completed);
    const output = { positive: "A carved wooden dancer.", negative: "" };
    const run = mock(async (_options: Parameters<typeof runBackendGenerationTask>[0]) => ({ text: JSON.stringify(output) }));
    try {
        for (let index = 0; index < 2; index++) expect(await optimizeScreenWizardPrompts(config, plain, input, [], signal, run, tracking)).toEqual(output);
        expect(run.mock.calls[0][0].clientOperationId).toBeTruthy();
        expect(run.mock.calls[0][0].clientOperationId).not.toBe(tracking.clientOperationId);
        expect(run.mock.calls[1][0].clientOperationId).toBe(run.mock.calls[0][0].clientOperationId);
        expect(run.mock.calls[0][0].projectId).toBe(tracking.projectId);
    } finally {
        lookup.mockRestore();
        wait.mockRestore();
    }
});

test("a submission conflict recovers only a text task with the exact operation and project", async () => {
    const input = { positive: "木雕舞者", negative: "", structure: "uv" as const, supportsNegative: false };
    const tracking = { projectId: "screen", clientOperationId: "screen-prompt-concurrent", resume: true, retryFailed: true };
    const output = { positive: "A carved wooden dancer.", negative: "" };
    const task: GenerationTask = { id: "text-task", projectId: tracking.projectId, clientOperationId: tracking.clientOperationId, type: "canvas_text", status: "running", prompt: "", attempts: 1, createdAt: "", updatedAt: "" };
    const conflict = new ApiError("submission conflict", { status: 409 });
    const submit = mock(async () => {
        throw conflict;
    });
    const originalAdapter = apiClient.defaults.adapter;
    const replies = [undefined, { ...task, projectId: "other-screen" }, undefined, { ...task, clientOperationId: "other-operation" }, undefined, task];
    apiClient.defaults.adapter = async (request) => {
        expect(request.params).toMatchObject({ projectId: tracking.projectId, clientOperationId: tracking.clientOperationId });
        const reply = replies.shift();
        return { config: request, status: 200, statusText: "OK", headers: {}, data: { code: 0, data: reply ? [reply] : [] } };
    };
    const wait = spyOn(taskCenter, "waitForGenerationTask").mockResolvedValue({ ...task, status: "succeeded", resultJson: JSON.stringify({ text: JSON.stringify(output) }) });
    try {
        for (let index = 0; index < 2; index++) await expect(optimizeScreenWizardPrompts(config, plain, input, [], new AbortController().signal, submit, tracking)).rejects.toBe(conflict);
        expect(wait).not.toHaveBeenCalled();
        expect(await optimizeScreenWizardPrompts(config, plain, input, [], new AbortController().signal, submit, tracking)).toEqual(output);
        expect(wait).toHaveBeenCalledTimes(1);
        expect(submit).toHaveBeenCalledTimes(3);
    } finally {
        apiClient.defaults.adapter = originalAdapter;
        wait.mockRestore();
    }
});

test("checks model limits against the complete optimizer prompt before submission", async () => {
    const run = mock(async () => ({}));
    const input = { positive: "木".repeat(32768), negative: "", structure: "uv" as const, supportsNegative: false };
    await expect(optimizeScreenWizardPrompts(config, plain, input, [], new AbortController().signal, run)).rejects.toThrow("当前文本模型提示词最多 32768 个字符");
    expect(run).not.toHaveBeenCalled();
});
