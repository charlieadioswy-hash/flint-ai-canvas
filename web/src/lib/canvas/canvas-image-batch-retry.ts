import { CanvasNodeType, type CanvasConnection, type CanvasNodeData, type CanvasNodeMetadata } from "@/types/canvas";
import { resetGenerationTaskMetadata } from "@/lib/canvas/canvas-task-state";
import { materializeImageBatchInputs } from "@/lib/canvas/canvas-resource-references";
import { isImageBatchChild, isImageBatchConnection } from "@/lib/canvas/canvas-image-batch";

export function hasImageBatchResult(node: CanvasNodeData) {
    return Boolean(node.metadata?.content || node.metadata?.storageKey);
}

export function liveImageBatchChildren(root: CanvasNodeData, nodes: CanvasNodeData[]) {
    if (root.type !== CanvasNodeType.Image) return [];
    // 清理是破坏性写路径，父节点的旧索引不能证明子节点仍归这个批次所有。
    return nodes.filter((node) => node.id !== root.id && node.type === CanvasNodeType.Image && node.metadata?.batchRootId === root.id);
}

function batchConnectionCleanup(nodes: CanvasNodeData[], detached: CanvasNodeData[], removed: Set<string>) {
    // 取消可能发生在提交很久以后，用最新连线和拆组前的节点一起解析。
    return (connections: CanvasConnection[]) => {
        const next = materializeImageBatchInputs(detached, nodes, connections);
        return removed.size ? next.filter((connection) => !removed.has(connection.fromNodeId) && !removed.has(connection.toNodeId)) : next;
    };
}

/** 文件替换会重置目标节点的批次身份，同时解除另一端的归属，保留所有其他结果。 */
export function detachImageBatchForReplacement(target: CanvasNodeData, nodes: CanvasNodeData[]) {
    const parentId = isImageBatchChild(target) ? target.metadata.batchRootId : undefined;
    const children = target.metadata?.isBatchRoot ? nodes.filter((node) => isImageBatchConnection(target, node)) : [];
    if (!parentId && !children.length) return;
    const detached = parentId ? [target, ...children] : children;
    const detachedIds = new Set(detached.map((node) => node.id));
    const next = nodes.map((node) => {
        if (detachedIds.has(node.id)) return { ...node, metadata: { ...node.metadata, batchRootId: undefined } };
        if (node.id !== parentId) return node;
        const batchChildIds = node.metadata?.batchChildIds?.filter((id) => id !== target.id);
        return reconcileImageBatchRoot({ ...node, metadata: { ...node.metadata, batchChildIds } }, nodes);
    });
    return { nodes: next, updateConnections: batchConnectionCleanup(nodes, detached, new Set()) };
}

export function retireImageBatchChildren(root: CanvasNodeData, nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    const children = liveImageBatchChildren(root, nodes);
    if (!children.length) return { nodes, connections, removedIds: [] as string[], updateConnections: undefined };
    const removedIds = children.filter((node) => !hasImageBatchResult(node)).map((node) => node.id);
    const removed = new Set(removedIds);
    const kept = children.filter(hasImageBatchResult);
    const nextNodes = nodes
        .filter((node) => !removed.has(node.id))
        .map((node) => {
            if (node.id === root.id) {
                const metadata = { ...node.metadata, imageBatchExpanded: true };
                delete metadata.batchChildIds;
                delete metadata.primaryImageId;
                delete metadata.batchFailedCount;
                delete metadata.imageLayerGroup;
                delete metadata.layerDecomposition;
                delete metadata.imageLayerWorkflow;
                delete metadata.experimentalLayerPlan;
                delete metadata.layerExtraction;
                delete metadata.imageLayerMaterials;
                if (!hasImageBatchResult(node)) metadata.status = "idle";
                return { ...node, metadata };
            }
            if (node.metadata?.batchRootId !== root.id || node.type !== CanvasNodeType.Image) return node;
            const metadata = { ...node.metadata };
            delete metadata.batchRootId;
            delete metadata.imageLayer;
            delete metadata.layerExtraction;
            return { ...node, metadata };
        });
    const updateConnections = batchConnectionCleanup(nodes, kept, removed);
    return {
        nodes: nextNodes,
        connections: updateConnections(connections),
        updateConnections,
        removedIds,
    };
}

