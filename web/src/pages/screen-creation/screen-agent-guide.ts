import type { ScreenWizardFields } from "@/lib/canvas/irregular-screen-fields";
import type { ScreenAgentOptionalStep } from "@/lib/canvas/irregular-screen-workflow";

export const screenAgentQuestions = {
    structure: "先上传屏幕线稿或显示范围蒙版。线稿能确定折角和透视，蒙版能限定显示范围。",
    style: "希望采用哪种制作风格？可以点选一种，也可以描述画风或添加风格参考图。",
    scene: "屏幕里要呈现什么？用一句话告诉我画面主题。",
    composition: "主体和周围空间怎么安排？可以补充动作、前后景、边框材质和造型。",
    lighting: "想用什么光影和氛围？可以选一个预设，或写下你的想法。",
    ready: "画面信息已就绪。要按当前草稿生成一张图片吗？",
};

export type ScreenAgentStage = keyof typeof screenAgentQuestions;

// 进度以实际字段为准。提前提供的信息直接计入，删除结构图或主题时重新引导。
export function screenAgentStage(fields: ScreenWizardFields, hasStructure: boolean, hasStyle: boolean, skipped: readonly ScreenAgentOptionalStep[] = []): ScreenAgentStage {
    if (!hasStructure) return "structure";
    if (!fields.productionStyle && !fields.visualStyle?.trim() && !hasStyle && !skipped.includes("style")) return "style";
    if (!fields.scene.trim() && !fields.legacyPrompt.trim()) return "scene";
    const hasSpace = [fields.space, fields.frameShape, fields.frameMaterial].some((value) => value.trim());
    const hasSubject = fields.useSubject && (fields.pop || [fields.subject, fields.action, fields.position, fields.scale, fields.foreground, fields.midground, fields.background].some((value) => value?.trim()));
    if (!hasSpace && !hasSubject && !skipped.includes("composition")) return "composition";
    if (!fields.lighting.trim() && !fields.atmosphere?.trim() && !skipped.includes("lighting")) return "lighting";
    return "ready";
}

export function screenAgentStep(stage: ScreenAgentStage) {
    return stage === "structure" ? 1 : stage === "style" ? 2 : stage === "ready" ? 4 : 3;
}
