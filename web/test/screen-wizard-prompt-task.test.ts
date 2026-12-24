import { expect, mock, spyOn, test } from "bun:test";
import { AxiosError } from "axios";
import { emptyScreenWizardFields } from "../src/lib/canvas/irregular-screen-fields";
import { screenChatImages } from "../src/pages/screen-creation/screen-agent-action";
import { runScreenAgentTurn, ScreenAgentPendingError, type ScreenAgentTurnInput } from "../src/pages/screen-creation/screen-agent-task";
import { ScreenPromptTooLongError } from "../src/pages/screen-creation/screen-wizard-prompt-optimization";
import { optimizeScreenWizardPrompts, screenPromptOptimizationChoices, screenPromptOptimizationModel, type ScreenPromptReference } from "../src/pages/screen-creation/screen-wizard-prompt-task";
import { runBackendGenerationTask } from "../src/services/api/generation-task";
import { ApiError, apiClient } from "../src/services/api/request";
import * as taskCenter from "../src/services/api/task-center";
import type { CreateTaskInput, GenerationTask } from "../src/services/api/task-center";
import { createModelChannel, defaultConfig, encodeChannelModel } from "../src/stores/use-config-store";

const channel = createModelChannel({
    id: "text-channel",
    scope: "system",
    name: "System text models",
    baseUrl: "https://provider.example",
    apiKey: "system",
    interfaceType: "chat-completion",
    models: ["screen-plain", "screen-vision", "screen-vision-pair"],
    modelCosts: ["screen-plain", "screen-vision", "screen-vision-pair"].map((model, index) => ({
        model,
        capability: "text",
        protocol: "chat-completion",
        billingMode: "token",
        inputTokenPriceMicrocredits: 0,
        outputTokenPriceMicrocredits: 0,
        cachedTokenPriceMicrocredits: 0,
        capabilityConfig: {
            version: 1,
            text: {
                contextWindowTokens: 32768,
                maxOutputTokens: 4096,
                references: { promptMaxChars: 32768, maxImages: index, maxImageBytes: 1024 * 1024, maxVideos: 0, maxVideoBytes: 0 },
            },
        },
    })),
});
const plain = encodeChannelModel(channel.id, "screen-plain");
const vision = encodeChannelModel(channel.id, "screen-vision");
const visionPair = encodeChannelModel(channel.id, "screen-vision-pair");
const config = { ...defaultConfig, channels: [channel], textModel: plain };

const chat: ScreenAgentTurnInput = {
    config,
    projectId: "screen-project",
    model: plain,
    fields: { ...emptyScreenWizardFields(), scene: "海洋馆" },
    step: 3,
    hasStructure: true,
    hasImage: false,
    message: "用这两张参考图补充主体和卡通风格",
    history: [{ role: "assistant", text: "建议采用明亮的背景。", proposal: { lighting: "午后日光" } }],
    signal: new AbortController().signal,
};

test("裸眼 3D 助手沿用文本任务和当前草稿，附件顺序与用途一致，仅返回待采用的修改", async () => {
    const references = (["subject", "style"] as const).map((role) => ({ role, prepare: async () => ({ storageKey: "resource:" + role, url: "", width: 960, height: 720 }) }));
    const patch = { productionStyle: "3D卡通", styleTags: ["动物", " 海底 ", "动物"], action: "腾跃", subject: "海豚", atmosphere: "欢乐", pop: true };
    const text = "```json\n" + JSON.stringify({ reply: "建议海豚跃出内框。", patch, nextStep: 4 }) + "\n```";
    const task: GenerationTask = { id: "text-task", type: "canvas_text", status: "queued", prompt: "", attempts: 1, createdAt: "", updatedAt: "" };
    const result = await runScreenAgentTurn({ ...chat, model: visionPair, references, question: "希望采用哪种制作风格？", maskOnly: true }, (options) =>
        runBackendGenerationTask(options, {
            createId: () => "other-id",
            createTask: async (request) => {
                expect(request).toMatchObject({
                    type: "canvas_text",
                    projectId: chat.projectId,
                    clientOperationId: expect.stringMatching(/^[a-zA-Z0-9_-]+$/),
                    model: visionPair,
                    input: {
                        metadata: { source: "irregular-screen-chat" },
                        referenceImages: [{ storageKey: "resource:subject" }, { storageKey: "resource:style" }],
                        textHistory: [{ role: "assistant", content: JSON.stringify({ reply: "建议采用明亮的背景。", patch: { lighting: "午后日光" } }) }],
                    },
                });
                expect(JSON.parse(request.prompt)).toMatchObject({ fields: { scene: "海洋馆", lighting: "" }, step: 3, currentQuestion: "希望采用哪种制作风格？", maskOnly: true, message: chat.message, attachments: ["subject", "style"], hasImage: false });
                return task;
            },
            waitTask: async () => ({ ...task, status: "succeeded", resultJson: JSON.stringify({ text }) }),
        }),
    );
    expect(result).toEqual({ reply: "建议海豚跃出内框。", patch: { productionStyle: "3D卡通", styleTags: ["动物", "海底"], action: "腾跃", subject: "海豚", atmosphere: "欢乐", pop: true }, nextStep: 4 });
    expect(chat.fields.subject).toBe("");
});

const agentTask: GenerationTask = { id: "agent-text", projectId: chat.projectId, type: "canvas_text", status: "running", prompt: "", attempts: 1, createdAt: "", updatedAt: "" };
const agentReply = { reply: "已收到", patch: {} };
const agentResult: GenerationTask = { ...agentTask, status: "succeeded", resultJson: JSON.stringify({ text: JSON.stringify(agentReply) }) };

async function pendingReceipt(turn: Promise<unknown>) {
    try {
        await turn;
    } catch (error) {
        if (error instanceof ScreenAgentPendingError) return error.receipt;
        throw error;
    }
    throw new Error("预期任务状态未确认");
}

