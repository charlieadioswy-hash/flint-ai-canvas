import type { CanvasProject } from "@/stores/canvas/use-canvas-store";
import type { CanvasAssistantSession, CanvasConnection, CanvasImageLayer, CanvasNodeData } from "@/types/canvas";
import { normalizeAssetCategory } from "@/lib/asset-category";
import { sameCanvasContent } from "@/lib/canvas/canvas-content";
import { imageLayerCompositeSignature, MAX_GROUP_PIXELS, MAX_IMAGE_LAYERS } from "@/lib/canvas/canvas-image-layers";
import { canvasNodeCanResyncTask } from "@/lib/canvas/canvas-task-state";

export type CanvasStorageTombstones = {
    projects: Record<string, number>;
    nodes: Record<string, Record<string, number>>;
    connections: Record<string, Record<string, number>>;
    sessions: Record<string, Record<string, number>>;
    messages: Record<string, Record<string, Record<string, number>>>;
};

export type CanvasStorageDocument = {
    state: { projects: CanvasProject[] };
    version: number;
    storageRevision: number;
    savedAt?: string;
    journalTokens?: Record<string, number>;
    tombstones: CanvasStorageTombstones;
};

export type CanvasStorageConflict = {
    kind: "project" | "node" | "connection" | "session" | "message";
    id: string;
    projectId?: string;
    sessionId?: string;
    reason?: "concurrent-update";
};

const emptyTombstones = (): CanvasStorageTombstones => ({
    projects: {},
    nodes: {},
    connections: {},
    sessions: {},
    messages: {},
});

function recordOfNumbers(value: unknown) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1])));
}

function nestedRecords(value: unknown) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).map(([key, nested]) => [key, recordOfNumbers(nested)]));
}

function messageRecords(value: unknown) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).map(([projectId, sessions]) => [projectId, nestedRecords(sessions)]));
}

function normalizeTombstones(value: unknown): CanvasStorageTombstones {
    const source = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
    return {
        projects: recordOfNumbers(source.projects),
        nodes: nestedRecords(source.nodes),
        connections: nestedRecords(source.connections),
        sessions: nestedRecords(source.sessions),
        messages: messageRecords(source.messages),
    };
}

export function parseCanvasStorageDocument(value: string | null, fallback: CanvasProject[] = []): CanvasStorageDocument {
    if (!value) {
        return {
            state: { projects: normalizeProjectAssetCategories(fallback) },
            version: 0,
            storageRevision: 0,
            tombstones: emptyTombstones(),
        };
    }
    const parsed = JSON.parse(value) as {
        state?: { projects?: unknown };
        version?: unknown;
        storageRevision?: unknown;
        savedAt?: unknown;
        journalTokens?: unknown;
        tombstones?: unknown;
    };
    if (!Array.isArray(parsed.state?.projects)) throw new Error("画布持久状态无效");
    return {
        state: { projects: normalizeProjectAssetCategories(parsed.state.projects as CanvasProject[]) },
        version: typeof parsed.version === "number" ? parsed.version : 0,
        storageRevision: typeof parsed.storageRevision === "number" && Number.isFinite(parsed.storageRevision) ? parsed.storageRevision : 0,
        savedAt: typeof parsed.savedAt === "string" && parsed.savedAt ? parsed.savedAt : undefined,
        journalTokens: recordOfNumbers(parsed.journalTokens),
        tombstones: normalizeTombstones(parsed.tombstones),
    };
}

function normalizeProjectAssetCategories(projects: CanvasProject[]) {
    return projects.map((project) => {
        let changed = false;
        const nodes = project.nodes.map((node) => {
            const category = node.metadata?.assetCategory;
            if (!category) return node;
            const normalized = normalizeAssetCategory(category);
            if (normalized === category) return node;
            changed = true;
            return { ...node, metadata: { ...node.metadata, assetCategory: normalized } };
        });
        return changed ? { ...project, nodes } : project;
    });
}

export function serializeCanvasStorageDocument(document: CanvasStorageDocument) {
    return JSON.stringify(document);
}

