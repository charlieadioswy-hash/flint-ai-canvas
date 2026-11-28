import { expect, test } from "bun:test";

type Scenario =
    | "image-cleanup"
    | "scope-cleanup-switch"
    | "scope-cleanup-late-canvas-reference"
    | "video-commit-race"
    | "audio-commit-race"
    | "canvas-batch-commit-race"
    | "canvas-layer-ordinary-rebase"
    | "canvas-layer-attachment-rebase"
    | "canvas-layer-attachment-without-editor"
    | "canvas-multi-output"
    | "canvas-copy-generation"
    | "canvas-version-commit-race"
    | "http-registered-generation"
    | "http-generation-mismatch"
    | "http-creation-generation"
    | "http-creation-generation-mismatch"
    | "http-creation-generation-missing"
    | "http-generation-missing"
    | "canvas-mask-batch"
    | "canvas-asset-preparation"
    | "canvas-reentry-observation"
    | "canvas-video-reentry";

test("普通保存发布跨页图层合并并保留编辑，已删除的付费图层不会被迟到结果复活", async () => {
    type Node = import("../../src/types/canvas").CanvasNodeData;
    type Summary = { layers: string[]; nodes: Node[] };
    const result = await runScenario<{ editedDuringSave: boolean; live: Summary; editor: Summary; savedAgain: Summary; rejection: string; savedAfterResult: Summary; tombstone: number; refusal: string; rejectedNode: Node }>("canvas-layer-ordinary-rebase");
    expect(result.editedDuringSave).toBe(true);
    for (const snapshot of [result.live, result.editor, result.savedAgain]) {
        expect(snapshot.layers).toEqual(["a", "b", "c", "durable"]);
        expect(snapshot.nodes.find(({ id }) => id === "a")?.title).toBe("写入期间改名");
        const overflow = snapshot.nodes.find(({ id }) => id === "local");
        expect(overflow?.metadata?.content).toBe("/local.png");
        expect(overflow?.metadata?.batchRootId).toBeUndefined();
    }
    expect(result.editor.nodes.find(({ id }) => id === "b")?.title).toBe("编辑器尚未提交的改名");
    expect(result.rejection).toContain("图层已删除");
    expect(result.savedAfterResult.layers).toEqual(["a", "b", "c"]);
    expect(result.savedAfterResult.nodes.some(({ id }) => id === "paid")).toBe(false);
    expect(result.tombstone).toBeGreaterThan(0);
    expect(result.refusal).toContain("图层任务已拒收");
    expect(result.rejectedNode.metadata).toMatchObject({ status: "error", rejectedImageLayerTaskId: "task" });
    expect(result.rejectedNode.metadata?.storageKey).toBeUndefined();
});

test("已生成图层使用另一标签页释放的空位，回填后保存也不会复活已删除图层", async () => {
    type Project = import("../../src/stores/canvas/use-canvas-store").CanvasProject;
    type Snapshot = Pick<Project, "nodes" | "connections">;
    for (const scenario of ["canvas-layer-attachment-rebase", "canvas-layer-attachment-without-editor"] as const) {
        const { edited, live, published, restored } = await runScenario<{ edited: boolean; live: Snapshot; published: Project; restored: Project }>(scenario);
        expect(edited).toBe(true);
        for (const project of [published, restored]) {
            expect(project.title).toBe("回填期间改画布名称");
            expect(project.chatSessions.map(({ id }) => id)).toEqual(["new-chat"]);
            expect(project.activeChatId).toBe("new-chat");
            expect(project.viewport).toEqual({ x: 20, y: 30, scale: 1 });
        }
        for (const { nodes, connections } of [live, restored]) {
            const layers = nodes.find(({ id }) => id === "group")?.metadata?.imageLayerGroup?.layers;
            expect(layers?.map(({ nodeId }) => nodeId)).toEqual(["a", "b", "c", "generated"]);
            expect(layers?.find(({ nodeId }) => nodeId === "b")).toMatchObject({ x: 27, scale: 1.5 });
            expect(nodes.find(({ id }) => id === "removed")).toBeUndefined();
            expect(nodes.find(({ id }) => id === "a")?.title).toBe("回填期间改名");
            expect(nodes.find(({ id }) => id === "generated")?.metadata).toMatchObject({ status: "success", storageKey: "resource:generated", assetId: "generated-asset" });
            const saved = ["image-layer:a", "image-layer:b", "image-layer:c", "image-layer:generated"];
            expect(connections.map(({ id }) => id)).toEqual(scenario === "canvas-layer-attachment-rebase" ? [...saved, "new-edge"] : saved);
        }
    }
});

