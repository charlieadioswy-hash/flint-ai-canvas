import { canonicalize } from "json-canonicalize";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useNavigate, useParams, useSearchParams } from "react-router";
import { nanoid } from "nanoid";
import { saveAs } from "file-saver";
import { useEffectiveConfig, modelDisplayName, modelOptionName } from "@/stores/use-config-store";
import { screenSubjectControls } from "@/lib/canvas/irregular-screen-model";
import { emptyScreenWizardFields, screenWizardAutomaticPrompt, screenWizardPrompt, screenWizardStepIssue, screenWizardStructuredPrompt, type ScreenWizardFields } from "@/lib/canvas/irregular-screen-fields";
import type { ScreenUVGeometry } from "@/lib/canvas/irregular-screen-geometry";
import { applyScreenGenerationCompletion, screenDraftImage, type ScreenProjectDraft, type ScreenProjectStep, type ScreenVersionSnapshot } from "@/lib/canvas/irregular-screen-workflow";
import { prepareScreenUV, prepareScreenSubject, prepareScreenDisplayMask, prepareScreenContentReference } from "./screen-wizard-media";
import { forkScreenProjectDraft, switchScreenProjectDraft, setScreenProjectDelivery, updateScreenProjectDraft } from "./screen-project-storage";
import { exportScreenVersion } from "./screen-delivery";
import { screenWizardLiblibPromptError, screenWizardEffectivePrompt, screenWizardLiblibPromptLengthError, screenWizardLiblibTriggerError } from "./screen-wizard-prompt-optimization";
import { optimizeScreenWizardPrompts, screenPromptOptimizationModel, translateScreenWizardPrompts, type ScreenPromptReference } from "./screen-wizard-prompt-task";
import { hasScreenPromptChinese, screenPromptMinimumText } from "./screen-wizard-prompt-translation";
import { recoverableTranslateScreenWizardPrompts } from "./screen-wizard-translation-recovery";
import { screenProjectVersionNodes } from "./screen-project-library";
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
import { isIrregularScreenScene, irregularScreenGenerationMode, resolveIrregularScreenOutputSize, screenContentReferenceError, screenVersionId, type ScreenGenerationMode, type ScreenOutputSizeMode } from "@/lib/canvas/irregular-screen-domain";
import { mergeThreeWayValue } from "@/lib/canvas/agent-canvas-patch";
import {
    screenPickerConfig,
    screenDefaultSettings,
    screenModelDefaults,
    screenModelError,
    screenModelRequirements,
    screenReferenceSizes,
    screenUsesImageReferences,
    screenWorkingSize,
    screenInpaintError,
    screenControlParameters,
    screenProviderOptions,
    screenSettingsFromControl,
    screenSettingsFromControlSelection,
    screenSettingsForGenerationMode,
    screenSettingsFromProvider,
    screenSettingsForModel,
    screenSettingsForUVOnly,
} from "@/lib/canvas/irregular-screen-model";
import { liblibLoraConfigurationError, liblibLoraModelId, LIBLIB_LORA_DEFAULT_WEIGHT } from "@/lib/canvas/liblib-lora";
import { validateControlNetBindings } from "@/lib/canvas/controlnet";
import { controlNetConfigurationError, controlNetType, switchControlNetPreprocessor, switchControlNetType } from "@/lib/canvas/controlnet-options";
import { loadCanvasProjectForEditing } from "@/services/user-data-sync";
import { getImageBlob } from "@/services/image-storage";
import { persistScreenImage, screenImageFromNode, type ScreenImage } from "@/services/irregular-screen-media";
import { saveScreenCanvas, submitScreenGeneration, recoverScreenGeneration, prepareScreenWorkingStructure, persistScreenWorkingControl, type ScreenWorkingStructure } from "@/services/irregular-screen-generation";
import { createScreenCreationSession, type ScreenCreationSession } from "./screen-creation-session";
import type { ScreenStudioProps, ScreenCreationResult, ScreenMaskMode } from "./screen-creation-types";

export function screenTaskNeedsRecovery(project?: CanvasProject | null) {
    if (!project || !isIrregularScreenScene(project.creationScene)) return false;
    const metadata = project.nodes.find((node) => node.id === project.creationScene!.nodeIds.generation)?.metadata;
    if (!metadata || metadata.status === "success" || metadata.taskStatus === "failed" || metadata.taskStatus === "cancelled") return false;
    return Boolean(metadata.taskId || metadata.taskClientOperationId);
}

