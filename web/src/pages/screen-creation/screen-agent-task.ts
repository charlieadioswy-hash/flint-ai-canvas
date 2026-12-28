import { nanoid } from "nanoid";
import { screenProductionStyles, screenSceneDescription, screenStyleTags, type ScreenWizardFields } from "@/lib/canvas/irregular-screen-fields";
import { screenProjectSteps, type ScreenAgentMessage, type ScreenAgentOptionalStep, type ScreenProjectStep } from "@/lib/canvas/irregular-screen-workflow";
import { modelCompatibilityError, modelPromptLengthError } from "@/lib/model-selection";
import { parseBackendGenerationResult, runBackendGenerationTask, type BackendGenerationResult } from "@/services/api/generation-task";
import { ApiError } from "@/services/api/request";
import { findGenerationTaskByClientOperation, isGenerationTaskTerminalError, waitForGenerationTask, type GenerationTask } from "@/services/api/task-center";
import type { AiConfig } from "@/stores/use-config-store";
import { prepareScreenTextReferences, screenPromptOptimizationRequirements, type ScreenChatReference } from "./screen-wizard-prompt-task";
import type { screenAgentSettings } from "./screen-agent-settings";
import type { ScreenAgentStage } from "./screen-agent-guide";

export type { ScreenAgentMessage };
export type ScreenAgentReply = {
    reply: string;
    patch: Partial<ScreenWizardFields>;
    intent?: "answer" | "suggest" | "update" | "generate" | "refine";
    editPrompt?: string;
    editMode?: "detail" | "composition";
    base?: "draft" | "suggestion" | "refinement";
    targetVersion?: string;
    askFor?: ScreenAgentMessage["askFor"];
    settings?: unknown;
    offerGeneration?: boolean;
    nextStep?: ScreenProjectStep;
};
export type ScreenAgentContext = { stage: ScreenAgentStage; question?: string; suggestion?: Partial<ScreenWizardFields>; settings: ReturnType<typeof screenAgentSettings> };
export type ScreenAgentReceipt = { clientOperationId: string; taskId?: string; step: number };

export class ScreenAgentPendingError extends Error {
    constructor(
        readonly receipt: ScreenAgentReceipt,
        cause: unknown,
    ) {
        super(cause instanceof Error ? cause.message : "未能读取对话结果", { cause });
    }
}

export type ScreenAgentTurnInput = {
    config: AiConfig;
    model: string;
    projectId?: string;
    retry?: ScreenAgentReceipt;
    onReceipt?: (receipt: ScreenAgentReceipt) => void;
    message: string;
    history?: readonly ScreenAgentMessage[];
    fields: ScreenWizardFields;
    step: number;
    hasStructure: boolean;
    question?: string;
    skipped?: readonly ScreenAgentOptionalStep[];
    maskOnly?: boolean;
    hasImage: boolean;
    hasMask?: boolean;
    hasSubject?: boolean;
    hasStyleReference?: boolean;
    references?: readonly ScreenChatReference[];
    context?: ScreenAgentContext;
    version?: string;
    refinement?: { referenced: boolean; prompt?: string; editMode?: "detail" | "composition"; unavailable?: string; original?: { fields: ScreenWizardFields; maskOnly: boolean } };
    signal: AbortSignal;
};

const textFields = ["scene", "frameMaterial", "frameShape", "space", "subject", "action", "position", "scale", "foreground", "midground", "background", "lighting", "atmosphere", "visualStyle", "finish", "productionStyle"] as const;

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

