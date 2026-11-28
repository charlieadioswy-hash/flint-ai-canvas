import type { Dispatch, SetStateAction } from "react";

import { applyMaterializedGenerationTaskResultToNodes, generationTaskInput, isCurrentCanvasLayerTask } from "@/lib/canvas/canvas-generation-task-sync";
import { isCanvasImageLayerRegeneration } from "@/lib/canvas/canvas-task-state";
import { commitCanvasGenerationResult, completedGenerationObservationBase, generationVersionPromotion, setCanvasGenerationPrimary } from "@/lib/canvas/canvas-generation-result";
import { reconcileImageBatchRoot } from "@/lib/canvas/canvas-image-batch-retry";
import { imageLayerCompositeSignature, imageLayerGroupCapacityError } from "@/lib/canvas/canvas-image-layers";
import { findCanvasNodeAsset, requiresMaterializedCanvasAsset } from "@/lib/canvas/canvas-node-asset";
import { sameCanvasContent } from "@/lib/canvas/canvas-content";
import { parseCanvasStorageDocument, rebaseCanvasProjects, serializeCanvasStorageDocument } from "@/lib/canvas/canvas-storage-revision";
import { localForageStorageForScope } from "@/lib/localforage-storage";
import { getActiveUserScope } from "@/lib/user-scope";
import type { GenerationTask, GenerationTaskOutput } from "@/services/api/task-center";
import { generationEffectApplied } from "@/services/generation-consumer-dedupe";
import { ensureCanvasNodeAsset } from "@/services/project-asset-sync";
import { flushAssetStorePersistence, useAssetStore } from "@/stores/use-asset-store";
import {
    CANVAS_STORE_KEY,
    canvasStoreStorageRevision,
    commitPendingCanvasStorePersistenceLocked,
    flushCanvasStorePersistence,
    pendingCanvasStorePersistence,
    rebasePendingCanvasStorePersistenceAfterGenerationCommitLocked,
    reconcileCanvasGenerationFailure,
    recordCanvasStorageDocument,
    registerCanvasGenerationPersistenceAttempt,
    useCanvasStore,
    withCanvasStorePersistenceLock,
    withCanvasStorePersistenceSuppressed,
    type CanvasProject,
} from "@/stores/canvas/use-canvas-store";
import type { CanvasAssistantSession, CanvasConnection, CanvasNodeData } from "@/types/canvas";

function throwIfAborted(signal?: AbortSignal) {
    if (signal?.aborted) throw new DOMException("The operation was aborted", "AbortError");
}

export class CanvasGenerationDurableAckError extends Error {
    readonly cause: unknown;

    constructor(cause: unknown) {
        super(cause instanceof Error ? cause.message : "画布生成副作用持久化失败");
        this.name = "CanvasGenerationDurableAckError";
        this.cause = cause;
    }
}

export function isCanvasGenerationDurableAckError(error: unknown): error is CanvasGenerationDurableAckError {
    return error instanceof CanvasGenerationDurableAckError;
}

// ACT: 完整交付流程由调用方的 consumer 管理，覆盖素材落盘及后续画布提交。
export async function prepareCanvasMediaNodeAsset(projectId: string, node: CanvasNodeData, signal?: AbortSignal): Promise<CanvasNodeData> {
    throwIfAborted(signal);
    try {
        const assetId = node.metadata?.assetId;
        if (assetId && findCanvasNodeAsset(useAssetStore.getState().assets, node, projectId)?.id === assetId) return node;
        if (requiresMaterializedCanvasAsset(node)) throw new Error("生成结果尚未绑定已物化素材，请重新读取结果");
        const project = useCanvasStore.getState().projects.find((item) => item.id === projectId);
        if (!project) throw new Error("画布项目已不存在，无法登记结果素材");
        const asset = await ensureCanvasNodeAsset({ canvasId: projectId, domainProjectId: project.projectId, node, source: node.metadata?.taskId ? "canvas-generation" : "canvas-manual", signal });
        await flushAssetStorePersistence();
        throwIfAborted(signal);
        return { ...node, metadata: { ...node.metadata, assetId: asset.assetId } };
    } catch (error) {
        if (error instanceof Error && error.name === "AbortError") throw error;
        throw new CanvasGenerationDurableAckError(error);
    }
}

function reconcileMaskBatchRoot(nodes: CanvasNodeData[], rootId?: string) {
    if (!rootId) return nodes;
    return nodes.map((root) => {
        if (root.id !== rootId) return root;
        const reconciled = reconcileImageBatchRoot(root, nodes);
        const primary = nodes.find((child) => child.id === reconciled.metadata?.primaryImageId);
        return primary && !root.metadata?.manualSize ? { ...reconciled, width: primary.width, height: primary.height } : reconciled;
    });
}

type CanvasGenerationLiveProjectState = Pick<CanvasProject, "nodes" | "connections" | "chatSessions" | "activeChatId">;
type CanvasGenerationLiveProjectAdapter = {
    read: () => CanvasGenerationLiveProjectState;
    write: (state: CanvasGenerationLiveProjectState) => void;
};

