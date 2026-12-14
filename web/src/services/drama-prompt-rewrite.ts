import { DRAMA_IMAGE_REFERENCE_TOKEN } from "@/lib/drama/asset-references";
import { dramaChoiceToModel } from "@/lib/drama/model-choice";
import { DRAMA_CAST_REFERENCE_TOKEN, segmentPromptReferences } from "@/lib/drama/segment-prompt";
import type { DramaModelChoice, DramaSegment, DramaSegmentReference } from "@/services/api/drama";
import { runBackendGenerationTask } from "@/services/api/generation-task";
import type { AiConfig } from "@/stores/use-config-store";

function mentionCounts(text: string) {
    const counts = new Map<string, number>();
    const add = (key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);
    for (const [token] of text.matchAll(DRAMA_CAST_REFERENCE_TOKEN)) add(token);
    for (const [, number] of text.matchAll(DRAMA_IMAGE_REFERENCE_TOKEN)) add(`参考图${Number(number)}`);
    return counts;
}

// 与服务端的 resolveDramaSegmentPromptForReferences 一致，模型只看到编号或名称，不发送内部 ID。
function resolveCastMentions(text: string, refs: Map<string, DramaSegmentReference>, attachmentsOnly = false) {
    if (!refs.size) return text;
    return text.replace(/[（(]?@\[segment-cast:([^\]\r\n]+)\][）)]?/g, (match, id: string, offset: number) => {
        const ref = refs.get(`@[segment-cast:${id}]`);
        if (!ref) return match;
        const before = text.slice(0, offset).trimEnd();
        const after = text.slice(offset + match.length).trimStart();
        const wrapped = (match.startsWith("（") && match.endsWith("）")) || (match.startsWith("(") && match.endsWith(")"));
        const nearName = before.endsWith(ref.name) || after.startsWith(ref.name);
        if (ref.sent && !attachmentsOnly) {
            return match.replace(DRAMA_CAST_REFERENCE_TOKEN, () => (nearName && !wrapped ? `（${ref.label}）` : ref.label));
        }
        const replacement = nearName ? "" : ref.name.replace(DRAMA_IMAGE_REFERENCE_TOKEN, "参考素材");
        return wrapped ? replacement : match.replace(DRAMA_CAST_REFERENCE_TOKEN, () => replacement);
    });
}

