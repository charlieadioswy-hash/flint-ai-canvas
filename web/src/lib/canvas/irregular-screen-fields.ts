import { screenUVGeometryPrompt, type ScreenUVGeometry } from "./irregular-screen-geometry";

export const maxLiblibScreenPromptCharacters = 2000;
export const screenProductionStyles: readonly string[] = ["3D卡通", "次世代写实", "真人写实", "动画三渲二"];
export const screenStyleTags: readonly string[] = ["可爱", "酷炫", "动物", "未来", "神话", "产品", "节日", "巨物化", "汽车"];

export type ScreenWizardFields = {
    scene: string;
    productionStyle?: string;
    styleTags?: string[];
    visualStyle?: string;
    frameMaterial: string;
    frameShape: string;
    space: string;
    subject: string;
    action?: string;
    traits: string[];
    position: string;
    scale: string;
    foreground: string;
    midground: string;
    background: string;
    pop: boolean;
    useSubject: boolean;
    lighting: string;
    atmosphere?: string;
    /** Historical drafts stored interior materials separately from the scene. */
    finish?: string;
    /** Older drafts recorded whether their subject was sent to image generation. */
    referenceMode?: "joint" | "structure";
    legacyPrompt: string;
    promptOverride: string;
    /** Older drafts used a nonempty override as the only signal for manual editing. */
    manualPrompt?: boolean;
};

export function emptyScreenWizardFields(): ScreenWizardFields {
    return {
        scene: "",
        frameMaterial: "",
        frameShape: "",
        space: "",
        subject: "",
        traits: [],
        position: "",
        scale: "",
        foreground: "",
        midground: "",
        background: "",
        pop: false,
        useSubject: true,
        lighting: "",
        legacyPrompt: "",
        promptOverride: "",
    };
}

export function screenSceneDescription(fields: ScreenWizardFields) {
    return fields.finish?.trim() ? [fields.space, "屏内材质：" + fields.finish.trim()].filter(Boolean).join("\n") : fields.space;
}

export function screenWizardPrompt(fields: ScreenWizardFields, language: "en" | "zh" = "en"): string {
    return fields.manualPrompt || fields.promptOverride.trim() ? fields.promptOverride : screenWizardStructuredPrompt(fields, language);
}

export const screenDisplayBoundaryConstraint = "MANDATORY. Lock the display outline, openings, and padding. All content MUST fit inside the active area. Never extend, crop, or resize the display.";

const displayMaskAreaConstraint = "The display mask defines the usable area and openings.";
const uvGeometryPrompt =
    "Preserve the fixed screen projection. Match its orientation, scale, and corners. Align fold lines, inner-frame edges, and floor, wall, ceiling or platform boundaries to the layout below. Continue matching edges across faces and omit guide lines.";

export function screenWizardAutomaticPrompt({ hasUV, geometry, geometryControlled }: { hasUV: boolean; geometry?: ScreenUVGeometry; geometryControlled?: boolean }, leadingPositive = "") {
    if (geometryControlled) {
        return ["Keep subjects and key props fully inside the visible area, clear of edges and openings.", leadingPositive, hasUV && "Keep objects continuous across visible folds and omit guide lines."].filter(Boolean).join("\n\n");
    }
    return [
        screenDisplayBoundaryConstraint,
        leadingPositive,
        hasUV ? uvGeometryPrompt : "Follow the active silhouette and openings. Compose the interior from the scene description.",
        hasUV && geometry?.hasMask && displayMaskAreaConstraint,
        geometry && screenUVGeometryPrompt(geometry),
    ]
        .filter(Boolean)
        .join("\n\n");
}

export function screenWizardStructuredPrompt(fields: ScreenWizardFields, language: "en" | "zh" = "en"): string {
    const zh = language === "zh";
    const parts = [
        [zh ? "画面主题" : "Scene", fields.scene],
        [zh ? "制作风格" : "Production style", fields.productionStyle || ""],
        [zh ? "类型标签" : "Style tags", fields.styleTags?.join(zh ? "、" : ", ") || ""],
        [zh ? "自定义画风" : "Visual style", fields.visualStyle || ""],
        [zh ? "场景描述" : "Space and depth", zh ? screenSceneDescription(fields) : fields.space],
        [zh ? "边框材质" : "Frame material", fields.frameMaterial],
        [zh ? "边框造型" : "Frame shape", fields.frameShape],
        ...(fields.useSubject
            ? [
                  [zh ? "主体" : "Subject", fields.subject],
                  [zh ? "动作" : "Action", fields.action || ""],
                  [zh ? "主体位置" : "Subject position", fields.position],
                  [zh ? "主体尺度" : "Subject scale", fields.scale],
                  [zh ? "前景" : "Foreground", fields.foreground],
                  [zh ? "中景" : "Midground", fields.midground],
                  [zh ? "远景" : "Background", fields.background],
              ]
            : []),
        [zh ? "光影" : "Lighting", fields.lighting],
        [zh ? "氛围" : "Atmosphere", fields.atmosphere || ""],
        ["Surface finish", zh ? "" : fields.finish || ""],
    ];
    const text = parts.filter(([, value]) => value.trim()).map(([key, value]) => key + (zh ? "：" : ": ") + value.trim());
    if (fields.useSubject && fields.pop) text.push(zh ? "主体探出内框平面，整体保持在屏幕轮廓内。" : "Let the subject extend in front of the inner frame while remaining inside the physical screen silhouette.");
    return [fields.legacyPrompt.trim(), ...text].filter(Boolean).join("\n");
}

export function screenWizardStepIssue(step: number, fields: ScreenWizardFields, hasUV: boolean): string | undefined {
    if (step === 1 && !hasUV) return "请上传屏幕结构图或透明蒙版。";
    if (fields.legacyPrompt.trim()) return;
    if (step === 3 && !fields.scene.trim()) return "请填写画面主题。";
}
