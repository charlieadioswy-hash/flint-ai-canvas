import type { DramaModelChoice } from "./drama";
import { http } from "./request";
import type { GenerationTask } from "./task-center";

export type DramaShotMediaKind = "image" | "video" | "audio";

export type DramaShotReferenceSlot = {
    assetId?: string;
    resourceId?: string;
    previousResourceId?: string;
    name: string;
};

export type DramaShotMediaConfig = {
    model: DramaModelChoice;
    prompt: string;
    promptSourceHash?: string;
    cameraIntent?: string;
    operation: "text_to_image" | "image_to_image" | "text_to_video" | "image_to_video" | "reference_to_video" | "audio";
    aspectRatio: string;
    resolution: string;
    seconds?: number;
    generateAudio: boolean;
    customReferenceSelection?: boolean;
    referenceSlots?: DramaShotReferenceSlot[];
    referenceResourceIds: string[];
    referenceNames?: Record<string, string>;
    referenceSubjects?: Record<string, string>;
    firstFrameResourceId?: string;
    lastFrameResourceId?: string;
    groupReferences?: Partial<Record<DramaShotGroupReferenceMode, DramaShotGroupReferences>>;
    audioVoice?: string;
    audioInstructions?: string;
};

export type DramaShotGroupReferenceMode = "image_to_video" | "reference_to_video";
export type DramaShotGroupReferences = Partial<Pick<DramaShotMediaConfig, "referenceResourceIds" | "referenceSlots" | "referenceNames" | "referenceSubjects" | "customReferenceSelection" | "firstFrameResourceId" | "lastFrameResourceId" | "prompt">>;

export type DramaShotMediaTake = {
    id: string;
    projectId: string;
    ownerId: string;
    kind: "shot_image" | "shot_video" | "shot_audio";
    version: number;
    resourceId: string;
    taskId: string;
    prompt: string;
    durationMs: number;
    createdAt: string;
    status: string;
    current: boolean;
    error?: string;
};

export type DramaShotMedia = {
    id: string;
    projectId: string;
    episodeId: string;
    shotId: string;
    kind: DramaShotMediaKind;
    revision: number;
    currentTakeId?: string;
    pendingTakeId?: string;
    taskId?: string;
    resourceId?: string;
    status: string;
    config: DramaShotMediaConfig;
    takes: DramaShotMediaTake[];
    totalTakes?: number;
    error?: string;
};

export type DramaShotVideoSummary = {
    shotId: string;
    resourceId?: string;
    imageResourceId?: string;
    pending: boolean;
};

export type DramaShotMediaPreflight = {
    shotId: string;
    kind: DramaShotMediaKind;
    revision: number;
    baseRevision: number;
    ready: boolean;
    reason?: string;
    amountMicrocredits: number;
    priced: boolean;
    estimated: boolean;
    confirmationToken: string;
    scopeHash: string;
    config: DramaShotMediaConfig;
};

export type DramaShotMediaAction = {
    expectedRevision?: number;
    baseRevision?: number;
    confirmationToken?: string;
    clientOperationId?: string;
};

function mediaPath(projectId: string, shotId: string, kind: DramaShotMediaKind) {
    return `/dramas/${encodeURIComponent(projectId)}/shots/${encodeURIComponent(shotId)}/media/${kind}`;
}

export function getDramaShotMedia(projectId: string, shotId: string, kind: DramaShotMediaKind, signal?: AbortSignal) {
    const deadline = AbortSignal.timeout(12_000);
    return http.get<DramaShotMedia>(mediaPath(projectId, shotId, kind), { signal: signal ? AbortSignal.any([signal, deadline]) : deadline });
}

export function getDramaShotVideoSummaries(projectId: string, episodeId: string, segmentIndex: number, signal?: AbortSignal) {
    const deadline = AbortSignal.timeout(12_000);
    return http.get<DramaShotVideoSummary[]>(`/dramas/${encodeURIComponent(projectId)}/episodes/${encodeURIComponent(episodeId)}/shot-video-summaries`, {
        params: { segmentIndex },
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
}

export function saveDramaShotMedia(projectId: string, shotId: string, kind: DramaShotMediaKind, input: { expectedRevision: number; config: DramaShotMediaConfig }) {
    return http.put<DramaShotMedia>(mediaPath(projectId, shotId, kind), input);
}

export function saveDramaShotVideoPrompt(projectId: string, shotId: string, input: { expectedRevision: number; prompt: string }) {
    return http.patch<DramaShotMedia>(`${mediaPath(projectId, shotId, "video")}/prompt`, input);
}

export function saveDramaShotGroupReferences(projectId: string, shotId: string, input: { expectedRevision: number; mode: DramaShotGroupReferenceMode; references: DramaShotGroupReferences; prompt?: string }) {
    return http.patch<DramaShotMedia>(`${mediaPath(projectId, shotId, "video")}/group-references`, input);
}

export function preflightDramaShotMedia(projectId: string, shotId: string, kind: DramaShotMediaKind, input: DramaShotMediaAction) {
    return http.post<DramaShotMediaPreflight>(`${mediaPath(projectId, shotId, kind)}/preflight`, input);
}

export function quoteDramaShotMedia(projectId: string, shotId: string, kind: "image" | "video", input: { expectedRevision: number; config: DramaShotMediaConfig }, signal?: AbortSignal) {
    return http.post<DramaShotMediaPreflight>(`${mediaPath(projectId, shotId, kind)}/quote`, input, { signal });
}

export function executeDramaShotMedia(projectId: string, shotId: string, kind: DramaShotMediaKind, input: DramaShotMediaAction) {
    return http.post<GenerationTask>(`${mediaPath(projectId, shotId, kind)}/execute`, input);
}

export function adoptDramaShotMedia(projectId: string, shotId: string, kind: DramaShotMediaKind, input: { expectedRevision: number; takeId: string }) {
    return http.post<DramaShotMedia>(`${mediaPath(projectId, shotId, kind)}/adopt`, input);
}
