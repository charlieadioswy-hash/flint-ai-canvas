import { modelCapabilityConfigFor, type ImageCapabilityConfig } from "@/lib/model-capabilities";
import { imagePresetValue } from "@/lib/image-size-presets";
import { modelCompatibilityError } from "@/lib/model-selection";
import { encodeChannelModel, modelOptionName, resolveModelChannel, selectableModelsByCapability, type AiConfig } from "@/stores/use-config-store";
import type { ControlNetParameters } from "./generation-contract.generated";
import { MAX_SCREEN_WORKING_DIMENSION, parseIrregularScreenOutputSize } from "./irregular-screen-domain";
import {
    controlNetBaseModel,
    controlNetBaseModelError,
    controlNetConfigurationError,
    controlNetDefaultModel,
    controlNetDefaultPreprocessor,
    controlNetDefaultType,
    controlNetModels,
    controlNetPreprocessors,
    controlNetType,
    controlNetTypes,
    controlNetTypeUnavailableReason,
    switchControlNetType,
} from "./controlnet-options";
import { liblibLoraModelId, parseLiblibLoras, type LiblibLoraSelection } from "./liblib-lora";

export type ScreenGenerationSettings = {
    controlType?: string;
    preprocessor?: string;
    processorParameters?: Record<string, number>;
    controlModel: string;
    strength: number;
    start: number;
    end: number;
    pixelPerfect?: boolean;
    lowThreshold: number;
    highThreshold: number;
    resolution: number;
    steps: number;
    sampler: number;
    cfgScale: number;
    seed: number;
    denoisingStrength: number;
    negativePrompt: string;
    additionalNetwork?: LiblibLoraSelection[];
};

export function screenModelDefaults(config: AiConfig, model: string) {
    const channel = resolveModelChannel(config, model);
    const cost = channel.modelCosts?.find((item) => item.model === modelOptionName(model));
    return { channel, cost, protocol: cost?.protocol || channel.interfaceType || "", defaults: cost?.defaultOptions || {} };
}

export function screenTextImageLimits(config: AiConfig, model: string) {
    const profile = modelCapabilityConfigFor(config, model);
    const references = profile.text?.references;
    // 只有支持服务端压缩的文本渠道能读取大于上游单图上限的原图。
    return { maxImages: references?.maxImages ?? 0, maxImageBytes: profile.screenImageInputMaxBytes ?? references?.maxImageBytes ?? 0 };
}

const screenF1LoraId = "cb8ffe3f3fd54832bbd01885520b23d0";
const screenControlCoordinates = { controlMode: "balanced", resizeMode: "stretch" } as const;
export const screenF1StructurePreset = {
    inpaint: {
        ...screenControlCoordinates,
        controlType: "inpaint",
        preprocessor: "inpaint_global_harmonious",
        model: "31df01fc271d484ca4d496179d69a665",
        strength: 0.9,
        start: 0,
        end: 0.9,
        pixelPerfect: false,
        processorParameters: {},
    },
    canny: {
        ...screenControlCoordinates,
        controlType: "canny",
        preprocessor: "canny",
        model: "13c1e1b96ba64f9cbb2b54f89b5fe873",
        strength: 0.65,
        start: 0,
        end: 0.55,
        pixelPerfect: true,
        canny: { resolution: 512, lowThreshold: 100, highThreshold: 200 },
    },
} satisfies Record<string, ControlNetParameters>;

export function screenUsesStandardImageModel(config: AiConfig, model: string) {
    return screenModelDefaults(config, model).protocol !== "liblib-image" && !modelCapabilityConfigFor(config, model).image?.controlNet?.supported;
}

export function screenUsesF1StructureControls(config: AiConfig, model: string) {
    const { protocol, defaults } = screenModelDefaults(config, model);
    return protocol === "liblib-image" && defaults.family === "f1";
}

export function screenModelRequirements(config: AiConfig, model: string, hasMask = false) {
    return {
        capability: "image" as const,
        ...(screenUsesStandardImageModel(config, model) ? {} : { controlNetUnits: hasMask && screenUsesF1StructureControls(config, model) ? 2 : 1 }),
        input: { imageCount: 0, characterCount: 0, videoCount: 0, audioCount: 0, textCount: 0 },
    };
}

