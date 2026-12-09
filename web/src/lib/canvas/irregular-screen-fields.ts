import { screenUVGeometryPrompt, type ScreenUVGeometry } from "./irregular-screen-geometry";

export const maxLiblibScreenPromptCharacters = 2000;

export type ScreenWizardFields = {
    scene: string;
    frameMaterial: string;
    frameShape: string;
    space: string;
    subject: string;
    traits: string[];
    position: string;
    scale: string;
    foreground: string;
    midground: string;
    background: string;
    pop: boolean;
    useSubject: boolean;
    lighting: string;
    finish: string;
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
        finish: "",
        legacyPrompt: "",
        promptOverride: "",
    };
}

export function screenWizardPrompt(fields: ScreenWizardFields): string {
    return fields.manualPrompt || fields.promptOverride.trim() ? fields.promptOverride : screenWizardStructuredPrompt(fields);
}

export const screenDisplayBoundaryConstraint = "MANDATORY. Lock the display outline, openings, and padding. All content MUST fit inside the active area. Never extend, crop, or resize the display.";

const displayMaskAreaConstraint = "The display mask defines the usable area and openings.";
const uvGeometryPrompt =
    "Preserve the fixed screen projection. Match its orientation, scale, and corners. Align fold lines, inner-frame edges, and floor, wall, ceiling or platform boundaries to the layout below. Continue matching edges across faces and omit guide lines.";

export function screenWizardAutomaticPrompt({ hasUV, geometry, geometryControlled }: { hasUV: boolean; geometry?: ScreenUVGeometry; geometryControlled?: boolean }, leadingPositive = "") {
    if (geometryControlled) {
        return ["Keep subjects and key props fully inside the visible area, clear of edges and openings.", leadingPositive, hasUV && "Keep objects continuous across visible UV folds and omit guide lines."].filter(Boolean).join("\n\n");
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

export function screenWizardStructuredPrompt(fields: ScreenWizardFields): string {
    const parts = [
        ["Scene", fields.scene],
        ["Space and depth", fields.space],
        ["Frame material", fields.frameMaterial],
        ["Frame shape", fields.frameShape],
        ...(fields.useSubject
            ? [
                  ["Subject", fields.subject],
                  ["Subject position", fields.position],
                  ["Subject scale", fields.scale],
                  ["Foreground", fields.foreground],
                  ["Midground", fields.midground],
                  ["Background", fields.background],
              ]
            : []),
        ["Lighting", fields.lighting],
        ["Surface finish", fields.finish],
    ];
    const text = parts.filter(([, value]) => value.trim()).map(([key, value]) => key + ": " + value.trim());
    if (fields.useSubject && fields.pop) text.push("Let the subject extend in front of the inner frame while remaining inside the physical screen silhouette.");
    return [fields.legacyPrompt.trim(), ...text].filter(Boolean).join("\n");
}

export function screenWizardStepIssue(step: number, fields: ScreenWizardFields, hasUV: boolean): string | undefined {
    if (step === 1 && !hasUV) return "请上传屏幕 UV 结构图或透明蒙版。";
    if (fields.legacyPrompt.trim()) return;
    if (step === 2 && !fields.scene.trim()) return "请填写场景主题。";
    if (step === 2 && (!fields.frameMaterial.trim() || !fields.frameShape.trim())) return "请填写边框材质和造型。";
    if (step === 4 && (!fields.lighting.trim() || !fields.finish.trim())) return "请填写光照方向和表面材质。";
}