test("Agent 轮询断网后按任务 ID 读取，不重发、不重新准备参考图", async () => {
    const onReceipt = mock();
    const createTask = mock(async (_request: CreateTaskInput) => agentTask);
    const prepare = mock(async () => ({ storageKey: "resource:uv", url: "", width: 960, height: 720 }));
    const input = { ...chat, model: vision, references: [{ role: "structure" as const, prepare }], onReceipt };
    const retry = await pendingReceipt(
        runScreenAgentTurn(input, (options) =>
            runBackendGenerationTask(options, {
                createTask,
                createId: () => "unused",
                waitTask: async () => {
                    throw new Error("轮询断网");
                },
            }),
        ),
    );
    expect(retry.taskId).toBe(agentTask.id);
    expect(onReceipt.mock.calls.map(([receipt]) => receipt)).toEqual([{ clientOperationId: retry.clientOperationId, step: chat.step }, retry]);
    expect(retry.clientOperationId).toBeTruthy();
    expect(createTask.mock.calls[0][0].clientOperationId).toBe(retry.clientOperationId);
    const wait = spyOn(taskCenter, "waitForGenerationTask").mockRejectedValueOnce(new Error("再次断网")).mockResolvedValue(agentResult);
    const run = mock(async () => {
        throw new Error("不应重发");
    });
    try {
        const next = await pendingReceipt(runScreenAgentTurn({ ...input, retry }, run));
        expect(next).toEqual(retry);
        expect(await runScreenAgentTurn({ ...input, retry: next }, run)).toEqual(agentReply);
        expect(wait).toHaveBeenCalledWith(agentTask.id, { signal: chat.signal });
        expect(prepare).toHaveBeenCalledTimes(1);
        expect(run).not.toHaveBeenCalled();
        expect(createTask).toHaveBeenCalledTimes(1);
    } finally {
        wait.mockRestore();
    }
});

test("重放收到已完成的回执后断网，仍可按同一任务读取详情", async () => {
    const receipt = await pendingReceipt(
        runScreenAgentTurn(chat, async (options) => {
            options.onTaskUpdate?.(agentResult);
            throw new ApiError("读取详情失败", { status: 503 });
        }),
    );
    expect(receipt.taskId).toBe(agentResult.id);
    const wait = spyOn(taskCenter, "waitForGenerationTask").mockResolvedValueOnce(agentResult);
    try {
        expect(await runScreenAgentTurn({ ...chat, retry: receipt })).toEqual(agentReply);
    } finally {
        wait.mockRestore();
    }
});

test("Agent 丢失创建响应时先查原任务，查询中断不重发，确实未创建才按相同标识与步骤重放", async () => {
    const initial = mock(async (_options: Parameters<typeof runBackendGenerationTask>[0]) => {
        throw new Error("响应丢失");
    });
    const retry = await pendingReceipt(runScreenAgentTurn(chat, initial));
    const submitted = initial.mock.calls[0][0];
    expect(retry.clientOperationId).toBe(submitted.clientOperationId!);
    const find = spyOn(taskCenter, "findGenerationTaskByClientOperation")
        .mockRejectedValueOnce(new Error("网络中断"))
        .mockResolvedValueOnce({ ...agentTask, clientOperationId: retry.clientOperationId })
        .mockResolvedValue(undefined);
    const wait = spyOn(taskCenter, "waitForGenerationTask").mockResolvedValue(agentResult);
    const run = mock(async (_options: Parameters<typeof runBackendGenerationTask>[0]) => ({ text: JSON.stringify(agentReply) }));
    try {
        const input = { ...chat, retry, step: 4 };
        expect(await pendingReceipt(runScreenAgentTurn(input, run))).toEqual(retry);
        expect(await runScreenAgentTurn(input, run)).toEqual(agentReply);
        expect(find).toHaveBeenCalledWith(chat.projectId, retry.clientOperationId, chat.signal);
        expect(run).not.toHaveBeenCalled();
        await runScreenAgentTurn(input, run);
        expect(run.mock.calls[0][0]).toMatchObject({ clientOperationId: retry.clientOperationId, prompt: submitted.prompt });
        await runScreenAgentTurn(chat, run);
        expect(run.mock.calls[1][0].clientOperationId).not.toBe(retry.clientOperationId);
    } finally {
        find.mockRestore();
        wait.mockRestore();
    }
});

test("Agent 查询后原请求才入库，重放遇到 409 仍按原标识找回任务", async () => {
    const originalAdapter = apiClient.defaults.adapter;
    const wait = spyOn(taskCenter, "waitForGenerationTask").mockResolvedValue(agentResult);
    const submissions: string[] = [];
    apiClient.defaults.adapter = async (request) => {
        expect(request.url).toBe("/tasks");
        if (request.method === "post") {
            submissions.push(JSON.parse(request.data).clientOperationId);
            if (submissions.length === 1) throw new AxiosError("响应丢失", AxiosError.ERR_NETWORK, request);
            throw new AxiosError("提交冲突", AxiosError.ERR_BAD_REQUEST, request, undefined, {
                config: request,
                status: 409,
                statusText: "Conflict",
                headers: {},
                data: { code: 409, reason: "conflict", msg: "同一任务提交标识的内容不同，请重新提交" },
            });
        }
        expect(request.params).toMatchObject({ projectId: chat.projectId, clientOperationId: submissions[0] });
        const tasks = submissions.length === 1 ? [] : [{ ...agentTask, clientOperationId: submissions[0] }];
        return { config: request, status: 200, statusText: "OK", headers: {}, data: { code: 0, data: tasks } };
    };
    try {
        const initial = await pendingReceipt(runScreenAgentTurn(chat));
        const retry = await pendingReceipt(runScreenAgentTurn({ ...chat, retry: initial }));
        expect(retry).toEqual(initial);
        expect(await runScreenAgentTurn({ ...chat, retry })).toEqual(agentReply);
        expect(submissions).toEqual([initial.clientOperationId, initial.clientOperationId]);
        expect(wait).toHaveBeenCalledWith(agentTask.id, { signal: chat.signal });
    } finally {
        apiClient.defaults.adapter = originalAdapter;
        wait.mockRestore();
    }
});