export function createCanvasGenerationLiveProjectAdapter(input: {
    nodesRef: { current: CanvasNodeData[] };
    connectionsRef: { current: CanvasConnection[] };
    chatSessionsRef: { current: CanvasAssistantSession[] };
    activeChatIdRef: { current: string | null };
    setNodes: Dispatch<SetStateAction<CanvasNodeData[]>>;
    setConnections: Dispatch<SetStateAction<CanvasConnection[]>>;
    setChatSessions: Dispatch<SetStateAction<CanvasAssistantSession[]>>;
    setActiveChatId: Dispatch<SetStateAction<string | null>>;
}): CanvasGenerationLiveProjectAdapter {
    return {
        read: () => ({ nodes: input.nodesRef.current, connections: input.connectionsRef.current, chatSessions: input.chatSessionsRef.current, activeChatId: input.activeChatIdRef.current }),
        write: (state) => {
            input.nodesRef.current = state.nodes;
            input.connectionsRef.current = state.connections;
            input.chatSessionsRef.current = state.chatSessions;
            input.activeChatIdRef.current = state.activeChatId;
            input.setNodes(state.nodes);
            input.setConnections(state.connections);
            input.setChatSessions(state.chatSessions);
            input.setActiveChatId(state.activeChatId);
        },
    };
}

const canvasGenerationLiveAdapters = new Map<string, CanvasGenerationLiveProjectAdapter>();

function canvasGenerationLiveAdapterKey(scope: string, projectId: string) {
    return `${scope}\0${projectId}`;
}

export function registerCanvasGenerationLiveProject(input: { scope: string; projectId: string; adapter: CanvasGenerationLiveProjectAdapter }) {
    const key = canvasGenerationLiveAdapterKey(input.scope, input.projectId);
    canvasGenerationLiveAdapters.set(key, input.adapter);
    return () => {
        if (canvasGenerationLiveAdapters.get(key) === input.adapter) canvasGenerationLiveAdapters.delete(key);
    };
}

function reconcileCanvasGenerationLiveProject(scope: string, durableDocument: ReturnType<typeof parseCanvasStorageDocument>, baseProject: CanvasProject, attemptedProject: CanvasProject) {
    const adapter = canvasGenerationLiveAdapters.get(canvasGenerationLiveAdapterKey(scope, attemptedProject.id));
    if (!adapter) return;
    const durableProject = durableDocument.state.projects.find((project) => project.id === attemptedProject.id);
    if (!durableProject) return;
    const live = adapter.read();
    const liveProject: CanvasProject = { ...attemptedProject, ...live };
    const rebased = rebaseCanvasProjects({
        document: { ...durableDocument, state: { projects: [durableProject] } },
        baseProjects: [attemptedProject],
        localProjects: [liveProject],
        baseRevision: durableDocument.storageRevision,
    });
    const reconciled = rebased.document.state.projects.find((project) => project.id === attemptedProject.id) ?? durableProject;
    adapter.write({ nodes: reconciled.nodes, connections: reconciled.connections, chatSessions: reconciled.chatSessions, activeChatId: reconciled.activeChatId });
}

type GeneratedImageLayerAttachment = { rootId: string; nodeId: string; width: number; height: number };

export async function persistCanvasImageLayerSubmission(reservation: GeneratedImageLayerAttachment & { scope: string; projectId: string; operationId: string }, persist: () => Promise<void>) {
    const { scope, projectId, rootId, nodeId, width, height, operationId } = reservation;
    await persist();
    await withCanvasStorePersistenceLock(
        scope,
        async (guard) => {
            if (scope !== getActiveUserScope()) throw new DOMException("账号已切换", "AbortError");
            const storage = localForageStorageForScope(scope, guard);
            const document = parseCanvasStorageDocument(await storage.getItem(CANVAS_STORE_KEY));
            const nodes = document.state.projects.find((project) => project.id === projectId)?.nodes ?? [];
            const root = nodes.find((node) => node.id === rootId);
            const group = root?.metadata?.imageLayerGroup;
            if (!root || !group || group.width !== width || group.height !== height) throw new Error("图层组已变化，请重新开始生成。");
            // 并发保存可能释放当前候选。只有最新落盘的容量预留允许提交任务。
            const capacityError = imageLayerGroupCapacityError(root, nodes, nodeId);
            if (capacityError) throw new Error(capacityError);
            const candidate = nodes.find((node) => node.id === nodeId)?.metadata;
            if (candidate?.imageLayer?.groupId !== rootId || candidate.imagePromptEditSource?.nodeId !== nodeId || !candidate.imagePromptEditSource.newLayer || candidate.taskClientOperationId !== operationId) {
                throw new Error("图层生成操作已变化，请重新打开画布后再试。");
            }
        },
        { requireCrossRealmLock: true },
    );
}

export function attachGeneratedImageLayer(nodes: CanvasNodeData[], attachment?: GeneratedImageLayerAttachment): CanvasNodeData[] {
    if (!attachment) return nodes;
    const { rootId, nodeId, width, height } = attachment;
    const root = nodes.find((node) => node.id === rootId);
    const member = nodes.find((node) => node.id === nodeId);
    const group = root?.metadata?.imageLayerGroup;
    if (!root || !group || group.width !== width || group.height !== height || member?.metadata?.imageLayer?.groupId !== rootId || !member.metadata.storageKey || member.metadata.status !== "success") {
        throw new Error("图层组或已生成的图层已变化，请重新读取原任务。");
    }
    if (group.layers.some((layer) => layer.nodeId === nodeId)) return nodes;
    // 回填由持久化锁裁决实际空位，旧画布的多个待处理任务不能互相阻塞。
    const capacityError = imageLayerGroupCapacityError(root, nodes, nodeId, { includePending: false });
    if (capacityError) throw new Error(capacityError);
    return nodes.map((node) =>
        node.id === rootId
            ? {
                  ...node,
                  metadata: {
                      ...node.metadata,
                      imageLayerGroup: { ...group, layers: [...group.layers, { nodeId, x: 0, y: 0, visible: true }] },
                      batchChildIds: [...new Set([...(node.metadata?.batchChildIds || group.layers.map((layer) => layer.nodeId)), nodeId])],
                  },
              }
            : node,
    );
}

