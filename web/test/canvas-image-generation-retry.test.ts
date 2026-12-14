import { expect, test } from "bun:test";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import * as generationProject from "../src/lib/canvas/canvas-project-generation";
import * as configStore from "../src/stores/use-config-store";
import { canvasNodeCanResyncTask, canvasTaskBindingStatus } from "../src/lib/canvas/canvas-task-state";
import { restoreUnsubmittedImageBatchChild } from "../src/lib/canvas/canvas-image-batch-retry";
import { defaultImageCapabilityConfig } from "../src/lib/model-capabilities";
import * as generationConsumer from "../src/services/canvas-generation-consumer";
import type { GenerationTask } from "../src/services/api/task-center";
import type { CanvasNodeData } from "../src/types/canvas";
import type { ReferenceImage } from "../src/types/image";

const entrypoint = new URL("../src/pages/canvas/use-canvas-generation-retry.ts", import.meta.url);
const build = await Bun.build({
    entrypoints: [entrypoint.pathname],
    target: "node",
    format: "cjs",
    external: ["*"],
});
if (!build.success) throw new Error(build.logs.map(String).join("\n"));
const source = await build.outputs[0].text();
const require = createRequire(entrypoint);

async function retryOriginal(
    status: GenerationTask["status"],
    options: {
        disconnect?: boolean;
        newDisconnect?: boolean;
        ackFailure?: "before" | "after";
        terminalStatus?: "failed" | "cancelled";
        unconfirmed?: "found" | "missing";
        rejectedModel?: boolean;
        layerReferences?: ReferenceImage[];
        configChanged?: boolean;
        rejectedLayer?: "with-space" | "full";
    } = {},
) {
    const imageCapability = defaultImageCapabilityConfig();
    const channel = configStore.createModelChannel({
        id: "fixture",
        name: "fixture",
        baseUrl: "https://provider.example",
        apiKey: "fixture",
        interfaceType: "openai-images",
        models: ["image-model", "no-reference-image"],
        modelCosts: [
            { model: "image-model", capability: "image", protocol: "openai-images", billingMode: "fixed_request", unitPriceMicrocredits: 1, capabilityConfig: { version: 1, image: imageCapability } },
            {
                model: "no-reference-image",
                capability: "image",
                protocol: "openai-images",
                billingMode: "fixed_request",
                unitPriceMicrocredits: 1,
                capabilityConfig: { version: 1, image: { ...imageCapability, references: { ...imageCapability.references, maxImages: 0 } } },
            },
        ],
    });
    const model = configStore.encodeChannelModel(channel.id, "image-model");
    const textChannel = configStore.createModelChannel({ id: "text-fixture", name: "text fixture", baseUrl: "https://text.example", apiKey: "fixture", models: ["deepseek-chat"] });
    const textModel = configStore.encodeChannelModel(textChannel.id, "deepseek-chat");
    const config = { ...configStore.defaultConfig, channels: [channel, textChannel], model: options.rejectedModel ? textModel : model, imageModel: options.rejectedModel ? configStore.encodeChannelModel(channel.id, "no-reference-image") : model };
    const node: CanvasNodeData = {
        id: "image",
        type: "image",
        title: "fixture",
        position: { x: 0, y: 0 },
        width: 320,
        height: 180,
        metadata: { status: "error", errorDetails: "网络异常。", taskId: "original-task", taskStatus: status, generationType: "generation", model, prompt: "fixture" },
    };
    const operationId = "canvas-image-edit:image";
    if (options.unconfirmed || options.rejectedModel) {
        node.metadata = {
            ...node.metadata,
            taskId: undefined,
            taskClientOperationId: options.unconfirmed ? operationId : undefined,
            taskStage: options.unconfirmed ? "submission_unconfirmed" : undefined,
            generationType: "edit",
            imagePromptEditSource: { nodeId: "original-image" },
            references: ["resource:source"],
            model: options.rejectedModel ? textModel : model,
            workflowProvider: options.rejectedModel ? "model" : undefined,
        };
    }
    if (options.layerReferences) {
        node.metadata = {
            ...node.metadata,
            content: options.rejectedLayer ? undefined : "/original.png",
            storageKey: options.rejectedLayer ? undefined : "resource:original-image",
            rejectedImageLayerTaskId: options.rejectedLayer ? "original-task" : undefined,
            imageLayer: { groupId: "fixture-group", outputIndex: 1, kind: "transparent" },
            imageResolution: "4k",
            imageParameters: '{"provider.outputFormat":"png"}',
            imagePromptEditSource: { nodeId: node.id, mediaVersionId: "original-version", newLayer: options.rejectedLayer ? true : undefined, referenceImages: options.layerReferences, requestFingerprint: "stored-request" },
            mediaVersions: [{ id: "original-version", number: 1, createdAt: "", source: "generate", media: { content: "/original.png", storageKey: "resource:original-image" } }],
        };
    }
    const nodesRef = { current: [node] };
    if (options.rejectedLayer) {
        const layers = Array.from({ length: options.rejectedLayer === "full" ? 32 : 1 }, (_, index) => ({ nodeId: `accepted-${index}`, x: 0, y: 0, visible: true }));
        nodesRef.current.push({ ...node, id: "fixture-group", metadata: { imageLayerGroup: { width: 320, height: 180, layers } } });
    }
    const task: GenerationTask = { id: "original-task", status, type: "canvas_image", prompt: "fixture", attempts: 1, createdAt: "", updatedAt: "", mediaStage: options.rejectedLayer ? "completed" : undefined };
    const waited: string[] = [];
    const consumed: string[] = [];
    const submitted: string[] = [];
    const replayed: { clientOperationId: string; metadata: Record<string, unknown>; config: configStore.AiConfig; referenceImages: ReferenceImage[] }[] = [];
    const persistedOperations: Array<string | undefined> = [];
    const queried: string[] = [];
    const messages: string[] = [];
    const setNodes = (value: CanvasNodeData[] | ((current: CanvasNodeData[]) => CanvasNodeData[])) => {
        nodesRef.current = typeof value === "function" ? value(nodesRef.current) : value;
    };
    const bind = (id: string, next: GenerationTask) =>
        setNodes((current) => current.map((item) => (item.id === id ? { ...item, metadata: { ...item.metadata, ...generationProject.generationTaskMetadata(next), status: canvasTaskBindingStatus(item, next) } } : item)));
    const consume = async (id: string, next: GenerationTask) => {
        consumed.push(next.id);
        setNodes((current) =>
            current.map((item) =>
                item.id === id
                    ? {
                          ...item,
                          metadata: {
                              ...item.metadata,
                              status: options.ackFailure === "before" ? "error" : "success",
                              content: options.ackFailure === "before" ? undefined : `/result/${next.id}`,
                              errorDetails: options.ackFailure ? "结果已生成，应用结果失败：Network Error" : undefined,
                          },
                      }
                    : item,
            ),
        );
        if (options.ackFailure) throw new generationConsumer.CanvasGenerationDurableAckError(new Error("Network Error"));
    };
    const api = {
        listGenerationTasks: async () => (options.unconfirmed === "found" ? [{ ...task, clientContext: { nodeId: node.id, clientOperationId: operationId } }] : []),
        queryGenerationTask: async (id: string) => {
            queried.push(id);
            return task;
        },
        waitForGenerationTask: async (id: string, waitOptions: { onTaskUpdate?: (task: GenerationTask) => void }) => {
            waited.push(id);
            if (options.disconnect) throw new Error("Network Error");
            const completed = { ...task, status: options.terminalStatus || ("succeeded" as const) };
            waitOptions.onTaskUpdate?.(completed);
            if (completed.status === "failed" || completed.status === "cancelled") throw new Error("模型任务已失败或取消");
            return completed;
        },
    };
    const module = { exports: {} as { useCanvasGenerationRetry: (options: unknown) => (node: CanvasNodeData) => Promise<void> } };
    runInNewContext(source, {
        module,
        exports: module.exports,
        console,
        Error,
        DOMException,
        AbortController,
        structuredClone,
        require(name: string) {
            if (name === "react") return { useCallback: (fn: unknown) => fn };
            if (name === "antd") return { App: { useApp: () => ({ message: { error: (text: string) => messages.push(text), warning: (text: string) => messages.push(text), info: (text: string) => messages.push(text) } }) } };
            if (name === "@/services/api/task-center") return api;
            if (name === "@/services/canvas-generation-consumer") {
                const persistCanvasImageLayerSubmission: typeof generationConsumer.persistCanvasImageLayerSubmission = async (_submission, persist) => persist();
                return { ...generationConsumer, persistCanvasImageLayerSubmission };
            }
            if (name === "@/stores/use-config-store") return { ...configStore, useEffectiveConfig: () => config, useConfigStore: (selector: (state: unknown) => unknown) => selector({ isAiConfigReady: () => true }) };
            if (name === "@/lib/canvas/canvas-project-generation")
                return {
                    ...generationProject,
                    resolveMetadataReferences: options.unconfirmed || options.rejectedModel ? async () => [{ id: "source", name: "source.png", type: "image/png", storageKey: "resource:source", dataUrl: "" }] : generationProject.resolveMetadataReferences,
                    runDurableCanvasImageEdit: async (
                        input: (typeof replayed)[number],
                        dependencies: {
                            persist: () => Promise<void>;
                            isCurrent: () => boolean;
                            onDispatch: () => void;
                            recordRequestFingerprint?: (fingerprint: string) => void;
                            bindTask: (task: GenerationTask) => void;
                            consumeTask: (task: GenerationTask) => Promise<void>;
                        },
                    ) => {
                        dependencies.recordRequestFingerprint?.(options.configChanged ? "changed-request" : "stored-request");
                        await dependencies.persist();
                        if (!dependencies.isCurrent()) throw new Error("stale image edit");
                        dependencies.onDispatch();
                        replayed.push(input);
                        if (options.newDisconnect) throw new Error("Network Error");
                        const next = { ...task, id: "replayed-task", status: "succeeded" as const, clientOperationId: input.clientOperationId };
                        dependencies.bindTask(next);
                        await dependencies.consumeTask(next);
                    },
                    runCanvasGenerationTaskToConsumer: async (input: { nodeId: string }, dependencies: { bindTask: (task: GenerationTask) => void; consumeTask: (task: GenerationTask) => Promise<void> }) => {
                        submitted.push(input.nodeId);
                        const next = { ...task, id: "new-paid-task", status: options.newDisconnect ? ("running" as const) : ("succeeded" as const) };
                        dependencies.bindTask(next);
                        if (options.newDisconnect) throw new Error("Network Error");
                        await dependencies.consumeTask(next);
                    },
                };
            return require(name.startsWith("@/") ? new URL(`../src/${name.slice(2)}`, import.meta.url).pathname : name);
        },
    });
    const retry = module.exports.useCanvasGenerationRetry({
        projectId: "fixture",
        addedSkills: [],
        assets: [],
        nodesRef,
        connectionsRef: { current: [] },
        setNodes,
        setRunningNodeId() {},
        persistImageEditSubmission: async () => {
            persistedOperations.push(nodesRef.current[0]?.metadata?.taskClientOperationId);
        },
        startGenerationRequest: () => new AbortController(),
        finishGenerationRequest() {},
        bindGenerationTask: bind,
        applyGenerationTaskResult: consume,
    });
    await retry(node);
    return { node: nodesRef.current[0], original: node, waited, consumed, submitted, queried, messages, replayed, persistedOperations, model };
}

