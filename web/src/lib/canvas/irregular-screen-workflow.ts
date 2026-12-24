import { canonicalize } from "json-canonicalize";
import type { CanvasNodeData } from "@/types/canvas";
import type { IrregularScreenImage, IrregularScreenScene, ScreenGenerationMode, ScreenOutputSizeMode } from "./irregular-screen-domain";
import { emptyScreenWizardFields, type ScreenWizardFields } from "./irregular-screen-fields";
import type { IrregularScreenMaskMode } from "./irregular-screen-mask";
import type { ScreenGenerationSettings } from "./irregular-screen-model";
import type { ControlNetBinding } from "./generation-contract.generated";
import type { ScreenUVGeometry } from "./irregular-screen-geometry";

export const screenProjectSteps = ["上传屏幕结构图", "选择风格", "描述画面", "生成单帧", "精修", "扩精度与交付"] as const;
export type ScreenProjectStep = 1 | 2 | 3 | 4 | 5 | 6;
export type ScreenReviewCheck = "outline" | "overlap" | "seam";
export const MAX_SCREEN_REFINEMENT_ROUNDS = 3;

export type ScreenRefinementRound = {
    round: number;
    editPrompt: string;
    imageModel?: string;
    createdAt?: string;
    image?: IrregularScreenImage;
    rawImage?: IrregularScreenImage;
    outcome?: "accepted" | "rejected";
    summary?: string;
};

export type ScreenRefinementRun = {
    id?: string;
    /** Existing checkpoints without a mode resume with the original request body. */
    referenceMode?: "multi";
    /** Checkpoints with this flag use the manually approved prompt and single-image review. */
    manual?: true;
    /** Existing runs preserve the original composition. */
    editMode?: "detail" | "composition";
    imageModel: string;
    textModel: string;
    base: IrregularScreenImage;
    rounds: ScreenRefinementRound[];
    status: "running" | "awaiting-prompt" | "complete" | "failed" | "stopped";
    summary?: string;
    plan?: { summary: string; editPrompt: string };
    bestRound?: number;
};

export function screenRefinementPrompt(run: ScreenRefinementRun | undefined) {
    return run?.rounds.at(-1)?.editPrompt ?? run?.plan?.editPrompt ?? "";
}

export function pendingScreenRefinementStage(run?: ScreenRefinementRun) {
    const round = run?.rounds.at(-1);
    if (run?.status !== "running" || !round || round.outcome) return;
    if (round.image) return "review";
    if (round.rawImage) return "registration";
}

export function screenRefinementRoundId(baseVersionId: string, round: number, runId?: string) {
    return `${baseVersionId}:refinement:${runId ? `${runId}:` : ""}${round}`;
}

export type ScreenProjectDraft = {
    step: ScreenProjectStep;
    fields: ScreenWizardFields;
    optimizedPromptFingerprint?: string;
    liblibTranslation?: { source: string; positive: string; negative: string; editable?: boolean };
    promptBeforeOverflow?: { positive: string; negative: string };
    completedSteps?: ScreenProjectStep[];
    model: string;
    size?: string;
    /** Provider size when it differs from the working raster, such as a native aspect ratio. */
    modelSize?: string;
    sizeMode?: ScreenOutputSizeMode;
    quality?: string;
    imageResolution?: string;
    advanced?: ScreenGenerationSettings;
    /** Retained for display of historical image-to-image versions. */
    generationMode?: ScreenGenerationMode;
    inpaint?: boolean;
    maskMode?: IrregularScreenMaskMode;
    maskSource?: "alpha" | "black-background" | "uploaded";
    originalUV?: IrregularScreenImage;
    uv?: IrregularScreenImage;
    mask?: IrregularScreenImage;
    subject?: IrregularScreenImage;
    subjectOriginal?: IrregularScreenImage;
    styleReference?: IrregularScreenImage;
    contentReference?: IrregularScreenImage;
    deliveryWidth?: number;
    sourceVersionId?: string;
    selectedVersionId?: string;
};