test("已失败或回复无效的 Agent 任务不再要求续查", async () => {
    const retry = { clientOperationId: "test-op", taskId: agentTask.id, step: 3 };
    const failed = new taskCenter.GenerationTaskTerminalError("已失败", { ...agentTask, status: "failed" });
    const wait = spyOn(taskCenter, "waitForGenerationTask")
        .mockRejectedValueOnce(failed)
        .mockResolvedValueOnce({ ...agentResult, resultJson: JSON.stringify({ text: "bad json" }) });
    try {
        await expect(runScreenAgentTurn({ ...chat, retry })).rejects.toBe(failed);
        await expect(runScreenAgentTurn({ ...chat, retry })).rejects.toThrow("草稿未修改");
    } finally {
        wait.mockRestore();
    }
});

test("咨询蒙版匹配度时仅返回 reply 也能展示，续读不再请求模型，历史包含对应的逐项提问", async () => {
    const reply = "对照线稿，建议在折角附近留出余量。\n要我修改构图吗？";
    const text = JSON.stringify({ reply });
    const history = [
        { role: "user" as const, question: "希望采用哪种制作风格？", text: "3D卡通" },
        { role: "user" as const, text: "未成功的输入", incomplete: true as const },
    ];
    const run = mock(async () => ({ text }));
    const expected = { reply, patch: {} };
    expect(await runScreenAgentTurn({ ...chat, history, message: "帮我检查和蒙版的匹配程度" }, run)).toEqual(expected);
    expect(run).toHaveBeenCalledWith(
        expect.objectContaining({
            textHistory: [
                { role: "assistant", content: history[0].question },
                { role: "user", content: "3D卡通" },
            ],
        }),
    );
    const wait = spyOn(taskCenter, "waitForGenerationTask").mockResolvedValueOnce({ ...agentTask, status: "succeeded", resultJson: JSON.stringify({ text }) });
    try {
        expect(await runScreenAgentTurn({ ...chat, retry: { clientOperationId: "existing", taskId: agentTask.id, step: 4 } }, run)).toEqual(expected);
        expect(run).toHaveBeenCalledTimes(1);
    } finally {
        wait.mockRestore();
    }
});

test.each(["V01", "V02 · 精修 1"])("追问历史引用时把版本 %s 连同用户原话发给模型，不改变本轮底图", async (referenceLabel) => {
    const history = [
        { role: "user" as const, referenceLabel, text: "这张光线如何？" },
        { role: "assistant" as const, text: "略暗。" },
        { role: "user" as const, referenceLabel: "V03", text: "中断的消息", incomplete: true as const },
    ];
    await runScreenAgentTurn({ ...chat, history, version: "V04", message: "调亮刚才问的那张" }, async (request) => {
        expect(JSON.parse(request.prompt).version).toBe("V04");
        expect(request.textHistory).toEqual([
            { role: "user", content: JSON.stringify({ message: history[0].text, referenceLabel }) },
            { role: "assistant", content: "略暗。" },
        ]);
        return { text: JSON.stringify({ intent: "answer", reply: "请重新引用对应版本。" }) };
    });
});

test("改图对话优先看到成图和结构，保留主体参考名额，不把成图用作生图输入", async () => {
    const structure = { role: "structure" as const, image: { storageKey: "resource:line", url: "", width: 960, height: 720 } };
    const mask = { ...structure.image, storageKey: "resource:mask" };
    const result = { ...structure.image, storageKey: "resource:v02", id: "second", bytes: 500 };
    const images = (maxImages: number, maxImageBytes = 1024) => screenChatImages([structure], result, mask, { maxImages, maxImageBytes });
    expect(images(3).map((item) => item.role)).toEqual(["result", "structure", "mask"]);
    expect(images(1).map((item) => item.role)).toEqual(["result"]);
    expect(images(1, 200).map((item) => item.role)).toEqual(["structure"]);
    expect(images(2, 200).map((item) => item.role)).toEqual(["structure", "mask"]);
    expect(screenChatImages([structure], undefined, mask, { maxImages: 1, maxImageBytes: 1024 }).map((item) => item.role)).toEqual(["structure"]);
    expect(screenChatImages([structure], undefined, { ...mask, bytes: 1025 }, { maxImages: 2, maxImageBytes: 1024 }).map((item) => item.role)).toEqual(["structure"]);
    expect(screenChatImages([{ ...structure, role: "subject" }], result, mask, { maxImages: 1, maxImageBytes: 1024 }).map((item) => item.role)).toEqual(["subject"]);
    const references = images(2).map(({ role, image }) => ({ role, prepare: async () => image }));
    const response = { intent: "generate", base: "suggestion", reply: "按当前建议生成。", settings: { steps: 26 } };
    const run = mock(async (options: Parameters<typeof runBackendGenerationTask>[0]) => {
        expect(options.mode).toBe("text");
        expect(JSON.parse(options.prompt)).toMatchObject({ version: "V02", attachments: ["result", "structure"] });
        expect(options.referenceImages?.map((item) => item.storageKey)).toEqual(["resource:v02", "resource:line"]);
        return { text: JSON.stringify(response) };
    });
    expect(await runScreenAgentTurn({ ...chat, model: visionPair, references, version: "V02", hasImage: true }, run)).toMatchObject(response);
});

test("追问和付费动作互斥，初次提交与续读都拒绝冲突响应", async () => {
    for (const action of [{ intent: "generate" }, { intent: "refine", targetVersion: "V01", editPrompt: "改变光影" }, { intent: "refine", targetVersion: "V01", base: "refinement" }]) {
        const text = JSON.stringify({ ...action, askFor: "lighting", reply: "需要什么光线？", patch: {} });
        await expect(runScreenAgentTurn(chat, async () => ({ text }))).rejects.toThrow("追问和出图指令");
        const wait = spyOn(taskCenter, "waitForGenerationTask").mockResolvedValueOnce({ ...agentResult, resultJson: JSON.stringify({ text }) });
        try {
            await expect(runScreenAgentTurn({ ...chat, retry: { clientOperationId: "existing", taskId: agentTask.id, step: 4 } })).rejects.toThrow("追问和出图指令");
        } finally {
            wait.mockRestore();
        }
    }
});

