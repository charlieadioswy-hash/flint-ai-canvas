import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { canvasAssetHandoffAttempt, canvasAssetHandoffIds, consumeCanvasAssetHandoff, createCanvasImageHandoff, creationCanvasProjectHandoffParams, creationHandoffImageTurns } from "../src/lib/canvas/canvas-asset-handoff";
import { generationAssetId } from "../src/lib/generation-asset-id";
import { creationHandoffTaskIds, readCreationResultAssetIds } from "../src/pages/create/creation-conversations";
import { ApiError } from "../src/services/api/request";
import { createGenerationTaskSubscriptionService, type GenerationTask } from "../src/services/api/task-center";
import { removeCreationConversationSnapshot, updateCreationConversationSnapshot } from "../src/services/creation-conversation-store";
import { projectGenerationTaskResult } from "../src/services/project-asset-sync";
import type { Asset } from "../src/stores/use-asset-store";
import type { CanvasAssistantMessage, CanvasAssistantSession } from "../src/types/canvas";
import { moduleGroupSource } from "./helpers/module-group-source";

test("Create exposes one accessible copy action beside each displayed user prompt", async () => {
    const source = await Promise.resolve(moduleGroupSource("pages/create/creation-workspace.tsx"));
    expect(source).toContain('aria-label="复制提示词"');
    expect(source).toContain('copyText(visiblePrompt, "提示词已复制")');
});

test("Create submit button does not forward the browser click event as retry context", async () => {
    const source = await Bun.file(new URL("../src/pages/create/index.tsx", import.meta.url)).text();
    expect(source).toMatch(/onSubmit:\s*\(\)\s*=>\s*\{[^}]*\bvoid submit\(\);\s*\}/);
    expect(source).not.toContain("onSubmit: submit,");
});

test("Create keeps optimistic messages when the first local task binds immediately", () => {
    const initial = [{ id: "conversation-0001", title: "新创作", updatedAt: "2026-08-14T00:00:00.000Z", messages: [] as Array<Record<string, unknown>> }];
    const optimistic = updateCreationConversationSnapshot(initial, "conversation-0001", (conversation) => ({
        ...conversation,
        messages: [
            { id: "user-0001", role: "user", content: "fixture" },
            { id: "assistant-0001", role: "assistant", content: "", status: "pending" },
        ],
    }));
    const bound = updateCreationConversationSnapshot(optimistic, "conversation-0001", (conversation) => ({
        ...conversation,
        messages: conversation.messages.map((message) => (message.id === "assistant-0001" ? { ...message, taskIds: ["backend-task-0001"] } : message)),
    }));

    expect(bound[0].messages).toHaveLength(2);
    expect(bound[0].messages[1]).toMatchObject({ id: "assistant-0001", taskIds: ["backend-task-0001"] });
});

test("Create history deletion removes only the selected conversation snapshot", () => {
    const assets = [{ id: "asset-0001", storageKey: "resource:asset-0001" }];
    const conversations = [
        { id: "conversation-0001", messages: [{ id: "message-0001", resultUrls: ["resource:asset-0001"] }] },
        { id: "conversation-0002", messages: [{ id: "message-0002", attachments: [{ storageKey: "resource:asset-0001" }] }] },
    ];

    expect(removeCreationConversationSnapshot(conversations, "conversation-0001")).toEqual([conversations[1]]);
    expect(assets).toEqual([{ id: "asset-0001", storageKey: "resource:asset-0001" }]);
});

test("Create refresh subscriptions share one durable scheduler observation without page polling", async () => {
    let queryCalls = 0;
    let waitCalls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => {
        release = resolveGate;
    });
    const running: GenerationTask = {
        id: "dreamina:create-refresh-task-0001",
        projectId: "create-project-0001",
        type: "canvas_video",
        status: "running",
        prompt: "fixture",
        attempts: 1,
        clientContext: { conversationId: "conversation-0001", messageId: "message-0001" },
        createdAt: "2026-08-13T00:00:00.000Z",
        updatedAt: "2026-08-13T00:00:00.000Z",
    };
    const service = createGenerationTaskSubscriptionService({
        async queryTask() {
            queryCalls += 1;
            return running;
        },
        async waitTask() {
            waitCalls += 1;
            await gate;
            return { ...running, status: "succeeded", updatedAt: "2026-08-13T00:01:00.000Z" };
        },
    });
    const beforeRefresh: GenerationTask[] = [];
    const afterRefresh: GenerationTask[] = [];
    const disconnect = service.subscribe([running.id], (task) => beforeRefresh.push(task));
    await Promise.resolve();
    const reconnect = service.subscribe([running.id], (task) => afterRefresh.push(task));
    disconnect();
    release();
    await new Promise((resolveTick) => setTimeout(resolveTick, 0));
    reconnect();

    expect(queryCalls).toBe(1);
    expect(waitCalls).toBe(1);
    expect(beforeRefresh[0]).toMatchObject({ id: running.id, status: "running" });
    expect(afterRefresh.at(-1)).toMatchObject({
        id: running.id,
        status: "succeeded",
        clientContext: { conversationId: "conversation-0001", messageId: "message-0001" },
    });
});