test("视频退出后重进可恢复已完成结果，并保留保存期间的新节点和编辑", async () => {
    type Node = import("../../src/types/canvas").CanvasNodeData;
    const result = await runScenario<{ live: Node[]; restored: Node[] }>("canvas-video-reentry");
    for (const nodes of [result.live, result.restored]) {
        const node = nodes.find((item) => item.id === "node-0")!;
        expect(node.metadata).toMatchObject({ status: "success", taskStatus: "succeeded", assetId: "asset-0", storageKey: "resource:image-0" });
        expect(node.metadata?.errorDetails).toBeUndefined();
        expect(node.metadata?.resourceReloadAvailable).not.toBe(true);
        expect(node.title).toBe("用户改名");
        expect(node.position).toEqual({ x: 700, y: 500 });
        expect(nodes.some((item) => item.id === "new-during-save")).toBe(true);
    }
});

test("重新进入画布后的加载状态不阻止同一已完成任务恢复结果", async () => {
    type Node = import("../../src/types/canvas").CanvasNodeData;
    const result = await runScenario<{ live: Node[]; restored: Node[] }>("canvas-reentry-observation");
    for (const nodes of [result.live, result.restored]) {
        const node = nodes.find((item) => item.id === "node-0")!;
        expect(node.metadata).toMatchObject({ status: "success", taskId: "task-0", taskStatus: "succeeded", assetId: "asset-0", storageKey: "resource:image-0" });
        expect(node.metadata?.errorDetails).toBeUndefined();
        expect(node.metadata?.resourceReloadAvailable).not.toBe(true);
        expect(node.position).toEqual({ x: 700, y: 500 });
        expect(nodes.some((item) => item.id === "new-during-save")).toBe(true);
    }
});

test("HTTP 创作消息复用已登记图片并持久化，并发重放不新建素材或生成任务", async () => {
    type Message = import("../../src/pages/create/creation-types").CreationMessage;
    const result = await runScenario<{ rejection: string; applied: number; message: Message; restored: Array<{ title: string; messages: Message[] }>; assets: unknown[]; requests: string[] }>("http-creation-generation");
    expect(result.rejection).toBe("");
    expect(result.applied).toBe(1);
    expect(result.message).toMatchObject({ status: "done", resultStorageKeys: ["resource:http-image"], generationEffectKeys: ["attach-message:task-http-recovery:http-message:0"] });
    expect(result.message.error).toBeUndefined();
    expect(result.restored[0]).toMatchObject({ title: "保留标题", messages: [{ status: "done", resultStorageKeys: ["resource:http-image"], generationEffectKeys: ["attach-message:task-http-recovery:http-message:0"] }] });
    expect(result.restored[0]?.messages[0]?.resultUrls).toBeUndefined();
    expect(result.assets).toHaveLength(1);
    expect(result.requests.some((request) => request.startsWith("put:") || request.startsWith("patch:") || request.includes("/tasks"))).toBe(false);
});

test("HTTP 创作回填拒绝不匹配或未登记的素材，不能无锁创建或完成消息", async () => {
    for (const variant of ["mismatch", "missing"] as const) {
        const result = await runScenario<{ rejection: string; applied: number; message: { status: string }; requests: string[] }>(`http-creation-generation-${variant}`);
        expect(result.rejection).toContain(variant === "mismatch" ? "生成素材与任务资源不一致" : "跨标签存储锁");
        expect(result.applied).toBe(0);
        expect(result.message.status).toBe("error");
        expect(result.requests.some((request) => request.startsWith("put:") || request.startsWith("patch:") || request.includes("/tasks"))).toBe(false);
    }
});

