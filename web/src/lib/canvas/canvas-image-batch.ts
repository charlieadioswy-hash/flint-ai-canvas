import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

/** 拆层和图层素材也使用 batchRootId，但不属于普通多图生成。 */
export function isImageBatchChild(node: CanvasNodeData): node is CanvasNodeData & { metadata: { batchRootId: string } } {
    const metadata = node.metadata;
    return node.type === CanvasNodeType.Image && Boolean(metadata?.batchRootId && !metadata.imageLayer && !metadata.layerExtraction && !metadata.imageLayerMaterial);
}

export function isImageBatchConnection(from: CanvasNodeData, to: CanvasNodeData) {
    return from.type === CanvasNodeType.Image && Boolean(from.metadata?.isBatchRoot) && isImageBatchChild(to) && to.metadata?.batchRootId === from.id;
}

export function imageBatchDashPattern(scale = 1) {
    return [6 / scale, 5 / scale];
}
