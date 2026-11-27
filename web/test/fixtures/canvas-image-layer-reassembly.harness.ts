import { expect, mock, test } from "bun:test";
import { CanvasNodeType, type CanvasImageLayer, type CanvasNodeData } from "@/types/canvas";
import { imageLayerCompositeSignature } from "@/lib/canvas/canvas-image-layers";
import type { GenerationTask, GenerationTaskOutput } from "@/services/api/task-center";
import { useAssetStore } from "@/stores/use-asset-store";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";

const compositor = await import("@/services/canvas-image-layer-compositor");
const imageStorage = await import("@/services/image-storage");
const { applyMaterializedGenerationTaskResultToNodes, buildExperimentalImageLayerResult } = await import("@/lib/canvas/canvas-generation-task-sync");
const { attachGeneratedImageLayer, prepareCanvasMediaNodeAsset } = await import("@/services/canvas-generation-consumer");
const canvas = { width: 9, height: 6 };
const compose = mock(async (..._args: Parameters<typeof compositor.composeCanvasImageLayerGroup>) => new Blob(["png"], { type: "image/png" }));
mock.module("@/services/canvas-image-layer-compositor", () => ({
    ...compositor,
    inspectImageLayer: async () => ({ ...canvas, transparent: true, nonempty: true }),
    composeCanvasImageLayerGroup: compose,
    normalizeImageLayerCanvas: async (input: Parameters<typeof compositor.normalizeImageLayerCanvas>[0]) => ({
        image: input.width === canvas.width ? input : { ...canvas, dataUrl: "data:image/png;base64,cG5n" },
        info: { ...canvas, transparent: true, nonempty: true },
    }),
}));
mock.module("@/services/image-storage", () => ({
    ...imageStorage,
    uploadImage: async () => ({ ...canvas, url: "/composite.png", storageKey: "resource:composite", bytes: 3, mimeType: "image/png" }),
    resolveImageUrl: async (_storageKey: string, fallback: string) => fallback,
}));

function layerNode(id: string, status: "success" | "error" | "loading" = "success", installed = false): CanvasNodeData {
    return {
        id,
        type: CanvasNodeType.Image,
        title: id,
        position: { x: 0, y: 0 },
        ...canvas,
        metadata: {
            status,
            batchRootId: "root",
            ...(status === "success" ? { content: `/${id}.png`, storageKey: `resource:${id}` } : {}),
            ...(installed ? { imageLayer: { groupId: "root", outputIndex: 0, kind: "transparent" as const } } : {}),
        },
    };
}

function rootNode(planned: CanvasNodeData[], layers: CanvasImageLayer[], extraChildIds: string[]): CanvasNodeData {
    return {
        ...layerNode("root"),
        metadata: {
            isBatchRoot: true,
            batchChildIds: [...planned.map(({ id }) => id), ...extraChildIds],
            experimentalLayerPlan: { sourceNodeId: "source", requests: planned.map(({ id }) => ({ nodeId: id, target: id })) },
            imageLayerGroup: { ...canvas, layers, compositeStatus: "updating" },
        },
    };
}

test("重试一层时保留已有顺序、用户新增图层、位置、缩放与显隐", async () => {
    const base = layerNode("base", "success", true);
    const foreground = layerNode("foreground", "success", true);
    const recovered = layerNode("recovered");
    const failed = layerNode("failed", "error");
    const asset = layerNode("asset", "success", true);
    const pendingChild = layerNode("pending", "loading");
    const planned = [base, foreground, recovered, failed];
    const editedLayers: CanvasImageLayer[] = [
        { nodeId: foreground.id, x: 8, y: -2, visible: true },
        { nodeId: asset.id, x: 3, y: 1, scale: 1.5, visible: false },
        { nodeId: base.id, x: 0, y: 0, visible: true },
    ];
    const root = rootNode(planned, [...editedLayers, editedLayers[1], { nodeId: "deleted", x: 0, y: 0, visible: true }], [asset.id, pendingChild.id, "deleted"]);
    const result = await buildExperimentalImageLayerResult(root, [...planned, asset, pendingChild]);
    const group = result.node.metadata!.imageLayerGroup!;
    expect(group.layers).toEqual([...editedLayers, { nodeId: recovered.id, x: 0, y: 0, visible: true }]);
    expect(group.incomplete).toEqual({ completed: 3, total: 4, failed: 1, missingBackground: false });
    expect(result.node.metadata?.batchChildIds).toEqual([base.id, foreground.id, recovered.id, failed.id, asset.id, pendingChild.id]);
    expect(result.additionalNodes.map(({ id }) => id)).toEqual([base.id, foreground.id, recovered.id]);
    const [composedGroup, composedNodes] = compose.mock.calls.at(-1)!;
    expect(composedGroup.layers).toEqual(group.layers);
    expect(composedNodes.map(({ id }) => id)).toContain(asset.id);
    expect(group.compositeSignature).toBe(imageLayerCompositeSignature(group, composedNodes));
});

