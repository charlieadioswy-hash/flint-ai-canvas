// Annotation syntax can contain Chinese names even when the prompt prose is English.
const PROMPT_LITERALS = /@\[(?:node|asset|skill|attachment|tool):[^\]]+\]|@(?:图片|图|参考图|视频|音频|文本|角色|绘图|区域)\d+|<lora:[^<>\r\n]+>/giu;

export function hasScreenPromptChinese(prompt: string): boolean {
    return /\p{Script=Han}/u.test(prompt.replace(PROMPT_LITERALS, ""));
}
