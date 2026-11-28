import type { CanvasAssistantMessage, CanvasAssistantSession, CanvasCreationImageHandoff } from "@/types/canvas";
import { assertCurrentUserSession, captureUserSession, type UserSessionSnapshot } from "@/lib/user-scope";
import { creationHistoryAPI } from "@/services/api/creation-history";
import { flushCanvasStorePersistence, useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { createCanvasProjectWithRemoteSync, hasRemoteUserDataSyncSession, loadCanvasProjectForEditing, saveRemoteUserDataNow } from "@/services/user-data-sync";

type SourceMessage = {
    id: string;
    role: "user" | "assistant";
    content: string;
    createdAt: string;
    mode?: string;
    status?: string;
    taskIds?: string[];
    error?: string;
    model?: string;
    settings?: unknown;
    attachments?: Array<{ name: string; storageKey?: string }>;
    references?: Array<{ id: string; label: string; kind: string }>;
};
type SourceConversation = { id: string; title: string; updatedAt: string; canvasId?: string; messages: SourceMessage[] };

// Same source IDs merge into the same canvas conversation, without replaying tasks
// or replacing messages produced by the canvas Agent after the handoff.
export async function continueCreationConversationOnCanvas(source: SourceConversation, imageAssetIdsByMessage: ReadonlyMap<string, string[]>, imageHandoff?: CanvasCreationImageHandoff | null, expectedSession?: UserSessionSnapshot) {
    const userSession = expectedSession ?? captureUserSession();
    const assertScope = () => assertCurrentUserSession(userSession);
    assertScope();
    if (!source.id || !source.messages.length) throw new Error("请先开始一段创作对话");
    if (source.messages.some((item) => item.status === "pending" || item.status === "streaming")) throw new Error("当前创作仍在生成，请完成或停止后再转入画布。");
    if (!useCanvasStore.getState().hydrated) throw new Error("画布资料正在加载，请稍后继续。");
    const sessionId = `creation:${source.id}`;
    const messages = source.messages.map((item) => {
        const imageAssetIds = item.role === "assistant" ? imageAssetIdsByMessage.get(item.id) : undefined;
        return {
            id: `creation:${source.id}:${item.id}`,
            role: item.role,
            text: item.content || (item.status === "done" ? "首页作品已生成，可在画布中继续创作。" : item.status === "error" ? "首页生成未完成。" : item.status === "cancelled" ? "首页生成已停止。" : "来自首页的创作记录"),
            meta: "来自首页",
            detail: {
                kind: "creation-handoff",
                sourceConversationId: source.id,
                sourceMessageId: item.id,
                createdAt: item.createdAt,
                status: item.status,
                mode: item.mode,
                model: item.model,
                taskIds: item.taskIds,
                error: item.error,
                settings: item.settings,
                references: item.references?.map(({ id, label, kind }) => ({ id, label, kind })),
                attachments: item.attachments?.map(({ name, storageKey }) => ({ name, storageKey })),
                ...(imageAssetIds?.length ? { imageAssetIds } : {}),
            },
        };
    });
    const canvasStore = useCanvasStore.getState();
    const local = source.canvasId ? canvasStore.openProject(source.canvasId) : canvasStore.projects.find((item) => item.chatSessions?.some((session) => session.id === sessionId));
    let existingId = source.canvasId || local?.id;
    if (userSession.userId !== "guest") {
        if (local && local.revision === 0) await saveRemoteUserDataNow(local.id);
        assertScope();
        const bound = await creationHistoryAPI(userSession.scope, userSession.signal).bindCanvas(source.id, { title: source.title || "创作画布", canvasId: existingId });
        assertScope();
        if (!bound.canvasId) throw new Error("服务端未返回关联画布");
        existingId = bound.canvasId;
    }
    let id: string;
    let syncError: unknown;
    if (existingId) {
        const project = await loadCanvasProjectForEditing(existingId);
        assertScope();
        if (!project) throw new Error("关联画布已不存在，请先恢复画布后继续。");
        const sessions = project.chatSessions || [];
        const previous = sessions.find((item) => item.id === sessionId);
        const incoming = new Map(messages.map((item) => [item.id, item]));
        const merged: CanvasAssistantMessage[] = (previous?.messages || []).map((item) => {
            const replacement = incoming.get(item.id);
            incoming.delete(item.id);
            if (!replacement) return item;
            const detail = item.detail && typeof item.detail === "object" ? item.detail : undefined;
            return { ...replacement, detail: { ...detail, ...replacement.detail } };
        });
        const session: CanvasAssistantSession = {
            ...previous,
            id: sessionId,
            title: source.title,
            createdAt: previous?.createdAt || source.messages[0].createdAt,
            updatedAt: new Date().toISOString(),
            messages: [...merged, ...incoming.values()],
            ...(imageHandoff !== undefined ? { creationImageHandoff: imageHandoff ?? undefined } : {}),
        };
        assertScope();
        useCanvasStore.getState().updateProject(project.id, { chatSessions: [...sessions.filter((item) => item.id !== sessionId), session], activeChatId: sessionId });
        id = project.id;
        await flushCanvasStorePersistence();
        assertScope();
        try {
            if (hasRemoteUserDataSyncSession()) await saveRemoteUserDataNow(id);
        } catch (cause) {
            syncError = cause;
        }
    } else {
        const session: CanvasAssistantSession = {
            id: sessionId,
            title: source.title,
            createdAt: source.messages[0].createdAt,
            updatedAt: source.updatedAt,
            messages,
            ...(imageHandoff ? { creationImageHandoff: imageHandoff } : {}),
        };
        assertScope();
        const created = await createCanvasProjectWithRemoteSync(source.title || "创作画布", undefined, { chatSessions: [session], activeChatId: sessionId });
        assertScope();
        id = created.id;
        syncError = created.syncError;
        await flushCanvasStorePersistence();
    }
    assertScope();
    return { id, sessionId, syncError };
}