function connectGeneratedImageLayer(connections: CanvasConnection[], { rootId, nodeId }: GeneratedImageLayerAttachment): CanvasConnection[] {
    if (connections.some((connection) => connection.fromNodeId === rootId && connection.toNodeId === nodeId)) return connections;
    return [...connections, { id: `image-layer:${nodeId}`, fromNodeId: rootId, toNodeId: nodeId }];
}

export async function applyCanvasGenerationTaskNodeEffect(input: {
    projectId: string;
    nodeId: string;
    task: GenerationTask;
    output: GenerationTaskOutput;
    effectKey: string;
    signal?: AbortSignal;
    nodesRef: { current: CanvasNodeData[] };
    setNodes: Dispatch<SetStateAction<CanvasNodeData[]>>;
}) {
    throwIfAborted(input.signal);
    const scope = getActiveUserScope();
    const snapshot = input.nodesRef.current;
    const before = snapshot.find((node) => node.id === input.nodeId);
    if (!before) throw new Error("画布中找不到对应任务节点");
    const isCurrentTask = (nodes: CanvasNodeData[]) =>
        isCurrentCanvasLayerTask(
            nodes.find((node) => node.id === input.nodeId),
            input.task,
        );
    if (!isCurrentTask(snapshot)) throw new DOMException("图层已绑定其他生成任务", "AbortError");
    const editedLayer = isCanvasImageLayerRegeneration(before) ? before.metadata?.imageLayer : undefined;
    const editGroup = editedLayer && snapshot.find((node) => node.id === editedLayer.groupId)?.metadata?.imageLayerGroup;
    const imageLayerAttachment = editedLayer && editGroup && before.metadata?.imagePromptEditSource?.newLayer ? { rootId: editedLayer.groupId, nodeId: before.id, width: editGroup.width, height: editGroup.height } : undefined;
    const groupSignature = before.metadata?.imageLayerGroup ? imageLayerCompositeSignature(before.metadata.imageLayerGroup, snapshot) : undefined;
    const groupChanged = (nodes: CanvasNodeData[]) => {
        if (editedLayer) {
            const member = nodes.find((node) => node.id === input.nodeId)?.metadata?.imageLayer;
            const group = nodes.find((node) => node.id === editedLayer.groupId)?.metadata?.imageLayerGroup;
            return (
                !member ||
                member.groupId !== editedLayer.groupId ||
                member.kind !== editedLayer.kind ||
                !group ||
                (!imageLayerAttachment && !group.layers.some((layer) => layer.nodeId === input.nodeId)) ||
                group.width !== editGroup?.width ||
                group.height !== editGroup?.height
            );
        }
        if (!groupSignature) return false;
        const group = nodes.find((node) => node.id === input.nodeId)?.metadata?.imageLayerGroup;
        return !group || imageLayerCompositeSignature(group, nodes) !== groupSignature;
    };
    const applied = await applyMaterializedGenerationTaskResultToNodes(snapshot, input.task, input.output, input.effectKey, input.nodeId);
    if (!applied.updated || !applied.node) throw new Error("画布中找不到对应任务节点");
    throwIfAborted(input.signal);
    const node = await prepareCanvasMediaNodeAsset(input.projectId, applied.node, input.signal);
    const additionalNodes = await Promise.all(applied.additionalNodes.map((child) => prepareCanvasMediaNodeAsset(input.projectId, child, input.signal)));
    throwIfAborted(input.signal);
    const imageBatchRootId = ["mask", "region"].includes(generationTaskInput(input.task)?.metadata?.edit || "") ? before.metadata?.batchRootId : undefined;
    const previousNodes = input.nodesRef.current;
    if (!isCurrentTask(previousNodes)) throw new DOMException("图层已绑定其他生成任务", "AbortError");
    if (groupChanged(previousNodes)) throw new CanvasGenerationDurableAckError(new Error("图层已修改，请按当前图层重新读取结果"));
    const options = { deferPromptEditPromotion: true };
    const nodes = commitCanvasGenerationResult(previousNodes, before, node, input.task.id, additionalNodes, options);
    const liveNode = previousNodes.find((item) => item.id === input.nodeId);
    const completedNode = nodes.find((item) => item.id === input.nodeId);
    const versionPromotion = !editedLayer && liveNode && completedNode?.metadata?.imagePromptEditSource ? generationVersionPromotion(liveNode, completedNode) : undefined;
    const adapter = imageLayerAttachment ? canvasGenerationLiveAdapters.get(canvasGenerationLiveAdapterKey(scope, input.projectId)) : undefined;
    const editorState = adapter?.read();
    const liveAttachment = imageLayerAttachment
        ? {
              editor: adapter && editorState?.nodes === previousNodes ? { adapter, previous: editorState } : undefined,
              previousNodes,
              readNodes: () => input.nodesRef.current,
              writeNodes: input.setNodes,
              canApply: (nodes: CanvasNodeData[]) => !groupChanged(nodes) && isCurrentTask(nodes),
          }
        : undefined;
    let persistedProject: CanvasProject;
    try {
        persistedProject = await persistCanvasGenerationEffect({
            projectId: input.projectId,
            effectKey: input.effectKey,
            previousNodes,
            nodes,
            imageBatchRootId,
            imageLayerAttachment,
            liveAttachment,
            nodeTask: { nodeId: input.nodeId, task: input.task },
            versionPromotion,
            completedTaskId: input.task.status === "succeeded" ? input.task.id : undefined,
            signal: input.signal,
        });
    } catch (error) {
        if (error instanceof Error && error.name === "AbortError") throw error;
        throw new CanvasGenerationDurableAckError(error);
    }
    throwIfAborted(input.signal);
    if (imageLayerAttachment) {
        if (scope !== getActiveUserScope()) throw new DOMException("账号已切换", "AbortError");
        return;
    }
    // 持久化已完成；最后一次 await 之后仍按节点合并，保留期间发生的编辑。
    input.setNodes((current) => {
        if (groupChanged(current) || !isCurrentTask(current)) return current;
        const committed = reconcileMaskBatchRoot(commitCanvasGenerationResult(current, before, node, input.task.id, additionalNodes, options), imageBatchRootId);
        const primary = versionPromotion && persistedProject.nodes.find((item) => (item.metadata?.versionOfNodeId || item.id) === versionPromotion.rootId && item.metadata?.versionPrimary);
        return primary && committed.some((item) => item.id === primary.id) ? setCanvasGenerationPrimary(committed, { rootId: versionPromotion.rootId, nodeId: primary.id }) : committed;
    });
}

