import { afterAll, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { createElement, createRef, type ReactNode } from "react";
import type { DramaModelOption, DramaSettings, DramaSummary } from "@/services/api/drama";
import { findDramaStyle } from "@/lib/drama/drama-styles";
import { DRAMA_STYLE_PROMPT_MAX_LENGTH } from "@/lib/drama/style-limits";

const browser = new Window({ url: "http://localhost" });
for (const [key, value] of Object.entries({
    window: browser,
    document: browser.document,
    navigator: browser.navigator,
    HTMLElement: browser.HTMLElement,
    Element: browser.Element,
    Node: browser.Node,
    Event: browser.Event,
    getComputedStyle: browser.getComputedStyle.bind(browser),
    IS_REACT_ACT_ENVIRONMENT: true,
}))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
let option: DramaModelOption;
const textModel = { logicalModelId: "test-text" };
const scriptModel = { logicalModelId: "test-script" };
const textOptions: DramaModelOption[] = [
    { choice: textModel, capability: "text", label: "默认文本", priceLabel: "", thinkingLevels: ["high", "off", "medium"] },
    { choice: scriptModel, capability: "text", label: "分镜模型", priceLabel: "", thinkingLevels: ["max", "low"] },
];
mock.module("antd", () => ({
    App: { useApp: () => ({ modal: { confirm: () => undefined } }) },
    Button: ({ children, type: _type, size: _size, ...props }: Record<string, unknown>) => createElement("button", props, children as ReactNode),
    Input: Object.assign((props: Record<string, unknown>) => createElement("input", props), {
        TextArea: ({ autoSize: _autoSize, count, ...props }: { count?: { max: number; strategy: (value: string) => number }; value: string }) =>
            createElement("textarea", { ...props, "data-count-max": count?.max, "data-count": count?.strategy(props.value) }),
    }),
    Select: ({ options, onChange, ...props }: { options: Array<{ value: string; label: string; disabled?: boolean }>; onChange: (value: string) => void }) =>
        createElement(
            "select",
            { ...props, onChange: (event: Event) => onChange((event.target as HTMLSelectElement).value) },
            options.map((item) => createElement("option", { key: item.value, value: item.value, disabled: item.disabled }, item.label)),
        ),
}));
mock.module("@/components/ui/product/app-modal", () => ({ AppModal: () => null }));
mock.module("@/components/canvas/canvas-style-picker-modal", () => ({
    CanvasStylePickerModal: ({ open, onSelect }: { open: boolean; onSelect: (style: { title: string; prompt: string; profile: { negativePrompt: string } }) => void }) =>
        open ? <button onClick={() => onSelect({ title: "我的水墨风格", prompt: "水墨留白", profile: { negativePrompt: "过度锐化" } })}>使用我的水墨风格</button> : null,
    canvasStylePresets: [],
    userStylePreset: () => undefined,
}));
mock.module("@/services/api/style-profiles", () => ({ listStyleProfiles: async () => ({ profiles: [] }) }));
mock.module("@/pages/projects/asset-scheme", () => ({ AssetSchemePicker: () => null, useAssetSchemes: () => ({ data: { schemes: [], sceneSchemes: [] } }) }));
mock.module("@/pages/projects/character-template-picker", () => ({ CharacterTemplatePicker: () => null }));
mock.module("@/pages/projects/drama-model-picker", () => ({ DramaModelPicker: () => null, useDramaModelCatalog: () => ({ data: { options: { video: [option], image: [], text: textOptions } } }) }));
mock.module("@/pages/projects/style-picker", () => ({ DramaStylePicker: () => null }));
mock.module("@/pages/projects/storyboard-rules", () => ({ EpisodeDurationInput: ({ label }: { label: string }) => <input aria-label={label} readOnly />, StoryboardRules: () => null }));
const { WorkflowConfiguration } = await import("@/pages/projects/workflow-configuration");
import type { WorkflowConfigurationHandle } from "@/pages/projects/workflow-configuration";

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
const baseSettings = {
    styleName: "自定义",
    stylePrompt: "明亮画面",
    aspectRatio: "9:16",
    language: "中文",
    videoContinuity: "parallel",
    models: { video: { logicalModelId: "test-video" } },
    assets: { scenePrompt: "", characterPrompt: "" },
} as DramaSettings;
async function mount(settings: DramaSettings, overrides: Partial<DramaModelOption>, styleOnly = false, scope: "project" | "episode" = "project") {
    option = { choice: { logicalModelId: "test-video" }, videoRatios: ["9:16", "16:9"], videoResolutions: ["720p"], tailFrameChain: true, ...overrides } as DramaModelOption;
    const host = document.createElement("div");
    const sentinel = document.createElement("button");
    sentinel.textContent = "原焦点";
    document.body.append(sentinel, host);
    sentinel.focus();
    const root = createRoot(host);
    const query = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const ref = createRef<WorkflowConfigurationHandle>();
    const changes: DramaSettings[] = [];
    await act(async () => {
        root.render(
            <QueryClientProvider client={query}>
                <button onClick={() => ref.current?.focusIssue()}>定位首项错误</button>
                <WorkflowConfiguration ref={ref} summary={{ production: { chapterCount: 0 } } as DramaSummary} settings={settings} disabled={false} styleOnly={styleOnly} scope={scope} onChange={(next) => changes.push(next)} />
            </QueryClientProvider>,
        );
        await settle();
    });
    await act(settle);
    return {
        host,
        sentinel,
        changes,
        close: async () => {
            await act(async () => root.unmount());
            query.clear();
            host.remove();
            sentinel.remove();
        },
    };
}
async function click(element: HTMLElement) {
    await act(async () => {
        element.click();
        await settle();
    });
}
function parameterSections(host: HTMLElement) {
    const summary = [...host.querySelectorAll<HTMLElement>(".drama-workflow-config-form > details > summary")].find((item) => item.textContent?.trim() === "制作参数");
    if (!summary) throw new Error("未找到制作参数区域");
    const parameters = summary.parentElement as HTMLDetailsElement;
    const advancedSummary = [...parameters.querySelectorAll<HTMLElement>("details > summary")].find((item) => item.textContent?.trim() === "更多参数");
    if (!advancedSummary) throw new Error("未找到更多参数区域");
    return [parameters, advancedSummary.parentElement as HTMLDetailsElement];
}
afterAll(() => browser.happyDOM.abort());

test("画幅错误自动展开外层但保留原焦点，用户定位后才聚焦画幅", async () => {
    const view = await mount(baseSettings, { videoRatios: ["16:9"] });
    try {
        expect(parameterSections(view.host).map((item) => item.open)).toEqual([true, false]);
        expect(view.host.textContent).toContain("分集与预算参考时长");
        expect(view.host.querySelector("input[aria-label='分集与预算参考时长']")).not.toBeNull();
        expect(document.activeElement).toBe(view.sentinel);
        const alert = [...view.host.querySelectorAll('[role="alert"]')].find((item) => item.textContent?.includes("画幅"));
        await click(alert!.querySelector<HTMLButtonElement>("button")!);
        expect(view.host.querySelector('[role="radiogroup"]')?.contains(document.activeElement)).toBe(true);
    } finally {
        await view.close();
    }
});

test("逐镜视频模型缺少尾帧能力时不触发配置错误", async () => {
    const view = await mount({ ...baseSettings, videoContinuity: "tail_frame" }, { tailFrameChain: false });
    try {
        expect(parameterSections(view.host).map((item) => item.open)).toEqual([false, false]);
        expect(document.activeElement).toBe(view.sentinel);
        const alert = [...view.host.querySelectorAll('[role="alert"]')].find((item) => item.textContent?.includes("尾帧续接"));
        expect(alert).toBeUndefined();
        expect(view.host.querySelector('[aria-label="视频衔接"]')).toBeNull();
    } finally {
        await view.close();
    }
});

test("分辨率错误只展开外层，错误旁定位到对应分辨率控件", async () => {
    const view = await mount({ ...baseSettings, videoResolution: "1080p" }, {});
    try {
        expect(parameterSections(view.host).map((item) => item.open)).toEqual([true, false]);
        expect(document.activeElement).toBe(view.sentinel);
        const alert = [...view.host.querySelectorAll('[role="alert"]')].find((item) => item.textContent?.includes("分辨率"));
        await click(alert!.querySelector<HTMLButtonElement>("button")!);
        expect(document.activeElement?.closest('[role="radiogroup"]')?.getAttribute("aria-label")).toBe("视频分辨率");
    } finally {
        await view.close();
    }
});

test("文字步骤按各自模型预选具体最高档，显式的模型默认档可选", async () => {
    const view = await mount({ ...baseSettings, models: { ...baseSettings.models, text: textModel, scriptText: scriptModel }, textThinking: { plan: "auto", script: "high", prompt: "off" } }, {}, false, "episode");
    try {
        const [parameters, advanced] = parameterSections(view.host);
        await click(parameters.querySelector<HTMLElement>("summary")!);
        await click(advanced.querySelector<HTMLElement>("summary")!);
        const select = (step: string) => advanced.querySelector<HTMLSelectElement>(`select[aria-label="${step}思考等级"]`)!;
        const plan = select("分集规划");
        const script = select("分镜拆分");
        expect([plan.value, select("资产提取").value, script.value, select("视频提示词").value]).toEqual(["auto", "high", "max", "off"]);
        expect(script.selectedOptions[0]?.textContent).toBe("极限");
        expect(Array.from(script.options, (option) => option.value)).toEqual(["auto", "low", "max", "deep"]);
        const choose = async (field: HTMLSelectElement, value: string) => {
            await act(async () => {
                field.value = value;
                field.dispatchEvent(new Event("change", { bubbles: true }));
            });
        };
        await choose(script, "auto");
        expect(JSON.parse(JSON.stringify(view.changes.at(-1)?.textThinking))).toEqual({ plan: "auto", script: "auto", prompt: "off" });
    } finally {
        await view.close();
    }
});

test("本集对白语言置顶且制作参数默认收起，完整长提示词按统一Unicode上限计数", async () => {
    const prompt = "🎨".repeat(DRAMA_STYLE_PROMPT_MAX_LENGTH);
    const view = await mount({ ...baseSettings, stylePrompt: prompt }, {}, false, "episode");
    try {
        const [parameters] = parameterSections(view.host);
        expect(parameters.textContent).not.toContain("分集与预算参考时长");
        expect(parameters.textContent).not.toContain("单集参考时长");
        expect(parameterSections(view.host).map((item) => item.open)).toEqual([false, false]);
        expect(view.host.textContent).not.toContain("绘图配置（本集）");
        expect(view.host.textContent).not.toContain("绘图配置（作品）");
        const language = view.host.querySelector<HTMLSelectElement>('[aria-label="对白语言"]')!;
        expect(language.disabled).toBe(false);
        expect(view.host.querySelector(".drama-workflow-drawing-form label")?.contains(language)).toBe(true);
        expect(parameters.contains(language)).toBe(false);
        await act(async () => {
            language.value = "日语";
            language.dispatchEvent(new Event("change", { bubbles: true }));
            await settle();
        });
        expect(view.changes.at(-1)?.language).toBe("日语");
        await click(parameters.querySelector<HTMLElement>("summary")!);
        expect(parameters.open).toBe(true);
        const ratio = view.host.querySelector<HTMLButtonElement>('[role="radio"][aria-checked="false"]')!;
        expect(ratio.disabled).toBe(false);
        await click(ratio);
        expect(view.changes.at(-1)?.aspectRatio).toBe("16:9");
        const custom = [...view.host.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === "自定义风格");
        await click(custom!);
        const input = view.host.querySelector<HTMLTextAreaElement>("textarea");
        expect(input?.value).toBe(prompt);
        expect(input?.dataset.countMax).toBe(String(DRAMA_STYLE_PROMPT_MAX_LENGTH));
        expect(input?.dataset.count).toBe(String(DRAMA_STYLE_PROMPT_MAX_LENGTH));
        expect(input?.hasAttribute("maxlength")).toBe(false);
    } finally {
        await view.close();
    }
});

test("补图预设的封面加载失败时，只有对应的卡片图片与预览项显示失败", async () => {
    const preset = findDramaStyle("live-campus")!;
    const view = await mount({ ...baseSettings, dramaType: "live_action", styleName: preset.name, stylePrompt: preset.prompt }, {});
    try {
        const card = view.host.querySelector<HTMLButtonElement>('.drama-workflow-style-options button[aria-pressed="true"]')!;
        const photos = [...view.host.querySelectorAll<HTMLButtonElement>(".drama-workflow-style-gallery button")];
        expect(card.querySelector("img")?.getAttribute("src")).toBe(preset.cover!);
        expect(photos.map((photo) => photo.querySelector("img")?.getAttribute("src"))).toEqual(preset.sampleImages!);

        await act(async () => card.querySelector("img")!.dispatchEvent(new Event("error")));

        expect(card.textContent).toContain("样图不可用");
        expect(photos.filter((photo) => photo.disabled)).toEqual([photos[0]!]);
        expect(photos[0].textContent).toContain("样图暂不可用");
    } finally {
        await view.close();
    }
});

test("剧集类型限定预设风格，仍可套用我的风格", async () => {
    const current = findDramaStyle("live-campus")!;
    const next = findDramaStyle("live-family")!;
    const comic = findDramaStyle("2d-manhua")!;
    const suspense = findDramaStyle("live-suspense")!;
    const view = await mount({ ...baseSettings, dramaType: "live_action", styleName: current.name, stylePrompt: current.prompt }, {});
    try {
        expect(view.host.textContent).toContain("真人剧");
        expect(view.host.textContent).not.toContain("自由组合");
        const cards = () => [...view.host.querySelectorAll<HTMLButtonElement>(".drama-workflow-style-options button")];
        const tag = (label: string) => [...view.host.querySelectorAll<HTMLButtonElement>('[aria-label="风格标签"] button')].find((item) => item.textContent?.trim() === label)!;
        expect(cards().some((item) => item.textContent?.includes(comic.name))).toBe(false);
        expect(tag("全部").getAttribute("aria-pressed")).toBe("true");
        await click(tag("悬疑诡异"));
        expect(tag("悬疑诡异").getAttribute("aria-pressed")).toBe("true");
        expect(cards().map((item) => item.textContent?.trim())).toContain(suspense.name);
        expect(cards().map((item) => item.textContent?.trim())).not.toContain(current.name);
        expect(view.changes).toHaveLength(0);
        await click(tag("全部"));
        await click(cards().find((item) => item.textContent?.includes(next.name))!);
        expect(view.changes.at(-1)).toMatchObject({ styleName: next.name, stylePrompt: next.prompt, styleSelection: { mode: "preset", presetId: next.id } });

        const button = (label: string) => [...view.host.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim() === label)!;
        await click(button("风格库 / 我的风格"));
        await click(button("使用我的水墨风格"));
        expect(view.changes.at(-1)).toMatchObject({ styleName: "我的水墨风格", styleSelection: { mode: "custom" } });
        expect(view.changes.at(-1)?.stylePrompt).toContain("水墨留白");
        expect(view.changes.at(-1)?.stylePrompt).toContain("过度锐化");
    } finally {
        await view.close();
    }
});

for (const [dramaType, id] of [
    ["comic", "3d-myth"],
    ["live_action", "live-wuxia"],
] as const) {
    test(`已保存的 ${id} 预设在风格设置中首位勾选且可改选`, async () => {
        const preset = findDramaStyle(id)!;
        const view = await mount({ ...baseSettings, dramaType, styleName: preset.name, stylePrompt: preset.prompt, styleSelection: { mode: "preset", presetId: id } }, {});
        try {
            const cards = [...view.host.querySelectorAll<HTMLButtonElement>(".drama-workflow-style-options button")];
            expect(cards[0].textContent).toContain(preset.name);
            expect(cards[0].getAttribute("aria-pressed")).toBe("true");
            expect(cards[0].querySelector(".drama-workflow-style-check")).not.toBeNull();
            expect(cards.filter((card) => card.getAttribute("aria-pressed") === "true")).toHaveLength(1);
            expect(view.changes).toHaveLength(0);
            await click(cards[1]);
            expect(view.changes.at(-1)?.styleName).toBe(cards[1].textContent?.trim());
        } finally {
            await view.close();
        }
    });
}