test("task subscription can reconnect after an observation failure", async () => {
    let queryCalls = 0;
    const terminal: GenerationTask = {
        id: "dreamina:reconnect-task-0001",
        projectId: "create-project-0001",
        type: "canvas_video",
        status: "succeeded",
        prompt: "fixture",
        attempts: 1,
        createdAt: "2026-08-13T00:00:00.000Z",
        updatedAt: "2026-08-13T00:01:00.000Z",
    };
    const service = createGenerationTaskSubscriptionService({
        async queryTask() {
            queryCalls += 1;
            if (queryCalls === 1) throw new Error("temporary observation failure");
            return terminal;
        },
        async waitTask() {
            throw new Error("terminal task must not enter waitTask") as never;
        },
    });
    const previousWarn = console.warn;
    console.warn = () => undefined;
    try {
        const first = service.subscribe([terminal.id], () => undefined);
        await new Promise((resolveTick) => setTimeout(resolveTick, 0));
        first();

        const observed: GenerationTask[] = [];
        const second = service.subscribe([terminal.id], (task) => observed.push(task));
        await new Promise((resolveTick) => setTimeout(resolveTick, 0));
        second();

        expect(queryCalls).toBe(2);
        expect(observed.at(-1)).toMatchObject({ id: terminal.id, status: "succeeded" });
    } finally {
        console.warn = previousWarn;
    }
});

test("Create durably correlates failures that happen before the first Runtime response", async () => {
    const source = [await Bun.file(new URL("../src/pages/create/index.tsx", import.meta.url)).text(), await Bun.file(new URL("../src/pages/create/creation-types.ts", import.meta.url)).text()].join("\n");
    expect(source).toContain("generationErrorCode?: string");
    expect(source).toContain("generationOperation?: string");
    expect(source).toContain("generationOperation: task.operation");
    expect(source).toContain("generationErrorCode: task.errorCode");
    expect(source).toContain("generationErrorCode(error)");
    expect(source).toContain("createdAt: assistantMessage.createdAt");
});

test("creation results hand off exact asset ids to one new canvas and consume the route once", async () => {
    const module = await import("../src/lib/canvas/canvas-asset-handoff").catch(() => ({}));

    expect(typeof module.creationCanvasHandoffPath).toBe("function");
    expect(typeof module.canvasAssetHandoffIds).toBe("function");
    expect(typeof module.consumeCanvasAssetHandoff).toBe("function");

    const path = module.creationCanvasHandoffPath(["asset one", "asset/two", "asset one", ""]);
    expect(path).toBe("/canvas?mode=handoff&asset=asset+one&asset=asset%2Ftwo");
    expect(module.creationCanvasHandoffPath(["asset/two"], 2)).toBeUndefined();

    const params = new URLSearchParams("mode=new&asset=asset+one&asset=asset%2Ftwo&asset=asset+one&keep=1");
    expect(module.canvasAssetHandoffIds(params)).toEqual(["asset one", "asset/two"]);
    expect(module.consumeCanvasAssetHandoff(params).toString()).toBe("keep=1");
});