// 模型只能建议修改创作字段，不能覆盖手工提示词、素材或任务状态。
function parseScreenAgentReply(text: string): ScreenAgentReply {
    const invalid = new Error("裸眼 3D 助手返回的内容格式无效，草稿未修改，请重试");
    let result: unknown;
    try {
        result = JSON.parse(text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1"));
    } catch {
        throw invalid;
    }
    if (isObject(result) && result.outside === true) return { intent: "answer", reply: "这里只处理异形屏制作，请继续当前步骤。", patch: {} };
    if (!isObject(result) || typeof result.reply !== "string" || !result.reply.trim()) throw invalid;
    // 纯咨询可能只返回 reply。缺少 patch 表示没有草稿改动，显式提供的内容仍须完整校验。
    const { patch: proposed = {}, nextStep } = result;
    if (!isObject(proposed)) throw invalid;
    const patch: Partial<ScreenWizardFields> = {};
    for (const key of textFields) {
        const value = proposed[key];
        if (value === undefined) continue;
        if (typeof value !== "string") throw invalid;
        patch[key] = value.trim();
    }
    if (patch.productionStyle && !screenProductionStyles.includes(patch.productionStyle)) throw invalid;
    if (proposed.styleTags !== undefined) {
        const tags = proposed.styleTags;
        if (!Array.isArray(tags) || !tags.every((tag) => typeof tag === "string" && tag.trim() && !screenProductionStyles.includes(tag.trim()))) throw invalid;
        patch.styleTags = [...new Set(tags.map((tag) => tag.trim()))];
    }
    if (proposed.pop !== undefined) {
        if (typeof proposed.pop !== "boolean") throw invalid;
        patch.pop = proposed.pop;
    }
    if (Object.keys(patch).length !== Object.keys(proposed).length) throw invalid;
    if (nextStep !== undefined && (typeof nextStep !== "number" || !Number.isInteger(nextStep) || nextStep < 1 || nextStep > screenProjectSteps.length)) throw invalid;
    const { intent, base, settings, editPrompt, editMode, targetVersion, askFor } = result;
    if (askFor !== undefined && askFor !== "scene" && askFor !== "style" && askFor !== "composition" && askFor !== "lighting") throw invalid;
    if (intent !== undefined && intent !== "answer" && intent !== "suggest" && intent !== "update" && intent !== "generate" && intent !== "refine") throw invalid;
    if (askFor !== undefined && (intent === "generate" || intent === "refine")) throw new Error("助手同时返回了追问和出图指令，本轮未提交图片，草稿未修改。请重新发送。");
    if (base !== undefined && base !== "draft" && base !== "suggestion" && base !== "refinement") throw invalid;
    if (intent === "refine" || base === "refinement" || editPrompt !== undefined || editMode !== undefined || targetVersion !== undefined) {
        if (Object.keys(patch).length || (intent !== "refine" && intent !== "suggest")) throw invalid;
        if (typeof targetVersion !== "string" || !targetVersion.trim()) throw new Error("助手未指定精修底图版本，本轮未提交图片，草稿未修改。请核对「引用精修」的底图后重新发送。");
        if (base === "refinement") {
            if (intent !== "refine" || editPrompt !== undefined || editMode !== undefined) throw invalid;
        } else {
            if (base !== undefined || typeof editPrompt !== "string" || !editPrompt.trim()) throw invalid;
            if (editMode !== undefined && editMode !== "detail" && editMode !== "composition") throw invalid;
        }
    }
    if (settings !== undefined && intent !== "update" && intent !== "generate" && (!isObject(settings) || Object.keys(settings).length)) throw invalid;
    return {
        reply: result.reply.trim(),
        patch,
        intent,
        ...(typeof editPrompt === "string" && { editPrompt: editPrompt.trim(), editMode: editMode ?? "detail" }),
        ...(typeof targetVersion === "string" && { targetVersion: targetVersion.trim() }),
        ...(askFor && { askFor }),
        base,
        ...(settings !== undefined && { settings }),
        ...(typeof result.offerGeneration === "boolean" && { offerGeneration: result.offerGeneration }),
        nextStep: nextStep as ScreenProjectStep | undefined,
    };
}

export async function runScreenAgentTurn(input: ScreenAgentTurnInput, run = runBackendGenerationTask): Promise<ScreenAgentReply> {
    const { signal, model, fields, references = [] } = input;
    signal.throwIfAborted();
    const message = input.message.trim();
    if (!message) throw new Error("请输入创作要求或问题");
    const clientOperationId = input.retry?.clientOperationId ?? nanoid();
    const step = input.retry?.step ?? input.step;
    if (input.retry) {
        // 先按任务 ID 续查。创建响应丢失时先找回原任务，查无记录才按原提交标识重放。
        let taskId = input.retry.taskId;
        let completed: GenerationTask | undefined;
        try {
            if (!taskId) {
                const task = await findGenerationTaskByClientOperation(input.projectId || "", clientOperationId, signal);
                if (task && (task.type !== "canvas_text" || (task.projectId || undefined) !== input.projectId)) throw new Error("对话任务与当前项目不匹配");
                taskId = task?.id;
            }
            if (taskId) completed = await waitForGenerationTask(taskId, { signal });
        } catch (error) {
            if (signal.aborted || isGenerationTaskTerminalError(error)) throw error;
            throw new ScreenAgentPendingError({ clientOperationId, taskId, step }, error);
        }
        signal.throwIfAborted();
        if (completed) return parseScreenAgentReply(parseBackendGenerationResult(completed).text || "");
    }
    if (!model) throw new Error("请选择可用的文本模型");
    const config: AiConfig = { ...input.config, model, textModel: model, taskWorkflowProvider: "model", systemPrompt: "请按裸眼 3D 助手的约定返回 JSON。" };
    const prompt = JSON.stringify({
        message,
        fields: { ...fields, space: screenSceneDescription(fields), finish: undefined },
        step,
        hasStructure: input.hasStructure,
        currentQuestion: input.question,
        skipped: input.skipped,
        suggestion: input.context?.suggestion,
        settings: input.context?.settings,
        version: input.version,
        refinement: input.refinement,
        maskOnly: input.maskOnly,
        hasImage: input.hasImage,
        hasMask: input.hasMask,
        hasSubject: input.hasSubject,
        hasStyleReference: input.hasStyleReference,
        attachments: references.map(({ role, source }) => (source ? source + ":" + role : role)),
        productionStyles: screenProductionStyles,
        typeStyles: screenStyleTags,
    });
    const error = modelCompatibilityError(config, model, screenPromptOptimizationRequirements(references.length)) || modelPromptLengthError(config, model, "text", prompt);
    if (error) throw new Error(error);
    const referenceImages = await prepareScreenTextReferences(references, "屏幕结构图");
    signal.throwIfAborted();
    let task: GenerationTask | undefined;
    let result: BackendGenerationResult;
    // 离开页面会取消本地等待。先记下提交标识，拿到任务 ID 后再切换到按 ID 续查。
    if (!input.retry) input.onReceipt?.({ clientOperationId, step });
    try {
        result = await run({
            projectId: input.projectId,
            clientOperationId,
            onTaskUpdate: (update) => {
                if (!signal.aborted && update.id !== task?.id) input.onReceipt?.({ clientOperationId, step, taskId: update.id });
                task = update;
            },
            mode: "text",
            config,
            prompt,
            // 用户可以在采用前追问某个细节。历史建议保留在助手消息中，不合并进当前草稿。
            textHistory: input.history
                ?.flatMap(({ role, text, proposal, question, incomplete, referenceLabel }) => {
                    if (incomplete) return [];
                    let content = text;
                    if (role === "user" && referenceLabel) content = JSON.stringify({ message: text, referenceLabel });
                    if (role === "assistant" && proposal) content = JSON.stringify({ reply: text, patch: proposal });
                    return question && role === "user"
                        ? [
                              { role: "assistant" as const, content: question },
                              { role, content },
                          ]
                        : [{ role, content }];
                })
                .slice(-12),
            referenceImages,
            streamText: false,
            signal,
            metadata: { source: "irregular-screen-chat" },
        });
    } catch (error) {
        // 创建响应也可能是已完成任务的回执。详情读取失败时仍要沿用它的 ID。
        if (signal.aborted || isGenerationTaskTerminalError(error)) throw error;
        if (!task && error instanceof ApiError && !error.retryable && error.status !== 409) throw error;
        throw new ScreenAgentPendingError({ clientOperationId, taskId: task?.id, step }, error);
    }
    signal.throwIfAborted();
    return parseScreenAgentReply(result.text || "");
}
