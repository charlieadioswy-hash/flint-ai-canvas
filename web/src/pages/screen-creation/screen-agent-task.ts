import { nanoid } from "nanoid";
import { screenProductionStyles, screenSceneDescription, screenStyleTags, type ScreenWizardFields } from "@/lib/canvas/irregular-screen-fields";
import { screenProjectSteps, type ScreenProjectStep } from "@/lib/canvas/irregular-screen-workflow";
import { modelCompatibilityError, modelPromptLengthError } from "@/lib/model-selection";
import { parseBackendGenerationResult, runBackendGenerationTask, type BackendGenerationResult } from "@/services/api/generation-task";
import { ApiError } from "@/services/api/request";
import { findGenerationTaskByClientOperation, isGenerationTaskTerminalError, waitForGenerationTask, type GenerationTask } from "@/services/api/task-center";
import type { AiConfig } from "@/stores/use-config-store";
import { prepareScreenTextReferences, screenPromptOptimizationRequirements, type ScreenPromptReference } from "./screen-wizard-prompt-task";

export type ScreenAgentMessage = { role: "user" | "assistant"; text: string; proposal?: Partial<ScreenWizardFields> };
export type ScreenAgentReply = { reply: string; patch: Partial<ScreenWizardFields>; nextStep?: ScreenProjectStep };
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
    message: string;
    history?: readonly ScreenAgentMessage[];
    fields: ScreenWizardFields;
    step: number;
    hasStructure: boolean;
    hasImage: boolean;
    hasMask?: boolean;
    hasSubject?: boolean;
    hasStyleReference?: boolean;
    references?: readonly ScreenPromptReference[];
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
    if (!isObject(result) || typeof result.reply !== "string" || !result.reply.trim() || !isObject(result.patch)) throw invalid;
    const { patch: proposed, nextStep } = result;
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
    return { reply: result.reply.trim(), patch, nextStep: nextStep as ScreenProjectStep | undefined };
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
        hasImage: input.hasImage,
        hasMask: input.hasMask,
        hasSubject: input.hasSubject,
        hasStyleReference: input.hasStyleReference,
        attachments: references.map(({ role }) => role),
        productionStyles: screenProductionStyles,
        typeStyles: screenStyleTags,
    });
    const error = modelCompatibilityError(config, model, screenPromptOptimizationRequirements(references.length)) || modelPromptLengthError(config, model, "text", prompt);
    if (error) throw new Error(error);
    const referenceImages = await prepareScreenTextReferences(references, "屏幕结构图");
    signal.throwIfAborted();
    let task: GenerationTask | undefined;
    let result: BackendGenerationResult;
    try {
        result = await run({
            projectId: input.projectId,
            clientOperationId,
            onTaskUpdate: (update) => {
                task = update;
            },
            mode: "text",
            config,
            prompt,
            // 用户可以在采用前追问某个细节。历史建议保留在助手消息中，不合并进当前草稿。
            textHistory: input.history?.map(({ role, text, proposal }) => ({ role, content: role === "assistant" && proposal ? JSON.stringify({ reply: text, patch: proposal }) : text })),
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
