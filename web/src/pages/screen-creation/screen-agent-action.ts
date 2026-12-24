import { canonicalize } from "json-canonicalize";
import { screenSceneDescription, screenWizardStepIssue, type ScreenWizardFields } from "@/lib/canvas/irregular-screen-fields";
import type { ScreenImage } from "@/services/irregular-screen-media";
import type { ScreenAgentReply } from "./screen-agent-task";
import type { ScreenCreationResult } from "./screen-creation-types";
import type { ScreenChatReference, ScreenPromptReferenceRole } from "./screen-wizard-prompt-task";

export function screenHasBrief(fields: ScreenWizardFields, hasStructure: boolean) {
    return !screenWizardStepIssue(1, fields, hasStructure) && !screenWizardStepIssue(3, fields, hasStructure);
}

// 多次精修可能挂在早于最近一次基础生图的版本下，按对话位置找“上图”。
export function screenChatResults(results: readonly ScreenCreationResult[], draftId: string) {
    return results
        .filter((item) => item.snapshot?.agentMessageCount !== undefined && (item.snapshot.draftId || "main") === draftId)
        .reverse()
        .sort((a, b) => a.snapshot!.agentMessageCount! - b.snapshot!.agentMessageCount! || (a.createdAt || "").localeCompare(b.createdAt || ""));
}

type ChatImage = { role: ScreenChatReference["role"]; image: ScreenImage; source?: ScreenChatReference["source"] };

// 同一轮兼顾新草稿和上次成图。优先保留主体、风格和结果图，原版素材与草稿相同时只发一次。
export function screenChatImages(
    references: readonly { role: ScreenPromptReferenceRole; image: ScreenImage }[],
    result: ScreenCreationResult | undefined,
    mask: ScreenImage | null,
    limits?: { maxImages: number; maxImageBytes: number },
    originals: readonly ChatImage[] = [],
): ChatImage[] {
    const draft: ChatImage[] = [...references];
    if (!limits) return draft;
    if (mask && (!limits.maxImageBytes || !mask.bytes || mask.bytes <= limits.maxImageBytes)) draft.push({ role: "mask", image: mask });
    if (!result?.storageKey || !result.width || !result.height || (limits.maxImageBytes && result.bytes && result.bytes > limits.maxImageBytes)) return draft.slice(0, limits.maxImages);
    const images: ChatImage[] = references.filter((ref) => ref.role !== "structure");
    if (images.length >= limits.maxImages) return images;
    images.unshift({ role: "result", image: { url: result.url, storageKey: result.storageKey, width: result.width, height: result.height, bytes: result.bytes } });
    for (const ref of originals) {
        const same = (other: ChatImage) => other.role === ref.role && other.image.storageKey === ref.image.storageKey;
        const index = images.findIndex(same);
        if (index >= 0) images[index] = { ...images[index], source: "shared" };
        else if (images.length < limits.maxImages) images.push({ ...ref, source: draft.some(same) ? "shared" : "original" });
    }
    for (const ref of draft) {
        if (images.length >= limits.maxImages) break;
        if (!images.some((other) => other.role === ref.role && other.image.storageKey === ref.image.storageKey)) images.push(ref);
    }
    return images;
}

export function planScreenAgentReply(fields: ScreenWizardFields, result: ScreenAgentReply, suggestion: Partial<ScreenWizardFields> | undefined, { changed, hasStructure }: { changed: boolean; hasStructure: boolean }) {
    const requested = result.intent === "generate";
    // 只调参数或追问时，保留待选版本，不能因为模型回显 base 就把它写入草稿。
    const settingsOnly = result.intent === "update" && !Object.keys(result.patch).length && result.settings !== undefined;
    const useSuggestion = !!suggestion && !settingsOnly && result.base !== "draft" && (result.base === "suggestion" || result.intent === "generate" || result.intent === "suggest" || result.intent === "update");
    const patch = result.intent === "answer" ? {} : { ...(useSuggestion ? suggestion : {}), ...result.patch };
    // 「场景描述」包含旧版单独存放的材质，防止覆盖后重复拼接。
    if (patch.space !== undefined && fields.finish?.trim() && patch.finish === undefined) {
        if (patch.space === screenSceneDescription(fields)) delete patch.space;
        else patch.finish = "";
    }
    if (!fields.useSubject && [patch.subject, patch.action, patch.scale, patch.position, patch.foreground, patch.midground, patch.background, patch.pop].some(Boolean)) patch.useSubject = true;
    const entries = Object.entries(patch).filter(([key, value]) => canonicalize(fields[key as keyof ScreenWizardFields] ?? null) !== canonicalize(value));
    const overwrites = entries.some(([key]) => {
        const before = fields[key as keyof ScreenWizardFields];
        return key === "useSubject" || (Array.isArray(before) ? before.length > 0 : !!before);
    });
    const manual = !!(fields.manualPrompt || fields.promptOverride);
    const changeRequested = requested || result.intent === "update";
    const offer = result.intent === "suggest" || result.intent === "generate";
    const canOffer = offer && screenHasBrief({ ...fields, ...patch }, hasStructure);
    const review = !!entries.length && (result.intent === "suggest" || (useSuggestion && !requested) || (manual && !useSuggestion) || (!changeRequested && (overwrites || !!suggestion)));
    const apply = entries.length && !changed && !review ? { ...patch, ...(manual ? { manualPrompt: false, promptOverride: "" } : {}) } : undefined;
    return {
        apply,
        proposal: !changed && review ? patch : undefined,
        keepSuggestion: !entries.length && !changed && !requested && (settingsOnly || result.intent === "answer" || result.base !== "draft"),
        generate: requested && !changed && !review,
        applySettings: changeRequested && !changed,
        offerGeneration: changed || result.intent === "answer" ? false : offer ? canOffer : result.offerGeneration,
    };
}