export type ScreenProjectWorkflow = {
    activeDraftId: string;
    drafts: Record<string, ScreenProjectDraft>;
    lastCompletedTaskId?: string;
    deliveryId?: string;
    reviewChecks?: Record<string, ScreenReviewCheck[]>;
    refinements?: Record<string, ScreenRefinementRun>;
    refinementHistory?: Record<string, ScreenRefinementRun[]>;
};

export function screenRefinementRuns(workflow: ScreenProjectWorkflow | undefined, baseVersionId: string): ScreenRefinementRun[] {
    const history = workflow?.refinementHistory?.[baseVersionId] || [];
    const current = workflow?.refinements?.[baseVersionId];
    return current ? [...history, current] : history;
}

export type ScreenVersionSnapshot = {
    draftId?: string;
    draft: ScreenProjectDraft;
    prompt: string;
    /** Submitted Liblib negative prompt. Legacy snapshots omit this field. */
    negativePrompt?: string;
    modelLabel: string;
    standardImageModel?: true;
    standardReferences?: true;
    controls?: ControlNetBinding[];
    loras?: { modelId: string; name: string; weight: number }[];
    rawImage?: { storageKey: string };
    uvGeometry?: ScreenUVGeometry;
    /** 旧版两阶段作品保留底图供历史预览和导出。 */
    structureBase?: Pick<IrregularScreenImage, "storageKey" | "width" | "height" | "mimeType" | "bytes"> & { taskId: string; modelLabel: string };
    executionConfirmed?: boolean;
    createdAt: string;
};

export function emptyScreenWorkflow(): ScreenProjectWorkflow {
    return { activeDraftId: "main", drafts: { main: { step: 1, fields: emptyScreenWizardFields(), model: "" } } };
}

/** Record the result and its owning draft in the same project update, whoever materialized the task. */
export function applyScreenGenerationCompletion(scene: IrregularScreenScene, nodes: CanvasNodeData[], previousNodes?: CanvasNodeData[]): IrregularScreenScene {
    const workflow = scene.workflow;
    if (!workflow) return scene;
    const metadata = nodes.find((node) => node.id === scene.nodeIds.generation)?.metadata;
    const snapshot = metadata?.screenVersionSnapshot;
    const taskId = metadata?.taskId;
    if (!taskId || workflow.lastCompletedTaskId === taskId || !snapshot || metadata.status !== "success" || !metadata.assetId || !metadata.storageKey) return scene;
    const owner = snapshot.draftId || (snapshot.draft.sourceVersionId ? "from-" + snapshot.draft.sourceVersionId : "main");
    const draft = workflow.drafts[owner];
    if (!draft) return scene;
    const before = previousNodes?.find((node) => node.id === scene.nodeIds.generation)?.metadata;
    const finishing = before?.taskId === taskId && (before.status !== "success" || !before.assetId || !before.storageKey);
    // Older documents saved the image and draft separately. Recover an unchanged submitted draft,
    // while keeping a later manual return to editing or a different version selection intact.
    const advance = draft.step === 4 && (finishing || canonicalize(draft) === canonicalize(snapshot.draft));
    // 首版留在生成页，用户可以继续精修或直接交付。
    const drafts = advance ? { ...workflow.drafts, [owner]: { ...draft, selectedVersionId: taskId, completedSteps: [...new Set<ScreenProjectStep>([...(draft.completedSteps || []), 4])] } } : workflow.drafts;
    return { ...scene, workflow: { ...workflow, lastCompletedTaskId: taskId, drafts } };
}

/** Keep immutable resources, not an upload Blob or a per-tab object URL, in project documents. */
export function screenDraftImage(image: IrregularScreenImage | null | undefined): IrregularScreenImage | undefined {
    if (!image) return undefined;
    if (!image.storageKey.startsWith("resource:") && !image.storageKey.startsWith("image:")) throw new Error("请等待图片上传完成后保存草稿");
    const { storageKey, width, height, name, mimeType, bytes, assetId } = image;
    return { storageKey, width, height, name, mimeType, bytes, assetId };
}
