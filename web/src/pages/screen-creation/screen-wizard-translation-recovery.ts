import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";
import { assertCurrentUserSession, captureUserSession, scopedLocalStorage } from "@/lib/user-scope";
import { parseBackendGenerationResult, prepareBackendGenerationTask } from "@/services/api/generation-task";
import { createGenerationTask, isGenerationTaskTerminalError, listGenerationTasks, waitForGenerationTask, type GenerationTask } from "@/services/api/task-center";
import type { AiConfig } from "@/stores/use-config-store";
import { translateScreenWizardPrompts, type ScreenWizardPromptTranslation } from "./screen-wizard-prompt-task";

type TranslationCheckpoint = { attempt: number; taskId?: string };

type TranslationRecoveryDependencies = {
    storage: Pick<Storage, "getItem" | "setItem">;
    list: (canvasId: string, signal: AbortSignal) => Promise<GenerationTask[]>;
    wait: typeof waitForGenerationTask;
    create: typeof createGenerationTask;
};

const defaults: TranslationRecoveryDependencies = {
    storage: scopedLocalStorage,
    list: (canvasId, signal) => listGenerationTasks(100, { projectId: canvasId }, undefined, signal),
    wait: waitForGenerationTask,
    create: createGenerationTask,
};

export async function recoverableTranslateScreenWizardPrompts(
    config: AiConfig,
    model: string,
    input: ScreenWizardPromptTranslation,
    { canvasId, draftId }: { canvasId: string; draftId: string },
    signal: AbortSignal,
    dependencies: TranslationRecoveryDependencies = defaults,
): Promise<ScreenWizardPromptTranslation> {
    const session = captureUserSession();
    signal = AbortSignal.any([signal, session.signal]);
    signal.throwIfAborted();
    const inputFields = Object.entries(input).sort();
    const fingerprint = bytesToHex(sha256(new TextEncoder().encode(JSON.stringify([session.scope, canvasId, draftId, model, inputFields]))));
    const key = `screen-prompt-translation:${fingerprint}`;
    const read = (): TranslationCheckpoint | undefined => {
        const stored = dependencies.storage.getItem(key);
        if (stored === null) return undefined;
        const checkpoint: TranslationCheckpoint | null = JSON.parse(stored);
        if (!checkpoint || !Number.isSafeInteger(checkpoint.attempt) || checkpoint.attempt < 0 || (checkpoint.taskId !== undefined && (typeof checkpoint.taskId !== "string" || !checkpoint.taskId.trim()))) {
            throw new Error("翻译任务恢复记录无效");
        }
        return checkpoint;
    };
    const stored = read();
    const checkpoint = stored ?? { attempt: 0 };
    const clientOperationId = `${key}:${checkpoint.attempt}`;
    const save = (next: TranslationCheckpoint) => dependencies.storage.setItem(key, JSON.stringify(next));

    let taskSucceeded = false;
    try {
        return await translateScreenWizardPrompts(config, model, Object.fromEntries(inputFields), signal, async (options) => {
            let accepted: GenerationTask | undefined;
            let taskId = checkpoint.taskId;
            if (!taskId) {
                if (stored) {
                    const tasks = await dependencies.list(canvasId, signal);
                    signal.throwIfAborted();
                    accepted = tasks.find((task) => task.clientOperationId === clientOperationId || task.clientContext?.clientOperationId === clientOperationId);
                }
                if (!accepted) {
                    const request = await prepareBackendGenerationTask({ ...options, projectId: canvasId, clientOperationId });
                    assertCurrentUserSession(session);
                    signal.throwIfAborted();
                    // A lost admission response is replayed with the same backend operation ID.
                    if (!read()) save(checkpoint);
                    accepted = await dependencies.create(request);
                }
                // Keep a late admission response for this draft even after its page has closed.
                assertCurrentUserSession(session);
                taskId = accepted.id;
                if (read()?.attempt === checkpoint.attempt) save({ ...checkpoint, taskId });
            }
            signal.throwIfAborted();
            const completed = await dependencies.wait(taskId, { signal, initialTask: accepted });
            taskSucceeded = true;
            return parseBackendGenerationResult(completed);
        });
    } catch (error) {
        // Network errors and navigation leave the original operation recoverable. Terminal failures or unusable outputs permit an explicit retry.
        if (!signal.aborted && (taskSucceeded || isGenerationTaskTerminalError(error))) {
            assertCurrentUserSession(session);
            if (read()?.attempt === checkpoint.attempt) save({ attempt: checkpoint.attempt + 1 });
        }
        throw error;
    }
}
