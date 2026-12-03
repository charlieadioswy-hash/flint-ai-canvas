import { expect, spyOn, test } from "bun:test";
import { defaultImageCapabilityConfig } from "../src/lib/model-capabilities";
import { runBackendGenerationTask } from "../src/services/api/generation-task";
import { apiClient, ApiError } from "../src/services/api/request";
import * as taskCenter from "../src/services/api/task-center";
import type { CreateTaskInput, GenerationTask } from "../src/services/api/task-center";
import { assessScreenRefinement, editScreenRefinement, pickScreenRefinementModels, ScreenRefinementAssessmentError, ScreenRefinementEditError, ScreenRefinementModelUnavailableError } from "../src/services/irregular-screen-refinement-task";
import { createModelChannel, defaultConfig, encodeChannelModel } from "../src/stores/use-config-store";

const text = createModelChannel({
    id: "screen-text",
    scope: "system",
    baseUrl: "https://text.example",
    apiKey: "system",
    interfaceType: "chat-completion",
    models: ["text-only", "two-images", "three-images", "six-images"],
    modelCosts: [0, 2, 3, 6].map((maxImages, index) => ({
        model: ["text-only", "two-images", "three-images", "six-images"][index],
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
                references: { promptMaxChars: 32768, maxImages, maxImageBytes: 1024 * 1024, maxVideos: 0, maxVideoBytes: 0 },
            },
        },
    })),
});
const imageProfile = defaultImageCapabilityConfig("wangsu-images", "gpt-image-2.5-flare");
const images = createModelChannel({
    id: "screen-image",
    scope: "system",
    baseUrl: "https://image.example",
    apiKey: "system",
    interfaceType: "wangsu-images",
    models: ["ratio-match", "ratio-mismatch", "gpt-image-2.5-flare", "text-to-image-only"],
    modelCosts: [
        { model: "ratio-match", width: 1280, height: 720, maxImages: 1 },
        { model: "ratio-mismatch", width: 1536, height: 1024, maxImages: 1 },
        { model: "gpt-image-2.5-flare", width: 1024, height: 1024, maxImages: 1 },
        { model: "text-to-image-only", width: 1280, height: 720, maxImages: 0 },
    ].map(({ model, width, height, maxImages }) => ({
        model,
        displayName: model,
        capability: "image",
        protocol: "wangsu-images",
        billingMode: "fixed_request",
        unitPriceMicrocredits: 1,
        capabilityConfig: {
            version: 1,
            image: {
                ...imageProfile,
                size: { parameter: "size", values: [`${width}x${height}`], default: `${width}x${height}`, allowCustom: model.startsWith("gpt-image-") },
                references: { ...imageProfile.references, maxImages },
            },
        },
    })),
});
const one = encodeChannelModel(text.id, "text-only");
const three = encodeChannelModel(text.id, "three-images");
const six = encodeChannelModel(text.id, "six-images");
const gpt = encodeChannelModel(images.id, "gpt-image-2.5-flare");
const matching = encodeChannelModel(images.id, "ratio-match");
const config = { ...defaultConfig, channels: [text, images], textModel: one };
const frame = { width: 1280, height: 720 };
const image = (name: string) => ({ storageKey: `resource:${name}`, ...frame, mimeType: "image/png" });
const review = {
    projectId: "screen-canvas",
    operationId: "review-operation",
    current: image("candidate"),
    base: image("base"),
    uv: image("uv"),
    previous: image("previous"),
    mask: image("display-mask"),
    subject: image("figure"),
    brief: "两座木雕，突出八音盒",
    previousPrompt: "Refine the material",
    round: 2,
};
const assessment = { structure: "match", content: "improve", summary: "木雕背景偏暗", editPrompt: "Brighten the carved walnut panels." };

function backendFixture(result: Record<string, unknown>) {
    const requests: CreateTaskInput[] = [];
    const run: typeof runBackendGenerationTask = (input) =>
        runBackendGenerationTask(input, {
            createId: () => {
                throw new Error("Refinement operations reuse an existing ID");
            },
            createTask: async (data) => {
                requests.push(data);
                return { id: "server-task", type: data.type, status: "queued" } as GenerationTask;
            },
            waitTask: async (taskId, options) => ({ ...options?.initialTask, id: taskId, status: "succeeded", resultJson: JSON.stringify(result) }) as GenerationTask,
        });
    return { requests, run };
}

test("picks vision only and prefers Wangsu GPT Image among models with matching reference-edit geometry", () => {
    expect(pickScreenRefinementModels(config, frame)).toEqual({
        textModel: six,
        imageModels: [
            { value: gpt, label: "gpt-image-2.5-flare" },
            { value: matching, label: "ratio-match" },
        ],
    });
    const limited = { ...config, channels: [{ ...text, models: text.models.slice(0, 3) }, images] };
    expect(pickScreenRefinementModels(limited, frame).textModel).toBe("");
    expect(pickScreenRefinementModels(config, { width: 4000, height: 1000 }).imageModels).toEqual([]);
});

