import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";

const dom = new Window({ url: "http://localhost/" });
for (const key of ["document", "navigator", "HTMLElement", "HTMLBodyElement", "HTMLHtmlElement", "Element", "SVGElement", "ShadowRoot", "Node", "CustomEvent", "MutationObserver", "ResizeObserver"] as const) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: dom[key] });
}
Object.assign(globalThis, {
    window: dom,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
    cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
    IS_REACT_ACT_ENVIRONMENT: true,
});
const { act, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ConfigProvider } = await import("antd");
let reloads = 0;
let missingConfigurations = 0;
mock.module("@/lib/user-session", () => ({
    refreshSystemChannels: async () => {
        reloads++;
        useModelCatalogStore.setState({ status: "loading" });
        await Promise.resolve();
        useConfigStore.setState({ config });
        useModelCatalogStore.setState({ status: "ready" });
    },
}));
const { ModelPicker } = await import("../../src/components/model-picker");
const { createModelChannel, defaultConfig, normalizeConfigSnapshot, useConfigStore } = await import("../../src/stores/use-config-store");
const { defaultModelCapabilityConfig } = await import("../../src/lib/model-capabilities");
const { useUserStore } = await import("../../src/stores/use-user-store");
const { useModelCatalogStore } = await import("../../src/stores/use-model-catalog-store");
const user = { id: "picker-user", username: "fixture", displayName: "fixture", role: "user" as const, status: "active" as const };
const channel = createModelChannel({
    id: "picker-test",
    name: "本地测试",
    scope: "system",
    models: ["image-a", "image-b"],
    modelCosts: ["a", "b"].map((suffix) => ({
        model: `image-${suffix}`,
        displayName: `分组${suffix.toUpperCase()}`,
        channelLabel: `线路${suffix.toUpperCase()}`,
        capability: "image" as const,
        unitPriceMicrocredits: 0,
        capabilityConfig: defaultModelCapabilityConfig("openai-image", `image-${suffix}`),
    })),
});
const config = normalizeConfigSnapshot({ config: { ...defaultConfig, channels: [channel], imageModel: "picker-test::image-a", imageModels: ["picker-test::image-a", "picker-test::image-b"] } }).config;
const roots: ReturnType<typeof createRoot>[] = [];

beforeEach(() => {
    reloads = 0;
    missingConfigurations = 0;
    useUserStore.setState((state) => ({ user, hydrated: true, features: { ...state.features, creditsEnabled: false, customChannelsEnabled: false } }));
    useModelCatalogStore.setState({ status: "ready" });
});

async function mount(initial = "picker-test::image-a", settings: { config?: typeof config; live?: boolean; modelFilter?: (model: string) => boolean; catalogSource?: "provided"; startClosed?: boolean } = {}) {
    const changes: string[] = [];
    function Harness() {
        const [value, setValue] = useState(initial);
        const storedConfig = useConfigStore((state) => state.config);
        return (
            <ModelPicker
                config={settings.live ? storedConfig : settings.config || config}
                value={value}
                capability="image"
                showSelectedPrice={false}
                onMissingConfig={() => missingConfigurations++}
                modelFilter={settings.modelFilter}
                catalogSource={settings.catalogSource}
                onChange={(next) => {
                    changes.push(next);
                    setValue(next);
                }}
            />
        );
    }
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () =>
        root.render(
            <ConfigProvider theme={{ token: { motion: false } }}>
                <Harness />
            </ConfigProvider>,
        ),
    );
    const trigger = host.querySelector<HTMLButtonElement>("button")!;
    if (!settings.startClosed) await act(async () => trigger.click());
    return { trigger, changes };
}
function menu() {
    return document.querySelector<HTMLElement>(".canvas-model-picker-menu")!;
}
function button(text: string) {
    return Array.from(menu().querySelectorAll<HTMLButtonElement>("button")).find((item) => item.textContent?.includes(text))!;
}
async function click(text: string) {
    const target = button(text);
    expect(target, `缺少按钮 ${text}`).toBeDefined();
    await act(async () => target.click());
}
afterEach(async () => {
    for (const root of roots.splice(0)) await act(async () => root.unmount());
    document.body.innerHTML = "";
});
afterAll(() => dom.happyDOM.abort());

test("目录加载失败提供重试而不误跳配置，恢复后可选择模型", async () => {
    useConfigStore.setState({ config: defaultConfig });
    useModelCatalogStore.setState({ status: "loading" });
    const { changes } = await mount("", { live: true });
    expect(menu().textContent).toContain("正在加载模型");
    expect(button("重新加载")).toBeUndefined();
    expect(missingConfigurations).toBe(0);
    await act(async () => useModelCatalogStore.setState({ status: "error" }));
    expect(menu().textContent).toContain("模型列表加载失败");
    await click("重新加载");
    expect(reloads).toBe(1);
    await click("分组B");
    expect(changes).toEqual(["picker-test::image-b"]);
});

test("目录刷新失败保留缓存模型的正常选择", async () => {
    useModelCatalogStore.setState({ status: "error" });
    const { changes } = await mount();
    expect(menu().textContent).toContain("仍可选择已加载模型");
    await click("分组B");
    expect(changes).toEqual(["picker-test::image-b"]);
    expect(reloads).toBe(0);
});