export function cancelIncompleteImageBatch(rootId: string, childIds: string[], nodes: CanvasNodeData[], connections: CanvasConnection[] = []) {
    const childIdSet = new Set(childIds);
    const removedIds = nodes.filter((node) => childIdSet.has(node.id) && node.metadata?.batchRootId === rootId && !hasImageBatchResult(node)).map((node) => node.id);
    const removed = new Set(removedIds);
    const nextNodes = nodes
        .filter((node) => !removed.has(node.id))
        .map((node) => {
            if (node.id !== rootId) return node;
            const remaining = (node.metadata?.batchChildIds || []).filter((id) => !removed.has(id) && nodes.some((item) => item.id === id && item.metadata?.batchRootId === rootId && hasImageBatchResult(item)));
            const hasContent = hasImageBatchResult(node);
            const metadata = {
                ...node.metadata,
                batchChildIds: remaining.length ? remaining : undefined,
                isBatchRoot: remaining.length > 1 ? true : undefined,
                imageBatchExpanded: remaining.length > 1 ? true : undefined,
                status: hasContent ? node.metadata?.status : "idle",
            };
            if (!hasContent) {
                delete metadata.errorDetails;
                delete metadata.generationErrorCode;
                delete metadata.failedPromptFingerprint;
            }
            if (remaining.length <= 1) {
                delete metadata.batchFailedCount;
                delete metadata.primaryImageId;
                delete metadata.isBatchRoot;
                delete metadata.imageBatchExpanded;
                delete metadata.batchChildIds;
            }
            return { ...node, metadata };
        });
    const remainingIds = new Set(nextNodes.find((node) => node.id === rootId)?.metadata?.batchChildIds || []);
    const detached: CanvasNodeData[] = [];
    const resultNodes = nextNodes.map((node) => {
        if (!childIdSet.has(node.id) || node.metadata?.batchRootId !== rootId || remainingIds.has(node.id)) return node;
        detached.push(node);
        const metadata = { ...node.metadata };
        delete metadata.batchRootId;
        return { ...node, metadata };
    });
    const updateConnections = batchConnectionCleanup(nodes, detached, removed);
    return {
        nodes: resultNodes,
        connections: updateConnections(connections),
        updateConnections,
        removedIds,
    };
}

export function failedImageBatchChildren(root: CanvasNodeData, nodes: CanvasNodeData[]) {
    if (root.metadata?.experimentalLayerPlan) return [];
    if (root.type !== CanvasNodeType.Image || !root.metadata?.isBatchRoot) return [];
    const nodeById = new Map(nodes.map((node) => [node.id, node]));
    return (root.metadata.batchChildIds || [])
        .map((id) => nodeById.get(id))
        .filter((node): node is CanvasNodeData => Boolean(node && node.type === CanvasNodeType.Image && node.metadata?.batchRootId === root.id && node.metadata.status === "error"));
}

export function markImageBatchRetrying(rootId: string, childIds: string[], nodes: CanvasNodeData[]): CanvasNodeData[] {
    const retryingIds = new Set(childIds);
    return nodes.map((node) => {
        if (node.id !== rootId && !retryingIds.has(node.id)) return node;
        return {
            ...node,
            metadata: {
                ...node.metadata,
                status: "loading",
                ...(node.id === rootId ? { batchFailedCount: childIds.length } : {}),
                errorDetails: undefined,
                generationErrorCode: undefined,
                resourceReloadAvailable: undefined,
                failedPromptFingerprint: undefined,
            },
        };
    });
}

export function restoreUnsubmittedImageBatchChild(current: CanvasNodeData, original: CanvasNodeData): CanvasNodeData {
    if (current.metadata?.status !== "loading") return current;
    // 已确认的原任务仍可恢复；轮询或交付中断不等于重试未提交。
    if (current.metadata.taskId && ["queued", "running", "succeeded"].includes(current.metadata.taskStatus || "")) return current;
    return {
        ...current,
        metadata: {
            ...current.metadata,
            status: "error",
            errorDetails: original.metadata?.errorDetails || "重试请求未提交",
            generationErrorCode: original.metadata?.generationErrorCode,
            resourceReloadAvailable: original.metadata?.resourceReloadAvailable,
            failedPromptFingerprint: original.metadata?.failedPromptFingerprint,
        },
    };
}

export function imageGenerationTargetsForSource(source: CanvasNodeData, nodes: CanvasNodeData[]) {
    if (source.type !== CanvasNodeType.Config || !source.metadata?.imageGenerationRootId) return [];
    const nodeById = new Map(nodes.map((node) => [node.id, node]));
    const output = nodeById.get(source.metadata.imageGenerationRootId);
    if (!output || output.type !== CanvasNodeType.Image || !output.metadata?.generationType || output.metadata.imageLayerGroup || output.metadata.experimentalLayerPlan) return [];
    if (!output.metadata.isBatchRoot) return [output];
    return (output.metadata.batchChildIds || [])
        .map((id) => nodeById.get(id))
        .filter((node): node is CanvasNodeData => Boolean(node && node.type === CanvasNodeType.Image && node.metadata?.batchRootId === output.id));
}

