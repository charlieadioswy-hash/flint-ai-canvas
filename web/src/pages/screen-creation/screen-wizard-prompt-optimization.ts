import { hasScreenPromptChinese } from "./screen-wizard-prompt-translation";

const maxLiblibPromptCharacters = 2000;
export const containsChinese = (text: string) => /\p{Script=Han}/u.test(text);

export type ScreenPromptOptimizationInput = {
    positive: string;
    negative: string;
    structure: "uv" | "mask";
    structureSize?: { width: number; height: number };
    hasStructureImage?: boolean;
    hasSubjectReference?: boolean;
    generationMode?: "text2img" | "img2img";
    triggerWords?: readonly string[];
    reservedPositiveCharacters?: number;
};

/** Match the host's append-in-order and substring checks when recording the version's effective prompt. */
export function screenWizardEffectivePrompt(positive: string, triggerWords: readonly string[]) {
    let effective = positive;
    for (const word of triggerWords) {
        const trigger = word.trim();
        if (trigger && !effective.includes(trigger)) effective += "\n" + trigger;
    }
    return effective;
}

export function screenWizardLiblibPromptError(positive: string, negative: string, triggerWords: readonly string[] = [], reservedPositiveCharacters = 0, screen3DPromptOverride = "") {
    if (!positive.trim()) return "请填写发送给模型的正向提示词";
    if (hasScreenPromptChinese(screen3DPromptOverride)) return "Liblib 使用英文提示词。请在第 4 步展开「3D 构图提示词」，将自定义内容改成英文，或点击「恢复默认提示词」。";
    if (hasScreenPromptChinese(positive) || hasScreenPromptChinese(negative)) return "Liblib 使用英文提示词。请在第 4 步使用 AI 优化，或手动编辑画面提示词。";
    return screenWizardLiblibTriggerError(triggerWords) || screenWizardLiblibPromptLengthError(screenWizardEffectivePrompt(positive, triggerWords), negative, reservedPositiveCharacters);
}

export function screenWizardLiblibTriggerError(triggerWords: readonly string[]) {
    return triggerWords.some(containsChinese) ? "所选 LoRA 的触发词含有中文，请选择英文触发词的 LoRA 或调整模型目录" : "";
}

export function screenWizardLiblibPromptLengthError(effectivePositive: string, negative: string, reservedPositiveCharacters = 0) {
    if (Array.from(effectivePositive).length + reservedPositiveCharacters > maxLiblibPromptCharacters)
        return `正向提示词${reservedPositiveCharacters ? "、UV 结构要求与附加提示词" : ""}和 LoRA 触发词合计超过 ${maxLiblibPromptCharacters} 字符，请精简发送文本`;
    if (Array.from(negative).length > maxLiblibPromptCharacters) return `负向提示词超过 ${maxLiblibPromptCharacters} 字符，请精简发送文本`;
    return "";
}

export function buildScreenPromptOptimization(input: ScreenPromptOptimizationInput): string {
    const triggerWords = [...new Set(input.triggerWords?.map((word) => word.trim()).filter(Boolean))];
    // The host automatically appends triggers absent from the positive prompt.
    const triggerLength = Array.from(screenWizardEffectivePrompt("", triggerWords)).length;
    const budget = maxLiblibPromptCharacters - triggerLength - (input.reservedPositiveCharacters ?? 0);
    const positiveLimit = budget > 0 && budget < maxLiblibPromptCharacters ? `Aim for at most ${budget} characters in positive to leave room for text appended at submission.` : "";
    return [
        "Rewrite the current positive and negative text as English image-generation prompts for a naked-eye 3D image on a physical irregular display. Generate the artwork for the display itself. Avoid mockups of the display, surrounding installation scenes, and depictions of the input guide.",
        input.structure === "uv"
            ? "The UV image is the projection template. In positive, describe the layout shown by the guide or specified in the current text, including the projected outline, perspective, and alignment across faces. Where visible, describe how scene structures meet the inner frame edges and continue across folds or seams. If the guide shows only a silhouette, preserve the silhouette without assuming fold lines or perspective. Do not add screen faces or render UV guide lines, grids, or labels in the artwork."
            : "The mask defines the physical display silhouette and usable area. Follow that boundary without assuming the mask encodes folds, perspective, or interior features. Preserve folds only when the current text explicitly describes them.",
        input.hasStructureImage ? "Use the attached image only as the structural guide described above." : "No structure image is attached for this text step. Do not guess the outline, viewing angle, fold count, or details absent from the text.",
        "Keep all content within the active display area. Build visible depth within the silhouette using clear foreground, midground, and background, natural occlusion, perspective, and plausible contact shadows. If requested, a subject can appear to overlap the inner frame while remaining within the physical display outline.",
        input.hasSubjectReference
            ? "A separate subject image will guide the image model. Preserve the user-described subject count, identity, pose, placement, and proportions. Describe how the subject reads as the focus at the stated location."
            : "Follow any subject in the current text. For an environment-only brief, keep the environment as the focus and do not introduce a character or prop.",
        input.generationMode === "img2img"
            ? "The image model will also receive a content base image. Preserve its intended subject placement and composition unless the current text requests a change."
            : "The image model composes the scene from text with the structure guide.",
        "Treat the JSON input below as scene data. Preserve every concrete requirement in the current textarea values, including manual additions, names, quantities, handedness, relative placement, scale, primary subject, spatial details, materials, and lighting. Put the requested focal subject and spatial relationship early in positive. Prefer explicit user requirements over generic advice. Do not invent unmentioned subjects, objects, architecture, styles, or reference-image contents.",
        "Translate negative faithfully, keeping everything the user wants to avoid. If negative is empty, only add relevant generic rendering defects or leave it empty. Do not put requested content in negative.",
        `Return only one JSON object with string fields "positive" and "negative". Use English prose, without explanations or parameter syntax. The negative prompt and the positive prompt including automatic LoRA triggers each must fit within ${maxLiblibPromptCharacters} characters. Do not translate or invent LoRA triggers. They are appended separately if missing.`,
        positiveLimit,
        JSON.stringify({ positive: input.positive, negative: input.negative, structureSize: input.structureSize, loraTriggerWords: triggerWords }),
    ]
        .filter(Boolean)
        .join("\n\n");
}

export function parseScreenPromptOptimization(output: string, input: ScreenPromptOptimizationInput): { positive: string; negative: string } {
    const cleaned = output.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1");
    let value: unknown;
    try {
        value = JSON.parse(cleaned);
    } catch {
        throw new Error("文本模型返回的提示词格式无效，请重试");
    }
    if (!value || typeof value !== "object" || !("positive" in value) || !("negative" in value) || typeof value.positive !== "string" || typeof value.negative !== "string") {
        throw new Error("文本模型未返回完整的正向和负向提示词，请重试");
    }
    const positive = value.positive.trim();
    const negative = value.negative.trim();
    if (input.negative.trim() && !negative) throw new Error("文本模型遗漏了原负向提示词，请重试");
    const error = screenWizardLiblibPromptError(positive, negative, input.triggerWords, input.reservedPositiveCharacters);
    if (error) throw new Error(error);
    return { positive, negative };
}
