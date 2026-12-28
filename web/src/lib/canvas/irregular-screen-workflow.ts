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
    /** 记录对话中的实际底图和消息位置，继续精修已通过的版本时也保留来源。 */
    agent?: { draftId: string; messageCount: number; sourceVersionId: string; startedAt: string };
    /** Existing checkpoints without a mode resume with the original request body. */
    referenceMode?: "multi" | "free";
    sourceVersionId?: string;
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
    textModel?: string;
    refinementModel?: string;
    agentSkipped?: ScreenAgentOptionalStep[];
    fields: ScreenWizardFields;
    optimizedPromptFingerprint?: string;
    /** 纯翻译不更新读图记录。由分步描述生成的正文另存摘要，用于识别换图前的手改内容。 */
    optimizedReferences?: { fingerprint: string; generatedPositiveHash?: string };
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
    maskSource?: "alpha" | "black-background" | "uploaded" | "standalone";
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

export type ScreenRefinementStructure = { uv: IrregularScreenImage; mask?: IrregularScreenImage } | { uv?: undefined; mask: IrregularScreenImage };

export function screenRefinementStructure(draft?: ScreenProjectDraft): ScreenRefinementStructure | undefined {
    // 仅蒙版生图会把同一张图存入 uv 和 mask，精修只使用显示范围，不能把轮廓当成线稿。
    if (draft?.maskSource === "standalone") return draft.mask?.storageKey ? { mask: draft.mask } : undefined;
    if (draft?.uv?.storageKey) return { uv: draft.uv, mask: draft.mask };
}

export type ScreenAgentOptionalStep = "style" | "composition" | "lighting";
export type ScreenAgentMessage = {
    role: "user" | "assistant";
    text: string;
    referenceLabel?: string;
    /** 助手追问时，显示与该问题对应的快捷选项。 */
    askFor?: ScreenAgentOptionalStep | "scene";
    /** 将当时的引导问题与回答一起记录，换步骤后仍能按原顺序回看。 */
    question?: string;
    /** 尚未拿到有效回答的提问留在时间线中，不作为已完成的上下文发给模型。 */
    incomplete?: true;
    proposal?: Partial<ScreenWizardFields>;
};
export type ScreenAgentThread = {
    messages: ScreenAgentMessage[];
    /** 只控制当前轮次是否展示生图选项，不能作为提交授权。 */
    offerGeneration?: boolean;
    suggestion?: { source: string; patch: Partial<ScreenWizardFields> };
    /** 引用和待确认的编辑要求均不代表付费授权。 */
    refinement?: { versionId: string; prompt?: string; editMode?: ScreenRefinementRun["editMode"]; runId?: string };
    pending?: { source: string; message: string; model: string; receipt: { clientOperationId: string; taskId?: string; step: number } };
};

export type ScreenProjectWorkflow = {
    activeDraftId: string;
    drafts: Record<string, ScreenProjectDraft>;
    agentMode?: boolean;
    agentThreads?: Record<string, ScreenAgentThread>;
    lastCompletedTaskId?: string;
    deliveryId?: string;
    refinements?: Record<string, ScreenRefinementRun>;
    refinementHistory?: Record<string, ScreenRefinementRun[]>;
};

export function screenRefinementRuns(workflow: ScreenProjectWorkflow | undefined, baseVersionId: string): ScreenRefinementRun[] {
    const history = workflow?.refinementHistory?.[baseVersionId] || [];
    const current = workflow?.refinements?.[baseVersionId];
    return current ? [...history, current] : history;
}

// 一次精修可以从此前通过校对的成图开始。历史多轮任务中，未通过的结果不会成为下一轮底图。
export function screenRefinementVersions(workflow: ScreenProjectWorkflow | undefined, baseVersionId: string) {
    return screenRefinementRuns(workflow, baseVersionId).flatMap((run, index) => {
        let sourceVersionId = run.agent?.sourceVersionId || run.sourceVersionId || baseVersionId;
        let source = run.base;
        return run.rounds.map((round) => {
            const id = screenRefinementRoundId(baseVersionId, round.round, run.id);
            const version = { id, sourceVersionId, source, run, runNumber: index + 1, round };
            if (round.outcome === "accepted" && round.image) {
                sourceVersionId = id;
                source = round.image;
            }
            return version;
        });
    });
}

export type ScreenVersionSnapshot = {
    draftId?: string;
    /** 在对应草稿的第几条消息后提交。版本只引用位置，不复制会话。 */
    agentMessageCount?: number;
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
    const agent = snapshot.agentMessageCount !== undefined;
    const advance = (draft.step === 4 || agent) && (finishing || canonicalize(draft) === canonicalize(snapshot.draft));
    // 对话与分步共用草稿。对话出图只选中新版本，不替用户确认分步页。
    const drafts = advance ? { ...workflow.drafts, [owner]: { ...draft, selectedVersionId: taskId, ...(!agent && { completedSteps: [...new Set<ScreenProjectStep>([...(draft.completedSteps || []), 4])] }) } } : workflow.drafts;
    return { ...scene, workflow: { ...workflow, lastCompletedTaskId: taskId, drafts } };
}

/** Keep immutable resources, not an upload Blob or a per-tab object URL, in project documents. */
export function screenDraftImage(image: IrregularScreenImage | null | undefined): IrregularScreenImage | undefined {
    if (!image) return undefined;
    if (!image.storageKey.startsWith("resource:") && !image.storageKey.startsWith("image:")) throw new Error("请等待图片上传完成后保存草稿");
    const { storageKey, width, height, name, mimeType, bytes, assetId } = image;
    return { storageKey, width, height, name, mimeType, bytes, assetId };
}
