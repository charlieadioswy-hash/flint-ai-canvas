import { resetGenerationTaskMetadata } from "@/lib/canvas/canvas-task-state";
import { model3DFormat } from "@/lib/model3d-formats";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import type { Model3DImageBinding } from "@/lib/canvas/model3d";
import { isScreenGenerationNode, screenVersionId, type IrregularScreenImage, type IrregularScreenScene } from "./irregular-screen-domain";
import { screenArchiveImageKey, screenReferenceStorageKey } from "./irregular-screen-archive";
import type { CanvasImageRotation, RotationImage } from "./canvas-image-rotation";
import type { ImageLayerSource } from "./canvas-image-layer-strategy";
import type { ScreenProjectDraft, ScreenRefinementRun } from "./irregular-screen-workflow";

export type ImportedCanvasMedia = { storageKey: string; url: string };
const isBlob = (value?: string) => Boolean(value?.startsWith("blob:"));

function importedScreenImage(storageKey: string | undefined, url: string, media: ReadonlyMap<string, ImportedCanvasMedia>) {
    const key = screenArchiveImageKey(storageKey, url);
    if (!key) return;
    const imported = media.get(key);
    if (!imported) throw new Error(`异形屏项目缺少图片文件：${key}`);
    return imported;
}

function remapLayerSource(source: ImageLayerSource, media: ReadonlyMap<string, ImportedCanvasMedia>): ImageLayerSource {
    const imported = importedScreenImage(source.storageKey, source.dataUrl, media);
    return imported ? { ...source, storageKey: imported.storageKey, dataUrl: imported.url } : source;
}

function remapScreenRotation(rotation: CanvasImageRotation, media: ReadonlyMap<string, ImportedCanvasMedia>): CanvasImageRotation {
    function remapFile<T extends RotationImage>(file: T): T {
        const imported = importedScreenImage(file.storageKey, file.content, media);
        return imported ? { ...file, storageKey: imported.storageKey, content: imported.url } : file;
    }
    return {
        ...rotation,
        original: remapFile(rotation.original),
        variants: rotation.variants && Object.fromEntries(Object.entries(rotation.variants).map(([turn, file]) => [turn, remapFile(file)])),
    };
}

function remapScreenProjectImage(image: IrregularScreenImage, media: ReadonlyMap<string, ImportedCanvasMedia>): IrregularScreenImage {
    const imported = media.get(image.storageKey);
    if (!imported) throw new Error(`异形屏项目缺少图片文件：${image.storageKey}`);
    const { assetId: _sourceAsset, ...attributes } = image;
    return { ...attributes, storageKey: imported.storageKey };
}

function remapScreenDraft(draft: ScreenProjectDraft, media: ReadonlyMap<string, ImportedCanvasMedia>): ScreenProjectDraft {
    const copy = { ...draft };
    for (const role of ["originalUV", "uv", "mask", "subject", "subjectOriginal", "styleReference", "contentReference"] as const) {
        const image = draft[role];
        if (!image) continue;
        copy[role] = remapScreenProjectImage(image, media);
    }
    return copy;
}

function remapScreenRefinement(run: ScreenRefinementRun, media: ReadonlyMap<string, ImportedCanvasMedia>): ScreenRefinementRun {
    const copy = {
        ...run,
        ...(run.agent && { agent: { ...run.agent, messageCount: 0 } }),
        base: remapScreenProjectImage(run.base, media),
        rounds: run.rounds.map((round) => ({
            ...round,
            ...(round.image && { image: remapScreenProjectImage(round.image, media) }),
            ...(round.rawImage && { rawImage: remapScreenProjectImage(round.rawImage, media) }),
        })),
    };
    if (run.status !== "running") return copy;
    // The copied project owns only the archived assets. Its source project owns any ongoing paid task.
    delete copy.plan;
    return { ...copy, status: "failed", summary: "导出时精修仍在进行。此副本保留了当时已保存的图片。" };
}

export function remapImportedScreenScene(scene: IrregularScreenScene | undefined, media: ReadonlyMap<string, ImportedCanvasMedia>): IrregularScreenScene | undefined {
    if (!scene?.workflow) return scene;
    const workflow = { ...scene.workflow };
    // 副本沿用草稿和成图，不继承原项目的私人对话或未完成任务。
    delete workflow.agentThreads;
    if ("structureRuns" in workflow) delete workflow.structureRuns;
    const drafts = Object.fromEntries(Object.entries(workflow.drafts).map(([id, draft]) => [id, remapScreenDraft(draft, media)]));
    if (workflow.refinements) workflow.refinements = Object.fromEntries(Object.entries(workflow.refinements).map(([id, run]) => [id, remapScreenRefinement(run, media)]));
    if (workflow.refinementHistory) workflow.refinementHistory = Object.fromEntries(Object.entries(workflow.refinementHistory).map(([id, runs]) => [id, runs.map((run) => remapScreenRefinement(run, media))]));
    return { ...scene, workflow: { ...workflow, drafts } };
}

