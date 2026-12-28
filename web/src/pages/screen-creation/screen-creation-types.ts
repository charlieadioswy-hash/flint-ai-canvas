import type { ImageCapabilityConfig } from "@/lib/model-capabilities";
import type { ModelRequirements } from "@/lib/model-selection";
import type { AiConfig } from "@/stores/use-config-store";
import type { ScreenGenerationSettings } from "@/lib/canvas/irregular-screen-model";
import type { ScreenAgentOptionalStep, ScreenAgentThread, ScreenProjectStep, ScreenRefinementRound, ScreenRefinementRun, ScreenVersionSnapshot } from "@/lib/canvas/irregular-screen-workflow";
import type { ScreenWizardFields } from "@/lib/canvas/irregular-screen-fields";
import type { ScreenAgentContext, ScreenAgentMessage, ScreenAgentReceipt, ScreenAgentReply } from "./screen-agent-task";
import type { ScreenAgentStage } from "./screen-agent-guide";

export type ScreenAdvancedSettings = ScreenGenerationSettings;

export type ScreenCreationImage = {
    url: string;
    storageKey?: string;
    name: string;
    width?: number;
    height?: number;
};

export type ScreenCreationResult = {
    id: string;
    url: string;
    storageKey?: string;
    width?: number;
    height?: number;
    bytes?: number;
    createdAt?: string;
    snapshot?: ScreenVersionSnapshot;
    refinementBaseId?: string;
    refinementRunId?: string;
    refinementRunNumber?: number;
    refinementReferenceMode?: ScreenRefinementRun["referenceMode"];
    refinementRound?: number;
    refinementOutcome?: ScreenRefinementRound["outcome"];
    refinementSummary?: string;
    refinementRawOnly?: boolean;
};

export type ScreenAgentGeneration = {
    messageCount: number;
    phase: "prepare" | "generate" | "refine";
    size?: string;
    startedAt: string;
};

type RefinementSelection = Pick<ScreenRefinementRun, "imageModel" | "textModel" | "editMode">;

export type ScreenCreationRefinement = {
    free?: boolean;
    onFreeChange?: (free: boolean) => void;
    config: AiConfig;
    run?: ScreenRefinementRun;
    models: string[];
    textModels: string[];
    unavailableReason?: string;
    onStart: (selection: RefinementSelection) => void;
    onSubmitPrompt: (prompt: string, selection: RefinementSelection) => void;
    onResume: () => void;
    onEndRound?: () => void;
    retryTextModels?: string[];
    onRetryRegistration?: (textModel: string) => void;
    replacement?: {
        capability: "image" | "text";
        models: string[];
        onReplace: (model: string) => void;
    };
};

