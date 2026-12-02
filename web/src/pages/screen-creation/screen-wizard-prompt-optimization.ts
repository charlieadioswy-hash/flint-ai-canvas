import { screenUVGeometryPrompt, type ScreenUVGeometry } from "@/lib/canvas/irregular-screen-geometry";
import { hasScreenPromptChinese } from "./screen-wizard-prompt-translation";

const maxLiblibPromptCharacters = 2000;
export const containsChinese = (text: string) => /\p{Script=Han}/u.test(text);

export type ScreenPromptReferenceRole = "structure" | "subject" | "content";

export type ScreenPromptOptimizationInput = {
    positive: string;
    negative: string;
    structuredPositive?: string;
    supportsNegative?: boolean;
    structure: "uv" | "mask";
    geometry?: ScreenUVGeometry;
    hasSubjectReference?: boolean;
    attachedReferenceRoles?: readonly ScreenPromptReferenceRole[];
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

export function screenWizardLiblibPromptError(positive: string, negative: string, triggerWords: readonly string[] = [], reservedPositiveCharacters = 0) {
    if (!positive.trim()) return "请填写发送给模型的正向提示词";
    if (hasScreenPromptChinese(positive) || hasScreenPromptChinese(negative)) return "Liblib 使用英文提示词。请在第 4 步使用 AI 优化，或手动编辑画面提示词。";
    return screenWizardLiblibTriggerError(triggerWords) || screenWizardLiblibPromptLengthError(screenWizardEffectivePrompt(positive, triggerWords), negative, reservedPositiveCharacters);
}

export function screenWizardLiblibTriggerError(triggerWords: readonly string[]) {
    return triggerWords.some(containsChinese) ? "所选 LoRA 的触发词含有中文，请选择英文触发词的 LoRA 或调整模型目录" : "";
}

export function screenWizardLiblibPromptLengthError(effectivePositive: string, negative: string, reservedPositiveCharacters = 0) {
    if (Array.from(effectivePositive).length + reservedPositiveCharacters > maxLiblibPromptCharacters) return `正向提示词${reservedPositiveCharacters ? "、UV 结构要求" : ""}和 LoRA 触发词合计超过 ${maxLiblibPromptCharacters} 字符，请精简发送文本`;
    if (Array.from(negative).length > maxLiblibPromptCharacters) return `负向提示词超过 ${maxLiblibPromptCharacters} 字符，请精简发送文本`;
    return "";
}

export function buildScreenPromptOptimization(input: ScreenPromptOptimizationInput): string {
    const attachedRoles = input.attachedReferenceRoles ?? [];
    const roleInstructions = {
        structure: input.structure === "uv" ? "the UV projection guide. Use it only for the screen geometry and visible structural landmarks." : "the display-area mask. Use only its visible silhouette and openings.",
        subject: "the subject reference. Use it for subject identity, count, pose, silhouette, material, and relative proportions. Ignore its background, staging and camera geometry.",
        content: "the content base image. Use it for the scene content and its intended arrangement, adapting it to the screen projection.",
    };
    const referenceInstructions = attachedRoles.map((role, index) => `Image ${index + 1} is ${roleInstructions[role]}`).join(" ");
    const supportsNegative = input.supportsNegative !== false;
    const triggerWords = [...new Set(input.triggerWords?.map((word) => word.trim()).filter(Boolean))];
    // The host automatically appends triggers absent from the positive prompt.
    const triggerLength = Array.from(screenWizardEffectivePrompt("", triggerWords)).length;
    const budget = maxLiblibPromptCharacters - triggerLength - (input.reservedPositiveCharacters ?? 0);
    const positiveLimit = supportsNegative && budget > 0 && budget < maxLiblibPromptCharacters ? `Aim for at most ${budget} characters in positive to leave room for text appended at submission.` : "";
    return [
        "Optimize the supplied brief as English image-generation prompts for naked-eye 3D artwork that fills the active display area. Write for the artwork itself, with no installation mockup or visible guide markings.",
        input.structure === "uv"
            ? "The UV working image is the projection template. Its visible geometry takes priority over conflicting scene text and other reference images. It controls the projected outline, orientation, perspective, and alignment across faces. Use clearly visible structural cues to place the intended scene elements, and continue corresponding edges across visible folds. A silhouette alone gives no interior geometry."
            : "The mask defines the physical display silhouette and usable area. Use it only for the boundary and openings. Infer no folds, vanishing points, or interior features from it. Use the brief for explicitly stated interior geometry.",
        referenceInstructions,
        !attachedRoles.includes("structure") && "No structure image is attached for this text step. Do not guess the outline, viewing angle, fold count, or details absent from the measured working geometry and brief.",
        input.geometry &&
            `Read-only working geometry, measured in the exact structure image sent to the image model: ${screenUVGeometryPrompt(input.geometry)} The image request prepends these constraints separately. Use them to place scene elements. Keep raster coordinates, boundary measurements and standalone geometry instructions out of the editable positive prompt. The contour points describe the outside boundary and do not identify interior seams.`,
        "Separate the foreground, focal subject, and recessed background. Name the objects in those layers and how their relative size, perspective and contact shadows make the depth visible. Keep the subject at the requested scale. Where occlusion or a pop-out is requested, state exactly which foreground part overlaps which inner edge, fold, or object, what remains visible behind it, and how that part points toward the viewer while staying inside the display silhouette.",
        input.hasSubjectReference || attachedRoles.includes("subject")
            ? "A separate subject image will guide the image model. Preserve the subject's count, identity, pose, and relative proportions from the brief and visible reference. Place it at the specified location and preserve the requested framing and visible contact with the scene."
            : "Follow any subject in the current text. For an environment-only brief, keep the environment as the focus and do not introduce a character or prop.",
        input.generationMode === "img2img" || attachedRoles.includes("content")
            ? "The image model will also receive a content base image. Preserve its intended subject placement and composition where compatible with the working geometry and current brief."
            : "The image model composes the scene from text with the structure guide.",
        "Treat the JSON below as scene data. The current positive field is authoritative for manual edits. Use structuredPositive to retain compatible details from the form. Preserve every concrete requirement, including counts, handedness, relative placement, scale, spatial details, materials and lighting. Put the focal subject and layout commitments early. Do not invent unmentioned subjects, objects, architecture, styles, or details that are absent from the references.",
        supportsNegative
            ? `Translate the user's negative text faithfully and keep it separate from the intended scene. Leave it empty when no negative constraint is needed. Each field must fit within ${maxLiblibPromptCharacters} characters, including automatic LoRA triggers appended to positive. Do not translate or invent trigger words.`
            : 'The image model accepts one prompt. Express the user\'s negative constraints and any essential failure prevention as concrete visible requirements in positive. Omit generic defect lists and return an empty string for "negative".',
        'Return only one JSON object with string fields "positive" and "negative". Use English prose without explanations or parameter syntax. Express observed details directly and avoid introducing new attachment numbers into the result.',
        positiveLimit,
        JSON.stringify({
            positive: input.positive,
            negative: input.negative,
            structuredPositive: input.structuredPositive !== input.positive ? input.structuredPositive?.trim() || undefined : undefined,
            loraTriggerWords: triggerWords,
        }),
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
    if (input.supportsNegative === false) {
        if (!positive) throw new Error("文本模型未返回正向提示词，请重试");
        if (negative) throw new Error("文本模型未将限制写入正向提示词，请重试");
        if (hasScreenPromptChinese(positive)) throw new Error("文本模型未返回英文提示词，请重试");
        return { positive, negative };
    }
    if (input.negative.trim() && !negative) throw new Error("文本模型遗漏了原负向提示词，请重试");
    const error = screenWizardLiblibPromptError(positive, negative, input.triggerWords, input.reservedPositiveCharacters);
    if (error) throw new Error(error);
    return { positive, negative };
}