/** Native ratio requests use a separate pixel frame for the UV and output mask. */
export function screenWorkingSize(value: string) {
    const pixels = parseIrregularScreenOutputSize(value);
    if (pixels) return Math.max(pixels.width, pixels.height) <= MAX_SCREEN_WORKING_DIMENSION ? value : "";
    const ratio = /^([1-9]\d{0,4}):([1-9]\d{0,4})$/.exec(value);
    if (!ratio) return "";
    const width = Number(ratio[1]);
    const height = Number(ratio[2]);
    const scale = Math.floor(1024 / Math.max(width, height));
    return scale > 0 ? `${width * scale}x${height * scale}` : "";
}

export function screenReferenceSizes(profile: ImageCapabilityConfig) {
    return [...new Set([profile.size.default, ...profile.size.values, ...(profile.size.presets || []).map((preset) => imagePresetValue(profile, preset))])].filter((value) => screenWorkingSize(value));
}

export function screenModelError(config: AiConfig, model: string, hasMask = false) {
    if (!model) return "暂无可用的异形屏模型，请管理员配置文生图模型";
    if (!selectableModelsByCapability(config, "image").includes(model)) return "当前模型已停用或不在可用图片模型目录中，请重新选择";
    const { channel, cost, defaults, protocol } = screenModelDefaults(config, model);
    if (channel.scope !== "system" || channel.enabled === false || cost?.available === false) return "请选择可用的后台渠道模型";
    const error = modelCompatibilityError(config, model, screenModelRequirements(config, model, hasMask));
    if (error) return error;
    const image = modelCapabilityConfigFor(config, model).image;
    if (screenUsesStandardImageModel(config, model)) {
        return image && image.size.parameter !== "none" && screenReferenceSizes(image).length ? "" : "当前模型没有可用于异形屏的工作画幅";
    }
    const controls = image?.controlNet;
    if (!controls?.supported || !controlNetPreprocessors(controls).length) return "当前模型没有启用受支持的 ControlNet 预处理器";
    const baseError = controlNetBaseModelError(controls, defaults);
    if (baseError) return baseError;
    if (!controlNetBaseModel(controls, defaults)) return "尚未配置 ControlNet 基础算法，请联系管理员选择 SD 1.5、SDXL 或 F.1";
    if (!controlNetTypes(controls).some((type) => controlNetModels(controls, type.id, defaults).length)) return "当前模型未配置兼容的 ControlNet 控制模型，请联系管理员";
    if (protocol === "liblib-image" && (!defaults.family || !(defaults.textToImageTemplateUuid || defaults.templateUuid))) return "当前模型缺少生成模板默认参数，请联系管理员";
    if (screenUsesF1StructureControls(config, model)) return screenF1ControlError(controls, defaults, hasMask);
    return "";
}

export function screenModels(config: AiConfig) {
    return selectableModelsByCapability(config, "image").filter((model) => !screenModelError(config, model));
}

function screenF1ControlError(profile: ImageCapabilityConfig["controlNet"], defaults: Record<string, unknown>, hasMask: boolean) {
    if (hasMask && (profile?.maxUnits ?? 0) < 2) return "F.1 需要启用两组 ControlNet 以同时使用 Inpaint 和 Canny";
    const cannyError = controlNetConfigurationError(screenF1StructurePreset.canny, profile, defaults, "text2img");
    if (cannyError) return `F.1 Canny：${cannyError}`;
    const inpaintError = hasMask ? controlNetConfigurationError(screenF1StructurePreset.inpaint, profile, defaults, "text2img") : "";
    return inpaintError ? `F.1 Inpaint：${inpaintError}` : "";
}

export function screenStructureControls(config: AiConfig, model: string, settings: ScreenGenerationSettings, hasMask: boolean): { primary?: ControlNetParameters; secondary?: ControlNetParameters } | { error: string } {
    if (screenUsesStandardImageModel(config, model)) return {};
    const { defaults } = screenModelDefaults(config, model);
    const profile = modelCapabilityConfigFor(config, model).image?.controlNet;
    if (screenUsesF1StructureControls(config, model)) {
        const error = screenF1ControlError(profile, defaults, hasMask);
        if (error) return { error };
        const { inpaint, canny } = screenF1StructurePreset;
        return hasMask ? { primary: inpaint, secondary: canny } : { primary: canny };
    }
    const primary = screenControlParameters(hasMask ? settings : screenSettingsForUVOnly(config, model, settings));
    if (!hasMask && controlNetType(primary) === "inpaint") return { error: "当前模型需要显示范围蒙版，请添加蒙版或切换模型" };
    const error = controlNetConfigurationError(primary, profile, defaults, "text2img");
    return error ? { error } : { primary };
}

