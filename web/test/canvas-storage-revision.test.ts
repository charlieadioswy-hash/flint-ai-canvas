import { expect, test } from "bun:test";

import { parseCanvasStorageDocument, rebaseCanvasProjects, serializeCanvasStorageDocument } from "@/lib/canvas/canvas-storage-revision";
import { imageLayerCompositeSignature, imageLayerGroupCapacityError } from "@/lib/canvas/canvas-image-layers";
import { removeCanvasNodes } from "@/lib/canvas/canvas-project-domain";
import type { CanvasProject } from "@/stores/canvas/use-canvas-store";
import { CanvasNodeType, type CanvasImageLayer, type CanvasNodeData } from "@/types/canvas";

const node = (metadata: CanvasNodeData["metadata"]): CanvasNodeData => ({
    id: "image",
    type: CanvasNodeType.Image,
    title: "Image",
    position: { x: 0, y: 0 },
    width: 320,
    height: 240,
    metadata,
});

const project = (image: CanvasNodeData): CanvasProject => ({
    id: "canvas",
    title: "Canvas",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    nodes: [image],
    connections: [],
    chatSessions: [],
    activeChatId: null,
    backgroundMode: "dots",
    showImageInfo: false,
    viewport: { x: 0, y: 0, k: 1 },
    previsScenes: [],
});

function rebaseNode(base: CanvasNodeData, local: CanvasNodeData, durable = base) {
    const document = parseCanvasStorageDocument(serializeCanvasStorageDocument(parseCanvasStorageDocument(null, [project(durable)])));
    return rebaseCanvasProjects({ document, baseProjects: [project(base)], localProjects: [project(local)], baseRevision: 0 });
}

const layer = (nodeId: string): CanvasImageLayer => ({ nodeId, x: 0, y: 0, visible: true });

function layerProject(layers: CanvasImageLayer[], batchChildIds = layers.map(({ nodeId }) => nodeId), dimensions = { width: 320, height: 240 }) {
    const children = batchChildIds.map((id) => ({
        ...node({ content: `/${id}.png`, batchRootId: "image", imageLayer: { groupId: "image", outputIndex: 0 } }),
        id,
    }));
    const group = { ...dimensions, layers, compositeStatus: "ready" as const };
    const root = node({ isBatchRoot: true, batchChildIds, imageLayerGroup: { ...group, compositeSignature: imageLayerCompositeSignature(group, children) } });
    return { ...project(root), nodes: [root, ...children] };
}

function rebaseLayerProject(base: CanvasProject, local: CanvasProject, durable: CanvasProject) {
    const document = parseCanvasStorageDocument(serializeCanvasStorageDocument(parseCanvasStorageDocument(null, [durable])));
    return rebaseCanvasProjects({ document, baseProjects: [base], localProjects: [local], baseRevision: 0 }).document.state.projects[0];
}

test("concurrent layer deletion and addition preserve both changes and invalidate the old composite", () => {
    const base = layerProject([layer("removed"), layer("kept")]);
    const local = { ...base, nodes: removeCanvasNodes(base.nodes, new Set(["removed"])).nodes };
    const durable = layerProject([layer("removed"), layer("kept"), layer("added")]);
    for (const [first, second] of [
        [local, durable],
        [durable, local],
    ]) {
        const merged = rebaseLayerProject(base, first, second);
        expect(merged.nodes.map(({ id }) => id)).toEqual(["image", "kept", "added"]);
        expect(merged.nodes[0].metadata?.batchChildIds).toEqual(["kept", "added"]);
        expect(merged.nodes[0].metadata?.imageLayerGroup).toMatchObject({ layers: [layer("kept"), layer("added")], compositeStatus: "updating" });
    }
});

test("concurrent layer additions preserve the single-writer reorder, independent transforms, and scoped pending children", () => {
    const base = layerProject([layer("a"), layer("b")]);
    const local = layerProject([{ ...layer("b"), x: 25 }, layer("a"), layer("local")], ["a", "b", "local", "pending"]);
    const durable = layerProject([{ ...layer("a"), scale: 2 }, { ...layer("b"), visible: false }, layer("durable")]);
    local.nodes.push({ ...node({ batchRootId: "other", imageLayer: { groupId: "other", outputIndex: 0 } }), id: "elsewhere" });
    const merged = rebaseLayerProject(base, local, durable);
    const metadata = merged.nodes[0].metadata!;
    expect(metadata.imageLayerGroup?.layers).toEqual([{ ...layer("b"), x: 25, visible: false }, { ...layer("a"), scale: 2 }, layer("local"), layer("durable")]);
    expect(metadata.imageLayerGroup?.compositeStatus).toBe("updating");
    expect(metadata.batchChildIds).toEqual(["a", "b", "durable", "local", "pending"]);
    expect(merged.nodes.find(({ id }) => id === "elsewhere")?.metadata?.batchRootId).toBe("other");
});