test("只剩可用的新增图层时保留合成并报告原计划仍未完成", async () => {
    const failed = layerNode("failed", "error");
    const added = layerNode("added", "success", true);
    const layers = [{ nodeId: added.id, x: 4, y: -1, scale: 2, visible: true }];
    const result = await buildExperimentalImageLayerResult(rootNode([failed], layers, [added.id]), [failed, added]);
    expect(result.node.metadata?.imageLayerGroup?.layers).toEqual(layers);
    expect(result.node.metadata?.imageLayerGroup?.incomplete).toEqual({ completed: 0, total: 1, failed: 1, missingBackground: true });
    expect(result.node.metadata?.status).toBe("success");
});

test("尺寸归一化的新图层可登记派生素材并入组，原尺寸结果复用任务素材", async () => {
    const projectId = useCanvasStore.getState().createProject("图层结果素材");
    const root = rootNode([], [], []);
    const taskId = "layer-task";
    const candidate = layerNode("layer", "loading", true);
    candidate.metadata = { ...candidate.metadata, taskId, imagePromptEditSource: { nodeId: candidate.id, newLayer: true } };
    const nodes = [root, candidate];
    const output = { outputIndex: 0, materializedAssetId: "task-asset" } as GenerationTaskOutput;
    const task = { id: taskId, type: "canvas_image", status: "succeeded", resultJson: JSON.stringify({ mode: "image", images: [{ storageKey: "resource:raw" }] }), outputs: [output], projectId } as GenerationTask;
    const original = {
        id: "task-asset",
        kind: "image" as const,
        title: "生成图层",
        coverUrl: "/raw.png",
        tags: [],
        createdAt: "",
        updatedAt: "",
        data: { dataUrl: "", storageKey: "resource:raw", mimeType: "image/png", width: 6, height: 4, bytes: 3 },
    };
    useAssetStore.setState({ assets: [original] });

    const result = await applyMaterializedGenerationTaskResultToNodes(nodes, task, output, "resize-effect", candidate.id);
    const prepared = await prepareCanvasMediaNodeAsset(projectId, result.node!);
    expect(prepared.metadata?.storageKey).toBe("resource:composite");
    expect(prepared.metadata?.assetId).toBeTruthy();
    expect(prepared.metadata?.assetId).not.toBe(original.id);
    expect(useAssetStore.getState().assets.find((asset) => asset.id === original.id)).toEqual(original);
    const attached = attachGeneratedImageLayer([root, prepared], { rootId: root.id, nodeId: candidate.id, ...canvas });
    expect(attached[0].metadata?.imageLayerGroup?.layers.map(({ nodeId }) => nodeId)).toEqual([candidate.id]);

    useAssetStore.setState({ assets: [{ ...original, data: { ...original.data, ...canvas } }] });
    const unchanged = await applyMaterializedGenerationTaskResultToNodes(nodes, task, output, "same-size-effect", candidate.id);
    const reused = await prepareCanvasMediaNodeAsset(projectId, unchanged.node!);
    expect(reused.metadata).toMatchObject({ storageKey: "resource:raw", assetId: original.id });
    expect(useAssetStore.getState().assets).toHaveLength(1);
});