export function screenPickerConfig(config: AiConfig): AiConfig {
    const models = screenModels(config);
    const allowed = new Set(models);
    // ModelPicker rebuilds its options from channels, so its source catalog must
    // carry the same screen-specific restrictions as the visible model arrays.
    const channels = config.channels.flatMap((channel) => {
        const channelModels = channel.models.filter((model) => allowed.has(encodeChannelModel(channel.id, modelOptionName(model))));
        if (!channelModels.length) return [];
        return [{ ...channel, models: channelModels, modelCosts: channel.modelCosts?.filter((cost) => allowed.has(encodeChannelModel(channel.id, cost.model))) }];
    });
    return { ...config, channels, models, imageModels: models };
}

export function screenSettingsWithDefaultLora(config: AiConfig, model: string, settings: ScreenGenerationSettings): ScreenGenerationSettings {
    if (settings.additionalNetwork !== undefined) return settings;
    const { defaults, protocol } = screenModelDefaults(config, model);
    if (protocol !== "liblib-image") return settings;
    if (defaults.additionalNetwork !== undefined) return { ...settings, additionalNetwork: parseLiblibLoras(defaults.additionalNetwork) };
    const profile = modelCapabilityConfigFor(config, model).image?.lora;
    if (defaults.family !== "f1" || !profile?.supported || profile.baseModel !== "f1" || profile.maxNetworks < 1) return settings;
    const lora = profile.models.find((item) => item.baseModel === "f1" && liblibLoraModelId(item.id) === screenF1LoraId);
    return lora ? { ...settings, additionalNetwork: parseLiblibLoras([{ modelId: lora.id, weight: lora.defaultWeight }]) } : settings;
}

export function screenDefaultSettings(config: AiConfig, model: string): ScreenGenerationSettings {
    const { defaults, protocol } = screenModelDefaults(config, model);
    const number = (key: string, fallback: number) => (typeof defaults[key] === "number" && Number.isFinite(defaults[key]) ? (defaults[key] as number) : fallback);
    const controls = modelCapabilityConfigFor(config, model).image?.controlNet;
    const inpaintProcessor = protocol === "liblib-image" && controls?.supported ? controlNetPreprocessors(controls, "inpaint").find((processor) => controlNetModels(controls, "inpaint", defaults, processor.id).length) : undefined;
    const controlType = inpaintProcessor ? "inpaint" : controlNetDefaultType(controls, defaults);
    const preprocessor = inpaintProcessor || controlNetDefaultPreprocessor(controls, controlType, defaults);
    // Keep defaults for base inference; Inpaint uses the catalog's recommendation order.
    const controlModel = inpaintProcessor ? controlNetModels(controls, controlType, defaults, inpaintProcessor.id)[0]?.id || "" : controlNetDefaultModel(controls, controlType, defaults, preprocessor?.id);
    return {
        controlType,
        preprocessor: preprocessor?.id || "",
        processorParameters: Object.fromEntries((preprocessor?.parameters || []).map((parameter) => [parameter.name, parameter.default])),
        controlModel,
        strength: controlType === "inpaint" ? 1 : 0.9,
        start: 0,
        end: controlType === "inpaint" ? 1 : 0.9,
        pixelPerfect: controlType !== "inpaint",
        lowThreshold: 100,
        highThreshold: 200,
        resolution: 1024,
        steps: number("steps", 20),
        sampler: number("sampler", 15),
        cfgScale: number("cfgScale", 7),
        seed: number("seed", -1),
        denoisingStrength: number("denoisingStrength", 0.75),
        negativePrompt: String(defaults.negativePrompt ?? "text, watermark, logo, blurry, low quality"),
    };
}

export function screenControlParameters(settings: ScreenGenerationSettings): ControlNetParameters {
    const preprocessor = settings.preprocessor ?? "canny";
    return {
        ...(settings.controlType ? { controlType: settings.controlType } : {}),
        preprocessor,
        model: settings.controlModel,
        strength: settings.strength,
        start: settings.start,
        end: settings.end,
        pixelPerfect: settings.pixelPerfect ?? true,
        ...screenControlCoordinates,
        ...(preprocessor === "canny" ? { canny: { resolution: settings.resolution, lowThreshold: settings.lowThreshold, highThreshold: settings.highThreshold } } : { processorParameters: settings.processorParameters || {} }),
    };
}