test("精修识别绑定底图，禁止同时覆盖草稿、切换其他模型或混用生成指令", async () => {
    const refinement = { referenced: true, prompt: "保留楼梯" };
    const reply = { intent: "refine", targetVersion: "V01", reply: "微调光影。", editMode: "detail", editPrompt: "保留楼梯，水面提亮", patch: {} };
    const response = await runScreenAgentTurn({ ...chat, version: "V01", hasImage: true, refinement }, async (options) => {
        expect(JSON.parse(options.prompt)).toMatchObject({ version: "V01", refinement });
        return { text: JSON.stringify(reply) };
    });
    expect(response).toMatchObject(reply);
    for (const invalid of [
        { editPrompt: "" },
        { editMode: "free" },
        { intent: "generate" },
        { settings: { refinementModel: "edit" } },
        { patch: { lighting: "冷光" } },
        { base: "draft" },
        { base: "refinement" },
        { targetVersion: undefined },
        { intent: "suggest", targetVersion: undefined },
        { targetVersion: 1 },
        { targetVersion: " " },
    ]) {
        await expect(runScreenAgentTurn(chat, async () => ({ text: JSON.stringify({ ...reply, ...invalid }) }))).rejects.toThrow("草稿未修改");
    }
});

test("模型确认复用精修方案时不接受额外修改或基础生成", async () => {
    const result = { intent: "refine", base: "refinement", targetVersion: "V01 · 精修 1", reply: "沿用这版方案。", patch: {} };
    const run = (extra = {}) => runScreenAgentTurn(chat, async () => ({ text: JSON.stringify({ ...result, ...extra }) }));
    expect(await run()).toMatchObject(result);
    for (const invalid of [{ targetVersion: undefined }, { editPrompt: "改写" }, { editMode: "composition" }, { intent: "suggest" }, { intent: "generate" }, { intent: "answer" }, { settings: { steps: 25 } }]) {
        await expect(run(invalid)).rejects.toThrow("草稿未修改");
    }
});

test("对话区分原版和当前草稿，重复的素材只发送一次，名额不足时保留原版结构", async () => {
    const image = { storageKey: "resource:line", url: "", width: 960, height: 720 };
    const original = { role: "structure" as const, image };
    const result = { ...image, id: "v1", storageKey: "resource:result" };
    for (const shared of [true, false]) {
        const structure = shared ? original : { ...original, image: { ...image, storageKey: "resource:new" } };
        const images = screenChatImages([structure], result, null, { maxImages: 2, maxImageBytes: 1024 }, [original]);
        expect(images.map(({ image }) => image.storageKey)).toEqual(["resource:result", "resource:line"]);
        const references = images.map(({ role, source, image }) => ({ role, source, prepare: async () => image }));
        await runScreenAgentTurn({ ...chat, model: visionPair, references, skipped: ["lighting"] }, async (options) => {
            expect(JSON.parse(options.prompt)).toMatchObject({ attachments: ["result", shared ? "shared:structure" : "original:structure"], skipped: ["lighting"] });
            return { text: JSON.stringify({ reply: "可以。", intent: "answer" }) };
        });
    }
    expect(screenChatImages([original], result, null, { maxImages: 3, maxImageBytes: 1024 }, [original])).toHaveLength(2);
});

test("生图建议只采纳布尔值，缺少修改字段或建议格式不规范时仍保留回答", async () => {
    const reply = "可以沿用当前草稿。";
    for (const offerGeneration of [true, false, "true", null]) {
        const result = await runScreenAgentTurn(chat, async () => ({ text: JSON.stringify({ reply, offerGeneration }) }));
        expect(result.reply).toBe(reply);
        expect(result.patch).toEqual({});
        expect(result.offerGeneration).toBe(typeof offerGeneration === "boolean" ? offerGeneration : undefined);
    }
});

test("裸眼 3D 问答可以不修改草稿，拒绝越权字段、多选制作风格、格式错误和过期回答", async () => {
    const answer = { reply: "上传结构图后可以检查折角。", patch: {} };
    await expect(runScreenAgentTurn({ ...chat, hasStructure: false }, async () => ({ text: JSON.stringify(answer) }))).resolves.toMatchObject(answer);
    for (const invalid of [
        { intent: "execute" },
        { askFor: "generate" },
        { intent: "answer", settings: { seed: 13 } },
        { base: "deleted-version" },
        { nextStep: 7 },
        { patch: null },
        { patch: [] },
        { patch: { manualPrompt: false } },
        { patch: { pop: "false" } },
        { patch: { productionStyle: ["3D卡通", "真人写实"] } },
        { patch: { styleTags: ["真人写实"] } },
        { patch: { scene: null } },
    ]) {
        await expect(runScreenAgentTurn(chat, async () => ({ text: JSON.stringify({ ...answer, ...invalid }) }))).rejects.toThrow("草稿未修改");
    }
    const controller = new AbortController();
    await expect(
        runScreenAgentTurn({ ...chat, signal: controller.signal }, async () => {
            controller.abort(new Error("已切换草稿"));
            return { text: JSON.stringify(answer) };
        }),
    ).rejects.toThrow("已切换草稿");
});

test("裸眼 3D 对话发现模型不能看图时不上传、不发任务", async () => {
    const prepare = mock(async () => ({ storageKey: "resource:screen", url: "", width: 960, height: 720 }));
    const run = mock(async () => ({ text: "" }));
    await expect(runScreenAgentTurn({ ...chat, references: [{ role: "structure", prepare }] }, run)).rejects.toThrow("最多支持 0 张参考图");
    expect(prepare).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
});

test("prefers a text model that can inspect the structure and falls back to text-only inputs", () => {
    expect(screenPromptOptimizationModel(config, ["structure"])).toMatchObject({ model: vision, referenceRoles: ["structure"] });
    expect(screenPromptOptimizationModel(config, [])).toMatchObject({ model: plain, referenceRoles: [] });
    const textOnly = { ...config, channels: [{ ...channel, models: ["screen-plain"] }] };
    expect(screenPromptOptimizationModel(textOnly, ["structure"])).toMatchObject({ model: plain, referenceRoles: [] });
    expect(screenPromptOptimizationModel({ ...config, channels: [] }, ["structure"])).toBeUndefined();
});