function deepEqual(left: unknown, right: unknown) {
    if (Object.is(left, right)) return true;
    return JSON.stringify(left) === JSON.stringify(right);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function mergeLayerOrder(base: string[], local: string[], durable: string[], onConflict?: () => void) {
    const baseIds = new Set(base);
    const localIds = new Set(local);
    const durableIds = new Set(durable);
    // 一方移除的已有图层不能由另一份快照带回。两方的新图层均按 ID 纳入。
    const survives = (id: string) => !baseIds.has(id) || (localIds.has(id) && durableIds.has(id));
    const originalOrder = base.filter(survives);
    const localOrder = local.filter((id) => baseIds.has(id) && survives(id));
    const durableOrder = durable.filter((id) => baseIds.has(id) && survives(id));
    const localReordered = !deepEqual(originalOrder, localOrder);
    const durableReordered = !deepEqual(originalOrder, durableOrder);
    if (localReordered && durableReordered && !deepEqual(localOrder, durableOrder)) onConflict?.();
    const [primary, secondary] = localReordered && !durableReordered ? [local, durable] : [durable, local];
    const order = [...new Set(primary.filter(survives))];
    const remaining = secondary.filter(survives);
    for (const [index, id] of remaining.entries()) {
        if (order.includes(id)) continue;
        const next = remaining.slice(index + 1).find((candidate) => order.includes(candidate));
        order.splice(next === undefined ? order.length : order.indexOf(next), 0, id);
    }
    return order;
}

function mergeImageLayerGroup(base: Record<string, unknown>, local: Record<string, unknown>, durable: Record<string, unknown>, onConflict?: () => void) {
    const layersById = (value: unknown) => new Map((Array.isArray(value) ? (value as CanvasImageLayer[]) : []).map((layer) => [layer.nodeId, layer]));
    const original = layersById(base.layers);
    const changed = layersById(local.layers);
    const persisted = layersById(durable.layers);
    const order = mergeLayerOrder([...original.keys()], [...changed.keys()], [...persisted.keys()], onConflict);
    return {
        ...mergeRecord(base, local, durable, new Set(["layers"]), onConflict),
        layers: order.map((id) => {
            const localLayer = changed.get(id);
            const durableLayer = persisted.get(id);
            return localLayer && durableLayer ? mergeRecord(original.get(id) || {}, localLayer, durableLayer, new Set(), onConflict) : (localLayer ?? durableLayer);
        }),
    };
}

function mergeValue(base: unknown, local: unknown, durable: unknown, key?: string, onConflict?: () => void): unknown {
    if (deepEqual(local, base)) return durable;
    if (deepEqual(durable, base)) return local;
    if (deepEqual(local, durable)) return local;
    if (key === "updatedAt") return durable;
    if (key === "generationEffectKeys" && Array.isArray(local) && Array.isArray(durable)) {
        return [...new Set([...durable, ...local])];
    }
    if (key === "imageLayerGroup" && isRecord(local) && isRecord(durable) && Array.isArray(local.layers) && Array.isArray(durable.layers)) {
        return mergeImageLayerGroup(isRecord(base) ? base : {}, local, durable, onConflict);
    }
    if (isRecord(base) && isRecord(local) && isRecord(durable)) return mergeRecord(base, local, durable, new Set(), onConflict);
    if (!isRecord(base) && isRecord(local) && isRecord(durable)) return mergeRecord({}, local, durable, new Set(), onConflict);
    onConflict?.();
    return durable;
}

function mergeRecord(base: Record<string, unknown>, local: Record<string, unknown>, durable: Record<string, unknown>, excluded = new Set<string>(), onConflict?: () => void) {
    const merged: Record<string, unknown> = {};
    for (const key of new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(durable)])) {
        if (excluded.has(key)) continue;
        // JSON 会省略 undefined 字段；内存快照必须按相同的字段存在语义合并。
        const baseHas = Object.prototype.hasOwnProperty.call(base, key) && base[key] !== undefined;
        const localHas = Object.prototype.hasOwnProperty.call(local, key) && local[key] !== undefined;
        const durableHas = Object.prototype.hasOwnProperty.call(durable, key) && durable[key] !== undefined;
        if (key === "batchChildIds" && isRecord(local.imageLayerGroup) && isRecord(durable.imageLayerGroup) && Array.isArray(local[key]) && Array.isArray(durable[key])) {
            merged[key] = mergeLayerOrder(Array.isArray(base[key]) ? base[key] : [], local[key], durable[key], onConflict);
            continue;
        }
        if (!localHas && baseHas) {
            if (durableHas && !deepEqual(durable[key], base[key])) {
                onConflict?.();
                merged[key] = durable[key];
            }
            continue;
        }
        if (!localHas) {
            if (durableHas) merged[key] = durable[key];
            continue;
        }
        if (!baseHas) {
            if (!durableHas) merged[key] = local[key];
            else merged[key] = mergeValue(undefined, local[key], durable[key], key, onConflict);
            continue;
        }
        if (!durableHas) {
            if (!deepEqual(local[key], base[key])) {
                onConflict?.();
                merged[key] = local[key];
            }
            continue;
        }
        merged[key] = mergeValue(base[key], local[key], durable[key], key, onConflict);
    }
    return merged;
}