test("concurrent additions with one slot keep the durable layer and detach the overflow image", () => {
    const dimensions = { width: 4096, height: 4096 };
    const installed = [layer("a"), layer("b"), layer("c")];
    const base = layerProject(installed, undefined, dimensions);
    const local = layerProject([...installed, layer("local")], undefined, dimensions);
    const durable = layerProject([...installed, layer("durable")], undefined, dimensions);
    local.connections = [{ id: "local-layer-edge", fromNodeId: "image", toNodeId: "local" }];
    durable.connections = [{ id: "durable-layer-edge", fromNodeId: "image", toNodeId: "durable" }];
    const document = parseCanvasStorageDocument(null, [durable]);
    const result = rebaseCanvasProjects({ document, baseProjects: [base], localProjects: [local], baseRevision: 0 });
    const merged = result.document.state.projects[0];
    expect(merged.nodes[0].metadata?.imageLayerGroup?.layers).toEqual([...installed, layer("durable")]);
    expect(merged.nodes[0].metadata?.batchChildIds).toEqual(["a", "b", "c", "durable"]);
    const overflow = merged.nodes.find(({ id }) => id === "local");
    expect(overflow?.metadata?.content).toBe("/local.png");
    expect(overflow?.metadata?.batchRootId).toBeUndefined();
    expect(overflow?.metadata?.imageLayer).toBeUndefined();
    expect(merged.connections).toEqual(durable.connections);
    expect(result.conflicts).toContainEqual({ kind: "node", id: "image", projectId: "canvas", reason: "concurrent-update" });
});

const plannedLayerProject = (layers: CanvasImageLayer[]) => {
    const canvas = layerProject(layers, [...layers.map(({ nodeId }) => nodeId), "planned"], { width: 4096, height: 4096 });
    canvas.nodes[0].metadata!.experimentalLayerPlan = { sourceNodeId: "source", requests: [{ nodeId: "planned", target: "背景" }] };
    canvas.nodes.at(-1)!.metadata!.status = "error";
    return canvas;
};

test("concurrent asset additions keep the capacity reserved for a failed planned layer", () => {
    const installed = [layer("a"), layer("b")];
    const base = plannedLayerProject(installed);
    const local = plannedLayerProject([...installed, layer("local")]);
    const durable = plannedLayerProject([...installed, layer("durable")]);
    const merged = rebaseLayerProject(base, local, durable);
    expect(merged.nodes[0].metadata?.imageLayerGroup?.layers).toEqual([...installed, layer("durable")]);
    expect(merged.nodes[0].metadata?.experimentalLayerPlan?.requests).toHaveLength(1);
    expect(merged.nodes.find(({ id }) => id === "local")?.metadata).toMatchObject({ content: "/local.png", batchRootId: undefined });
    expect(imageLayerGroupCapacityError(merged.nodes[0], merged.nodes, "planned")).toBe("");
});

function pendingLayerNode(id: string, groupId = "image"): CanvasNodeData {
    return {
        ...node({
            status: "loading",
            batchRootId: groupId,
            imageLayer: { groupId, outputIndex: 0 },
            imagePromptEditSource: { nodeId: id, newLayer: true },
            taskClientOperationId: `reservation:${id}`,
        }),
        id,
    };
}

test("concurrent assets retain a durable generation reservation and release a losing unsubmitted placeholder", () => {
    const installed = [layer("a"), layer("b")];
    const base = plannedLayerProject(installed);
    const assets = plannedLayerProject([...installed, layer("added")]);
    const pending = plannedLayerProject(installed);
    pending.nodes.push(pendingLayerNode("pending"), pendingLayerNode("unrelated", "another-group"));
    const durablePending = rebaseLayerProject(base, assets, pending);
    expect(durablePending.nodes[0].metadata?.imageLayerGroup?.layers).toEqual(installed);
    expect(durablePending.nodes.find(({ id }) => id === "pending")?.metadata?.imageLayer?.groupId).toBe("image");
    expect(durablePending.nodes.find(({ id }) => id === "added")?.metadata).toMatchObject({ content: "/added.png", batchRootId: undefined });
    const durableAsset = rebaseLayerProject(base, pending, assets);
    expect(durableAsset.nodes[0].metadata?.imageLayerGroup?.layers).toEqual([...installed, layer("added")]);
    expect(durableAsset.nodes.some(({ id }) => id === "pending")).toBe(false);
    expect(durableAsset.nodes.find(({ id }) => id === "unrelated")?.metadata?.imageLayer?.groupId).toBe("another-group");

    const paid = { ...pending, nodes: pending.nodes.map((item) => (item.id === "pending" ? { ...item, metadata: { ...item.metadata, taskId: "submitted" } } : item)) };
    const paidOverflow = rebaseLayerProject(base, paid, assets);
    expect(paidOverflow.nodes.find(({ id }) => id === "pending")?.metadata).toMatchObject({ taskId: "submitted", batchRootId: "image", imageLayer: { groupId: "image" } });
    expect(paidOverflow.nodes[0].metadata?.imageLayerGroup?.layers).toEqual([...installed, layer("added")]);
});