test("内网 HTTP 从原任务恢复已登记图片，缺少 Web Lock 和 Web Crypto 仍复用素材并保存", async () => {
    type Node = import("../../src/types/canvas").CanvasNodeData;
    type Asset = import("../../src/stores/use-asset-store").Asset;
    const result = await runScenario<{ needsRecovery: boolean; applied: number; materializedId: string; projectedId: string; saved: Node; restored: Node; replayed: Node; assets: Asset[]; requests: string[] }>("http-registered-generation");
    const assetId = "generation_e8a36a9adf905e4dfd72cd164c1f5b412e6464d00dc490e3d988121db742e6e4";
    expect(result.needsRecovery).toBe(true);
    expect(result.applied).toBe(1);
    expect(result.materializedId).toBe(assetId);
    expect(result.projectedId).toBe(assetId);
    for (const node of [result.saved, result.restored, result.replayed])
        expect(node).toMatchObject({ id: "front", title: "用户改名", position: { x: 700, y: 100 }, metadata: { assetId, storageKey: "resource:http-image", status: "success", taskId: "task-http-recovery" } });
    expect(result.assets).toHaveLength(1);
    expect(result.assets[0]).toMatchObject({ id: assetId, title: "用户已修改标题", tags: ["精选"] });
    expect(result.requests.filter((request) => request.startsWith("put:/assets/"))).toEqual([]);
    expect(result.requests.some((request) => request.startsWith("patch:/canvas-projects/") && request.endsWith("/operations"))).toBe(true);
    expect(result.requests.some((request) => request.startsWith("put:/canvas-projects/"))).toBe(false);
    expect(result.requests.some((request) => request.includes("/tasks"))).toBe(false);
});

test("HTTP 恢复拒绝资源不匹配的登记身份，缺失素材也不能绕过跨页互斥新建", async () => {
    const mismatch = await runScenario<{ rejection: string; boundAssetId?: string; requests: string[] }>("http-generation-mismatch");
    expect(mismatch.rejection).toContain("生成素材与任务资源不一致");
    expect(mismatch.boundAssetId).toBeUndefined();
    const missing = await runScenario<{ rejection: string; boundAssetId?: string; requests: string[] }>("http-generation-missing");
    expect(missing.rejection).toContain("跨标签存储锁");
    expect(missing.boundAssetId).toBeUndefined();
    for (const result of [mismatch, missing]) expect(result.requests.some((request) => request.startsWith("put:") || request.startsWith("patch:") || request.includes("/tasks"))).toBe(false);
});

test("局部重绘并发完成时根节点复用主图资源和素材，重载后保持完整绑定", async () => {
    type Node = import("../../src/types/canvas").CanvasNodeData;
    const result = await runScenario<{ live: Node[]; restored: Node[] }>("canvas-mask-batch");
    for (const nodes of [result.live, result.restored]) {
        const root = nodes.find((node) => node.id === "mask-root")!;
        const primary = nodes.find((node) => node.id === root.metadata?.primaryImageId)!;
        expect(root.metadata).toMatchObject({ status: "success", assetId: primary.metadata!.assetId, storageKey: primary.metadata!.storageKey, batchFailedCount: 3 });
        expect(root.position).toEqual({ x: -400, y: 0 });
        expect(root.width).toBe(primary.width);
        expect(root.height).toBe(primary.height);
        expect(root.width / root.height).toBeCloseTo(640 / 360);
        expect(nodes.find((node) => node.id === "node-1")?.position).toEqual({ x: 400, y: 0 });
        expect(nodes.find((node) => node.id === "node-0")).toMatchObject({ title: "用户改名", position: { x: 700, y: 500 }, metadata: { assetId: "asset-0" } });
        expect(nodes.find((node) => node.id === "node-1")?.metadata?.assetId).toBe("asset-1");
    }
});

