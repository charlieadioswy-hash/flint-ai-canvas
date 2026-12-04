import { expect, test } from "bun:test";
import { optimizeScreenWizardPrompts, screenPromptOptimizationChoices, screenPromptOptimizationModel, type ScreenPromptReference } from "../src/pages/screen-creation/screen-wizard-prompt-task";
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

test("attaches the UV and subject with distinct roles in the text task and returns standalone scene text", async () => {
    const references = (["subject", "structure"] as const).map((role): ScreenPromptReference => ({ role, image: { storageKey: "resource:" + role, url: "", width: 1280, height: 720 } }));
    const positive = "Two light carved wooden dancers embrace on the pedestal, cheek to cheek. The front lip overlaps the center fold.";
    const result = await optimizeScreenWizardPrompts(config, visionPair, { positive: "一对木雕舞者在圆台上", negative: "", structure: "uv", supportsNegative: false }, references, new AbortController().signal, async (options) => {
        expect(options.mode).toBe("text");
        expect(options.referenceImages?.map(({ storageKey }) => storageKey)).toEqual(["resource:structure", "resource:subject"]);
        expect(options.prompt).toContain("Image 1 is the UV projection guide");
        expect(options.prompt).toContain("Image 2 is the subject reference for this text step only");
        expect(options.prompt).toContain("Use self-contained English prose");
        return { text: JSON.stringify({ positive, negative: "" }) };
    });
    expect(result).toEqual({ positive, negative: "" });
});