test("requires the subject photo and uses both references when the model supports them", () => {
    const roles = ["subject", "structure"] as const;
    const choose = (maxImages: number) => screenPromptOptimizationModel({ ...config, textModel: vision, channels: [{ ...channel, models: channel.models.slice(0, maxImages + 1) }] }, roles);
    expect(choose(2)).toMatchObject({ model: visionPair, referenceRoles: ["structure", "subject"] });
    expect(choose(1)).toMatchObject({ model: vision, referenceRoles: ["subject"] });
    expect(choose(0)).toBeUndefined();
});

test("keeps the explicitly chosen text model and adapts attachments to its visual capacity", () => {
    const roles = ["structure", "subject"] as const;
    expect(screenPromptOptimizationModel(config, roles)).toEqual({ model: visionPair, referenceRoles: ["structure", "subject"] });
    expect(screenPromptOptimizationModel(config, roles, plain)).toBeUndefined();
    expect(screenPromptOptimizationModel(config, ["structure"], plain)).toEqual({ model: plain, referenceRoles: [] });
    expect(screenPromptOptimizationModel(config, roles, vision)).toEqual({ model: vision, referenceRoles: ["subject"] });
});

test("lists ready text models for optimization choices", () => {
    const unready = { ...channel, id: "unready-channel", apiKey: "" };
    const images = createModelChannel({ id: "image-channel", scope: "system", baseUrl: "https://provider.example", apiKey: "system", interfaceType: "openai-image", models: ["gpt-image-2"] });
    expect(new Set(screenPromptOptimizationChoices({ ...config, channels: [channel, unready, images] }))).toEqual(new Set([plain, vision, visionPair]));
    expect(screenPromptOptimizationChoices({ ...config, channels: [unready, images] })).toEqual([]);
});

test("requires a new selection when the chosen text model leaves the catalog", () => {
    const available = { ...config, channels: [{ ...channel, models: channel.models.filter((model) => model !== "screen-plain") }] };
    expect(screenPromptOptimizationModel(available, ["structure"], plain)).toBeUndefined();
    expect(screenPromptOptimizationModel(available, ["structure"], vision)?.model).toBe(vision);
});

test("submits the optimizer as a backend text task with the existing screen image resource", async () => {
    let submitted: CreateTaskInput | undefined;
    const response = { positive: "Two carved wooden dancers at the center of the raised pedestal.", negative: "Blur, watermarks." };
    const completed: GenerationTask = { id: "text-task", type: "canvas_text", status: "succeeded", prompt: "", attempts: 1, createdAt: "", updatedAt: "", resultJson: JSON.stringify({ text: JSON.stringify(response) }) };
    const signal = new AbortController().signal;
    const result = await optimizeScreenWizardPrompts(
        config,
        vision,
        { positive: "圆台中央双人木雕\nWood grain", negative: "模糊", structure: "mask", geometry: { width: 1280, height: 720, hasMask: true } },
        [{ role: "structure", prepare: async () => ({ storageKey: "resource:screen-mask", url: "", name: "屏幕蒙版", mimeType: "image/png", width: 1280, height: 720 }) }],
        signal,
        (options) =>
            runBackendGenerationTask(options, {
                createId: () => "optimizer-operation",
                createTask: async (input) => {
                    submitted = input;
                    return { ...completed, status: "queued" };
                },
                waitTask: async (_id, options) => {
                    expect(options?.signal).toBe(signal);
                    return completed;
                },
            }),
    );

    expect(submitted).toMatchObject({
        type: "canvas_text",
        model: vision,
        input: {
            textOptions: { stream: false },
            referenceImages: [{ storageKey: "resource:screen-mask" }],
            metadata: { source: "irregular-screen-prompt-optimize" },
        },
    });
    expect(submitted?.prompt).toContain("The mask defines the physical display silhouette");
    expect(submitted?.prompt).toContain("Wood grain");
    expect(result).toEqual(response);
});

test("attaches the line drawing and subject with distinct roles and readable fallback names", async () => {
    const references = (["subject", "structure"] as const).map((role): ScreenPromptReference => ({ role, prepare: async () => ({ storageKey: "resource:" + role, url: "", width: 1280, height: 720 }) }));
    const positive = "两位浅色木雕舞者在圆台上相拥，圆台前沿遮住中央折角。";
    const result = await optimizeScreenWizardPrompts(config, visionPair, { positive: "一对木雕舞者在圆台上", negative: "", structure: "uv", supportsNegative: false }, references, new AbortController().signal, async (options) => {
        expect(options.mode).toBe("text");
        expect(options.referenceImages?.map(({ storageKey }) => storageKey)).toEqual(["resource:structure", "resource:subject"]);
        expect(options.referenceImages?.map(({ name }) => name)).toEqual(["屏幕线稿图", "主体参考"]);
        expect(options.prompt).toContain("Image 1 is the UV projection guide");
        expect(options.prompt).toContain("Image 2 is the subject reference for this text step only");
        expect(options.prompt).toContain("Use self-contained Simplified Chinese prose");
        return { text: JSON.stringify({ positive, negative: "" }) };
    });
    expect(result).toEqual({ positive, negative: "" });
});

test("手动优化一次取得中英文，超长时只精简英文，保留中文稿", async () => {
    const input = { positive: "木雕", negative: "模糊", structure: "uv", purpose: "edit" } as const;
    const first = { positive: "a".repeat(2001), negative: "blur", positiveZh: "圆台上的双人木雕", negativeZh: "模糊" };
    const run = mock<typeof runBackendGenerationTask>()
        .mockResolvedValueOnce({ text: JSON.stringify(first) })
        .mockResolvedValueOnce({ text: JSON.stringify({ positive: "Two carved figures on a pedestal.", negative: "" }) });
    const result = await optimizeScreenWizardPrompts(config, plain, input, [], new AbortController().signal, run);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0][0].prompt).toContain("positiveZh");
    expect(run.mock.calls[1][0].prompt).not.toContain(first.positiveZh);
    expect(result).toEqual({ positive: "Two carved figures on a pedestal.", negative: "blur", draft: { positive: first.positiveZh, negative: first.negativeZh } });
    await expect(optimizeScreenWizardPrompts(config, plain, input, [], new AbortController().signal, async () => ({ text: '{"positive":"Figures","negative":"blur"}' }))).rejects.toThrow("中文稿");
});