test("long image handoffs resolve saved session images and keep only explicit media IDs in the route", () => {
    const imageIds = Array.from({ length: 250 }, (_, index) => `generation_${index.toString(16).padStart(64, "0")}`);
    const manifest = createCanvasImageHandoff(imageIds)!;
    const createdAt = "2026-08-11T00:00:00.000Z";
    const sessions: CanvasAssistantSession[] = [
        {
            id: "creation:linked",
            title: "创作",
            createdAt,
            updatedAt: createdAt,
            creationImageHandoff: manifest,
            messages: [
                {
                    id: "creation:linked:result",
                    text: "",
                    role: "assistant",
                    detail: { kind: "creation-handoff", sourceConversationId: "linked", sourceMessageId: "result", imageAssetIds: imageIds },
                },
            ],
        },
    ];
    const params = creationCanvasProjectHandoffParams("creation:linked", [...imageIds, "video", "reference", "video"], manifest);

    expect(params.get("mode")).toBe("handoff");
    expect(params.get("handoffImages")).toBe(manifest.digest);
    expect(params.getAll("asset")).toEqual(["video", "reference"]);
    expect(params.toString().length).toBeLessThan(160);
    expect(canvasAssetHandoffIds(params, sessions)).toEqual([...imageIds, "video", "reference"]);
    expect(canvasAssetHandoffAttempt([], params, sessions)).toMatchObject({ kind: "retry", missingAssetIds: [...imageIds, "video", "reference"] });
    expect(canvasAssetHandoffAttempt([], params, [])).toEqual({ kind: "retry", assetIds: [], payloads: [], missingAssetIds: [] });
    const staleManifest = createCanvasImageHandoff(["different-older-image", ...imageIds.slice(1)]);
    expect(canvasAssetHandoffIds(params, [{ ...sessions[0], creationImageHandoff: staleManifest }])).toEqual([]);
    expect(canvasAssetHandoffIds(params, [{ ...sessions[0], creationImageHandoff: { ...manifest, assetIds: staleManifest!.assetIds } }])).toEqual([]);
    expect(createCanvasImageHandoff([...imageIds].reverse())?.digest).toBe(manifest.digest);
    expect(consumeCanvasAssetHandoff(params).toString()).toBe("conversation=creation%3Alinked");

    const videoParams = creationCanvasProjectHandoffParams("creation:linked", ["video"]);
    expect(videoParams.has("handoffImages")).toBe(false);
    expect(canvasAssetHandoffIds(videoParams, sessions)).toEqual(["video"]);
});

test("an asset confirmed unavailable no longer blocks other resolved handoff assets", () => {
    const image: Asset = {
        id: "image-available",
        kind: "image",
        title: "image",
        tags: [],
        status: "confirmed",
        source: "生成任务",
        createdAt: "",
        updatedAt: "",
        data: { dataUrl: "/available.png", width: 1, height: 1, bytes: 1, mimeType: "image/png" },
    };
    const params = new URLSearchParams("mode=handoff&asset=image-deleted&asset=image-available");
    expect(canvasAssetHandoffAttempt([image], params)).toMatchObject({ kind: "retry", payloads: [], missingAssetIds: ["image-deleted"] });
    expect(canvasAssetHandoffAttempt([image], params, undefined, new Set(["image-deleted"]))).toMatchObject({
        kind: "ready",
        payloads: [{ assetId: image.id }],
        missingAssetIds: [],
    });
    expect(canvasAssetHandoffAttempt([], params, undefined, new Set(["image-deleted", image.id]))).toMatchObject({ kind: "ready", payloads: [], missingAssetIds: [] });
});

test("canvas handoff resolves generated image and video assets in requested order", async () => {
    const module = await import("../src/lib/canvas/canvas-asset-handoff");
    expect(typeof module.canvasAssetHandoffPayloads).toBe("function");

    const assets = [
        {
            id: "image-1",
            kind: "image" as const,
            title: "image title",
            coverUrl: "/image.png",
            tags: ["creation"],
            status: "confirmed" as const,
            source: "creation",
            createdAt: "2026-08-11T00:00:00.000Z",
            updatedAt: "2026-08-11T00:00:00.000Z",
            data: { dataUrl: "/image.png", storageKey: "resource:image", width: 1664, height: 936, bytes: 625000, mimeType: "image/png" },
        },
        {
            id: "video-1",
            kind: "video" as const,
            title: "video title",
            coverUrl: "/video.mp4",
            tags: ["creation"],
            status: "confirmed" as const,
            source: "creation",
            createdAt: "2026-08-11T00:00:00.000Z",
            updatedAt: "2026-08-11T00:00:00.000Z",
            data: { url: "/video.mp4", storageKey: "resource:video", width: 1280, height: 720, durationMs: 6000, bytes: 800000, mimeType: "video/mp4" },
        },
    ];

    expect(module.canvasAssetHandoffPayloads(assets, ["video-1", "missing", "image-1"])).toEqual({
        payloads: [
            { kind: "video", url: "/video.mp4", storageKey: "resource:video", title: "video title", width: 1280, height: 720, durationMs: 6000, bytes: 800000, mimeType: "video/mp4", assetId: "video-1" },
            { kind: "image", dataUrl: "/image.png", storageKey: "resource:image", title: "image title", assetId: "image-1" },
        ],
        missingAssetIds: ["missing"],
    });
});

