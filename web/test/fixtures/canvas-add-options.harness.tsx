import { afterAll, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import type { CanvasAddOptions } from "@/types/canvas";

const dom = new Window({ url: "http://localhost/admin/settings/features" });
Object.defineProperty(dom.Element.prototype, "animate", { configurable: true, value: undefined });
for (const key of ["document", "navigator", "HTMLElement", "HTMLAnchorElement", "HTMLButtonElement", "Element", "Node", "SVGElement", "Event", "ShadowRoot", "ResizeObserver", "MutationObserver"] as const)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: dom[key] });
Object.assign(globalThis, { window: dom, getComputedStyle: dom.getComputedStyle.bind(dom), IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => dom.happyDOM.abort());

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import("antd");
const { MemoryRouter } = await import("react-router");
const { defaultFeatureAvailability, useUserStore } = await import("@/stores/use-user-store");
const auth = await import("@/services/api/auth");
const patches: unknown[] = [];
let rejectSave = false;
let legacyBackend = false;
let features = { ...defaultFeatureAvailability, freeCanvasAddOptions: { audio: false } as CanvasAddOptions };
mock.module("@/services/api/auth", () => ({
    ...auth,
    getAdminFeatureAvailability: async () => ({ features: legacyBackend ? { ...features, freeCanvasAddOptions: undefined } : features }),
    updateAdminFeatureAvailability: async (patch: Partial<typeof features>) => {
        patches.push(patch);
        if (rejectSave) throw new Error("无法保存设置");
        features = { ...features, ...patch, freeCanvasAddOptions: { ...features.freeCanvasAddOptions, ...patch.freeCanvasAddOptions } };
        return { features };
    },
}));
mock.module("@/pages/admin/components/inspiration-feed-row", () => ({ InspirationFeedRow: () => null }));
const { default: FeatureAvailabilityPanel } = await import("@/pages/admin/components/feature-availability-panel");
const { getAddNodeMenuCommands } = await import("@/lib/canvas/tool-registry");
const { CanvasConnectionCreateMenu } = await import("@/components/canvas/canvas-workspace-overlays");
const { CanvasFreeformEmptyState } = await import("@/components/canvas/canvas-short-drama-entry");

test("空画布没有可添加的选项时保留 Agent 并收起快捷入口和双击提示", async () => {
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
        await act(async () => root.render(<CanvasFreeformEmptyState commands={[]} onOpenAgent={() => {}} />));
        expect(host.textContent).toContain("交给 Agent");
        for (const label of ["导入素材", "直接创作", "双击空白处添加节点"]) expect(host.textContent).not.toContain(label);
    } finally {
        await act(async () => root.unmount());
    }
});

test("旧后端不展示无法保存的开关，更新后刷新即可操作", async () => {
    const host = document.createElement("div");
    const root = createRoot(host);
    legacyBackend = true;
    try {
        await act(async () =>
            root.render(
                <MemoryRouter>
                    <App>
                        <FeatureAvailabilityPanel />
                    </App>
                </MemoryRouter>,
            ),
        );
        expect(host.textContent).toContain("当前后端未提供节点开关");
        expect(host.querySelector('[aria-label^="自由画布，"]')).toBeNull();
        expect(host.querySelector('[aria-label^="团队空间，"]')).not.toBeNull();
        legacyBackend = false;
        const refresh = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("刷新状态"))!;
        await act(async () => refresh.click());
        expect(host.querySelector('[aria-label^="自由画布，视频，"]')).not.toBeNull();
        expect(patches).toEqual([]);
    } finally {
        legacyBackend = false;
        await act(async () => root.unmount());
    }
});

test("后台按菜单生成开关，单项保存、恢复与失败回滚不影响其余选项", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
        await act(async () =>
            root.render(
                <MemoryRouter>
                    <App>
                        <FeatureAvailabilityPanel />
                    </App>
                </MemoryRouter>,
            ),
        );
        const row = host.querySelector("details")!;
        await act(async () => row.querySelector("summary")!.click());
        const option = (name: string) => row.querySelector<HTMLButtonElement>(`[aria-label="自由画布，${name}，切换后立即保存"]`)!;
        expect(row.querySelectorAll('[role="switch"]').length).toBe(getAddNodeMenuCommands().length);
        expect(option("AI 审美批改").getAttribute("aria-checked")).toBe("true");
        expect(option("音频").getAttribute("aria-checked")).toBe("false");
        await act(async () => option("视频").click());
        expect(patches).toEqual([{ freeCanvasAddOptions: { video: false } }]);
        expect(useUserStore.getState().features.freeCanvasAddOptions).toEqual({ audio: false, video: false });
        expect(option("视频").getAttribute("aria-checked")).toBe("false");
        await act(async () => option("视频").click());
        expect(useUserStore.getState().features.freeCanvasAddOptions).toEqual({ audio: false, video: true });
        rejectSave = true;
        await act(async () => option("图片").click());
        expect(option("图片").getAttribute("aria-checked")).toBe("true");
        expect(host.querySelector('[role="alert"]')?.textContent).toContain("无法保存设置");
        expect(useUserStore.getState().features.freeCanvasAddOptions).toEqual({ audio: false, video: true });
    } finally {
        await act(async () => root.unmount());
        host.remove();
    }
});

test("连线创建按工作流对应生成配置，选项全关时退出连线", async () => {
    const host = document.createElement("div");
    const root = createRoot(host);
    let closed = 0;
    const render = (addOptions?: CanvasAddOptions) =>
        act(async () =>
            root.render(
                <CanvasConnectionCreateMenu
                    pending={{ connection: { nodeId: "text-1", handleType: "source" }, position: { x: 10, y: 10 } }}
                    viewport={{ x: 0, y: 0, k: 1 }}
                    viewportSize={{ width: 900, height: 600 }}
                    containerRef={{ current: host }}
                    canCreateDrawing
                    addOptions={addOptions}
                    getDisabledReason={() => ""}
                    onCreate={() => {}}
                    onClose={() => closed++}
                />,
            ),
        );
    try {
        await render({ workflow: false, image: false });
        expect(host.textContent).not.toContain("生成配置");
        expect(host.textContent).not.toContain("图片生成");
        expect(host.textContent).toContain("文本生成");
        await render();
        expect(host.textContent).toContain("生成配置");
        expect(host.textContent).toContain("图片生成");
        await render(Object.fromEntries(getAddNodeMenuCommands().map(({ id }) => [id, false])));
        expect(host.querySelector("[data-connection-create-menu]")).toBeNull();
        expect(closed).toBe(1);
    } finally {
        await act(async () => root.unmount());
    }
});
