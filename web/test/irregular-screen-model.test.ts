import { describe, expect, test } from "bun:test";
import {
    screenControlParameters,
    screenDefaultSettings,
    screenModelError,
    screenModelRequirements,
    screenModels,
    screenPickerConfig,
    screenProviderOptions,
    screenSettingsForModel,
    screenSettingsFromControl,
    screenSettingsFromControlSelection,
    screenStructureControls,
    screenSettingsWithDefaultLora,
    screenWorkingSize,
} from "../src/lib/canvas/irregular-screen-model";
import { controlNetConfigurationError, switchControlNetType } from "../src/lib/canvas/controlnet-options";
import { liblibLoraConfigurationError } from "../src/lib/canvas/liblib-lora";
import { defaultImageCapabilityConfig } from "../src/lib/model-capabilities";
import { createModelChannel, defaultConfig, encodeChannelModel, selectableModelsByCapability, type AiConfig } from "../src/stores/use-config-store";

function setup(options: { id?: string; scope?: "system" | "user"; enabled?: boolean; available?: boolean; supported?: boolean; preprocessors?: string[]; controlModels?: string[]; maxImages?: number; defaults?: Record<string, unknown> } = {}) {
    const id = options.id || "screen-channel";
    const model = encodeChannelModel(id, "screen-model");
    const profile = defaultImageCapabilityConfig("liblib-image");
    const channel = createModelChannel({
        id,
        scope: options.scope || "system",
        enabled: options.enabled,
        name: id,
        baseUrl: "https://provider.example",
        apiKey: "system",
        interfaceType: "liblib-image",
        models: ["screen-model"],
        modelCosts: [
            {
                model: "screen-model",
                capability: "image",
                protocol: "liblib-image",
                available: options.available,
                billingMode: "fixed_request",
                unitPriceMicrocredits: 1,
                defaultOptions: options.defaults || { family: "sd", controlNetModel: "canny-model", textToImageTemplateUuid: "text-template", imageToImageTemplateUuid: "image-template", steps: 20, sampler: 15, cfgScale: 7 },
                capabilityConfig: {
                    version: 1,
                    image: {
                        ...profile,
                        references: { ...profile.references, maxImages: options.maxImages ?? 1 },
                        controlNet: {
                            supported: options.supported ?? true,
                            maxUnits: 1,
                            baseModel: "sdxl",
                            preprocessors: options.preprocessors || ["canny"],
                            models: options.controlModels || ["canny-model"],
                            modelCatalog: (options.controlModels || ["canny-model"]).map((id) => ({ id, name: id, baseModel: "sdxl", controlTypes: ["canny"] })),
                        },
                    },
                },
            },
        ],
    });
    const config: AiConfig = { ...defaultConfig, channels: [channel], model, imageModel: model };
    return { config, channel, model };
}

const cannyXL = "b6806516962f4e1599a93ac4483c3d23";
const inpaintXL = "a311363995dd4f2fa42ee3fc9582d920";
const randomInpaintXL = "3161fc68c59847b0ad826a9fb18c857f";
const unionF1 = "13c1e1b96ba64f9cbb2b54f89b5fe873";
const inpaintF1 = "31df01fc271d484ca4d496179d69a665";
function inpaintSetup() {
    return setup({
        preprocessors: ["canny", "inpaint_global_harmonious", "inpaint_only", "inpaint_only+lama"],
        controlModels: [cannyXL, inpaintXL, randomInpaintXL],
        defaults: { family: "sd", controlNetModel: cannyXL, textToImageTemplateUuid: "text-template", imageToImageTemplateUuid: "image-template" },
    });
}

function f1Setup() {
    const entry = setup({
        id: "f1-channel",
        preprocessors: ["canny", "depth_midas", "inpaint_global_harmonious"],
        controlModels: [unionF1, inpaintF1],
        defaults: { family: "f1", controlNetModel: unionF1, textToImageTemplateUuid: "f1-text-template", imageToImageTemplateUuid: "f1-image-template", sampler: 1, cfgScale: 3.5 },
    });
    const controls = entry.channel.modelCosts![0].capabilityConfig!.image!.controlNet!;
    controls.baseModel = "f1";
    controls.maxUnits = 2;
    controls.modelCatalog = [];
    return entry;
}