test("concurrent layer deletion detaches a separately edited child and clears the last failed request", () => {
    const base = layerProject([layer("installed")], ["installed", "failed"]);
    const root = base.nodes[0];
    root.metadata!.experimentalLayerPlan = { sourceNodeId: "source", requests: [{ nodeId: "failed", target: "背景" }] };
    root.metadata!.imageLayerGroup!.incomplete = { completed: 0, total: 1, failed: 1, missingBackground: true };
    const local = { ...base, nodes: removeCanvasNodes(base.nodes, new Set(["failed"])).nodes };
    const durable = { ...base, nodes: base.nodes.map((item) => (item.id === "failed" ? { ...item, title: "Edited concurrently" } : item)) };
    expect(local.nodes[0].metadata?.imageLayerGroup?.incomplete).toBeUndefined();
    const merged = rebaseLayerProject(base, local, durable);
    expect(merged.nodes[0].metadata).toMatchObject({ batchChildIds: ["installed"] });
    expect(merged.nodes[0].metadata?.experimentalLayerPlan).toBeUndefined();
    expect(merged.nodes[0].metadata?.imageLayerGroup?.incomplete).toBeUndefined();
    const detached = merged.nodes.find(({ id }) => id === "failed");
    expect(detached?.title).toBe("Edited concurrently");
    expect(detached?.metadata?.imageLayer).toBeUndefined();
    expect(detached?.metadata?.batchRootId).toBeUndefined();
});

test("deleting all failed requests clears a stale node error when the empty composite is already current", () => {
    const base = layerProject([], ["failed-0", "failed-1"]);
    const metadata = base.nodes[0].metadata!;
    Object.assign(metadata, { content: "/blank.png", status: "error", errorDetails: "没有通过验收的图层" });
    metadata.experimentalLayerPlan = { sourceNodeId: "source", requests: ["failed-0", "failed-1"].map((nodeId) => ({ nodeId, target: nodeId })) };
    metadata.imageLayerGroup!.incomplete = { completed: 0, total: 2, failed: 2, missingBackground: true };
    const remove = (...ids: string[]) => ({ ...base, nodes: removeCanvasNodes(base.nodes, new Set(ids)).nodes });
    const direct = remove("failed-0", "failed-1");
    const merged = rebaseLayerProject(base, remove("failed-0"), remove("failed-1"));
    for (const result of [direct, merged]) {
        expect(result.nodes[0].metadata).toMatchObject({ content: "/blank.png", status: "success", errorDetails: undefined, experimentalLayerPlan: undefined });
        expect(result.nodes[0].metadata?.imageLayerGroup?.incomplete).toBeUndefined();
    }
});

test("an observed layer rejection survives stale progress and clears task recovery flags", () => {
    const rejected = node({ status: "error", taskId: "same", taskStatus: "succeeded", rejectedImageLayerTaskId: "same", errorDetails: "图层验收失败" });
    const stale = { ...rejected, metadata: { status: "loading" as const, taskId: "same", taskStatus: "running" as const, taskCanRecoverMedia: true, resourceReloadAvailable: true } };
    const result = rebaseNode(rejected, stale);
    expect(result.document.state.projects[0].nodes[0].metadata).toMatchObject({
        status: "error",
        taskId: "same",
        taskStatus: "succeeded",
        rejectedImageLayerTaskId: "same",
        errorDetails: "图层验收失败",
        taskCanRecoverMedia: undefined,
        resourceReloadAvailable: undefined,
    });
});

test("a rejection from an older layer task does not overwrite the newly submitted operation", () => {
    const original = node({ status: "loading", taskId: "old", taskStatus: "running", taskClientOperationId: "prior" });
    const rejected = { ...original, metadata: { ...original.metadata, status: "error" as const, rejectedImageLayerTaskId: "old", errorDetails: "旧任务错误" } };
    const submitted = node({ status: "loading", taskId: "new", taskStatus: "queued", taskClientOperationId: "next" });
    const result = rebaseNode(original, submitted, rejected);
    expect(result.document.state.projects[0].nodes[0].metadata).toMatchObject({
        status: "loading",
        taskId: "new",
        taskClientOperationId: "next",
        taskStatus: "queued",
        rejectedImageLayerTaskId: undefined,
        errorDetails: undefined,
    });
});

