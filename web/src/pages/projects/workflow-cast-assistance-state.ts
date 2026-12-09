import { withBrowserStorageLock } from "@/lib/browser-storage-lock";
import { localForageStorageForScope } from "@/lib/localforage-storage";
import { scopedStorageKey } from "@/lib/user-scope";
import type { DramaCastAssistancePurpose, DramaCastAssistanceRequest } from "@/services/api/drama-cast-assistance";

export type CastAssistancePending = DramaCastAssistanceRequest & { clientOperationId: string; confirmationToken: string };

function pendingKey(projectId: string, castId: string, purpose: DramaCastAssistancePurpose, episodeId?: string) {
    const key = `drama-cast-assistance:${projectId}:${castId}:${purpose}`;
    return episodeId ? `${key}:${episodeId}` : key;
}

function parsePending(value: string | null, purpose: DramaCastAssistancePurpose, episodeId?: string) {
    if (!value) return undefined;
    const parsed = JSON.parse(value) as CastAssistancePending;
    if (parsed.purpose !== purpose || parsed.episodeId !== episodeId || !parsed.clientOperationId || !parsed.confirmationToken || !Number.isInteger(parsed.expectedRevision) || !Number.isInteger(parsed.castRevision) || !parsed.model)
        throw new Error("待确认提交记录无效，请保留本页并重新载入");
    return parsed;
}

export async function readCastAssistancePending(userId: string, projectId: string, castId: string, purpose: DramaCastAssistancePurpose, episodeId?: string) {
    const value = await localForageStorageForScope(userId).getItem(pendingKey(projectId, castId, purpose, episodeId));
    return parsePending(value, purpose, episodeId);
}

export function writeCastAssistancePending(userId: string, projectId: string, castId: string, request: CastAssistancePending) {
    const key = pendingKey(projectId, castId, request.purpose, request.episodeId);
    return withBrowserStorageLock("drama-cast-assistance", scopedStorageKey(key, userId), async (guard) => {
        const storage = localForageStorageForScope(userId, guard);
        const current = parsePending(await storage.getItem(key), request.purpose, request.episodeId);
        if (current) return current;
        await storage.setItem(key, JSON.stringify(request));
        return request;
    });
}

export function clearCastAssistancePending(userId: string, projectId: string, castId: string, request: CastAssistancePending) {
    const key = pendingKey(projectId, castId, request.purpose, request.episodeId);
    return withBrowserStorageLock("drama-cast-assistance", scopedStorageKey(key, userId), async (guard) => {
        const storage = localForageStorageForScope(userId, guard);
        const current = parsePending(await storage.getItem(key), request.purpose, request.episodeId);
        if (current?.clientOperationId !== request.clientOperationId) return current;
        await storage.removeItem(key);
        return undefined;
    });
}
