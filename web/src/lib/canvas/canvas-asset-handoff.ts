import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";

import type { InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import type { Asset } from "@/stores/use-asset-store";
import type { CanvasAssistantSession, CanvasCreationImageHandoff } from "@/types/canvas";

const ASSET_PARAM = "asset";
const CONVERSATION_IMAGES_PARAM = "handoffImages";
const unique = (values: Iterable<string>) => Array.from(new Set(Array.from(values, (value) => value.trim()).filter(Boolean)));

export function canvasAssetHandoffNodeId(canvasId: string, assetId: string) {
    const encoded = new TextEncoder().encode(JSON.stringify([canvasId, assetId]));
    return `handoff-${bytesToHex(sha256(encoded))}`;
}

export function creationCanvasHandoffPath(assetIds: Iterable<string>, expectedCount?: number) {
    const ids = unique(assetIds);
    if (!ids.length || (expectedCount !== undefined && ids.length !== expectedCount)) return undefined;
    const params = new URLSearchParams({ mode: "handoff" });
    ids.forEach((id) => params.append(ASSET_PARAM, id));
    return `/canvas?${params.toString()}`;
}

export function createCanvasImageHandoff(assetIds: Iterable<string>): CanvasCreationImageHandoff | undefined {
    const ids = unique(assetIds);
    if (!ids.length) return undefined;
    const encoded = new TextEncoder().encode(JSON.stringify([...ids].sort()));
    return { digest: bytesToHex(sha256(encoded)), assetIds: ids };
}

export function creationCanvasProjectHandoffParams(sessionId: string, assetIds: Iterable<string>, imageHandoff?: CanvasCreationImageHandoff) {
    const params = new URLSearchParams({ conversation: sessionId });
    const ids = unique(assetIds);
    if (!ids.length) return params;
    const storedImageIds = new Set(imageHandoff?.assetIds);
    params.set("mode", "handoff");
    if (imageHandoff) params.set(CONVERSATION_IMAGES_PARAM, imageHandoff.digest);
    for (const id of ids) {
        if (!storedImageIds.has(id)) params.append(ASSET_PARAM, id);
    }
    return params;
}

export function canvasAssetHandoffIds(searchParams: URLSearchParams, chatSessions: readonly CanvasAssistantSession[] = []) {
    const explicitIds = searchParams.getAll(ASSET_PARAM);
    const expectedImages = searchParams.get(CONVERSATION_IMAGES_PARAM);
    if (expectedImages === null) return unique(explicitIds);
    const sessionId = searchParams.get("conversation");
    if (!sessionId?.startsWith("creation:") || !/^[a-f0-9]{64}$/.test(expectedImages)) return [];
    const manifest = chatSessions.find((session) => session.id === sessionId)?.creationImageHandoff;
    if (manifest?.digest !== expectedImages) return [];
    // Bind the link to this exact image selection, even if another snapshot has the same number of pictures.
    const validated = createCanvasImageHandoff(stringIds(manifest.assetIds));
    return validated?.digest === expectedImages ? unique([...validated.assetIds, ...explicitIds]) : [];
}

export function consumeCanvasAssetHandoff(searchParams: URLSearchParams) {
    const next = new URLSearchParams(searchParams);
    next.delete("mode");
    next.delete(ASSET_PARAM);
    next.delete(CONVERSATION_IMAGES_PARAM);
    return next;
}

export function canvasAssetHandoffPayloads(assets: Asset[], assetIds: Iterable<string>) {
    const byId = new Map(assets.map((asset) => [asset.id, asset]));
    const payloads: InsertAssetPayload[] = [];
    const missingAssetIds: string[] = [];

    unique(assetIds).forEach((assetId) => {
        const asset = byId.get(assetId);
        if (asset?.kind === "image") {
            payloads.push({ kind: "image", dataUrl: asset.data.dataUrl, storageKey: asset.data.storageKey, title: asset.title, assetId: asset.id });
            return;
        }
        if (asset?.kind === "video") {
            payloads.push({
                kind: "video",
                url: asset.data.url,
                storageKey: asset.data.storageKey,
                title: asset.title,
                width: asset.data.width,
                height: asset.data.height,
                durationMs: asset.data.durationMs,
                hasAudio: asset.data.hasAudio,
                bytes: asset.data.bytes,
                mimeType: asset.data.mimeType,
                assetId: asset.id,
            });
            return;
        }
        missingAssetIds.push(assetId);
    });

    return { payloads, missingAssetIds };
}

export function canvasAssetHandoffAttempt(assets: Asset[], searchParams: URLSearchParams, chatSessions?: readonly CanvasAssistantSession[], unavailableIds?: ReadonlySet<string>) {
    const assetIds = canvasAssetHandoffIds(searchParams, chatSessions);
    const { payloads, missingAssetIds } = canvasAssetHandoffPayloads(
        assets,
        assetIds.filter((id) => !unavailableIds?.has(id)),
    );
    return { kind: assetIds.length && !missingAssetIds.length ? ("ready" as const) : ("retry" as const), assetIds, payloads: missingAssetIds.length ? [] : payloads, missingAssetIds };
}

type CanvasHandoffNode = { metadata?: { assetId?: unknown; mediaVersions?: readonly { media?: { assetId?: unknown } }[] } };

export function uninsertedCanvasAssetHandoffPayloads(nodes: Iterable<CanvasHandoffNode>, payloads: InsertAssetPayload[]) {
    const insertedAssetIds = new Set<string>();
    for (const { metadata } of nodes) {
        if (typeof metadata?.assetId === "string") insertedAssetIds.add(metadata.assetId);
        for (const version of metadata?.mediaVersions || []) {
            if (typeof version.media?.assetId === "string") insertedAssetIds.add(version.media.assetId);
        }
    }
    return payloads.filter((payload) => !payload.assetId || !insertedAssetIds.has(payload.assetId));
}

type CreationResultAsset = Extract<Asset, { kind: "image" | "video" }>;

type CreationResultAssetIndex = { byMessage: Map<string, CreationResultAsset[]>; byTask: Map<string, CreationResultAsset[]> };

/** 生成结果按消息和任务建索引，避免每个轮次都重扫整份素材列表。 */
function indexCreationResultAssets(assets: readonly Asset[]): CreationResultAssetIndex {
    const byMessage = new Map<string, CreationResultAsset[]>();
    const byTask = new Map<string, CreationResultAsset[]>();
    for (const asset of assets) {
        if (asset.kind !== "image" && asset.kind !== "video") continue;
        if (asset.metadata?.source !== "create-generation" && asset.metadata?.source !== "generation-task") continue;
        const messageId = asset.metadata?.messageId;
        if (typeof messageId === "string" && messageId) {
            const bucket = byMessage.get(messageId) || [];
            bucket.push(asset);
            byMessage.set(messageId, bucket);
        }
        const taskId = asset.metadata?.taskId;
        if (typeof taskId === "string" && taskId) {
            const bucket = byTask.get(taskId) || [];
            bucket.push(asset);
            byTask.set(taskId, bucket);
        }
    }
    return { byMessage, byTask };
}

function creationMessageResultAssets(index: CreationResultAssetIndex, messageId: string, taskIds: readonly string[]) {
    const taskOrder = new Map(taskIds.map((taskId, index) => [taskId, index]));
    const seen = new Set<string>();
    const assets = [...(index.byMessage.get(messageId) || []), ...taskIds.flatMap((taskId) => index.byTask.get(taskId) || [])].filter((asset) => {
        if (seen.has(asset.id)) return false;
        seen.add(asset.id);
        return true;
    });
    return assets.sort((left, right) => {
        const leftTask = typeof left.metadata?.taskId === "string" ? (taskOrder.get(left.metadata.taskId) ?? Number.MAX_SAFE_INTEGER) : 0;
        const rightTask = typeof right.metadata?.taskId === "string" ? (taskOrder.get(right.metadata.taskId) ?? Number.MAX_SAFE_INTEGER) : 0;
        if (leftTask !== rightTask) return leftTask - rightTask;
        const leftResult = typeof left.metadata?.outputIndex === "number" ? left.metadata.outputIndex : typeof left.metadata?.resultIndex === "number" ? left.metadata.resultIndex : 0;
        const rightResult = typeof right.metadata?.outputIndex === "number" ? right.metadata.outputIndex : typeof right.metadata?.resultIndex === "number" ? right.metadata.resultIndex : 0;
        return leftResult - rightResult;
    });
}

export function creationResultAssetIds(assets: Asset[], input: { messageId: string; taskIds: string[]; resultUrls: string[]; resultStorageKeys?: string[] }) {
    const candidates = creationMessageResultAssets(indexCreationResultAssets(assets), input.messageId, input.taskIds);
    const unused = new Set(candidates.map((asset) => asset.id));
    const stableKeys = input.resultStorageKeys || [];
    const allowOrderedFallback = candidates.length === Math.max(input.resultUrls.length, stableKeys.length);
    return Array.from({ length: Math.max(input.resultUrls.length, stableKeys.length) }, (_, index) => {
        const storageKey = stableKeys[index];
        const url = input.resultUrls[index] || "";
        const exact =
            candidates.find((asset) => unused.has(asset.id) && Boolean(storageKey) && asset.data.storageKey === storageKey) ||
            candidates.find((asset) => unused.has(asset.id) && (asset.coverUrl === url || (asset.kind === "image" ? asset.data.dataUrl === url : asset.data.url === url)));
        const fallback = exact || (allowOrderedFallback ? candidates.find((asset) => unused.has(asset.id)) : undefined);
        if (!fallback) return undefined;
        unused.delete(fallback.id);
        return fallback.id;
    }).filter((id): id is string => Boolean(id));
}

export type CreationHandoffImageTurn = {
    conversationId: string;
    messageId: string;
    createdAt: string;
    prompt: string;
    assetIds: string[];
};

function stringIds(value: unknown): string[] {
    return Array.isArray(value) ? unique(value.filter((id): id is string => typeof id === "string")) : [];
}

export function creationHandoffImageTurns(sessions: readonly CanvasAssistantSession[], sessionId?: string, assets: readonly Asset[] = []): CreationHandoffImageTurn[] {
    const assetIndex = indexCreationResultAssets(assets);
    const turns: CreationHandoffImageTurn[] = [];
    for (const session of sessions) {
        if ((sessionId && session.id !== sessionId) || !session.id.startsWith("creation:")) continue;
        let prompt = "";
        for (const message of session.messages) {
            if (!message.detail || typeof message.detail !== "object") continue;
            const detail = message.detail as Record<string, unknown>;
            const { sourceConversationId: conversationId, sourceMessageId: messageId, createdAt } = detail;
            if (detail.kind !== "creation-handoff" || typeof conversationId !== "string" || typeof messageId !== "string" || session.id !== `creation:${conversationId}`) continue;
            if (message.role === "user") prompt = message.text;
            if (message.role !== "assistant") continue;
            // Older handoffs recorded task ownership but did not save their result asset IDs.
            const assetIds = Array.isArray(detail.imageAssetIds)
                ? stringIds(detail.imageAssetIds)
                : detail.mode === "image"
                  ? creationMessageResultAssets(assetIndex, messageId, stringIds(detail.taskIds))
                        .filter((asset) => asset.kind === "image")
                        .map((asset) => asset.id)
                  : [];
            if (assetIds.length) turns.push({ conversationId, messageId, createdAt: typeof createdAt === "string" ? createdAt : session.createdAt, prompt, assetIds });
        }
    }
    return turns;
}

/** 已经写入素材库的结果仍可作为消息恢复依据，即使任务快照暂时没有返回 resultJson。 */
export function creationResultStorageKeysForMessage(assets: Asset[], input: { messageId: string; taskIds: string[] }) {
    return creationMessageResultAssets(indexCreationResultAssets(assets), input.messageId, input.taskIds).flatMap((asset) => (asset.data.storageKey ? [asset.data.storageKey] : []));
}

export function creationResultStorageKeys(assets: Asset[], input: { messageId: string; taskIds: string[]; resultUrls: string[]; resultStorageKeys?: string[] }) {
    return creationResultAssetIds(assets, input).flatMap((assetId) => {
        const asset = assets.find((candidate) => candidate.id === assetId);
        return asset && (asset.kind === "image" || asset.kind === "video") && asset.data.storageKey ? [asset.data.storageKey] : [];
    });
}

export function mergeCanvasHandoffNodes<T extends { id: string }>(currentNodes: T[], createdNodes: T[]): T[] {
    const seen = new Set(currentNodes.map((node) => node.id));
    const appended: T[] = [];
    for (const node of createdNodes) {
        if (seen.has(node.id)) continue;
        seen.add(node.id);
        appended.push(node);
    }
    return appended.length ? [...currentNodes, ...appended] : currentNodes;
}

export async function finalizeCanvasAssetHandoff<T extends { id: string }>(input: { searchParams: URLSearchParams; currentNodes: T[]; createdNodes: T[]; persist: (nodes: T[]) => Promise<void> }) {
    const nodes = mergeCanvasHandoffNodes(input.currentNodes, input.createdNodes);
    await input.persist(nodes);
    return { nodes, searchParams: consumeCanvasAssetHandoff(input.searchParams) };
}