test("generated image merges after JSON storage omits undefined pending resource and task fields", () => {
    const before = node({ taskId: "task", status: "loading", taskStage: "正在应用结果", content: undefined, storageKey: undefined, assetId: undefined, taskProgress: undefined, taskCompletedAt: undefined });
    const completed = {
        ...before,
        metadata: { ...before.metadata, status: "success" as const, content: "/image.png", storageKey: "resource:image", assetId: "asset", taskProgress: 100, taskCompletedAt: "2026-01-01T00:00:01Z", generationEffectKeys: ["attach-node:task:image:0"] },
    };

    const durable = { ...before, metadata: { ...before.metadata, taskStage: "正在生成" } };
    const result = rebaseNode(before, completed, durable);

    expect(result.conflicts).toEqual([]);
    expect(result.document.state.projects[0]!.nodes[0]).toEqual({ ...completed, metadata: { ...completed.metadata, taskStage: "正在生成" } });
});

test("undefined fields on a stale local snapshot preserve durable resource edits", () => {
    const before = node({ taskId: "task", storageKey: undefined, assetId: undefined });
    const local = { ...before, title: "Renamed", metadata: { taskId: "task", prompt: "Local prompt" } };
    const durable = node({ taskId: "task", storageKey: "resource:remote", assetId: "remote-asset" });

    const result = rebaseNode(before, local, durable);

    expect(result.conflicts).toEqual([]);
    expect(result.document.state.projects[0]!.nodes[0]).toMatchObject({ title: "Renamed", metadata: { ...durable.metadata, prompt: "Local prompt" } });
});

test("clearing optional fields with undefined matches an already persisted deletion", () => {
    const before = node({ taskId: "task", errorDetails: "Previous error", resourceReloadAvailable: true });
    const cleared = node({ taskId: "task", errorDetails: undefined, resourceReloadAvailable: undefined });

    const durable = { ...cleared, metadata: { ...cleared.metadata, prompt: "Updated prompt" } };
    const result = rebaseNode(before, cleared, durable);

    expect(result.conflicts).toEqual([]);
    expect(result.document.state.projects[0]!.nodes[0]!.metadata?.errorDetails).toBeUndefined();
    expect(result.document.state.projects[0]!.nodes[0]!.metadata?.resourceReloadAvailable).toBeUndefined();
});

test("clearing optional fields preserves a genuine concurrent edit as a conflict", () => {
    const before = node({ taskId: "task", errorDetails: "Previous error" });
    const local = node({ taskId: "task", errorDetails: undefined });
    const durable = node({ taskId: "task", errorDetails: "Concurrent error" });

    const result = rebaseNode(before, local, durable);

    expect(result.conflicts).toContainEqual({ kind: "node", id: "image", projectId: "canvas", reason: "concurrent-update" });
    expect(result.document.state.projects[0]!.nodes[0]!.metadata?.errorDetails).toBe("Concurrent error");
});

test("assigning different resources from an undefined baseline remains a conflict", () => {
    const before = node({ taskId: "task", storageKey: undefined });
    const local = node({ taskId: "task", storageKey: "resource:local" });
    const durable = node({ taskId: "task", storageKey: "resource:remote" });

    const result = rebaseNode(before, local, durable);

    expect(result.conflicts).toContainEqual({ kind: "node", id: "image", projectId: "canvas", reason: "concurrent-update" });
    expect(result.document.state.projects[0]!.nodes[0]!.metadata?.storageKey).toBe("resource:remote");
});

test("updating a resource concurrently deleted from storage remains a conflict", () => {
    const before = node({ taskId: "task", storageKey: "resource:before" });
    const local = node({ taskId: "task", storageKey: "resource:local" });
    const durable = node({ taskId: "task" });

    const result = rebaseNode(before, local, durable);

    expect(result.conflicts).toContainEqual({ kind: "node", id: "image", projectId: "canvas", reason: "concurrent-update" });
});

test("a generation target deleted while the task was running still reports a deletion conflict", () => {
    const before = node({ taskId: "task", status: "loading", storageKey: undefined });
    const completed = node({ taskId: "task", status: "success", storageKey: "resource:image" });
    const document = parseCanvasStorageDocument(null, [{ ...project(before), nodes: [] }]);
    document.tombstones.nodes.canvas = { image: 1 };

    const result = rebaseCanvasProjects({ document, baseProjects: [project(before)], localProjects: [project(completed)], baseRevision: 0 });

    expect(result.conflicts).toContainEqual({ kind: "node", id: "image", projectId: "canvas" });
});