export async function persistCanvasOperationContinuationEffect(input: {
    projectId: string;
    nodeId: string;
    continuation: NonNullable<NonNullable<CanvasNodeData["metadata"]>["agentGenerationContinuation"]>;
    effectKey: string;
    signal?: AbortSignal;
    previousNodes?: CanvasNodeData[];
    nodesRef: { current: CanvasNodeData[] };
    setNodes: Dispatch<SetStateAction<CanvasNodeData[]>>;
}) {
    throwIfAborted(input.signal);
    const previousNodes = input.previousNodes ?? input.nodesRef.current;
    const currentNodes = input.nodesRef.current;
    const currentNode = currentNodes.find((node) => node.id === input.nodeId);
    if (!currentNode) throw new Error("画布中找不到 Agent continuation 节点");
    if (generationEffectApplied(currentNode.metadata || {}, input.effectKey) && currentNode.metadata?.agentGenerationContinuation?.status === "completed") return;

    const nodes = currentNodes.map((node) =>
        node.id === input.nodeId
            ? {
                  ...node,
                  metadata: {
                      ...node.metadata,
                      agentGenerationContinuation: input.continuation,
                      generationEffectKeys: Array.from(new Set([...(node.metadata?.generationEffectKeys || []), input.effectKey])),
                  },
              }
            : node,
    );
    let persistedProject: CanvasProject;
    try {
        persistedProject = await persistCanvasGenerationEffect({
            projectId: input.projectId,
            effectKey: input.effectKey,
            previousNodes,
            nodes,
            signal: input.signal,
        });
    } catch (error) {
        if (error instanceof Error && error.name === "AbortError") throw error;
        throw new CanvasGenerationDurableAckError(error);
    }
    input.nodesRef.current = persistedProject.nodes;
    input.setNodes(persistedProject.nodes);
}

type CinematicCanvasRollbackState = Pick<CanvasProject, "nodes" | "connections">;

type IdentifiedCanvasEntity = { id: string };

function sameCanvasEntity(left: unknown, right: unknown) {
    return JSON.stringify(left) === JSON.stringify(right);
}

function reconcileCinematicEntities<T extends IdentifiedCanvasEntity>(previous: T[], attempted: T[], live: T[]): T[] {
    const previousById = new Map(previous.map((entity) => [entity.id, entity]));
    const attemptedById = new Map(attempted.map((entity) => [entity.id, entity]));
    const cinematicIds = new Set<string>();
    for (const id of new Set([...previousById.keys(), ...attemptedById.keys()])) {
        if (!sameCanvasEntity(previousById.get(id), attemptedById.get(id))) cinematicIds.add(id);
    }

    const reconciled: T[] = [];
    const included = new Set<string>();
    for (const liveEntity of live) {
        if (!cinematicIds.has(liveEntity.id)) {
            reconciled.push(liveEntity);
            included.add(liveEntity.id);
            continue;
        }
        const previousEntity = previousById.get(liveEntity.id);
        if (!previousEntity) {
            // A generated entity may have been created after the previous
            // snapshot. Keep the live branch visible so an ACK failure does not
            // turn a recoverable local result into a silent deletion.
            reconciled.push(liveEntity);
            included.add(liveEntity.id);
            continue;
        }
        reconciled.push(previousEntity);
        included.add(previousEntity.id);
    }

    for (let previousIndex = 0; previousIndex < previous.length; previousIndex += 1) {
        const previousEntity = previous[previousIndex]!;
        if (!cinematicIds.has(previousEntity.id) || included.has(previousEntity.id)) continue;
        let insertAt = reconciled.length;
        for (let index = previousIndex - 1; index >= 0; index -= 1) {
            const predecessorIndex = reconciled.findIndex((entity) => entity.id === previous[index]!.id);
            if (predecessorIndex >= 0) {
                insertAt = predecessorIndex + 1;
                break;
            }
        }
        if (insertAt === reconciled.length) {
            for (let index = previousIndex + 1; index < previous.length; index += 1) {
                const successorIndex = reconciled.findIndex((entity) => entity.id === previous[index]!.id);
                if (successorIndex >= 0) {
                    insertAt = successorIndex;
                    break;
                }
            }
        }
        reconciled.splice(insertAt, 0, previousEntity);
        included.add(previousEntity.id);
    }
    return reconciled;
}

