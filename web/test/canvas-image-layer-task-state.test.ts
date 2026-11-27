import { expect, test } from "bun:test";
import { canvasTaskBindingStatus } from "@/lib/canvas/canvas-task-state";
import { applyGenerationTaskResultToNodes, applyMaterializedGenerationTaskResultToNodes, isCurrentCanvasLayerTask } from "@/lib/canvas/canvas-generation-task-sync";
import { CanvasImageLayerValidationError, validateImageLayerRole } from "@/lib/canvas/canvas-image-layers";
import type { GenerationTask } from "@/services/api/task-center";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
const node: CanvasNodeData = {
    id: "layer",
    type: CanvasNodeType.Image,
    position: { x: 0, y: 0 },
    width: 20,
    height: 20,
    metadata: { taskId: "extract", content: "/opaque.png", status: "idle", layerExtraction: { sourceNodeId: "source", groupId: "group", index: 1, phase: "background-removal-required", extractionTaskId: "extract" } },
};
test("待去背景的原始提取成功仅为中间结果", () => {
    expect(canvasTaskBindingStatus(node, { id: "extract", status: "succeeded" })).toBe("idle");
});
test("去背景任务上游成功而未验收时，旧图不能充当新结果", () => {
    const candidate = { ...node, metadata: { ...node.metadata, taskId: "remove", layerExtraction: { ...node.metadata!.layerExtraction!, phase: "remove-background" as const } } };
    expect(canvasTaskBindingStatus(candidate, { id: "remove", status: "succeeded" })).toBe("loading");
});
test("被本地透明度验收拒绝的成功任务不能抹掉失败状态", () => {
    const candidate = { ...node, metadata: { ...node.metadata, status: "error" as const, layerExtraction: { ...node.metadata!.layerExtraction!, rejectedTaskId: "remove" } } };
    expect(canvasTaskBindingStatus(candidate, { id: "remove", status: "succeeded" })).toBe("error");
});
test("验收完成须与同一任务绑定，普通节点维持已有规则", () => {
    const validated = { ...node, metadata: { ...node.metadata, taskId: "remove", layerExtraction: { ...node.metadata!.layerExtraction!, phase: "complete" as const } } };
    expect(canvasTaskBindingStatus(validated, { id: "remove", status: "succeeded" })).toBe("success");
    expect(canvasTaskBindingStatus(validated, { id: "older", status: "succeeded" })).toBe("loading");
    expect(canvasTaskBindingStatus({ ...node, metadata: { content: "/ordinary.png" } }, { id: "ordinary", status: "succeeded" })).toBe("success");
    expect(canvasTaskBindingStatus(validated, { id: "remove", status: "failed" })).toBe("error");
});
test("重绘单层时旧媒体一直保留到新结果通过验收", () => {
    const editing: CanvasNodeData = {
        ...node,
        metadata: {
            ...node.metadata,
            taskId: "regenerate",
            status: "loading",
            imageLayer: { groupId: "group", outputIndex: 1, kind: "transparent" },
            imagePromptEditSource: { nodeId: node.id },
            layerExtraction: { ...node.metadata!.layerExtraction!, phase: "complete" },
        },
    };
    const completed = { id: "regenerate", status: "succeeded" } as const;
    expect(canvasTaskBindingStatus(editing, completed)).toBe("loading");
    expect(canvasTaskBindingStatus({ ...editing, metadata: { ...editing.metadata, status: "error" } }, completed)).toBe("error");
    expect(canvasTaskBindingStatus({ ...editing, metadata: { ...editing.metadata, status: "error", resourceReloadAvailable: true } }, completed)).toBe("loading");
    expect(canvasTaskBindingStatus({ ...editing, metadata: { ...editing.metadata, status: "success", generationOutputCount: 1 } }, completed)).toBe("success");
});

test("新重绘仍待确认时，旧任务不能写回同一节点", async () => {
    const pending: CanvasNodeData = {
        ...node,
        metadata: { status: "loading", imagePromptEditSource: { nodeId: node.id }, imageLayer: { groupId: "group", outputIndex: 1, kind: "transparent" }, taskClientOperationId: "current" },
    };
    const previous: GenerationTask = { id: "old-task", status: "succeeded", type: "canvas_image", prompt: "", attempts: 1, createdAt: "", updatedAt: "", clientContext: { nodeId: node.id, clientOperationId: "old" } };
    const output = { id: "old-output", outputIndex: 0 } as NonNullable<GenerationTask["outputs"]>[number];
    expect((await applyGenerationTaskResultToNodes([pending], previous)).updated).toBe(false);
    expect((await applyMaterializedGenerationTaskResultToNodes([pending], previous, output, "old-effect")).updated).toBe(false);
    expect(isCurrentCanvasLayerTask(pending, { ...previous, id: "new-task", clientContext: { nodeId: node.id, clientOperationId: "current" } })).toBe(true);
    expect(isCurrentCanvasLayerTask({ ...pending, metadata: { ...pending.metadata, taskId: "new-task" } }, previous)).toBe(false);
});

test("图层透明度验收返回独立的内容校验错误", () => {
    expect(() => validateImageLayerRole({ width: 20, height: 20, transparent: false, opaque: true, nonempty: true }, 1)).toThrow(CanvasImageLayerValidationError);
});