function concurrentConflictRecorder(conflicts: CanvasStorageConflict[], conflict: Omit<CanvasStorageConflict, "reason">) {
    let recorded = false;
    return () => {
        if (recorded) return;
        recorded = true;
        conflicts.push({ ...conflict, reason: "concurrent-update" });
    };
}

function nestedTombstones(parent: Record<string, Record<string, number>>, id: string) {
    return (parent[id] ||= {});
}

function nestedMessageTombstones(parent: CanvasStorageTombstones["messages"], projectId: string, sessionId: string) {
    const sessions = (parent[projectId] ||= {});
    return (sessions[sessionId] ||= {});
}

function mergeEntities<T extends { id: string }>(input: {
    base: T[];
    local: T[];
    durable: T[];
    tombstones: Record<string, number>;
    baseRevision: number;
    nextRevision: number;
    merge: (base: T | undefined, local: T, durable: T) => T;
    conflict: (id: string) => CanvasStorageConflict;
    conflicts: CanvasStorageConflict[];
    /** 数组顺序本身是语义（连线顺序=参考顺序）时，本地改过顺序就按本地顺序落盘。 */
    preserveLocalOrder?: boolean;
}) {
    const baseById = new Map(input.base.map((item) => [item.id, item]));
    const localById = new Map(input.local.map((item) => [item.id, item]));
    const durableById = new Map(input.durable.map((item) => [item.id, item]));
    const result = [...input.durable];
    const resultPositions = new Map(result.map((item, index) => [item.id, index]));

    const remove = (id: string) => {
        const index = resultPositions.get(id);
        if (index === undefined) return;
        result.splice(index, 1);
        resultPositions.clear();
        result.forEach((item, position) => resultPositions.set(item.id, position));
    };
    const set = (item: T) => {
        const index = resultPositions.get(item.id);
        if (index === undefined) {
            resultPositions.set(item.id, result.length);
            result.push(item);
        } else {
            result[index] = item;
        }
    };

    for (const id of new Set([...baseById.keys(), ...localById.keys()])) {
        const base = baseById.get(id);
        const local = localById.get(id);
        const durable = durableById.get(id);

        if (base && !local) {
            // A concurrent durable edit must not be erased by a stale local delete.
            // Keep the durable branch and surface a conflict for the caller.
            if (durable && !deepEqual(base, durable)) {
                input.conflicts.push(input.conflict(id));
                continue;
            }
            remove(id);
            input.tombstones[id] = input.nextRevision;
            continue;
        }
        if (!local || (base && deepEqual(base, local))) continue;

        if (!durable) {
            // base 中存在只能证明本地此前读过它；跨写入者删除由更新的墓碑证明。
            if ((input.tombstones[id] ?? 0) > input.baseRevision) {
                // A local recreation is still user work. Record the concurrent
                // deletion, but keep the node and clear the stale tombstone so a
                // later rebase cannot suppress the same ID forever.
                input.conflicts.push(input.conflict(id));
                delete input.tombstones[id];
                set(local);
                continue;
            }
            delete input.tombstones[id];
            set(local);
            continue;
        }

        delete input.tombstones[id];
        set(input.merge(base, local, durable));
    }

    if (input.preserveLocalOrder) {
        const baseOrder = input.base.map((item) => item.id).filter((id) => localById.has(id));
        const localOrder = input.local.map((item) => item.id).filter((id) => baseById.has(id));
        if (baseOrder.join("\n") !== localOrder.join("\n")) {
            const rank = new Map(input.local.map((item, index) => [item.id, index]));
            result.sort((a, b) => (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER));
        }
    }
    return result;
}