function reconcileCinematicAckFailureCanvas(input: {
    previousNodes: CanvasNodeData[];
    attemptedNodes: CanvasNodeData[];
    liveNodes: CanvasNodeData[];
    previousConnections: CanvasConnection[];
    attemptedConnections: CanvasConnection[];
    liveConnections: CanvasConnection[];
}): CinematicCanvasRollbackState {
    return {
        nodes: reconcileCinematicEntities(input.previousNodes, input.attemptedNodes, input.liveNodes),
        connections: reconcileCinematicEntities(input.previousConnections, input.attemptedConnections, input.liveConnections),
    };
}

function reconcileCinematicActiveChatId(previous: string | null, attempted: string | null, live: string | null) {
    return live === attempted ? previous : live;
}

function reconcileCinematicAckFailureSessions(input: { previous: CanvasAssistantSession[]; attempted: CanvasAssistantSession[]; live: CanvasAssistantSession[]; effectKey: string }) {
    const previousById = new Map(input.previous.map((session) => [session.id, session]));
    const attemptedById = new Map(input.attempted.map((session) => [session.id, session]));
    return input.live.map((liveSession) => {
        const previousSession = previousById.get(liveSession.id);
        const attemptedSession = attemptedById.get(liveSession.id);
        if (!previousSession || !attemptedSession || !generationEffectApplied(attemptedSession, input.effectKey) || generationEffectApplied(previousSession, input.effectKey)) return liveSession;

        const pendingMessageId = previousSession.pendingBackendSession?.messageId;
        let messages = liveSession.messages;
        if (pendingMessageId) {
            const pendingMessage = previousSession.messages.find((message) => message.id === pendingMessageId);
            if (pendingMessage) {
                let replaced = false;
                messages = liveSession.messages.map((message) => {
                    if (message.id !== pendingMessageId) return message;
                    replaced = true;
                    return pendingMessage;
                });
                if (!replaced) {
                    const previousIndex = Math.max(
                        0,
                        previousSession.messages.findIndex((message) => message.id === pendingMessageId),
                    );
                    const insertAt = Math.min(previousIndex, messages.length);
                    messages = [...messages.slice(0, insertAt), pendingMessage, ...messages.slice(insertAt)];
                }
            }
        }

        const generationEffectKeys = Array.from(new Set([...(previousSession.generationEffectKeys || []), ...(liveSession.generationEffectKeys || []).filter((key) => key !== input.effectKey)]));
        const restored: CanvasAssistantSession = {
            ...liveSession,
            pendingBackendSession: previousSession.pendingBackendSession,
            messages,
            updatedAt: liveSession.updatedAt === attemptedSession.updatedAt ? previousSession.updatedAt : liveSession.updatedAt,
        };
        if (generationEffectKeys.length) restored.generationEffectKeys = generationEffectKeys;
        else delete restored.generationEffectKeys;
        return restored;
    });
}

export async function persistCanvasCinematicSessionContinuationEffect(input: {
    projectId: string;
    effectKey: string;
    previousNodes: CanvasNodeData[];
    nodes: CanvasNodeData[];
    previousConnections: CanvasConnection[];
    connections: CanvasConnection[];
    previousChatSessions: CanvasAssistantSession[];
    chatSessions: CanvasAssistantSession[];
    previousActiveChatId: string | null;
    activeChatId: string | null;
    signal?: AbortSignal;
    readLiveSessionState: () => { sessions: CanvasAssistantSession[]; activeChatId: string | null };
    restoreLiveSessions: (sessions: CanvasAssistantSession[], activeChatId: string | null) => void;
    restoreLiveSnapshot?: (state: CinematicCanvasRollbackState) => void;
}) {
    const scope = getActiveUserScope();
    const liveAdapter = canvasGenerationLiveAdapters.get(canvasGenerationLiveAdapterKey(scope, input.projectId));
    const initialLive = liveAdapter?.read();
    const safeOrdinaryState = reconcileCinematicAckFailureCanvas({
        previousNodes: input.previousNodes,
        attemptedNodes: input.nodes,
        liveNodes: initialLive?.nodes ?? input.nodes,
        previousConnections: input.previousConnections,
        attemptedConnections: input.connections,
        liveConnections: initialLive?.connections ?? input.connections,
    });
    const safeOrdinaryActiveChatId = reconcileCinematicActiveChatId(input.previousActiveChatId, input.activeChatId, initialLive?.activeChatId ?? input.activeChatId);
    if (getActiveUserScope() === scope) {
        useCanvasStore.getState().updateProject(input.projectId, { ...safeOrdinaryState, activeChatId: safeOrdinaryActiveChatId });
    }

    try {
        return await persistCanvasGenerationEffect({
            projectId: input.projectId,
            effectKey: input.effectKey,
            previousNodes: input.previousNodes,
            nodes: input.nodes,
            previousConnections: input.previousConnections,
            connections: input.connections,
            previousChatSessions: input.previousChatSessions,
            chatSessions: input.chatSessions,
            previousActiveChatId: input.previousActiveChatId,
            activeChatId: input.activeChatId,
            signal: input.signal,
        });
    } catch (error) {
        const latestLive = liveAdapter?.read();
        const liveSessionState = input.readLiveSessionState();
        const reconciledSessions = reconcileCinematicAckFailureSessions({
            previous: input.previousChatSessions,
            attempted: input.chatSessions,
            live: liveSessionState.sessions,
            effectKey: input.effectKey,
        });
        const reconciledActiveChatId = reconcileCinematicActiveChatId(input.previousActiveChatId, input.activeChatId, liveSessionState.activeChatId);
        const reconciledCanvas = reconcileCinematicAckFailureCanvas({
            previousNodes: input.previousNodes,
            attemptedNodes: input.nodes,
            liveNodes: latestLive?.nodes ?? input.nodes,
            previousConnections: input.previousConnections,
            attemptedConnections: input.connections,
            liveConnections: latestLive?.connections ?? input.connections,
        });
        if (liveAdapter && latestLive) {
            liveAdapter.write({ ...latestLive, nodes: reconciledCanvas.nodes, connections: reconciledCanvas.connections, chatSessions: reconciledSessions, activeChatId: reconciledActiveChatId });
        }
        input.restoreLiveSnapshot?.(reconciledCanvas);
        if (getActiveUserScope() === scope) {
            useCanvasStore.getState().updateProject(input.projectId, { ...reconciledCanvas, chatSessions: reconciledSessions, activeChatId: reconciledActiveChatId });
            try {
                await flushCanvasStorePersistence();
            } catch {
                // 保留 latest safe snapshot 给后续普通 persistence retry；原始 generation ack 错误仍是本次退出语义。
            }
        }
        input.restoreLiveSessions(reconciledSessions, reconciledActiveChatId);
        if (error instanceof Error && error.name === "AbortError") throw error;
        throw new CanvasGenerationDurableAckError(error);
    }
}