test("creation result handoff selects only assets owned by that message in result order", async () => {
    const module = await import("../src/lib/canvas/canvas-asset-handoff");
    const image = (id: string, url: string, messageId: string, resultIndex: number) => ({
        id,
        kind: "image" as const,
        title: id,
        coverUrl: url,
        tags: ["creation"],
        status: "confirmed" as const,
        source: "creation",
        createdAt: "2026-08-11T00:00:00.000Z",
        updatedAt: "2026-08-11T00:00:00.000Z",
        metadata: { source: "create-generation", messageId, resultIndex },
        data: { dataUrl: url, width: 1664, height: 936, bytes: 1, mimeType: "image/png" },
    });
    const assets = [image("second", "/second.png", "message-1", 1), image("unrelated", "/unrelated.png", "message-2", 0), image("first", "/first.png", "message-1", 0)];

    expect(module.creationResultAssetIds(assets, { messageId: "message-1", taskIds: [], resultUrls: ["/first.png", "/second.png"] })).toEqual(["first", "second"]);
});

test("creation result handoff recognizes unified generation-task materializer metadata", async () => {
    const module = await import("../src/lib/canvas/canvas-asset-handoff");
    const asset = {
        id: "materialized-image",
        kind: "image" as const,
        title: "image",
        coverUrl: "/stored.png",
        tags: [],
        status: "confirmed" as const,
        source: "generation task",
        createdAt: "2026-08-14T00:00:00.000Z",
        updatedAt: "2026-08-14T00:00:00.000Z",
        metadata: { source: "generation-task", taskId: "dreamina:task-1", messageId: "message-1", outputIndex: 0 },
        data: { dataUrl: "/stored.png", width: 1024, height: 1024, bytes: 1, mimeType: "image/png" },
    };

    expect(
        module.creationResultAssetIds([asset], {
            messageId: "message-1",
            taskIds: ["dreamina:task-1"],
            resultUrls: ["/stored.png"],
        }),
    ).toEqual(["materialized-image"]);
});

test("canvas handoff consumes its route only after merged nodes are durably persisted", async () => {
    const module = await import("../src/lib/canvas/canvas-asset-handoff");
    let releasePersistence = () => {};
    const persistenceGate = new Promise<void>((resolve) => {
        releasePersistence = resolve;
    });
    let persistedNodes: Array<{ id: string }> = [];
    let settled = false;
    const pending = module
        .finalizeCanvasAssetHandoff({
            searchParams: new URLSearchParams("mode=handoff&asset=image-1&keep=1"),
            currentNodes: [{ id: "existing" }, { id: "image-1", title: "其他端先写入" }],
            createdNodes: [{ id: "image-1", title: "交接结果" }, { id: "image-2" }],
            persist: async (nodes: Array<{ id: string; title?: string }>) => {
                persistedNodes = nodes;
                await persistenceGate;
            },
        })
        .then((result: { nodes: Array<{ id: string }>; searchParams: URLSearchParams }) => {
            settled = true;
            return result;
        });

    await Promise.resolve();
    expect(settled).toBe(false);
    expect(persistedNodes.map((node) => node.id)).toEqual(["existing", "image-1", "image-2"]);
    expect(persistedNodes[1]).toMatchObject({ title: "其他端先写入" });
    releasePersistence();
    const result = await pending;
    expect(result.nodes.map((node) => node.id)).toEqual(["existing", "image-1", "image-2"]);
    expect(result.searchParams.toString()).toBe("keep=1");
});

test("canvas handoff keeps its route when durable persistence fails", async () => {
    const module = await import("../src/lib/canvas/canvas-asset-handoff");
    const searchParams = new URLSearchParams("mode=handoff&asset=image-1&keep=1");
    await expect(
        module.finalizeCanvasAssetHandoff({
            searchParams,
            currentNodes: [{ id: "existing" }],
            createdNodes: [{ id: "image-1" }],
            persist: async () => {
                throw new Error("persistence failed");
            },
        }),
    ).rejects.toThrow("persistence failed");
    expect(searchParams.toString()).toBe("mode=handoff&asset=image-1&keep=1");
});