test("sends ordered, durable evidence and the same operation ID when resumed", async () => {
    const { requests, run } = backendFixture({ text: "```json\n" + JSON.stringify(assessment) + "\n```" });
    const signal = new AbortController().signal;
    expect(await assessScreenRefinement(config, six, review, signal, run)).toEqual(assessment);
    await assessScreenRefinement(config, six, review, signal, run);
    expect(requests[0]).toEqual(requests[1]);
    expect(requests[0]).toMatchObject({ type: "canvas_text", operation: "text", projectId: "screen-canvas", clientOperationId: "review-operation", model: six, input: { textOptions: { stream: false } } });
    expect((requests[0].input?.referenceImages as { storageKey: string }[]).map((item) => item.storageKey)).toEqual(["resource:candidate", "resource:base", "resource:uv", "resource:previous", "resource:display-mask", "resource:figure"]);
    expect(requests[0].prompt).toContain("previous accepted target");
    expect(requests[0].prompt).toContain("两座木雕，突出八音盒");
    expect(requests[0].prompt).toContain("foreground geometry");
});

test("merges identical current and base evidence and spends available slots on the display mask", async () => {
    const { requests, run } = backendFixture({ text: JSON.stringify(assessment) });
    await assessScreenRefinement(config, three, { ...review, current: review.base, previous: undefined, round: 0 }, new AbortController().signal, run);
    expect(requests[0].input?.referenceImages).toMatchObject([{ storageKey: "resource:base" }, { storageKey: "resource:uv" }, { storageKey: "resource:display-mask" }]);
    expect(requests[0].prompt).toContain("Image 1: Current candidate and Original composition.");
});

test("never drops the distinct last accepted version to fit the evaluation model", async () => {
    const { requests, run } = backendFixture({ text: JSON.stringify(assessment) });
    const signal = new AbortController().signal;
    await expect(assessScreenRefinement(config, three, review, signal, run, async () => undefined)).rejects.toThrow("上一张通过版");
    expect(requests).toEqual([]);
    await assessScreenRefinement(config, three, { ...review, previous: review.base, round: 1 }, signal, run);
    expect(requests[0].input?.referenceImages).toHaveLength(3);
    expect(requests[0].prompt).toContain("Original composition and Previous accepted edit target");
});

test("rejects invalid assessments and refuses to run without visual evidence capacity", async () => {
    const signal = new AbortController().signal;
    const noEdit = backendFixture({ text: JSON.stringify({ structure: "match", content: "improve", summary: "缺少编辑提示词" }) });
    await expect(assessScreenRefinement(config, six, review, signal, noEdit.run)).rejects.toBeInstanceOf(ScreenRefinementAssessmentError);
    await expect(assessScreenRefinement(config, one, review, signal, noEdit.run, async () => undefined)).rejects.toEqual(new ScreenRefinementModelUnavailableError("text", "评估模型需要同时读取当前图、原图和 UV 图，以及有别于原图的上一张通过版"));
    expect(noEdit.requests).toHaveLength(1);
});

test("edits the accepted raster directly and returns the persisted raw provider result", async () => {
    const output = image("refined");
    const { requests, run } = backendFixture({ images: [output] });
    const signal = new AbortController().signal;
    const input = { projectId: review.projectId, operationId: "edit-operation", current: review.previous, editPrompt: "Brighten walnut grain and brass details.", frame: { width: 1920, height: 1080 } };
    expect(await editScreenRefinement(config, gpt, input, signal, run)).toEqual(output);
    await editScreenRefinement(config, gpt, input, signal, run);
    expect(requests[0]).toEqual(requests[1]);
    expect(requests[0]).toMatchObject({
        model: gpt,
        projectId: "screen-canvas",
        clientOperationId: "edit-operation",
        type: "canvas_image",
        input: { config: { size: "2048x1152", count: "1" }, referenceImages: [{ storageKey: "resource:previous" }] },
    });
    expect(requests[0].prompt).toContain("pixel-aligned to the input");
    expect(requests[0].prompt).toContain(input.editPrompt);
    expect(requests[0].input?.outputMask).toBeUndefined();
    expect(requests[0].input?.controlNet).toBeUndefined();
});