export type CanvasGenerationEffectInput = {
    projectId: string;
    effectKey: string;
    completedTaskId?: string;
    imageBatchRootId?: string;
    imageLayerAttachment?: GeneratedImageLayerAttachment;
    liveAttachment?: {
        editor?: { adapter: CanvasGenerationLiveProjectAdapter; previous: CanvasGenerationLiveProjectState };
        previousNodes: CanvasNodeData[];
        readNodes(): CanvasNodeData[];
        writeNodes: Dispatch<SetStateAction<CanvasNodeData[]>>;
        canApply(nodes: CanvasNodeData[]): boolean;
    };
    nodeTask?: { nodeId: string; task: GenerationTask };
    versionPromotion?: { rootId: string; nodeId: string };
    previousNodes?: CanvasNodeData[];
    nodes?: CanvasNodeData[];
    previousConnections?: CanvasConnection[];
    connections?: CanvasConnection[];
    previousChatSessions?: CanvasAssistantSession[];
    chatSessions?: CanvasAssistantSession[];
    previousActiveChatId?: string | null;
    activeChatId?: string | null;
    signal?: AbortSignal;
};

function generationProjectDelta(input: CanvasGenerationEffectInput, memoryProject: CanvasProject) {
    const stampedNodes = (input.nodes || []).filter((node) => generationEffectApplied(node.metadata || {}, input.effectKey));
    const stampedSessions = (input.chatSessions || []).filter((session) => generationEffectApplied(session, input.effectKey));

    if (input.connections && !input.previousConnections) throw new Error("生成副作用缺少连接前置快照");

    const baseProject: CanvasProject = {
        ...memoryProject,
        nodes: input.previousNodes ?? [],
        connections: input.previousConnections ?? [],
        chatSessions: input.previousChatSessions ?? [],
        activeChatId: input.previousActiveChatId !== undefined ? input.previousActiveChatId : memoryProject.activeChatId,
    };
    const localProject: CanvasProject = {
        ...baseProject,
        nodes: input.nodes ? (input.previousNodes ? input.nodes : stampedNodes) : baseProject.nodes,
        connections: input.connections ?? baseProject.connections,
        chatSessions: input.chatSessions ? (input.previousChatSessions ? input.chatSessions : stampedSessions) : baseProject.chatSessions,
        activeChatId: input.activeChatId !== undefined ? input.activeChatId : baseProject.activeChatId,
        updatedAt: new Date().toISOString(),
    };
    return { baseProject, localProject, stamped: stampedNodes.length > 0 || stampedSessions.length > 0 };
}