test("canvas handoff with no available assets remains retryable", async () => {
    const module = await import("../src/lib/canvas/canvas-asset-handoff").catch(() => ({}));
    expect(typeof module.canvasAssetHandoffAttempt).toBe("function");
    expect(module.canvasAssetHandoffAttempt([], new URLSearchParams("mode=handoff&asset=missing&keep=1"))).toEqual({ kind: "retry", assetIds: ["missing"], payloads: [], missingAssetIds: ["missing"] });
});

test("canvas handoff waits until every requested asset is available before creating any node", async () => {
    const module = await import("../src/lib/canvas/canvas-asset-handoff");
    const image = {
        id: "image-1",
        kind: "image" as const,
        title: "image",
        coverUrl: "/image.png",
        tags: [],
        status: "confirmed" as const,
        source: "creation",
        createdAt: "2026-08-11T00:00:00.000Z",
        updatedAt: "2026-08-11T00:00:00.000Z",
        data: { dataUrl: "/image.png", width: 1, height: 1, bytes: 1, mimeType: "image/png" },
    };
    expect(module.canvasAssetHandoffAttempt([image], new URLSearchParams("mode=handoff&asset=image-1&asset=late-video"))).toEqual({
        kind: "retry",
        assetIds: ["image-1", "late-video"],
        payloads: [],
        missingAssetIds: ["late-video"],
    });
});

test("canvas handoff reuses nodes carrying the same asset id after a persistence retry", async () => {
    const module = await import("../src/lib/canvas/canvas-asset-handoff");
    expect(typeof module.uninsertedCanvasAssetHandoffPayloads).toBe("function");
    const payloads = [{ kind: "image" as const, dataUrl: "/image.png", title: "image", assetId: "image-1" }];
    const existingNodes = [{ id: "random-node-id", metadata: { assetId: "image-1" } }];
    expect(module.uninsertedCanvasAssetHandoffPayloads(existingNodes, payloads)).toEqual([]);
});

test("canvas handoff reuses a node after its original imported image becomes a historical version", async () => {
    const { uninsertedCanvasAssetHandoffPayloads } = await import("../src/lib/canvas/canvas-asset-handoff");
    const original = { kind: "image" as const, dataUrl: "/original.png", title: "原图", assetId: "image-original" };
    const next = { kind: "image" as const, dataUrl: "/next.png", title: "新对话图片", assetId: "image-next" };
    const nodes = [{ metadata: { assetId: "image-edited", mediaVersions: [{ media: { assetId: "image-original" } }] } }];

    expect(uninsertedCanvasAssetHandoffPayloads(nodes, [original, next])).toEqual([next]);
});

test("creation result handoff falls back by stable result order only for a complete owned asset set", async () => {
    const module = await import("../src/lib/canvas/canvas-asset-handoff");
    const image = (id: string, resultIndex: number) => ({
        id,
        kind: "image" as const,
        title: id,
        coverUrl: `/stored-${id}.png`,
        tags: ["creation"],
        status: "confirmed" as const,
        source: "creation",
        createdAt: "2026-08-11T00:00:00.000Z",
        updatedAt: "2026-08-11T00:00:00.000Z",
        metadata: { source: "create-generation", messageId: "message-1", resultIndex },
        data: { dataUrl: `/stored-${id}.png`, width: 1664, height: 936, bytes: 1, mimeType: "image/png" },
    });
    const complete = [image("second", 1), image("first", 0)];
    expect(module.creationResultAssetIds(complete, { messageId: "message-1", taskIds: [], resultUrls: ["/official-first.png", "/official-second.png"] })).toEqual(["first", "second"]);
    expect(module.creationResultAssetIds(complete.slice(0, 1), { messageId: "message-1", taskIds: [], resultUrls: ["/official-first.png", "/official-second.png"] })).toEqual([]);
});

test("creation handoff checks tasks missing from a batched message even if all visible results matched", () => {
    expect(creationHandoffTaskIds({ taskIds: ["matched", "hidden-success"], expectedResultCount: 1, matchedTaskIds: ["matched"] })).toEqual(["hidden-success"]);
    expect(creationHandoffTaskIds({ taskIds: ["matched", "missing"], expectedResultCount: 2, matchedTaskIds: ["matched"] })).toEqual(["matched", "missing"]);
});