test("派生结果等待素材持久化且不提前发布，原始结果缺绑定及取消均阻止交付", async () => {
    type Node = import("../../src/types/canvas").CanvasNodeData;
    const result = await runScenario<{
        resolvedBeforePersistence: boolean;
        nodesBeforePersistence: Node[];
        prepared: Node;
        persisted: string;
        countBeforeReuse: number;
        countAfterReuse: number;
        reusedSameNode: boolean;
        missingBindingError: boolean;
        aborted: boolean;
        finalAssetCount: number;
    }>("canvas-asset-preparation");
    expect(result.resolvedBeforePersistence).toBe(false);
    expect(result.nodesBeforePersistence[0].metadata).toEqual({ status: "loading" });
    expect(result.prepared.metadata?.assetId).toBeTruthy();
    expect(result.persisted).toContain(result.prepared.metadata!.assetId!);
    expect(result.persisted).toContain("resource:derived");
    expect(result.reusedSameNode).toBe(true);
    expect(result.countBeforeReuse).toBe(1);
    expect(result.countAfterReuse).toBe(1);
    expect(result.finalAssetCount).toBe(1);
    expect(result.missingBindingError).toBe(true);
    expect(result.aborted).toBe(true);
});

test("一次任务四图经真实消费链路堆叠并保存，刷新和重放保留四个独立资源", async () => {
    type Node = import("../../src/types/canvas").CanvasNodeData;
    const result = await runScenario<{ edited: boolean; live: Node[]; restored: Node[]; replayed: Node[] }>("canvas-multi-output");
    expect(result.edited).toBe(true);
    for (const nodes of [result.live, result.restored, result.replayed]) {
        expect(nodes).toHaveLength(9);
        const root = nodes.find((node) => node.id === "node-0")!;
        expect(root).toMatchObject({ title: "用户改名", position: { x: 700, y: 500 }, metadata: { isBatchRoot: true, imageBatchExpanded: false, generationOutputCount: 4, assetId: "asset-0" } });
        expect(root.metadata?.batchChildIds).toHaveLength(4);
        const children = nodes.filter((node) => node.metadata?.batchRootId === root.id);
        expect(children).toHaveLength(4);
        expect(children.map((node) => node.metadata?.storageKey)).toEqual([0, 1, 2, 3].map((index) => `resource:image-${index}`));
        expect(children.map((node) => node.metadata?.assetId)).toEqual([0, 1, 2, 3].map((index) => `asset-${index}`));
        expect(children.map((node) => node.metadata?.naturalWidth)).toEqual([640, 641, 642, 643]);
        expect(nodes.filter((node) => node.metadata?.status === "error")).toHaveLength(3);
    }
});
type ScenarioResponse<T> = { ok: true; result: T } | { ok: false; error: string };

test("已生成图片的副本在普通保存和新生成结果持久化后仍保留，原节点不受影响", async () => {
    type Node = import("../../src/types/canvas").CanvasNodeData;
    const result = await runScenario<{ beforeGeneration: Node[]; restored: Node[] }>("canvas-copy-generation");
    expect(result.beforeGeneration.map((node) => node.id)).toEqual(["source", "copy"]);
    expect(result.beforeGeneration.find((node) => node.id === "copy")?.metadata?.generationEffectKeys).toBeUndefined();
    expect(result.restored.map((node) => node.id)).toEqual(["source", "copy"]);
    expect(result.restored.find((node) => node.id === "source")?.metadata).toMatchObject({ content: "original-image", generationEffectKeys: ["attach-node:old-task:source:0"] });
    expect(result.restored.find((node) => node.id === "copy")?.metadata).toMatchObject({ content: "new-image", status: "success", generationEffectKeys: ["attach-node:new-task:copy:0"] });
    expect(result.restored.find((node) => node.id === "copy")).toMatchObject({ title: "Latest user title", position: { x: 700, y: 500 } });
});