test("目录错误不影响纯个人配置和独立传入的预览目录", async () => {
    useModelCatalogStore.setState({ status: "error" });
    const personal = { ...config, channels: config.channels.map((item) => ({ ...item, scope: "user" as const })) };
    await mount(undefined, { config: personal });
    expect(menu().querySelector('[role="option"]')).not.toBeNull();
    expect(menu().textContent).not.toContain("加载失败");
    await act(async () => roots.pop()!.unmount());
    document.body.innerHTML = "";
    await mount(undefined, { catalogSource: "provided" });
    expect(menu().querySelector('[role="option"]')).not.toBeNull();
    expect(menu().textContent).not.toContain("加载失败");
});

test("已成功读取的空目录仍保留原有缺少配置回调", async () => {
    useConfigStore.setState({ config: defaultConfig });
    const { changes } = await mount("", { live: true });
    expect(missingConfigurations).toBe(1);
    expect(menu().querySelector('[role="option"]')).toBeNull();
    expect(button("重新加载")).toBeUndefined();
    expect(changes).toEqual([]);
});

test("模型菜单仅在打开时计算目录，键盘重新打开定位到新选中的模型", async () => {
    let otherModelLabelReads = 0;
    const [selectedModel, otherModel] = channel.modelCosts!;
    const measuredChannel = {
        ...channel,
        modelCosts: [
            selectedModel,
            {
                ...otherModel,
                get displayName() {
                    otherModelLabelReads++;
                    return otherModel.displayName;
                },
            },
        ],
    };
    const { trigger, changes } = await mount(undefined, { config: { ...config, channels: [measuredChannel] }, startClosed: true });

    expect(otherModelLabelReads).toBe(0);
    await act(async () => trigger.click());
    expect(otherModelLabelReads).toBeGreaterThan(0);
    expect(button("分组A").getAttribute("aria-selected")).toBe("true");
    const singleRouteRows = menu().querySelectorAll('[role="option"]');
    expect(singleRouteRows[0].textContent).toContain("分组A");
    expect(singleRouteRows[0].textContent).not.toContain("线路A");
    expect(singleRouteRows[1].textContent).not.toContain("线路B");
    await click("分组B");
    expect(changes).toEqual(["picker-test::image-b"]);
    expect(document.querySelector(".canvas-model-picker-menu")).toBeNull();

    await act(async () => trigger.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }) as unknown as KeyboardEvent));
    expect(button("分组B").getAttribute("aria-selected")).toBe("true");
    await act(async () => menu().dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as KeyboardEvent));
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
});

test("按后台顺序直接列出同名不同渠道，点击只提交目标渠道", async () => {
    const duplicate = { ...channel, id: "other", modelCosts: channel.modelCosts!.map((item) => ({ ...item, channelLabel: "备选" + item.channelLabel })) };
    const { changes } = await mount("", { config: { ...config, displayGroupOrder: ["分组B", "分组A"], channels: [channel, duplicate], imageModels: [...config.imageModels!, "other::image-b"] } });
    const rows = menu().querySelectorAll('[role="option"]');
    expect(rows[0].textContent).toContain("分组B");
    expect(rows[1].textContent).toContain("分组B");
    await click("备选线路B");
    expect(changes).toEqual(["other::image-b"]);
    expect(menu()).toBeNull();
});

test("打开后直接显示全部选项，无搜索框，支持方向键移动焦点", async () => {
    const { changes } = await mount();
    expect(menu().querySelector("input")).toBeNull();
    const rows = menu().querySelectorAll<HTMLButtonElement>('[role="option"]');
    expect(rows).toHaveLength(2);
    rows[0].focus();
    await act(async () => rows[0].dispatchEvent(new dom.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }) as unknown as KeyboardEvent));
    expect(document.activeElement).toBe(rows[1]);
    await act(async () => rows[1].click());
    expect(changes).toEqual(["picker-test::image-b"]);
});

test("管理端按类型置顶并保存，用户列表采用回传顺序", async () => {
    const initialOrder = ["分组A", "视频", "分组B", "空分组"];
    let saved: string[] = [];
    let closed = false;
    mock.module("@/services/api/model-group-order", () => ({
        getModelGroupOrder: async () => ({ order: initialOrder }),
        saveModelGroupOrder: async (order: string[]) => {
            saved = order;
            return { order };
        },
    }));
    mock.module("@/services/api/wallet", () => ({
        listAdminAllChannelModels: async () => ({ models: initialOrder.slice(0, 3).map((displayName, index) => ({ displayName, capability: index === 1 ? "video" : "image", channelEnabled: true, enabled: true })) }),
    }));
    const { ModelGroupOrderDialog } = await import("../../src/pages/admin/channels/model-group-order-dialog");
    const { App } = await import("antd");
    useConfigStore.setState({ config });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () =>
        root.render(
            <ConfigProvider theme={{ token: { motion: false } }}>
                <App>
                    <ModelGroupOrderDialog
                        onClose={() => {
                            closed = true;
                        }}
                    />
                </App>
            </ConfigProvider>,
        ),
    );
    const images = Array.from(document.querySelectorAll("label")).find((node) => node.textContent === "图片")!;
    await act(async () => images.querySelector("input")!.click());
    expect(document.querySelector('[aria-label="置顶 视频"]')).toBeNull();
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="置顶 分组B"]')!.click());
    const save = Array.from(document.querySelectorAll("button")).find((node) => node.textContent === "保存顺序")!;
    await act(async () => save.click());
    expect(saved).toEqual(["分组B", "视频", "分组A", "空分组"]);
    expect(closed).toBe(true);
    await mount("", { live: true });
    expect(menu().querySelector('[role="option"]')?.textContent).toContain("分组B");
});
