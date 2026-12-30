import { useQuery } from "@tanstack/react-query";
import { getScreenAgentModels } from "@/services/api/screen-agent-models";
import { useRefinementModes } from "./screen-refinement-review";
import { canonicalize } from "json-canonicalize";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";
import { nanoid } from "nanoid";
import { saveAs } from "file-saver";
import { useEffectiveConfig, modelDisplayName, modelOptionName } from "@/stores/use-config-store";
import { emptyScreenWizardFields, screenWizardAutomaticPrompt, screenWizardPrompt, screenWizardStepIssue, screenWizardStructuredPrompt, type ScreenWizardFields } from "@/lib/canvas/irregular-screen-fields";
import type { ScreenUVGeometry } from "@/lib/canvas/irregular-screen-geometry";
import {
    applyScreenGenerationCompletion,
    pendingScreenRefinementStage,
    screenDraftImage,
    screenRefinementPrompt,
    screenRefinementRoundId,
    screenRefinementRuns,
    screenRefinementStructure,
    screenRefinementVersions,
    type ScreenProjectDraft,
    type ScreenAgentThread,
    type ScreenAgentOptionalStep,
    type ScreenProjectStep,
    type ScreenRefinementRun,
    type ScreenVersionSnapshot,
} from "@/lib/canvas/irregular-screen-workflow";
import { prepareScreenUV, prepareScreenSubject, prepareScreenDisplayMask, screenDisplayAspectMatches } from "./screen-wizard-media";
import { forkScreenProjectDraft, switchScreenProjectDraft, setScreenProjectDelivery, updateScreenProjectDraft, updateScreenProjectRefinement, saveScreenAgentThread } from "./screen-project-storage";
import { screenAgentStage, screenAgentStep } from "./screen-agent-guide";
import { exportScreenVersion } from "./screen-delivery";
import { ScreenPromptTooLongError, screenWizardLiblibPromptError, screenWizardEffectivePrompt, screenWizardLiblibPromptLengthError, screenWizardLiblibTriggerError } from "./screen-wizard-prompt-optimization";
import { hasScreenPromptChinese } from "./screen-wizard-prompt-translation";
import { optimizeScreenWizardPrompts, screenPromptOptimizationChoices, screenPromptOptimizationModel, screenPromptOptimizationRequirements, type ScreenPromptOptimizationTracking, type ScreenPromptReferenceRole } from "./screen-wizard-prompt-task";
import { screenProjectVersionNodes } from "./screen-project-library";
import { ensureScreenCanvasResult } from "./screen-canvas-handoff";
import { screenVersionLabels } from "./screen-version-label";
import { runScreenAgentTurn } from "./screen-agent-task";
import { screenChatImages, screenChatResults } from "./screen-agent-action";
import { useCanvasStore, type CanvasProject } from "@/stores/canvas/use-canvas-store";
import { useUserStore } from "@/stores/use-user-store";
import { imageSizeAllowed, modelCapabilityConfigFor, normalizeImageValue } from "@/lib/model-capabilities";
import { modelQuoteRequest, requestCreditCost } from "@/lib/model-pricing";
import { useCanvasModelQuote } from "@/components/canvas/use-canvas-model-quote";
import { liblibLoraQuoteOptions } from "@/lib/canvas/liblib-lora-quote";
import { generationTaskShowsProgress, generationTaskStageLabel } from "@/lib/generation-task-display";
import { readNodeGenerationSpec } from "@/lib/canvas/generation-contract";
import { referenceImageSizeSelection } from "@/lib/canvas/canvas-reference-image-size";
import { modelPromptLengthError } from "@/lib/model-selection";
import { grokImagePromptLimitError } from "@/lib/grok-image-prompt-limit";
import { isIrregularScreenScene, parseIrregularScreenOutputSize, resolveIrregularScreenOutputSize, screenVersionId, type ScreenOutputSizeMode } from "@/lib/canvas/irregular-screen-domain";
import { mergeThreeWayValue } from "@/lib/canvas/agent-canvas-patch";
import {
    screenPickerConfig,
    screenDefaultSettings,
    screenModelDefaults,
    screenTextImageLimits,
    screenModelError,
    screenModelRequirements,
    screenReferenceSizes,
    screenUsesStandardImageModel,
    screenUsesF1StructureControls,
    screenWorkingSize,
    screenControlParameters,
    screenProviderOptions,
    screenSettingsFromControl,
    screenSettingsFromControlSelection,
    screenSettingsFromProvider,
    screenSettingsForModel,
    screenSettingsWithDefaultLora,
    screenStructureControls,
} from "@/lib/canvas/irregular-screen-model";
import { liblibLoraConfigurationError, liblibLoraModelId, LIBLIB_LORA_DEFAULT_WEIGHT } from "@/lib/canvas/liblib-lora";
import { validateControlNetBindings } from "@/lib/canvas/controlnet";
import { controlNetType, switchControlNetPreprocessor, switchControlNetType } from "@/lib/canvas/controlnet-options";
import { loadCanvasProjectForEditing, saveRemoteUserDataNow } from "@/services/user-data-sync";
import { getImageBlob } from "@/services/image-storage";
import { persistScreenImage, screenImageFromNode, type ScreenImage } from "@/services/irregular-screen-media";
import { saveScreenCanvas, saveScreenSources, submitScreenGeneration, recoverScreenGeneration, prepareScreenWorkingStructure, persistScreenWorkingControl, type ScreenWorkingStructure } from "@/services/irregular-screen-generation";
import { freeScreenModels, pickScreenRefinementModels, screenRefinementModelCandidates, ScreenRefinementAssessmentError, ScreenRefinementEditError, ScreenRefinementModelUnavailableError } from "@/services/irregular-screen-refinement-task";
import { runScreenRefinement, screenRefinementEditTarget, screenRefinementRegistrationRetry } from "@/services/irregular-screen-refinement";
import { screenRefinementFrameMatches } from "@/services/irregular-screen-refinement-media";
import { GenerationPromptLimitError } from "@/services/api/generation-task";
import { isGenerationTaskTerminalError } from "@/services/api/task-center";
import { ApiError } from "@/services/api/request";
import { resourceIdFromStorageKey } from "@/services/api/resources";
import { createScreenCreationSession, type ScreenCreationSession } from "./screen-creation-session";
import type { ScreenStudioProps, ScreenAgentGeneration, ScreenCreationResult, ScreenCreationRefinement, ScreenMaskMode } from "./screen-creation-types";

type ScreenPrompts = { positive: string; negative: string };
type ScreenOperation = { kind: "prepare"; startedAt: string; size: string } | { kind: "generate" | "refine" | "export" | "canvas" };
const geometryControlTypes = new Set(["canny", "softedge", "mlsd", "lineart", "scribble", "depth", "normal", "segment"]);

function screenPromptFingerprint(context: string, prompts: ScreenPrompts) {
    return bytesToHex(sha256(JSON.stringify([context, prompts])));
}

function pendingScreenTask(project?: CanvasProject | null) {
    if (!project || !isIrregularScreenScene(project.creationScene)) return;
    const metadata = project.nodes.find((node) => node.id === project.creationScene!.nodeIds.generation)?.metadata;
    if (!metadata || metadata.status === "success" || metadata.taskStatus === "failed" || metadata.taskStatus === "cancelled") return;
    if (metadata.taskId || metadata.taskClientOperationId) return metadata;
}

export function screenTaskNeedsRecovery(project?: CanvasProject | null) {
    return !!pendingScreenTask(project);
}

function screenRefinementSubject(draft: ScreenProjectDraft | undefined, legacy: boolean) {
    if (!draft?.fields.useSubject) return;
    // Legacy runs must keep the same subject resource when replaying a submitted review.
    return legacy ? draft.subjectOriginal || draft.subject : draft.subject || draft.subjectOriginal;
}

function screenVersionResults(project: CanvasProject): ScreenCreationResult[] {
    return screenProjectVersionNodes(project).flatMap((node) => {
        const id = screenVersionId(node)!;
        const snapshot = node.metadata!.screenVersionSnapshot;
        const base: ScreenCreationResult = {
            id,
            url: "",
            storageKey: node.metadata!.storageKey,
            snapshot,
            width: node.metadata!.naturalWidth,
            height: node.metadata!.naturalHeight,
            bytes: node.metadata!.bytes,
            createdAt: node.metadata!.taskCompletedAt || node.updatedAt,
        };
        if (!snapshot) return [base];
        const refinements = screenRefinementVersions(project.creationScene?.workflow, id);
        return [
            ...refinements
                .flatMap(({ id: resultId, run, runNumber, round, sourceVersionId }): ScreenCreationResult[] => {
                    const image = round.image || round.rawImage;
                    if (!image) return [];
                    return [
                        {
                            id: resultId,
                            url: "",
                            storageKey: image.storageKey,
                            bytes: image.bytes,
                            width: image.width,
                            height: image.height,
                            createdAt: round.createdAt || base.createdAt,
                            refinementBaseId: id,
                            refinementRunId: run.id,
                            refinementRunNumber: runNumber,
                            refinementReferenceMode: run.referenceMode,
                            refinementRound: round.round,
                            refinementOutcome: round.outcome,
                            refinementSummary: round.summary,
                            refinementRawOnly: !round.image,
                            snapshot: {
                                ...(run.agent && { draftId: run.agent.draftId, agentMessageCount: run.agent.messageCount }),
                                draft: { ...snapshot.draft, sourceVersionId },
                                prompt: round.editPrompt,
                                modelLabel: round.imageModel || run.imageModel,
                                standardImageModel: true,
                                rawImage: round.image && round.rawImage,
                                uvGeometry: snapshot.uvGeometry,
                                createdAt: round.createdAt || snapshot.createdAt,
                            },
                        },
                    ];
                })
                .reverse(),
            base,
        ];
    });
}