export function useScreenCreation(): ScreenStudioProps {
    const navigate = useNavigate();
    const { canvasId } = useParams();
    const [searchParams] = useSearchParams();
    const userId = useUserStore((state) => state.user?.id);
    const creditsEnabled = useUserStore((state) => state.features.creditsEnabled);
    const baseConfig = useEffectiveConfig();
    const config = useMemo(() => screenPickerConfig(baseConfig), [baseConfig]);
    const defaultModel = useMemo(() => config.models.find((value) => !screenUsesImageReferences(config, value)) || config.models[0] || "", [config]);
    const projects = useCanvasStore((state) => state.projects);
    const draftId = useRef(canvasId);
    const project = projects.find((item) => item.id === (canvasId || draftId.current));
    const [model, setModelValue] = useState("");
    const [sizeSelection, setSizeSelection] = useState<{ value: string; mode: ScreenOutputSizeMode } | null>(null);
    const [quality, setQuality] = useState("auto");
    const [imageResolution, setImageResolution] = useState("auto");
    const [fields, setFields] = useState(emptyScreenWizardFields);
    const prompt = screenWizardPrompt(fields).trim();
    const [step, setStep] = useState<ScreenProjectStep>(1);
    const reviewOpen = searchParams.get("review") === "1";
    const [completedSteps, setCompleted] = useState<ScreenProjectStep[]>([]);
    const [deliveryWidth, setDeliveryWidth] = useState(1280);
    const [sourceVersionId, setSourceVersionId] = useState<string>();
    const [maskSource, setMaskSource] = useState<ScreenProjectDraft["maskSource"]>();
    const [originalUV, setOriginalUV] = useState<ScreenImage | null>(null);
    const [subject, setSubject] = useState<ScreenImage | null>(null);
    const [subjectOriginal, setSubjectOriginal] = useState<ScreenImage | null>(null);
    const draftKey = useRef("main");
    const lastDraft = useRef<ScreenProjectDraft | null>(null);
    const lastStoredDraft = useRef<ScreenProjectDraft | undefined>(undefined);
    const [draftConflict, setDraftConflict] = useState(false);
    const [advanced, setAdvancedValue] = useState(() => screenDefaultSettings(baseConfig, ""));
    const [mask, setMask] = useState<ScreenImage | null>(null);
    const [reference, setReference] = useState<ScreenImage | null>(null);
    const [outputMask, setOutputMask] = useState<ScreenImage | null>(null);
    const [maskMode, setMaskModeValue] = useState<ScreenMaskMode>("alpha");
    const [generationMode, setGenerationModeValue] = useState<ScreenGenerationMode>("text2img");
    const [inpaint, setInpaint] = useState(false);
    const results = useMemo<ScreenCreationResult[]>(
        () =>
            project
                ? screenProjectVersionNodes(project).map((node) => ({
                      id: screenVersionId(node)!,
                      storageKey: node.metadata!.storageKey,
                      url: "",
                      snapshot: node.metadata!.screenVersionSnapshot,
                      width: node.metadata!.naturalWidth,
                      height: node.metadata!.naturalHeight,
                      createdAt: node.metadata!.taskCompletedAt || node.updatedAt,
                  }))
                : [],
        [project],
    );
    const [selectedResultId, setSelectedResultId] = useState("");
    const [busy, setBusy] = useState(false);
    const [uploading, setUploading] = useState(false);
    const [loading, setLoading] = useState(Boolean(canvasId));
    const [loadFailed, setLoadFailed] = useState(false);
    const [error, setError] = useState("");
    const [statusText, setStatusText] = useState("");
    const [storageNotice, setStorageNotice] = useState("");
    const [promptTranslated, setPromptTranslated] = useState(false);
    const lock = useRef<symbol | null>(null);
    const uploadEpoch = useRef(0);
    const lifetime = useRef<ScreenCreationSession | null>(null);
    const profile = model ? modelCapabilityConfigFor(baseConfig, model).image : undefined;
    const standardReferences = Boolean(model && screenUsesImageReferences(baseConfig, model));
    const { channel, protocol } = screenModelDefaults(baseConfig, model);
    const requestedSize = sizeSelection?.value || "";
    const modelAllowsSize = profile && profile.size.parameter !== "none" && imageSizeAllowed(profile, requestedSize);
    const selectedSize = modelAllowsSize && screenWorkingSize(requestedSize) ? sizeSelection : null;
    let modelSize = selectedSize?.value || "";
    let sizeError = "";
    if (!modelSize && mask && profile) {
        try {
            if (standardReferences) {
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

    const restoreDraft = (draft: ScreenProjectDraft) => {
        setPromptTranslated(false);
        const image = (value: ScreenProjectDraft["uv"]): ScreenImage | null => (value ? { ...value, url: "" } : null);
        const mode = draft.generationMode || "text2img";
        const selected = draft.model || defaultModel;
        setModelValue(selected);
        const defaults = screenDefaultSettings(baseConfig, selected, mode);
        setAdvancedValue(draft.advanced || (draft.uv && !draft.mask ? screenSettingsForUVOnly(baseConfig, selected, defaults, mode) : defaults));
        const savedSize = draft.modelSize || draft.size;
        setSizeSelection(savedSize ? { value: savedSize, mode: draft.sizeMode || "auto" } : null);
        setQuality(draft.quality || "auto");
        setImageResolution(draft.imageResolution || modelCapabilityConfigFor(baseConfig, selected).image?.resolution.default || "auto");
        setGenerationModeValue(mode);
        setInpaint(!!draft.inpaint);
        setMaskModeValue(draft.maskMode || "alpha");
        setSubject(image(draft.subject));
        setSubjectOriginal(image(draft.subjectOriginal));
        setOriginalUV(image(draft.originalUV));
        setMask(image(draft.uv));
        setOutputMask(image(draft.mask));
        setReference(image(draft.contentReference));
        setFields(draft.fields);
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
        setDraftConflict(false);
        draftKey.current = "main";
        lock.current = null;
        uploadEpoch.current++;
        const initialModel = canvasId ? "" : defaultModel;
        setError("");
        setStorageNotice("");
        setStatusText("");
        setSelectedResultId("");
        setBusy(false);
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
        setMask(null);
        setReference(null);
        setOutputMask(null);
        setMaskModeValue("alpha");
        setGenerationModeValue("text2img");
        setInpaint(false);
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
            const content = loaded.nodes.find((item) => item.id === ids.contentReference);
            if (!node || !control || (ids.outputMask && !output) || (ids.contentReference && !content)) throw new Error("场景节点已被移除，请打开完整画布恢复节点或新建场景");
            const spec = readNodeGenerationSpec(node);
            if (!spec || spec.modelSelection?.kind !== "channel") throw new Error("场景模型设置不完整，请在画布中检查");
            const selected = `${spec.modelSelection.channelId}::${spec.modelSelection.modelKey}`;
            const images = await Promise.all([screenImageFromNode(control), output ? screenImageFromNode(output) : null, content ? screenImageFromNode(content) : null]);
            session.assertActive();
            const params = spec.options.controlNet?.[0]?.parameters;
            const restoredMode = irregularScreenGenerationMode(spec);
            const defaults = screenDefaultSettings(baseConfig, selected, restoredMode.generationMode);
            const provider = node.metadata?.providerOptions?.[screenModelDefaults(baseConfig, selected).protocol] || {};
            let next = screenSettingsFromProvider(output ? defaults : screenSettingsForUVOnly(baseConfig, selected, defaults, restoredMode.generationMode), {
                ...provider,
                ...(node.metadata?.providerOptions?.["liblib-image"]?.additionalNetwork !== undefined ? { additionalNetwork: node.metadata.providerOptions["liblib-image"].additionalNetwork } : {}),
            });
            if (params) next = screenSettingsFromControl(next, params);
            setModelValue(selected);
            setAdvancedValue(next);
            setFields({ ...emptyScreenWizardFields(), legacyPrompt: spec.prompt });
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
            setReference(restoredMode.generationMode === "img2img" ? images[2] : null);
            setOriginalUV(images[0]);
            setStep(1);
            setMaskModeValue(loaded.creationScene.maskMode || "auto");
            setGenerationModeValue(restoredMode.generationMode);
            setInpaint(restoredMode.inpaint);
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
            setAdvancedValue(screenDefaultSettings(baseConfig, defaultModel, generationMode));
        }
    }, [canvasId, model, defaultModel, baseConfig, loading, loadFailed, generationMode]);

    const recover = useCallback(async (id: string, session: ScreenCreationSession, signal: AbortSignal) => {
        await recoverScreenGeneration(id, signal, (task) => {
            session.assertActive();
            if (signal.aborted) return;
            setStatusText(task.status === "succeeded" ? "正在保存生成结果…" : `${generationTaskStageLabel(task)}${generationTaskShowsProgress(task) ? ` · ${task.providerProgress}%` : ""}`);
        });
        session.assertActive();
        if (signal.aborted) return;
        const completed = useCanvasStore.getState().openProject(id);
        const resultId = completed && isIrregularScreenScene(completed.creationScene) ? completed.creationScene.nodeIds.generation : undefined;
        const result = completed?.nodes.find((node) => node.id === resultId);
        if (!result || result.metadata?.status !== "success" || !result.metadata.storageKey || !result.metadata.assetId) throw new Error("结果尚未保存，请重新读取任务或打开完整画布检查");
        if (!completed?.creationScene?.workflow) {
            setSelectedResultId(result.metadata.taskId || result.id);
            setStep(5);
            setCompleted((steps) => (steps.includes(4) ? steps : [...steps, 4]));
        }
        setStatusText("生成完成");
        setStorageNotice("结果与画布已保存");
        setError("");
    }, []);

    useEffect(() => {
        if (!canvasId || loading || loadFailed || lock.current || !screenTaskNeedsRecovery(useCanvasStore.getState().openProject(canvasId))) return;
        const session = lifetime.current!;
        const controller = new AbortController();
        const abort = () => controller.abort();
        session.signal.addEventListener("abort", abort, { once: true });
        const token = Symbol("recover");
        lock.current = token;
        setBusy(true);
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
                    if (session.isActive() && !controller.signal.aborted) setBusy(false);
                }
            });
        return () => {
            controller.abort();
            session.signal.removeEventListener("abort", abort);
            if (lock.current === token) {
                lock.current = null;
                if (session.isActive()) setBusy(false);
            }
        };
    }, [canvasId, loading, loadFailed, userId, recover]);

    const setModel = (value: string) => {
        setModelValue(value);
        setSizeSelection(null);
        setImageResolution(modelCapabilityConfigFor(baseConfig, value).image?.resolution.default || "auto");
        setAdvancedValue((current) => {
            const settings = screenSettingsForModel(baseConfig, value, current, generationMode);
            return mask && !outputMask ? screenSettingsForUVOnly(baseConfig, value, settings, generationMode) : settings;
        });
        setError("");
    };
    const uploadReference = async (file: File) => {
        const session = lifetime.current;
        if (!session?.isActive()) return;
        const token = ++uploadEpoch.current;
        setUploading(true);
        setError("");
        try {
            const image = await prepareScreenContentReference(file);
            session.ownUrl(image.url);
            if (token !== uploadEpoch.current) {
                session.releaseUrl(image.url);
                return;
            }
            const saved = await persistScreenImage(image, image.uploadKey!, session.signal);
            if (session.isActive() && token === uploadEpoch.current) setReference(saved);
        } catch (failure) {
            if (session.isActive() && token === uploadEpoch.current) setError(errorText(failure));
        } finally {
            if (session.isActive() && token === uploadEpoch.current) setUploading(false);
        }
    };
    const uploadWizardFile = async (file: File, role: "uv" | "display" | "subject") => {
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
                const saved = await store(files.original);
                const control = files.control === files.original ? saved : await store(files.control);
                const region = files.mask ? await store(files.mask) : null;
                if (!current()) return;
                setOriginalUV(saved);
                setMask(control);
                setOutputMask(region);
                if (!region) {
                    setInpaint(false);
                    setAdvancedValue((settings) => screenSettingsForUVOnly(baseConfig, model, settings, generationMode));
                }
                setMaskSource(files.maskSource || undefined);
                setMaskModeValue("luminance");
                setSizeSelection((selection) => (selection?.mode === "manual" ? selection : null));
            } else if (role === "display") {
                if (!mask) throw new Error("请先上传屏幕 UV");
                const image = await prepareScreenDisplayMask(file, originalUV || mask, mask);
                collect(image);
                const saved = await store(image);
                if (!current()) return;
                if (canvasId) {
                    const latest = useCanvasStore.getState().openProject(canvasId);
                    const scene = latest?.creationScene;
                    const draft = scene?.workflow?.drafts[draftKey.current];
                    const uvKey = scene?.workflow ? draft?.uv?.storageKey : latest?.nodes.find((node) => node.id === scene?.nodeIds.controlImage)?.metadata?.storageKey;
                    if (uvKey !== mask.storageKey || (draft?.originalUV?.storageKey || uvKey) !== (originalUV || mask).storageKey) throw new Error("屏幕 UV 已更换，请对齐当前 UV 后重新上传显示范围蒙版");
                }
                setOutputMask(saved);
                setMaskSource("uploaded");
                setMaskModeValue("luminance");
            } else {
                const files = await prepareScreenSubject(file);
                [files.original, files.image].forEach(collect);
                const saved = await store(files.original);
                const control = files.image === files.original ? saved : await store(files.image);
                if (!current()) return;
                setSubjectOriginal(saved);
                setSubject(control);
                changeFields({ useSubject: true, referenceMode: "joint" });
            }
            setCompleted((done) => done.filter((n) => n !== (role === "subject" ? 3 : 1) && n !== 4 && n !== 5));
            setStorageNotice("素材已上传");
        } catch (failure) {
            if (current()) setError(errorText(failure));
        } finally {
            if (current()) setUploading(false);
        }
    };
    const hasReference = generationMode === "img2img";
    const useSubject = Boolean(subject && fields.useSubject && fields.referenceMode === "joint");
    const referenceInputs = { content: hasReference, subject: useSubject };
    const inpaintUnavailableReason = screenInpaintError(baseConfig, model) || (!outputMask ? "蒙版重绘需要添加显示范围蒙版" : "");
    const imageToImageUnavailableReason = screenModelError(baseConfig, model, { ...referenceInputs, content: true });
    const maskRepaint = !standardReferences && hasReference && inpaint;
    const dual = !standardReferences && useSubject ? screenSubjectControls(baseConfig, model, advanced) : undefined;
    const structure = standardReferences ? undefined : dual && "structure" in dual ? dual.structure : screenControlParameters(advanced);
    let disabledReason = screenModelError(baseConfig, model, referenceInputs);
    if (!disabledReason && protocol === "liblib-image") disabledReason = liblibLoraConfigurationError(advanced.additionalNetwork, profile?.lora, protocol);
    if (!disabledReason && hasReference && !reference) disabledReason = "图生图需要上传内容原图";
    if (!disabledReason && maskRepaint) disabledReason = inpaintUnavailableReason;
    if (!disabledReason && hasReference && reference) disabledReason = screenContentReferenceError(reference, maskRepaint, mask, originalUV);
    if (!disabledReason && !mask) disabledReason = "请上传屏幕 UV 结构图";
    if (!disabledReason && structure && controlNetType(structure) === "inpaint" && !outputMask) disabledReason = "Inpaint 结构控制需要添加显示范围蒙版";
    if (!disabledReason && !prompt.trim()) disabledReason = "请输入画面描述";
    if (!disabledReason && !size) disabledReason = sizeError || "请选择有效的输出尺寸";
    if (!disabledReason && dual && "error" in dual) disabledReason = dual.error;
    if (!disabledReason && structure) disabledReason = controlNetConfigurationError(structure, profile?.controlNet, screenModelDefaults(baseConfig, model).defaults, generationMode);
    if (!disabledReason && canvasId) {
        for (const n of [1, 2, 4]) {
            disabledReason = screenWizardStepIssue(n, fields, !!mask) || "";
            if (disabledReason) break;
        }
        if (!disabledReason && !completedSteps.includes(1)) disabledReason = "请在第 1 步确认屏幕结构";
        if (!disabledReason && !completedSteps.includes(2)) disabledReason = "请在第 2 步保存场景与边框";
        if (!disabledReason && useSubject && !completedSteps.includes(3)) disabledReason = "请在第 3 步确认主体参考";
    }
    if (!disabledReason && structure) {
        try {
            validateControlNetBindings([{ id: "screen", imageBindingId: "screen", parameters: structure }]);
        } catch (failure) {
            disabledReason = errorText(failure);
        }
    }
    const needsRecovery = screenTaskNeedsRecovery(project);
    const chosenLoras = (protocol === "liblib-image" ? advanced.additionalNetwork || [] : []).map((item) => {
        const entry = profile?.lora?.models.find((candidate) => liblibLoraModelId(candidate.id) === liblibLoraModelId(item.modelId));
        return { modelId: item.modelId, name: entry?.name || item.modelId, weight: item.weight ?? LIBLIB_LORA_DEFAULT_WEIGHT, triggerWords: entry?.triggerWords || [] };
    });
    const triggerWords = chosenLoras.flatMap((l) => l.triggerWords);
    // Wizard mask sources record how a display mask was derived or aligned to an existing UV.
    const hasUV = Boolean(originalUV || maskSource || !outputMask);
    const isGenerationStep = step === 4 && !reviewOpen;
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
        const images: ScreenPromptReference[] = [];
        if (mask && workingStructure) images.push({ role: "structure", image: mask });
        if (useSubject && subject?.storageKey) images.push({ role: "subject", image: subject });
        if (hasReference && reference?.storageKey) images.push({ role: "content", image: reference });
        return images;
    }, [mask, workingStructure, useSubject, subject, hasReference, reference]);
    const optimizationModel = useMemo(
        () =>
            isGenerationStep && workingStructure
                ? screenPromptOptimizationModel(
                      baseConfig,
                      optimizationReferences.map(({ role }) => role),
                  )
                : undefined,
        [baseConfig, optimizationReferences, isGenerationStep, workingStructure],
    );
    const attachedOptimizationReferences = optimizationReferences.filter(({ role }) => optimizationModel?.referenceRoles.includes(role));
    const structurePrompt = (geometry?: ScreenUVGeometry) => (mask ? screenWizardAutomaticPrompt({ hasUV, standardReferences, useSubject, hasContent: hasReference, geometry }) : "");
    const automaticPrompt = structurePrompt(workingStructure?.geometry);
    const prompts = { positive: prompt, negative: protocol === "liblib-image" ? advanced.negativePrompt || "" : "" };
    const translationInput = Object.fromEntries(Object.entries(prompts).filter(([, text]) => hasScreenPromptChinese(text)));
    const needsTranslation = Object.keys(translationInput).length > 0;
    const translationModel = useMemo(() => (step === 4 && needsTranslation ? screenPromptOptimizationModel(baseConfig, [])?.model : undefined), [baseConfig, needsTranslation, step]);
    const submissionPrompt = (positive: string, constraints = automaticPrompt) => [constraints, positive].filter(Boolean).join("\n\n");
    // Canvas node and asset IDs are compiled into reference labels at submission.
    const promptForLength = (positive: string, constraints = automaticPrompt) => submissionPrompt(positive.replace(/@\[(?:node|asset):[^\]]+\]/g, "").trim(), constraints);
    const modelLengthIssue = (positive: string) => modelPromptLengthError(baseConfig, model, "image", positive) || grokImagePromptLimitError([baseConfig.systemPrompt?.trim(), positive].filter(Boolean).join("\n\n"), protocol, modelOptionName(model)) || "";
    const validateGenerationPrompts = (values: typeof prompts, constraints = automaticPrompt) => {
        const complete = promptForLength(values.positive, constraints);
        if (protocol === "liblib-image") return screenWizardLiblibPromptError(complete, values.negative, triggerWords) || modelLengthIssue(screenWizardEffectivePrompt(complete, triggerWords));
        return standardReferences ? modelLengthIssue(complete) : "";
    };
    const preflightTranslation = () => {
        const fixedPositive = promptForLength(screenPromptMinimumText(prompts.positive));
        if (protocol === "liblib-image") {
            // The translated positive prompt may already contain the LoRA triggers.
            const effective = translationInput.positive ? fixedPositive : screenWizardEffectivePrompt(fixedPositive, triggerWords);
            return screenWizardLiblibTriggerError(triggerWords) || screenWizardLiblibPromptLengthError(effective, screenPromptMinimumText(prompts.negative)) || modelLengthIssue(effective);
        }
        return standardReferences ? modelLengthIssue(fixedPositive) : "";
    };
    const translationModelIssue = translationModel ? "" : "没有可用的文本模型翻译中文提示词。请配置文本模型，或手动将提示词改成英文。";
    const promptIssue = isGenerationStep && needsTranslation ? preflightTranslation() || translationModelIssue : validateGenerationPrompts(prompts);
    const reservedPositiveCharacters = protocol === "liblib-image" && automaticPrompt ? Array.from(automaticPrompt).length + 2 : undefined;
    if (draftConflict) disabledReason = "请先处理草稿的同步冲突";
    const storedImage = (file: ScreenImage | null) => (file?.storageKey ? screenDraftImage(file) : undefined);
    const currentDraft: ScreenProjectDraft = {
        step,
        fields,
        completedSteps,
        model,
        size,
        ...(size && modelSize !== size ? { modelSize } : {}),
        sizeMode: selectedSize?.mode || "auto",
        quality,
        imageResolution,
        advanced,
        generationMode,
        inpaint: maskRepaint,
        maskMode,
        maskSource,
        originalUV: storedImage(originalUV),
        uv: storedImage(mask),
        mask: storedImage(outputMask),
        subjectOriginal: storedImage(subjectOriginal),
        subject: storedImage(subject),
        contentReference: storedImage(reference),
        deliveryWidth,
        sourceVersionId,
        selectedVersionId: selectedResultId || undefined,
    };
    useLayoutEffect(() => {
        if (!canvasId || loading || loadFailed || !lifetime.current?.isActive() || !project) return;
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
    const persist = async (session: ScreenCreationSession, working: ScreenWorkingStructure, translated?: { draft: ScreenProjectDraft; storedDraft?: ScreenProjectDraft }, signal = session.signal) => {
        session.assertActive();
        const owner = draftKey.current;
        const draft = translated?.draft ?? currentDraft;
        const storedDraft = translated ? translated.storedDraft : project?.creationScene?.workflow?.drafts[owner];
        const positive = screenWizardPrompt(draft.fields).trim();
        setStatusText("正在保存输入素材…");
        // Imported work and source images may share a local key. Upload that blob once for both the request and its immutable snapshot.
        const transfers = new Map<string, Promise<ScreenImage>>();
        const persistImage = (image: ScreenImage) => {
            const key = image.storageKey || image.uploadKey || nanoid();
            const transfer = transfers.get(key) || persistScreenImage(image, image.uploadKey || key, signal);
            transfers.set(key, transfer);
            return transfer;
        };
        const [original, region, sourceUV, subjectControl, sourceSubject, content] = await Promise.all([
            persistImage(mask!),
            outputMask ? persistImage(outputMask) : undefined,
            originalUV && persistImage(originalUV),
            subject && persistImage(subject),
            subjectOriginal && persistImage(subjectOriginal),
            hasReference && reference ? persistImage(reference) : undefined,
        ]);
        session.assertActive();
        if (storedDraft) {
            const live = readStoredDraft(owner);
            if (live !== storedDraft) {
                // Cloud sync may promote a ZIP resource in parallel using the same idempotency key.
                const promotedDraft = { ...storedDraft };
                const promoted = { uv: original, mask: region, originalUV: sourceUV, subject: subjectControl, subjectOriginal: sourceSubject, contentReference: content };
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
        const saved = await saveScreenCanvas(
            id,
            {
                controlImage: original,
                ...(region ? { outputMask: region } : {}),
                generationMode,
                contentReference: content,
                subjectReference: subjectControl && dual && "subject" in dual ? { image: subjectControl, parameters: dual.subject } : undefined,
                standardReferences: standardReferences ? true : undefined,
                standardSubject: standardReferences && useSubject ? subjectControl || undefined : undefined,
                prompt: submissionPrompt(positive, structurePrompt(working.geometry)),
                modelSelection: { kind: "channel", channelId: channel.id, modelKey: modelOptionName(model) },
                controlParameters: structure,
                fitScreenToFrame: true,
                workingStructure: working,
                originalUVSize: originalUV ?? undefined,
                size,
                modelSize: modelSize === size ? undefined : modelSize,
                sizeMode: selectedSize?.mode || "auto",
                quality,
                imageResolution,
                maskMode,
                inpaint: maskRepaint,
                providerOptions: screenProviderOptions(baseConfig, model, draft.advanced || advanced, generationMode, maskRepaint),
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
            subject: screenDraftImage(subjectControl),
            subjectOriginal: screenDraftImage(sourceSubject),
            contentReference: screenDraftImage(content),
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
        setBusy(true);
        setError("");
        setPromptTranslated(false);
        try {
            const existingId = canvasId || draftId.current;
            if (existingId && screenTaskNeedsRecovery(useCanvasStore.getState().openProject(existingId))) {
                setStatusText("正在读取已提交的任务…");
                await recover(existingId, session, session.signal);
                session.assertActive();
                if (!canvasId) navigate(`/screen-creation/${existingId}`, { replace: true });
                return;
            }
            if (generationDisabledReason) throw new Error(generationDisabledReason);
            if (!workingStructure || !workingSignal) throw new Error("请在第 4 步确认屏幕结构工作图");
            const signal = workingSignal;
            let values = prompts;
            let translatedDraft: { draft: ScreenProjectDraft; storedDraft?: ScreenProjectDraft } | undefined;
            if (translationModel) {
                const owner = draftKey.current;
                const before = project?.creationScene?.workflow?.drafts[owner];
                setStatusText("正在将中文提示词翻译成英文…");
                const translated = existingId
                    ? await recoverableTranslateScreenWizardPrompts(baseConfig, translationModel, translationInput, { canvasId: existingId, draftId: owner }, session.signal)
                    : await translateScreenWizardPrompts(baseConfig, translationModel, translationInput, session.signal);
                session.assertActive();
                if (signal.aborted) throw new Error("翻译期间工作图已更新，请核对后重新生成");
                const live = readStoredDraft(owner);
                if (live !== before && canonicalize(live) !== canonicalize(before)) throw new Error("翻译期间草稿已更新，请核对后重新生成");
                if (existingId && screenTaskNeedsRecovery(useCanvasStore.getState().openProject(existingId))) throw new Error("已有生图任务在处理，请先读取结果");
                values = { ...prompts, ...translated };
                const translatedAdvanced = translated.negative === undefined ? advanced : { ...advanced, negativePrompt: translated.negative };
                const inputDraft: ScreenProjectDraft = {
                    ...currentDraft,
                    fields: {
                        ...fields,
                        ...(translated.positive !== undefined ? { promptOverride: translated.positive, manualPrompt: true } : {}),
                    },
                    advanced: translatedAdvanced,
                };
                // Commit the translated inputs to the form before saving or dispatching the image request.
                flushSync(() => {
                    setFields(inputDraft.fields);
                    setAdvancedValue(translatedAdvanced);
                    setPromptTranslated(true);
                });
                const translatedIssue = validateGenerationPrompts(values);
                if (translatedIssue) throw new Error(translatedIssue);
                translatedDraft = { draft: inputDraft, storedDraft: readStoredDraft(owner) };
            }
            const { saved, draft, owner } = await persist(session, workingStructure, translatedDraft, signal);
            session.assertActive();
            if (signal.aborted) throw new Error("生成工作图已更新，请核对后重新生成");
            setStatusText("正在提交生成任务…");
            const snapshot: ScreenVersionSnapshot = {
                draftId: owner,
                draft: structuredClone(draft),
                prompt: screenWizardEffectivePrompt(submissionPrompt(values.positive), triggerWords),
                uvGeometry: workingStructure.geometry,
                modelLabel: modelDisplayName(baseConfig, model),
                loras: chosenLoras.map(({ modelId, name, weight }) => ({ modelId, name, weight })),
                createdAt: new Date().toISOString(),
            };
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
            if (lock.current === token) {
                lock.current = null;
                if (session.isActive()) setBusy(false);
            }
        }
    };
    const quoteConfig = { ...baseConfig, model, size: modelSize, quality, imageResolution, count: "1", transparentBackground: "false" };
    const quoteRequirements = { ...screenModelRequirements(baseConfig, model, referenceInputs), imageSize: modelSize };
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

    const workflow = project?.creationScene?.workflow;
    const selected = (reviewOpen ? searchParams.get("version") : selectedResultId) || results[0]?.id || "";
    const showDraft = (key: string) => {
        if (!canvasId) return;
        navigate("/screen-creation/" + encodeURIComponent(canvasId) + "?draft=" + encodeURIComponent(key));
    };
    const goStep = (next: ScreenProjectStep) => {
        if (busy || uploading || loading || loadFailed) return;
        setStep(next);
        setError("");
        setStatusText("");
        if (reviewOpen) {
            const params = new URLSearchParams(searchParams);
            params.delete("review");
            params.delete("version");
            navigate({ search: params.toString() }, { replace: true });
        }
    };
    const changeFields = (patch: Partial<ScreenWizardFields>) => {
        setPromptTranslated(false);
        setFields((previous) => {
            const next = { ...previous, ...patch };
            if ((previous.manualPrompt || previous.promptOverride) && patch.promptOverride === undefined && screenWizardStructuredPrompt(previous) !== screenWizardStructuredPrompt(next)) {
                next.promptOverride = "";
                next.manualPrompt = false;
            }
            return next;
        });
        setCompleted((previous) => previous.filter((s) => s !== step && s !== 4 && s !== 5));
    };
    const previewImage = (image: ScreenImage | null) => (image ? { ...image, name: image.name || "图片" } : null);
    return {
        step: reviewOpen ? 5 : step,
        completedSteps,
        fields,
        onFieldsChange: changeFields,
        originalUV: previewImage(originalUV),
        subject: previewImage(subjectOriginal || subject),
        maskSource,
        uploadUV: (file) => uploadWizardFile(file, "uv"),
        uploadDisplayMask: (file) => uploadWizardFile(file, "display"),
        clearDisplayMask: () => {
            setOutputMask(null);
            setMaskSource(undefined);
            setInpaint(false);
            setAdvancedValue((settings) => screenSettingsForUVOnly(baseConfig, model, settings, generationMode));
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
        advance: (skip = false) => {
            if (step >= 4 || busy || uploading || loading || loadFailed) return;
            const issue = screenWizardStepIssue(step, fields, !!mask);
            if (issue) {
                setError(issue);
                return;
            }
            if (step === 3 && fields.useSubject === skip) changeFields({ useSubject: !skip });
            setCompleted((done) => (done.includes(step) ? done : [...done, step]));
            goStep((step + 1) as ScreenProjectStep);
        },
        activeDraft: draftKey.current,
        drafts: Object.entries(workflow?.drafts || {}).map(([id, d]) => {
            const index = results.findIndex((r) => r.id === d.sourceVersionId);
            return { id, label: id === "main" ? "主草稿" : index < 0 ? "历史修改稿" : "基于 V" + String(results.length - index).padStart(2, "0") + " 的修改稿" };
        }),
        openHistory: () => {
            setStatusText("");
            const params = new URLSearchParams(searchParams);
            params.set("review", "1");
            navigate({ search: params.toString() });
        },
        resumeDraft: reviewOpen ? () => goStep(step) : undefined,
        switchDraft: showDraft,
        editVersion: (id) => {
            if (canvasId) showDraft(forkScreenProjectDraft(canvasId, id));
        },
        loadFailed,
        deliveryId: workflow?.deliveryId,
        exportSelected: async () => {
            const item = results.find((r) => r.id === selected);
            const session = lifetime.current;
            if (!item?.snapshot || !item.storageKey || !canvasId || !session?.isActive() || lock.current) return;
            const token = Symbol("export");
            lock.current = token;
            setBusy(true);
            setError("");
            try {
                await exportScreenVersion(item.storageKey, item.snapshot, (project?.title || "异形屏") + "-V" + String(results.length - results.indexOf(item)).padStart(2, "0"), session.signal);
                session.assertActive();
                setScreenProjectDelivery(canvasId, item.id);
                setStatusText("此版本已选定并导出");
            } catch (failure) {
                if (session.isActive()) setError(errorText(failure));
            } finally {
                if (lock.current === token) {
                    lock.current = null;
                    if (session.isActive()) setBusy(false);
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
            setSizeSelection({ value, mode: "manual" });
            if (nextQuality) setQuality(nextQuality);
            if (nextResolution !== undefined) setImageResolution(nextResolution);
        },
        mask: mask ? { ...mask, name: mask.name || "屏幕 UV 结构图" } : null,
        reference: hasReference && reference ? { ...reference, name: reference.name || "内容原图" } : null,
        uploadReference,
        clearMask: () => {
            uploadEpoch.current++;
            setMask(null);
            setOutputMask(null);
            setOriginalUV(null);
            setMaskSource(undefined);
            setInpaint(false);
            setCompleted((done) => done.filter((n) => n !== 1 && n !== 4 && n !== 5));
            setSizeSelection((selection) => (selection?.mode === "auto" ? null : selection));
            setUploading(false);
        },
        clearReference: () => {
            uploadEpoch.current++;
            setReference(null);
            setUploading(false);
        },
        maskMode,
        generationMode,
        setGenerationMode: (value) => {
            if (value === generationMode) return;
            setAdvancedValue((settings) => {
                const next = screenSettingsForGenerationMode(baseConfig, model, settings, generationMode, value);
                return mask && !outputMask && next !== settings ? screenSettingsForUVOnly(baseConfig, model, next, value) : next;
            });
            setGenerationModeValue(value);
            if (value === "text2img") {
                uploadEpoch.current++;
                setReference(null);
                setInpaint(false);
                setUploading(false);
            }
        },
        imageToImageUnavailableReason,
        inpaint: maskRepaint,
        setInpaint: (value) => setInpaint(!standardReferences && generationMode === "img2img" && value),
        inpaintUnavailableReason,
        prompt,
        automaticPrompt,
        promptTranslated,
        promptOptimizationUnavailableReason: workingIssue || undefined,
        promptOptimization:
            optimizationModel && workingStructure && workingSignal
                ? {
                      context: JSON.stringify([
                          userId,
                          canvasId,
                          draftKey.current,
                          model,
                          size,
                          optimizationModel.model,
                          hasUV,
                          optimizationReferences.map(({ role, image }) => [role, image.storageKey]),
                          workingStructure.geometry,
                          optimizationModel.referenceRoles,
                          reservedPositiveCharacters,
                          triggerWords,
                      ]),
                      hint: `使用 ${modelDisplayName(baseConfig, optimizationModel.model)} 与裸眼 3D Skill，结合工作图的几何约束${attachedOptimizationReferences.length ? `及${attachedOptimizationReferences.map(({ role }) => (role === "structure" ? (hasUV ? "UV 工作图" : "显示范围蒙版") : role === "subject" ? "主体参考图" : "内容原图")).join("、")}` : ""}优化。`,
                      run: async (input, requestSignal) => {
                          const signal = AbortSignal.any([requestSignal, workingSignal]);
                          signal.throwIfAborted();
                          const attachments = await Promise.all(
                              attachedOptimizationReferences.map(async ({ role, image }) => {
                                  const stored = await persistScreenImage(image, image.uploadKey || image.storageKey, signal);
                                  return { role, image: role === "structure" ? await persistScreenWorkingControl(stored, workingStructure, signal) : stored };
                              }),
                          );
                          signal.throwIfAborted();
                          return optimizeScreenWizardPrompts(
                              baseConfig,
                              optimizationModel.model,
                              {
                                  ...input,
                                  structure: hasUV ? "uv" : "mask",
                                  geometry: workingStructure.geometry,
                                  generationMode: hasReference && reference ? "img2img" : "text2img",
                                  hasSubjectReference: useSubject,
                                  reservedPositiveCharacters,
                                  triggerWords,
                                  structuredPositive: screenWizardStructuredPrompt(fields),
                                  supportsNegative: protocol === "liblib-image",
                              },
                              attachments,
                              signal,
                          );
                      },
                  }
                : undefined,
        advanced,
        setAdvanced: (patch) => {
            if (patch.negativePrompt !== undefined) setPromptTranslated(false);
            setAdvancedValue((value) => {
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
            if (reviewOpen) {
                const params = new URLSearchParams(searchParams);
                params.set("version", id);
                navigate({ search: params.toString() }, { replace: true });
            } else setSelectedResultId(id);
        },
        busy,
        uploading,
        loading,
        error: draftConflict ? "此草稿的同一字段已在其他位置修改，当前输入尚未保存。请复制需要保留的内容，再重新打开项目查看已同步的草稿。" : error,
        statusText,
        storageNotice,
        canGenerate: (needsRecovery || (!generationDisabledReason && !quotePending)) && !busy && !uploading && !loading && !loadFailed,
        disabledReason: needsRecovery ? undefined : generationDisabledReason || quoteError,
        generate,
        generateLabel: needsRecovery ? "继续读取结果" : quoteError ? "重试费用确认" : needsTranslation ? "翻译并生成画面" : "生成画面",
        quotePending,
        quoteLabel: needsRecovery
            ? "继续读取原任务，不会重新提交"
            : quoteError
              ? `费用确认失败：${quoteError}`
              : credit === null
                ? "费用以后台模型配置为准"
                : `${needsTranslation ? "生图消耗" : "本次消耗"} ${credit.toLocaleString("zh-CN", { maximumFractionDigits: 6 })} 积分`,
        canvasId: canvasId || draftId.current,
        sceneName: project?.title,
        openCanvas: async () => {
            const session = lifetime.current;
            if (!canvasId || !session?.isActive() || lock.current || uploading || loading) return;
            const path = "/canvas/" + encodeURIComponent(canvasId);
            const current = useCanvasStore.getState().openProject(canvasId);
            // Saving the first template records its mask mode even if the user later removes every node.
            if (loadFailed || disabledReason || !structureInput || validateGenerationPrompts(prompts) || !current || current.nodes.length || current.creationScene?.maskMode) {
                navigate(path);
                return;
            }
            const token = Symbol("initialize-canvas");
            lock.current = token;
            setBusy(true);
            try {
                const signal = workingSignal || session.signal;
                const working = workingStructure ?? (await prepareScreenWorkingStructure(structureInput.control, structureInput.display, structureInput.size, structureInput.kind, signal));
                const issue = validateGenerationPrompts(prompts, structurePrompt(working.geometry));
                if (issue) throw new Error(issue);
                await persist(session, working, undefined, signal);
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
                    if (session.isActive()) setBusy(false);
                }
            }
        },
        downloadResult: async (id) => {
            const session = lifetime.current;
            if (!session?.isActive()) return;
            try {
                const node = project?.nodes.find((item) => screenVersionId(item) === id && item.metadata?.status === "success");
                if (!node?.metadata?.storageKey) throw new Error("结果尚未保存");
                const blob = await getImageBlob(node.metadata.storageKey);
                session.assertActive();
                if (!blob) throw new Error("下载失败，请重新读取结果");
                saveAs(blob, "异形屏画面.png");
            } catch (failure) {
                if (session.isActive()) setError(errorText(failure));
            }
        },
    };
}

function errorText(error: unknown) {
    return error instanceof Error ? error.message : "操作失败，请稍后重试";
}