test("creation handoff reads cloud asset IDs from successful historical tasks when the cache is empty", async () => {
    const task: GenerationTask = {
        id: "image-task",
        status: "succeeded",
        type: "image",
        prompt: "",
        attempts: 1,
        createdAt: "2026-08-11T00:00:00.000Z",
        updatedAt: "2026-08-11T00:00:00.000Z",
    };
    const tasks = new Map<string, GenerationTask>([
        [
            task.id,
            {
                ...task,
                resultJson: JSON.stringify({ mode: "image", images: [{ storageKey: "resource:first" }, { storageKey: "resource:second" }] }),
                outputs: [
                    { mediaType: "image", outputIndex: 2, materializedAssetId: "image-from-cloud" },
                    { mediaType: "image", outputIndex: 7 },
                ],
            },
        ],
        ["legacy-task", { ...task, id: "legacy-task", resultJson: JSON.stringify({ mode: "image", images: [{ storageKey: "resource:legacy" }] }) }],
        ["failed-task", { ...task, id: "failed-task", status: "failed", outputs: [{ mediaType: "image", outputIndex: 0 }] }],
    ]);
    const queryGenerationTask = async (id: string) => {
        const result = tasks.get(id);
        if (!result) throw new ApiError("任务不存在", { status: 404 });
        return result;
    };

    const result = await readCreationResultAssetIds({ queryGenerationTask, projectGenerationTaskResult }, ["missing-task", ...tasks.keys()]);
    expect([...result.entries()]).toEqual([
        ["image-task", ["image-from-cloud", generationAssetId("materialize:image-task:7")]],
        ["legacy-task", [generationAssetId("materialize:legacy-task:0")]],
    ]);
    await expect(
        readCreationResultAssetIds(
            {
                queryGenerationTask: async () => {
                    throw new ApiError("暂时不可用", { status: 503 });
                },
                projectGenerationTaskResult,
            },
            ["temporary"],
        ),
    ).rejects.toThrow("暂时不可用");
});

test("creation image turns survive a canvas reload and preserve legacy result ownership", () => {
    const createdAt = "2026-08-11T00:00:00.000Z";
    const message = (sourceConversationId: string, sourceMessageId: string, role: "user" | "assistant", detail: Record<string, unknown> = {}): CanvasAssistantMessage => ({
        id: `creation:${sourceConversationId}:${sourceMessageId}`,
        role,
        text: `提示 ${sourceMessageId}`,
        detail: { kind: "creation-handoff", sourceConversationId, sourceMessageId, createdAt, ...detail },
    });
    const session = (id: string, messages: CanvasAssistantMessage[]): CanvasAssistantSession => ({ id: `creation:${id}`, title: id, messages, createdAt, updatedAt: createdAt });
    const image = (id: string, taskId: string, outputIndex = 0): Asset => ({
        id,
        kind: "image",
        title: id,
        tags: [],
        status: "confirmed",
        source: "生成任务",
        createdAt,
        updatedAt: createdAt,
        metadata: { source: "generation-task", taskId, outputIndex },
        data: { dataUrl: "", storageKey: `resource:${id}`, width: 1, height: 1, bytes: 1, mimeType: "image/png" },
    });
    const sessions = [
        session("source", [
            message("source", "user1", "user"),
            message("source", "result1", "assistant", { imageAssetIds: ["stored", "stored", ""], attachments: [{ storageKey: "resource:upload" }] }),
            message("source", "user2", "user"),
            { id: "canvas-agent", role: "user", text: "后续画布对话" },
            message("source", "result2", "assistant", { mode: "image", taskIds: ["legacy-task"] }),
            message("source", "video", "assistant", { mode: "video", taskIds: ["video-task"] }),
            message("unrelated", "misplaced", "assistant", { imageAssetIds: ["misplaced"] }),
        ]),
        session("other", [message("other", "otherResult", "assistant", { imageAssetIds: ["otherImage"] })]),
    ];
    const assets = [image("legacy-second", "legacy-task", 1), image("legacy-first", "legacy-task"), image("unrelated", "different"), image("not-an-image-turn", "video-task")];

    const persisted = JSON.parse(JSON.stringify(sessions));
    expect(creationHandoffImageTurns(persisted, "creation:source", assets)).toEqual([
        { conversationId: "source", messageId: "result1", prompt: "提示 user1", createdAt, assetIds: ["stored"] },
        { conversationId: "source", messageId: "result2", prompt: "提示 user2", createdAt, assetIds: ["legacy-first", "legacy-second"] },
    ]);
    expect(creationHandoffImageTurns(persisted, undefined, assets).map((turn) => turn.messageId)).toEqual(["result1", "result2", "otherResult"]);
});