export function reconcileImageGenerationNodes(nodes: CanvasNodeData[]) {
    return reconcileImageGenerationSources(nodes.map((node) => reconcileImageBatchRoot(node, nodes)));
}

export function reconcileImageGenerationSources(nodes: CanvasNodeData[]) {
    return nodes.map((source) => {
        if (!source.metadata?.status || source.metadata.status === "idle") return source;
        const targets = imageGenerationTargetsForSource(source, nodes);
        if (!targets.length) return source;
        const pending = targets.some((node) => node.metadata?.status === "loading" || (node.metadata?.status === "success" && node.metadata.taskStatus === "succeeded" && node.metadata.resourceReloadAvailable));
        const failed = targets.find((node) => node.metadata?.status === "error");
        const succeeded = targets.some((node) => node.metadata?.status === "success" && hasImageBatchResult(node));
        const status: CanvasNodeMetadata["status"] = pending ? "loading" : succeeded ? "success" : failed ? "error" : "idle";
        const errorDetails = pending ? source.metadata.errorDetails : failed ? (succeeded ? "部分图片生成失败" : failed.metadata?.errorDetails) : undefined;
        if (source.metadata.status === status && source.metadata.errorDetails === errorDetails) return source;
        return { ...source, metadata: { ...source.metadata, status, errorDetails } };
    });
}

export function reconcileImageBatchRoot(root: CanvasNodeData, nodes: CanvasNodeData[]) {
    if (root.metadata?.imageLayerGroup || root.metadata?.experimentalLayerPlan) return root;
    if (root.type !== CanvasNodeType.Image || !root.metadata?.isBatchRoot) return root;
    const nodeById = new Map(nodes.map((node) => [node.id, node]));
    const children = (root.metadata.batchChildIds || [])
        .map((id) => nodeById.get(id))
        .filter((node): node is CanvasNodeData => Boolean(node && node.type === CanvasNodeType.Image && node.metadata?.batchRootId === root.id));
    if (!children.length) {
        const metadata: CanvasNodeMetadata = resetGenerationTaskMetadata(root.metadata, root.metadata?.status);
        delete metadata.batchChildIds;
        delete metadata.batchFailedCount;
        delete metadata.primaryImageId;
        delete metadata.isBatchRoot;
        delete metadata.imageBatchExpanded;
        delete metadata.errorDetails;
        delete metadata.generationErrorCode;
        delete metadata.resourceReloadAvailable;
        delete metadata.failedPromptFingerprint;
        if (!hasImageBatchResult(root)) metadata.status = "idle";
        return { ...root, metadata };
    }

    const primary = children.find((node) => node.id === root.metadata?.primaryImageId && hasImageBatchResult(node)) || children.find(hasImageBatchResult);
    const loading = children.some((node) => node.metadata?.status === "loading");
    const failed = children.find((node) => node.metadata?.status === "error");
    // 批次父节点只是子任务的投影，不能保留上一轮单图任务的身份/终态。
    const metadata: CanvasNodeMetadata = root.metadata.generationOutputCount ? { ...root.metadata } : resetGenerationTaskMetadata(root.metadata, root.metadata?.status);
    metadata.batchFailedCount = children.filter((node) => node.metadata?.status === "error").length;

    if (primary) {
        metadata.content = primary.metadata?.content;
        metadata.storageKey = primary.metadata?.storageKey;
        metadata.assetId = primary.metadata?.assetId;
        metadata.mimeType = primary.metadata?.mimeType;
        metadata.bytes = primary.metadata?.bytes;
        metadata.naturalWidth = primary.metadata?.naturalWidth;
        metadata.naturalHeight = primary.metadata?.naturalHeight;
        metadata.primaryImageId = primary.id;
        if (primary.metadata?.producedModel) metadata.producedModel = primary.metadata.producedModel;
        else delete metadata.producedModel;
        metadata.status = "success";
        delete metadata.errorDetails;
        delete metadata.generationErrorCode;
        delete metadata.failedPromptFingerprint;
    } else {
        delete metadata.content;
        delete metadata.producedModel;
        delete metadata.storageKey;
        delete metadata.assetId;
        delete metadata.mimeType;
        delete metadata.bytes;
        delete metadata.naturalWidth;
        delete metadata.naturalHeight;
        delete metadata.primaryImageId;
        metadata.status = loading ? "loading" : failed ? "error" : "idle";
        metadata.errorDetails = failed?.metadata?.errorDetails;
        metadata.generationErrorCode = failed?.metadata?.generationErrorCode;
        metadata.resourceReloadAvailable = failed?.metadata?.resourceReloadAvailable;
        metadata.failedPromptFingerprint = failed?.metadata?.failedPromptFingerprint;
    }

    return { ...root, metadata };
}