test("手改中文后只翻译当前正负向文字，不上传参考图或重新编排场景", async () => {
    const input = { positive: "一只灰熊", negative: "模糊", structuredPositive: "两只熊", structure: "uv", purpose: "translate" } as const;
    const prepare = mock(async () => ({ storageKey: "resource:subject", url: "", width: 1280, height: 720 }));
    const result = await optimizeScreenWizardPrompts(config, plain, input, [{ role: "subject", prepare }], new AbortController().signal, async (options) => {
        expect(options.metadata?.source).toBe("irregular-screen-prompt-translate");
        expect(options.referenceImages).toEqual([]);
        expect(options.prompt).toContain(input.positive);
        expect(options.prompt).not.toContain(input.structuredPositive);
        return { text: '{"positive":"One grizzly bear.","negative":"blur"}' };
    });
    expect(prepare).not.toHaveBeenCalled();
    expect(result).toEqual({ positive: "One grizzly bear.", negative: "blur" });
});

test("保留风格与主体，图片名额不足时仅允许线稿降级为实测结构", async () => {
    const roles = ["style", "structure", "subject"] as const;
    expect(screenPromptOptimizationModel(config, roles, vision)).toBeUndefined();
    expect(screenPromptOptimizationModel(config, roles, visionPair)?.referenceRoles).toEqual(["subject", "style"]);
    expect(screenPromptOptimizationModel(config, ["style", "structure"], vision)?.referenceRoles).toEqual(["style"]);
    const references = (["style", "subject"] as const).map((role): ScreenPromptReference => ({ role, prepare: async () => ({ storageKey: "resource:" + role, url: "", width: 960, height: 720 }) }));
    await optimizeScreenWizardPrompts(config, visionPair, { positive: "水彩木雕", negative: "", structure: "uv" }, references, new AbortController().signal, async (options) => {
        expect(options.referenceImages?.map(({ name }) => name)).toEqual(["主体参考", "风格参考"]);
        expect(options.prompt).toContain("Image 1 is the subject reference");
        expect(options.prompt).toContain("Image 2 is the visual style reference");
        return { text: JSON.stringify({ positive: "Wood in watercolor.", negative: "" }) };
    });
});

test("resumes the original optimizer task after a lost response without preparing references again", async () => {
    const clientOperationId = "screen-prompt-resume";
    const input = { positive: "木雕舞者", negative: "", structure: "uv" as const, supportsNegative: false };
    const response = { positive: "A carved wooden dancer.", negative: "" };
    const existing: GenerationTask = { id: "text-task", clientOperationId, type: "canvas_text", status: "running", prompt: "", attempts: 1, createdAt: "", updatedAt: "" };
    const signal = new AbortController().signal;
    const prepare = mock(async () => ({ storageKey: "resource:screen-uv", url: "", width: 1280, height: 720 }));
    const references: ScreenPromptReference[] = [{ role: "structure", prepare }];
    const run = mock(async () => {
        throw new Error("response lost");
    });
    const tracking = { clientOperationId };
    await expect(optimizeScreenWizardPrompts(config, vision, input, references, signal, run, tracking)).rejects.toThrow("response lost");
    expect(prepare).toHaveBeenCalledTimes(1);
    prepare.mockRejectedValue(new Error("reference upload unavailable"));

    const originalAdapter = apiClient.defaults.adapter;
    const wait = spyOn(taskCenter, "waitForGenerationTask").mockResolvedValue({ ...existing, status: "succeeded", resultJson: JSON.stringify({ text: JSON.stringify(response) }) });
    apiClient.defaults.adapter = async (request) => {
        expect(request.method).toBe("get");
        expect(request.url).toBe("/tasks");
        expect(request.params).toEqual({ pageSize: 1, projectId: "", clientOperationId });
        return { config: request, status: 200, statusText: "OK", headers: {}, data: { code: 0, data: [existing] } };
    };
    try {
        expect(await optimizeScreenWizardPrompts({ ...config, channels: [] }, vision, input, references, signal, run, { ...tracking, resume: true })).toEqual(response);
        expect(prepare).toHaveBeenCalledTimes(1);
        expect(run).toHaveBeenCalledTimes(1);
        expect(wait).toHaveBeenCalledWith(existing.id, { signal, initialTask: existing });

        wait.mockResolvedValue({ ...existing, status: "succeeded", resultJson: "" });
        await expect(optimizeScreenWizardPrompts(config, vision, input, references, signal, run, { ...tracking, resume: true })).rejects.toThrow("后端任务没有返回结果");
        expect(prepare).toHaveBeenCalledTimes(1);
        expect(run).toHaveBeenCalledTimes(1);
    } finally {
        apiClient.defaults.adapter = originalAdapter;
        wait.mockRestore();
    }
});

test("reuses the submission ID when a resumed optimizer task has no recorded receipt", async () => {
    const clientOperationId = "screen-prompt-retry";
    const input = { positive: "木雕舞者", negative: "", structure: "uv" as const, supportsNegative: false };
    const response = { positive: "A carved wooden dancer.", negative: "" };
    const completed: GenerationTask = { id: "text-task", type: "canvas_text", status: "succeeded", prompt: "", attempts: 1, createdAt: "", updatedAt: "", resultJson: JSON.stringify({ text: JSON.stringify(response) }) };
    const prepare = mock(async () => ({ storageKey: "resource:screen-uv", url: "", width: 1280, height: 720 }));
    const references: ScreenPromptReference[] = [{ role: "structure", prepare }];
    const requests: CreateTaskInput[] = [];
    const run: typeof runBackendGenerationTask = (options) =>
        runBackendGenerationTask(options, {
            createId: () => "new-id",
            createTask: async (request) => {
                requests.push(request);
                if (requests.length === 1) throw new Error("connection lost before receipt");
                return completed;
            },
            waitTask: async () => completed,
        });
    const signal = new AbortController().signal;
    await expect(optimizeScreenWizardPrompts(config, vision, input, references, signal, run, { clientOperationId })).rejects.toThrow("connection lost before receipt");

    const originalAdapter = apiClient.defaults.adapter;
    apiClient.defaults.adapter = async (request) => {
        expect(prepare).toHaveBeenCalledTimes(1);
        return { config: request, status: 200, statusText: "OK", headers: {}, data: { code: 0, data: [] } };
    };
    try {
        expect(await optimizeScreenWizardPrompts(config, vision, input, references, signal, run, { clientOperationId, resume: true })).toEqual(response);
        expect(prepare).toHaveBeenCalledTimes(2);
        expect(requests).toHaveLength(2);
        expect(requests[0]?.clientOperationId).toBe(clientOperationId);
        expect(requests[1]).toEqual(requests[0]);
    } finally {
        apiClient.defaults.adapter = originalAdapter;
    }
});