for (const status of ["queued", "running", "succeeded"] as const) {
    test(`retrying an old erroneous ${status} image reuses the original task without another paid request`, async () => {
        const h = await retryOriginal(status);
        expect(h.queried).toEqual(["original-task"]);
        expect(h.submitted).toEqual([]);
        expect(h.consumed).toEqual(["original-task"]);
        expect(h.node.metadata).toMatchObject({ status: "success", taskId: "original-task" });
        expect(h.waited).toEqual(status === "succeeded" ? [] : ["original-task"]);
    });
}

test("unconfirmed prompt edit restores an admitted task and never resubmits it", async () => {
    const h = await retryOriginal("succeeded", { unconfirmed: "found" });
    expect(h.submitted).toEqual([]);
    expect(h.replayed).toEqual([]);
    expect(h.consumed).toEqual(["original-task"]);
});

test("unconfirmed prompt edit replays only its saved operation and preserves it if the response disconnects again", async () => {
    const h = await retryOriginal("queued", { unconfirmed: "missing", newDisconnect: true });
    expect(h.submitted).toEqual([]);
    expect(h.persistedOperations).toEqual(["canvas-image-edit:image"]);
    expect(h.replayed).toHaveLength(1);
    expect(h.replayed[0]).toMatchObject({ clientOperationId: "canvas-image-edit:image", metadata: { sourceNodeId: "original-image", edit: "text" } });
    expect(h.replayed[0].metadata.retry).toBeUndefined();
    expect(h.node.metadata).toMatchObject({ status: "error", taskStage: "submission_unconfirmed", taskClientOperationId: "canvas-image-edit:image" });
});

