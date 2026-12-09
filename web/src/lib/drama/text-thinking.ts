import { dramaChoiceKey } from "@/lib/drama/model-choice";
import { THINKING_LEVELS, type ThinkingLevel, type ThinkingRequest } from "@/lib/text-thinking";
import type { DramaModelCatalog, DramaModels, DramaTextThinking } from "@/services/api/drama";

const STEP_MODEL = { plan: "text", bible: "bibleText", script: "scriptText", prompt: "promptText" } as const;
export type DramaTextStep = keyof typeof STEP_MODEL;
type DramaTextSettings = { models?: Partial<DramaModels>; textThinking?: DramaTextThinking };
const TEXT_STEPS = Object.keys(STEP_MODEL) as DramaTextStep[];

function textModelKey(step: DramaTextStep, models?: Partial<DramaModels>) {
    return dramaChoiceKey(models?.[STEP_MODEL[step]]) || dramaChoiceKey(models?.text);
}

export function needsDramaTextThinkingCatalog(settings: DramaTextSettings, previousModels: Partial<DramaModels> | undefined): boolean {
    return TEXT_STEPS.some((step) => !settings.textThinking?.[step] || textModelKey(step, settings.models) !== textModelKey(step, previousModels));
}

export function dramaTextThinkingLevels(step: DramaTextStep, models: Partial<DramaModels> | undefined, catalog?: DramaModelCatalog): ThinkingLevel[] | undefined {
    const modelKey = textModelKey(step, models) || dramaChoiceKey(catalog?.defaults?.text);
    if (!modelKey) return undefined;
    const model = catalog?.options.text?.find((option) => dramaChoiceKey(option.choice) === modelKey);
    if (!model) return undefined;
    const levels = model.thinkingLevels;
    return levels ? THINKING_LEVELS.filter((level) => levels.includes(level)) : ["off"];
}

export function resolveDramaTextThinkingLevel(saved: ThinkingRequest | undefined, levels: ThinkingLevel[] | undefined): ThinkingRequest | undefined {
    if (!levels || saved === "auto" || saved === "deep" || (saved && levels.includes(saved))) return saved;
    if (saved === "off" && levels.length) return levels[0];
    return levels.at(-1) ?? "auto";
}

/** 保存编辑器所显示的具体档位。 */
export function withDramaTextThinkingDefaults<T extends DramaTextSettings>(settings: T, catalog?: DramaModelCatalog): T {
    const changes: DramaTextThinking = {};
    for (const step of TEXT_STEPS) {
        const saved = settings.textThinking?.[step];
        const level = resolveDramaTextThinkingLevel(saved, dramaTextThinkingLevels(step, settings.models, catalog));
        if (level && level !== saved) changes[step] = level;
    }
    return Object.keys(changes).length ? { ...settings, textThinking: { ...settings.textThinking, ...changes } } : settings;
}