test("recovers the matching existing edit when model configuration changed before resuming", async () => {
    const input = { projectId: review.projectId, operationId: "edit-operation", current: review.previous, editPrompt: "Brighten the walnut.", frame };
    const signal = new AbortController().signal;
    const existing = { id: "existing", projectId: input.projectId, clientOperationId: input.operationId, type: "canvas_image", status: "running" } as GenerationTask;
    const originalAdapter = apiClient.defaults.adapter;
    let lookups = 0;
    apiClient.defaults.adapter = async (request) => {
        expect(request.method).toBe("get");
        expect(request.url).toBe("/tasks");
        expect(request.params).toEqual({ pageSize: 1, projectId: input.projectId, clientOperationId: input.operationId });
        lookups++;
        const task = lookups === 1 ? { ...existing, id: "unrelated", clientOperationId: undefined } : existing;
        return { config: request, status: 200, statusText: "", headers: {}, data: { code: 0, data: [task] } };
    };
    const result = image("existing-result");
    const wait = spyOn(taskCenter, "waitForGenerationTask").mockResolvedValue({ ...existing, status: "succeeded", resultJson: JSON.stringify({ images: [result] }) });
    const unused = backendFixture({});
    try {
        await expect(editScreenRefinement({ ...config, channels: [text] }, gpt, input, signal, unused.run)).rejects.toBeInstanceOf(ScreenRefinementModelUnavailableError);
        expect(wait).not.toHaveBeenCalled();
        expect(await editScreenRefinement({ ...config, channels: [text] }, gpt, input, signal, unused.run)).toEqual(result);
        expect(unused.requests).toEqual([]);
        expect(lookups).toBe(2);
        expect(wait).toHaveBeenCalledWith(existing.id, { signal, initialTask: existing });
    } finally {
        apiClient.defaults.adapter = originalAdapter;
        wait.mockRestore();
    }
});

test("recovers a review only on operation fingerprint conflict and leaves transport errors retryable", async () => {
    const signal = new AbortController().signal;
    let recoveryCount = 0;
    const recover = async () => {
        recoveryCount++;
        return { text: JSON.stringify(assessment) };
    };
    const conflict = async () => {
        throw new ApiError("changed replay fingerprint", { status: 409 });
    };
    expect(await assessScreenRefinement(config, six, review, signal, conflict, recover)).toEqual(assessment);
    const failedNetwork = new Error("network unavailable");
    await expect(
        assessScreenRefinement(
            config,
            six,
            review,
            signal,
            async () => {
                throw failedNetwork;
            },
            recover,
        ),
    ).rejects.toBe(failedNetwork);
    expect(recoveryCount).toBe(1);
});

test("reports incompatible edit settings as a replaceable model error, while invalid prompts and output are terminal", async () => {
    const input = { projectId: review.projectId, operationId: "edit-operation", current: review.previous, editPrompt: "Brighten the walnut.", frame };
    const signal = new AbortController().signal;
    const { requests, run } = backendFixture({ images: [{ ...frame, dataUrl: "https://image.example/unmaterialized.png" }] });
    const recover = async () => undefined;
    await expect(editScreenRefinement(config, gpt, { ...input, frame: { width: 4000, height: 1000 } }, signal, run, recover)).rejects.toEqual(new ScreenRefinementModelUnavailableError("image", "精修生图模型已不可用或当前不支持此画幅的参考图编辑"));
    await expect(editScreenRefinement(config, gpt, { ...input, editPrompt: " " }, signal, run, recover)).rejects.toBeInstanceOf(ScreenRefinementEditError);
    expect(requests).toHaveLength(0);
    await expect(editScreenRefinement(config, gpt, input, signal, run, recover)).rejects.toBeInstanceOf(ScreenRefinementEditError);
    expect(requests).toHaveLength(1);
});

test("recovers an edit's persisted media on the same backend task without resubmitting generation", async () => {
    const input = { projectId: review.projectId, operationId: "edit-operation", current: review.previous, editPrompt: "Brighten the walnut.", frame };
    const signal = new AbortController().signal;
    const failed = { id: "paid-task", projectId: input.projectId, type: "canvas_image", status: "failed", canRecoverMedia: true } as GenerationTask;
    const queued = { ...failed, status: "queued" } as GenerationTask;
    const terminal = new taskCenter.GenerationTaskTerminalError("资源保存失败", failed);
    const recover = spyOn(taskCenter, "recoverGenerationTaskMedia").mockResolvedValue(queued);
    const result = image("recovered-result");
    const wait = spyOn(taskCenter, "waitForGenerationTask").mockResolvedValue({ ...queued, status: "succeeded", resultJson: JSON.stringify({ images: [result] }) });
    let submissions = 0;
    try {
        const output = await editScreenRefinement(config, gpt, input, signal, async () => {
            submissions++;
            throw terminal;
        });
        expect(output).toEqual(result);
        expect(submissions).toBe(1);
        expect(recover).toHaveBeenCalledTimes(1);
        expect(recover).toHaveBeenCalledWith(failed.id);
        expect(wait).toHaveBeenCalledWith(failed.id, { signal, initialTask: queued });
    } finally {
        recover.mockRestore();
        wait.mockRestore();
    }
});
