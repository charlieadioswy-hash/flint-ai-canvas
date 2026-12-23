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
import { screenControlParameters, screenF1StructurePreset, screenModelError, screenPickerConfig } from "../src/lib/canvas/irregular-screen-model";
import { ControlNetParameterFields } from "../src/components/controlnet-parameter-fields";
import { emptyScreenWizardFields } from "../src/lib/canvas/irregular-screen-fields";
import { emptyScreenWorkflow, screenRefinementRoundId, type ScreenRefinementRun } from "../src/lib/canvas/irregular-screen-workflow";
import { ScreenCreationWorkspace } from "../src/pages/screen-creation/screen-creation-workspace";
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
        styleReference: null,
        uploadStyleReference: async () => {},
        clearStyleReference: noop,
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
        clearMask: noop,
        maskMode: "alpha",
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
        disabledReason: "请先上传屏幕结构图",
        quoteLabel: "预计 1 积分",
        generate: noop,
        openCanvas: noop,
        openVersionInCanvas: async () => {},
        downloadResult: noop,
    };
}

function refinementFixture() {
    const { config, model } = fixture();
    const vision = createModelChannel({
        id: "screen-vision-test",
        name: "视觉模型",
        scope: "system",
        models: ["recommended-vision", "previous-vision"],
        modelCosts: [
            { model: "recommended-vision", displayName: "推荐视觉模型", capability: "text", billingMode: "per_request", unitPriceMicrocredits: 10000 },
            { model: "previous-vision", displayName: "上次视觉模型", capability: "text", billingMode: "per_request", unitPriceMicrocredits: 10000 },
        ],
    });
    return {
        config: normalizeConfigSnapshot({ config: { ...config, channels: [...config.channels, vision] } }).config,
        models: [model],
        textModels: ["screen-vision-test::recommended-vision", "screen-vision-test::previous-vision"],
        onStart: noop,
        onSubmitPrompt: noop,
        onResume: noop,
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

test("screen setup confirms the line drawing and display area before continuing; generation controls live in step four", () => {
    const first = render({ step: 1 });
    expect(first).toContain('aria-label="第 1 步 上传屏幕结构图"');
    expect(first).toContain('aria-label="上传屏幕结构图"');
    expect(first).not.toContain('aria-label="添加 LoRA"');
    expect(buttonAttributes(first, "结构图原图")).toContain('aria-pressed="true"');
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
    expect(common).not.toContain("结构底图模型");
    expect(markup).not.toContain("结构底图提示词");
    expect(common).toContain('aria-label="添加 LoRA"');
    expect(common).not.toContain('aria-label="参考方式"');
    expect(markup).not.toContain('aria-label="上传内容原图"');
    expect(markup).not.toContain('aria-label="蒙版重绘"');
    expect(markup).not.toContain('aria-label="生成方式"');
});

test("旧稿的屏内材质并入场景描述，边框材质和造型仍可单独调整", () => {
    const document = new Window().document;
    document.body.innerHTML = render({ step: 3, fields: { ...emptyScreenWizardFields(), space: "拱门大厅", finish: "地面为哑光石材" } });
    expect(document.body.textContent).not.toContain("表面材质");
    expect(document.body.textContent).toContain("边框造型");
    const label = Array.from(document.querySelectorAll("label")).find((element) => element.textContent === "场景描述");
    const field = document.getElementById(label!.htmlFor);
    expect(field?.textContent).toBe("拱门大厅\n屏内材质：地面为哑光石材");
    expect(field?.getAttribute("aria-required")).toBe("false");
    const hint = document.getElementById(field!.getAttribute("aria-describedby")!);
    expect(hint?.textContent).toContain("屏内墙面、地面或主体");
    expect(hint?.textContent).toContain("外框用料填在「边框材质」");
});

test("screen setup accepts color drawings and independent PNG masks, including restored legacy areas", () => {
    const input = { url: "blob:legacy-mask", name: "legacy.png", width: 1200, height: 600 };
    const markup = render({ step: 1, mask: input, effectiveMaskUrl: "blob:display" });
    const inputs = [...markup.matchAll(/<input\b([^>]*type="file"[^>]*)>/g)];
    expect(inputs.find((input) => input[1].includes('aria-label="上传屏幕结构图"'))?.[1]).toContain('accept="image/png,image/jpeg"');
    expect(inputs.find((input) => input[1].includes('aria-label="上传显示范围蒙版"'))?.[1]).toContain('accept="image/png"');
    expect(buttonAttributes(markup, "有效区域")).not.toContain("disabled");
    expect(buttonAttributes(markup, "叠加检查")).not.toContain("disabled");
    expect(buttonAttributes(markup, "确认结构并继续")).not.toContain("disabled");
    expect(buttonAttributes(markup, "仅使用线稿图")).not.toContain("disabled");
    expect(markup).not.toContain("蒙版识别方式");
    for (const maskMode of ["auto", "luminance", "color"] as const) {
        const legacy = render({ step: 1, mask: input, effectiveMaskUrl: "blob:legacy-derived", maskMode });
        expect(legacy).toContain("blob:legacy-derived");
        expect(legacy).not.toContain("蒙版识别方式");
    }
});

test("screen setup can confirm the line drawing without a mask and still lets the user add one", () => {
    const uv = { url: "blob:uv-only", name: "screen-uv.png", width: 1200, height: 600 };
    const markup = render({ step: 1, mask: uv, originalUV: uv });
    expect(markup).toContain(`<span>显示范围蒙版</span><small>可选</small>`);
    expect(markup).toContain("上传与线稿图同画幅的 PNG，支持灰度蒙版、屏外透明或黑底彩色图");
    expect(markup).toContain("当前仅使用线稿图，成图保留模型返回的画面。可在上方添加显示范围蒙版。");
    const document = new Window().document;
    document.body.innerHTML = markup;
    expect(document.querySelector<HTMLButtonElement>('button[aria-label="上传显示范围蒙版"]')?.disabled).toBe(false);
    expect(buttonAttributes(markup, "确认结构并继续")).not.toContain("disabled");
    expect(buttonAttributes(markup, "有效区域")).toContain("disabled");
    expect(buttonAttributes(markup, "叠加检查")).toContain("disabled");
    const generation = render({ step: 4, mask: uv, originalUV: uv, canGenerate: true, disabledReason: undefined });
    expect(generation).toContain("本次未使用");
    expect(buttonAttributes(generation, "生成一张")).not.toContain("disabled");
});

test("step four shows the editable picture prompt before the automatic structure instructions", () => {
    const automaticPrompt = "Align visible frame edges with the line drawing.";
    const fields = { ...emptyScreenWizardFields(), promptOverride: "A walnut music box." };
    const markup = render({ automaticPrompt, fields });
    expect(markup).toContain("画面提示词");
    expect(markup).not.toContain("3D 构图提示词");
    expect(markup).not.toContain("使用科幻跑车示例");
    expect(markup).toContain("自动加入的结构约束");
    expect(markup).toContain(automaticPrompt);
    expect(markup.match(/<textarea[^>]*aria-label="正向提示词"[^>]*>(.*?)<\/textarea>/s)?.[1]).toBe(fields.promptOverride);
    expect(markup.indexOf('aria-label="正向提示词"')).toBeLessThan(markup.indexOf("自动加入的结构约束"));
    expect(render({ fields })).not.toContain("自动加入的结构约束");
    const cached = render({ fields, cachedOptimization: { positive: "Detailed walnut.", negative: "No blur." }, submissionPreview: { positive: "Keep the outline. Detailed walnut. trigger", negative: "No blur." } });
    expect(cached).toContain("生成时将复用上次 AI 处理结果");
    expect(cached).toContain("最终发送内容预览");
    expect(cached).toContain("Keep the outline. Detailed walnut. trigger");
    expect(cached).toContain("Detailed walnut.");
    expect(cached).toContain("No blur.");
    expect(cached).toContain('aria-label="正向提示词"');
    expect(cached).toContain(fields.promptOverride);
    expect(cached).not.toContain("生成时使用当前提示词");
    expect(render({ fields: { ...emptyScreenWizardFields(), scene: "雪山", subject: "小熊" } })).toContain("画面主题：雪山\n主体：小熊");
});

test("the picture prompt stays beside the input and output previews in step four", () => {
    const document = new Window().document;
    document.body.innerHTML = render({ step: 4 });
    const selector = 'textarea[aria-label="正向提示词"]';
    const prompts = document.querySelectorAll(selector);
    expect(prompts).toHaveLength(1);

    const preview = document.querySelector('section[aria-label="生成输入预览"]');
    expect(preview?.previousElementSibling?.getAttribute("aria-label")).toBe("画面预览");
    const promptCard = document.querySelector('section[aria-label="画面提示词"]');
    expect(promptCard?.getAttribute("aria-label")).toBe("画面提示词");
    expect(promptCard?.querySelector(selector)).toBe(prompts[0]);
    const disclosure = prompts[0].closest("details");
    expect(disclosure?.querySelector("summary")?.textContent).toBe("画面提示词");
    expect(disclosure?.hasAttribute("open")).toBe(true);

    for (const step of [1, 2, 3, 5, 6] as const) {
        expect(render({ step })).not.toContain('aria-label="正向提示词"');
    }
});

test("the AI optimization button appears once beside the positive prompt label above its input", () => {
    const document = new Window().document;
    const { config, textModels } = refinementFixture();
    document.body.innerHTML = render({
        step: 4,
        promptOptimizationPicker: { config, choices: textModels, value: textModels[1], onChange: noop },
        promptOptimization: { context: "test context", hint: "使用视觉模型优化", run: async (input) => input },
    });
    const positive = document.querySelector('textarea[aria-label="正向提示词"]');
    const [optimize, ...duplicates] = [...document.querySelectorAll("button")].filter((button) => button.textContent?.trim() === "AI 优化提示词");
    const header = optimize?.closest(".screen-wizard-prompt-field-header");
    const label = header?.querySelector("label");
    const modelPickers = header?.querySelectorAll('button[aria-label="选择文本模型"]');

    expect(duplicates).toHaveLength(0);
    expect(modelPickers).toHaveLength(1);
    expect([...(header?.querySelectorAll("button") ?? [])]).toEqual([modelPickers?.[0], optimize]);
    expect(label?.textContent).toBe("正向提示词");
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

test("the subject step exposes six independent composition help buttons", () => {
    const document = new Window().document;
    document.body.innerHTML = render({ step: 3 });
    for (const label of ["主体位置", "主体尺度", "前景", "中景", "远景", "主体探出内框平面"]) {
        const help = document.querySelector<HTMLButtonElement>(`button[aria-label="查看${label}说明"]`);
        expect(help?.type).toBe("button");
        expect(help?.getAttribute("aria-expanded")).toBe("false");
        expect(help?.closest("label")).toBeNull();
        expect(help?.parentElement?.querySelector("label")?.textContent).toBe(label);
    }
    const checkbox = document.querySelector('label:has(> input[type="checkbox"])');
    expect(checkbox?.textContent).toBe("主体探出内框平面");
    expect(checkbox?.parentElement?.querySelector('button[aria-label="查看主体探出内框平面说明"]')).not.toBeNull();
});

test("style selection is optional and the picture description owns both reference images", () => {
    const fields = emptyScreenWizardFields();
    const styles = render({ step: 2, fields });
    expect(buttonAttributes(styles, "继续描述画面")).not.toContain("disabled");
    expect(styles).toContain("自定义风格");
    expect(styles).not.toContain('aria-label="上传风格参考图"');
    expect(styles).not.toContain('aria-label="上传主体参考图"');
    expect(buttonAttributes(render({ step: 3, fields }), "确认画面并继续")).toContain("disabled");
    Object.assign(fields, { scene: "内厅" });
    const subject = render({ step: 3, fields, styleReference: { name: "水彩", url: "blob:style" }, mask: { url: "blob:screen", name: "screen.png" }, subject: { url: "blob:statue", name: "双人雕像", width: 268, height: 304 } });
    expect(subject).toContain('aria-label="上传主体参考图"');
    expect(subject).toContain('aria-label="上传风格参考图"');
    expect(subject).toContain('aria-label="放大风格参考图"');
    for (const label of ["主题", "边框材质", "主体", "场景", "动作", "光影", "氛围"]) expect(subject).toContain(label);
    expect(subject).toContain("供 AI 优化提示词时提取主体特征");
    expect(subject).toContain('aria-label="放大线稿图"');
    expect(subject).toContain('aria-label="放大主体参考图"');
    expect(subject).toContain("268 × 304");
    expect(subject).toContain("主体尺度");
    expect(subject).toContain('aria-label="参考特征"');
    expect(subject).not.toContain('aria-label="上传内容原图"');
    expect(buttonAttributes(subject, "确认画面并继续")).not.toContain("disabled");
});

test("standard models describe prompt generation and output mask processing without subject inputs", () => {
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
    const markup = render({ config, model, profile, fields, subject: { url: "blob:subject", name: "样图" }, effectiveMaskUrl: "blob:display" });
    expect(markup).toContain("模型按提示词生成画面。生成后按显示范围蒙版遮黑屏外区域。");
    expect(markup).not.toContain("blob:subject");
    expect(markup).not.toContain('aria-label="参考方式"');
    expect(markup).not.toContain('aria-label="上传内容原图"');
});

test("单帧可跳过精修，第六步预留扩精度，交付只使用选定版本", () => {
    const empty = render({ step: 6 });
    expect(empty).toContain("还没有生成版本");
    expect(buttonAttributes(empty, "扩精度（暂未开放）")).toContain("disabled");
    expect(buttonAttributes(empty, "继续制作")).not.toContain("disabled");
    const draft = { ...emptyScreenWorkflow().drafts.main, uv: { storageKey: "resource:uv", width: 1280, height: 720 }, size: "1280x720" };
    const result = { id: "frame", storageKey: "resource:frame", url: "blob:preview", snapshot: { draft, prompt: "test", modelLabel: "F.1", createdAt: "2026-12-01" } };
    const props = { results: [result], selectedResultId: "frame", canvasId: "scene" };
    const preview = render({ ...props, step: 4 });
    expect(buttonAttributes(preview, "跳过精修，直接交付")).not.toContain("disabled");
    const delivery = render({ ...props, step: 6, refinement: refinementFixture() });
    expect(buttonAttributes(delivery, "扩精度（暂未开放）")).toContain("disabled");
    expect(buttonAttributes(delivery, "选定此版并导出")).not.toContain("disabled");
    expect(buttonAttributes(delivery, "将此版带入画布")).not.toContain("disabled");
    expect(delivery).not.toContain("生成精修提示词");
    expect(delivery).toContain("以下文件会打包为一个 ZIP");
    expect(delivery).toContain("合成图.png");
    expect(delivery).toContain("线稿对位图.png");
    expect(delivery).not.toContain("显示范围蒙版.png");
    expect(delivery).toContain("人工自查（选填）");
    expect(delivery).toContain("不影响下载或交付");
    const legacy = render({ step: 6, results: [{ id: "old", url: "blob:old" }], selectedResultId: "old" });
    expect(legacy).not.toContain("将此版带入画布");
    expect(legacy).toContain("下载历史成图");
    expect(legacy).not.toContain("打包为一个 ZIP");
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
    expect(review).toContain("显示范围蒙版.png");
    expect(review).toContain("不会改变 AI 自动校对结果");
    for (const text of ["当时的底模", "木雕质感", "0.65", "preserved pose", "选定此版并导出", "基于 V02 修改"]) expect(review).toContain(text);
    expect(review.indexOf('aria-label="历史版本"')).toBeLessThan(review.indexOf("<footer"));
    expect(review).toContain("提交提示词");
    expect(review).toContain("提交时选择的 LoRA");
    expect(review).toContain("此版本未保存套蒙版前的原图");
    expect(review).not.toContain("结构底图");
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

test("a two-stage historical version exposes its structural base with both model names", () => {
    const draft = emptyScreenWorkflow().drafts.main;
    draft.generationMode = "img2img";
    draft.contentReference = { storageKey: "resource:unused", width: 90, height: 60 };
    const current = {
        id: "finished",
        url: "blob:finished",
        snapshot: {
            draft,
            createdAt: "2026-12-01",
            prompt: "preserve the projection",
            modelLabel: "GPT Image",
            structureBase: { taskId: "stage-1", storageKey: "resource:f1", width: 1280, height: 720, modelLabel: "F.1" },
            standardReferences: true as const,
        },
    };
    const results = [current, { id: "single", url: "blob:single" }];
    const review = render({ step: 5, results, selectedResultId: current.id });
    expect(buttonAttributes(review, "结构底图")).not.toContain("disabled");
    expect(review).toContain("<b>结构底图模型</b> F.1");
    expect(review).toContain("<b>最终生图模型</b> GPT Image");
    expect(review).not.toContain("内容原图");
    const previous = render({ step: 5, results, selectedResultId: "single" });
    expect(previous).not.toContain("结构底图");
    expect(previous).not.toContain("<b>结构底图模型</b>");
});

test("refinement shows independent model selectors, saved round decisions and a resumable checkpoint", () => {
    const draft = emptyScreenWorkflow().drafts.main;
    draft.uv = { storageKey: "resource:uv", width: 1280, height: 720 };
    draft.mask = { ...draft.uv, storageKey: "resource:mask" };
    const image = { ...draft.uv, storageKey: "resource:base" };
    const base = { id: "base", url: "blob:base", snapshot: { draft, prompt: "Original", modelLabel: "F.1", createdAt: "2026-12-01" } };
    const refinement = refinementFixture();
    const ready = render({ step: 5, results: [base], selectedResultId: base.id, refinement });
    expect(ready).toContain("每次生成一张精修图");
    expect(ready).toContain('aria-haspopup="listbox" aria-expanded="false" aria-label="精修模型"');
    expect(ready).toContain('aria-haspopup="listbox" aria-expanded="false" aria-label="评估文本模型"');
    expect(ready).toContain("推荐视觉模型");
    expect(buttonAttributes(ready, "生成精修提示词")).not.toContain("disabled");
    const noVision = render({ step: 5, results: [base], selectedResultId: base.id, refinement: { ...refinement, textModels: [] } });
    expect(buttonAttributes(noVision, "生成精修提示词")).toContain("disabled");
    expect(noVision).toContain("请先选择可用的评估文本模型");
    const run: ScreenRefinementRun = {
        base: image,
        textModel: refinement.textModels[1],
        imageModel: "gpt-image",
        status: "running",
        rounds: [{ round: 1, editPrompt: "refine", image: { ...image, storageKey: "resource:round" }, outcome: "accepted", summary: "轮廓和折线通过" }],
        bestRound: 1,
        summary: "轮廓和折线通过",
    };
    const attempt = { ...base, id: screenRefinementRoundId(base.id, 1), url: "blob:refined", refinementBaseId: base.id, refinementRound: 1, refinementOutcome: "accepted" as const };
    const restored = render({ step: 5, results: [attempt, base], selectedResultId: attempt.id, refinement: { ...refinement, run } });
    expect(restored).toContain('aria-label="查看 V01"');
    expect(restored).toContain('aria-label="查看 V01 · 精修 1"');
    expect(restored).toContain('aria-label="精修轮次" tabindex="0"');
    expect(restored).not.toContain('aria-label="评估文本模型"');
    expect(restored).toContain('aria-current="true"><strong>第 1 轮</strong>');
    expect(restored).toContain("推荐交付");
    expect(restored.match(/轮廓和折线通过/g)).toHaveLength(1);
    expect(restored).toContain("已校对 1 轮");
    expect(restored.match(/type="checkbox"/g)).toHaveLength(3);
    expect(restored).toContain("选定此版并导出");
    expect(restored).not.toContain("基于 V01 · 精修 1 修改");
    expect(buttonAttributes(restored, "继续精修")).not.toContain("disabled");
    const legacyWaiting = render({
        step: 5,
        results: [attempt, base],
        selectedResultId: attempt.id,
        refinement: { ...refinement, run: { ...run, status: "awaiting-prompt", plan: { summary: "历史自动建议", editPrompt: "old suggestion" } } },
    });
    expect(legacyWaiting).toMatch(/<textarea[^>]*>refine<\/textarea>/);
    expect(legacyWaiting).not.toContain("历史自动建议");
    const completed = render({ step: 5, results: [attempt, base], selectedResultId: attempt.id, refinement: { ...refinement, run: { ...run, status: "complete" } } });
    expect(completed).toContain("精修已完成");
    expect(completed).not.toContain("继续精修");
    expect(completed).toContain("上次视觉模型");
    expect(completed).toContain('aria-label="评估文本模型"');
    expect(buttonAttributes(completed, "提交精修")).not.toContain("disabled");
    expect(completed).toMatch(/<textarea[^>]*>refine<\/textarea>/);
    expect(completed).not.toContain("生成精修提示词");
    const rejectedRun = { ...run, status: "complete" as const, bestRound: undefined, rounds: [{ ...run.rounds[0], outcome: "rejected" as const, rawImage: run.rounds[0].image, image: undefined }] };
    const rejected = render({ step: 5, results: [{ ...attempt, refinementOutcome: "rejected", refinementRawOnly: true }, base], selectedResultId: attempt.id, refinement: { ...refinement, run: rejectedRun } });
    expect(rejected).toContain("下载此轮成图");
    expect(rejected).not.toContain("选定此版并导出");
    expect(rejected).not.toContain("打包为一个 ZIP");
    expect(rejected).not.toContain('type="checkbox"');
    expect(rejected).toContain('aria-label="放大V01 · 精修 1 生图原图"');
    expect(rejected).toContain("<strong>第 1 轮</strong> · 未通过");
    expect(rejected).not.toContain("此版本未保存套蒙版前的原图");
    const retry = render({ step: 5, results: [base], selectedResultId: base.id, refinement: { ...refinement, run: { ...rejectedRun, status: "failed" }, retryTextModels: [refinement.textModels[0]], onRetryRegistration: noop } });
    expect(buttonAttributes(retry, "重试上次对位与校对")).toContain("disabled");
    expect(retry).toContain("所选评估模型无法读取上次校对所需的全部图片");
    expect(buttonAttributes(retry, "提交精修")).not.toContain("disabled");
    const onlyRetry = render({ step: 5, results: [base], selectedResultId: base.id, refinement: { ...refinement, run: { ...rejectedRun, status: "failed" }, textModels: [], retryTextModels: refinement.textModels, onRetryRegistration: noop } });
    expect(buttonAttributes(onlyRetry, "重试上次对位与校对")).not.toContain("disabled");
    expect(buttonAttributes(onlyRetry, "提交精修")).toContain("disabled");
    const archived = render({ step: 5, results: [{ ...attempt, refinementOutcome: "rejected", refinementRawOnly: true }, base], selectedResultId: attempt.id, refinement: { ...refinement, run: { ...run, id: "retry" } } });
    expect(archived).toContain('aria-label="放大V01 · 精修 1 生图原图"');
    expect(archived).not.toContain('aria-current="true"><strong>第 1 轮</strong>');
    expect(archived).not.toContain("提交精修");
});

test("refinement round status distinguishes active generation and review from saved checkpoints", () => {
    const draft = emptyScreenWorkflow().drafts.main;
    const image = { storageKey: "resource:base", width: 1280, height: 720 };
    const base = { id: "base", url: "blob:base", snapshot: { draft, prompt: "Original", modelLabel: "F.1", createdAt: "2026-12-01" } };
    const pending = { round: 1, editPrompt: "Refine" };
    const rawImage = { ...image, storageKey: "resource:raw" };
    for (const [round, active, paused, resume] of [
        [pending, "生成中", "等待生成", "继续精修"],
        [{ ...pending, rawImage }, "对位中", "待对位", "继续对位与校对"],
        [{ ...pending, rawImage, image }, "校对中", "待校对", "继续校对"],
    ] as const) {
        const run: ScreenRefinementRun = { base: image, imageModel: "image", textModel: "vision", status: "running", rounds: [round] };
        const refinement = { ...refinementFixture(), models: [], textModels: [], run, onEndRound: noop };
        for (const [busy, label] of [
            [true, active],
            [false, paused],
        ] as const) {
            const markup = render({ step: 5, results: [base], selectedResultId: base.id, refinement, busy });
            expect(markup).toContain(`<strong>第 1 轮</strong> · ${label}`);
            expect(markup.includes("结束本轮并修改")).toBe(!busy && round !== pending);
            if (!busy) expect(buttonAttributes(markup, resume)).not.toContain("disabled");
        }
    }
    const review = { step: 5 as const, results: [base], selectedResultId: base.id };
    const run: ScreenRefinementRun = { base: image, imageModel: "image", textModel: "vision", status: "running", rounds: [{ ...pending, rawImage, image }] };
    const refinement = { ...refinementFixture(), run, onEndRound: noop };
    const unavailable = render({ ...review, refinement: { ...refinement, unavailableReason: "模型下线", replacement: { capability: "text", models: refinement.textModels, onReplace: noop } } });
    expect(buttonAttributes(unavailable, "结束本轮并修改")).not.toContain("disabled");
    expect(unavailable).toContain("已提交的校对任务不会取消");
    const stopped = render({ ...review, refinement: { ...refinement, run: { ...run, status: "stopped" } } });
    expect(stopped).toContain("本轮已结束");
    expect(stopped).toContain("未校对");
    expect(stopped).not.toContain("结束本轮并修改");
    expect(stopped).toMatch(/<textarea(?![^>]*readonly)[^>]*>Refine<\/textarea>/i);
    expect(buttonAttributes(stopped, "提交精修")).not.toContain("disabled");
    const unreviewed = { ...base, id: "round", refinementBaseId: base.id, refinementRound: 1, refinementRawOnly: true };
    const preview = render({ ...review, results: [unreviewed, base], selectedResultId: unreviewed.id, refinement: { ...refinement, run: { ...run, status: "stopped", rounds: [{ ...pending, rawImage }] } } });
    expect(preview).toContain("下载此轮成图");
    expect(preview).not.toContain("选定此版并导出");
    expect(preview).not.toContain("将此版带入画布");
});

test("version review shows only the active base's refinement thumbnails below its preview", () => {
    const first = { id: "first", url: "blob:first" };
    const second = { id: "second", url: "blob:second" };
    const third = { id: "third", url: "blob:third" };
    const firstRound = { id: "first-round", url: "blob:first-round", refinementBaseId: first.id, refinementRound: 1 };
    const secondRound = { id: "second-round", url: "blob:second-round", refinementBaseId: second.id, refinementRound: 1 };
    const laterRound = { id: "later-round", url: "blob:later-round", refinementBaseId: second.id, refinementRunNumber: 2, refinementRound: 1 };
    const results = [third, laterRound, secondRound, second, firstRound, first];
    const review = render({ step: 5, results, selectedResultId: laterRound.id });
    const thumbnails = (markup: string) => [...markup.matchAll(/aria-label="查看 ([^"]+)"/g)].map((match) => match[1]);
    const refinement = review.match(/aria-label="精修版本">([\s\S]*?)<\/section>/)?.[1] || "";
    const history = review.match(/aria-label="历史版本">([\s\S]*?)<\/section>/)?.[1] || "";
    expect(review).toContain("生成历史 · 3");
    expect(review).toMatch(/<\/figure>[\s\S]*aria-label="精修版本"/);
    expect(thumbnails(refinement)).toEqual(["V02 · 精修 1", "V02 · 第 2 次 · 精修 1"]);
    expect(refinement).toContain('aria-label="查看 V02 · 第 2 次 · 精修 1" aria-pressed="true"');
    expect(thumbnails(history)).toEqual(["V03", "V02", "V01"]);
    expect(history).toContain('aria-label="查看 V02" aria-pressed="true"');
    expect(thumbnails(render({ step: 5, results, selectedResultId: first.id }))).toEqual(["V01 · 精修 1", "V03", "V02", "V01"]);
    expect(render({ step: 5, results, selectedResultId: third.id })).not.toContain('aria-label="精修版本"');
});

test("refinement resumes active runs and keeps the prompt editable after failure", () => {
    const draft = emptyScreenWorkflow().drafts.main;
    const image = { storageKey: "resource:base", width: 1280, height: 720 };
    const base = { id: "base", url: "blob:base", snapshot: { draft, prompt: "Original", modelLabel: "F.1", createdAt: "2026-12-01" } };
    const run: ScreenRefinementRun = { base: image, imageModel: "old-image", textModel: "vision", status: "running", rounds: [{ round: 1, editPrompt: "Refine", outcome: "accepted", summary: "保留上一轮" }], bestRound: 1 };
    const review = { step: 5 as const, results: [base], selectedResultId: base.id };
    const setup = refinementFixture();
    const refinement = {
        ...setup,
        models: [],
        run,
        replacement: { capability: "image" as const, models: setup.models, onReplace: noop },
    };
    const selectable = render({ ...review, refinement });
    expect(selectable).toContain("保留上一轮");
    expect(selectable).toContain('aria-haspopup="listbox" aria-expanded="false" aria-label="精修模型"');
    expect(selectable).not.toContain('aria-label="评估文本模型"');
    expect(buttonAttributes(selectable, "更换模型并继续")).not.toContain("disabled");

    const noModel = render({ ...review, refinement: { ...refinement, replacement: { ...refinement.replacement, capability: "text", models: [] } } });
    expect(noModel).toContain("当前没有可用的评估模型。");
    expect(noModel).not.toContain("更换模型并继续");
    expect(buttonAttributes(noModel, "继续精修")).not.toContain("disabled");

    const failed = render({ ...review, refinement: { ...refinement, models: setup.models, replacement: undefined, run: { ...run, status: "failed" } } });
    expect(failed).toContain("精修已中止");
    const failedPrompt = "保留黄铜边框，只降低反光。";
    const failedManualRun = { ...run, status: "failed" as const, manual: true as const, rounds: [{ round: 1, editPrompt: failedPrompt }] };
    const failedManual = render({ ...review, refinement: { ...refinement, run: failedManualRun, replacement: undefined } });
    expect(failedManual).toMatch(new RegExp(`<textarea[^>]*>${failedPrompt}</textarea>`));
    expect(failed).not.toContain("更换模型并继续");
    expect(failed).not.toContain("继续精修");
    expect(buttonAttributes(failed, "提交精修")).not.toContain("disabled");
    expect(failed).not.toContain("生成精修提示词");

    const failedBeforeSuggestion = render({ ...review, refinement: { ...setup, run: { ...run, status: "failed", rounds: [] } } });
    expect(failedBeforeSuggestion).toMatch(/<textarea[^>]*><\/textarea>/);
    expect(buttonAttributes(failedBeforeSuggestion, "提交精修")).toContain("disabled");
    expect(failedBeforeSuggestion).not.toContain("生成精修提示词");
});

test("review distinguishes subject prompt references from legacy generation inputs", () => {
    const draft = emptyScreenWorkflow().drafts.main;
    const subject = { storageKey: "resource:subject", width: 90, height: 60, name: "主体原画" };
    draft.subjectOriginal = subject;
    draft.contentReference = { storageKey: "resource:base", width: 100, height: 60, name: "改绘原画" };
    const result = { id: "r", url: "blob:r", snapshot: { draft, prompt: "", modelLabel: "XL", createdAt: "2026-12-01" } };
    const markup = () => render({ step: 5, results: [result], selectedResultId: "r" });
    expect(markup()).toContain("<figcaption>主体参考（提示词）</figcaption>");
    draft.subject = subject;
    draft.subjectOriginal = undefined;
    expect(markup()).toContain("<figcaption>主体参考（提示词）</figcaption>");
    draft.fields.referenceMode = "joint";
    expect(markup()).toContain("<figcaption>主体参考</figcaption>");
    expect(markup()).not.toContain("内容原图");
    draft.generationMode = "img2img";
    draft.fields.referenceMode = "structure";
    expect(markup()).toContain("内容原图");
    expect(markup()).not.toContain("主体参考");
    draft.fields.referenceMode = "joint";
    draft.fields.useSubject = false;
    expect(markup()).not.toContain("主体参考");
});

test("review displays the working subject and edit details for multi-reference refinement", () => {
    const draft = emptyScreenWorkflow().drafts.main;
    draft.fields.referenceMode = "structure";
    draft.size = "1920x1080";
    draft.modelSize = "1280x720";
    draft.generationMode = "img2img";
    draft.contentReference = { storageKey: "image:content", width: 90, height: 60, name: "内容原画" };
    draft.subject = { storageKey: "image:working", width: 90, height: 60, name: "主体工作图" };
    draft.subjectOriginal = { storageKey: "image:original", width: 180, height: 120, name: "主体原画" };
    const base = { id: "base", url: "blob:base" };
    const previous = { id: "previous", url: "blob:previous", refinementBaseId: base.id, refinementRound: 1, refinementOutcome: "accepted" as const };
    const round = {
        id: "round",
        url: "blob:round",
        refinementBaseId: base.id,
        refinementRound: 2,
        snapshot: { draft: { ...draft, sourceVersionId: previous.id }, prompt: "Refine wood grain", modelLabel: "GPT Image", standardImageModel: true, createdAt: "2026-12-01" },
    };
    const markup = (referenceMode?: "multi") => render({ step: 5, results: [{ ...round, refinementReferenceMode: referenceMode }, previous, base], selectedResultId: round.id });
    const multi = markup("multi");
    expect(multi).toContain('alt="主体工作图"');
    expect(multi).toContain("<figcaption>主体参考</figcaption>");
    expect(multi).not.toContain('alt="主体原画"');
    expect(multi).not.toContain("内容原图");
    expect(multi).toContain("<b>工作画幅</b> 1920x1080");
    expect(multi).toContain("<b>编辑指令</b> Refine wood grain");
    expect(multi).toContain("<b>精修输入</b> V01 · 精修 1");
    draft.fields.useSubject = false;
    expect(markup("multi")).not.toContain("主体参考");
    const legacy = markup();
    expect(legacy).toContain("内容原图");
    expect(legacy).toContain("<b>生成尺寸</b> 1280x720");
    expect(legacy).toContain("<b>提交提示词</b> Refine wood grain");
});

test("standard model history hides Liblib parameter labels for new and legacy versions", () => {
    const draft = emptyScreenWorkflow().drafts.main;
    draft.advanced = { ...fixture().advanced, seed: 123, negativePrompt: "unused negative prompt" };
    for (const protocol of [{ standardImageModel: true }, { standardReferences: true }] as const) {
        const result = { id: "r", url: "blob:r", snapshot: { ...protocol, draft, prompt: "actual prompt", modelLabel: "GPT Image", createdAt: "2026-12-01" } };
        const markup = render({ step: 5, results: [result], selectedResultId: "r" });
        expect(markup).toContain("actual prompt");
        for (const text of ["LoRA", "随机种子", "负面提示词"]) expect(markup).not.toContain(text);
    }
});

test("Liblib history uses the submitted negative prompt and falls back for legacy versions", () => {
    const draft = { ...emptyScreenWorkflow().drafts.main, advanced: { ...fixture().advanced, negativePrompt: "避免模糊" } };
    const snapshot = { draft, prompt: "actual prompt", modelLabel: "F.1", createdAt: "2026-12-01" };
    const results = [
        { id: "legacy", url: "blob:legacy", snapshot },
        { id: "optimized", url: "blob:optimized", snapshot: { ...snapshot, negativePrompt: "Avoid blur." } },
        { id: "empty", url: "blob:empty", snapshot: { ...snapshot, negativePrompt: "" } },
    ];
    const review = (selectedResultId: string) => render({ step: 5, results, selectedResultId });
    expect(review("legacy")).toContain("<b>负面提示词</b> 避免模糊");
    const optimized = review("optimized");
    expect(optimized).toContain("<b>负面提示词</b> Avoid blur.");
    expect(optimized).not.toContain("避免模糊");
    expect(review("empty")).not.toContain("负面提示词");
});

test("F.1 history renders the recorded Inpaint and Canny control values", () => {
    const draft = emptyScreenWorkflow().drafts.main;
    const controls = [
        { id: "inpaint", imageBindingId: "screen-control", maskBindingId: "screen-mask", parameters: { ...screenF1StructurePreset.inpaint, strength: 0.81, end: 0.87 } },
        { id: "canny", imageBindingId: "screen-control", parameters: { ...screenF1StructurePreset.canny, strength: 0.59, end: 0.52 } },
    ];
    const result = { id: "r", url: "blob:r", snapshot: { draft, controls, prompt: "actual prompt", modelLabel: "F.1", createdAt: "2026-12-01" } };
    const document = new Window().document;
    document.body.innerHTML = render({ step: 5, results: [result], selectedResultId: "r" });
    expect(document.body.textContent).toContain("inpaint_global_harmonious · 强度 0.81 · 生效区间 0–0.87");
    expect(document.body.textContent).toContain("canny · 强度 0.59 · 生效区间 0–0.52");
});

test("advanced controls use plain labels with accessible professional explanations", () => {
    const markup = render();
    for (const [label, technical] of [
        ["细节迭代次数", "steps"],
        ["描述贴合程度", "CFG"],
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

test("the F.1 preset reports active UV controls while keeping LoRA and size options", () => {
    const document = new Window().document;
    document.body.innerHTML = render({ fixedStructureControls: true, effectiveMaskUrl: "blob:display" });
    expect(document.body.textContent).toContain("完整屏幕结构图用于 Inpaint（强度 0.9）和 Canny（强度 0.65）");
    for (const label of ["添加 LoRA", "模型生成尺寸", "复现种子"]) expect(document.querySelector(`[aria-label="${label}"]`)).not.toBeNull();
    for (const label of ["ControlNet 设置", "生成方式", "上传内容原图", "蒙版重绘", "画面变化幅度"]) expect(document.querySelector(`[aria-label="${label}"]`)).toBeNull();
    expect(document.body.textContent).toContain("交付尺寸");

    const uvOnly = render({ fixedStructureControls: true });
    expect(uvOnly).toContain("完整屏幕结构图用于 Canny（强度 0.65）");
    expect(uvOnly).not.toContain("Inpaint（强度");
});

test("generation input preview shows the UV and display mask but excludes the subject", () => {
    const markup = render({
        mask: { url: "blob:local-mask", name: "mask.png", width: 1200, height: 600 },
        subject: { url: "blob:subject", name: "sculpture.jpg", width: 268, height: 304 },
        effectiveMaskUrl: "blob:derived-region",
    });
    const document = new Window().document;
    document.body.innerHTML = markup;
    const preview = document.querySelector('section[aria-label="生成输入预览"]');
    expect([...preview!.querySelectorAll("img")].map((image) => image.getAttribute("src"))).toEqual(["blob:local-mask", "blob:derived-region"]);
    expect(preview!.textContent).toContain("线稿图");
    expect(markup).not.toContain("图片暂时无法显示");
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
    const hint = "点击生成单帧时，尚未优化的提示词将先由 AI 优化，再生成图片。";
    expect(ready).not.toContain(hint);
    const optimizing = render({ step: 4, canGenerate: false, busy: true, generateLabel: "生成画面", optimizeBeforeGeneration: true, statusText: "正在执行 AI 优化并译为英文…" });
    expect(optimizing).toContain(hint);
    expect(buttonAttributes(optimizing, "生成画面")).toContain("disabled");
    const document = new Window().document;
    document.body.innerHTML = optimizing;
    expect(document.querySelector('[role="status"][aria-live="polite"]')?.textContent).toContain("正在执行 AI 优化并译为英文…");
    const running = render({ canGenerate: true, busy: true, statusText: "正在生成屏幕画面…" });
    expect(buttonAttributes(running, "生成一张")).toContain("disabled");
    expect(running).toMatch(/<fieldset[^>]*disabled/);
    expect(running).toContain('role="status" aria-live="polite"');
    expect(running).toContain("正在生成屏幕画面…");
    const recoverable = render({ canGenerate: true, disabledReason: undefined, generateLabel: "继续读取结果", quoteLabel: "继续读取原任务，不会重新提交" });
    expect(buttonAttributes(recoverable, "继续读取结果")).not.toContain("disabled");
    expect(recoverable).toContain("继续读取原任务，不会重新提交");
    const failedRefinement = render({ canGenerate: true, disabledReason: undefined, generateLabel: "精修成图", error: "画布参考图缺失" });
    expect(failedRefinement).toMatch(/<footer[^>]*class="screen-step-footer"[\s\S]*?<small[^>]*role="alert"[^>]*>画布参考图缺失<\/small>/);
    expect(buttonAttributes(failedRefinement, "精修成图")).not.toContain("disabled");
});

test("第 4 步等待文字时显示阶段、耗时与后续操作，提交图片时不再提供停止等待", () => {
    const wait = { startedAt: new Date().toISOString(), phase: "optimize" as const, automatic: false, stop: noop };
    const manual = render({ promptWait: wait, statusText: "正在执行 AI 优化并译为英文…", error: "上次失败" });
    const document = new Window().document;
    document.body.innerHTML = manual;
    const footer = document.querySelector("footer.screen-step-footer")!;
    expect(footer.querySelector('[role="timer"]')?.textContent).toContain("已等待");
    expect(footer.textContent).toContain("正在执行 AI 优化并译为英文");
    expect(footer.textContent).toContain("完成后可继续编辑");
    expect(footer.textContent).not.toContain("上次失败");
    expect(buttonAttributes(manual, "优化中")).toContain("disabled");
    expect(buttonAttributes(manual, "停止等待")).not.toContain("disabled");
    const automatic = render({ busy: true, promptWait: { ...wait, automatic: true, phase: "shorten" }, statusText: "正在精简超长英文提示词…" });
    expect(automatic).toContain("完成后自动生成一张图片");
    expect(automatic).toContain("已提交的文字任务仍可能计费");
    expect(buttonAttributes(automatic, "精简中")).toContain("disabled");
    expect(buttonAttributes(automatic, "停止等待")).not.toContain("disabled");
    expect(render({ busy: true, statusText: "正在提交生成任务…" })).not.toContain("停止等待");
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