test("replaying a layer regeneration preserves explicit references, including an empty selection", async () => {
    const references = [
        { id: "selected-b", name: "参考图 B", type: "image/png", storageKey: "resource:selected-b", dataUrl: "" },
        { id: "selected-a", name: "参考图 A", type: "image/png", storageKey: "resource:selected-a", dataUrl: "" },
    ];
    for (const layerReferences of [[], references]) {
        const h = await retryOriginal("queued", { unconfirmed: "missing", layerReferences });
        expect(h.replayed).toHaveLength(1);
        expect(h.replayed[0]).toMatchObject({ clientOperationId: "canvas-image-edit:image", metadata: { sourceNodeId: "image", edit: "layer-regeneration" }, referenceImages: layerReferences });
        expect(h.replayed[0].referenceImages).toEqual(layerReferences);
        expect(h.replayed[0].config).toMatchObject({ imageResolution: "4k", imageParameters: '{"provider.outputFormat":"png"}' });
    }
});

test("a changed request cannot reuse the operation ID of an unconfirmed layer regeneration", async () => {
    const h = await retryOriginal("queued", { unconfirmed: "missing", layerReferences: [], configChanged: true });
    expect(h.replayed).toEqual([]);
    expect(h.node.metadata).toMatchObject({ status: "error", taskStage: "submission_unconfirmed", taskClientOperationId: "canvas-image-edit:image", imagePromptEditSource: { requestFingerprint: "stored-request" } });
    expect(h.messages[0]).toContain("原任务仍待确认");
});