function mergeMessages(input: {
    projectId: string;
    sessionId: string;
    base: CanvasAssistantSession["messages"];
    local: CanvasAssistantSession["messages"];
    durable: CanvasAssistantSession["messages"];
    tombstones: CanvasStorageTombstones;
    baseRevision: number;
    nextRevision: number;
    conflicts: CanvasStorageConflict[];
}) {
    return mergeEntities({
        ...input,
        tombstones: nestedMessageTombstones(input.tombstones.messages, input.projectId, input.sessionId),
        merge: (base, local, durable) =>
            mergeRecord(
                (base || {}) as Record<string, unknown>,
                local as unknown as Record<string, unknown>,
                durable as unknown as Record<string, unknown>,
                new Set(),
                concurrentConflictRecorder(input.conflicts, { kind: "message", id: local.id, projectId: input.projectId, sessionId: input.sessionId }),
            ) as CanvasAssistantSession["messages"][number],
        conflict: (id) => ({ kind: "message", id, projectId: input.projectId, sessionId: input.sessionId }),
    });
}

function mergeSessions(input: {
    projectId: string;
    base: CanvasAssistantSession[];
    local: CanvasAssistantSession[];
    durable: CanvasAssistantSession[];
    tombstones: CanvasStorageTombstones;
    baseRevision: number;
    nextRevision: number;
    conflicts: CanvasStorageConflict[];
}) {
    return mergeEntities({
        ...input,
        tombstones: nestedTombstones(input.tombstones.sessions, input.projectId),
        merge: (base, local, durable) => {
            const merged = mergeRecord(
                (base || {}) as unknown as Record<string, unknown>,
                local as unknown as Record<string, unknown>,
                durable as unknown as Record<string, unknown>,
                new Set(["messages"]),
                concurrentConflictRecorder(input.conflicts, { kind: "session", id: local.id, projectId: input.projectId }),
            ) as unknown as CanvasAssistantSession;
            merged.messages = mergeMessages({
                ...input,
                sessionId: local.id,
                base: base?.messages || [],
                local: local.messages,
                durable: durable.messages,
            });
            return merged;
        },
        conflict: (id) => ({ kind: "session", id, projectId: input.projectId }),
    });
}

function pendingImageLayerGroupId(node: CanvasNodeData | undefined) {
    const metadata = node?.metadata;
    if (!metadata?.imagePromptEditSource?.newLayer || !metadata.imageLayer) return undefined;
    if (metadata.status === "loading" || (metadata.taskClientOperationId && !metadata.taskId) || canvasNodeCanResyncTask(metadata)) return metadata.imageLayer.groupId;
    return undefined;
}

