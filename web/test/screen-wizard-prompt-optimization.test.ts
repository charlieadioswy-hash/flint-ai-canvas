import { describe, expect, test } from "bun:test";
import { buildScreenPromptOptimization, parseScreenPromptOptimization, screenWizardEffectivePrompt, screenWizardLiblibPromptError, type ScreenPromptOptimizationInput } from "../src/pages/screen-creation/screen-wizard-prompt-optimization";

const input: ScreenPromptOptimizationInput = {
    positive: "两位木雕舞者相拥站在圆台中央\nVisible window mullions behind the pedestal",
    negative: "模糊，不要过曝",
    structure: "uv",
    structureSize: { width: 1280, height: 720 },
    hasStructureImage: true,
    hasSubjectReference: true,
    generationMode: "img2img",
    triggerWords: ["  showroom  ", "showroom"],
};

describe("AI optimization for irregular-screen prompts", () => {
    test("uses the edited text, structural guide and image roles separately", () => {
        const prompt = buildScreenPromptOptimization(input);
        expect(prompt).toContain("In positive, describe the layout shown by the guide or specified in the current text");
        expect(prompt).toContain("alignment across faces");
        expect(prompt).toContain("Where visible, describe how scene structures meet the inner frame edges and continue across folds or seams");
        expect(prompt).toContain("preserve the silhouette without assuming fold lines or perspective");
        expect(prompt).toContain("the attached image only as the structural guide");
        expect(prompt).toContain("A separate subject image");
        expect(prompt).toContain("a content base image");
        expect(prompt).toContain("Aim for at most 1991 characters");
        expect(JSON.parse(prompt.slice(prompt.lastIndexOf("\n\n") + 2))).toEqual({
            positive: input.positive,
            negative: input.negative,
            structureSize: { width: 1280, height: 720 },
            loraTriggerWords: ["showroom"],
        });
    });

    test("keeps UV guidance without having the text model invent details it cannot see", () => {
        const prompt = buildScreenPromptOptimization({ ...input, hasStructureImage: false });
        expect(prompt).toContain("The UV image is the projection template");
        expect(prompt).toContain("No structure image is attached for this text step. Do not guess");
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
        expect(screenWizardEffectivePrompt("A dancer", ["dancer", " sculpture ", "sculpture", ""])).toBe("A dancer\nsculpture");
        expect(screenWizardLiblibPromptError("A dancer", "", ["dancer", "dancer"])).toBe("");
        expect(screenWizardLiblibPromptError("A dancer", "", ["舞者"])).toContain("触发词含有中文");
        expect(screenWizardLiblibPromptError("a".repeat(1998), "", ["ab"])).toContain("触发词");
        expect(screenWizardLiblibPromptError("scene", "a".repeat(2001))).toContain("负向");
        expect(screenWizardLiblibPromptError("", "blur")).toContain("正向");
    });

    test("points a Chinese Liblib composition override to its own editor", () => {
        const override = "用侧光强调层次";
        const error = screenWizardLiblibPromptError(`A dancer\n\n${override}`, "blur", [], 0, override);
        expect(error).toContain("展开「3D 构图提示词」");
        expect(error).toContain("恢复默认提示词");
        expect(error).not.toContain("AI 优化");
        expect(screenWizardLiblibPromptError("舞者", "blur")).toContain("AI 优化");
    });

    test("reserves positive prompt space for UV structure and LoRA triggers in code points", () => {
        const withUVReservation = { ...input, reservedPositiveCharacters: 120 };
        const positive = "🌕".repeat(1871);
        expect(buildScreenPromptOptimization(withUVReservation)).toContain("Aim for at most 1871 characters");
        expect(parseScreenPromptOptimization(JSON.stringify({ positive, negative: "blur" }), withUVReservation).positive).toBe(positive);
        expect(() => parseScreenPromptOptimization(JSON.stringify({ positive: positive + "x", negative: "blur" }), withUVReservation)).toThrow("UV 结构要求");
    });
});
