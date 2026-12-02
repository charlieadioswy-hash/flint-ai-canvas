import { describe, expect, test } from "bun:test";
import { emptyScreenWizardFields, screenWizardAutomaticPrompt, screenWizardPrompt, screenWizardStepIssue } from "../src/lib/canvas/irregular-screen-fields";
import { extractScreenDisplayArea } from "../src/lib/canvas/irregular-screen-mask";
import { prepareScreenDisplayMask, prepareScreenUV, screenDisplayAspectMatches, screenWorkSize } from "../src/pages/screen-creation/screen-wizard-media";

function pixels(rows: string[]) {
    const data = new Uint8ClampedArray(rows.join("").length * 4);
    Array.from(rows.join("")).forEach((token, index) => {
        const light = token === "W" ? 255 : 0;
        data.set([light, light, light, token === "T" ? 0 : 255], index * 4);
    });
    return { width: rows[0].length, height: rows.length, data };
}

describe("screen wizard UV inputs", () => {
    test("removes only exterior-connected near-black pixels, retaining internal UV lines", () => {
        const image = pixels(["BBBBBBB", "BWWWWWB", "BWBBBWB", "BWWWWWB", "BBBBBBB"]);
        const mask = extractScreenDisplayArea(image);
        expect(mask?.source).toBe("black-background");
        const levels = Array.from(mask!.data).filter((_, i) => i % 4 === 0);
        expect(levels.filter((v) => v === 255)).toHaveLength(15);
        expect(levels[2 * 7 + 3]).toBe(255);
        expect(levels[0]).toBe(0);
        expect(image.data[(2 * 7 + 3) * 4]).toBe(0);
    });
    test("prefers explicit alpha and leaves an opaque uniform drawing available for a separate mask", () => {
        const area = extractScreenDisplayArea(pixels(["TTTT", "TBBT", "TTTT"]));
        expect(area?.source).toBe("alpha");
        expect(area?.data[5 * 4]).toBe(255);
        expect(extractScreenDisplayArea(pixels(["WW", "WW"]))).toBeNull();
        expect(extractScreenDisplayArea(pixels(["BB", "BB"]))).toBeNull();
    });
    test("retains the customer's coordinate system when producing a provider-sized working image", () => {
        const original = { width: 5983, height: 3368 };
        const work = screenWorkSize(original);
        expect(work.width).toBeLessThanOrEqual(4096);
        expect(Math.abs(work.width / work.height - original.width / original.height)).toBeLessThan(0.002);
        expect(screenWorkSize({ width: 268, height: 304 })).toEqual({ width: 268, height: 304 });
        expect(screenDisplayAspectMatches({ width: 1280, height: 721 }, original)).toBe(true);
        expect(screenDisplayAspectMatches({ width: 1280, height: 700 }, original)).toBe(false);
    });
    test("rejects unsupported file contents before decoding", async () => {
        await expect(prepareScreenUV(new File(["wrong"], "uv.png", { type: "image/png" }))).rejects.toThrow("PNG 或 JPEG");
        const display = { width: 4, height: 2 };
        await expect(prepareScreenDisplayMask(new File([new Uint8Array([255, 216, 255])], "mask.png"), display, display)).rejects.toThrow("PNG");
    });
});

describe("screen wizard prompt and progression", () => {
    test("frames a mask-only ordinary reference as a silhouette and keeps the content image index", () => {
        const input = { hasUV: false, standardReferences: true, useSubject: false, hasContent: true };
        const prompt = screenWizardAutomaticPrompt(input);
        expect(prompt).toContain("Image 1 is the display-area mask");
        expect(prompt).toContain("Image 2 is the content image");
        expect(prompt).not.toContain("fold lines");
        const controlPrompt = screenWizardAutomaticPrompt({ ...input, standardReferences: false });
        expect(controlPrompt).toContain("Follow the active silhouette and openings");
        expect(controlPrompt).not.toContain("Image 1");
    });
    test("manual prompt editing preserves whitespace and an explicitly cleared English draft", () => {
        const fields = { ...emptyScreenWizardFields(), scene: "场景", manualPrompt: true, promptOverride: "" };
        expect(screenWizardPrompt(fields)).toBe("");
        for (const character of "golden sculpture\nsoft light ") fields.promptOverride = screenWizardPrompt(fields) + character;
        expect(screenWizardPrompt(fields)).toBe("golden sculpture\nsoft light ");
        expect(screenWizardPrompt({ ...fields, manualPrompt: false, promptOverride: "" })).toContain("Scene: 场景");
    });
    test("compiles independent structure, subject and lighting fields, with editing and skip", () => {
        const fields = { ...emptyScreenWizardFields(), scene: "wooden interior", subject: "sculpture", scale: "half height", traits: ["姿态"], lighting: "side light", finish: "satin metal", pop: true };
        expect(screenWizardPrompt(fields)).toContain("Subject reference features: pose");
        expect(screenWizardPrompt(fields)).toContain("Subject scale: half height");
        expect(screenWizardPrompt({ ...fields, referenceMode: "structure" })).not.toContain("reference features");
        expect(screenWizardPrompt({ ...fields, useSubject: false })).not.toContain("sculpture");
        expect(screenWizardPrompt({ ...fields, promptOverride: "Reviewed English prompt." })).toBe("Reviewed English prompt.");
        expect(screenWizardPrompt({ ...emptyScreenWizardFields(), legacyPrompt: "历史内容" })).toBe("历史内容");
    });
    test("requires only the UV at the structure step and allows subject-free projects", () => {
        const fields = emptyScreenWizardFields();
        expect(screenWizardStepIssue(1, fields, false)).toContain("请上传屏幕 UV");
        expect(screenWizardStepIssue(1, fields, true)).toBeUndefined();
        expect(screenWizardStepIssue(2, fields, true)).toContain("场景");
        expect(screenWizardStepIssue(3, fields, true)).toBeUndefined();
        expect(screenWizardStepIssue(4, fields, true)).toContain("光照");
    });
});