function reconcileMergedImageLayerGroups(nodes: CanvasNodeData[], baseNodes: CanvasNodeData[], local: CanvasProject, durable: CanvasProject, conflicts: CanvasStorageConflict[]) {
    const nodesById = new Map(nodes.map((node) => [node.id, node]));
    const baseById = new Map(baseNodes.map((node) => [node.id, node]));
    const localById = new Map(local.nodes.map((node) => [node.id, node]));
    const durableById = new Map(durable.nodes.map((node) => [node.id, node]));
    const detached = new Map<string, string>();
    const released = new Set<string>();
    const pendingByGroup = new Map<string, string[]>();
    for (const node of nodes) {
        const groupId = pendingImageLayerGroupId(node);
        if (!groupId) continue;
        const pending = pendingByGroup.get(groupId);
        if (pending) pending.push(node.id);
        else pendingByGroup.set(groupId, [node.id]);
    }
    const roots = nodes.map((node) => {
        const metadata = node.metadata;
        const group = metadata?.imageLayerGroup;
        if (!group) return node;
        const base = baseById.get(node.id)?.metadata;
        const localGroup = localById.get(node.id)?.metadata?.imageLayerGroup;
        const durableGroup = durableById.get(node.id)?.metadata?.imageLayerGroup;
        const baseChildren = new Set(base?.batchChildIds);
        const belongsToGroup = (id: string) => {
            const child = nodesById.get(id);
            const owner = child?.metadata?.imageLayer?.groupId ?? child?.metadata?.batchRootId;
            return child && child.id !== node.id && (owner === undefined || owner === node.id);
        };
        let layers = group.layers.filter((layer, index) => belongsToGroup(layer.nodeId) && group.layers.findIndex((item) => item.nodeId === layer.nodeId) === index);
        const batchChildIds = new Set(metadata.batchChildIds?.filter(belongsToGroup));
        const plan = metadata.experimentalLayerPlan;
        const requests = plan?.requests.filter(({ nodeId }) => belongsToGroup(nodeId) && (!baseChildren.has(nodeId) || batchChildIds.has(nodeId)));
        const plannedIds = requests?.map(({ nodeId }) => nodeId) ?? [];
        const claims = new Set([...layers.map(({ nodeId }) => nodeId), ...plannedIds, ...(pendingByGroup.get(node.id) ?? [])]);
        const limit = Math.min(MAX_IMAGE_LAYERS, Math.floor(MAX_GROUP_PIXELS / (group.width * group.height)));
        if (claims.size > limit) {
            const original = new Set([...(base?.imageLayerGroup?.layers.map(({ nodeId }) => nodeId) ?? []), ...(base?.experimentalLayerPlan?.requests.map(({ nodeId }) => nodeId) ?? [])]);
            const isOriginal = (id: string) => original.has(id) || pendingImageLayerGroupId(baseById.get(id)) === node.id;
            const branchClaims = (branch: Map<string, CanvasNodeData>, layerIds: string[] | undefined) => {
                const ids = new Set(layerIds);
                return (id: string) => ids.has(id) || pendingImageLayerGroupId(branch.get(id)) === node.id;
            };
            const localClaims = branchClaims(
                localById,
                localGroup?.layers.map(({ nodeId }) => nodeId),
            );
            const durableClaims = branchClaims(
                durableById,
                durableGroup?.layers.map(({ nodeId }) => nodeId),
            );
            const addedLocally = [...claims].some((id) => !isOriginal(id) && localClaims(id) && !durableClaims(id));
            const addedDurably = [...claims].some((id) => !isOriginal(id) && durableClaims(id) && !localClaims(id));
            if (addedLocally && addedDurably) {
                // 原有图层、历史任务和先落盘的预留优先占用空位。
                const existingTask = (id: string) => {
                    const candidate = nodesById.get(id);
                    return pendingImageLayerGroupId(candidate) === node.id && Boolean(candidate?.metadata?.taskId || candidate?.metadata?.status === "error");
                };
                const kept = new Set([...plannedIds, ...[...claims].filter((id) => isOriginal(id) || durableClaims(id) || existingTask(id))]);
                const overflow = new Set<string>();
                for (const id of claims) {
                    if (kept.has(id)) continue;
                    if (kept.size < limit) {
                        kept.add(id);
                        continue;
                    }
                    overflow.add(id);
                    batchChildIds.delete(id);
                    const child = nodesById.get(id);
                    if (pendingImageLayerGroupId(child) === node.id && !child?.metadata?.taskId && !child?.metadata?.content && !child?.metadata?.storageKey) released.add(id);
                    else detached.set(id, node.id);
                }
                layers = layers.filter(({ nodeId }) => !overflow.has(nodeId));
                if (!conflicts.some((conflict) => conflict.kind === "node" && conflict.id === node.id && conflict.projectId === local.id && conflict.reason === "concurrent-update")) {
                    conflicts.push({ kind: "node", id: node.id, projectId: local.id, reason: "concurrent-update" });
                }
            }
        }
        for (const layer of layers) batchChildIds.add(layer.nodeId);
        for (const { nodeId } of requests || []) batchChildIds.add(nodeId);
        for (const id of baseChildren) {
            if (!batchChildIds.has(id) && belongsToGroup(id)) detached.set(id, node.id);
        }
        const nextGroup = { ...group, layers, incomplete: requests?.length ? group.incomplete : undefined };
        const signature = imageLayerCompositeSignature(
            nextGroup,
            layers.map(({ nodeId }) => nodesById.get(nodeId)!),
        );
        const combinedLayers = !deepEqual(layers, localGroup?.layers) && !deepEqual(layers, durableGroup?.layers);
        const needsCompose = signature !== group.compositeSignature && (group.compositeStatus !== "error" || combinedLayers || !deepEqual(group.layers, layers));
        const nextMetadata = {
            ...metadata,
            imageLayerGroup: needsCompose ? { ...nextGroup, compositeStatus: "updating" as const, compositeError: undefined } : nextGroup,
            batchChildIds: [...batchChildIds],
        };
        if (!requests?.length && (plan || base?.experimentalLayerPlan) && !layers.length && metadata.status === "error" && (metadata.content || metadata.storageKey) && signature === group.compositeSignature) {
            nextMetadata.status = "success";
            nextMetadata.errorDetails = undefined;
        }
        if (plan && requests && requests.length !== plan.requests.length) {
            nextMetadata.experimentalLayerPlan = requests.length ? { ...plan, requests, composedSignature: undefined, errorSignature: undefined } : undefined;
        }
        return deepEqual(nextMetadata, metadata) ? node : { ...node, metadata: nextMetadata };
    });
    const reconciled = roots
        .filter((node) => !released.has(node.id))
        .map((node) => {
            const groupId = detached.get(node.id);
            if (!groupId || (node.metadata?.batchRootId !== groupId && node.metadata?.imageLayer?.groupId !== groupId)) return node;
            // 节点的并发编辑仍可保留为独立图片，已删除的图层归属随合并清除。
            return { ...node, metadata: { ...node.metadata, batchRootId: undefined, imageLayer: undefined, layerExtraction: undefined, imagePromptEditSource: undefined } };
        });
    return { nodes: reconciled, detached, released };
}

