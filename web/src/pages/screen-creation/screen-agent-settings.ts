import { pickerModelDisplayName } from "@/components/model-picker";
import { imageSizeAllowed, modelCapabilityConfigFor } from "@/lib/model-capabilities";
import { modelCompatibilityError } from "@/lib/model-selection";
import { screenModelDefaults, screenModelError, screenReferenceSizes, screenSettingsForModel, screenSettingsFromControl, screenStructureControls, screenUsesF1StructureControls, screenWorkingSize } from "@/lib/canvas/irregular-screen-model";
import { liblibLoraConfigurationError, liblibLoraModelId, parseLiblibLoras } from "@/lib/canvas/liblib-lora";
import type { ScreenAdvancedSettings, ScreenStudioProps } from "./screen-creation-types";

type Agent = NonNullable<ScreenStudioProps["agent"]>;

const numeric = {
    steps: ["采样步数", 1, undefined, true],
    cfgScale: ["描述贴合程度", 0],
    sampler: ["采样器", 0, undefined, true],
    seed: ["种子", -1, undefined, true],
    strength: ["控制强度", 0, 2],
    start: ["控制开始", 0, 1],
    end: ["控制结束", 0, 1],
} as const;
const controlKeys = ["strength", "start", "end", "pixelPerfect"];
const labels = { imageModel: "基础模型", textModel: "文本模型", refinementModel: "精修模型", size: "生成尺寸", quality: "质量", imageResolution: "分辨率", deliveryWidth: "交付宽度", negativePrompt: "负向提示词", pixelPerfect: "完美像素", loras: "LoRA" };

function models(studio: ScreenStudioProps, agent: Agent) {
    const hasMask = !!(studio.effectiveMaskStorageKey || studio.effectiveMaskUrl);
    return {
        imageModel: studio.config.models.filter((value) => !screenModelError(studio.config, value, hasMask)).map((value) => ({ value, name: pickerModelDisplayName(studio.config, value) })),
        textModel: agent.choices.filter((value) => !modelCompatibilityError(agent.config, value, agent.requirements)).map((value) => ({ value, name: pickerModelDisplayName(agent.config, value) })),
        refinementModel: agent.refiner.choices.map((value) => ({ value, name: pickerModelDisplayName(agent.config, value) })),
    };
}

// 只给文字模型公开名称和本页可编辑的值。渠道标识和请求配置留在本地。
export function screenAgentSettings(studio: ScreenStudioProps, agent: Agent) {
    const choices = models(studio, agent);
    const { profile, advanced, config, model } = studio;
    const liblib = model && screenModelDefaults(config, model).protocol === "liblib-image";
    const lora = profile?.lora;
    return {
        imageModel: model && pickerModelDisplayName(config, model),
        textModel: agent.model && pickerModelDisplayName(agent.config, agent.model),
        refinementModel: agent.refiner.model && pickerModelDisplayName(agent.config, agent.refiner.model),
        size: studio.modelSize || studio.size,
        deliveryWidth: studio.deliveryWidth,
        quality: profile?.quality.supported ? studio.quality : undefined,
        imageResolution: profile?.resolution.supported ? studio.imageResolution : undefined,
        ...(liblib && {
            steps: advanced.steps,
            sampler: advanced.sampler,
            seed: advanced.seed,
            cfgScale: advanced.cfgScale,
            negativePrompt: advanced.negativePrompt,
            ...(!studio.fixedStructureControls && { strength: advanced.strength, start: advanced.start, end: advanced.end, pixelPerfect: advanced.pixelPerfect }),
            loras: advanced.additionalNetwork?.map((item) => ({ name: lora?.models.find((m) => liblibLoraModelId(m.id) === item.modelId)?.name, weight: item.weight })),
        }),
        choices: {
            imageModel: choices.imageModel.map((item) => item.name),
            textModel: choices.textModel.map((item) => item.name),
            refinementModel: choices.refinementModel.map((item) => item.name),
            size: profile && screenReferenceSizes(profile),
            customSize: profile?.size.allowCustom,
            deliveryWidth: [1280, 1920],
            quality: profile?.quality.supported ? profile.quality.values : undefined,
            imageResolution: profile?.resolution.supported ? profile.resolution.values : undefined,
            loras: lora?.supported ? lora.models.filter((m) => m.baseModel === lora.baseModel).map((m) => m.name) : undefined,
        },
    };
}

function uniqueOption<T extends { name: string }>(options: readonly T[], name: unknown, label: string) {
    const matches = options.filter((item) => item.name === name);
    if (matches.length !== 1) throw new Error(label + "不可用或名称不唯一，请在生成参数中核对。");
    return matches[0];
}