test("并发图片版本持久化只产生一个主版本，已删除源图不复活，重复回填保留手动主版本", async () => {
    type Node = import("../../src/types/canvas").CanvasNodeData;
    const result = await runScenario<{ restored: Node[]; replayed: Node[] }>("canvas-version-commit-race");
    expect(result.restored.map((node) => node.id)).toEqual(["first", "second"]);
    expect(result.restored.map((node) => node.metadata?.content)).toEqual(["/first.png", "/second.png"]);
    expect(result.restored.filter((node) => node.metadata?.versionPrimary).map((node) => node.id)).toEqual(["second"]);
    expect(result.replayed.filter((node) => node.metadata?.versionPrimary).map((node) => node.id)).toEqual(["first"]);
});

test("并发生成结果经真实持久化消费链路及重新读取后保留成功、失败和用户编辑", async () => {
    type Node = import("../../src/types/canvas").CanvasNodeData;
    const result = await runScenario<{ edited: boolean; live: Node[]; restored: Node[] }>("canvas-batch-commit-race");
    expect(result.edited).toBe(true);
    for (const nodes of [result.live, result.restored]) {
        expect(nodes).toHaveLength(6);
        expect(nodes.filter((node) => node.metadata?.status === "success")).toHaveLength(2);
        expect(nodes.filter((node) => node.metadata?.status === "error")).toHaveLength(3);
        expect(nodes.find((node) => node.id === "node-0")).toMatchObject({ title: "用户改名", position: { x: 700, y: 500 }, metadata: { assetId: "asset-0" } });
        expect(nodes.find((node) => node.id === "node-1")?.metadata?.assetId).toBe("asset-1");
    }
});

async function runScenario<T>(scenario: Scenario): Promise<T> {
    // Bun 1.3.9 can crash while tearing down repeated Workers on macOS.
    const fixture = new URL("../helpers/generation-storage-consistency.worker.ts", import.meta.url).pathname;
    const child = Bun.spawn([process.execPath, fixture, "--scenario", scenario], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(`${scenario} exited with ${code}: ${stderr}`);
    const response = JSON.parse(stdout.trim().split("\n").at(-1) || "{}") as ScenarioResponse<T>;
    if (!response.ok) throw new Error(response.error);
    return response.result;
}

test("generation image cleanup removes unused generation-image blobs and preserves referenced ones", async () => {
    const result = await runScenario<{ usedPresent: boolean; unusedPresent: boolean }>("image-cleanup");
    expect(result.usedPresent).toBe(true);
    expect(result.unusedPresent).toBe(false);
});

test("delayed cleanup keeps account-A Canvas-only image references after switching the active account", async () => {
    const result = await runScenario<{ referencedPresent: boolean; unusedPresent: boolean; otherScopePresent: boolean }>("scope-cleanup-switch");
    expect(result.referencedPresent).toBe(true);
    expect(result.unusedPresent).toBe(false);
    expect(result.otherScopePresent).toBe(true);
});

test("delayed cleanup preserves a same-scope Canvas-only reference added after cleanup was queued", async () => {
    const result = await runScenario<{ referencedPresent: boolean; unusedPresent: boolean }>("scope-cleanup-late-canvas-reference");
    expect(result.referencedPresent).toBe(true);
    expect(result.unusedPresent).toBe(false);
});

test("generation video and audio materialization cannot race cleanup into a catalog row whose blob is missing", async () => {
    for (const mediaType of ["video", "audio"] as const) {
        const result = await runScenario<{ kind?: string; storageKey?: string; blobPresent: boolean; generationAssetCount: number }>(`${mediaType}-commit-race`);
        expect(result.kind).toBe(mediaType);
        expect(result.storageKey).toMatch(new RegExp(`^generation-${mediaType}:generation-media-commit-race-${mediaType}:`));
        expect(result.blobPresent).toBe(true);
        expect(result.generationAssetCount).toBe(1);
    }
});
