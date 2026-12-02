import { describe, expect, test } from "bun:test";
import { buildScreenPromptOptimization, parseScreenPromptOptimization, screenWizardEffectivePrompt, screenWizardLiblibPromptError, type ScreenPromptOptimizationInput } from "../src/pages/screen-creation/screen-wizard-prompt-optimization";

const input: ScreenPromptOptimizationInput = {
    positive: "两位木雕舞者相拥站在圆台中央\nVisible window mullions behind the pedestal",
    negative: "模糊，不要过曝",
    structure: "uv",
    geometry: { width: 1280, height: 720, hasMask: false, uv: { bounds: { left: 12, top: 8, right: 89, bottom: 92 }, turns: {} } },
    attachedReferenceRoles: ["structure"],
    hasSubjectReference: true,
    generationMode: "img2img",
    triggerWords: ["  showroom  ", "showroom"],
};

describe("AI optimization for irregular-screen prompts", () => {
    test("uses the edited text, structural guide and image roles separately", () => {
        const prompt = buildScreenPromptOptimization(input);
        expect(prompt).toContain("alignment across faces");
        expect(prompt).toContain("continue corresponding edges across visible folds");
        expect(prompt).toContain("Its visible geometry takes priority over conflicting scene text and other reference images.");
        expect(prompt).toContain("A silhouette alone gives no interior geometry.");
        expect(prompt).toContain("UV silhouette bounds (12,8)–(89,92)");
        expect(prompt).toContain("Keep raster coordinates, boundary measurements and standalone geometry instructions out of the editable positive prompt.");
        expect(prompt).toContain("Image 1 is the UV projection guide");
        expect(prompt).toContain("which foreground part overlaps which inner edge");
        expect(prompt).toContain("A separate subject image");
        expect(prompt).toContain("a content base image");
        expect(prompt).toContain("Aim for at most 1991 characters");
        expect(JSON.parse(prompt.slice(prompt.lastIndexOf("\n\n") + 2))).toEqual({
            positive: input.positive,
            negative: input.negative,
            loraTriggerWords: ["showroom"],
        });
    });

    test("keeps UV guidance without having the text model invent details it cannot see", () => {
        const prompt = buildScreenPromptOptimization({ ...input, attachedReferenceRoles: [] });
        expect(prompt).toContain("The UV working image is the projection template");
        expect(prompt).toContain("No structure image is attached for this text step. Do not guess");
        expect(prompt).toContain("UV silhouette bounds (12,8)–(89,92)");
    });

    test("asks for a dimensional scene without inventing objects or details for a mask-only project", () => {
        const prompt = buildScreenPromptOptimization({ positive: "八音盒内厅", negative: "", structure: "mask" });
        expect(prompt).toContain("The mask defines the physical display silhouette");
        expect(prompt).toContain("No structure image is attached");
        expect(prompt).toContain("do not introduce a character or prop");
        expect(prompt).not.toContain("projection template");
        expect(prompt).not.toContain("A separate subject image");
        expect(prompt).not.toContain("a content base image");
    });

    test("preserves manual and structured inputs and asks one-prompt providers for visible guardrails", () => {
        const positive = "Make both full-body dancers slightly smaller.";
        const structuredPositive = "Background: carved walnut panels and arched windows";
        const request = { positive, negative: "别把圆台拆成两半", structuredPositive, structure: "uv", supportsNegative: false } as const;
        const prompt = buildScreenPromptOptimization(request);
        expect(prompt).toContain("current positive field is authoritative for manual edits");
        expect(prompt).toContain("as concrete visible requirements in positive");
        expect(prompt).not.toContain("2000 characters");
        expect(JSON.parse(prompt.slice(prompt.lastIndexOf("\n\n") + 2))).toEqual({ positive, negative: request.negative, structuredPositive, loraTriggerWords: [] });

        const output = "Both full-body dancers stand on one continuous circular platform.";
        expect(parseScreenPromptOptimization(JSON.stringify({ positive: output, negative: "" }), request)).toEqual({ positive: output, negative: "" });
        expect(() => parseScreenPromptOptimization(JSON.stringify({ positive: output, negative: "No split platform." }), request)).toThrow("未将限制写入正向");
    });

    test("accepts English JSON including a markdown fence and a deliberately empty negative", () => {
        const result = parseScreenPromptOptimization('```json\n{"positive":"Two wooden dancers on the pedestal.","negative":"Blur, overexposure."}\n```', input);
        expect(result).toEqual({ positive: "Two wooden dancers on the pedestal.", negative: "Blur, overexposure." });
        expect(parseScreenPromptOptimization('{"positive":"Music box interior","negative":""}', { ...input, negative: "" }).negative).toBe("");
    });

    test("rejects malformed, incomplete or untranslated model results before updating the editor", () => {
        expect(() => parseScreenPromptOptimization("Here is the prompt", input)).toThrow("格式无效");
        expect(() => parseScreenPromptOptimization('{"positive":"A dancer"}', input)).toThrow("未返回完整");
        expect(() => parseScreenPromptOptimization('{"positive":"A dancer","negative":""}', input)).toThrow("遗漏了原负向");
        expect(() => parseScreenPromptOptimization('{"positive":" ","negative":"blur"}', input)).toThrow("正向");
        expect(() => parseScreenPromptOptimization('{"positive":"舞者","negative":"blur"}', input)).toThrow("英文");
        expect(() => parseScreenPromptOptimization(JSON.stringify({ positive: "a".repeat(1992), negative: "blur" }), input)).toThrow("触发词");
    });

    test("validates the actual Liblib prompt including unique LoRA triggers", () => {
        expect(screenWizardLiblibPromptError("A dancer", "过曝")).toContain("英文");
        expect(screenWizardLiblibPromptError("舞者", "blur")).toContain("AI 优化");
        expect(screenWizardEffectivePrompt("A dancer", ["dancer", " sculpture ", "sculpture", ""])).toBe("A dancer\nsculpture");
        expect(screenWizardLiblibPromptError("A dancer", "", ["dancer", "dancer"])).toBe("");
        expect(screenWizardLiblibPromptError("A dancer", "", ["舞者"])).toContain("触发词含有中文");
        expect(screenWizardLiblibPromptError("a".repeat(1998), "", ["ab"])).toContain("触发词");
        expect(screenWizardLiblibPromptError("scene", "a".repeat(2001))).toContain("负向");
        expect(screenWizardLiblibPromptError("", "blur")).toContain("正向");
    });

    test("reserves positive prompt space for UV structure and LoRA triggers in code points", () => {
        const withUVReservation = { ...input, reservedPositiveCharacters: 120 };
        const positive = "🌕".repeat(1871);
        expect(buildScreenPromptOptimization(withUVReservation)).toContain("Aim for at most 1871 characters");
        expect(parseScreenPromptOptimization(JSON.stringify({ positive, negative: "blur" }), withUVReservation).positive).toBe(positive);
        expect(() => parseScreenPromptOptimization(JSON.stringify({ positive: positive + "x", negative: "blur" }), withUVReservation)).toThrow("UV 结构要求");
    });
});
