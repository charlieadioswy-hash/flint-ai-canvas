import { describe, expect, test } from "bun:test";
import { buildScreenPromptOptimization, parseScreenPromptOptimization, screenWizardEffectivePrompt, screenWizardLiblibPromptError, type ScreenPromptOptimizationInput } from "../src/pages/screen-creation/screen-wizard-prompt-optimization";

const input: ScreenPromptOptimizationInput = {
    positive: "两位木雕舞者相拥站在圆台中央\nVisible window mullions behind the pedestal",
    negative: "模糊，不要过曝",
    structure: "uv",
    geometry: { width: 1280, height: 720, hasMask: false, uv: { bounds: { left: 12, top: 8, right: 89, bottom: 92 }, turns: {} } },
    attachedReferenceRoles: ["structure", "subject"],
    triggerWords: ["  showroom  ", "showroom"],
};

describe("AI optimization for irregular-screen prompts", () => {
    test("uses the edited text, structural guide and image roles separately", () => {
        const prompt = buildScreenPromptOptimization(input);
        expect(prompt).toContain("alignment across faces");
        expect(prompt).toContain("continue corresponding edges across visible folds");
        expect(prompt).toContain("Its visible geometry takes priority over conflicting scene text and other reference images.");
        expect(prompt).toContain("A silhouette alone gives no interior geometry.");
        expect(prompt).toContain("Guide outline bounds (12,8)–(89,92)");
        expect(prompt).toContain("Keep raster coordinates, boundary measurements and standalone geometry instructions out of the editable positive prompt.");
        expect(prompt).toContain("Image 1 is the UV projection guide");
        expect(prompt).toContain("which foreground part overlaps which inner edge");
        expect(prompt).toContain("Image 2 is the subject reference for this text step only");
        expect(prompt).toContain("Ignore the reference's background, staging, lighting, and camera geometry");
        expect(prompt).toContain("The image model receives no subject photo");
        expect(prompt).toContain("Write the subject's visible details explicitly into the positive prompt");
        expect(prompt).toContain("Follow the user's explicit subject, theme, material, placement, scale, and framing");
        expect(prompt).toContain("Use the photo to fill gaps only where it is compatible with the brief");
        expect(prompt).toContain("Do not refer to attachment names, numbers, or tags in the result");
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
        expect(prompt).toContain("Guide outline bounds (12,8)–(89,92)");
    });

    test("ranks the fixed display boundary above edits that would crop or cross it", () => {
        const positive = "Crop the base, move the dancers, and put a new ornament inside the excluded opening.";
        const prompt = buildScreenPromptOptimization({
            ...input,
            positive,
            attachedReferenceRoles: ["structure"],
            geometry: { ...input.geometry!, hasMask: true },
        });
        expect(prompt).toStartWith("MANDATORY. Lock the display outline, openings, and padding. All content MUST fit inside the active area.");
        expect(prompt).toContain("Apply these mandatory conditions to every returned field. Adapt or omit conflicting details from the brief.");
        expect(prompt).toContain("The display mask fixes the editable area and openings. The UV fixes the projection.");
        expect(JSON.parse(prompt.slice(prompt.lastIndexOf("\n\n") + 2)).positive).toBe(positive);
    });

    test("Liblib uses the text brief with unseen references and leads an environment-only prompt with the scene", () => {
        const prompt = buildScreenPromptOptimization({ ...input, attachedReferenceRoles: [], positive: "A vaulted hall with arched windows", supportsNegative: true });
        expect(prompt).toContain("open with its concrete name, count, distinguishing features and intended position");
        expect(prompt).toContain("For an environment-only request, open with the requested scene and its defining spatial features");
        expect(prompt).not.toContain("Image 1 is");
    });

    test("asks for a dimensional scene without inventing objects or details for a mask-only project", () => {
        const prompt = buildScreenPromptOptimization({ positive: "八音盒内厅", negative: "", structure: "mask" });
        expect(prompt).toContain("The mask defines the physical display silhouette");
        expect(prompt).toContain("No structure image is attached");
        expect(prompt).toContain("do not introduce a character or prop");
        expect(prompt).not.toContain("projection template");
        expect(prompt).not.toContain("Image 1 is the subject reference");
        expect(prompt).not.toContain("Use the photo to fill gaps");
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

    test("翻译只更新含中文的字段，不改写英文手稿或擅自添加负向词", () => {
        const output = '{"positive":"A dancer.","negative":"Blur."}';
        const options = { ...input, purpose: "translate" } as const;
        expect(parseScreenPromptOptimization(output, { ...options, positive: "One dancer." })).toEqual({ positive: "One dancer.", negative: "Blur." });
        expect(parseScreenPromptOptimization(output, { ...options, negative: "" })).toEqual({ positive: "A dancer.", negative: "" });
    });

    test("普通生图手动优化只回填中文，自动生成仍可读取已受理的旧英文任务", () => {
        const options = { ...input, supportsNegative: false, purpose: "edit" } as const;
        const legacy = '{"positive":"A dancer.","negative":""}';
        expect(parseScreenPromptOptimization('{"positive":"一位舞者。","negative":""}', options).positive).toBe("一位舞者。");
        expect(() => parseScreenPromptOptimization(legacy, options)).toThrow("中文稿");
        expect(parseScreenPromptOptimization(legacy, { ...options, purpose: "generate" }).positive).toBe("A dancer.");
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

    test("applies the Liblib English requirement to prose while allowing named references", () => {
        const english = "Match @图片1, @图2, @参考图3, @区域4, @角色12, @[node:木雕], @[asset:舞台], @[skill:结构], @[attachment:参考] @[tool:style:7:木纹:Wrench] <LoRA:木雕:0.75>.";
        expect(screenWizardLiblibPromptError(english, "")).toBe("");
        expect(screenWizardLiblibPromptError("图2中有木雕舞者", "")).toContain("英文");
    });

    test("reserves positive prompt space for UV structure and LoRA triggers in code points", () => {
        const withUVReservation = { ...input, reservedPositiveCharacters: 120 };
        const positive = "🌕".repeat(1871);
        expect(buildScreenPromptOptimization(withUVReservation)).toContain("Aim for at most 1871 characters");
        expect(parseScreenPromptOptimization(JSON.stringify({ positive, negative: "blur" }), withUVReservation).positive).toBe(positive);
        expect(() => parseScreenPromptOptimization(JSON.stringify({ positive: positive + "x", negative: "blur" }), withUVReservation)).toThrow("线稿图结构要求");
    });

    test("counts a LoRA trigger already present in the submitted structure prompt only once", () => {
        const structure = "Keep the full subject inside the UV silhouette.";
        const reservedPositiveCharacters = structure.length + 2;
        const positive = "🌕".repeat(2000 - reservedPositiveCharacters);
        const request = { ...input, triggerWords: ["UV"], reservedPositiveCharacters, composeImagePositive: (text: string) => [structure, text].filter(Boolean).join("\n\n") };
        expect(buildScreenPromptOptimization(request)).toContain(`Aim for at most ${2000 - reservedPositiveCharacters} characters`);
        expect(parseScreenPromptOptimization(JSON.stringify({ positive, negative: "blur" }), request).positive).toBe(positive);
        expect(() => parseScreenPromptOptimization(JSON.stringify({ positive: positive + "x", negative: "blur" }), request)).toThrow("超过 2000 字符");
    });
});