test("manual retry keeps a completed layer recoverable when applying its result fails", async () => {
    for (const status of ["succeeded", "failed"] as const) {
        const h = await retryOriginal(status, { layerReferences: [], ackFailure: "before" });
        expect(h.node.metadata).toMatchObject({ status: "error", taskId: status === "succeeded" ? "original-task" : "replayed-task", resourceReloadAvailable: true });
        expect(canvasNodeCanResyncTask(h.node.metadata)).toBe(true);
    }
});

test("retrying a permanently rejected new layer submits a fresh task when capacity allows", async () => {
    const h = await retryOriginal("succeeded", { layerReferences: [], rejectedLayer: "with-space" });
    expect(h.queried).toEqual(["original-task"]);
    expect(h.messages).toEqual([]);
    expect(h.consumed).toEqual(["replayed-task"]);
    expect(h.replayed).toHaveLength(1);
    expect(h.replayed[0]).toMatchObject({ retryOf: "original-task", metadata: { edit: "layer-create" }, referenceImages: [] });
    expect(h.replayed[0].clientOperationId).toStartWith("retry:");
    expect(h.node.metadata?.rejectedImageLayerTaskId).toBeUndefined();
});

test("retry checks capacity before paying for a replacement of a rejected layer", async () => {
    const h = await retryOriginal("succeeded", { layerReferences: [], rejectedLayer: "full" });
    expect(h.queried).toEqual(["original-task"]);
    expect(h.consumed).toEqual([]);
    expect(h.replayed).toEqual([]);
    expect(h.messages[0]).toContain("容量不足");
    expect(h.node.metadata?.rejectedImageLayerTaskId).toBe("original-task");
});