test("Create forwards owned result assets through one new canvas and the project persists before clearing the handoff", () => {
    const workspace = moduleGroupSource("pages/create/creation-workspace.tsx");
    const createPage = readFileSync(resolve(import.meta.dir, "../src/pages/create/index.tsx"), "utf8");
    const canvasIndex = readFileSync(resolve(import.meta.dir, "../src/pages/canvas/index.tsx"), "utf8");
    const canvasProject = moduleGroupSource("pages/canvas/project.tsx");

    expect(workspace).toContain("onContinueCanvas(resultAssetIds)");
    expect(workspace).toContain("onClick={() => onContinueCanvas()}");
    expect(workspace).toContain("画布中继续");
    expect(createPage).toContain("onContinueCanvas={() => void continueOnCanvas()}");
    expect(createPage).toContain("onContinueCanvas={(ids) => void continueOnCanvas(ids)}");
    expect(createPage).toContain("return source.messages.flatMap");
    expect(createPage).toContain("await loadAssetsForUse(ids, { allowMissing: true, refresh: true })");
    const continueCall = "continueCreationConversationOnCanvas(source, imageAssetIdsByMessage, imageHandoff)";
    expect(createPage).toContain(continueCall);
    const saved = createPage.indexOf("await saveConversationHistory(next)", createPage.indexOf(continueCall));
    expect(saved).toBeGreaterThan(-1);
    expect(saved).toBeLessThan(createPage.indexOf("navigate(workspacePath(`/canvas/${result.id}?${params.toString()}`))", saved));
    expect(canvasIndex).toContain('const handoffMode = mode === "handoff"');
    expect(canvasIndex).toContain('mode !== "new" && mode !== "recent" && mode !== "handoff"');
    expect(canvasProject).toContain('import { canvasAssetHandoffAttempt, finalizeCanvasAssetHandoff, uninsertedCanvasAssetHandoffPayloads } from "@/lib/canvas/canvas-asset-handoff"');
    expect(canvasProject).toContain('if (!projectLoaded || !assetsHydrated || searchParams.get("mode") !== "handoff") return');
    expect(canvasProject).toContain("uninsertedCanvasAssetHandoffPayloads(nodesRef.current, attempt.payloads)");
    expect(canvasProject).toContain("await flushCanvasStorePersistence()");
    expect(canvasProject.indexOf("await flushCanvasStorePersistence()")).toBeLessThan(canvasProject.indexOf("setSearchParams(finalized.searchParams"));
});

test("Create image batch retry preserves per-index lineage under one attempt group", async () => {
    const module = await import("../src/lib/canvas/canvas-project-generation");
    const createBatchRetryContexts = (
        module as {
            createGenerationBatchRetryContexts?: (taskIds: readonly string[], attemptGroupId: string) => Promise<Array<{ retryOf: string; attemptGroupId: string; clientOperationId: string }>>;
        }
    ).createGenerationBatchRetryContexts;
    expect(typeof createBatchRetryContexts).toBe("function");
    if (!createBatchRetryContexts) return;

    const oldTaskIds = ["dreamina:create-image-old-0001", "dreamina:create-image-old-0002", "dreamina:create-image-old-0003"];
    const contexts = await createBatchRetryContexts(oldTaskIds, "create-image-attempt-group-0001");

    expect(contexts.map(({ retryOf, attemptGroupId }) => ({ retryOf, attemptGroupId }))).toEqual([
        { retryOf: oldTaskIds[0], attemptGroupId: "create-image-attempt-group-0001" },
        { retryOf: oldTaskIds[1], attemptGroupId: "create-image-attempt-group-0001" },
        { retryOf: oldTaskIds[2], attemptGroupId: "create-image-attempt-group-0001" },
    ]);
    expect(new Set(contexts.map((context) => context.clientOperationId)).size).toBe(3);
});
