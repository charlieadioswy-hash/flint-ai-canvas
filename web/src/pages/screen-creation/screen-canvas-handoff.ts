import { getCollapsedParentFrame } from "@/lib/canvas/canvas-frame";
import { fitImageNodeSize } from "@/lib/canvas/canvas-node-size";
import { createCanvasNode, isHiddenBatchChild } from "@/lib/canvas/canvas-project-domain";
import { getCanvasNodesBounds, viewportForBounds, type CanvasViewportSize } from "@/lib/canvas/canvas-viewport";
import { isIrregularScreenScene, screenResultPosition, screenVersionId } from "@/lib/canvas/irregular-screen-domain";
import { screenDraftImage, screenRefinementVersions } from "@/lib/canvas/irregular-screen-workflow";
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
    const added: CanvasNodeData[] = [];
    if (result.refinementBaseId) {
        const versions = new Map(screenRefinementVersions(creationScene.workflow, baseId).map((entry) => [entry.id, entry]));
        const selected = versions.get(result.id);
        if (!selected || selected.run.id !== result.refinementRunId || selected.round.outcome !== "accepted" || selected.round.image?.storageKey !== result.storageKey) throw new Error("精修结果已变更，请重新选择通过校对的版本");
        // 可以从对话直接打开最后一次精修。沿实际底图补齐中间版，不带入同一单帧下的其他分支。
        const chain = [selected];
        let current = selected;
        while (versions.delete(current.id)) {
            const parent = versions.get(current.sourceVersionId);
            if (!parent || parent.round.outcome !== "accepted" || parent.round.image?.storageKey !== current.source.storageKey) break;
            chain.push(parent);
            current = parent;
        }
        for (const entry of chain.reverse()) {
            const image = screenDraftImage(entry.round.image)!;
            const occupied = [...nodes, ...added];
            const existing = occupied.find((node) => node.type === CanvasNodeType.Image && node.metadata?.storageKey === image.storageKey);
            if (existing) {
                target = existing;
                continue;
            }
            // 精修记录由 workflow 管理，普通图片节点不继承任务或版本标识，避免重复计入单帧历史。
            const node = createCanvasNode(CanvasNodeType.Image, target.position, {
                status: "success",
                storageKey: image.storageKey,
                naturalWidth: image.width,
                naturalHeight: image.height,
                bytes: image.bytes,
                mimeType: image.mimeType,
                prompt: entry.round.editPrompt,
            });
            const display = fitImageNodeSize(image.width, image.height);
            const label = entry === selected && versionLabel ? versionLabel : "精修图 · 第 " + entry.runNumber + " 次";
            target = { ...node, ...display, position: screenResultPosition(target, occupied, display), title: "异形屏 · " + label };
            added.push(target);
        }
    } else if (base.metadata?.storageKey !== result.storageKey) throw new Error("单帧结果已变更，请重新选择版本");

    const visible = isHiddenBatchChild(target, nodes) ? nodes.find((node) => node.id === target.metadata?.batchRootId) || target : target;
    const bounds = getCanvasNodesBounds([getCollapsedParentFrame(visible, nodes) || visible]);
    const area = size ?? (typeof window !== "undefined" ? { width: window.innerWidth, height: window.innerHeight } : undefined);
    const viewport = bounds && area && area.width > 0 && area.height > 0 ? viewportForBounds(bounds, area) : undefined;
    if (added.length || viewport) store.updateProject(canvasId, { ...(added.length && { nodes: [...nodes, ...added] }), ...(viewport && { viewport }) });
    return target;
}