function rebaseCommittedCanvasGenerationOntoLiveProject(
    scope: string,
    projectId: string,
    committedDocument: ReturnType<typeof parseCanvasStorageDocument>,
    liveBaseProject: CanvasProject,
    baseRevision: number,
    liveAttachment?: CanvasGenerationEffectInput["liveAttachment"],
    signal?: AbortSignal,
) {
    const committedProject = committedDocument.state.projects.find((project) => project.id === projectId);
    if (!committedProject) return undefined;
    const storeProject = getActiveUserScope() === scope ? useCanvasStore.getState().projects.find((project) => project.id === projectId) : undefined;
    const liveAdapter = canvasGenerationLiveAdapters.get(canvasGenerationLiveAdapterKey(scope, projectId));
    if (liveAttachment) {
        const { editor } = liveAttachment;
        const canPublish = !signal?.aborted && scope === getActiveUserScope() && (!editor || liveAdapter === editor.adapter);
        const editorState = canPublish ? editor?.adapter.read() : undefined;
        const nodes = canPublish ? (editorState?.nodes ?? liveAttachment.readNodes()) : undefined;
        const canApply = nodes !== undefined && liveAttachment.canApply(nodes);
        // The storage lock already decided which layer gets the slot. Merge
        // editor changes into the committed snapshot and publish it directly.
        const baseProject = {
            ...liveBaseProject,
            ...(canApply && { nodes: liveAttachment.previousNodes, connections: editor?.previous.connections ?? liveBaseProject.connections }),
        };
        const liveProject = {
            ...(storeProject ?? baseProject),
            nodes: canApply ? nodes : (storeProject?.nodes ?? baseProject.nodes),
            connections: canApply && editorState ? editorState.connections : (storeProject?.connections ?? baseProject.connections),
            // The editor may already have observed a change its autosave has yet to enqueue.
            ...(editorState && editorState.chatSessions !== editor?.previous.chatSessions && { chatSessions: editorState.chatSessions }),
            ...(editorState && editorState.activeChatId !== editor?.previous.activeChatId && { activeChatId: editorState.activeChatId }),
        };
        const project = rebaseCanvasProjects({
            document: committedDocument,
            baseProjects: [baseProject],
            localProjects: [liveProject],
            baseRevision,
        }).document.state.projects.find((item) => item.id === projectId);
        if (project && canApply) {
            if (editor && editorState) editor.adapter.write({ ...editorState, nodes: project.nodes, connections: project.connections });
            else liveAttachment.writeNodes(project.nodes);
        }
        return project;
    }
    const liveState = liveAdapter?.read();
    const liveProject: CanvasProject = {
        ...(storeProject ?? committedProject),
        ...(liveState ?? {}),
    };
    const liveDocument = {
        ...committedDocument,
        state: {
            projects: committedDocument.state.projects.map((project) => (project.id === projectId ? liveProject : project)),
        },
    };
    return rebaseCanvasProjects({
        document: liveDocument,
        baseProjects: [liveBaseProject],
        localProjects: [committedProject],
        baseRevision,
    }).document.state.projects.find((project) => project.id === projectId);
}

