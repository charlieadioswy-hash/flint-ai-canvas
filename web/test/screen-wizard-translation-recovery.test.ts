import { expect, mock, test } from "bun:test";
import { recoverableTranslateScreenWizardPrompts } from "../src/pages/screen-creation/screen-wizard-translation-recovery";
import { GenerationTaskTerminalError, type CreateTaskInput, type GenerationTask, type WaitForGenerationTaskOptions } from "../src/services/api/task-center";
import { createModelChannel, defaultConfig, encodeChannelModel } from "../src/stores/use-config-store";

const channel = createModelChannel({ id: "screen-text", baseUrl: "https://provider.example", interfaceType: "chat-completion", models: ["translate"] });
const model = encodeChannelModel(channel.id, "translate");
const config = { ...defaultConfig, channels: [channel] };
const input = { positive: "雕花圆台", negative: "过曝" };
const context = { canvasId: "screen-project", draftId: "main" };

function task(request?: CreateTaskInput, status: GenerationTask["status"] = "queued"): GenerationTask {
    return { id: "original-task", clientOperationId: request?.clientOperationId, projectId: context.canvasId, type: "canvas_text", status, prompt: request?.prompt || "", attempts: 1, createdAt: "", updatedAt: "" };
}

function successfulTask(accepted: GenerationTask, invalid = false): GenerationTask {
    const fields = Object.entries(JSON.parse(accepted.prompt) as Record<string, string[]>);
    const response = Object.fromEntries(fields.map(([key, fragments]) => [key, fragments.map(() => "English")]));
    return { ...accepted, status: "succeeded", resultJson: JSON.stringify({ text: invalid ? "invalid result" : JSON.stringify(response) }) };
}

function fixture({
    create,
    list,
    wait,
    storage,
}: {
    create?: (request: CreateTaskInput) => Promise<GenerationTask>;
    list?: () => Promise<GenerationTask[]>;
    wait?: (id: string, options?: WaitForGenerationTaskOptions) => Promise<GenerationTask>;
    storage?: Pick<Storage, "getItem" | "setItem">;
} = {}) {
    const records = new Map<string, string>();
    const dependencies = {
        storage: storage ?? { getItem: (key: string) => records.get(key) ?? null, setItem: (key: string, value: string) => records.set(key, value) },
        create: mock(create ?? (async (request) => task(request))),
        list: mock(list ?? (async () => [])),
        wait: mock(wait ?? (async (_id, options) => successfulTask(options!.initialTask!))),
    };
    const translate = (signal = new AbortController().signal, fields = input, draftId = context.draftId) => recoverableTranslateScreenWizardPrompts(config, model, fields, { ...context, draftId }, signal, dependencies);
    return { ...dependencies, translate, records };
}

test("resumes the accepted text task after navigation and after success before the draft update", async () => {
    const page = new AbortController();
    let accepted: GenerationTask;
    const recovery = fixture({
        create: async (request) => {
            accepted = task(request);
            page.abort();
            return accepted;
        },
        wait: async (id) => {
            expect(id).toBe(accepted.id);
            return successfulTask(accepted);
        },
    });

    await expect(recovery.translate(page.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(recovery.wait).not.toHaveBeenCalled();
    await expect(recovery.translate()).resolves.toEqual({ positive: "English", negative: "English" });
    await expect(recovery.translate()).resolves.toEqual({ positive: "English", negative: "English" });
    expect(recovery.create).toHaveBeenCalledTimes(1);
    expect(recovery.list).not.toHaveBeenCalled();
});

test("finds an accepted task after its submission response was lost", async () => {
    let accepted: GenerationTask;
    const recovery = fixture({
        create: async (request) => {
            accepted = task(request);
            throw new Error("连接中断");
        },
        list: async () => [accepted],
    });

    await expect(recovery.translate()).rejects.toThrow("连接中断");
    await expect(recovery.translate()).resolves.toEqual({ positive: "English", negative: "English" });
    expect(recovery.create).toHaveBeenCalledTimes(1);
    expect(recovery.wait.mock.calls[0]?.[1]?.initialTask).toBe(accepted!);
});

test("replays the same request and operation ID when the task has not appeared in the list", async () => {
    let calls = 0;
    const recovery = fixture({
        create: async (request) => {
            if (++calls === 1) throw new Error("连接中断");
            return task(request);
        },
    });

    await expect(recovery.translate()).rejects.toThrow("连接中断");
    await recovery.translate(undefined, { negative: input.negative, positive: input.positive });
    expect(recovery.create.mock.calls[1]?.[0]).toEqual(recovery.create.mock.calls[0]?.[0]);
    expect(recovery.create.mock.calls[0]?.[0]).toMatchObject({ projectId: context.canvasId, type: "canvas_text", input: { metadata: { source: "irregular-screen-prompt-translate" } } });
});

test("keeps a task through polling failures and only changes its operation ID after definitive failure or invalid output", async () => {
    let waits = 0;
    const recovery = fixture({
        wait: async (_id, options) => {
            switch (++waits) {
                case 1:
                    throw new Error("状态暂时无法读取");
                case 2:
                    throw new GenerationTaskTerminalError("模型运行失败", task(undefined, "failed"));
                case 3:
                    return successfulTask(options!.initialTask!, true);
                default:
                    return successfulTask(options!.initialTask!);
            }
        },
    });

    await expect(recovery.translate()).rejects.toThrow("状态暂时无法读取");
    await expect(recovery.translate()).rejects.toThrow("模型运行失败");
    expect(recovery.create).toHaveBeenCalledTimes(1);
    await expect(recovery.translate()).rejects.toThrow("结果格式无效");
    await expect(recovery.translate()).resolves.toEqual({ positive: "English", negative: "English" });
    expect(new Set(recovery.create.mock.calls.map(([request]) => request.clientOperationId)).size).toBe(3);
});

test("a distinct draft or input starts a distinct operation", async () => {
    const recovery = fixture();

    await recovery.translate();
    await recovery.translate(undefined, input, "from-image-version");
    await recovery.translate(undefined, { ...input, positive: "木雕舞者" });

    expect(new Set(recovery.create.mock.calls.map(([request]) => request.clientOperationId)).size).toBe(3);
});

test("requires a valid, writable recovery record before admitting a new operation", async () => {
    const corrupt = fixture({ storage: { getItem: () => '{"attempt":-1}', setItem: () => {} } });
    const unavailable = fixture({
        storage: {
            getItem: () => null,
            setItem: () => {
                throw new Error("本地存储不可写");
            },
        },
    });

    await expect(corrupt.translate()).rejects.toThrow("翻译任务恢复记录无效");
    await expect(unavailable.translate()).rejects.toThrow("本地存储不可写");
    expect(corrupt.create).not.toHaveBeenCalled();
    expect(unavailable.create).not.toHaveBeenCalled();
});