test("a rejected unsubmitted prompt edit repairs its saved text model and skips an image default without reference support", async () => {
    const h = await retryOriginal("failed", { rejectedModel: true });
    expect(h.queried).toEqual([]);
    expect(h.replayed).toHaveLength(1);
    expect(h.replayed[0].config).toMatchObject({ model: h.model, imageModel: h.model });
    expect(h.node.metadata?.model).toBe(h.model);
    expect(h.persistedOperations[0]).toBe(h.replayed[0].clientOperationId);
    expect(h.replayed[0].clientOperationId).toStartWith("canvas-image-edit-retry:");
});

test("an admitted prompt edit recovers the original task even if its saved model is incompatible", async () => {
    const h = await retryOriginal("succeeded", { unconfirmed: "found", rejectedModel: true });
    expect(h.replayed).toEqual([]);
    expect(h.consumed).toEqual(["original-task"]);
    expect(h.node.metadata?.model).toBe(h.original.metadata?.model);
});

test("a repeated synchronization interruption keeps the existing task pending", async () => {
    const h = await retryOriginal("running", { disconnect: true });
    expect(h.submitted).toEqual([]);
    expect(h.node.metadata).toMatchObject({ status: "loading", taskId: "original-task", taskStatus: "running" });
    expect(h.node.metadata?.errorDetails).toContain("同步");
    expect(h.consumed).toEqual([]);
    expect(restoreUnsubmittedImageBatchChild(h.node, h.original).metadata?.status).toBe("loading");
});

for (const phase of ["before", "after"] as const) {
    test(`recovering a successful task retains its identity when durable acknowledgement fails ${phase} applying its result`, async () => {
        const h = await retryOriginal("succeeded", { ackFailure: phase });
        expect(h.submitted).toEqual([]);
        expect(h.node.metadata).toMatchObject({ status: phase === "before" ? "loading" : "success", taskId: "original-task", resourceReloadAvailable: true });
        expect(h.node.metadata?.errorDetails).toContain("结果已生成");
        if (phase === "after") expect(h.node.metadata?.content).toBe("/result/original-task");
    });
}

for (const status of ["failed", "cancelled"] as const) {
    test(`a resumed running task that becomes ${status} stays a real failure without another submission`, async () => {
        const h = await retryOriginal("running", { terminalStatus: status });
        expect(h.submitted).toEqual([]);
        expect(h.consumed).toEqual([]);
        expect(h.node.metadata).toMatchObject({ status: "error", taskStatus: status, taskId: "original-task" });
    });
}

test("a new retry whose submitted task disconnects remains pending for the same recovery path", async () => {
    const h = await retryOriginal("failed", { newDisconnect: true });
    expect(h.submitted).toEqual(["image"]);
    expect(h.node.metadata).toMatchObject({ status: "loading", taskId: "new-paid-task", taskStatus: "running" });
    expect(restoreUnsubmittedImageBatchChild(h.node, h.original).metadata?.status).toBe("loading");
});

for (const status of ["failed", "cancelled"] as const) {
    test(`confirmed ${status} tasks still permit a new generation request`, async () => {
        const h = await retryOriginal(status);
        expect(h.submitted).toEqual(["image"]);
        expect(h.consumed).toEqual(["new-paid-task"]);
    });
}