export async function persistCanvasGenerationEffect(input: CanvasGenerationEffectInput) {
    throwIfAborted(input.signal);
    const scope = getActiveUserScope();
    if (!useCanvasStore.getState().projects.some((project) => project.id === input.projectId)) {
        const { loadCanvasProjectForEditing } = await import("@/services/user-data-sync");
        await loadCanvasProjectForEditing(input.projectId);
        throwIfAborted(input.signal);
        if (scope !== getActiveUserScope()) throw new Error("账号已切换，无法写入生成结果");
    }
    const baseRevision = canvasStoreStorageRevision(scope);
    const memoryProjects = useCanvasStore.getState().projects;
    const memoryProject = memoryProjects.find((candidate) => candidate.id === input.projectId);
    if (!memoryProject) throw new Error("画布项目不存在，无法持久化生成副作用");

    const delta = generationProjectDelta(input, memoryProject);
    if (!delta.stamped) throw new Error("生成副作用缺少持久幂等标记");

    const unregisterAttempt = registerCanvasGenerationPersistenceAttempt(scope, input.projectId, input.effectKey, {
        previousNodes: input.previousNodes,
        nodes: input.nodes,
        previousChatSessions: input.previousChatSessions,
        chatSessions: input.chatSessions,
    });

    try {
        return await withCanvasStorePersistenceLock(
            scope,
            async (guard) => {
                let latestDurable: ReturnType<typeof parseCanvasStorageDocument> | undefined;
                let generationCommittedProject: CanvasProject | undefined;
                let reconcileLiveOnFailure = false;
                try {
                    throwIfAborted(input.signal);
                    const storage = localForageStorageForScope(scope, guard);
                    await commitPendingCanvasStorePersistenceLocked(scope, guard);
                    throwIfAborted(input.signal);

                    const durable = parseCanvasStorageDocument(await storage.getItem(CANVAS_STORE_KEY), memoryProjects);
                    latestDurable = durable;
                    throwIfAborted(input.signal);
                    const durableProject = durable.state.projects.find((project) => project.id === input.projectId);
                    const nodeTask = input.nodeTask;
                    const durableNode = nodeTask && durableProject?.nodes.find((node) => node.id === nodeTask.nodeId);
                    if (nodeTask && !durableNode && durable.tombstones.nodes[input.projectId]?.[nodeTask.nodeId] !== undefined) {
                        reconcileLiveOnFailure = true;
                        throw new Error("图层已删除，已停止应用生成结果");
                    }
                    if (nodeTask && durableNode?.metadata?.rejectedImageLayerTaskId === nodeTask.task.id) {
                        reconcileLiveOnFailure = true;
                        throw new DOMException("图层任务已拒收，已停止应用生成结果", "AbortError");
                    }
                    if (nodeTask && durableNode && !isCurrentCanvasLayerTask(durableNode, nodeTask.task)) {
                        throw new DOMException("图层已绑定其他生成任务", "AbortError");
                    }
                    const baseProject = input.completedTaskId
                        ? {
                              ...delta.baseProject,
                              nodes: completedGenerationObservationBase(delta.baseProject.nodes, delta.localProject.nodes, durableProject?.nodes ?? [], input.completedTaskId, input.effectKey),
                          }
                        : delta.baseProject;
                    const rebased = rebaseCanvasProjects({
                        document: durable,
                        baseProjects: [baseProject],
                        localProjects: [delta.localProject],
                        baseRevision,
                    });
                    // The rebaser already resolves concurrent fields in favor of the
                    // latest durable value and merges unrelated generated fields.
                    // Commit that final document instead of rejecting the whole result.
                    if (rebased.conflicts.some((conflict) => conflict.reason !== "concurrent-update")) {
                        reconcileLiveOnFailure = true;
                        throw new Error("画布生成副作用与已删除内容冲突");
                    }

                    // 批量子图并发完成时，在锁内从最新子图派生主图，避免争写父节点。
                    if (input.imageBatchRootId) {
                        rebased.document.state.projects = rebased.document.state.projects.map((project) => (project.id === input.projectId ? { ...project, nodes: reconcileMaskBatchRoot(project.nodes, input.imageBatchRootId) } : project));
                    }
                    if (input.imageLayerAttachment) {
                        const attachment = input.imageLayerAttachment;
                        rebased.document.state.projects = rebased.document.state.projects.map((project) =>
                            project.id === input.projectId ? { ...project, nodes: attachGeneratedImageLayer(project.nodes, attachment), connections: connectGeneratedImageLayer(project.connections, attachment) } : project,
                        );
                    }
                    const promotion = input.versionPromotion;
                    const prior = promotion && durableProject?.nodes.find((node) => node.id === promotion.nodeId);
                    if (promotion && !generationEffectApplied(prior?.metadata || {}, input.effectKey)) {
                        rebased.document.state.projects = rebased.document.state.projects.map((project) => {
                            if (project.id !== input.projectId) return project;
                            const target = project.nodes.find((node) => node.id === promotion.nodeId);
                            if (target?.metadata?.versionOfNodeId !== promotion.rootId || target.metadata.taskId !== input.completedTaskId || !generationEffectApplied(target.metadata, input.effectKey)) return project;
                            return { ...project, nodes: setCanvasGenerationPrimary(project.nodes, promotion) };
                        });
                    }

                    throwIfAborted(input.signal);
                    await storage.setItem(CANVAS_STORE_KEY, serializeCanvasStorageDocument(rebased.document));
                    // Dedicated generation setItem resolving is the commit point. From here, abort or ordinary persistence failures cannot negate the committed effect.
                    latestDurable = rebased.document;
                    generationCommittedProject = rebased.document.state.projects.find((candidate) => candidate.id === input.projectId);
                    recordCanvasStorageDocument(scope, rebased.document);
                    rebasePendingCanvasStorePersistenceAfterGenerationCommitLocked(scope, rebased.document);

                    while (pendingCanvasStorePersistence(scope)) {
                        const ordinaryDocument = await commitPendingCanvasStorePersistenceLocked(scope, guard);
                        if (ordinaryDocument) {
                            latestDurable = ordinaryDocument;
                            recordCanvasStorageDocument(scope, ordinaryDocument);
                        }
                    }

                    const finalDocument = parseCanvasStorageDocument(await storage.getItem(CANVAS_STORE_KEY), rebased.document.state.projects);
                    latestDurable = finalDocument;
                    recordCanvasStorageDocument(scope, finalDocument);
                    const persistedProject = rebaseCommittedCanvasGenerationOntoLiveProject(scope, input.projectId, finalDocument, memoryProject, baseRevision, input.liveAttachment, input.signal) ?? generationCommittedProject;
                    if (!persistedProject) throw new Error("画布项目不存在，无法确认生成副作用");
                    if (getActiveUserScope() === scope) {
                        const publish = () => {
                            useCanvasStore.setState((state) => ({
                                projects: state.projects.map((project) => (project.id === input.projectId ? persistedProject : project)),
                            }));
                        };
                        const durableProject = finalDocument.state.projects.find((project) => project.id === input.projectId);
                        // 只有已落盘的快照才能跳过普通保存。rebase 带回的编辑仍是脏数据，
                        // 否则 store 已接受编辑、后续 updateProject 判定无变化，刷新就会丢失。
                        if (sameCanvasContent(durableProject, persistedProject) && JSON.stringify(durableProject?.viewport) === JSON.stringify(persistedProject.viewport)) {
                            withCanvasStorePersistenceSuppressed(publish);
                        } else {
                            publish();
                        }
                    }
                    return persistedProject;
                } catch (error) {
                    // A lost fallback mutex can already have admitted another page.
                    // Its newer durable state must not be replaced in memory by this
                    // callback's last snapshot, including after our own commit.
                    guard?.assertHeld();
                    if (generationCommittedProject) {
                        if (latestDurable) {
                            recordCanvasStorageDocument(scope, latestDurable);
                            return rebaseCommittedCanvasGenerationOntoLiveProject(scope, input.projectId, latestDurable, memoryProject, baseRevision, input.liveAttachment, input.signal) ?? generationCommittedProject;
                        }
                        return generationCommittedProject;
                    }
                    if (latestDurable) {
                        recordCanvasStorageDocument(scope, latestDurable);
                        reconcileCanvasGenerationFailure(scope, latestDurable.state.projects);
                        if (reconcileLiveOnFailure) reconcileCanvasGenerationLiveProject(scope, latestDurable, delta.baseProject, delta.localProject);
                    }
                    throw error;
                }
            },
            { requireCrossRealmLock: true },
        );
    } finally {
        unregisterAttempt();
    }
}