export function useScreenCreation(): ScreenStudioProps {
    const navigate = useNavigate();
    const { canvasId } = useParams();
    const [searchParams] = useSearchParams();
    const userId = useUserStore((state) => state.user?.id);
    const creditsEnabled = useUserStore((state) => state.features.creditsEnabled);
    const baseConfig = useEffectiveConfig();
    const config = useMemo(() => screenPickerConfig(baseConfig), [baseConfig]);
    const defaultModel = useMemo(() => config.models.find((value) => screenUsesF1StructureControls(config, value)) || config.models.find((value) => !screenUsesStandardImageModel(config, value)) || config.models[0] || "", [config]);
    const projects = useCanvasStore((state) => state.projects);
    const draftId = useRef(canvasId);
    const project = projects.find((item) => item.id === (canvasId || draftId.current));
    const [model, setModelValue] = useState("");
    const [savedTextModel, setPromptTextModel] = useState("");
    const [freeModes, setFreeModes] = useRefinementModes();
    const [refinementModel, setRefinementModel] = useState("");
    const [agentSkipped, setAgentSkipped] = useState<ScreenAgentOptionalStep[]>([]);
    const workflow = project?.creationScene?.workflow;
    const agentMode = !!workflow?.agentMode;
    const [sizeSelection, setSizeSelection] = useState<{ value: string; mode: ScreenOutputSizeMode } | null>(null);
    const [quality, setQuality] = useState("auto");
    const [imageResolution, setImageResolution] = useState("auto");
    const [fields, setFields] = useState(emptyScreenWizardFields);
    const editorPositive = screenWizardPrompt(fields, "zh");
    const prompt = editorPositive.trim();
    const [step, setStep] = useState<ScreenProjectStep>(1);
    const reviewOpen = searchParams.get("review") === "1";
    const [completedSteps, setCompleted] = useState<ScreenProjectStep[]>([]);
    const [deliveryWidth, setDeliveryWidth] = useState(1280);
    const [sourceVersionId, setSourceVersionId] = useState<string>();
    const [maskSource, setMaskSource] = useState<ScreenProjectDraft["maskSource"]>();
    const [originalUV, setOriginalUV] = useState<ScreenImage | null>(null);
    const [subject, setSubject] = useState<ScreenImage | null>(null);
    const [subjectOriginal, setSubjectOriginal] = useState<ScreenImage | null>(null);
    const [styleReference, setStyleReference] = useState<ScreenImage | null>(null);
    const draftKey = useRef("main");
    const lastDraft = useRef<ScreenProjectDraft | null>(null);
    const lastStoredDraft = useRef<ScreenProjectDraft | undefined>(undefined);
    const [draftConflict, setDraftConflict] = useState(false);
    const [settings, setAdvancedValue] = useState(() => screenDefaultSettings(baseConfig, ""));
    const [mask, setMask] = useState<ScreenImage | null>(null);
    const [outputMask, setOutputMask] = useState<ScreenImage | null>(null);
    const [maskMode, setMaskModeValue] = useState<ScreenMaskMode>("alpha");
    const results = useMemo(() => (project ? screenVersionResults(project) : []), [project]);
    const versionLabels = useMemo(() => screenVersionLabels(results), [results]);
    const [selectedResultId, setSelectedResultId] = useState("");
    const [operation, setOperation] = useState<ScreenOperation>();
    const busy = operation !== undefined;
    const [promptWait, setPromptWait] = useState<ScreenStudioProps["promptWait"]>();
    const optimizingPrompt = promptWait && !promptWait.automatic;
    const stoppedPrompt = useRef<{ key: string; operation: Pick<ScreenPromptOptimizationTracking, "projectId" | "clientOperationId"> } | undefined>(undefined);
    const [optimizedPrompt, setOptimizedPrompt] = useState<{ context: string; input: ScreenPrompts; output: ScreenPrompts }>();
    const [optimizedPromptFingerprint, setOptimizedPromptFingerprint] = useState<string>();
    const [optimizedReferences, setOptimizedReferences] = useState<ScreenProjectDraft["optimizedReferences"]>();
    const [translation, setTranslation] = useState<ScreenProjectDraft["liblibTranslation"]>();
    const [oversizedDraft, setOversizedDraft] = useState<{ original?: ScreenPrompts; reason?: string }>();
    const [uploading, setUploading] = useState(false);
    const [loading, setLoading] = useState(Boolean(canvasId));
    const [loadFailed, setLoadFailed] = useState(false);
    const [error, setError] = useState("");
    const [statusText, setStatusText] = useState("");
    const [refinementModelIssue, setRefinementModelIssue] = useState<{ baseId: string; checkpoint: ScreenRefinementRun; capability: ScreenRefinementModelUnavailableError["capability"] }>();
    const [storageNotice, setStorageNotice] = useState("");
    const lock = useRef<symbol | null>(null);
    const automaticOptimization = useRef<AbortController | null>(null);
    const unsavedOptimizationScope = useRef<string>(undefined);
    const uploadEpoch = useRef(0);
    const lifetime = useRef<ScreenCreationSession | null>(null);
    const profile = model ? modelCapabilityConfigFor(baseConfig, model).image : undefined;
    const standardImageModel = Boolean(model && screenUsesStandardImageModel(baseConfig, model));
    const fixedStructureControls = Boolean(model && screenUsesF1StructureControls(baseConfig, model));
    const advanced = screenSettingsWithDefaultLora(baseConfig, model, settings);
    const { channel, protocol } = screenModelDefaults(baseConfig, model);
    const requestedSize = sizeSelection?.value || "";
    const modelAllowsSize = profile && profile.size.parameter !== "none" && imageSizeAllowed(profile, requestedSize);
    const selectedSize = modelAllowsSize && screenWorkingSize(requestedSize) ? sizeSelection : null;
    let modelSize = selectedSize?.value || "";
    let sizeError = "";
    if (!modelSize && mask && profile) {
        try {
            if (standardImageModel) {
                const suggested = referenceImageSizeSelection(baseConfig, model, mask, { quality, imageResolution })?.size || "";
                const permitted = screenReferenceSizes(profile);
                modelSize = permitted.includes(suggested) ? suggested : permitted[0] || "";
            } else {
                modelSize = resolveIrregularScreenOutputSize(mask, profile);
            }
        } catch (failure) {
            sizeError = errorText(failure);
        }
    }
    const size = screenWorkingSize(modelSize);

    const pendingModelDraft = useRef<ScreenProjectDraft | undefined>(undefined);
    const restoreDraft = (draft: ScreenProjectDraft) => {
        const image = (value: ScreenProjectDraft["uv"]): ScreenImage | null => (value ? { ...value, url: "" } : null);
        pendingModelDraft.current = draft;
        const selected = draft.model || defaultModel;
        setModelValue(selected);
        setPromptTextModel(draft.textModel || "");
        setRefinementModel(draft.refinementModel || "");
        setAgentSkipped(draft.agentSkipped || []);
        setAdvancedValue(draft.advanced || screenDefaultSettings(baseConfig, selected));
        const savedSize = draft.modelSize || draft.size;
        setSizeSelection(savedSize ? { value: savedSize, mode: draft.sizeMode || "auto" } : null);
        setQuality(draft.quality || "auto");
        setImageResolution(draft.imageResolution || modelCapabilityConfigFor(baseConfig, selected).image?.resolution.default || "auto");
        setMaskModeValue(draft.maskMode || "alpha");
        setSubject(image(draft.subject));
        setSubjectOriginal(image(draft.subjectOriginal));
        setStyleReference(image(draft.styleReference));
        setOriginalUV(image(draft.originalUV));
        setMask(image(draft.uv));
        setOutputMask(image(draft.mask));
        const fields = { ...draft.fields };
        if ("optimizedStructure" in fields) delete fields.optimizedStructure;
        delete fields.referenceMode;
        setFields(fields);
        setOptimizedPromptFingerprint(draft.optimizedPromptFingerprint);
        setOptimizedReferences(draft.optimizedReferences);
        setTranslation(draft.liblibTranslation);
        setOversizedDraft(draft.promptBeforeOverflow ? { original: draft.promptBeforeOverflow } : undefined);
        setStep(draft.step);
        setCompleted(draft.completedSteps || []);
        setDeliveryWidth(draft.deliveryWidth || 1280);
        setMaskSource(draft.maskSource);
        setSourceVersionId(draft.sourceVersionId);
        setSelectedResultId(draft.selectedVersionId || "");
    };

    useLayoutEffect(() => {
        const session = createScreenCreationSession();
        lifetime.current = session;
        return () => {
            session.dispose();
            uploadEpoch.current++;
        };
    }, [canvasId, userId]);

    useEffect(() => {
        const session = lifetime.current!;
        draftId.current = canvasId;
        lastDraft.current = null;
        lastStoredDraft.current = undefined;
        pendingModelDraft.current = undefined;
        setDraftConflict(false);
        draftKey.current = "main";
        lock.current = null;
        uploadEpoch.current++;
        const initialModel = canvasId ? "" : defaultModel;
        setError("");
        setStorageNotice("");
        setStatusText("");
        setSelectedResultId("");
        setRefinementModel("");
        setOperation(undefined);
        setPromptWait(undefined);
        stoppedPrompt.current = undefined;
        setOptimizedPrompt(undefined);
        setOversizedDraft(undefined);
        setOptimizedPromptFingerprint(undefined);
        setOptimizedReferences(undefined);
        setTranslation(undefined);
        setUploading(false);
        setLoadFailed(false);
        setFields(emptyScreenWizardFields());
        setStep(1);
        setCompleted([]);
        setDeliveryWidth(1280);
        setSourceVersionId(undefined);
        setMaskSource(undefined);
        setOriginalUV(null);
        setSubject(null);
        setSubjectOriginal(null);
        setStyleReference(null);
        setMask(null);
        setOutputMask(null);
        setMaskModeValue("alpha");
        setSizeSelection(null);
        setQuality("auto");
        setImageResolution(modelCapabilityConfigFor(baseConfig, initialModel).image?.resolution.default || "auto");
        setModelValue(initialModel);
        setAdvancedValue(screenDefaultSettings(baseConfig, initialModel));
        if (!canvasId) {
            setLoading(false);
            return;
        }
        setLoading(true);
        void (async () => {
            const loaded = await loadCanvasProjectForEditing(canvasId);
            session.assertActive();
            if (!loaded) throw new Error("场景读取失败，请重新打开场景");
            if (!isIrregularScreenScene(loaded.creationScene)) throw new Error("这个画布没有异形屏设置，请从新建场景开始");
            if (loaded.creationScene.workflow) {
                const workflow = loaded.creationScene.workflow;
                const key = searchParams.get("draft") || workflow.activeDraftId;
                const draft = workflow.drafts[key];
                if (!draft) throw new Error("该修改稿不存在，请从项目首页继续制作");
                if (key !== workflow.activeDraftId) switchScreenProjectDraft(loaded.id, key);
                draftKey.current = key;
                lastStoredDraft.current = draft;
                restoreDraft(draft);
                return;
            }
            const ids = loaded.creationScene.nodeIds;
            const node = loaded.nodes.find((item) => item.id === ids.generation);
            const control = loaded.nodes.find((item) => item.id === ids.controlImage);
            const output = loaded.nodes.find((item) => item.id === ids.outputMask);
            const subjectId = ids.subjectReference || loaded.creationScene.inactiveSubjectNodeId;
            const subjectNode = loaded.nodes.find((item) => item.id === subjectId);
            if (!node || !control || (ids.outputMask && !output)) throw new Error("场景节点已被移除，请打开完整画布恢复节点或新建场景");
            const spec = readNodeGenerationSpec(node);
            if (!spec || spec.modelSelection?.kind !== "channel") throw new Error("场景模型设置不完整，请在画布中检查");
            const selected = `${spec.modelSelection.channelId}::${spec.modelSelection.modelKey}`;
            const images = await Promise.all([screenImageFromNode(control), output ? screenImageFromNode(output) : null, subjectNode ? screenImageFromNode(subjectNode) : null]);
            session.assertActive();
            const params = spec.options.controlNet?.[0]?.parameters;
            const defaults = screenDefaultSettings(baseConfig, selected);
            const provider = node.metadata?.providerOptions?.[screenModelDefaults(baseConfig, selected).protocol] || {};
            let next = screenSettingsFromProvider(defaults, {
                ...provider,
                ...(node.metadata?.providerOptions?.["liblib-image"]?.additionalNetwork !== undefined ? { additionalNetwork: node.metadata.providerOptions["liblib-image"].additionalNetwork } : {}),
            });
            if (params) next = screenSettingsFromControl(next, params);
            setModelValue(selected);
            setAdvancedValue(next);
            setFields({ ...emptyScreenWizardFields(), legacyPrompt: spec.prompt, useSubject: Boolean(images[2]) });
            const restored = normalizeImageValue(
                modelCapabilityConfigFor(baseConfig, selected).image!,
                {
                    size: spec.options.size,
                    quality: spec.options.quality,
                    imageResolution: spec.options.imageResolution,
                },
                screenModelDefaults(baseConfig, selected).protocol,
            );
            const savedSize = spec.options.size?.trim();
            if (savedSize) {
                // Older scenes only saved the output size, so preserve that choice on replacement.
                setSizeSelection({ value: savedSize, mode: loaded.creationScene.sizeMode === "auto" ? "auto" : "manual" });
            }
            setQuality(restored.quality);
            setImageResolution(restored.imageResolution || "auto");
            setMask(images[0]);
            setOutputMask(images[1]);
            setSubject(images[2]);
            setOriginalUV(images[0]);
            setStep(1);
            setMaskModeValue(loaded.creationScene.maskMode || "auto");
            setStorageNotice("已读取保存的画布设置");
        })()
            .catch((failure) => {
                if (session.isActive()) {
                    setLoadFailed(true);
                    setError(errorText(failure));
                }
            })
            .finally(() => {
                if (session.isActive()) setLoading(false);
            });
        // Model catalog refresh must not overwrite edits in the currently open form.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [canvasId, userId]);

    useEffect(() => {
        if (!loading && !loadFailed && !model && defaultModel) {
            setModelValue(defaultModel);
            setImageResolution(modelCapabilityConfigFor(baseConfig, defaultModel).image?.resolution.default || "auto");
            setAdvancedValue(screenDefaultSettings(baseConfig, defaultModel));
        }
    }, [canvasId, model, defaultModel, baseConfig, loading, loadFailed]);

    // Project and model catalog load independently. Reconcile once per restored Agent draft.
    useLayoutEffect(() => {
        const draft = pendingModelDraft.current;
        if (!draft || loading || loadFailed || !agentMode || !model || !config.models.includes(model)) return;
        if (draft.model && draft.model !== model) return;
        pendingModelDraft.current = undefined;
        if (!draft.imageResolution) setImageResolution(modelCapabilityConfigFor(baseConfig, model).image?.resolution.default || "auto");
        const defaults = screenDefaultSettings(baseConfig, model);
        if (!draft.advanced) {
            setAdvancedValue(defaults);
        } else if ("error" in screenStructureControls(baseConfig, model, settings, Boolean(outputMask))) {
            const fallback = screenStructureControls(baseConfig, model, defaults, Boolean(outputMask));
            if (!("error" in fallback) && fallback.primary) setAdvancedValue(screenSettingsFromControl(settings, fallback.primary));
        }
    }, [agentMode, baseConfig, config.models, loading, loadFailed, model, outputMask, settings]);

    const recover = useCallback(
        async (id: string, session: ScreenCreationSession, signal: AbortSignal) => {
            await recoverScreenGeneration(id, signal, (task) => {
                session.assertActive();
                if (signal.aborted) return;
                setStatusText(task.status === "succeeded" ? "正在保存生成结果…" : `${generationTaskStageLabel(task)}${!agentMode && generationTaskShowsProgress(task) ? ` · ${task.providerProgress}%` : ""}`);
            });
            session.assertActive();
            if (signal.aborted) return;
            const completed = useCanvasStore.getState().openProject(id);
            const resultId = completed && isIrregularScreenScene(completed.creationScene) ? completed.creationScene.nodeIds.generation : undefined;
            const result = completed?.nodes.find((node) => node.id === resultId);
            if (!result || result.metadata?.status !== "success" || !result.metadata.storageKey || !result.metadata.assetId) throw new Error("结果尚未保存，请重新读取任务或打开完整画布检查");
            if (!completed?.creationScene?.workflow) {
                setSelectedResultId(result.metadata.taskId || result.id);
                setStep(4);
                setCompleted((steps) => (steps.includes(4) ? steps : [...steps, 4]));
            }
            setStatusText("生成完成");
            setStorageNotice("结果与画布已保存");
            setError("");
        },
        [agentMode],
    );

    useEffect(() => {
        if (!canvasId || loading || loadFailed || lock.current || !screenTaskNeedsRecovery(useCanvasStore.getState().openProject(canvasId))) return;
        const session = lifetime.current!;
        const controller = new AbortController();
        const abort = () => controller.abort();
        session.signal.addEventListener("abort", abort, { once: true });
        const token = Symbol("recover");
        lock.current = token;
        setOperation({ kind: "generate" });
        setStatusText("正在读取已提交的任务…");
        void recover(canvasId, session, controller.signal)
            .catch((failure) => {
                if (session.isActive() && !controller.signal.aborted) {
                    setError(errorText(failure));
                    setStatusText("");
                }
            })
            .finally(() => {
                if (lock.current === token) {
                    lock.current = null;
                    if (session.isActive() && !controller.signal.aborted) setOperation(undefined);
                }
            });
        return () => {
            controller.abort();
            session.signal.removeEventListener("abort", abort);
            if (lock.current === token) {
                lock.current = null;
                if (session.isActive()) setOperation(undefined);
            }
        };
    }, [canvasId, loading, loadFailed, userId, recover]);

    const setModel: ScreenStudioProps["setModel"] = (value, overrides) => {
        pendingModelDraft.current = undefined;
        setModelValue(value);
        setSizeSelection(null);
        setImageResolution(modelCapabilityConfigFor(baseConfig, value).image?.resolution.default || "auto");
        setAdvancedValue((current) => ({ ...screenSettingsForModel(baseConfig, value, current), ...overrides }));
        setError("");
    };
    const uploadWizardFile = async (file: File, role: "uv" | "display" | "subject" | "style") => {
        const session = lifetime.current;
        if (!session?.isActive() || lock.current) return;
        const epoch = ++uploadEpoch.current;
        setUploading(true);
        setError("");
        const collect = (image: ScreenImage) => session.ownUrl(image.url);
        const store = (image: ScreenImage) => persistScreenImage(image, image.uploadKey || nanoid(), session.signal);
        const current = () => session.isActive() && epoch === uploadEpoch.current;
        try {
            if (role === "uv") {
                const files = await prepareScreenUV(file);
                [files.original, files.control, ...(files.mask ? [files.mask] : [])].forEach(collect);
                // 只有自动提取的显示范围随线稿替换。手动蒙版已规范化，同尺寸时直接复用。
                const keepMask = maskSource === "standalone" || maskSource === "uploaded" ? outputMask : null;
                let region = keepMask || files.mask;
                if (keepMask && (keepMask.width !== files.control.width || keepMask.height !== files.control.height)) {
                    if (!screenDisplayAspectMatches(keepMask, files.original))
                        throw new Error(`新线稿（${files.original.width} × ${files.original.height}）与手动蒙版（${keepMask.width} × ${keepMask.height}）的画幅比例不同，已保留原素材。请上传同比例线稿，或先移除蒙版。`);
                    const data = keepMask.blob || (await getImageBlob(keepMask.storageKey));
                    if (!data) throw new Error("无法读取之前的蒙版，请重新上传。");
                    region = await prepareScreenDisplayMask(new File([data], keepMask.name || "显示范围.png"), files.original, files.control);
                    collect(region);
                }
                const saved = await store(files.original);
                const control = files.control === files.original ? saved : await store(files.control);
                if (region && region !== keepMask) region = await store(region);
                if (agentMode && canvasId) await saveScreenSources(canvasId, { line: saved, mask: region }, session.signal);
                if (!current()) return;
                setOriginalUV(saved);
                setMask(control);
                setOutputMask(region);
                setMaskSource(keepMask ? "uploaded" : files.maskSource || undefined);
                setMaskModeValue("luminance");
                setSizeSelection((selection) => (selection?.mode === "manual" ? selection : null));
            } else if (role === "display") {
                const standalone = maskSource === "standalone" || !mask;
                const image = standalone ? await prepareScreenDisplayMask(file) : await prepareScreenDisplayMask(file, originalUV || mask, mask);
                collect(image);
                const saved = await store(image);
                if (agentMode && canvasId) await saveScreenSources(canvasId, { mask: saved }, session.signal);
                if (!current()) return;
                if (canvasId && mask) {
                    const latest = useCanvasStore.getState().openProject(canvasId);
                    const scene = latest?.creationScene;
                    const draft = scene?.workflow?.drafts[draftKey.current];
                    const uvKey = scene?.workflow ? draft?.uv?.storageKey : latest?.nodes.find((node) => node.id === scene?.nodeIds.controlImage)?.metadata?.storageKey;
                    if (uvKey !== mask.storageKey || (draft?.originalUV?.storageKey || uvKey) !== (originalUV || mask).storageKey) throw new Error("屏幕线稿图已更换，请对齐当前线稿图后重新上传显示范围蒙版");
                }
                if (standalone) {
                    // 白色区域既是轮廓控制图，也是最终显示范围，不虚构屏幕内的折角。
                    setMask(saved);
                    setOriginalUV(null);
                    setSizeSelection((selection) => (selection?.mode === "manual" ? selection : null));
                }
                setOutputMask(saved);
                setMaskSource(standalone ? "standalone" : "uploaded");
                setMaskModeValue("luminance");
            } else {
                const files = await prepareScreenSubject(file, role);
                [files.original, files.image].forEach(collect);
                const control = await store(files.image);
                const original = role === "subject" && files.original !== files.image ? await store(files.original) : control;
                if (agentMode && canvasId) await saveScreenSources(canvasId, { [role]: original }, session.signal);
                if (!current()) return;
                if (role === "style") setStyleReference(control);
                else {
                    setSubjectOriginal(original);
                    setSubject(control);
                    changeFields({ useSubject: true });
                }
            }
            const changedStep = role === "subject" || role === "style" ? 3 : 1;
            setCompleted((done) => done.filter((n) => n !== changedStep && n !== 4 && n !== 5));
            setStorageNotice("素材已上传");
        } catch (failure) {
            if (current()) setError(errorText(failure));
        } finally {
            if (current()) setUploading(false);
        }
    };
    const subjectImage = fields.useSubject ? subject || subjectOriginal : null;
    const thread = workflow?.agentThreads?.[draftKey.current];
    const guide = screenAgentStage(fields, !!mask, !!styleReference, agentSkipped);
    const controls = screenStructureControls(baseConfig, model, advanced, Boolean(outputMask));
    const { primary, secondary } = "error" in controls ? {} : controls;
    const geometryControlled = [primary, secondary].some((control) => control && control.strength > 0 && control.end > control.start && geometryControlTypes.has(controlNetType(control)));
    const uvOnlyControl = !fixedStructureControls && mask && !outputMask ? primary : undefined;
    const imageModelError = screenModelError(baseConfig, model, Boolean(outputMask));
    let disabledReason = imageModelError;
    if (!disabledReason && protocol === "liblib-image") disabledReason = liblibLoraConfigurationError(advanced.additionalNetwork, profile?.lora, protocol);
    if (!disabledReason && !mask) disabledReason = "请上传屏幕结构图";
    if (!disabledReason && !screenGenerationText(prompt)) disabledReason = "请输入画面描述";
    if (!disabledReason && !size) disabledReason = sizeError || "请选择有效的输出尺寸";
    if (!disabledReason && "error" in controls) disabledReason = controls.error;
    if (!disabledReason && canvasId) {
        for (const n of [1, 3]) {
            disabledReason = screenWizardStepIssue(n, fields, !!mask) || "";
            if (disabledReason) break;
        }
        if (!disabledReason && !agentMode && !completedSteps.includes(1)) disabledReason = "请在第 1 步确认屏幕结构";
    }
    if (!disabledReason && primary) {
        try {
            const structureBindings = [primary, secondary].flatMap((parameters, index) => (parameters ? [{ id: `screen-${index}`, imageBindingId: `screen-${index}`, parameters }] : []));
            validateControlNetBindings(structureBindings);
        } catch (failure) {
            disabledReason = errorText(failure);
        }
    }
    const pendingTask = pendingScreenTask(project);
    const needsRecovery = !!pendingTask;
    // 续读任务可能来自另一份草稿或分步创作。只在发起生图的对话位置显示进度。
    const pendingSnapshot = pendingTask?.screenVersionSnapshot;
    let agentGeneration: ScreenAgentGeneration | undefined;
    if (agentMode && operation?.kind === "prepare") {
        agentGeneration = { phase: "prepare", messageCount: thread?.messages.length ?? 0, size: operation.size, startedAt: operation.startedAt };
    } else if (agentMode && operation?.kind === "generate" && pendingSnapshot?.agentMessageCount !== undefined && (pendingSnapshot.draftId || "main") === draftKey.current) {
        agentGeneration = { phase: "generate", messageCount: pendingSnapshot.agentMessageCount, size: pendingSnapshot.draft.size, startedAt: pendingSnapshot.createdAt };
    }
    const chosenLoras = (protocol === "liblib-image" ? advanced.additionalNetwork || [] : []).map((item) => {
        const entry = profile?.lora?.models.find((candidate) => liblibLoraModelId(candidate.id) === liblibLoraModelId(item.modelId));
        return { modelId: item.modelId, name: entry?.name || item.modelId, weight: item.weight ?? LIBLIB_LORA_DEFAULT_WEIGHT, triggerWords: entry?.triggerWords || [] };
    });
    const triggerWords = chosenLoras.flatMap((l) => l.triggerWords);
    // Wizard mask sources record how a display mask was derived or aligned to an existing UV.
    const hasUV = maskSource !== "standalone" && Boolean(originalUV || maskSource || !outputMask);
    const isGenerationStep = (step === 4 || agentMode) && !reviewOpen;
    const structureInput = useMemo(() => (mask && size ? { control: mask, display: outputMask, size, kind: hasUV ? ("uv" as const) : ("mask" as const) } : null), [mask, outputMask, size, hasUV]);
    const [workingState, setWorkingState] = useState<{ input: typeof structureInput; ready?: { structure: ScreenWorkingStructure; signal: AbortSignal }; error?: string }>();
    useLayoutEffect(() => {
        setWorkingState(undefined);
        if (!isGenerationStep || loading || !structureInput) return;
        const session = lifetime.current!;
        const controller = new AbortController();
        const signal = AbortSignal.any([session.signal, controller.signal]);
        void prepareScreenWorkingStructure(structureInput.control, structureInput.display, structureInput.size, structureInput.kind, signal)
            .then((structure) => {
                if (!signal.aborted) setWorkingState({ input: structureInput, ready: { structure, signal } });
            })
            .catch((failure) => {
                if (!signal.aborted) setWorkingState({ input: structureInput, error: errorText(failure) });
            });
        return () => controller.abort();
    }, [isGenerationStep, loading, structureInput, canvasId, userId]);
    const analysis = isGenerationStep && !loading && workingState?.input === structureInput ? workingState : undefined;
    const workingStructure = analysis?.ready?.structure;
    const workingSignal = analysis?.ready?.signal;
    const workingIssue = isGenerationStep && structureInput && !workingStructure ? analysis?.error || "正在分析屏幕结构工作图…" : "";
    const optimizationReferences = useMemo(() => {
        const images: { role: ScreenPromptReferenceRole; image: ScreenImage }[] = [];
        if (mask) images.push({ role: "structure", image: mask });
        if (subjectImage?.storageKey) images.push({ role: "subject", image: subjectImage });
        if (styleReference?.storageKey) images.push({ role: "style", image: styleReference });
        return images;
    }, [mask, subjectImage, styleReference]);
    const referenceLabels = { structure: hasUV ? "线稿工作图" : "显示范围蒙版", subject: "主体参考图", style: "风格参考图" };
    const referenceAliasKey = (storageKey: string) => `screen-prompt-reference:${userId}:${storageKey}`;
    const referenceKey = (image: ScreenImage) => window.sessionStorage.getItem(referenceAliasKey(image.storageKey)) || image.storageKey;
    const creativeReferences = optimizationReferences.filter(({ role }) => role !== "structure");
    const referenceFingerprint = bytesToHex(sha256(JSON.stringify(creativeReferences.map(({ role, image }) => [role, referenceKey(image)]))));
    // 对话版本要能追溯实际读过的附件。旧手稿没有来源记录时，首次使用对话生图也要读图。
    const refreshReferences = optimizedReferences ? optimizedReferences.fingerprint !== referenceFingerprint : agentMode && creativeReferences.length > 0;
    const generatedFromFields = !!optimizedReferences?.generatedPositiveHash && optimizedReferences.generatedPositiveHash === bytesToHex(sha256(prompt));
    const policyQuery = useQuery({
        queryKey: ["screen-agent-models"],
        queryFn: getScreenAgentModels,
        enabled: agentMode,
        refetchOnMount: "always",
        retry: 1,
    });
    const policy = policyQuery.data;
    const textChoices = useMemo(() => {
        if (!isGenerationStep && !agentMode) return [];
        const candidates = screenPromptOptimizationChoices(baseConfig);
        if (!agentMode) return candidates;
        if (!policy?.enabled) return [];
        return candidates.filter((model) => policy.allowed.includes(model));
    }, [baseConfig, isGenerationStep, agentMode, policy]);
    const promptTextModel = agentMode ? [savedTextModel, policy?.default, baseConfig.textModel].find((model) => model && textChoices.includes(model)) || textChoices[0] || "" : savedTextModel;
    const policyIssue = !agentMode ? undefined : policyQuery.isError ? "模型列表读取失败，请刷新重试" : !policy ? "正在读取可用模型…" : !policy.enabled ? "管理员已关闭异形屏 Agent 对话" : !textChoices.length ? "暂无已开放的文本模型" : undefined;
    const textRequirements = creativeReferences.length ? screenPromptOptimizationRequirements(creativeReferences.length) : undefined;
    // Once the editor has applied an optimization, later edits are the user's final copy.
    const editedResult = Boolean(!refreshReferences && optimizedPromptFingerprint && (fields.manualPrompt || fields.promptOverride));
    const allowTextOnlyTranslation = protocol === "liblib-image" && editedResult;
    const optimizationModel = useMemo(
        () =>
            isGenerationStep && (!agentMode || !!promptTextModel)
                ? screenPromptOptimizationModel(
                      baseConfig,
                      optimizationReferences.map(({ role }) => role),
                      promptTextModel,
                  )
                : undefined,
        [baseConfig, optimizationReferences, isGenerationStep, promptTextModel, agentMode],
    );
    // Translation uses the edited text alone. Re-optimizing still requires all creative references.
    const promptModel = optimizationModel ?? (isGenerationStep && allowTextOnlyTranslation ? screenPromptOptimizationModel(baseConfig, [], promptTextModel) : undefined);
    let promptOptimizationIssue = workingIssue;
    if (promptTextModel && !textChoices.includes(promptTextModel)) {
        promptOptimizationIssue = "所选文本模型当前不可用，请重新选择。";
    } else if (promptModel && !structureInput) {
        promptOptimizationIssue = mask ? imageModelError || sizeError || "请先选择有效的输出尺寸。" : "请先上传屏幕线稿图或透明蒙版。";
    } else if (!optimizationModel && creativeReferences.length && !workingIssue) {
        const names = creativeReferences.map(({ role }) => referenceLabels[role]).join("和");
        promptOptimizationIssue = promptModel
            ? `当前模型可翻译文字。重新优化需读取${names}，请选择支持 ${creativeReferences.length} 张图片的文本模型。`
            : promptTextModel
              ? `所选文本模型无法读取${names}，请选择支持 ${creativeReferences.length} 张图片的文本模型。`
              : `暂无可读取${names}的文本模型。`;
    }
    const attachedOptimizationReferences = optimizationReferences.filter(({ role }) => optimizationModel?.referenceRoles.includes(role));
    const chatModel = agentMode && !policyIssue ? optimizationModel : undefined;
    const submissionPrompt = (positive: string, geometry: ScreenUVGeometry | undefined = workingStructure?.geometry) => {
        if (!mask) return positive;
        // Put the concrete brief immediately after the boundary instruction in Liblib's limited prompt budget.
        const liblib = protocol === "liblib-image";
        const guided = screenWizardAutomaticPrompt({ hasUV, geometry, geometryControlled }, liblib ? positive : "");
        return liblib ? guided : [guided, positive].filter(Boolean).join("\n\n");
    };
    const automaticPrompt = submissionPrompt("");
    const modelLengthIssue = (positive: string) => modelPromptLengthError(baseConfig, model, "image", positive) || grokImagePromptLimitError([baseConfig.systemPrompt?.trim(), positive].filter(Boolean).join("\n\n"), protocol, modelOptionName(model)) || "";
    const editorPrompts = { positive: prompt, negative: protocol === "liblib-image" ? advanced.negativePrompt || "" : "" };
    // Keep English field labels for Liblib so an English brief works even without a text model.
    const generationPrompts = { ...editorPrompts, positive: screenGenerationText(protocol === "liblib-image" ? screenWizardPrompt(fields) : prompt) };
    const validateGenerationPrompts = (input: ScreenPrompts, geometry = workingStructure?.geometry) => {
        if (!input.positive) return "请输入画面描述";
        const complete = submissionPrompt(input.positive, geometry);
        if (protocol === "liblib-image") return screenWizardLiblibPromptError(complete, input.negative, triggerWords) || modelLengthIssue(screenWizardEffectivePrompt(complete, triggerWords));
        return modelLengthIssue(complete);
    };
    const reservedPositiveCharacters = protocol === "liblib-image" && automaticPrompt ? Array.from(automaticPrompt).length + 2 : undefined;
    const structuredPositive = screenWizardStructuredPrompt(fields);
    // 换图时剔除上次 AI 从旧图提取的描述。用户改过的正文优先，自动优化只更新发送稿。
    const useStructuredInput = refreshReferences && generatedFromFields;
    const optimizationPositive = useStructuredInput ? structuredPositive : screenWizardPrompt(fields);
    const persistPromptReference = async (image: ScreenImage, idempotencyKey: string, signal: AbortSignal) => {
        const stored = await persistScreenImage(image, idempotencyKey, signal);
        // Offline ZIP images can acquire a resource key during sync without changing content.
        if (image.storageKey.startsWith("image:") && stored.storageKey !== image.storageKey) window.sessionStorage.setItem(referenceAliasKey(stored.storageKey), image.storageKey);
        return stored;
    };
    const describeOptimizationScene = (referenceKeys: [ScreenPromptReferenceRole | "mask", string][]) =>
        workingStructure ? JSON.stringify([model, size, hasUV, geometryControlled, referenceKeys, workingStructure.geometry, reservedPositiveCharacters, triggerWords, structuredPositive]) : undefined;
    const optimizationSceneContext = describeOptimizationScene(attachedOptimizationReferences.map(({ role, image }) => [role, referenceKey(image)]));
    // A saved correction belongs to the full scene, independent of the next text model's attachment limit.
    const correctionSceneContext = () => {
        const references: [ScreenPromptReferenceRole | "mask", string][] = optimizationReferences.map(({ role, image }) => [role, referenceKey(image)]);
        if (outputMask) references.push(["mask", referenceKey(outputMask)]);
        return describeOptimizationScene(references);
    };
    const optimizationContext = promptModel && optimizationSceneContext ? JSON.stringify([userId, canvasId, draftKey.current, promptModel.model, promptModel.referenceRoles, optimizationSceneContext]) : undefined;
    const promptOptimization =
        promptModel && workingStructure && workingSignal && optimizationSceneContext && optimizationContext
            ? {
                  sceneContext: optimizationSceneContext,
                  context: optimizationContext,
                  hint: `使用 ${modelDisplayName(baseConfig, promptModel.model)} 与裸眼 3D Skill，结合工作图的几何约束${attachedOptimizationReferences.length ? `及${attachedOptimizationReferences.map(({ role }) => referenceLabels[role]).join("、")}` : ""}优化。${protocol === "liblib-image" ? "英文提示词超长时会自动精简一次，可能额外消耗文本积分。" : ""}`,
                  run: async (input: ScreenPrompts, requestSignal: AbortSignal, automatic?: { projectId?: string }, translateOnly = false) => {
                      if (!translateOnly && !optimizationModel) throw new Error(promptOptimizationIssue);
                      const controller = new AbortController();
                      const signal = AbortSignal.any([requestSignal, workingSignal, controller.signal]);
                      signal.throwIfAborted();
                      // 手动预览每次可生成新稿。只有停止等待后，才从预览或生成入口续查同一份输入。
                      const previewInput = automatic ? { positive: editorPositive, negative: editorPrompts.negative } : { ...input };
                      if (useStructuredInput) previewInput.positive = screenWizardStructuredPrompt(fields, "zh");
                      const key = screenPromptFingerprint(JSON.stringify([optimizationContext, protocol, translateOnly]), previewInput);
                      const resume = stoppedPrompt.current?.key === key ? stoppedPrompt.current.operation : undefined;
                      const preview = resume ? { ...resume, resume: true, retryFailed: true } : !automatic ? { projectId: canvasId || draftId.current, clientOperationId: `screen-prompt:${nanoid()}` } : undefined;
                      let tracking: ScreenPromptOptimizationTracking | undefined = preview;
                      const stop = () => controller.abort();
                      const onShorten = () => setPromptWait((current) => (current?.stop === stop ? { ...current, phase: "shorten" } : current));
                      setPromptWait({ startedAt: new Date().toISOString(), phase: translateOnly ? "translate" : "optimize", automatic: !!automatic, stop });
                      const execute = async () => {
                          const references = translateOnly ? [] : attachedOptimizationReferences;
                          const originals = new Map(preview ? [] : await Promise.all(references.map(async ({ role, image }) => [role, await persistPromptReference(image, image.uploadKey || image.storageKey, signal)] as const)));
                          if (!tracking) {
                              const sceneContext = describeOptimizationScene(Array.from(originals, ([role, image]) => [role, image.storageKey]));
                              const scope = automatic?.projectId ?? (unsavedOptimizationScope.current ??= nanoid());
                              const context = JSON.stringify([userId, scope, draftKey.current, promptModel.model, protocol, sceneContext, ...(translateOnly ? ["translate"] : [])]);
                              // Existing paid tasks were keyed by the original field labels, regardless of the editor language.
                              const operationInput = translateOnly ? input : { positive: screenGenerationText(optimizationPositive), negative: input.negative };
                              tracking = {
                                  projectId: automatic?.projectId,
                                  clientOperationId: `screen-prompt:${screenPromptFingerprint(context, operationInput)}`,
                                  legacyOperationId: translateOnly ? undefined : window.sessionStorage.getItem(`screen-prompt-operation:${screenPromptFingerprint(optimizationContext, operationInput)}`) || undefined,
                                  resume: true,
                                  retryFailed: true,
                              };
                          }
                          if (automatic) {
                              tracking.validateOutput = (result) => {
                                  const output = { ...result, positive: screenGenerationText(result.positive) };
                                  const issue = validateGenerationPrompts(output, workingStructure.geometry);
                                  if (issue) throw new Error(issue);
                                  return output;
                              };
                          }
                          return optimizeScreenWizardPrompts(
                              baseConfig,
                              promptModel.model,
                              {
                                  ...(preview ? previewInput : input),
                                  structure: hasUV ? "uv" : "mask",
                                  geometry: workingStructure.geometry,
                                  geometryControlled,
                                  reservedPositiveCharacters,
                                  composeImagePositive: protocol === "liblib-image" ? (positive) => submissionPrompt(screenGenerationText(positive), workingStructure.geometry) : undefined,
                                  triggerWords,
                                  structuredPositive,
                                  supportsNegative: protocol === "liblib-image",
                                  purpose: translateOnly ? "translate" : preview ? "edit" : "generate",
                              },
                              references.map(({ role, image }) => ({
                                  role,
                                  prepare: async () => {
                                      const stored = originals.get(role) ?? (await persistPromptReference(image, image.uploadKey || image.storageKey, signal));
                                      return role === "structure" ? persistScreenWorkingControl(stored, workingStructure, signal) : stored;
                                  },
                              })),
                              signal,
                              undefined,
                              { ...tracking, onShorten },
                          );
                      };
                      // 提交请求可能晚于停止操作返回。先解除页面等待，迟到结果不能回填或继续生图。
                      const stopped = new Promise<undefined>((resolve, reject) => {
                          signal.onabort = () => (controller.signal.aborted ? resolve(undefined) : reject(signal.reason));
                      });
                      try {
                          const result = await Promise.race([stopped, execute()]);
                          // 自动翻译和手动预览共用英文稿。自动优化只返回发送稿，不能回填中文。
                          // 续查抛错时保留原任务，下次点击再按后台状态决定是否需要新任务。
                          if (!workingSignal.aborted && (preview || translateOnly)) {
                              if (!result && tracking) {
                                  const { projectId, clientOperationId } = tracking;
                                  stoppedPrompt.current = { key, operation: { projectId, clientOperationId } };
                              } else stoppedPrompt.current = undefined;
                          }
                          return result;
                      } finally {
                          signal.onabort = null;
                          setPromptWait((current) => (current?.stop === stop ? undefined : current));
                      }
                  },
              }
            : undefined;
    const recordLongPrompt = (failure: ScreenPromptTooLongError, translateOnly: boolean) => {
        const context = translateOnly ? "liblib-image" : correctionSceneContext();
        if (!context) return;
        const { positive, negative } = failure.prompts;
        stoppedPrompt.current = undefined;
        // Only a translation of the user's own draft can follow the text alone after a reference changes.
        setOptimizedPrompt(undefined);
        if (!translateOnly) {
            setOptimizedPromptFingerprint(undefined);
            setOptimizedReferences(undefined);
        }
        setTranslation({ source: screenPromptFingerprint(context, generationPrompts), positive: screenGenerationText(positive), negative, editable: true });
        setOversizedDraft({ reason: failure.message });
        setError("");
        setStatusText("");
    };
    const correctionContext = translation?.editable && workingStructure ? correctionSceneContext() : undefined;
    const sceneMatches = Boolean(correctionContext && translation?.source === screenPromptFingerprint(correctionContext, generationPrompts));
    const matchingTranslation = protocol === "liblib-image" && translation && (sceneMatches || (!refreshReferences && translation.source === screenPromptFingerprint("liblib-image", generationPrompts))) ? translation : undefined;
    const manuallyOptimized = Boolean(!refreshReferences && optimizedPromptFingerprint && optimizationSceneContext && optimizedPromptFingerprint === screenPromptFingerprint(optimizationSceneContext, generationPrompts));
    const needsEnglish = protocol === "liblib-image" && !matchingTranslation && (hasScreenPromptChinese(generationPrompts.positive) || hasScreenPromptChinese(generationPrompts.negative));
    const useEditorText = Boolean(matchingTranslation || (!needsEnglish && (manuallyOptimized || editedResult)));
    const currentOptimization = !useEditorText && optimizedPrompt && optimizedPrompt.context === optimizationContext && optimizedPrompt.input.positive === prompt && optimizedPrompt.input.negative === editorPrompts.negative ? optimizedPrompt : undefined;
    const optimizeBeforeGeneration = Boolean(!needsRecovery && promptOptimization && !currentOptimization && !useEditorText);
    const translateBeforeGeneration = optimizeBeforeGeneration && needsEnglish && editedResult;
    const readyPrompts = matchingTranslation ? { positive: screenGenerationText(matchingTranslation.positive), negative: matchingTranslation.negative } : currentOptimization?.output || generationPrompts;
    const requiresReading = refreshReferences || (!fields.manualPrompt && !fields.promptOverride && (agentMode || !!styleReference));
    const missingReferenceModel = requiresReading && creativeReferences.length > 0 && !promptOptimization && !useEditorText;
    useLayoutEffect(() => () => automaticOptimization.current?.abort(), [optimizationContext, prompt, generationPrompts.negative, draftConflict]);

    const translationUnavailable = !promptOptimization && needsEnglish;
    let promptIssue = "";
    if (optimizeBeforeGeneration) {
        if (protocol === "liblib-image") promptIssue = screenWizardLiblibTriggerError(triggerWords) || screenWizardLiblibPromptLengthError(screenWizardEffectivePrompt(automaticPrompt, triggerWords), "", 2);
    } else if (missingReferenceModel) {
        promptIssue = promptOptimizationIssue;
    } else if (translationUnavailable) {
        promptIssue = `${promptOptimizationIssue || "暂无可用的文本模型"}。Liblib 需要英文提示词，请配置可用的文本模型，或直接填写英文。`;
    } else {
        promptIssue = validateGenerationPrompts(readyPrompts);
    }
    if (draftConflict) disabledReason = "请先处理草稿的同步冲突";
    const storedImage = (file: ScreenImage | null) => (file?.storageKey ? screenDraftImage(file) : undefined);
    const currentDraft: ScreenProjectDraft = {
        step,
        ...(savedTextModel && (agentMode || workflow?.drafts[draftKey.current]?.textModel) ? { textModel: savedTextModel } : {}),
        ...(refinementModel && { refinementModel }),
        ...(agentSkipped.length ? { agentSkipped } : {}),
        fields,
        ...(optimizedPromptFingerprint ? { optimizedPromptFingerprint } : {}),
        ...(optimizedReferences ? { optimizedReferences } : {}),
        ...(translation ? { liblibTranslation: translation } : {}),
        ...(oversizedDraft?.original ? { promptBeforeOverflow: oversizedDraft.original } : {}),
        completedSteps,
        model,
        size,
        ...(size && modelSize !== size ? { modelSize } : {}),
        sizeMode: selectedSize?.mode || "auto",
        quality,
        imageResolution,
        advanced: settings,
        maskMode,
        maskSource,
        originalUV: storedImage(originalUV),
        uv: storedImage(mask),
        mask: storedImage(outputMask),
        subjectOriginal: storedImage(subjectOriginal),
        styleReference: storedImage(styleReference),
        subject: storedImage(subject),
        deliveryWidth,
        sourceVersionId,
        selectedVersionId: selectedResultId || undefined,
    };
    useLayoutEffect(() => {
        if (!canvasId || canvasId !== draftId.current || loading || loadFailed || !lifetime.current?.isActive() || !project) return;
        if (project.creationScene?.workflow) {
            const scene = applyScreenGenerationCompletion(project.creationScene, project.nodes);
            if (scene !== project.creationScene) {
                useCanvasStore.getState().updateProject(canvasId, { creationScene: scene });
                return;
            }
        }
        const previous = lastDraft.current;
        // The history view has its own URL selection. Keep the editor's merge baseline, including unsaved conflicting input, until it is shown again.
        if (reviewOpen && previous) return;
        const edited = previous !== null && JSON.stringify(currentDraft) !== JSON.stringify(previous);
        const stored = project.creationScene?.workflow?.drafts[draftKey.current];
        if (lastStoredDraft.current && !stored) {
            setLoadFailed(true);
            setError("当前修改稿已移除，请从项目首页重新打开");
            return;
        }
        if (stored && stored !== lastStoredDraft.current && JSON.stringify(stored) !== JSON.stringify(lastStoredDraft.current)) {
            let merged = stored;
            if (edited) {
                try {
                    merged = mergeThreeWayValue(stored, previous, currentDraft) as ScreenProjectDraft;
                } catch {
                    // Both writers changed the same field. Keep the unsaved form visible and leave the synced draft intact.
                    setDraftConflict(true);
                    return;
                }
                if (merged !== stored) updateScreenProjectDraft(canvasId, merged, draftKey.current);
            }
            setDraftConflict(false);
            lastStoredDraft.current = merged;
            lastDraft.current = null;
            restoreDraft(merged);
            return;
        }
        if (edited) {
            updateScreenProjectDraft(canvasId, currentDraft, draftKey.current);
            setStorageNotice("");
        }
        if (draftConflict) setDraftConflict(false);
        lastStoredDraft.current = edited ? currentDraft : stored;
        lastDraft.current = currentDraft;
    });

    const readStoredDraft = (owner: string) => {
        const id = canvasId || draftId.current;
        return id ? useCanvasStore.getState().openProject(id)?.creationScene?.workflow?.drafts[owner] : undefined;
    };
    const persist = async (session: ScreenCreationSession, working: ScreenWorkingStructure, signal: AbortSignal, input: ScreenPrompts) => {
        session.assertActive();
        const owner = draftKey.current;
        const draft = currentDraft;
        const storedDraft = project?.creationScene?.workflow?.drafts[owner];
        const positive = screenGenerationText(screenWizardPrompt(draft.fields, "zh"));
        setStatusText("正在保存输入素材…");
        // Imported work and source images may share a local key. Upload that blob once for both the request and its immutable snapshot.
        const transfers = new Map<string, Promise<ScreenImage>>();
        const persistImage = (image: ScreenImage) => {
            const key = image.storageKey || image.uploadKey || nanoid();
            const transfer = transfers.get(key) || persistScreenImage(image, image.uploadKey || key, signal);
            transfers.set(key, transfer);
            return transfer;
        };
        const [original, region, sourceUV, storedSubject, sourceSubject, storedStyle] = await Promise.all([
            persistImage(mask!),
            outputMask ? persistImage(outputMask) : undefined,
            originalUV && persistImage(originalUV),
            subject && persistImage(subject),
            subjectOriginal && persistImage(subjectOriginal),
            styleReference && persistImage(styleReference),
        ]);
        session.assertActive();
        if (storedDraft) {
            const live = readStoredDraft(owner);
            if (live !== storedDraft) {
                // Cloud sync may promote a ZIP resource in parallel using the same idempotency key.
                const promotedDraft = { ...storedDraft };
                const promoted = { uv: original, mask: region, originalUV: sourceUV, subject: storedSubject, subjectOriginal: sourceSubject, styleReference: storedStyle };
                for (const key of Object.keys(promoted) as (keyof typeof promoted)[]) {
                    const image = promoted[key];
                    const before = storedDraft[key];
                    if (image && before?.storageKey.startsWith("image:") && live?.[key]?.storageKey === image.storageKey) promotedDraft[key] = { ...before, storageKey: image.storageKey };
                }
                if (canonicalize(live) !== canonicalize(promotedDraft)) throw new Error("草稿已在其他位置更新，请核对输入后重新提交");
            }
        }
        const id = draftId.current || useCanvasStore.getState().createProject(`异形屏 · ${positive.slice(0, 24)}`);
        draftId.current = id;
        if (agentMode) await saveScreenSources(id, { line: hasUV ? sourceUV || original : undefined, mask: region, subject: fields.useSubject ? sourceSubject || storedSubject : undefined, style: storedStyle }, signal);
        const saved = await saveScreenCanvas(
            id,
            {
                controlImage: original,
                ...(region ? { outputMask: region } : {}),
                standardImageModel: standardImageModel ? true : undefined,
                prompt: submissionPrompt(input.positive, working.geometry),
                modelSelection: { kind: "channel", channelId: channel.id, modelKey: modelOptionName(model) },
                controlParameters: primary,
                secondaryControlParameters: secondary,
                fitScreenToFrame: true,
                workingStructure: working,
                size,
                modelSize: modelSize === size ? undefined : modelSize,
                sizeMode: selectedSize?.mode || "auto",
                quality,
                imageResolution,
                maskMode,
                providerOptions: screenProviderOptions(baseConfig, model, { ...advanced, negativePrompt: input.negative }),
            },
            signal,
        );
        session.assertActive();
        setStorageNotice("设置已保存到画布");
        const savedDraft: ScreenProjectDraft = {
            ...draft,
            uv: screenDraftImage(original),
            mask: screenDraftImage(region),
            originalUV: screenDraftImage(sourceUV),
            subject: screenDraftImage(storedSubject),
            subjectOriginal: screenDraftImage(sourceSubject),
            styleReference: screenDraftImage(storedStyle),
        };
        return { saved, draft: savedDraft, owner };
    };
    const generate = async () => {
        const session = lifetime.current;
        if (!session?.isActive() || lock.current || busy || uploading || loading || loadFailed) return;
        if (!needsRecovery && quotePending) return;
        if (!needsRecovery && quoteError) {
            retryQuote();
            return;
        }
        const token = Symbol("generate");
        lock.current = token;
        setError("");
        let controller: AbortController | undefined;
        try {
            const existingId = canvasId || draftId.current;
            if (existingId && screenTaskNeedsRecovery(useCanvasStore.getState().openProject(existingId))) {
                setOperation({ kind: "generate" });
                setStatusText("正在读取已提交的任务…");
                await recover(existingId, session, session.signal);
                session.assertActive();
                if (!canvasId) navigate(`/screen-creation/${existingId}`, { replace: true });
                return;
            }
            if (generationDisabledReason) throw new Error(generationDisabledReason);
            if (!workingStructure || !workingSignal) throw new Error("请在第 4 步确认屏幕结构工作图");
            // 对话进度包含自动优化和素材保存，提交及续读时沿用同一起点。
            const startedAt = new Date().toISOString();
            setOperation({ kind: "prepare", startedAt, size });
            let signal = workingSignal;
            let input = readyPrompts;
            if (optimizeBeforeGeneration && promptOptimization) {
                if (useStructuredInput) input = { ...input, positive: screenGenerationText(protocol === "liblib-image" ? structuredPositive : screenWizardStructuredPrompt(fields, "zh")) };
                controller = new AbortController();
                automaticOptimization.current = controller;
                signal = AbortSignal.any([workingSignal, controller.signal]);
                try {
                    const output = await promptOptimization.run(input, controller.signal, { projectId: existingId }, translateBeforeGeneration);
                    if (!output) return;
                    signal.throwIfAborted();
                    input = output;
                    setOptimizedPrompt({ context: promptOptimization.context, input: editorPrompts, output: input });
                } catch (failure) {
                    if (!signal.aborted && session.isActive() && failure instanceof ScreenPromptTooLongError) {
                        recordLongPrompt(failure, translateBeforeGeneration);
                        return;
                    }
                    throw new Error(signal.aborted ? "生成输入已更新，请核对后重新生成" : `提示词${translateBeforeGeneration ? "翻译" : "优化"}失败。${errorText(failure)}`, { cause: failure });
                }
            }
            const { saved, draft, owner } = await persist(session, workingStructure, signal, input);
            session.assertActive();
            if (signal.aborted) throw new Error("生成工作图已更新，请核对后重新生成");
            setStatusText("正在提交生成任务…");
            const snapshot: ScreenVersionSnapshot = {
                draftId: owner,
                ...(agentMode ? { agentMessageCount: workflow?.agentThreads?.[owner]?.messages.length ?? 0 } : {}),
                draft: structuredClone(draft),
                prompt: screenWizardEffectivePrompt(submissionPrompt(input.positive), triggerWords),
                ...(protocol === "liblib-image" ? { negativePrompt: input.negative } : {}),
                uvGeometry: workingStructure.geometry,
                modelLabel: modelDisplayName(baseConfig, model),
                ...(standardImageModel ? { standardImageModel: true } : {}),
                loras: chosenLoras.map(({ modelId, name, weight }) => ({ modelId, name, weight })),
                createdAt: agentMode ? startedAt : new Date().toISOString(),
            };
            setOperation({ kind: "generate" });
            await submitScreenGeneration(saved, { ...baseConfig, model, imageModel: model, size: modelSize, quality, imageResolution, count: "1", transparentBackground: "false" }, session.signal, snapshot);
            session.assertActive();
            if (canvasId !== saved.id) navigate(`/screen-creation/${saved.id}`, { replace: true });
            else await recover(saved.id, session, session.signal);
        } catch (failure) {
            if (session.isActive()) {
                setError(errorText(failure));
                setStatusText("");
            }
        } finally {
            if (automaticOptimization.current === controller) automaticOptimization.current = null;
            if (lock.current === token) {
                lock.current = null;
                if (session.isActive()) setOperation(undefined);
            }
        }
    };
    const quoteConfig = { ...baseConfig, model, size: modelSize, quality, imageResolution, count: "1", transparentBackground: "false" };
    const quoteRequirements = { ...screenModelRequirements(baseConfig, model, Boolean(outputMask)), imageSize: modelSize };
    let quoteProviderOptions: ReturnType<typeof liblibLoraQuoteOptions>;
    try {
        if (protocol === "liblib-image") quoteProviderOptions = liblibLoraQuoteOptions(quoteConfig, { "liblib-image": { additionalNetwork: advanced.additionalNetwork } });
    } catch (failure) {
        disabledReason ||= errorText(failure);
    }
    const generationDisabledReason = disabledReason || workingIssue || promptIssue;
    const quoteRequest = model && size && !generationDisabledReason ? modelQuoteRequest(quoteConfig, model, "image", { ...quoteRequirements, providerOptions: quoteProviderOptions }) : undefined;
    const { quote, error: quoteError, pending: quotePending, retry: retryQuote } = useCanvasModelQuote(quoteRequest, creditsEnabled && !needsRecovery && !loading);
    const credit = quote
        ? quote.amountMicrocredits / 1_000_000
        : requestCreditCost({
              channelMode: baseConfig.channelMode,
              modelCosts: channel.modelCosts,
              model: modelOptionName(model),
              count: 1,
              capability: "image",
              config: quoteConfig,
              requirements: quoteRequirements,
          });
    const imageQuoteLabel = credit === null ? "生图费用以后台模型配置为准" : `生图预计 ${credit.toLocaleString("zh-CN", { maximumFractionDigits: 6 })} 积分`;

    const latestBase = results.find((result) => !result.refinementBaseId);
    const latestBestRun = latestBase && screenRefinementRuns(workflow, latestBase.id).findLast((run) => run.bestRound !== undefined);
    const latestId = latestBase && latestBestRun?.bestRound ? screenRefinementRoundId(latestBase.id, latestBestRun.bestRound, latestBestRun.id) : latestBase?.id || "";
    const selected = (reviewOpen ? searchParams.get("version") : selectedResultId) || latestId;
    const selectedResult = results.find((result) => result.id === selected);
    const chatting = agentMode && !reviewOpen;
    const conversation = chatting ? screenChatResults(results, draftKey.current) : [];
    // 从分步创作切入时沿用本稿的选版。若首张对话图片是精修版，底图仍要在原位置可见和可续读。
    const selectedOwner = selectedResult?.refinementBaseId && !selectedResult.snapshot?.draftId ? results.find((result) => result.id === selectedResult.refinementBaseId) : selectedResult;
    const fromSteps = conversation.length ? conversation[0].refinementBaseId && conversation[0].snapshot?.draft.sourceVersionId : selectedOwner?.snapshot && (selectedOwner.snapshot.draftId || "main") === draftKey.current ? selectedResult?.id : undefined;
    const origin = results.find((result) => result.id === (sourceVersionId || fromSteps));
    const reference = thread?.refinement;
    const chatResult = reference ? [...conversation, origin].find((result) => result?.id === reference.versionId) : conversation.at(-1) || origin;
    const chatVersion = chatResult && versionLabels.get(chatResult.id);
    const chatLimits = chatModel && screenTextImageLimits(baseConfig, chatModel.model);
    const refinementSource = chatting ? chatResult : selectedResult;
    const refinementBase = refinementSource?.refinementBaseId ? results.find((result) => result.id === refinementSource.refinementBaseId) : refinementSource;
    const editSource = chatting ? chatResult : refinementBase;
    const refinementDraft = refinementBase?.snapshot?.draft;
    const refinementSize = refinementDraft?.size || "";
    const refinementFrame = useMemo(() => parseIrregularScreenOutputSize(refinementSize), [refinementSize]);
    const refinementRun = refinementBase && workflow?.refinements?.[refinementBase.id];
    const showRefinement = agentMode || reviewOpen || step === 5;
    const baseModel = refinementDraft?.model;
    const runningRefinement = refinementRun?.status === "running";
    const retryRun = screenRefinementRegistrationRetry(refinementRun);
    const modeKey = JSON.stringify([canvasId, draftKey.current, refinementSource?.id]);
    const freeRefinement = runningRefinement ? refinementRun.referenceMode === "free" : chatting ? !retryRun : (freeModes[modeKey] ?? !retryRun);
    const freeInput = runningRefinement ? refinementRun.base : refinementSource;
    const freeModels = useMemo(
        () => (freeRefinement && freeInput && refinementFrame ? freeScreenModels(baseConfig, { width: freeInput.width || refinementFrame.width, height: freeInput.height || refinementFrame.height }, freeInput.bytes || 0) : []),
        [baseConfig, freeRefinement, freeInput, refinementFrame],
    );
    const registrationRetry = freeRefinement ? undefined : retryRun;
    const activeRefinement = runningRefinement ? refinementRun : registrationRetry;
    const legacyRefinement = Boolean(activeRefinement && !activeRefinement.referenceMode);
    const refinementStructure = screenRefinementStructure(refinementDraft);
    const supplementalReferences = [refinementStructure?.uv, refinementStructure?.mask, screenRefinementSubject(refinementDraft, false)];
    // 引用时只给原版素材。未引用时模型在同一轮判断是讨论成图、编辑它，还是继续新草稿。
    const editImages = screenChatImages([], chatResult, null, chatLimits);
    const editRoles = ["structure", "mask", "subject"] as const;
    if (chatLimits && editImages.length) {
        supplementalReferences.forEach((image, index) => {
            if (image && editImages.length < chatLimits.maxImages && (!chatLimits.maxImageBytes || !image.bytes || image.bytes <= chatLimits.maxImageBytes) && !editImages.some((entry) => entry.image.storageKey === image.storageKey)) {
                editImages.push({ role: editRoles[index], image: { ...image, url: "" } });
            }
        });
    }
    const chatReferences = hasUV ? attachedOptimizationReferences : attachedOptimizationReferences.filter(({ role }) => role !== "structure");
    const chatImages = reference ? (freeRefinement ? editImages.slice(0, 1) : editImages) : chatModel ? screenChatImages(chatReferences, chatResult, outputMask, chatLimits, editImages.slice(1)) : [];
    const attachmentNames = chatImages.map(({ role, source }) => {
        if (role === "result") return chatVersion + " 成图";
        if (reference || source === "original") {
            if (role === "structure") return "原版线稿";
            return role === "mask" ? "原版蒙版" : "原版主体参考图";
        }
        return role === "mask" ? "显示范围蒙版" : referenceLabels[role];
    });
    const countImages = (images: ({ storageKey: string } | undefined)[]) => new Set(images.flatMap((image) => (image ? [image.storageKey] : []))).size;
    const refinementReferenceCount = 1 + countImages(supplementalReferences);
    const editTarget = activeRefinement && screenRefinementEditTarget(activeRefinement);
    // Legacy reviews can omit mask and subject. A pending registration adds a distinct candidate to the saved comparisons.
    const candidate = activeRefinement?.rounds.length ? activeRefinement.rounds.at(-1)?.image : activeRefinement?.base;
    const activeReviewCount = activeRefinement && countImages([candidate, activeRefinement.base, editTarget, ...(legacyRefinement ? [refinementDraft?.uv] : supplementalReferences)]) + (candidate ? 0 : 1);
    const largestSupplementalBytes = Math.max(...supplementalReferences.map((image) => image?.bytes || 0));
    const largestStartReference = Math.max(editSource?.bytes || 0, largestSupplementalBytes);
    const largestActiveReference = Math.max(editTarget?.bytes || 0, legacyRefinement ? 0 : largestSupplementalBytes);
    // 对位后的候选图只发给评估模型，生图原图不会参与校对。旧任务继续沿用原附件规则。
    const largestActiveReview = legacyRefinement ? 0 : Math.max(largestActiveReference, activeRefinement?.base.bytes || 0, candidate?.bytes || 0);
    const refinementOptions = useMemo(() => {
        if (!showRefinement || !refinementFrame) return;
        const getOptions = (referenceCount: number, largestReference: number, reviewCount: number, largestReview = largestReference) => {
            const options = pickScreenRefinementModels(baseConfig, refinementFrame, referenceCount, largestReference, reviewCount, largestReview);
            return { ...options, imageModels: options.imageModels.filter((model) => model !== baseModel) };
        };
        const start = getOptions(refinementReferenceCount, largestStartReference, refinementReferenceCount + 1);
        const current =
            activeReviewCount && (legacyRefinement || activeReviewCount !== refinementReferenceCount + 1 || largestActiveReference !== largestStartReference || largestActiveReview !== largestStartReference)
                ? getOptions(legacyRefinement ? 1 : refinementReferenceCount, largestActiveReference, activeReviewCount, largestActiveReview)
                : start;
        return { start, current };
    }, [showRefinement, refinementFrame, baseConfig, baseModel, refinementReferenceCount, largestStartReference, largestActiveReference, largestActiveReview, legacyRefinement, activeReviewCount]);
    const modelIssue = refinementModelIssue && refinementRun && refinementModelIssue.baseId === refinementBase?.id && canonicalize(refinementModelIssue.checkpoint) === canonicalize(refinementRun) ? refinementModelIssue : undefined;
    const replacementModels = !modelIssue
        ? []
        : modelIssue.capability === "image"
          ? (freeRefinement ? freeModels : refinementOptions?.current.imageModels || []).filter((model) => model !== modelIssue.checkpoint.imageModel)
          : (refinementOptions?.current.textModels || []).filter((model) => model !== modelIssue.checkpoint.textModel);
    let refinementUnavailable: string | undefined;
    if (needsRecovery) refinementUnavailable = "请先读取当前生图结果";
    else if (!refinementStructure && refinementDraft?.maskSource === "standalone") refinementUnavailable = "此版本缺少原始显示范围蒙版，无法精修";
    else if (!refinementBase?.storageKey || !refinementStructure || !refinementFrame) refinementUnavailable = "此版本缺少原始屏幕结构或画幅信息，无法精修";
    else if (freeRefinement) {
        if (!runningRefinement && !freeModels.length) refinementUnavailable = "暂无支持此底图尺寸和文件大小的图生图模型";
    } else if (refinementBase.width && refinementBase.height && !screenRefinementFrameMatches({ width: refinementBase.width, height: refinementBase.height }, refinementFrame)) {
        refinementUnavailable = "底图与原工作画幅不一致，请重新生成可对位的底图";
    }
    const retryTextModels = !refinementUnavailable && registrationRetry ? refinementOptions?.current.textModels : undefined;
    if (!refinementUnavailable && !runningRefinement && !freeRefinement && !refinementOptions?.start.textModels.length) refinementUnavailable = "暂无可读取全部素材和对照图的评估文本模型，无法提交新精修";
    if (!refinementUnavailable && !runningRefinement && !freeRefinement && !refinementOptions?.start.imageModels.length) refinementUnavailable = `暂无同时支持此画幅、${refinementReferenceCount} 张输入图片及其文件大小的精修模型，无法提交新精修`;
    const editChoices = useMemo(
        () => (freeRefinement && freeInput ? freeModels : (refinementOptions?.start.imageModels ?? (chatting ? screenRefinementModelCandidates(baseConfig).filter((value) => value !== model) : []))),
        [freeRefinement, freeInput, freeModels, refinementOptions, chatting, baseConfig, model],
    );
    // 已明确选过的模型在切换底图后可能不再适用，必须重新选择，不能悄悄更换计费渠道。
    const editModel = refinementModel ? (editChoices.includes(refinementModel) ? refinementModel : "") : editChoices[0] || "";
    let editIssue = refinementUnavailable;
    if (!chatResult?.storageKey) editIssue = reference ? "引用的成图已不可用，请重新引用。" : "请先生成一张图片，或从历史版本进入修改稿。";
    else if (runningRefinement) editIssue = "此底图已有精修任务，请先继续原任务。";
    else if (chatResult.refinementBaseId && chatResult.refinementOutcome !== "accepted") editIssue = "这张精修图尚未通过校对，请引用原图或其他已通过的版本。";
    else if (!editIssue && !editModel) editIssue = "所选精修模型不支持这张底图，请重新选择精修模型。";
    if (chatting && operation?.kind === "refine" && reference && runningRefinement && refinementRun.agent && !pendingScreenRefinementStage(refinementRun)) {
        agentGeneration = {
            phase: "refine",
            messageCount: refinementRun.agent.messageCount,
            size: refinementSize,
            startedAt: refinementRun.agent.startedAt,
        };
    }
    const selectVersion = (id: string) => {
        if (reviewOpen) {
            const params = new URLSearchParams(searchParams);
            params.set("version", id);
            navigate({ search: params.toString() }, { replace: true });
        } else setSelectedResultId(id);
    };
    type RefinementModels = Parameters<ScreenCreationRefinement["onStart"]>[0];
    const refine = async (
        selection?:
            ({ action: "start" } & RefinementModels) | ({ action: "submit"; prompt: string; conversation?: ScreenAgentThread } & RefinementModels) | { action: "replace"; model: string } | { action: "register"; textModel: string } | { action: "end" },
    ) => {
        const session = lifetime.current;
        if (!canvasId || !session?.isActive() || lock.current || uploading || loading || loadFailed || !refinementBase?.storageKey) return;
        const ending = selection?.action === "end";
        if (!ending && (needsRecovery || (selection?.action !== "register" && refinementUnavailable))) return;
        if (!selection && refinementRun?.status !== "running") return;
        const baseId = refinementBase.id;
        const signal = session.signal;
        const token = Symbol("screen-refinement");
        lock.current = token;
        // 只有新提交的对话精修需要准备图片。续读、重试对位和校对直接沿用原任务。
        const conversation = selection?.action === "submit" ? selection.conversation : undefined;
        const startedAt = new Date().toISOString();
        setOperation(conversation ? { kind: "prepare", startedAt, size: refinementSize } : { kind: "refine" });
        setError("");
        setStatusText(ending ? "正在保存精修进度…" : freeRefinement && selection?.action === "submit" ? "正在提交选中底图和本次精修提示词…" : selection?.action === "start" ? "正在生成精修提示词…" : "正在检查底图、屏幕结构与创作要求…");
        let activeRun: ScreenRefinementRun | undefined;
        const saveCheckpoint = async (previous: ScreenRefinementRun | undefined, next: ScreenRefinementRun) => {
            session.assertActive();
            updateScreenProjectRefinement(canvasId, baseId, (current) => {
                if (canonicalize(current) !== canonicalize(previous)) throw new Error("精修进度已在其他位置更新，请重新打开项目后继续");
                return next;
            });
            activeRun = next;
            if (next.agent && next.status === "running") {
                const stage = pendingScreenRefinementStage(next);
                setStatusText(stage === "review" ? "正在校对精修图…" : stage === "registration" ? "正在按原版显示范围对齐精修图…" : "正在精修图片…");
            }
            await saveRemoteUserDataNow(canvasId);
            session.assertActive();
        };
        try {
            // Flush asset promotion before freezing resource keys for idempotent task requests.
            await saveRemoteUserDataNow(canvasId);
            session.assertActive();
            if (ending) {
                if (!refinementRun || !pendingScreenRefinementStage(refinementRun)) throw new Error("本轮尚无可保留的精修图");
                await saveCheckpoint(refinementRun, { ...refinementRun, status: "stopped", plan: undefined, summary: "已保留精修图和提示词，可修改后重新提交。" });
                setRefinementModelIssue(undefined);
                setStatusText("");
                return;
            }
            if (!refinementStructure || !refinementFrame || !refinementOptions) throw new Error("请重新选择可精修的底图");
            const synced = useCanvasStore.getState().openProject(canvasId);
            const savedBase = synced?.nodes.find((node) => screenVersionId(node) === baseId && node.metadata?.status === "success")?.metadata;
            const savedSnapshot = savedBase?.screenVersionSnapshot;
            const savedDraft = savedSnapshot?.draft;
            const savedStructure = screenRefinementStructure(savedDraft);
            if (!savedBase?.storageKey || !savedSnapshot || !savedDraft || !savedStructure || !resourceIdFromStorageKey(savedBase.storageKey) || !resourceIdFromStorageKey((savedStructure.uv ?? savedStructure.mask).storageKey)) {
                throw new Error("底图或原版屏幕结构尚未同步为可用资源，请在画布保存完成后继续精修");
            }
            const current = synced?.creationScene?.workflow?.refinements?.[baseId];
            if (current?.id !== refinementRun?.id || current?.status !== refinementRun?.status) throw new Error("精修进度已在其他位置更新，请重新打开项目后继续");
            if (selection?.action === "register") {
                const retry = screenRefinementRegistrationRetry(current);
                if (!retry) return;
                if (!retryTextModels?.includes(selection.textModel)) throw new Error("所选评估文本模型无法校对上次的精修图，请重新选择");
                await saveCheckpoint(current, { ...retry, textModel: selection.textModel });
            } else if (selection?.action === "start" || selection?.action === "submit") {
                if (selection.action === "start" ? current : current?.status === "running") return;
                const { imageModel, textModel } = selection;
                if (freeRefinement ? selection.action !== "submit" || !freeModels.includes(imageModel) : !refinementOptions.start.imageModels.includes(imageModel) || !refinementOptions.start.textModels.includes(textModel))
                    throw new Error("所选精修模型或评估文本模型已不可用，请重新选择");
                const editPrompt = selection.action === "submit" ? (freeRefinement ? selection.prompt : selection.prompt.trim()) : undefined;
                if (editPrompt !== undefined && !editPrompt.trim()) throw new Error("请填写精修提示词");
                // The save above can replace local media keys without changing what the user edited.
                if (screenRefinementPrompt(current) !== screenRefinementPrompt(refinementRun)) throw new Error("精修提示词已在其他位置更新，请核对后重新提交");
                let agent: ScreenRefinementRun["agent"];
                let base = { storageKey: savedBase.storageKey, width: savedBase.naturalWidth || refinementFrame.width, height: savedBase.naturalHeight || refinementFrame.height, bytes: savedBase.bytes, name: "生成底图" };
                if (freeRefinement && !conversation && refinementSource?.refinementBaseId) {
                    const source = screenVersionResults(synced!).find((entry) => entry.id === refinementSource.id && entry.refinementBaseId === baseId);
                    if (!source?.storageKey || source.storageKey !== refinementSource.storageKey || !resourceIdFromStorageKey(source.storageKey) || !source.width || !source.height) throw new Error("所选精修图已变化，请重新选择。");
                    base = { storageKey: source.storageKey, width: source.width, height: source.height, bytes: source.bytes, name: "精修底图" };
                }
                if (conversation) {
                    const draftId = draftKey.current;
                    const savedThread = synced?.creationScene?.workflow?.agentThreads?.[draftId];
                    if (!chatResult || conversation.refinement?.versionId !== chatResult.id || canonicalize(savedThread) !== canonicalize(conversation)) throw new Error("对话或引用已变化，请重新核对精修底图。");
                    if (chatResult.refinementBaseId) {
                        const source = screenVersionResults(synced!).find((entry) => entry.id === chatResult.id && entry.refinementBaseId === baseId);
                        if (source?.refinementOutcome !== "accepted" || !source.storageKey || !resourceIdFromStorageKey(source.storageKey) || !source.width || !source.height) throw new Error("引用的精修图不可用，请重新选择已通过校对的图片。");
                        base = { storageKey: source.storageKey, width: source.width, height: source.height, bytes: source.bytes, name: "精修底图" };
                    }
                    if (resourceIdFromStorageKey(chatResult.storageKey || "") && base.storageKey !== chatResult.storageKey) throw new Error("精修底图已变化，请重新引用。");
                    agent = { draftId, messageCount: conversation.messages.length, sourceVersionId: chatResult.id, startedAt };
                    setOperation({ kind: "refine" });
                }
                await saveCheckpoint(current, {
                    id: nanoid(),
                    referenceMode: freeRefinement ? "free" : "multi",
                    ...(freeRefinement && { sourceVersionId: refinementSource?.id }),
                    manual: true,
                    editMode: freeRefinement ? undefined : selection.editMode,
                    imageModel,
                    textModel: freeRefinement ? "" : textModel,
                    base,
                    ...(agent && { agent }),
                    rounds: editPrompt ? [{ round: 1, editPrompt }] : [],
                    status: "running",
                });
            } else {
                if (current?.status !== "running") return;
                if (selection?.action === "replace") {
                    if (!modelIssue || !replacementModels.includes(selection.model)) return;
                    if (canonicalize(modelIssue.checkpoint) !== canonicalize(current)) throw new Error("精修进度已在其他位置更新，请重新打开项目后继续");
                    if (modelIssue.capability === "image") {
                        // Older checkpoints recorded the model only on the run.
                        const rounds = current.rounds.map((round) => (!round.imageModel && (round.rawImage || round.image) ? { ...round, imageModel: current.imageModel } : round));
                        await saveCheckpoint(current, { ...current, imageModel: selection.model, rounds });
                    } else {
                        await saveCheckpoint(current, { ...current, textModel: selection.model });
                    }
                } else {
                    activeRun = current;
                }
            }
            const freeEdit = activeRun!.referenceMode === "free";
            const authored = freeEdit ? "" : screenWizardStructuredPrompt(savedDraft.fields);
            // Legacy review operations can already be submitted with the authored draft in their request body.
            const edited = freeEdit ? "" : activeRun!.manual ? savedSnapshot.prompt.trim() || screenWizardPrompt(savedDraft.fields) : screenWizardPrompt(savedDraft.fields);
            const negative = !freeEdit && activeRun!.manual ? savedSnapshot.negativePrompt?.trim() : undefined;
            const brief = [authored, edited !== authored && `Final creative prompt:\n${edited}`, negative && `Negative prompt used for the base image:\n${negative}`].filter(Boolean).join("\n\n");
            const completed = await runScreenRefinement(
                baseConfig,
                {
                    projectId: canvasId,
                    baseVersionId: baseId,
                    brief,
                    ...savedStructure,
                    subject: freeEdit ? undefined : screenRefinementSubject(savedDraft, !activeRun!.referenceMode),
                    frame: refinementFrame,
                },
                activeRun!,
                signal,
                saveCheckpoint,
            );
            setRefinementModelIssue(undefined);
            if (completed.status === "awaiting-prompt" || !completed.rounds.length) {
                setStatusText("");
            } else {
                if (completed.bestRound) selectVersion(screenRefinementRoundId(baseId, completed.bestRound, completed.id));
                setStatusText(completed.referenceMode === "free" ? "已保留精修原图" : completed.bestRound ? "已选中通过审查的精修版" : "本次精修未选出新版本");
            }
        } catch (failure) {
            if (!session.isActive()) return;
            const stage = pendingScreenRefinementStage(activeRun);
            const reason = errorText(failure);
            if (ending && activeRun?.status === "stopped") setError(`本轮已在本地结束，云端保存失败。${reason}`);
            else if (stage) setError(`${stage === "registration" ? "对位" : "校对"}阶段中断。${reason}`);
            else setError(reason);
            setStatusText("");
            if (activeRun?.status === "running" && failure instanceof ScreenRefinementModelUnavailableError) {
                setRefinementModelIssue({ baseId, checkpoint: activeRun, capability: failure.capability });
                return;
            }
            const terminal =
                (isGenerationTaskTerminalError(failure) && !failure.task.canRecoverMedia) ||
                failure instanceof ScreenRefinementAssessmentError ||
                failure instanceof ScreenRefinementEditError ||
                failure instanceof GenerationPromptLimitError ||
                (failure instanceof ApiError && [400, 403, 422].includes(failure.status || 0));
            if (activeRun?.status === "running" && terminal) {
                try {
                    await saveCheckpoint(activeRun, { ...activeRun, status: "failed", summary: errorText(failure), plan: undefined });
                } catch (saveFailure) {
                    if (session.isActive()) setError(errorText(saveFailure));
                }
            }
        } finally {
            if (lock.current === token) {
                lock.current = null;
                if (session.isActive()) setOperation(undefined);
            }
        }
    };
    const showDraft = (key: string) => {
        if (!canvasId) return;
        navigate("/screen-creation/" + encodeURIComponent(canvasId) + "?draft=" + encodeURIComponent(key));
    };
    const goStep = (next: ScreenProjectStep, resumeDraft = false) => {
        if (busy || uploading || loading || loadFailed) return;
        if (agentMode && reviewOpen) {
            const params = new URLSearchParams(searchParams);
            if (resumeDraft || next < 5) {
                params.delete("review");
                params.delete("version");
            }
            if (!resumeDraft && next === 6) params.set("delivery", "1");
            else params.delete("delivery");
            navigate({ search: params.toString() }, { replace: true });
            return;
        }
        setStep(next);
        setError("");
        setStatusText("");
        if (reviewOpen) {
            const params = new URLSearchParams(searchParams);
            if (!resumeDraft && next === 6 && selectedResult) setSelectedResultId(selectedResult.id);
            params.delete("review");
            params.delete("version");
            navigate({ search: params.toString() }, { replace: true });
        }
    };
    const changeFields = (patch: Partial<ScreenWizardFields>) => {
        setFields((previous) => ({ ...previous, ...patch }));
        if (patch.manualPrompt === false) {
            setOptimizedPromptFingerprint(undefined);
            setOptimizedReferences(undefined);
            setOptimizedPrompt(undefined);
            setTranslation(undefined);
            setOversizedDraft(undefined);
        }
        // Agent 可在任意步骤补充描述，不影响已确认的屏幕结构。
        const styles = ["productionStyle", "styleTags", "visualStyle"];
        const keys = Object.keys(patch);
        const styleChanged = keys.some((key) => styles.includes(key));
        const sceneChanged = keys.some((key) => !styles.includes(key) && !["manualPrompt", "promptOverride"].includes(key));
        setCompleted((previous) => previous.filter((s) => s === 1 || (s === 2 && !styleChanged) || (s === 3 && !sceneChanged)));
    };
    const openVersionInCanvas = async (id?: string) => {
        const result = id ? results.find((entry) => entry.id === id) : selectedResult;
        const session = lifetime.current;
        if (!canvasId || !session?.isActive() || !result?.snapshot?.draft.uv || lock.current || loading || uploading || loadFailed || draftConflict) return;
        if (result.refinementBaseId && result.refinementOutcome !== "accepted") return;
        const token = Symbol("open-version");
        lock.current = token;
        setOperation({ kind: "canvas" });
        setError("");
        setStatusText("正在保存画布…");
        try {
            ensureScreenCanvasResult(canvasId, result, versionLabels.get(result.id));
            await saveRemoteUserDataNow(canvasId);
            session.assertActive();
            navigate("/canvas/" + encodeURIComponent(canvasId));
        } catch (failure) {
            if (session.isActive()) setError(errorText(failure));
        } finally {
            if (lock.current === token) {
                lock.current = null;
                if (session.isActive()) {
                    setOperation(undefined);
                    setStatusText("");
                }
            }
        }
    };
    const previewImage = (image: ScreenImage | null) => (image ? { ...image, name: image.name || "图片" } : null);
    return {
        step: reviewOpen ? (agentMode && searchParams.get("delivery") === "1" ? 6 : 5) : step,
        agent: {
            active: agentMode,
            sourceVersionId,
            stage: guide,
            skipped: agentSkipped,
            skip: (stage) => setAgentSkipped((previous) => (previous.includes(stage) ? previous : [...previous, stage])),
            thread,
            saveThread: (thread, previous = workflow?.agentThreads?.[draftKey.current]) => {
                if (!canvasId || !lifetime.current?.isActive()) throw new Error("请重新打开异形屏项目。");
                saveScreenAgentThread(canvasId, draftKey.current, thread, previous);
            },
            recovering: needsRecovery,
            generation: agentGeneration,
            // 同一次点击会先修改字段。布局阶段写回项目后，等本轮回调捕获新草稿再生成。
            isCurrentDraft: () => readStoredDraft(draftKey.current) === workflow?.drafts[draftKey.current],
            config: baseConfig,
            model: chatModel?.model || promptTextModel,
            refiner: {
                free: freeRefinement,
                originVersionId: origin?.id,
                versionId: chatResult?.id,
                model: editModel,
                choices: editChoices,
                setModel: setRefinementModel,
                unavailable: editIssue,
                submit: (conversation) => {
                    const edit = conversation.refinement;
                    if (!chatting || !edit?.prompt || edit.versionId !== chatResult?.id || editIssue || draftConflict) {
                        setError(editIssue || "当前底图或精修要求已变化，请核对后再提交。");
                        return;
                    }
                    void refine({ action: "submit", conversation, prompt: edit.prompt, imageModel: editModel, textModel: chatModel?.model || "", editMode: edit.editMode });
                },
            },
            setModel: setPromptTextModel,
            choices: textChoices,
            requirements: textRequirements,
            attachments: attachmentNames,
            unavailable: policyIssue || (draftConflict ? "请先处理草稿的同步冲突" : optimizingPrompt ? "请等待提示词优化完成" : !chatModel ? (creativeReferences.length ? "请选择可读取当前参考图的文本模型。" : "请选择可用的文本模型。") : undefined),
            send: async (message, history, signal, retry, onReceipt, context) => {
                const session = lifetime.current;
                if (!session?.isActive() || lock.current || !chatModel || reviewOpen || draftConflict) throw new Error("请确认当前草稿和文本模型可用。");
                const requestSignal = AbortSignal.any([session.signal, signal]);
                const editing = reference && refinementDraft;
                return runScreenAgentTurn({
                    retry,
                    onReceipt,
                    config: baseConfig,
                    model: chatModel.model,
                    projectId: canvasId,
                    fields: editing ? editing.fields : fields,
                    message,
                    history,
                    step: screenAgentStep(context?.stage ?? guide),
                    question: context?.question,
                    skipped: agentSkipped,
                    maskOnly: (editing ? editing.maskSource : maskSource) === "standalone",
                    hasStructure: !!(editing ? refinementStructure : mask),
                    hasMask: !!(editing ? editing.mask : outputMask),
                    hasSubject: !!(editing ? screenRefinementSubject(editing, false) : subjectImage),
                    hasStyleReference: !editing && !!styleReference,
                    context,
                    version: chatVersion,
                    refinement: {
                        referenced: !!reference,
                        prompt: reference?.prompt,
                        editMode: reference?.editMode,
                        unavailable: editIssue,
                        original: !reference && refinementDraft ? { fields: refinementDraft.fields, maskOnly: refinementDraft.maskSource === "standalone" } : undefined,
                    },
                    hasImage: !!chatResult,
                    references: chatImages.map(({ role, source, image }) => ({ role, source, prepare: () => persistPromptReference(image, image.uploadKey || image.storageKey, requestSignal) })),
                    signal: requestSignal,
                });
            },
        },
        completedSteps,
        fields,
        onFieldsChange: changeFields,
        originalUV: previewImage(originalUV),
        subject: previewImage(subjectOriginal || subject),
        styleReference: previewImage(styleReference),
        uploadStyleReference: (file) => uploadWizardFile(file, "style"),
        clearStyleReference: () => {
            setStyleReference(null);
            setCompleted((done) => done.filter((n) => n !== 3 && n !== 4 && n !== 5));
        },
        maskSource,
        uploadUV: (file) => uploadWizardFile(file, "uv"),
        uploadDisplayMask: (file) => uploadWizardFile(file, "display"),
        clearDisplayMask: () => {
            if (maskSource === "standalone") {
                setMask(null);
                setSizeSelection((selection) => (selection?.mode === "manual" ? selection : null));
            }
            setOutputMask(null);
            setMaskSource(undefined);
            setError("");
            setCompleted((done) => done.filter((n) => n !== 1 && n !== 4 && n !== 5));
        },
        uploadSubject: (file) => uploadWizardFile(file, "subject"),
        clearSubject: () => {
            setSubject(null);
            setSubjectOriginal(null);
            setCompleted((done) => done.filter((n) => n !== 3 && n !== 4 && n !== 5));
        },
        deliveryWidth,
        setDeliveryWidth,
        goStep,
        advance: () => {
            if (step >= 4 || busy || uploading || loading || loadFailed) return;
            const issue = screenWizardStepIssue(step, fields, !!mask);
            if (issue) {
                setError(issue);
                return;
            }
            setCompleted((done) => (done.includes(step) ? done : [...done, step]));
            goStep((step + 1) as ScreenProjectStep);
        },
        activeDraft: draftKey.current,
        drafts: Object.entries(workflow?.drafts || {}).map(([id, d]) => {
            const version = d.sourceVersionId && versionLabels.get(d.sourceVersionId);
            return { id, label: id === "main" ? "主草稿" : version ? `基于 ${version} 的修改稿` : "历史修改稿" };
        }),
        openDelivery: (version) => {
            const params = new URLSearchParams(searchParams);
            params.set("review", "1");
            params.set("delivery", "1");
            params.set("version", version);
            navigate({ search: params.toString() });
        },
        openHistory: () => {
            setStatusText("");
            const params = new URLSearchParams(searchParams);
            params.set("review", "1");
            params.delete("delivery");
            if (chatting && reference && chatResult) params.set("version", chatResult.id);
            navigate({ search: params.toString() });
        },
        resumeDraft: reviewOpen ? () => goStep(step, true) : undefined,
        switchDraft: showDraft,
        editVersion: (id) => {
            if (canvasId) showDraft(forkScreenProjectDraft(canvasId, id));
        },
        loadFailed,
        deliveryId: workflow?.deliveryId,
        refinement:
            refinementBase?.snapshot && workflow
                ? {
                      config: baseConfig,
                      run: refinementRun,
                      free: freeRefinement,
                      onFreeChange: (free) => setFreeModes((prev) => ({ ...prev, [modeKey]: free })),
                      models: freeRefinement ? freeModels : refinementOptions?.start.imageModels || [],
                      textModels: freeRefinement ? [] : refinementOptions?.start.textModels || [],
                      unavailableReason: refinementUnavailable,
                      onStart: (models) => void refine({ action: "start", ...models }),
                      onSubmitPrompt: (prompt, models) => void refine({ action: "submit", prompt, ...models }),
                      onResume: () => void refine(),
                      onEndRound: pendingScreenRefinementStage(refinementRun) ? () => void refine({ action: "end" }) : undefined,
                      retryTextModels,
                      onRetryRegistration: retryTextModels?.length ? (textModel) => void refine({ action: "register", textModel }) : undefined,
                      replacement: modelIssue ? { capability: modelIssue.capability, models: replacementModels, onReplace: (model) => void refine({ action: "replace", model }) } : undefined,
                  }
                : undefined,
        exportSelected: async () => {
            const item = selectedResult;
            const session = lifetime.current;
            if (!item?.snapshot || !item.storageKey || (item.refinementBaseId && item.refinementOutcome !== "accepted") || !canvasId || !session?.isActive() || lock.current) return;
            const token = Symbol("export");
            lock.current = token;
            setOperation({ kind: "export" });
            setError("");
            try {
                await exportScreenVersion(item.storageKey, item.snapshot, `${project?.title || "异形屏"}-${versionLabels.get(item.id) || "交付"}`, session.signal, async () => {
                    session.assertActive();
                    setScreenProjectDelivery(canvasId, item.id);
                    await saveRemoteUserDataNow(canvasId);
                });
                setStatusText("此版本已选定并导出");
            } catch (failure) {
                if (session.isActive()) setError(errorText(failure));
            } finally {
                if (lock.current === token) {
                    lock.current = null;
                    if (session.isActive()) setOperation(undefined);
                }
            }
        },
        config,
        model,
        setModel,
        profile,
        size,
        modelSize,
        quality,
        imageResolution,
        setSize: (value, nextQuality, nextResolution) => {
            if (value !== undefined) setSizeSelection({ value, mode: "manual" });
            if (nextQuality) setQuality(nextQuality);
            if (nextResolution !== undefined) setImageResolution(nextResolution);
        },
        mask: mask ? { ...mask, name: mask.name || "屏幕线稿图" } : null,
        clearMask: () => {
            uploadEpoch.current++;
            const keepMask = agentMode && maskSource === "uploaded" && outputMask;
            setMask(keepMask || null);
            setOutputMask(keepMask || null);
            setOriginalUV(null);
            setMaskSource(keepMask ? "standalone" : undefined);
            setCompleted((done) => done.filter((n) => n !== 1 && n !== 4 && n !== 5));
            setSizeSelection((selection) => (selection?.mode === "auto" ? null : selection));
            setUploading(false);
        },
        maskMode,
        fixedStructureControls,
        prompt,
        automaticPrompt,
        optimizeBeforeGeneration,
        translateBeforeGeneration,
        referencesNeedOptimization: !needsRecovery && refreshReferences && !!optimizedPromptFingerprint && !useEditorText && !currentOptimization,
        submissionPreview:
            !needsRecovery && !optimizeBeforeGeneration && !translationUnavailable && !missingReferenceModel && workingStructure && readyPrompts.positive
                ? { positive: screenWizardEffectivePrompt(submissionPrompt(readyPrompts.positive), triggerWords), negative: readyPrompts.negative }
                : undefined,
        englishCorrection: matchingTranslation?.editable
            ? {
                  positive: matchingTranslation.positive,
                  negative: matchingTranslation.negative,
                  change: (patch) => {
                      setTranslation((previous) => previous && { ...previous, ...patch });
                      setOversizedDraft(undefined);
                  },
              }
            : undefined,
        cachedOptimization: needsRecovery ? undefined : currentOptimization?.output,
        promptIssue: !needsRecovery && useEditorText && promptIssue ? (matchingTranslation?.editable && oversizedDraft?.reason) || promptIssue : undefined,
        previousPrompts: protocol === "liblib-image" && fields.manualPrompt ? oversizedDraft?.original : undefined,
        promptOptimizationUnavailableReason: promptOptimizationIssue || undefined,
        promptOptimizationPicker: {
            config: baseConfig,
            value: promptModel?.model || "",
            choices: textChoices,
            requirements: allowTextOnlyTranslation ? screenPromptOptimizationRequirements(0) : textRequirements,
            onChange: setPromptTextModel,
        },
        promptOptimization: promptOptimization && {
            ...promptOptimization,
            run: async (input, signal, translateOnly = false) => {
                const session = lifetime.current;
                if (!session?.isActive() || lock.current) throw new Error("请等待当前操作完成");
                const token = Symbol("prompt-optimization");
                lock.current = token;
                setError("");
                try {
                    const output = await promptOptimization.run(input, signal, undefined, translateOnly);
                    if (!output) return;
                    signal.throwIfAborted();
                    session.assertActive();
                    setOversizedDraft(undefined);
                    setOptimizedPrompt(undefined);
                    const draft = translateOnly ? input : (output.draft ?? output);
                    const source = { positive: screenGenerationText(draft.positive), negative: draft.negative };
                    if (!translateOnly) {
                        const fromFields = generatedFromFields || (!fields.manualPrompt && !fields.promptOverride);
                        setOptimizedPromptFingerprint(screenPromptFingerprint(promptOptimization.sceneContext, source));
                        setOptimizedReferences({ fingerprint: referenceFingerprint, ...(fromFields ? { generatedPositiveHash: bytesToHex(sha256(draft.positive.trim())) } : {}) });
                    }
                    setTranslation(output.draft || translateOnly ? { source: screenPromptFingerprint("liblib-image", source), positive: screenGenerationText(output.positive), negative: output.negative } : undefined);
                    return draft;
                } catch (failure) {
                    if (!signal.aborted && session.isActive() && failure instanceof ScreenPromptTooLongError) {
                        recordLongPrompt(failure, translateOnly);
                        return;
                    }
                    throw failure;
                } finally {
                    if (lock.current === token) lock.current = null;
                }
            },
        },
        advanced: uvOnlyControl ? screenSettingsFromControl(advanced, uvOnlyControl) : advanced,
        setAdvanced: (patch) => {
            setAdvancedValue((previous) => {
                const value = uvOnlyControl ? screenSettingsFromControl(previous, uvOnlyControl) : previous;
                const next = { ...value, ...patch };
                if (patch.controlType !== undefined && patch.controlType !== value.controlType)
                    return screenSettingsFromControlSelection(next, switchControlNetType(screenControlParameters(value), patch.controlType, profile?.controlNet, screenModelDefaults(baseConfig, model).defaults), value);
                if (patch.preprocessor !== undefined && patch.preprocessor !== value.preprocessor)
                    return screenSettingsFromControl(next, switchControlNetPreprocessor(screenControlParameters(value), patch.preprocessor, profile?.controlNet, screenModelDefaults(baseConfig, model).defaults));
                return next;
            });
        },
        effectiveMaskUrl: outputMask?.url,
        effectiveMaskStorageKey: outputMask?.storageKey,
        results,
        selectedResultId: selected,
        setSelectedResultId: (id) => {
            setStatusText("");
            setError("");
            selectVersion(id);
        },
        busy,
        uploading,
        loading,
        error: draftConflict ? "此草稿的同一字段已在其他位置修改，当前输入尚未保存。请复制需要保留的内容，再重新打开项目查看已同步的草稿。" : error,
        promptWait,
        statusText: promptWait
            ? {
                  optimize: protocol === "liblib-image" ? "正在执行 AI 优化并译为英文…" : "正在优化中文提示词…",
                  translate: "正在将当前提示词译为英文…",
                  shorten: "正在精简超长英文提示词…",
              }[promptWait.phase]
            : statusText,
        storageNotice,
        canGenerate: (needsRecovery || (!generationDisabledReason && !quotePending)) && !busy && !promptWait && !uploading && !loading && !loadFailed,
        disabledReason: needsRecovery ? undefined : generationDisabledReason || quoteError,
        generate,
        generateLabel: needsRecovery ? "继续读取结果" : quoteError ? "重试费用确认" : "生成单帧",
        quotePending,
        preparingStructure: !!structureInput && !workingStructure && !analysis?.error && isGenerationStep && !loading,
        quoteLabel: needsRecovery
            ? "继续读取原任务，不会重新提交"
            : quoteError
              ? `费用确认失败：${quoteError}`
              : `${imageQuoteLabel}${creditsEnabled && optimizeBeforeGeneration ? `，新提交的提示词${translateBeforeGeneration ? "翻译" : "优化"}按文本模型另计` : ""}`,
        canvasId: canvasId || draftId.current,
        sceneName: project?.title,
        openVersionInCanvas,
        openCanvas: async () => {
            const session = lifetime.current;
            if (!canvasId || !session?.isActive() || lock.current || uploading || loading) return;
            // 精修图保存在工作流中，进入已有画布前需先将当前版本加入画布并定位。
            if (refinementSource?.refinementBaseId && refinementSource.refinementOutcome === "accepted") {
                return openVersionInCanvas(refinementSource.id);
            }
            const path = "/canvas/" + encodeURIComponent(canvasId);
            const current = useCanvasStore.getState().openProject(canvasId);
            // Saving the first template records its mask mode even if the user later removes every node.
            if (loadFailed || disabledReason || !structureInput || validateGenerationPrompts(readyPrompts) || !current || current.nodes.length || current.creationScene?.maskMode) {
                navigate(path);
                return;
            }
            const token = Symbol("initialize-canvas");
            lock.current = token;
            setOperation({ kind: "canvas" });
            try {
                const signal = workingSignal || session.signal;
                const working = workingStructure ?? (await prepareScreenWorkingStructure(structureInput.control, structureInput.display, structureInput.size, structureInput.kind, signal));
                const issue = validateGenerationPrompts(readyPrompts, working.geometry);
                if (issue) throw new Error(issue);
                await persist(session, working, signal, readyPrompts);
                session.assertActive();
                navigate(path);
            } catch (failure) {
                if (session.isActive()) {
                    setError(errorText(failure));
                    setStatusText("");
                }
            } finally {
                if (lock.current === token) {
                    lock.current = null;
                    if (session.isActive()) setOperation(undefined);
                }
            }
        },
        downloadResult: async (id) => {
            const session = lifetime.current;
            if (!session?.isActive()) return;
            try {
                const item = results.find((result) => result.id === id);
                if (!item?.storageKey) throw new Error("结果尚未保存");
                const blob = await getImageBlob(item.storageKey);
                session.assertActive();
                if (!blob) throw new Error("下载失败，请重新读取结果");
                const label = versionLabels.get(id);
                saveAs(blob, label ? `异形屏画面-${label}.png` : "异形屏画面.png");
            } catch (failure) {
                if (session.isActive()) setError(errorText(failure));
            }
        },
    };
}

function errorText(error: unknown) {
    return error instanceof Error ? error.message : "操作失败，请稍后重试";
}

function screenGenerationText(prompt: string) {
    // Canvas mentions bind referenced images, while the wizard submits text and UV controls only.
    return prompt.replace(/@\[(?:node|asset):[^\]]+\]/g, "").trim();
}
