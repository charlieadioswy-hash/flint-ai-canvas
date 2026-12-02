import { afterEach, expect, spyOn, test } from "bun:test";
import { App } from "antd";
import { Window } from "happy-dom";
import { Children, isValidElement, type ChangeEvent, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";

import { WorkspaceSidebarNav } from "../src/components/layout/workspace-sidebar-nav";
import { CachedResourceImage } from "../src/components/cached-resource-image";
import { ModelPicker } from "../src/components/model-picker";
import { Select, type SelectProps } from "../src/components/ui/base/select";
import { Checkbox, type CheckboxProps } from "../src/components/ui/base/checkbox";
import { defaultImageCapabilityConfig } from "../src/lib/model-capabilities";
import { screenControlParameters, screenInpaintError, screenModelError, screenPickerConfig, screenProviderOptions } from "../src/lib/canvas/irregular-screen-model";
import { ControlNetParameterFields } from "../src/components/controlnet-parameter-fields";
import { emptyScreenWizardFields } from "../src/lib/canvas/irregular-screen-fields";
import { emptyScreenWorkflow } from "../src/lib/canvas/irregular-screen-workflow";
import { ScreenCreationGenerationMode, ScreenCreationWorkspace } from "../src/pages/screen-creation/screen-creation-workspace";
import { ScreenCreationMaskGuide } from "../src/pages/screen-creation/screen-creation-mask-guide";
import { ScreenCreationPreviewImage } from "../src/pages/screen-creation/screen-creation-preview-image";
import { ScreenCreationAdvanced } from "../src/pages/screen-creation/screen-creation-advanced";
import type { ScreenCreationWorkspaceProps, ScreenStudioProps } from "../src/pages/screen-creation/screen-creation-types";
import { createModelChannel, defaultConfig, normalizeConfigSnapshot } from "../src/stores/use-config-store";
import { useUserStore } from "../src/stores/use-user-store";

const noop = () => {};
const controlId = "b6806516962f4e1599a93ac4483c3d23";
const initialUserState = useUserStore.getInitialState();
let restoreUserSnapshot: (() => void) | undefined;
afterEach(() => {
    restoreUserSnapshot?.();
    restoreUserSnapshot = undefined;
});

function fixture(): ScreenStudioProps {
    const profile = defaultImageCapabilityConfig("liblib-image");
    profile.controlNet = { supported: true, maxUnits: 4, preprocessors: ["canny"], models: [controlId] };
    const channel = createModelChannel({
        id: "screen-ui-test",
        name: "屏幕模型",
        scope: "system",
        models: ["screen"],
        modelCosts: [{ model: "screen", capability: "image", protocol: "liblib-image", billingMode: "fixed_request", unitPriceMicrocredits: 1_000_000, capabilityConfig: { version: 1, image: profile }, defaultOptions: { controlNetModel: controlId } }],
    });
    const config = normalizeConfigSnapshot({ config: { ...defaultConfig, channels: [channel], model: "screen-ui-test::screen", imageModel: "screen-ui-test::screen" } }).config;
    return {
        step: 4,
        fields: emptyScreenWizardFields(),
        completedSteps: [],
        onFieldsChange: noop,
        originalUV: null,
        subject: null,
        uploadUV: async () => {},
        uploadDisplayMask: async () => {},
        clearDisplayMask: noop,
        uploadSubject: async () => {},
        clearSubject: noop,
        deliveryWidth: 1280,
        setDeliveryWidth: noop,
        goStep: noop,
        openHistory: noop,
        advance: noop,
        editVersion: noop,
        exportSelected: async () => {},
        drafts: [{ id: "main", label: "主草稿" }],
        activeDraft: "main",
        switchDraft: noop,
        loadFailed: false,
        config,
        model: "screen-ui-test::screen",
        setModel: noop,
        profile,
        size: "1600x900",
        setSize: noop,
        mask: null,
        reference: null,
        uploadReference: noop,
        clearMask: noop,
        clearReference: noop,
        maskMode: "alpha",
        generationMode: "text2img",
        setGenerationMode: noop,
        inpaint: false,
        setInpaint: noop,
        prompt: "",
        advanced: { controlModel: controlId, strength: 0.9, start: 0, end: 0.9, lowThreshold: 100, highThreshold: 200, resolution: 1024, steps: 20, sampler: 15, cfgScale: 7, seed: -1, denoisingStrength: 0.75, negativePrompt: "" },
        setAdvanced: noop,
        results: [],
        selectedResultId: "",
        setSelectedResultId: noop,
        busy: false,
        uploading: false,
        loading: false,
        canGenerate: false,
        disabledReason: "请先上传屏幕 UV 结构图",
        quoteLabel: "预计 1 积分",
        generate: noop,
        openCanvas: noop,
        downloadResult: noop,
    };
}

function render(overrides: Partial<ScreenStudioProps> = {}) {
    return renderToStaticMarkup(
        <MemoryRouter>
            <ScreenCreationWorkspace {...fixture()} {...overrides} />
        </MemoryRouter>,
    );
}

function buttonAttributes(markup: string, label: string) {
    const button = [...markup.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].find((match) => match[2].replace(/<[^>]*>/g, "").trim() === label);
    expect(button).toBeDefined();
    return button![1];
}

function renderedControlOptions(props: ScreenCreationWorkspaceProps) {
    let controlSelect: ReactElement<SelectProps<string>> | undefined;
    const visit = (node: ReactNode) => {
        Children.forEach(node, (child) => {
            if (!isValidElement<{ children?: ReactNode; ariaLabel?: string }>(child)) return;
            if (child.type === Select && child.props.ariaLabel === "Model（控制模型）") controlSelect = child as ReactElement<SelectProps<string>>;
            visit(child.props.children);
        });
    };
    visit(ControlNetParameterFields({ parameters: screenControlParameters(props.advanced), profile: props.profile?.controlNet, defaults: props.config.channels[0].modelCosts?.[0].defaultOptions, disabled: false, onChange: noop }));
    expect(controlSelect).toBeDefined();
    return controlSelect!.props.options || [];
}

test("screen setup confirms UV and display area before continuing; generation controls live in step four", () => {
    const first = render({ step: 1 });
    expect(first).toContain('aria-label="第 1 步 屏幕结构"');
    expect(first).toContain('aria-label="上传屏幕 UV 结构图"');
    expect(first).not.toContain('aria-label="添加 LoRA"');
    expect(buttonAttributes(first, "UV 原图")).toContain('aria-pressed="true"');
    expect(buttonAttributes(first, "有效区域")).toContain("disabled");
    expect(buttonAttributes(first, "确认结构并继续")).toContain("disabled");
    const markup = render({ step: 4 });
    const disclosure = markup.match(/<details\b([^>]*class="screen-creation-advanced"[^>]*)>/);
    expect(disclosure).not.toBeNull();
    expect(disclosure![1]).not.toMatch(/\bopen(?:=|\s|$)/);
    const common = markup.slice(0, disclosure!.index);
    const advanced = markup.slice(disclosure!.index);
    for (const label of ["细节迭代次数", "低阈值", "避免出现的内容", "复现种子"]) {
        expect(common).not.toContain(label);
        expect(advanced).toContain(label);
    }
    expect(buttonAttributes(markup, "生成一张")).toContain("disabled");
    expect(common).toContain("生图模型");
    expect(common).toContain('aria-label="添加 LoRA"');
    expect(common).toContain("参考方式");
    expect(markup).not.toContain('aria-label="上传内容原图"');
    expect(markup).not.toContain('aria-label="上传内容参考图"');
    expect(markup).not.toContain('aria-label="蒙版重绘"');
    expect(buttonAttributes(markup, "文生图")).toContain('aria-pressed="true"');
    expect(buttonAttributes(markup, "图生图")).toContain('aria-pressed="false"');
});

test("screen setup accepts color UV artwork and independent PNG masks, including restored legacy areas", () => {
    const input = { url: "blob:legacy-mask", name: "legacy.png", width: 1200, height: 600 };
    const markup = render({ step: 1, mask: input, effectiveMaskUrl: "blob:display" });
    const inputs = [...markup.matchAll(/<input\b([^>]*type="file"[^>]*)>/g)];
    expect(inputs.find((input) => input[1].includes('aria-label="上传屏幕 UV 结构图"'))?.[1]).toContain('accept="image/png,image/jpeg"');
    expect(inputs.find((input) => input[1].includes('aria-label="上传显示范围蒙版"'))?.[1]).toContain('accept="image/png"');
    expect(buttonAttributes(markup, "有效区域")).not.toContain("disabled");
    expect(buttonAttributes(markup, "叠加检查")).not.toContain("disabled");
    expect(buttonAttributes(markup, "确认结构并继续")).not.toContain("disabled");
    expect(buttonAttributes(markup, "仅使用 UV")).not.toContain("disabled");
    expect(render({ generationMode: "img2img" })).toMatch(/<input\b[^>]*accept="image\/png,image\/jpeg"[^>]*aria-label="上传内容原图"/);
    expect(markup).not.toContain("蒙版识别方式");
    for (const maskMode of ["auto", "luminance", "color"] as const) {
        const legacy = render({ step: 1, mask: input, effectiveMaskUrl: "blob:legacy-derived", maskMode });
        expect(legacy).toContain("blob:legacy-derived");
        expect(legacy).not.toContain("蒙版识别方式");
    }
});

test("screen setup can confirm the UV without a display mask", () => {
    const uv = { url: "blob:uv-only", name: "screen-uv.png", width: 1200, height: 600 };
    const markup = render({ step: 1, mask: uv, originalUV: uv });
    expect(markup).toContain(`<span>显示范围蒙版</span><small>可选</small>`);
    expect(markup).toContain("当前仅使用 UV，成图保留模型返回的画面。");
    expect(buttonAttributes(markup, "确认结构并继续")).not.toContain("disabled");
    expect(buttonAttributes(markup, "有效区域")).toContain("disabled");
    expect(buttonAttributes(markup, "叠加检查")).toContain("disabled");
    const generation = render({ step: 4, mask: uv, originalUV: uv, canGenerate: true, disabledReason: undefined });
    expect(generation).toContain("本次未使用");
    expect(buttonAttributes(generation, "生成一张")).not.toContain("disabled");
});

test("step four shows the editable picture prompt before the automatic UV instructions", () => {
    const automaticPrompt = "Align visible frame edges with the UV guide.";
    const fields = { ...emptyScreenWizardFields(), promptOverride: "A walnut music box." };
    const markup = render({ automaticPrompt, fields, promptTranslated: true });
    expect(markup).toContain("画面提示词");
    expect(markup).toContain("中文提示词已译为英文并回填。");
    expect(markup).not.toContain("3D 构图提示词");
    expect(markup).not.toContain("使用科幻跑车示例");
    expect(markup).toContain("自动加入的结构约束");
    expect(markup).toContain(automaticPrompt);
    expect(markup.match(/<textarea[^>]*aria-label="发送给模型的正向提示词"[^>]*>(.*?)<\/textarea>/s)?.[1]).toBe(fields.promptOverride);
    expect(markup.indexOf('aria-label="发送给模型的正向提示词"')).toBeLessThan(markup.indexOf("自动加入的结构约束"));
    expect(render({ fields })).not.toContain("自动加入的结构约束");
});

test("the picture prompt opens below the generation input preview in step four", () => {
    const document = new Window().document;
    document.body.innerHTML = render({ step: 4 });
    const selector = 'textarea[aria-label="发送给模型的正向提示词"]';
    const prompts = document.querySelectorAll(selector);
    expect(prompts).toHaveLength(1);

    const preview = document.querySelector('section[aria-label="生成输入预览"]');
    const promptCard = preview?.nextElementSibling;
    expect(promptCard?.getAttribute("aria-label")).toBe("画面提示词");
    expect(promptCard?.querySelector(selector)).toBe(prompts[0]);
    const disclosure = prompts[0].closest("details");
    expect(disclosure?.querySelector("summary")?.textContent).toBe("画面提示词");
    expect(disclosure?.hasAttribute("open")).toBe(true);

    for (const step of [1, 2, 3, 5] as const) {
        expect(render({ step })).not.toContain('aria-label="发送给模型的正向提示词"');
    }
});

test("the AI optimization button appears once beside the positive prompt label above its input", () => {
    const document = new Window().document;
    document.body.innerHTML = render({ step: 4 });
    const positive = document.querySelector('textarea[aria-label="发送给模型的正向提示词"]');
    const [optimize, ...duplicates] = [...document.querySelectorAll("button")].filter((button) => button.textContent?.trim() === "AI 优化并译为英文");
    const header = optimize?.parentElement;
    const label = header?.querySelector("label");

    expect(duplicates).toHaveLength(0);
    expect(label?.textContent).toBe("发送给模型的正向提示词");
    expect(label?.htmlFor).toBe(positive?.id);
    expect(header?.nextElementSibling?.contains(positive)).toBe(true);
    expect(optimize?.closest("label")).toBeNull();
});

test("mask help renders opaque corner faces over a transparent SVG and explains the checkerboard", () => {
    const markup = renderToStaticMarkup(<ScreenCreationMaskGuide />);
    const svg = markup.match(/<svg\b[^>]*>([\s\S]*?)<\/svg>/)![1];
    expect(markup).toContain("screen-creation-transparency-grid");
    expect(svg).toContain('class="screen-creation-mask-face"');
    expect(svg).toContain('class="screen-creation-mask-face is-side"');
    expect(svg).toContain('class="screen-creation-mask-corner"');
    expect(svg).not.toContain("<rect");
    expect(markup).toContain("彩色不透明区域仍可保留转角线");
    expect(markup).toContain("棋盘格仅用于展示透明度，请勿画进蒙版");
});

test("the scene step requires its own fields and the independent subject step can be skipped", () => {
    const fields = emptyScreenWizardFields();
    expect(buttonAttributes(render({ step: 2, fields }), "保存场景并继续")).toContain("disabled");
    Object.assign(fields, { scene: "内厅", frameMaterial: "胡桃木", frameShape: "双层内沿" });
    const scene = render({ step: 2, fields });
    expect(buttonAttributes(scene, "保存场景并继续")).not.toContain("disabled");
    expect(scene).toContain("屏内空间");
    expect(scene).not.toContain('aria-label="上传主体参考图"');
    const subject = render({ step: 3, fields, mask: { url: "blob:screen", name: "screen.png" }, subject: { url: "blob:statue", name: "双人雕像", width: 268, height: 304 } });
    expect(subject).toContain('aria-label="上传主体参考图"');
    expect(subject).toContain('aria-label="放大UV 结构图"');
    expect(subject).toContain('aria-label="放大主体参考图"');
    expect(subject).toContain("268 × 304");
    expect(subject).toContain("主体尺度");
    expect(subject).toContain('aria-label="参考特征"');
    expect(subject).not.toContain('aria-label="上传内容原图"');
    expect(buttonAttributes(subject, "跳过本步")).not.toContain("disabled");
});

test("the generation step shows the effective reference mode after skipping the subject", () => {
    const fields = { ...emptyScreenWizardFields(), useSubject: false };
    const subject = { url: "blob:subject", name: "样图" };
    expect(render({ step: 4, fields, subject })).toMatch(/<option value="structure" selected="">仅结构控制/);
    expect(render({ step: 4, fields, subject: null })).toMatch(/<option value="joint" disabled="">结构＋主体参考/);
});

test("the reference hint sits below both generation options and describes the reference selector", () => {
    const profile = defaultImageCapabilityConfig("openai-images");
    const model = "screen-ui-test::screen";
    const channel = createModelChannel({
        id: "screen-ui-test",
        name: "屏幕模型",
        scope: "system",
        models: ["screen"],
        modelCosts: [{ model: "screen", capability: "image", protocol: "openai-images", billingMode: "fixed_request", unitPriceMicrocredits: 1, capabilityConfig: { version: 1, image: profile } }],
    });
    const config = normalizeConfigSnapshot({ config: { ...defaultConfig, channels: [channel], model, imageModel: model } }).config;
    const fields = { ...emptyScreenWizardFields(), useSubject: true, referenceMode: "joint" as const };
    const document = new Window().document;
    document.body.innerHTML = render({ config, model, profile, fields, subject: { url: "blob:subject", name: "样图" } });

    const reference = document.querySelector('select[aria-label="参考方式"]');
    const options = reference?.closest(".screen-wizard-generation-options");
    const hint = document.getElementById(reference?.getAttribute("aria-describedby") || "");
    expect(options?.children[1].querySelector("span")?.textContent).toBe("交付尺寸");
    expect(options?.children[2]).toBe(hint);
    expect(hint?.textContent).toBe("UV 和主体作为两张参考图传入模型。成图保留模型返回的画面。");
});

test("version thumbnails switch the inline review between frozen settings and legacy images", () => {
    const draft = emptyScreenWorkflow().drafts.main;
    draft.uv = { storageKey: "resource:uv", width: 1200, height: 600 };
    draft.mask = { storageKey: "resource:mask", width: 1200, height: 600 };
    draft.size = "1200x600";
    draft.deliveryWidth = 1920;
    const results = [
        { id: "new", url: "blob:new", snapshot: { draft, prompt: "preserved pose", modelLabel: "当时的底模", createdAt: "2026-12-01", loras: [{ modelId: "one", name: "木雕质感", weight: 0.65 }] } },
        { id: "old", url: "blob:old" },
    ];
    const review = render({ step: 5, results, selectedResultId: "new" });
    expect(review).toContain('aria-label="放大V02 合成图"');
    expect(review.match(/type="checkbox"/g)).toHaveLength(3);
    for (const text of ["当时的底模", "木雕质感", "0.65", "preserved pose", "选定此版并导出", "基于 V02 修改"]) expect(review).toContain(text);
    expect(review.indexOf('aria-label="历史版本"')).toBeLessThan(review.indexOf("<footer"));
    expect(review).toContain("提交提示词");
    expect(review).toContain("提交时选择的 LoRA");
    expect(review).toContain("此版本未保存套蒙版前的原图");
    expect(buttonAttributes(review, "生图原图")).toContain("disabled");
    expect(buttonAttributes(review, "遮挡区域")).toContain("disabled");
    const executed = render({
        step: 5,
        results: [{ ...results[0], storageKey: "resource:result", snapshot: { ...results[0].snapshot!, rawImage: { storageKey: "resource:raw" }, executionConfirmed: true, loras: [] } }],
        selectedResultId: "new",
    });
    expect(executed).toContain("实际提示词");
    expect(executed).toContain("未使用");
    expect(buttonAttributes(executed, "生图原图")).not.toContain("disabled");
    expect(buttonAttributes(executed, "遮挡区域")).not.toContain("disabled");
    const legacy = render({ step: 5, results, selectedResultId: "old" });
    expect(legacy).toContain("未记录");
    expect(legacy).not.toContain("当时的底模");
    expect(legacy).not.toContain("木雕质感");
    expect(legacy).toContain("下载历史成图");
    expect(legacy).not.toContain('type="checkbox"');
    const uvOnly = render({ step: 5, results: [{ ...results[0], snapshot: { ...results[0].snapshot!, draft: { ...draft, mask: undefined } } }], selectedResultId: "new" });
    expect(buttonAttributes(uvOnly, "选定此版并导出")).not.toContain("disabled");
    expect(uvOnly).not.toContain("此版本未保存套蒙版前的原图");
    const missing = render({ step: 5, results, selectedResultId: "removed" });
    expect(missing).toContain("未找到指定的生成版本");
    expect(missing).toContain("查看最新版本");
    expect(missing).not.toContain("选定此版并导出");
    expect(render({ step: 5 })).toContain("还没有生成版本");
});

test("review only shows inputs actually used for the selected generation", () => {
    const draft = emptyScreenWorkflow().drafts.main;
    draft.subject = { storageKey: "resource:subject", width: 90, height: 60, name: "主体原画" };
    draft.contentReference = { storageKey: "resource:base", width: 100, height: 60, name: "改绘原画" };
    const result = { id: "r", url: "blob:r", snapshot: { draft, prompt: "", modelLabel: "XL", createdAt: "2026-12-01" } };
    const markup = () => render({ step: 5, results: [result], selectedResultId: "r" });
    expect(markup()).toContain("主体参考");
    expect(markup()).not.toContain("内容原图");
    draft.generationMode = "img2img";
    draft.fields.referenceMode = "structure";
    expect(markup()).toContain("内容原图");
    expect(markup()).not.toContain("主体参考");
    draft.fields.referenceMode = "joint";
    draft.fields.useSubject = false;
    expect(markup()).not.toContain("主体参考");
});

test("advanced controls use plain labels with accessible professional explanations", () => {
    const markup = render({ generationMode: "img2img" });
    for (const [label, technical] of [
        ["细节迭代次数", "steps"],
        ["描述贴合程度", "CFG"],
        ["画面变化幅度", "denoising"],
        ["控制强度", "strength"],
        ["开始控制时点", "start"],
        ["结束控制时点", "end"],
        ["复现种子", "seed"],
        ["画面生成方法", "sampler"],
        ["避免出现的内容", "negative prompt"],
    ]) {
        expect(markup).toContain(`aria-label="${label}"`);
        expect(markup).toContain(`aria-label="${label}说明"`);
        expect(markup).toMatch(new RegExp(`aria-description="[^"]*${technical}[^"]*"`));
    }
    expect(markup).not.toContain("Liblib 生成参数");
    expect(markup).not.toContain("蒙版识别方式");
    for (const label of ["预处理器分辨率", "低阈值", "高阈值"]) expect(markup).toContain(`aria-label="${label}"`);
});

test("the real screen type selection initializes Inpaint weights without Canny parameter fields", () => {
    const props = fixture();
    props.profile!.controlNet!.preprocessors.push("inpaint_only");
    props.profile!.controlNet!.models!.push("a311363995dd4f2fa42ee3fc9582d920");
    props.advanced = { ...props.advanced, controlType: "canny", preprocessor: "canny", strength: 0.3, start: 0.2, end: 0.4, seed: 12345 };
    props.setAdvanced = (patch) => {
        props.advanced = { ...props.advanced, ...patch };
    };
    let fields: ReactElement<Parameters<typeof ControlNetParameterFields>[0]> | undefined;
    const visit = (node: ReactNode) =>
        Children.forEach(node, (child) => {
            if (!isValidElement<{ children?: ReactNode }>(child)) return;
            if (child.type === ControlNetParameterFields) fields = child as typeof fields;
            visit(child.props.children);
        });
    visit(ScreenCreationAdvanced({ ...props, disabled: false }));
    expect(fields).toBeDefined();
    let controlType: ReactElement<SelectProps<string>> | undefined;
    const selectType = (node: ReactNode) =>
        Children.forEach(node, (child) => {
            if (!isValidElement<{ children?: ReactNode; ariaLabel?: string }>(child)) return;
            if (child.type === Select && child.props.ariaLabel === "Control Type（控制类型）") controlType = child as ReactElement<SelectProps<string>>;
            selectType(child.props.children);
        });
    selectType(ControlNetParameterFields(fields!.props));
    expect(controlType?.props.options?.find((option) => option.value === "inpaint")?.disabled).toBe(false);
    controlType!.props.onChange?.("inpaint", { value: "inpaint" });
    expect(screenControlParameters(props.advanced)).toMatchObject({ controlType: "inpaint", preprocessor: "inpaint_only", model: "a311363995dd4f2fa42ee3fc9582d920", strength: 1, start: 0, end: 1, pixelPerfect: false, processorParameters: {} });
    expect(screenControlParameters(props.advanced)).not.toHaveProperty("canny");
    expect(props.advanced.seed).toBe(12345);
    const markup = render(props);
    expect(markup).not.toContain('aria-label="低阈值"');
    expect(markup).not.toContain('aria-label="预处理器分辨率"');
    let pixelPerfect: ReactElement<CheckboxProps> | undefined;
    const findPixelPerfect = (node: ReactNode) =>
        Children.forEach(node, (child) => {
            if (!isValidElement<{ children?: ReactNode; "aria-label"?: string }>(child)) return;
            if (child.type === Checkbox && child.props["aria-label"] === "完美像素（Pixel Perfect）") pixelPerfect = child as ReactElement<CheckboxProps>;
            findPixelPerfect(child.props.children);
        });
    findPixelPerfect(ScreenCreationAdvanced({ ...props, disabled: false }));
    expect(pixelPerfect?.props.checked).toBe(false);
    pixelPerfect!.props.onChange?.({ target: { checked: true } } as ChangeEvent<HTMLInputElement>);
    expect(screenControlParameters(props.advanced).pixelPerfect).toBe(true);
    expect(render({ ...props, busy: true })).toMatch(/<input\b[^>]*disabled=""[^>]*aria-label="完美像素（Pixel Perfect）"/);
});

test("mask repaint lives in image-to-image advanced settings and requires matching dimensions", () => {
    const mask = { url: "blob:mask", name: "mask.png", width: 1200, height: 600 };
    const originalUV = { ...mask, width: 4800, height: 2400 };
    const inpaint = render({ generationMode: "img2img", inpaint: true, mask, originalUV, reference: { ...originalUV, url: "blob:original", name: "original.png" } });
    expect(buttonAttributes(inpaint, "图生图")).toContain('aria-pressed="true"');
    expect(inpaint).toMatch(/<input\b[^>]*aria-label="蒙版重绘"[^>]*checked=""/);
    const advancedStart = inpaint.indexOf('class="screen-creation-advanced"');
    expect(inpaint.indexOf('aria-label="蒙版重绘"')).toBeGreaterThan(advancedStart);
    expect(inpaint).toContain('aria-label="上传内容原图"');
    expect(inpaint).toContain("内容原图必填");
    expect(inpaint).toContain("与屏幕 UV 原稿同尺寸的图片（4800 × 2400 像素）");
    expect(inpaint).toContain("与 UV 原稿或工作蒙版同尺寸的底图");
    expect(inpaint).toContain("调整屏幕范围内的原图变化");
    expect(inpaint).not.toContain('aria-label="上传内容参考图"');
    expect(inpaint).toContain("1600x900");
    expect(inpaint).toContain('aria-label="模型生成尺寸"');
    expect(inpaint).toContain("交付尺寸");
    expect(inpaint).toContain("最终屏外保持黑色");
    expect(inpaint).not.toContain("屏外保留原图");
    const regular = render({ generationMode: "img2img", mask });
    expect(buttonAttributes(regular, "图生图")).toContain('aria-pressed="true"');
    expect(regular).toContain('aria-label="上传内容原图"');
    expect(regular).not.toContain("<small>可选</small>");
    expect(regular).not.toContain("内容原图必填");
    const text = render({ generationMode: "text2img", mask, reference: { ...mask, url: "blob:stale-original" } });
    expect(buttonAttributes(text, "文生图")).toContain('aria-pressed="true"');
    expect(text).not.toContain('aria-label="上传内容原图"');
    expect(text).not.toContain('aria-label="蒙版重绘"');
    expect(text).not.toContain("blob:stale-original");
});

test("unavailable mask repaint remains independent from image-to-image availability", () => {
    const markup = render({ generationMode: "img2img", inpaintUnavailableReason: "当前模型不支持蒙版重绘，请选择其他模型" });
    expect(markup).toMatch(/<input\b[^>]*disabled=""[^>]*aria-label="蒙版重绘"/);
    expect(buttonAttributes(markup, "图生图")).not.toContain("disabled");
    expect(buttonAttributes(markup, "文生图")).not.toContain("disabled");
    expect(markup).toContain("当前模型不支持蒙版重绘，请选择其他模型");
    expect(buttonAttributes(render({ imageToImageUnavailableReason: "当前模型缺少图生图模板" }), "图生图")).toContain("disabled");
    expect(buttonAttributes(render({ busy: true }), "文生图")).toContain("disabled");
});

test("an enabled mask repaint can be turned off after switching to a model without masks", () => {
    const props = fixture();
    props.config.channels[0].modelCosts![0].defaultOptions = { family: "sd", controlNetModel: controlId, textToImageTemplateUuid: "text-template", imageToImageTemplateUuid: "image-template" };
    props.generationMode = "img2img";
    props.inpaint = true;
    const original = { url: "blob:original", storageKey: "resource:original", name: "original.png", width: 1600, height: 900 };
    props.reference = original;
    props.inpaintUnavailableReason = screenInpaintError(props.config, props.model);
    expect(props.inpaintUnavailableReason).toContain("未启用蒙版重绘");
    props.setInpaint = (value) => {
        props.inpaint = value;
    };
    let repaint: ReactElement<CheckboxProps> | undefined;
    const visit = (node: ReactNode) =>
        Children.forEach(node, (child) => {
            if (!isValidElement<{ children?: ReactNode; "aria-label"?: string }>(child)) return;
            if (child.type === Checkbox && child.props["aria-label"] === "蒙版重绘") repaint = child as ReactElement<CheckboxProps>;
            visit(child.props.children);
        });
    visit(ScreenCreationAdvanced({ ...props, disabled: false }));
    expect(repaint?.props.checked).toBe(true);
    expect(repaint?.props.disabled).toBe(false);
    expect(render({ ...props, busy: true })).toMatch(/<input\b[^>]*disabled=""[^>]*aria-label="蒙版重绘"/);
    repaint!.props.onChange?.({ target: { checked: false } } as ChangeEvent<HTMLInputElement>);
    expect(props.inpaint).toBe(false);
    expect(props.generationMode).toBe("img2img");
    expect(props.reference).toBe(original);
    expect(screenModelError(props.config, props.model, { content: true })).toBe("");
    expect(screenProviderOptions(props.config, props.model, props.advanced, props.generationMode, props.inpaint)["liblib-image"]).toMatchObject({ templateUuid: "image-template" });
    expect(screenProviderOptions(props.config, props.model, props.advanced, props.generationMode, props.inpaint)["liblib-image"]).not.toHaveProperty("inpaintMaskMode");
    const markup = render(props);
    expect(markup).toContain("original.png");
    expect(markup).toMatch(/<input\b[^>]*disabled=""[^>]*aria-label="蒙版重绘"/);
});

test("mode buttons only choose a mode", () => {
    const selected: string[] = [];
    const element = ScreenCreationGenerationMode({ generationMode: "text2img", setGenerationMode: (value) => selected.push(value), disabled: false });
    const actions: (() => void)[] = [];
    const visit = (node: ReactNode) =>
        Children.forEach(node, (child) => {
            if (!isValidElement<{ children?: ReactNode; onClick?: () => void }>(child)) return;
            if (child.type === "button" && child.props.onClick) actions.push(child.props.onClick);
            visit(child.props.children);
        });
    visit(element);
    expect(actions).toHaveLength(2);
    actions[1]();
    actions[0]();
    expect(selected).toEqual(["img2img", "text2img"]);
});

test("unsaved UV, derived area, edit base, and independent subject have browser-ready local previews", () => {
    const markup = render({
        generationMode: "img2img",
        mask: { url: "blob:local-mask", name: "mask.png", width: 1200, height: 600 },
        reference: { url: "blob:local-reference", name: "reference.jpg", width: 1200, height: 600 },
        subject: { url: "blob:subject", name: "sculpture.jpg", width: 268, height: 304 },
        effectiveMaskUrl: "blob:derived-region",
    });
    const sources = [...markup.matchAll(/<img\b[^>]*\bsrc="([^"]+)"/g)].map((match) => match[1]);
    for (const src of ["blob:local-mask", "blob:local-reference", "blob:derived-region", "blob:subject"]) expect(sources).toContain(src);
    expect(markup).not.toContain("图片暂时无法显示");
    expect(markup).toContain("IP-Adapter");
    expect(markup).not.toContain('aria-label="Control Type（控制类型）"');
});

test("saved previews retain resource authorization instead of reusing an old session blob", () => {
    const saved = ScreenCreationPreviewImage({ src: "blob:previous-local-mask", storageKey: "resource:saved-mask", alt: "已保存蒙版", fallback: null });
    expect(saved.type).toBe(CachedResourceImage);
    expect(saved.props.storageKey).toBe("resource:saved-mask");
    expect(saved.props.src).toBe("");
    const remote = ScreenCreationPreviewImage({ src: "https://example.test/result.png", storageKey: "resource:result", fallback: null });
    expect(remote.type).toBe(CachedResourceImage);
    expect(remote.props.src).toBe("https://example.test/result.png");
});

test("available models have a readable recommendation while unknown saved models are marked unavailable", () => {
    const markup = render();
    expect(markup).toContain("xinsir_controlnet-canny-sdxl_V2");
    expect(markup).not.toContain('placeholder="控制模型 UUID / 标识"');
    expect(markup).toContain("<summary>查看模型标识</summary><code>" + controlId + "</code>");
    const unavailable = render({ advanced: { ...fixture().advanced, controlModel: "unlisted-control" } });
    expect(unavailable).toContain("原控制模型已不可用，请重新选择");
    expect(unavailable).not.toContain("当前场景的轮廓模型");
});

test("the real ModelPicker accepts only the screen-specific system catalog", () => {
    const props = fixture();
    const system = props.config.channels[0];
    const validCost = { ...system.modelCosts![0], displayName: "有效屏幕模型", defaultOptions: { family: "sd", controlNetModel: controlId, textToImageTemplateUuid: "text-template" } };
    system.models.push("missing-template");
    system.modelCosts = [validCost, { ...validCost, model: "missing-template", displayName: "缺少模板模型", defaultOptions: { family: "sd", controlNetModel: controlId } }];
    props.config.channels.push(createModelChannel({ ...system, id: "personal", scope: "user", name: "个人渠道", models: ["personal-model"], modelCosts: [{ ...validCost, model: "personal-model", displayName: "个人图片模型" }] }));
    const original = structuredClone(props.config);
    const config = screenPickerConfig(props.config);
    const renderPicker = (value: string) => renderToStaticMarkup(<ModelPicker config={config} value={value} capability="image" requirements={{ capability: "image", controlNetUnits: 1 }} onChange={noop} showSelectedPrice={false} />);

    expect(renderPicker("screen-ui-test::screen")).toContain("有效屏幕模型");
    for (const [value, label] of [
        ["screen-ui-test::missing-template", "缺少模板模型"],
        ["personal::personal-model", "个人图片模型"],
    ]) {
        const markup = renderPicker(value);
        expect(markup).toContain("选择模型");
        expect(markup).not.toContain(label);
    }
    expect(props.config).toEqual(original);
});

test("empty model state explains the next action without requiring users to understand provider settings", () => {
    const config = { ...defaultConfig, models: [], imageModels: [], channels: [] };
    const markup = render({ config, model: "", profile: undefined, disabledReason: screenModelError(config, "") });
    expect(markup).toContain("请联系管理员启用异形屏生图模型，再开始创作。");
    expect(markup).not.toContain("技术校验");
    expect(buttonAttributes(markup, "生成一张")).toContain("disabled");
});

test("a stale default or saved control never becomes selectable outside the configured model allowlist", () => {
    const props = fixture();
    const staleControl = "old-control-not-in-catalog";
    props.config.channels[0].modelCosts![0].defaultOptions = { controlNetModel: staleControl };
    props.advanced.controlModel = staleControl;
    const options = renderedControlOptions(props);
    expect(options.filter((option) => !option.disabled).map((option) => option.value)).toEqual([controlId]);
    expect(options.find((option) => option.value === staleControl)?.disabled).toBe(true);
});

test("generation readiness and active work control the real submit button and editable fields", () => {
    const ready = render({ canGenerate: true, disabledReason: undefined, prompt: "水下世界" });
    expect(buttonAttributes(ready, "生成一张")).not.toContain("disabled");
    const running = render({ canGenerate: true, busy: true, statusText: "正在生成屏幕画面…" });
    expect(buttonAttributes(running, "生成一张")).toContain("disabled");
    expect(running).toMatch(/<fieldset[^>]*disabled/);
    expect(running).toContain('role="status" aria-live="polite"');
    expect(running).toContain("正在生成屏幕画面…");
    const recoverable = render({ canGenerate: true, disabledReason: undefined, generateLabel: "继续读取结果", quoteLabel: "继续读取原任务，不会重新提交" });
    expect(buttonAttributes(recoverable, "继续读取结果")).not.toContain("disabled");
    expect(recoverable).toContain("继续读取原任务，不会重新提交");
});

test("screen creation stays directly below canvas and remains selected when short drama is disabled", () => {
    for (const shortDramaEnabled of [false, true]) {
        const snapshot = spyOn(useUserStore, "getInitialState").mockImplementation(() => ({ ...initialUserState, user: null, features: { ...initialUserState.features, shortDramaEnabled } }));
        restoreUserSnapshot = () => snapshot.mockRestore();
        const markup = renderToStaticMarkup(
            <App>
                <MemoryRouter initialEntries={["/screen-creation/canvas-test"]}>
                    <WorkspaceSidebarNav collapsed={false} onNavigate={noop} onOpenSearch={noop} onExpand={noop} onCollapse={noop} />
                </MemoryRouter>
            </App>,
        );
        const links = [...markup.matchAll(/<a\b([^>]*data-nav-id="([^"]+)"[^>]*)>/g)];
        const canvasIndex = links.findIndex((link) => link[2] === "canvas");
        expect(canvasIndex).toBeGreaterThanOrEqual(0);
        const screen = links[canvasIndex + 1];
        expect(screen?.[2]).toBe("screen-creation");
        expect(screen?.[1]).toContain('href="/screen-creation"');
        expect(screen?.[1]).toContain("is-active");
        snapshot.mockRestore();
        restoreUserSnapshot = undefined;
    }
});
