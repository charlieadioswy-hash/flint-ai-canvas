import { screenUVGeometryPrompt, type ScreenUVGeometry } from "./irregular-screen-geometry";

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
    referenceMode: "joint" | "structure";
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
        referenceMode: "joint",
        legacyPrompt: "",
        promptOverride: "",
    };
}

export function screenWizardPrompt(fields: ScreenWizardFields): string {
    return fields.manualPrompt || fields.promptOverride.trim() ? fields.promptOverride : screenWizardStructuredPrompt(fields);
}

const uvGeometryPrompt =
    "Use the UV as a fixed projection. Its geometry overrides conflicting text and references. Match orientation, scale, silhouette and corners. Align all visible fold lines, inner-frame edges, and floor, wall, ceiling or platform boundaries. Continue matching edges across faces. A silhouette-only guide sets only the display boundary. Keep artwork inside it and omit guide lines.";

export function screenWizardAutomaticPrompt({ hasUV, standardReferences, useSubject, hasContent, geometry }: { hasUV: boolean; standardReferences: boolean; useSubject: boolean; hasContent: boolean; geometry?: ScreenUVGeometry }) {
    return [
        hasUV
            ? `${standardReferences ? "Image 1 is the screen UV layout. " : ""}${uvGeometryPrompt}`
            : `${standardReferences ? "Image 1 is the display-area mask. " : ""}Follow the active silhouette and openings. Compose the interior from the scene description.`,
        geometry && screenUVGeometryPrompt(geometry),
        useSubject &&
            `${standardReferences ? "Image 2 is the subject reference. " : ""}Use the subject reference only for identity, count, appearance, material, pose and relative proportions. Fit its placement and scale to the scene and the screen guide. Exclude its background, staging and camera geometry.`,
        hasContent && `${standardReferences ? `Image ${useSubject ? 3 : 2} is the content image to redraw. ` : ""}Adapt the content image to the screen guide's geometry.`,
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
    if (fields.useSubject && fields.referenceMode === "joint" && fields.traits.length) {
        const traits: Record<string, string> = { 造型: "shape", 姿态: "pose", 材质: "material" };
        text.push("Subject reference features: " + fields.traits.map((trait) => traits[trait] || trait).join(", "));
    }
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