test("keeps a succeeded submission receipt when fetching the result fails", async () => {
    const clientOperationId = "screen-prompt-result-interrupted";
    const input = { positive: "木雕舞者", negative: "", structure: "uv" as const, supportsNegative: false };
    const receipt: GenerationTask = { id: "text-task", clientOperationId, type: "canvas_text", status: "succeeded", prompt: "", attempts: 1, createdAt: "", updatedAt: "" };
    const signal = new AbortController().signal;
    const run: typeof runBackendGenerationTask = (options) =>
        runBackendGenerationTask(options, {
            createId: () => "new-id",
            createTask: async (request) => {
                expect(request.clientOperationId).toBe(clientOperationId);
                return receipt;
            },
            waitTask: async (id, waitOptions) => {
                expect(id).toBe(receipt.id);
                expect(waitOptions?.initialTask).toBe(receipt);
                throw new Error("result lookup interrupted");
            },
        });

    await expect(optimizeScreenWizardPrompts(config, plain, input, [], signal, run, { clientOperationId })).rejects.toThrow("result lookup interrupted");
});

test("a completed unusable result advances to the same retry identity for each caller", async () => {
    const input = { positive: "木雕舞者", negative: "", structure: "uv" as const, supportsNegative: false };
    const signal = new AbortController().signal;
    const tracking = { projectId: "screen", clientOperationId: "screen-prompt-invalid", resume: true, retryFailed: true };
    const completed: GenerationTask = {
        id: "text-task",
        projectId: tracking.projectId,
        clientOperationId: tracking.clientOperationId,
        type: "canvas_text",
        status: "succeeded",
        prompt: "",
        attempts: 1,
        createdAt: "",
        updatedAt: "",
        resultJson: JSON.stringify({ text: "not JSON" }),
    };
    const lookup = spyOn(taskCenter, "findGenerationTaskByClientOperation").mockImplementation(async (projectId, operationId) => {
        if (projectId === tracking.projectId && operationId === tracking.clientOperationId) return completed;
    });
    const wait = spyOn(taskCenter, "waitForGenerationTask").mockResolvedValue(completed);
    const output = { positive: "A carved wooden dancer.", negative: "" };
    const run = mock(async (_options: Parameters<typeof runBackendGenerationTask>[0]) => ({ text: JSON.stringify(output) }));
    try {
        for (let index = 0; index < 2; index++) expect(await optimizeScreenWizardPrompts(config, plain, input, [], signal, run, tracking)).toEqual(output);
        expect(run.mock.calls[0][0].clientOperationId).toBeTruthy();
        expect(run.mock.calls[0][0].clientOperationId).not.toBe(tracking.clientOperationId);
        expect(run.mock.calls[1][0].clientOperationId).toBe(run.mock.calls[0][0].clientOperationId);
        expect(run.mock.calls[0][0].projectId).toBe(tracking.projectId);
    } finally {
        lookup.mockRestore();
        wait.mockRestore();
    }
});

test("a submission conflict recovers only a text task with the exact operation and project", async () => {
    const input = { positive: "木雕舞者", negative: "", structure: "uv" as const, supportsNegative: false };
    const tracking = { projectId: "screen", clientOperationId: "screen-prompt-concurrent", resume: true, retryFailed: true };
    const output = { positive: "A carved wooden dancer.", negative: "" };
    const task: GenerationTask = { id: "text-task", projectId: tracking.projectId, clientOperationId: tracking.clientOperationId, type: "canvas_text", status: "running", prompt: "", attempts: 1, createdAt: "", updatedAt: "" };
    const conflict = new ApiError("submission conflict", { status: 409 });
    const submit = mock(async () => {
        throw conflict;
    });
    const originalAdapter = apiClient.defaults.adapter;
    const replies = [undefined, { ...task, projectId: "other-screen" }, undefined, { ...task, clientOperationId: "other-operation" }, undefined, task];
    apiClient.defaults.adapter = async (request) => {
        expect(request.params).toMatchObject({ projectId: tracking.projectId, clientOperationId: tracking.clientOperationId });
        const reply = replies.shift();
        return { config: request, status: 200, statusText: "OK", headers: {}, data: { code: 0, data: reply ? [reply] : [] } };
    };
    const wait = spyOn(taskCenter, "waitForGenerationTask").mockResolvedValue({ ...task, status: "succeeded", resultJson: JSON.stringify({ text: JSON.stringify(output) }) });
    try {
        for (let index = 0; index < 2; index++) await expect(optimizeScreenWizardPrompts(config, plain, input, [], new AbortController().signal, submit, tracking)).rejects.toBe(conflict);
        expect(wait).not.toHaveBeenCalled();
        expect(await optimizeScreenWizardPrompts(config, plain, input, [], new AbortController().signal, submit, tracking)).toEqual(output);
        expect(wait).toHaveBeenCalledTimes(1);
        expect(submit).toHaveBeenCalledTimes(3);
    } finally {
        apiClient.defaults.adapter = originalAdapter;
        wait.mockRestore();
    }
});

const liblibInput = {
    positive: "未来机车",
    negative: "模糊",
    structure: "uv" as const,
    supportsNegative: true,
    reservedPositiveCharacters: 157,
    composeImagePositive: (positive: string) => ["A".repeat(155), positive].filter(Boolean).join("\n\n"),
    triggerWords: ["X".repeat(31), "Y".repeat(9)],
};
const oversized = { positive: "a".repeat(1875), negative: "blur" };