// 先核对整组变更，再调用和表单相同的处理函数，避免一项不合法时已经改动其他设置。
export function planScreenAgentSettings(studio: ScreenStudioProps, agent: Agent, raw: unknown) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("无法识别生成设置。");
    const values = raw as Record<string, unknown>;
    const available = models(studio, agent);
    const { config } = studio;
    const imageModel = values.imageModel === undefined ? studio.model : uniqueOption(available.imageModel, values.imageModel, labels.imageModel).value;
    const textModel = values.textModel === undefined ? agent.model : uniqueOption(available.textModel, values.textModel, labels.textModel).value;
    const refinementModel = values.refinementModel === undefined ? agent.refiner.model : uniqueOption(available.refinementModel, values.refinementModel, labels.refinementModel).value;
    const switching = imageModel !== studio.model;
    const profile = switching ? modelCapabilityConfigFor(config, imageModel).image : studio.profile;
    const liblib = imageModel && screenModelDefaults(config, imageModel).protocol === "liblib-image";
    let advanced: Partial<ScreenAdvancedSettings> = {};
    const summary: string[] = [];
    let size: string | undefined, quality: string | undefined, resolution: string | undefined, deliveryWidth: number | undefined;
    for (const [key, value] of Object.entries(values)) {
        const label = Object.hasOwn(numeric, key) ? numeric[key as keyof typeof numeric][0] : Object.hasOwn(labels, key) ? labels[key as keyof typeof labels] : undefined;
        if (!label) throw new Error("当前对话不支持这项设置，请打开生成参数查看。");
        const invalid = new Error(label + "不在当前模型允许的范围内。");
        if (key === "deliveryWidth") {
            if (value !== 1280 && value !== 1920) throw invalid;
            deliveryWidth = value;
        } else if (key === "size") {
            if (typeof value !== "string" || !profile || profile.size.parameter === "none" || !screenWorkingSize(value) || !imageSizeAllowed(profile, value)) throw invalid;
            size = value;
        } else if (key === "quality" || key === "imageResolution") {
            const spec = key === "quality" ? profile?.quality : profile?.resolution;
            if (!spec?.supported || typeof value !== "string" || !spec.values.includes(value)) throw invalid;
            if (key === "quality") quality = value;
            else resolution = value;
        } else if (key !== "imageModel" && key !== "textModel" && key !== "refinementModel") {
            if (!liblib || (controlKeys.includes(key) && screenUsesF1StructureControls(config, imageModel))) throw invalid;
            if (key === "negativePrompt") {
                if (typeof value !== "string") throw invalid;
                advanced.negativePrompt = value.trim();
            } else if (key === "pixelPerfect") {
                if (typeof value !== "boolean") throw invalid;
                advanced.pixelPerfect = value;
            } else if (key === "loras") {
                const lora = profile?.lora;
                if (!Array.isArray(value)) throw invalid;
                advanced.additionalNetwork = parseLiblibLoras(
                    value.map((item) => {
                        if (!item || typeof item !== "object" || typeof item.name !== "string") throw invalid;
                        return { modelId: uniqueOption(lora?.models || [], item.name, label).id, weight: item.weight };
                    }),
                );
                const issue = liblibLoraConfigurationError(advanced.additionalNetwork, lora, "liblib-image");
                if (issue) throw new Error(issue);
            } else {
                const field = key as keyof typeof numeric;
                const [, min, max, integer] = numeric[field];
                if (typeof value !== "number" || !Number.isFinite(value) || value < min || (max !== undefined && value > max) || (integer && !Number.isSafeInteger(value))) throw invalid;
                advanced[field] = value;
            }
        }
        summary.push(label + " " + (key === "loras" ? advanced.additionalNetwork!.length + " 项" : typeof value === "boolean" ? (value ? "开启" : "关闭") : String(value) || "已清空"));
    }
    if (Object.keys(values).some((key) => controlKeys.includes(key))) {
        // 同时切换模型时，要按新模型的线稿/蒙版控制单元修改，不能沿用旧模型的控制类型。
        if (switching) {
            const defaults = screenSettingsForModel(config, imageModel, studio.advanced);
            const controls = screenStructureControls(config, imageModel, defaults, !!(studio.effectiveMaskStorageKey || studio.effectiveMaskUrl));
            if ("error" in controls) throw new Error(controls.error);
            if (controls.primary) advanced = { ...screenSettingsFromControl(defaults, controls.primary), ...advanced };
        }
        if ((advanced.start ?? studio.advanced.start) >= (advanced.end ?? studio.advanced.end)) throw new Error("控制结束时点必须晚于开始时点。");
    }
    return {
        summary: summary.join("、"),
        imageModel,
        textModel,
        size,
        apply() {
            if (switching) studio.setModel(imageModel, advanced);
            else if (Object.keys(advanced).length) studio.setAdvanced(advanced);
            if (textModel !== agent.model) agent.setModel(textModel);
            if (refinementModel !== agent.refiner.model) agent.refiner.setModel(refinementModel);
            if (size || quality || resolution) studio.setSize(size, quality, resolution);
            if (deliveryWidth) studio.setDeliveryWidth(deliveryWidth);
        },
    };
}