export async function rewriteDramaVideoPrompt(input: {
    projectId: string;
    episodeId: string;
    segment: DramaSegment;
    prompt: string;
    instruction: string;
    model: DramaModelChoice;
    config: AiConfig;
    signal: AbortSignal;
    onTextDelta?: (text: string) => void;
    preserveMentions?: boolean;
}) {
    const prompt = input.prompt.trim();
    const instruction = input.instruction.trim();
    if (!prompt || !instruction) throw new Error("请填写原提示词和修改要求");
    if (Array.from(prompt).length > 12000 || Array.from(instruction).length > 2000) throw new Error("原提示词最多 12000 字，修改要求最多 2000 字");
    const model = dramaChoiceToModel(input.config, "text", input.model);
    if (!model) throw new Error("视频提示词文本模型不可用，请在制作设置中重新选择");
    const { request } = input.segment;
    const maxChars = Math.min(12000, request.promptMaxChars ? request.promptMaxChars - Array.from(request.header || "").length - (request.header ? 2 : 0) : 12000);
    if (maxChars <= 0) throw new Error("参考说明已超出模型提示词上限，请先减少本段参考素材");
    const referenceRule = request.referenceAttachmentsOnly ? "图片按普通附件发送。用人物、造型或道具名称指代图片，将原文中的参考图编号改为对应名称。" : "只使用本段实际发送的参考图编号，其余素材按名称和文字设定描述。";
    const castRefs = new Map<string, DramaSegmentReference>(
        segmentPromptReferences(input.segment)
            .filter((ref) => ref.castId)
            .map((ref) => [`@[segment-cast:${ref.castId}]`, ref]),
    );
    const subjects = input.preserveMentions ? [...castRefs].filter(([token]) => prompt.includes(token)).map(([token, ref]) => ({ token, name: ref.name })) : [];
    const subjectRule = subjects.length ? "原文中每次出现的资产标记须在对应位置原样保留，不用名称替代，即使同名也不可合并。" : "";
    const references = request.references.map(({ label, name, sent }) => (request.referenceAttachmentsOnly ? { name, sent } : { label, name, sent }));
    const result = await runBackendGenerationTask({
        projectId: input.projectId,
        mode: "text",
        config: {
            ...input.config,
            model,
            taskWorkflowProvider: "model",
            systemPrompt: `你是短剧视频提示词编辑。按用户修改要求改写当前提示词，只输出修改后的完整正文。保留未要求改变的剧情、人物身份、镜头顺序、时长和台词。${referenceRule}${subjectRule}用户要求弱化暴力或敏感描写时，改成非血腥、含蓄、适合公开呈现的镜头表达，不用谐音、编码或暗语规避审核。不输出解释、Markdown 代码围栏或系统自动附加的参考图说明。`,
        },
        prompt: JSON.stringify({ currentPrompt: prompt, instruction, seconds: request.seconds, maxChars, references, subjects: subjects.length ? subjects : undefined }),
        metadata: { source: "drama-prompt-rewrite", domainProjectId: input.projectId, episodeId: input.episodeId, segmentId: input.segment.id },
        signal: input.signal,
        onTextDelta: input.onTextDelta,
    });
    const rewritten = (result.text || "")
        .trim()
        .replace(/^```[^\n]*\n([\s\S]*?)\n```$/, "$1")
        .trim();
    if (!rewritten) throw new Error("AI 未返回提示词，请重新修改");
    for (const [token] of rewritten.matchAll(DRAMA_CAST_REFERENCE_TOKEN)) {
        const ref = castRefs.get(token);
        if (!ref) throw new Error("AI 返回了本段不存在的资产标记，请重新修改");
        if (input.preserveMentions && !prompt.includes(token)) throw new Error(`AI 候选新增了资产引用「${ref.name}」，原稿已保留`);
    }
    const slots = new Map(request.references.map((reference) => [reference.label.replace(/\s/g, ""), reference]));
    for (const match of rewritten.matchAll(DRAMA_IMAGE_REFERENCE_TOKEN)) {
        if (request.referenceAttachmentsOnly) throw new Error(`AI 返回了参考图${match[1]}，当前协议按附件发送图片，请按资产名称重新修改`);
        const ref = slots.get(`参考图${Number(match[1])}`);
        if (!ref) throw new Error(`AI 返回了本段不存在的参考图${match[1]}，请重新修改`);
        if (!ref.sent) throw new Error(`AI 引用了本段未附图的${ref.label}（${ref.name}），请按资产名称重新修改`);
    }
    const checkLength = (text: string) => {
        if (Array.from(text).length > 12000) throw new Error("提示词含资产引用超过 12000 字，原稿已保留");
        const body = resolveCastMentions(text, castRefs, request.referenceAttachmentsOnly);
        if (Array.from(body).length > maxChars) throw new Error(`AI 返回的提示词超过本段 ${maxChars} 字上限，请要求精简后重试`);
        return text;
    };
    if (!input.preserveMentions) return checkLength(rewritten);
    for (const reference of request.references) {
        if ((request.referenceAttachmentsOnly || !reference.sent) && reference.name && prompt.includes(reference.name) && !rewritten.includes(reference.name)) throw new Error(`AI 候选丢失了资产名称「${reference.name}」，原稿已保留`);
    }
    // 同一主体可在不同镜头反复出现，也可同时使用编号和身份标记。按相同口径逐次核对。
    const restore = (text: string) =>
        text.replace(DRAMA_IMAGE_REFERENCE_TOKEN, (match, number: string) => {
            const ref = slots.get(`参考图${Number(number)}`);
            const token = ref?.sent && ref.castId && `@[segment-cast:${ref.castId}]`;
            return token && prompt.includes(token) ? token : match;
        });
    const restored = restore(rewritten);
    const used = mentionCounts(restored);
    for (const [token, count] of mentionCounts(restore(prompt))) {
        if ((used.get(token) ?? 0) >= count) continue;
        const ref = castRefs.get(token);
        if (ref) throw new Error(`AI 候选丢失了资产引用「${ref.name}」，原稿已保留`);
        if (!request.referenceAttachmentsOnly && slots.get(token)?.sent) throw new Error(`候选稿漏掉了${token}，已保留原稿，请重试`);
    }
    // 原稿里未选为附件的主体仅用于写作。保存为覆盖稿时不能把它们变成必须附图的显式引用。
    const textOnly = new Map<string, DramaSegmentReference>();
    if (!input.segment.custom && prompt === input.segment.generated?.trim()) {
        const selected = new Set(request.references.map((ref) => ref.castId));
        for (const [token, ref] of castRefs) {
            if (!selected.has(ref.castId)) textOnly.set(token, ref);
        }
    }
    return checkLength(resolveCastMentions(restored, textOnly, true));
}