function mergeProject(base: CanvasProject | undefined, local: CanvasProject, durable: CanvasProject, document: CanvasStorageDocument, baseRevision: number, nextRevision: number, conflicts: CanvasStorageConflict[]) {
    if (local.revision !== durable.revision && local.revision === base?.revision && sameCanvasContent(base, local)) return { ...durable, viewport: local.viewport };
    const common = {
        projectId: local.id,
        tombstones: document.tombstones,
        baseRevision,
        nextRevision,
        conflicts,
    };
    const merged = mergeRecord(
        (base || {}) as unknown as Record<string, unknown>,
        local as unknown as Record<string, unknown>,
        durable as unknown as Record<string, unknown>,
        new Set(["nodes", "connections", "chatSessions", "revision", "remoteContentHash", "viewport"]),
        concurrentConflictRecorder(conflicts, { kind: "project", id: local.id }),
    ) as unknown as CanvasProject;
    merged.nodes = mergeEntities<CanvasNodeData>({
        ...common,
        base: base?.nodes || [],
        local: local.nodes,
        durable: durable.nodes,
        tombstones: nestedTombstones(document.tombstones.nodes, local.id),
        merge: (baseNode, localNode, durableNode) => {
            let conflictRecorded = false;
            const node = mergeRecord((baseNode || {}) as unknown as Record<string, unknown>, localNode as unknown as Record<string, unknown>, durableNode as unknown as Record<string, unknown>, new Set(), () => {
                if (conflictRecorded) return;
                conflictRecorded = true;
                conflicts.push({ kind: "node", id: localNode.id, projectId: local.id, reason: "concurrent-update" });
            }) as unknown as CanvasNodeData;
            const metadata = node.metadata;
            if (!metadata) return node;
            const rejection = metadata.taskId ? [durableNode.metadata, localNode.metadata, baseNode?.metadata].find((item) => item?.taskId === metadata.taskId && item?.rejectedImageLayerTaskId === metadata.taskId) : undefined;
            if (rejection) {
                // 已拒收的同一个任务不能被旧进度恢复为生成中。
                return {
                    ...node,
                    metadata: {
                        ...metadata,
                        status: "error",
                        taskStatus: rejection.taskStatus,
                        taskStage: rejection.taskStage,
                        errorDetails: rejection.errorDetails,
                        rejectedImageLayerTaskId: rejection.rejectedImageLayerTaskId,
                        resourceReloadAvailable: undefined,
                        taskCanRecoverMedia: undefined,
                    },
                };
            }
            if (!metadata.rejectedImageLayerTaskId) return node;
            const activeTask = [localNode.metadata, durableNode.metadata].find((item) => item?.taskId === metadata.taskId && item?.taskClientOperationId === metadata.taskClientOperationId);
            return {
                ...node,
                metadata: {
                    ...metadata,
                    status: activeTask?.status ?? metadata.status,
                    taskStatus: activeTask?.taskStatus,
                    taskStage: activeTask?.taskStage,
                    errorDetails: activeTask?.errorDetails,
                    resourceReloadAvailable: activeTask?.resourceReloadAvailable,
                    taskCanRecoverMedia: activeTask?.taskCanRecoverMedia,
                    rejectedImageLayerTaskId: undefined,
                },
            };
        },
        conflict: (id) => ({ kind: "node", id, projectId: local.id }),
    });
    const layerGroups = reconcileMergedImageLayerGroups(merged.nodes, base?.nodes || [], local, durable, conflicts);
    merged.nodes = layerGroups.nodes;
    for (const id of layerGroups.released) nestedTombstones(document.tombstones.nodes, local.id)[id] = nextRevision;
    merged.connections = mergeEntities<CanvasConnection>({
        ...common,
        base: base?.connections || [],
        local: local.connections,
        durable: durable.connections,
        tombstones: nestedTombstones(document.tombstones.connections, local.id),
        merge: (baseConnection, localConnection, durableConnection) =>
            mergeRecord(
                (baseConnection || {}) as unknown as Record<string, unknown>,
                localConnection as unknown as Record<string, unknown>,
                durableConnection as unknown as Record<string, unknown>,
                new Set(),
                concurrentConflictRecorder(conflicts, { kind: "connection", id: localConnection.id, projectId: local.id }),
            ) as unknown as CanvasConnection,
        conflict: (id) => ({ kind: "connection", id, projectId: local.id }),
        preserveLocalOrder: true,
    }).filter((connection) => !layerGroups.released.has(connection.fromNodeId) && !layerGroups.released.has(connection.toNodeId) && layerGroups.detached.get(connection.toNodeId) !== connection.fromNodeId);
    merged.chatSessions = mergeSessions({
        ...common,
        base: base?.chatSessions || [],
        local: local.chatSessions,
        durable: durable.chatSessions,
    });
    merged.revision = local.revision ?? durable.revision;
    merged.viewport = local.viewport;
    // A cloud snapshot written to IndexedDB is still a clean snapshot. Preserve
    // its proof only when merging did not introduce content from another branch.
    merged.remoteContentHash = (sameCanvasContent(merged, local) && local.remoteContentHash) || (sameCanvasContent(merged, durable) && durable.remoteContentHash) || undefined;
    return merged;
}

export function rebaseCanvasProjects(input: { document: CanvasStorageDocument; baseProjects: CanvasProject[]; localProjects: CanvasProject[]; baseRevision: number }) {
    const document: CanvasStorageDocument = {
        ...input.document,
        state: { projects: input.document.state.projects },
        storageRevision: input.document.storageRevision,
        tombstones: normalizeTombstones(input.document.tombstones),
    };
    const nextRevision = document.storageRevision + 1;
    const conflicts: CanvasStorageConflict[] = [];
    document.state.projects = mergeEntities<CanvasProject>({
        base: input.baseProjects,
        local: input.localProjects,
        durable: document.state.projects,
        tombstones: document.tombstones.projects,
        baseRevision: input.baseRevision,
        nextRevision,
        merge: (base, local, durable) => mergeProject(base, local, durable, document, input.baseRevision, nextRevision, conflicts),
        conflict: (id) => ({ kind: "project", id }),
        conflicts,
    });
    document.storageRevision = nextRevision;
    return { document, conflicts };
}
