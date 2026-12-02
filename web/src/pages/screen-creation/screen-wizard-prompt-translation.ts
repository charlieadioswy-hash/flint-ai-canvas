// Canvas references, tool markers, model tags and existing English stay out of the translation task.
const PROMPT_LITERALS = /@\[(?:node|asset|skill|attachment|tool):[^\]]+\]|@(?:图片|图|参考图|视频|音频|文本|角色|绘图|区域)\d+|<lora:[^<>\r\n]+>|(?<!\d)\d*\p{Script=Latin}[\p{Script=Latin}\d]*(?:[._'-][\p{Script=Latin}\d]+)*/giu;
const CHINESE_PROSE = /(?:[\p{Script=Han}\d \t，。！？、；：“”‘’（）《》【】]|\.(?=\d))+/gu;
const HAN = /\p{Script=Han}/u;

type ScreenPromptChineseSpan = { start: number; text: string };

export function screenPromptChineseSpans(prompt: string): ScreenPromptChineseSpan[] {
    const spans: ScreenPromptChineseSpan[] = [];
    let offset = 0;
    function findSpans(end: number) {
        for (const match of prompt.slice(offset, end).matchAll(CHINESE_PROSE)) {
            if (!HAN.test(match[0])) continue;
            const prose = match[0].trimStart();
            spans.push({ start: offset + match.index + match[0].length - prose.length, text: prose.trimEnd() });
        }
    }
    for (const literal of prompt.matchAll(PROMPT_LITERALS)) {
        findSpans(literal.index);
        offset = literal.index + literal[0].length;
    }
    findSpans(prompt.length);
    return spans;
}

export function hasScreenPromptChinese(prompt: string): boolean {
    return screenPromptChineseSpans(prompt).length > 0;
}

function replaceChineseSpans(prompt: string, spans: readonly ScreenPromptChineseSpan[], replace: (span: ScreenPromptChineseSpan, index: number) => string): string {
    let result = "";
    let offset = 0;
    for (const [index, span] of spans.entries()) {
        result += prompt.slice(offset, span.start) + replace(span, index);
        offset = span.start + span.text.length;
    }
    return result + prompt.slice(offset);
}

export function screenPromptMinimumText(prompt: string): string {
    // Each translated span must contain at least one character. Ignore optional spacing for the length bound.
    return replaceChineseSpans(prompt, screenPromptChineseSpans(prompt), () => "#");
}

export function applyScreenPromptTranslations(prompt: string, spans: readonly ScreenPromptChineseSpan[], translations: readonly string[]): string {
    return replaceChineseSpans(prompt, spans, ({ start, text }, index) => {
        const translation = translations[index];
        const previous = prompt[start - 1] ?? "";
        const next = prompt[start + text.length] ?? "";
        const spaceBefore = /[\p{L}\p{N}\]>,.!?:;]/u.test(previous) && /^[\p{L}\p{N}]/u.test(translation);
        const spaceAfter = /[\p{L}\p{N},.!?:;]$/u.test(translation) && /[\p{L}\p{N}@<]/u.test(next);
        return `${spaceBefore ? " " : ""}${translation}${spaceAfter ? " " : ""}`;
    });
}