export type ScreenStudioProps = ScreenCreationWorkspaceProps & {
    agent?: {
        active: boolean;
        sourceVersionId?: string;
        stage: ScreenAgentStage;
        skipped?: readonly ScreenAgentOptionalStep[];
        skip: (stage: ScreenAgentOptionalStep) => void;
        thread?: ScreenAgentThread;
        saveThread: (thread: ScreenAgentThread, previous?: ScreenAgentThread) => void;
        recovering: boolean;
        generation?: ScreenAgentGeneration;
        isCurrentDraft: () => boolean;
        config: AiConfig;
        model: string;
        setModel: (value: string) => void;
        choices: string[];
        refiner: { free?: boolean; originVersionId?: string; versionId?: string; model: string; choices: string[]; setModel: (value: string) => void; unavailable?: string; submit: (thread: ScreenAgentThread) => void };
        requirements?: ModelRequirements;
        attachments: string[];
        unavailable?: string;
        send: (message: string, history: ScreenAgentMessage[], signal: AbortSignal, retry?: ScreenAgentReceipt, onReceipt?: (receipt: ScreenAgentReceipt) => void, context?: ScreenAgentContext) => Promise<ScreenAgentReply>;
    };
    step: ScreenProjectStep;
    completedSteps: ScreenProjectStep[];
    fields: ScreenWizardFields;
    onFieldsChange: (patch: Partial<ScreenWizardFields>) => void;
    originalUV: ScreenCreationImage | null;
    subject: ScreenCreationImage | null;
    styleReference: ScreenCreationImage | null;
    uploadStyleReference: (file: File) => Promise<void>;
    clearStyleReference: () => void;
    maskSource?: string;
    uploadUV: (file: File) => Promise<void>;
    uploadDisplayMask: (file: File) => Promise<void>;
    clearDisplayMask: () => void;
    uploadSubject: (file: File) => Promise<void>;
    clearSubject: () => void;
    deliveryWidth: number;
    setDeliveryWidth: (value: number) => void;
    openHistory: () => void;
    openDelivery?: (version: string) => void;
    resumeDraft?: () => void;
    goStep: (step: ScreenProjectStep) => void;
    advance: () => void;
    openVersionInCanvas: (id?: string) => Promise<void>;
    editVersion: (id: string) => void;
    exportSelected: () => Promise<void>;
    deliveryId?: string;
    refinement?: ScreenCreationRefinement;
    drafts: { id: string; label: string }[];
    activeDraft: string;
    switchDraft: (id: string) => void;
    loadFailed: boolean;
};
export type ScreenMaskMode = "auto" | "color" | "luminance" | "alpha";

export type ScreenCreationWorkspaceProps = {
    config: AiConfig;
    model: string;
    setModel: (model: string, overrides?: Partial<ScreenAdvancedSettings>) => void;
    profile: ImageCapabilityConfig | undefined;
    size: string;
    modelSize?: string;
    quality?: string;
    imageResolution?: string;
    setSize: (size: string | undefined, quality?: string, imageResolution?: string) => void;
    mask: ScreenCreationImage | null;
    clearMask: () => void;
    maskMode: ScreenMaskMode;
    fixedStructureControls?: boolean;
    prompt: string;
    automaticPrompt?: string;
    optimizeBeforeGeneration?: boolean;
    referencesNeedOptimization?: boolean;
    cachedOptimization?: { positive: string; negative: string };
    submissionPreview?: { positive: string; negative: string };
    translateBeforeGeneration?: boolean;
    englishCorrection?: { positive: string; negative: string; change: (patch: { positive?: string; negative?: string }) => void };
    promptIssue?: string;
    previousPrompts?: { positive: string; negative: string };
    promptOptimizationUnavailableReason?: string;
    promptWait?: {
        startedAt: string;
        phase: "optimize" | "translate" | "shorten";
        automatic: boolean;
        stop: () => void;
    };
    promptOptimizationPicker?: { config: AiConfig; value: string; choices: string[]; requirements?: ModelRequirements; onChange: (model: string) => void };
    promptOptimization?: {
        run: (input: { positive: string; negative: string }, signal: AbortSignal, translateOnly?: boolean) => Promise<{ positive: string; negative: string } | undefined>;
        context: string;
        hint: string;
    };
    advanced: ScreenAdvancedSettings;
    setAdvanced: (patch: Partial<ScreenAdvancedSettings>) => void;
    effectiveMaskUrl?: string;
    effectiveMaskStorageKey?: string;
    results: ScreenCreationResult[];
    selectedResultId: string;
    setSelectedResultId: (id: string) => void;
    busy: boolean;
    uploading: boolean;
    loading: boolean;
    error?: string;
    statusText?: string;
    storageNotice?: string;
    canGenerate: boolean;
    disabledReason?: string;
    generate: () => void | Promise<void>;
    generateLabel?: string;
    quoteLabel?: string;
    quotePending?: boolean;
    preparingStructure?: boolean;
    canvasId?: string;
    sceneName?: string;
    openCanvas: () => void;
    downloadResult: (id: string) => void | Promise<void>;
};