export function screenSettingsFromControl(settings: ScreenGenerationSettings, parameters: ControlNetParameters): ScreenGenerationSettings {
    return {
        ...settings,
        controlType: controlNetType(parameters),
        preprocessor: parameters.preprocessor,
        controlModel: parameters.model,
        strength: parameters.strength,
        start: parameters.start,
        end: parameters.end,
        pixelPerfect: parameters.pixelPerfect,
        processorParameters: parameters.processorParameters ? { ...parameters.processorParameters } : undefined,
        resolution: parameters.canny?.resolution ?? settings.resolution,
        lowThreshold: parameters.canny?.lowThreshold ?? settings.lowThreshold,
        highThreshold: parameters.canny?.highThreshold ?? settings.highThreshold,
    };
}

export function screenSettingsFromControlSelection(settings: ScreenGenerationSettings, parameters: ControlNetParameters, previousSettings = settings): ScreenGenerationSettings {
    const selectsInpaint = controlNetType(parameters) === "inpaint" && controlNetType(screenControlParameters(previousSettings)) !== "inpaint";
    return screenSettingsFromControl(settings, selectsInpaint ? { ...parameters, strength: 1, start: 0, end: 1, pixelPerfect: false } : parameters);
}

function screenSettingsForUVOnly(config: AiConfig, model: string, settings: ScreenGenerationSettings): ScreenGenerationSettings {
    const parameters = screenControlParameters(settings);
    if (controlNetType(parameters) !== "inpaint") return settings;
    const controls = modelCapabilityConfigFor(config, model).image?.controlNet;
    if (!controls?.supported) return settings;
    const { defaults } = screenModelDefaults(config, model);
    const profile = {
        ...controls,
        preprocessors: controlNetPreprocessors(controls)
            .filter((processor) => !processor.modes?.length || processor.modes.includes("text2img"))
            .map((processor) => processor.id),
    };
    const preferred = controlNetDefaultType(profile, defaults);
    const candidates = [
        preferred,
        ...controlNetTypes(profile)
            .map((type) => type.id)
            .filter((type) => type !== preferred),
    ];
    const replacement = candidates.find((type) => type !== "inpaint" && !controlNetTypeUnavailableReason(type, profile, defaults));
    if (!replacement) return settings;
    const next = switchControlNetType(parameters, replacement, profile, defaults);
    return screenSettingsFromControl(settings, { ...next, strength: 0.9, start: 0, end: 0.9, pixelPerfect: true });
}

export function screenProviderOptions(config: AiConfig, model: string, settings: ScreenGenerationSettings) {
    const { defaults, protocol } = screenModelDefaults(config, model);
    const options: Record<string, unknown> = { ...defaults };
    if (protocol === "liblib-image") {
        Object.assign(options, {
            steps: settings.steps,
            sampler: settings.sampler,
            cfgScale: settings.cfgScale,
            seed: settings.seed,
            denoisingStrength: settings.denoisingStrength,
            negativePrompt: settings.negativePrompt,
            additionalNetwork: parseLiblibLoras(screenSettingsWithDefaultLora(config, model, settings).additionalNetwork),
        });
        options.templateUuid = defaults.textToImageTemplateUuid || defaults.templateUuid;
        delete options.inpaintMaskMode;
    }
    return { [protocol]: options };
}

export function screenSettingsFromProvider(settings: ScreenGenerationSettings, provider: Record<string, unknown>): ScreenGenerationSettings {
    const next = { ...settings };
    for (const key of ["steps", "sampler", "cfgScale", "seed", "denoisingStrength"] as const) if (typeof provider[key] === "number") next[key] = provider[key] as number;
    if (typeof provider.negativePrompt === "string") next.negativePrompt = provider.negativePrompt;
    if (provider.additionalNetwork !== undefined) next.additionalNetwork = parseLiblibLoras(provider.additionalNetwork);
    return next;
}

export function screenSettingsForModel(config: AiConfig, model: string, settings: ScreenGenerationSettings): ScreenGenerationSettings {
    const defaults = screenDefaultSettings(config, model);
    return settings.additionalNetwork === undefined ? defaults : { ...defaults, additionalNetwork: structuredClone(settings.additionalNetwork) };
}