test("英文超长只追加一次纯文字精简，按结构和触发词预留后的长度验收", async () => {
    const prepare = mock(async () => ({ storageKey: "resource:uv", url: "", width: 1280, height: 720 }));
    const shortened = { positive: "a".repeat(1801), negative: "blur" };
    const run = mock(async (_options: Parameters<typeof runBackendGenerationTask>[0]) => ({ text: JSON.stringify({ ...shortened, negative: "unexpected change" }) }));
    run.mockResolvedValueOnce({ text: JSON.stringify(oversized) });
    const result = await optimizeScreenWizardPrompts(config, vision, liblibInput, [{ role: "structure", prepare }], new AbortController().signal, run);
    expect(result).toEqual(shortened);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1][0]).toMatchObject({ mode: "text", referenceImages: [], config: { model: vision }, metadata: { source: "irregular-screen-prompt-shorten" } });
    expect(run.mock.calls[1][0].prompt).toContain("1801 characters");
    expect(run.mock.calls[1][0].prompt).toContain(oversized.positive);
});

test("仅负向超长时保留已合规的正向正文，取消精简时不回填过期结果", async () => {
    const original = { positive: "One motorcycle.", negative: "x".repeat(2001) };
    const controller = new AbortController();
    const run = mock(async () => ({ text: JSON.stringify(original) }));
    const optimize = () => optimizeScreenWizardPrompts(config, plain, liblibInput, [], controller.signal, run);
    run.mockResolvedValueOnce({ text: JSON.stringify(original) }).mockResolvedValueOnce({ text: JSON.stringify({ positive: "Two cars.", negative: "No blur." }) });
    expect(await optimize()).toEqual({ positive: original.positive, negative: "No blur." });
    run.mockResolvedValueOnce({ text: JSON.stringify(original) }).mockImplementationOnce(async () => {
        controller.abort(new Error("输入已更改"));
        throw new Error("取消请求");
    });
    await expect(optimize()).rejects.toThrow("输入已更改");
    expect(run).toHaveBeenCalledTimes(4);
});

test("再次超限或精简请求失败时保留可编辑英文稿，原始返回格式错误时不重试", async () => {
    const after = { positive: "b".repeat(1840), negative: "blur" };
    const run = mock(async () => ({ text: "invalid" }));
    const optimize = () => optimizeScreenWizardPrompts(config, plain, liblibInput, [], new AbortController().signal, run);
    run.mockResolvedValueOnce({ text: JSON.stringify(oversized) }).mockResolvedValueOnce({ text: JSON.stringify(after) });
    const error = await optimize().catch((failure) => failure);
    expect(error).toBeInstanceOf(ScreenPromptTooLongError);
    expect(error.prompts).toEqual(after);
    expect(error.message).toContain("精简 39 个字符");
    expect(run).toHaveBeenCalledTimes(2);
    run.mockResolvedValueOnce({ text: JSON.stringify(oversized) }).mockRejectedValueOnce(new Error("请求超时"));
    const timeout = await optimize().catch((failure) => failure);
    expect(timeout.prompts).toEqual(oversized);
    expect(timeout.message).toContain("请求超时");
    expect(timeout.message).toContain("精简 74 个字符");
    expect(run).toHaveBeenCalledTimes(4);
    await expect(optimize()).rejects.toThrow("格式无效");
    expect(run).toHaveBeenCalledTimes(5);
});

test("自动优化恢复超长结果后复用同项目精简任务，不再次请求优化或精简", async () => {
    const tracking = { projectId: "screen", clientOperationId: "screen-prompt-overflow", resume: true, retryFailed: true };
    const completed: GenerationTask = { ...tracking, type: "canvas_text", id: "original", status: "succeeded", prompt: "", attempts: 1, createdAt: "", updatedAt: "", resultJson: JSON.stringify({ text: JSON.stringify(oversized) }) };
    const tasks = new Map([[tracking.clientOperationId, completed]]);
    const lookup = spyOn(taskCenter, "findGenerationTaskByClientOperation").mockImplementation(async (projectId, operationId) => {
        expect(projectId).toBe(tracking.projectId);
        return tasks.get(operationId);
    });
    const wait = spyOn(taskCenter, "waitForGenerationTask").mockImplementation(async (_id, options) => options!.initialTask!);
    const output = { positive: "A future motorcycle.", negative: "blur" };
    const run = mock(async ({ clientOperationId, projectId }: Parameters<typeof runBackendGenerationTask>[0]) => {
        expect(clientOperationId).toBeTruthy();
        expect(clientOperationId).not.toBe(tracking.clientOperationId);
        expect(projectId).toBe(tracking.projectId);
        const result = { text: JSON.stringify(output) };
        tasks.set(clientOperationId!, { ...completed, clientOperationId, id: "shortened", resultJson: JSON.stringify(result) });
        return result;
    });
    try {
        const optimize = () => optimizeScreenWizardPrompts(config, plain, liblibInput, [], new AbortController().signal, run, tracking);
        expect(await optimize()).toEqual(output);
        const interrupted = new Error("暂时无法读取精简任务");
        lookup.mockResolvedValueOnce(completed).mockRejectedValueOnce(interrupted);
        await expect(optimize()).rejects.toBe(interrupted);
        wait.mockResolvedValueOnce(completed).mockRejectedValueOnce(interrupted);
        await expect(optimize()).rejects.toBe(interrupted);
        expect(await optimize()).toEqual(output);
        expect(run).toHaveBeenCalledTimes(1);
        expect(wait.mock.calls.at(-1)?.[0]).toBe("shortened");
        const failed = new taskCenter.GenerationTaskTerminalError("精简任务失败", { ...completed, id: "shortened", status: "failed" });
        wait.mockResolvedValueOnce(completed).mockRejectedValueOnce(failed);
        await expect(optimize()).rejects.toMatchObject({ cause: failed, prompts: oversized });
        expect(run).toHaveBeenCalledTimes(1);
    } finally {
        lookup.mockRestore();
        wait.mockRestore();
    }
});

test("checks model limits against the complete optimizer prompt before submission", async () => {
    const run = mock(async () => ({}));
    const input = { positive: "木".repeat(32768), negative: "", structure: "uv" as const, supportsNegative: false };
    await expect(optimizeScreenWizardPrompts(config, plain, input, [], new AbortController().signal, run)).rejects.toThrow("当前文本模型提示词最多 32768 个字符");
    expect(run).not.toHaveBeenCalled();
});