describe("irregular screen model settings", () => {
    test("admits ordinary text-to-image models without image inputs and preserves native ratios", () => {
        const { channel, config, model } = setup();
        const cost = channel.modelCosts![0];
        const image = defaultImageCapabilityConfig("wangsu-gemini-image");
        image.size = { parameter: "aspect_ratio", default: "1:1", values: ["1:1", "16:9"], allowCustom: false };
        image.references.maxImages = 0;
        cost.protocol = "wangsu-gemini-image";
        cost.capabilityConfig = { version: 1, image };
        expect(screenPickerConfig(config).models).toEqual([model]);
        expect(screenModelError(config, model, true)).toBe("");
        expect(screenModelRequirements(config, model, true)).toMatchObject({ input: { imageCount: 0 } });
        expect(screenModelRequirements(config, model, true)).not.toHaveProperty("controlNetUnits");
        expect(screenStructureControls(config, model, screenDefaultSettings(config, model), true)).toEqual({});
        expect(screenWorkingSize("16:9")).toBe("1024x576");
        expect(screenWorkingSize("21:9")).toBe("1008x432");
    });

    test("F.1 becomes selectable in the real screen picker only after compatible ControlNet configuration is enabled", () => {
        const { config, channel, model } = f1Setup();
        const controls = channel.modelCosts![0].capabilityConfig!.image!.controlNet!;
        controls.supported = false;
        expect(screenModels(config)).toEqual([]);
        expect(screenPickerConfig(config).channels).toEqual([]);
        controls.supported = true;
        expect(screenModelError(config, model)).toBe("");
        expect(screenModelError(config, model, true)).toBe("");
        expect(selectableModelsByCapability(screenPickerConfig(config), "image")).toEqual([model]);
        controls.models = [cannyXL, inpaintXL];
        expect(screenModelError(config, model)).toContain("未配置兼容");
        expect(screenModels(config)).toEqual([]);
    });

    test("F.1 uses the tested Inpaint then Canny parameters and its text-to-image template", () => {
        const { config, model, channel } = f1Setup();
        const defaults = screenDefaultSettings(config, model);
        const settings = { ...defaults, strength: 0.15, end: 0.75, seed: 20261022 };
        const controls = screenStructureControls(config, model, settings, true);
        expect(controls).toEqual({
            primary: { controlType: "inpaint", preprocessor: "inpaint_global_harmonious", model: inpaintF1, strength: 0.9, start: 0, end: 0.9, pixelPerfect: false, controlMode: "balanced", resizeMode: "stretch", processorParameters: {} },
            secondary: {
                controlType: "canny",
                preprocessor: "canny",
                model: unionF1,
                strength: 0.65,
                start: 0,
                end: 0.55,
                pixelPerfect: true,
                controlMode: "balanced",
                resizeMode: "stretch",
                canny: { resolution: 512, lowThreshold: 100, highThreshold: 200 },
            },
        });
        expect(screenProviderOptions(config, model, settings)["liblib-image"]).toMatchObject({ family: "f1", templateUuid: "f1-text-template", sampler: 1, cfgScale: 3.5, seed: 20261022 });
        expect(screenModelRequirements(config, model, true).controlNetUnits).toBe(2);

        const profile = channel.modelCosts![0].capabilityConfig!.image!.controlNet!;
        profile.maxUnits = 1;
        expect(screenStructureControls(config, model, settings, true)).toHaveProperty("error");
        expect(screenStructureControls(config, model, settings, false)).toMatchObject({ primary: { model: unionF1, preprocessor: "canny" } });
        expect(screenStructureControls(config, model, settings, false)).not.toHaveProperty("secondary");
        profile.maxUnits = 2;
        profile.models = [unionF1, inpaintXL];
        expect(screenStructureControls(config, model, settings, true)).toMatchObject({ error: expect.stringContaining("F.1 Inpaint") });
        expect(screenStructureControls(config, model, settings, false)).toMatchObject({ primary: { model: unionF1 } });
    });

    test("F.1 applies its registered default LoRA only while F.1 is selected", () => {
        const { config: f1Config, model, channel } = f1Setup();
        const sdxl = inpaintSetup();
        const config = { ...f1Config, channels: [channel, sdxl.channel] };
        const modelId = "cb8ffe3f3fd54832bbd01885520b23d0";
        channel.modelCosts![0].capabilityConfig!.image!.lora = { supported: true, maxNetworks: 5, baseModel: "f1", models: [{ id: modelId, name: "F.1裸眼3D创意广告设计", baseModel: "f1", defaultWeight: 0.8 }] };
        const expected = [{ modelId, weight: 0.8 }];
        const stored = screenDefaultSettings(config, model);
        expect(stored.additionalNetwork).toBeUndefined();
        expect(screenSettingsWithDefaultLora(config, model, stored).additionalNetwork).toEqual(expected);
        const switched = screenSettingsForModel(config, sdxl.model, stored);
        expect(screenSettingsWithDefaultLora(config, sdxl.model, switched).additionalNetwork).toBeUndefined();
        const returned = screenSettingsForModel(config, model, switched);
        expect(returned.additionalNetwork).toBeUndefined();
        expect(screenSettingsWithDefaultLora(config, model, returned).additionalNetwork).toEqual(expected);
        expect(screenSettingsWithDefaultLora(config, model, { ...stored, additionalNetwork: [] }).additionalNetwork).toEqual([]);
        expect(screenSettingsForModel(config, model, { ...stored, additionalNetwork: [{ modelId, weight: 0 }] }).additionalNetwork).toEqual([{ modelId, weight: 0 }]);
        channel.modelCosts![0].defaultOptions!.additionalNetwork = [{ modelId, weight: 0.6 }];
        expect(screenDefaultSettings(config, model).additionalNetwork).toBeUndefined();
        expect(screenSettingsWithDefaultLora(config, model, stored).additionalNetwork).toEqual([{ modelId, weight: 0.6 }]);
    });

    test.each(["sdxl", "f1"] as const)("switching from %s resets incompatible controls and preserves LoRA choices for explicit validation", (base) => {
        const sd = inpaintSetup();
        const f1 = f1Setup();
        const config = { ...sd.config, channels: [sd.channel, f1.channel] };
        const sdLora = "11111111111111111111111111111111";
        const f1Lora = "22222222222222222222222222222222";
        const models = [
            { id: sdLora, name: "SDXL 画风", baseModel: "sdxl" as const },
            { id: f1Lora, name: "F.1 画风", baseModel: "f1" as const },
        ];
        sd.channel.modelCosts![0].capabilityConfig!.image!.lora = { supported: true, maxNetworks: 5, baseModel: "sdxl", models };
        f1.channel.modelCosts![0].capabilityConfig!.image!.lora = { supported: true, maxNetworks: 5, baseModel: "f1", models };
        const [source, target] = base === "sdxl" ? [sd, f1] : [f1, sd];
        const selected = [{ modelId: base === "sdxl" ? sdLora : f1Lora, weight: 0 }];
        const previous = { ...screenDefaultSettings(config, source.model), additionalNetwork: selected };
        const next = screenSettingsForModel(config, target.model, previous);
        expect(next).toMatchObject({ controlType: "inpaint", preprocessor: "inpaint_global_harmonious", controlModel: base === "sdxl" ? inpaintF1 : inpaintXL });
        expect(screenControlParameters(next)).not.toHaveProperty("canny");
        expect(next.additionalNetwork).toEqual(selected);
        expect(next.additionalNetwork).not.toBe(selected);
        expect(liblibLoraConfigurationError(next.additionalNetwork, target.channel.modelCosts![0].capabilityConfig!.image!.lora)).toContain("仅兼容");
        const returned = screenSettingsForModel(config, source.model, next);
        expect(liblibLoraConfigurationError(returned.additionalNetwork, source.channel.modelCosts![0].capabilityConfig!.image!.lora)).toBe("");
        expect(previous.additionalNetwork).toEqual(selected);
    });

    test("Liblib text-to-image prefers available Inpaint with official empty processor parameters", () => {
        const { config, model } = inpaintSetup();
        const settings = screenDefaultSettings(config, model);
        expect(settings).toMatchObject({ controlType: "inpaint", preprocessor: "inpaint_global_harmonious", controlModel: inpaintXL, strength: 1, start: 0, end: 1 });
        const parameters = screenControlParameters(settings);
        expect(parameters).toMatchObject({ processorParameters: {}, pixelPerfect: false, controlMode: "balanced", resizeMode: "stretch" });
        expect(parameters).not.toHaveProperty("canny");
    });

    test("UV-only SDXL replaces Inpaint while keeping manual non-Inpaint settings", () => {
        const { config, model, channel } = inpaintSetup();
        const cost = channel.modelCosts![0];
        const controls = cost.capabilityConfig!.image!.controlNet!;
        cost.defaultOptions!.controlNetModel = inpaintXL;
        const defaults = { ...screenDefaultSettings(config, model), steps: 33, seed: 921 };
        const replacement = screenStructureControls(config, model, defaults, false);
        expect(replacement).toMatchObject({ primary: { controlType: "canny", preprocessor: "canny", model: cannyXL, strength: 0.9, pixelPerfect: true } });
        if ("error" in replacement || !replacement.primary) throw new Error("Missing Canny");
        expect(controlNetConfigurationError(replacement.primary, controls, cost.defaultOptions, "text2img")).toBe("");
        const manual = { ...screenSettingsFromControl(defaults, replacement.primary), strength: 0.38, resolution: 768 };
        expect(screenStructureControls(config, model, manual, false)).toMatchObject({ primary: { strength: 0.38, canny: { resolution: 768 } } });
        controls.preprocessors = ["inpaint_only"];
        expect(screenStructureControls(config, model, defaults, false)).toHaveProperty("error");
    });

    test("Liblib default inference selects Inpaint from a registered SDXL Canny default without an explicit base or allowlist", () => {
        const { config, model, channel } = inpaintSetup();
        channel.modelCosts![0].capabilityConfig!.image!.controlNet = { supported: true, maxUnits: 1, preprocessors: ["canny", "inpaint_global_harmonious"] };

        expect(screenModelError(config, model)).toBe("");
        const settings = screenDefaultSettings(config, model);
        expect(settings).toMatchObject({ controlType: "inpaint", preprocessor: "inpaint_global_harmonious", controlModel: inpaintXL, strength: 1, start: 0, end: 1, pixelPerfect: false });
        expect(screenControlParameters(settings)).toMatchObject({ processorParameters: {} });
        expect(screenControlParameters(settings)).not.toHaveProperty("canny");
    });

    test("Liblib default inference respects a Canny-only model allowlist", () => {
        const { config, model, channel } = inpaintSetup();
        channel.modelCosts![0].capabilityConfig!.image!.controlNet = { supported: true, maxUnits: 1, preprocessors: ["canny", "inpaint_global_harmonious"], models: [cannyXL] };

        expect(screenModelError(config, model)).toBe("");
        expect(screenDefaultSettings(config, model)).toMatchObject({ controlType: "canny", preprocessor: "canny", controlModel: cannyXL, pixelPerfect: true });
    });

    test("Liblib default inference avoids Inpaint without a known compatible base", () => {
        const { config, model, channel } = inpaintSetup();
        channel.modelCosts![0].capabilityConfig!.image!.controlNet = { supported: true, maxUnits: 1, preprocessors: ["canny", "inpaint_global_harmonious"] };
        channel.modelCosts![0].defaultOptions!.controlNetModel = "unregistered-control-model";

        expect(screenModelError(config, model)).not.toBe("");
        expect(screenDefaultSettings(config, model)).toMatchObject({ controlType: "canny", preprocessor: "canny" });
    });

    test.each(["inpaint_global_harmonious", "inpaint_only", "inpaint_only+lama"])("uses the enabled Inpaint processor %s without adding Canny fields", (preprocessor) => {
        const { config, model, channel } = inpaintSetup();
        channel.modelCosts![0].capabilityConfig!.image!.controlNet!.preprocessors = ["canny", preprocessor];
        const settings = screenDefaultSettings(config, model);
        expect(settings).toMatchObject({ controlType: "inpaint", preprocessor, controlModel: inpaintXL, processorParameters: {} });
        expect(screenControlParameters(settings)).not.toHaveProperty("canny");
    });

    test("restricted processors, model allowlists and other protocols keep a compatible fallback", () => {
        const { config, model, channel } = inpaintSetup();
        const controls = channel.modelCosts![0].capabilityConfig!.image!.controlNet!;
        controls.models = [cannyXL];
        expect(screenDefaultSettings(config, model)).toMatchObject({ controlType: "canny", controlModel: cannyXL });
        controls.models = [cannyXL, randomInpaintXL];
        expect(screenDefaultSettings(config, model)).toMatchObject({ controlType: "inpaint", controlModel: randomInpaintXL });
        controls.models = [cannyXL, inpaintXL];
        controls.preprocessors = ["canny"];
        expect(screenDefaultSettings(config, model)).toMatchObject({ controlType: "canny", controlModel: cannyXL });
        controls.preprocessors.push("inpaint_only");
        channel.modelCosts![0].protocol = "future-control-provider";
        expect(screenDefaultSettings(config, model)).toMatchObject({ controlType: "canny", controlModel: cannyXL });
    });

    test("saved control parameters override the new default and selection resets apply only when entering Inpaint", () => {
        const { config, model, channel } = inpaintSetup();
        const defaults = screenDefaultSettings(config, model);
        const saved = { ...screenControlParameters(defaults), preprocessor: "inpaint_only+lama", model: randomInpaintXL, strength: 0.35, start: 0.2, end: 0.55 };
        expect(screenControlParameters(screenSettingsFromControl(defaults, saved))).toEqual(saved);
        expect(screenControlParameters(screenSettingsFromControlSelection(defaults, saved))).toEqual(saved);
        for (const pixelPerfect of [true, false]) {
            const restored = screenSettingsFromControl(defaults, { ...saved, pixelPerfect });
            expect(screenControlParameters(restored)).toEqual({ ...saved, pixelPerfect });
        }
        const legacy = { ...saved, pixelPerfect: undefined };
        expect(screenControlParameters(screenSettingsFromControl(defaults, legacy)).pixelPerfect).toBe(true);
        const canny = {
            ...screenSettingsFromControl(defaults, switchControlNetType(screenControlParameters(defaults), "canny", channel.modelCosts![0].capabilityConfig!.image!.controlNet, channel.modelCosts![0].defaultOptions)),
            strength: 0.3,
            start: 0.1,
            end: 0.4,
        };
        const selected = switchControlNetType(screenControlParameters(canny), "inpaint", channel.modelCosts![0].capabilityConfig!.image!.controlNet, channel.modelCosts![0].defaultOptions);
        const next = screenSettingsFromControlSelection({ ...canny, controlType: "inpaint", seed: 8765 }, selected, canny);
        expect(screenControlParameters(next)).toMatchObject({ controlType: "inpaint", strength: 1, start: 0, end: 1, pixelPerfect: false, processorParameters: {} });
        expect(screenControlParameters(next)).not.toHaveProperty("canny");
        expect(next.seed).toBe(8765);
    });

    test("lists only enabled available system image models with usable Canny controls", () => {
        const entries = [
            setup({ id: "usable" }),
            setup({ id: "user", scope: "user" }),
            setup({ id: "disabled", enabled: false }),
            setup({ id: "unavailable", available: false }),
            setup({ id: "unsupported", supported: false }),
            setup({ id: "depth", preprocessors: ["depth"] }),
            setup({ id: "missing-template", defaults: { controlNetModel: "canny-model", family: "sd" } }),
        ];
        const config = { ...entries[0].config, channels: entries.map((entry) => entry.channel) };
        expect(screenModels(config)).toEqual([entries[0].model]);
    });

    test("the actual picker catalog excludes rejected channels and models without changing the shared config", () => {
        const entries = [
            setup({ id: "usable" }),
            setup({ id: "user", scope: "user" }),
            setup({ id: "disabled", enabled: false }),
            setup({ id: "unavailable", available: false }),
            setup({ id: "unsupported", supported: false }),
            setup({ id: "missing-template", defaults: { controlNetModel: "canny-model", family: "sd" } }),
        ];
        const usable = entries[0];
        usable.channel.models.push("unconfigured-sibling");
        usable.channel.modelCosts!.push({ ...usable.channel.modelCosts![0], model: "unconfigured-sibling", defaultOptions: { controlNetModel: "canny-model", family: "sd" } });
        const config = { ...usable.config, channels: entries.map((entry) => entry.channel), models: ["stale-snapshot-model"], imageModels: ["stale-snapshot-model"] };
        const original = structuredClone(config);
        const picker = screenPickerConfig(config);

        expect(selectableModelsByCapability(picker, "image")).toEqual([usable.model]);
        expect(picker.models).toEqual([usable.model]);
        expect(picker.imageModels).toEqual([usable.model]);
        expect(picker.channels.map((channel) => channel.id)).toEqual(["usable"]);
        expect(picker.channels[0].models).toEqual(["screen-model"]);
        expect(picker.channels[0].modelCosts?.map((cost) => cost.model)).toEqual(["screen-model"]);
        expect(config).toEqual(original);
        expect(selectableModelsByCapability(config, "image")).toContain(entries[1].model);
        expect(selectableModelsByCapability(config, "image")).toContain("usable::unconfigured-sibling");
    });

    test("an empty screen picker cannot rebuild rejected models from the original channels", () => {
        const { config } = setup({ scope: "user" });
        const picker = screenPickerConfig(config);
        expect(selectableModelsByCapability(picker, "image")).toEqual([]);
        expect(picker.channels).toEqual([]);
        expect(config.channels).toHaveLength(1);
    });

    test("falls back to an allowed control model when the configured recommendation was removed", () => {
        const { config, model } = setup({ defaults: { family: "sd", templateUuid: "template", controlNetModel: "removed-model" } });
        expect(screenModelError(config, model)).toBe("");
        expect(screenModels(config)).toEqual([model]);
        expect(screenDefaultSettings(config, model).controlModel).toBe("canny-model");
    });

    test("rejects unknown and disabled selections instead of falling back to another channel", () => {
        const { config, model } = setup();
        expect(screenModelError(config, "missing-channel::screen-model")).not.toBe("");
        expect(screenModelError({ ...config, channels: [{ ...config.channels[0], enabled: false }] }, model)).not.toBe("");
    });

    test("uses the configured control list when no recommended control model is present", () => {
        const { config, model } = setup({ defaults: { family: "sd", templateUuid: "template" }, controlModels: ["approved-canny"] });
        expect(screenModelError(config, model)).toBe("");
        expect(screenDefaultSettings(config, model).controlModel).toBe("approved-canny");
    });

    test("preserves zero defaults instead of replacing them with nonzero fallbacks", () => {
        const { config, model } = setup({ defaults: { family: "sd", templateUuid: "template", controlNetModel: "canny-model", sampler: 0, seed: 0, cfgScale: 0, denoisingStrength: 0, steps: 12 } });
        const settings = screenDefaultSettings(config, model);
        expect(settings).toMatchObject({ sampler: 0, seed: 0, cfgScale: 0, denoisingStrength: 0, steps: 12 });
        expect(screenProviderOptions(config, model, settings)["liblib-image"]).toMatchObject({ sampler: 0, seed: 0, cfgScale: 0, denoisingStrength: 0 });
    });

    test("uses a text template or falls back to a shared template", () => {
        const entry = setup({ defaults: { family: "sd", controlNetModel: "canny-model", templateUuid: "shared-template", textToImageTemplateUuid: "text-template", imageToImageTemplateUuid: "image-template", inpaintMaskMode: "alpha" } });
        const { config, model, channel } = entry;
        const settings = screenDefaultSettings(config, model);
        const options = screenProviderOptions(config, model, settings)["liblib-image"];
        expect(options.templateUuid).toBe("text-template");
        expect(options).not.toHaveProperty("inpaintMaskMode");
        delete channel.modelCosts![0].defaultOptions!.textToImageTemplateUuid;
        expect(screenProviderOptions(config, model, settings)["liblib-image"].templateUuid).toBe("shared-template");
        delete channel.modelCosts![0].defaultOptions!.templateUuid;
        expect(screenModelError(config, model)).toContain("模板");
    });

    test("maps Canny settings with full-frame coordinates and no crop", () => {
        const { config, model } = setup();
        const settings = { ...screenDefaultSettings(config, model), strength: 1.1, start: 0.1, end: 0.8, lowThreshold: 80, highThreshold: 160, resolution: 768 };
        expect(screenControlParameters(settings)).toEqual({
            controlType: "canny",
            preprocessor: "canny",
            model: "canny-model",
            strength: 1.1,
            start: 0.1,
            end: 0.8,
            pixelPerfect: true,
            controlMode: "balanced",
            resizeMode: "stretch",
            canny: { lowThreshold: 80, highThreshold: 160, resolution: 768 },
        });
    });
});
