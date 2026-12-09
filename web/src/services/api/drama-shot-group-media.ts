import type { DramaShotMedia, DramaShotMediaAction, DramaShotMediaConfig, DramaShotMediaPreflight } from "./drama-shot-media";
import { http } from "./request";
import type { GenerationTask } from "./task-center";

export type DramaShotGroupVideoSettings = Pick<DramaShotMediaConfig, "model" | "operation" | "aspectRatio" | "resolution" | "seconds" | "generateAudio">;
export type DramaShotGroupMedia = DramaShotMedia & { shotIds: string[]; durationMs: number; reason?: string; nextBeforeTakeId?: string };

type GroupQuote = {
    shotIds: string[];
    config: DramaShotGroupVideoSettings;
    expectedRevision: number;
};

export type DramaShotGroupSubmission = GroupQuote & Required<Pick<DramaShotMediaAction, "baseRevision" | "confirmationToken" | "clientOperationId">>;

function groupPath(projectId: string, episodeId: string) {
    return `/dramas/${encodeURIComponent(projectId)}/episodes/${encodeURIComponent(episodeId)}/shot-group-media`;
}

export function getDramaShotGroupMedia(projectId: string, episodeId: string, shotIds: string[], signal?: AbortSignal, beforeTakeId?: string) {
    const query = new URLSearchParams(shotIds.map((id) => ["shotId", id]));
    if (beforeTakeId) query.set("beforeTakeId", beforeTakeId);
    return http.get<DramaShotGroupMedia>(`${groupPath(projectId, episodeId)}?${query}`, { signal });
}

export function quoteDramaShotGroupMedia(projectId: string, episodeId: string, input: GroupQuote, signal?: AbortSignal) {
    return http.post<DramaShotMediaPreflight>(`${groupPath(projectId, episodeId)}/quote`, input, { signal });
}

export function executeDramaShotGroupMedia(projectId: string, episodeId: string, input: DramaShotGroupSubmission) {
    return http.post<GenerationTask>(`${groupPath(projectId, episodeId)}/execute`, input);
}
