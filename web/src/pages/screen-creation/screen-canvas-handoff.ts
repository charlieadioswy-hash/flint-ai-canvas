import { getCollapsedParentFrame } from "@/lib/canvas/canvas-frame";
import { fitImageNodeSize } from "@/lib/canvas/canvas-node-size";
import { createCanvasNode, isHiddenBatchChild } from "@/lib/canvas/canvas-project-domain";
import { getCanvasNodesBounds, viewportForBounds, type CanvasViewportSize } from "@/lib/canvas/canvas-viewport";
import { isIrregularScreenScene, screenResultPosition, screenVersionId } from "@/lib/canvas/irregular-screen-domain";
import { screenDraftImage, screenRefinementRoundId, screenRefinementRuns } from "@/lib/canvas/irregular-screen-workflow";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import type { ScreenCreationResult } from "./screen-creation-types";
import { screenProjectVersionNodes } from "./screen-project-library";

export function ensureScreenCanvasResult(canvasId: string, result: ScreenCreationResult, versionLabel?: string, size?: CanvasViewportSize): CanvasNodeData {
    const store = useCanvasStore.getState();
    const project = store.openProject(canvasId);
    if (!project || !isIrregularScreenScene(project.creationScene)) throw new Error("找不到此异形屏项目，请返回首页重新打开");
    const { nodes, creationScene } = project;
    const baseId = result.refinementBaseId || result.id;
    const base = screenProjectVersionNodes(project).find((node) => screenVersionId(node) === baseId);
    if (!base || !result.storageKey) throw new Error("此版本已不可用，请重新选择版本");

    let target = base;
    if (result.refinementBaseId) {
        const run = screenRefinementRuns(creationScene.workflow, baseId).find((entry) => entry.id === result.refinementRunId);
        const round = run?.rounds.find((entry) => screenRefinementRoundId(baseId, entry.round, run.id) === result.id);
        const image = screenDraftImage(round?.image);
        if (round?.outcome !== "accepted" || !image || image.storageKey !== result.storageKey) throw new Error("精修结果已变更，请重新选择通过校对的版本");
        const existing = nodes.find((node) => node.type === CanvasNodeType.Image && node.metadata?.storageKey === image.storageKey);
        if (existing) target = existing;
        else {
            // 精修记录由 workflow 管理，普通图片节点不继承任务或版本标识，避免重复计入单帧历史。
            const node = createCanvasNode(CanvasNodeType.Image, base.position, {
                status: "success",
                storageKey: image.storageKey,
                naturalWidth: image.width,
                naturalHeight: image.height,
                bytes: image.bytes,
                mimeType: image.mimeType,
                prompt: round.editPrompt,
            });
            const display = fitImageNodeSize(image.width, image.height);
            target = { ...node, ...display, position: screenResultPosition(base, nodes, display), title: "异形屏 · " + (versionLabel || "精修图") };
        }
    } else if (base.metadata?.storageKey !== result.storageKey) throw new Error("单帧结果已变更，请重新选择版本");

    const visible = isHiddenBatchChild(target, nodes) ? nodes.find((node) => node.id === target.metadata?.batchRootId) || target : target;
    const bounds = getCanvasNodesBounds([getCollapsedParentFrame(visible, nodes) || visible]);
    const area = size ?? (typeof window !== "undefined" ? { width: window.innerWidth, height: window.innerHeight } : undefined);
    const viewport = bounds && area && area.width > 0 && area.height > 0 ? viewportForBounds(bounds, area) : undefined;
    const inserted = !nodes.includes(target);
    if (inserted || viewport) store.updateProject(canvasId, { ...(inserted && { nodes: [...nodes, target] }), ...(viewport && { viewport }) });
    return target;
}
