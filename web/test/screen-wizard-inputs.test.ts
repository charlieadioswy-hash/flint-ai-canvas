import { describe, expect, test } from "bun:test";
import { emptyScreenWizardFields, screenDisplayBoundaryConstraint, screenWizardAutomaticPrompt, screenWizardPrompt, screenWizardStepIssue } from "../src/lib/canvas/irregular-screen-fields";
import { extractScreenDisplayArea, normalizeUploadedScreenMask } from "../src/lib/canvas/irregular-screen-mask";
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
    test("detects the closed UV outline on a black canvas exported with one transparent trailing row and column", () => {
        const area = extractScreenDisplayArea(pixels(["BBBBBBT", "BWWWWBT", "BWBBWBT", "BWWWWBT", "BBBBBBT", "TTTTTTT"]));
        expect(area?.source).toBe("black-background");
        const expected = pixels(["BBBBBBB", "BWWWWBB", "BWWWWBB", "BWWWWBB", "BBBBBBB", "BBBBBBB"]);
        expect(area!.data).toEqual(expected.data);
    });
    test("preserves alpha silhouettes with dark artwork, transparent cutouts or a visible edge next to export padding", () => {
        for (const rows of [
            ["TTTTT", "TBBBT", "TBWBT", "TBBBT", "TTTTT"],
            ["BBBBT", "BTBBT", "BWWBT", "BBBBT", "TTTTT"],
            ["BBBBT", "BBWWT", "BBBBT", "TTTTT"],
            ["BBBBT", "BBBBT", "TTTTT"],
        ]) {
            const image = pixels(rows);
            const mask = extractScreenDisplayArea(image);
            expect(mask?.source).toBe("alpha");
            expect(mask!.data.filter((_, i) => i % 4 === 0)).toEqual(image.data.filter((_, i) => i % 4 === 3));
        }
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

describe("manual display mask upload", () => {
    test("extracts the screen from a colored UV with an almost opaque canvas and transparent export padding", () => {
        const uv = pixels(["BBBBBBT", "BWWWWBT", "BWBBWBT", "BWWWWBT", "BBBBBBT", "TTTTTTT"]);
        for (let index = 3; index < uv.data.length; index += 4) {
            if (uv.data[index] === 255) uv.data[index] = 254;
        }
        uv.data.set([193, 146, 37, 254], (3 * 7 + 3) * 4);
        const expected = pixels(["BBBBBBB", "BWWWWBB", "BWWWWBB", "BWWWWBB", "BBBBBBB", "BBBBBBB"]);
        expect(normalizeUploadedScreenMask(uv)).toEqual(expected.data);
    });

    test("preserves gray values and a closed black opening in a dedicated mask with export padding", () => {
        const mask = pixels(["BBBBBT", "BWWWBT", "BWBWBT", "BWWWBT", "BBBBBT", "TTTTTT"]);
        const edge = (1 * mask.width + 2) * 4;
        const opening = (2 * mask.width + 2) * 4;
        mask.data.set([123, 123, 123, 255], edge);
        const normalized = normalizeUploadedScreenMask(mask);
        expect(normalized.slice(edge, edge + 4)).toEqual(new Uint8ClampedArray([123, 123, 123, 255]));
        expect(normalized[opening]).toBe(0);
        expect(normalized[0]).toBe(0);
    });

    test("uses the alpha shape for a transparent file with dark screen artwork", () => {
        const artwork = pixels(["TTTTT", "TBBBT", "TBTBT", "TBBBT", "TTTTT"]);
        const edge = (1 * artwork.width + 2) * 4;
        artwork.data[edge + 3] = 123;
        const normalized = normalizeUploadedScreenMask(artwork);
        expect(normalized[edge]).toBe(123);
        expect(normalized[(2 * artwork.width + 2) * 4]).toBe(0);
        expect(normalized[(1 * artwork.width + 1) * 4]).toBe(255);
    });

    test("rejects a completely white or black upload as a display mask", () => {
        expect(() => normalizeUploadedScreenMask(pixels(["WW", "WW"]))).toThrow("未识别到屏幕外区域");
        expect(() => normalizeUploadedScreenMask(pixels(["BB", "BB"]))).toThrow("没有有效区域");
    });
});

describe("screen wizard prompt and progression", () => {
    test("keeps the display boundary ahead of the subject and UV details", () => {
        const geometry = { width: 1280, height: 720, hasMask: true };
        const subject = "Two dancers on stage.";
        const prompt = screenWizardAutomaticPrompt({ hasUV: true, geometry }, subject);
        expect(prompt).toStartWith(screenDisplayBoundaryConstraint + "\n\n" + subject + "\n\n");
        expect(prompt).toContain("The display mask defines the usable area and openings.");
    });

    test("frames a mask-only input without implying a subject or content image is supplied", () => {
        const prompt = screenWizardAutomaticPrompt({ hasUV: false });
        expect(prompt).toContain("Follow the active silhouette and openings");
        expect(prompt).not.toContain("fold lines");
        expect(prompt).not.toContain("Image 1");
        expect(prompt).not.toContain("subject reference");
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
        expect(screenWizardPrompt(fields)).toContain("Subject scale: half height");
        expect(screenWizardPrompt(fields)).not.toContain("reference features");
        expect(screenWizardPrompt({ ...fields, useSubject: false })).not.toContain("sculpture");
        expect(screenWizardPrompt({ ...fields, promptOverride: "Reviewed English prompt." })).toBe("Reviewed English prompt.");
        expect(screenWizardPrompt({ ...emptyScreenWizardFields(), legacyPrompt: "历史内容" })).toBe("历史内容");
    });
    test("requires only the UV at the structure step and allows subject-free projects", () => {
        const fields = emptyScreenWizardFields();
        expect(screenWizardStepIssue(1, fields, false)).toContain("请上传屏幕线稿图");
        expect(screenWizardStepIssue(1, fields, true)).toBeUndefined();
        expect(screenWizardStepIssue(2, fields, true)).toContain("场景");
        expect(screenWizardStepIssue(3, fields, true)).toBeUndefined();
        fields.scene = "海底";
        fields.visualStyle = "水彩";
        expect(screenWizardStepIssue(2, fields, true)).toBeUndefined();
        expect(screenWizardStepIssue(4, fields, true)).toBeUndefined();
        expect(screenWizardPrompt(fields)).toBe("Scene: 海底\nVisual style: 水彩");
    });
});