/** Imported screen and 3D results are file copies. Only the owning project can resume their tasks. */
export function remapImportedCanvasNode(node: CanvasNodeData, media: ReadonlyMap<string, ImportedCanvasMedia>, scene?: IrregularScreenScene): CanvasNodeData {
    const metadata = { ...node.metadata };
    const mapped = metadata.storageKey ? media.get(metadata.storageKey) : undefined;
    metadata.storageKey = mapped?.storageKey || (isBlob(metadata.storageKey) ? undefined : metadata.storageKey);
    metadata.content = mapped?.url ?? (isBlob(metadata.content) ? "" : metadata.content);
    metadata.previewContent = mapped?.url ?? (isBlob(metadata.previewContent) ? "" : metadata.previewContent);
    if (node.type === CanvasNodeType.Image && (scene || metadata.screenVersionSnapshot)) {
        const screen = isScreenGenerationNode(node, scene);
        const completed = screen && metadata.status === "success" && metadata.storageKey ? screenVersionId(node) : undefined;
        const next = resetGenerationTaskMetadata(metadata, metadata.status === "loading" || metadata.status === "error" ? "idle" : metadata.status);
        delete next.assetId;
        delete next.generationEffectKeys;
        delete next.screenVersionId;
        delete next.screenVersionSnapshot;
        const remapReference = (ref: string) => media.get(screenReferenceStorageKey(ref) || "")?.storageKey ?? ref;
        if (metadata.imageRotation) next.imageRotation = remapScreenRotation(metadata.imageRotation, media);
        if (metadata.layerExtraction) {
            const { source, backgroundPatch, sourceResultStorageKey: _taskOutput, extractionTaskId: _task, rejectedTaskId: _rejected, ...layer } = metadata.layerExtraction;
            next.layerExtraction = {
                ...layer,
                ...(source && { source: remapLayerSource(source, media) }),
                ...(backgroundPatch && { backgroundPatch: { ...backgroundPatch, source: remapLayerSource(backgroundPatch.source, media) } }),
            };
        }
        if (metadata.references) next.references = metadata.references.map(remapReference);
        if (completed) {
            next.screenVersionId = completed;
            next.taskCompletedAt = metadata.taskCompletedAt;
            if (metadata.screenVersionSnapshot) {
                const { rawImage, structureBase, draft, ...snapshot } = metadata.screenVersionSnapshot;
                const importedRaw = rawImage && importedScreenImage(rawImage.storageKey, "", media);
                const importedBase = structureBase && importedScreenImage(structureBase.storageKey, "", media);
                next.screenVersionSnapshot = {
                    ...snapshot,
                    ...(snapshot.agentMessageCount !== undefined && { agentMessageCount: 0 }),
                    draft: remapScreenDraft(draft, media),
                    ...(importedRaw && { rawImage: { storageKey: importedRaw.storageKey } }),
                    ...(structureBase && importedBase && { structureBase: { ...structureBase, storageKey: importedBase.storageKey } }),
                };
            }
        } else if (screen && metadata.status === "loading") {
            // The pending node can still carry its previous run's pixels; that version has its own archive node.
            delete next.storageKey;
            delete next.content;
            delete next.previewContent;
        }
        if (metadata.mediaVersions) {
            next.mediaVersions = metadata.mediaVersions.map((version) => {
                const { assetId: _oldAsset, ...file } = version.media;
                if (file.imageRotation) file.imageRotation = remapScreenRotation(file.imageRotation, media);
                const imported = file.storageKey && media.get(file.storageKey);
                if (imported) {
                    file.storageKey = imported.storageKey;
                    file.content = imported.url;
                    file.previewContent = imported.url;
                }
                const generation = version.generation && { ...version.generation };
                if (generation) {
                    delete generation.taskId;
                    if (generation.references) generation.references = generation.references.map(remapReference);
                }
                return { ...version, media: file, generation };
            });
        }
        return { ...node, metadata: next };
    }
    if (node.type !== CanvasNodeType.Model3D) return { ...node, metadata };

    const state = node.metadata?.model3d;
    const result = state?.result;
    const resultMedia = result ? media.get(result.storageKey || `resource:${result.resourceId}`) : undefined;
    // 与查看器一致，存在生成结果时以 result 为准；普通导入模型使用顶层定位。
    const resultKey = resultMedia?.storageKey || result?.storageKey;
    const storageKey = result ? (isBlob(resultKey) ? undefined : resultKey) : metadata.storageKey;
    const content = result ? resultMedia?.url || (isBlob(result.url) ? "" : result.url) : metadata.content;
    const next = resetGenerationTaskMetadata(metadata, storageKey || content ? "success" : "idle");
    delete next.assetId;
    delete next.generationEffectKeys;
    next.storageKey = storageKey;
    next.content = content;
    next.previewContent = content;
    next.mimeType = result?.mimeType || metadata.mimeType;
    next.bytes = result?.bytes ?? metadata.bytes;
    next.model3dFormat = model3DFormat({ format: result?.format || metadata.model3dFormat, fileName: result?.fileName || node.title, mimeType: metadata.mimeType, url: content }) || undefined;
    const remapImage = (image: Model3DImageBinding | undefined): Model3DImageBinding | undefined => {
        if (!image) return undefined;
        const replacement = media.get(image.storageKey || `resource:${image.resourceId}`);
        if (!replacement) return { ...image, url: isBlob(image.url) ? undefined : image.url };
        return { ...image, ...replacement, resourceId: replacement.storageKey.startsWith("resource:") ? replacement.storageKey.slice("resource:".length) : undefined };
    };
    if (state)
        next.model3d = {
            ...state,
            run: undefined,
            draft: { ...state.draft, parameters: { ...state.draft.parameters }, image: remapImage(state.draft.image), views: Object.fromEntries(Object.entries(state.draft.views).map(([view, image]) => [view, remapImage(image)])) },
            result: result && (storageKey || content) ? { ...result, assetId: "", storageKey: storageKey || "", url: content || "", resourceId: storageKey?.startsWith("resource:") ? storageKey.slice("resource:".length) : "" } : undefined,
        };
    return { ...node, metadata: next };
}
