import { expect, test } from "bun:test";
import { optimizeScreenWizardPrompts, screenPromptOptimizationModel, translateScreenWizardPrompts, type ScreenPromptReference } from "../src/pages/screen-creation/screen-wizard-prompt-task";
import { hasScreenPromptChinese, screenPromptMinimumText } from "../src/pages/screen-creation/screen-wizard-prompt-translation";
import { runBackendGenerationTask } from "../src/services/api/generation-task";
import type { CreateTaskInput, GenerationTask } from "../src/services/api/task-center";
import { createModelChannel, defaultConfig, encodeChannelModel } from "../src/stores/use-config-store";

const channel = createModelChannel({
    id: "text-channel",
    scope: "system",
    name: "System text models",
    baseUrl: "https://provider.example",
    apiKey: "system",
    interfaceType: "chat-completion",
    models: ["screen-plain", "screen-vision", "screen-vision-pair", "screen-vision-triple"],
    modelCosts: ["screen-plain", "screen-vision", "screen-vision-pair", "screen-vision-triple"].map((model, index) => ({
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
const config = { ...defaultConfig, channels: [channel], textModel: plain };

test("prefers a text model that can inspect the structure and falls back to text-only inputs", () => {
    expect(screenPromptOptimizationModel(config, ["structure"])).toMatchObject({ model: vision, referenceRoles: ["structure"] });
    expect(screenPromptOptimizationModel(config, [])).toMatchObject({ model: plain, referenceRoles: [] });
    const textOnly = { ...config, channels: [{ ...channel, models: ["screen-plain"] }] };
    expect(screenPromptOptimizationModel(textOnly, ["structure"])).toMatchObject({ model: plain, referenceRoles: [] });
    expect(screenPromptOptimizationModel({ ...config, channels: [] }, ["structure"])).toBeUndefined();
});

test("keeps the structural guide first when a vision model accepts only part of the references", () => {
    const roles = ["content", "subject", "structure"] as const;
    const choose = (maxImages: number) => screenPromptOptimizationModel({ ...config, textModel: vision, channels: [{ ...channel, models: channel.models.slice(0, maxImages + 1) }] }, roles);
    expect(choose(3)).toMatchObject({ model: encodeChannelModel(channel.id, "screen-vision-triple"), referenceRoles: ["structure", "subject", "content"] });
    expect(choose(2)).toMatchObject({ model: encodeChannelModel(channel.id, "screen-vision-pair"), referenceRoles: ["structure", "subject"] });
    expect(choose(1)).toMatchObject({ model: vision, referenceRoles: ["structure"] });
    expect(choose(0)).toMatchObject({ model: plain, referenceRoles: [] });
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
        [{ role: "structure", image: { storageKey: "resource:screen-mask", url: "", name: "屏幕蒙版", mimeType: "image/png", width: 1280, height: 720 } }],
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

test("submits the UV, subject and active content image in the same order as their prompt roles", async () => {
    const references = (["content", "subject", "structure"] as const).map((role): ScreenPromptReference => ({ role, image: { storageKey: "resource:" + role, url: "", width: 1280, height: 720 } }));
    const model = encodeChannelModel(channel.id, "screen-vision-triple");
    const positive = "The pedestal’s front lip overlaps the center fold.";
    const result = await optimizeScreenWizardPrompts(config, model, { positive, negative: "", structure: "uv", supportsNegative: false }, references, new AbortController().signal, async (options) => {
        expect(options.referenceImages?.map(({ storageKey }) => storageKey)).toEqual(["resource:structure", "resource:subject", "resource:content"]);
        expect(options.prompt).toContain("Image 1 is the UV projection guide");
        expect(options.prompt).toContain("Image 2 is the subject reference");
        expect(options.prompt).toContain("Image 3 is the content base image");
        return { text: JSON.stringify({ positive, negative: "" }) };
    });
    expect(result).toEqual({ positive, negative: "" });
});

test("translates the supplied prompt fields together in one text-only backend task", async () => {
    const submitted: CreateTaskInput[] = [];
    const originalEnglish = "Warm brass accents, F.1, 4K <lora:wood_dancer:0.75> @[tool:style:7:木纹:Wrench]";
    const input = { positive: `两位木雕舞者\n${originalEnglish}\n让@图片1遮挡折线`, negative: "避免过曝" };
    const fragments = { positive: ["Two carved wooden dancers", "Let", "cover the fold line"], negative: ["Avoid overexposure"] };
    const completed: GenerationTask = {
        id: "translation-task",
        type: "canvas_text",
        status: "succeeded",
        prompt: "",
        attempts: 1,
        createdAt: "",
        updatedAt: "",
        resultJson: JSON.stringify({ text: "```json\n" + JSON.stringify(fragments) + "\n```" }),
    };
    const signal = new AbortController().signal;
    const result = await translateScreenWizardPrompts(config, plain, input, signal, (options) =>
        runBackendGenerationTask(options, {
            createId: () => "translation-operation",
            createTask: async (task) => {
                submitted.push(task);
                return { ...completed, status: "queued" };
            },
            waitTask: async (_id, options) => {
                expect(options?.signal).toBe(signal);
                return completed;
            },
        }),
    );

    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toMatchObject({
        type: "canvas_text",
        model: plain,
        input: {
            textOptions: { stream: false },
            referenceImages: [],
            metadata: { source: "irregular-screen-prompt-translate" },
        },
    });
    expect(JSON.parse(submitted[0].prompt)).toEqual({ positive: ["两位木雕舞者", "让", "遮挡折线"], negative: ["避免过曝"] });
    expect(result).toEqual({ positive: `Two carved wooden dancers\n${originalEnglish}\nLet @图片1 cover the fold line`, negative: "Avoid overexposure" });
});

test("leaves English prompts and canvas or model syntax untouched without a text task", async () => {
    const positive = "Match @图片1, @图2, @参考图3, @区域4, @角色12, @[node:木雕], @[asset:舞台], @[skill:结构], @[attachment:参考] @[tool:style:7:木纹:Wrench] <LoRA:木雕:0.75>.";
    const input = { positive };
    expect(hasScreenPromptChinese(positive)).toBe(false);
    expect(hasScreenPromptChinese("图2中有木雕舞者")).toBe(true);
    expect(screenPromptMinimumText(positive)).toBe(positive);
    expect(
        await translateScreenWizardPrompts(config, plain, input, new AbortController().signal, async () => {
            throw new Error("Unexpected text task");
        }),
    ).toEqual(input);
});

test("keeps existing identifiers and line breaks around translated prose", async () => {
    const input = { positive: "UV保持折角，3D舞者在圆台中央\r\nWood grain", negative: "Keep this unchanged" };
    const signal = new AbortController().signal;
    const result = await translateScreenWizardPrompts(config, plain, input, signal, async (options) => {
        expect(JSON.parse(options.prompt)).toEqual({ positive: ["保持折角，", "舞者在圆台中央"] });
        return { text: JSON.stringify({ positive: ["preserve the fold,", "dancers at the center of the pedestal"] }), media: [] };
    });
    expect(screenPromptMinimumText(input.positive)).toBe("UV#3D#\r\nWood grain");
    expect(result).toEqual({ positive: "UV preserve the fold, 3D dancers at the center of the pedestal\r\nWood grain", negative: input.negative });
});

test.each([
    ["The translated prompt", "结果格式无效"],
    ['{"positive":["English","English"]}', "未返回对应的提示词字段"],
    ['{"positive":["English","English"],"composition":["English"],"negative":["extra"]}', "未返回对应的提示词字段"],
    ['{"positive":"English","negative":["English"]}', "未返回对应的提示词片段"],
    ['{"positive":["English"],"negative":["English"]}', "未返回对应的提示词片段"],
    ['{"positive":["English"," "],"negative":["English"]}', "未返回对应的提示词片段"],
    ['{"positive":["English","English"],"negative":["仍有中文"]}', "仍包含中文"],
])("rejects invalid translation output %s", async (text, error) => {
    const signal = new AbortController().signal;
    const translate = () => translateScreenWizardPrompts(config, plain, { positive: "木雕舞者 at the center 圆台", negative: "避免过曝" }, signal, async () => ({ text, media: [] }));
    await expect(translate()).rejects.toThrow(error);
});
