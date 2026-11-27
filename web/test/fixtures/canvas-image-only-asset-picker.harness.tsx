import { afterAll, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import type { AssetLibraryPickerItem } from "../../src/components/assets/asset-library-picker-modal";
import type { InsertAssetPayload } from "../../src/components/canvas/asset-picker-modal";
import type { ImageAsset, TextAsset } from "../../src/stores/use-asset-store";

const dom = new Window({ url: "http://localhost/" });
for (const key of [
    "document",
    "navigator",
    "localStorage",
    "HTMLElement",
    "HTMLBodyElement",
    "HTMLHtmlElement",
    "HTMLInputElement",
    "HTMLTextAreaElement",
    "SVGElement",
    "Element",
    "Node",
    "ShadowRoot",
    "Event",
    "MouseEvent",
    "KeyboardEvent",
    "ResizeObserver",
    "MutationObserver",
] as const) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: dom[key] });
}
Object.assign(globalThis, { window: dom, IS_REACT_ACT_ENVIRONMENT: true, getComputedStyle: dom.getComputedStyle.bind(dom), requestAnimationFrame: dom.requestAnimationFrame.bind(dom), cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom) });

const timestamp = "2026-11-27T00:00:00.000Z";
const image: ImageAsset = { id: "image", kind: "image", title: "个人图片", createdAt: timestamp, updatedAt: timestamp, coverUrl: "", tags: [], data: { dataUrl: "data:image/png;base64,AAAA", width: 1, height: 1, bytes: 1, mimeType: "image/png" } };
const note: TextAsset = { id: "note", kind: "text", title: "个人文本", createdAt: timestamp, updatedAt: timestamp, coverUrl: "", tags: [], data: { content: "仅供预览" } };
const pluginItems: AssetLibraryPickerItem[] = [
    { id: "plugin-image", title: "插件图片", category: "external:fixture", kindLabel: "图片", external: { sourceId: "fixture", sourceName: "Test", item: { id: "image", kind: "image", title: "插件图片", fileUrl: image.data.dataUrl } } },
    { id: "plugin-video", title: "插件视频", category: "external:fixture", kindLabel: "视频", external: { sourceId: "fixture", sourceName: "Test", item: { id: "video", kind: "video", title: "插件视频", fileUrl: "http://localhost/video.mp4" } } },
];
mock.module("@/hooks/use-external-asset-sources", () => ({ useExternalAssetSources: () => ({ items: pluginItems, folders: [], categoryLabels: { "external:fixture": "Test" }, error: "" }) }));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App, ConfigProvider } = await import("antd");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { environmentManager } = await import("@tanstack/query-core");
const { useAssetStore } = await import("../../src/stores/use-asset-store");
const { useUserStore } = await import("../../src/stores/use-user-store");
const personal = await import("../../src/services/user-data-sync");
const official = await import("../../src/services/api/official-assets");
const personalQueries: { kind?: string; category?: string; page: number }[] = [];
const officialQueries: { mediaType?: string; category?: string; page: number }[] = [];
mock.module("@/services/user-data-sync", () => ({
    ...personal,
    loadAssetLibraryPage: async ({ kind, category, page }: (typeof personalQueries)[number]) => {
        personalQueries.push({ kind, category, page });
        return {
            assets: [
                { ...image, category: "material", id: "remote-image", title: "同步图片" },
                { ...note, id: "remote-note", title: "同步文本" },
            ],
            total: category === "material" ? 3 : 52,
            categoryCounts: { material: 90, prop: 10 },
            page,
            pageSize: 40,
            hasMore: !category && page === 1,
        };
    },
}));
mock.module("@/services/api/official-assets", () => ({
    ...official,
    fetchOfficialAssets: async ({ mediaType, category, page }: (typeof officialQueries)[number]) => {
        officialQueries.push({ mediaType, category, page });
        return {
            items: [
                { id: "o-image", title: "官方图片样本", mediaType: "image", category: "material" },
                { id: "o-video", title: "官方视频样本", mediaType: "video", category: "material" },
            ],
            total: category === "material" ? 5 : 61,
            categoryCounts: { material: 95, prop: 15 },
        };
    },
}));
const { AssetPickerModal } = await import("../../src/components/canvas/asset-picker-modal");
environmentManager.setIsServer(() => false);
afterAll(() => dom.happyDOM.abort());

test("the layer image picker filters each asset source and submits an image", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const promises: InsertAssetPayload[][] = [];
    const close = mock(() => {});
    const settle = () =>
        act(async () => {
            await Bun.sleep(20);
        });
    const click = async (selector: string) => {
        const button = document.querySelector<HTMLElement>(selector);
        expect(button, selector).not.toBeNull();
        await act(async () => button!.click());
        await settle();
    };
    const categoryButtons = () => [...document.querySelectorAll<HTMLButtonElement>(".asset-picker-categories .assets-filter-item")];
    const count = (button: HTMLElement | undefined) => button?.querySelector(".assets-filter-count")?.textContent;
    const activeCategory = () => categoryButtons().find((button) => button.getAttribute("aria-pressed") === "true");
    const selectMaterial = async () => {
        const material = categoryButtons().find((button) => button.querySelector(".assets-filter-item-label")?.textContent === "素材");
        expect(material).toBeDefined();
        expect(count(material)).toBeUndefined();
        await act(async () => material!.click());
        await settle();
    };
    useAssetStore.setState({ assets: [image, note], hydrated: true });
    try {
        await act(async () =>
            root.render(
                <ConfigProvider theme={{ token: { motion: false } }}>
                    <App>
                        <QueryClientProvider client={client}>
                            <AssetPickerModal
                                open
                                imagesOnly
                                multiple={false}
                                onInsert={(payloads) => {
                                    promises.push(payloads);
                                }}
                                onClose={close}
                            />
                        </QueryClientProvider>
                    </App>
                </ConfigProvider>,
            ),
        );
        expect(document.querySelector('[title="个人图片"]')).not.toBeNull();
        expect(document.querySelector('[title="个人文本"]')).toBeNull();

        await act(async () => useUserStore.setState({ hydrated: true, user: { id: "fixture", username: "fixture", displayName: "测试", role: "user", status: "active" } }));
        await settle();
        expect(personalQueries).toEqual([{ kind: "image", category: undefined, page: 1 }]);
        expect(document.querySelector('[title="同步图片"]')).not.toBeNull();
        expect(document.querySelector('[title="同步文本"]')).toBeNull();
        expect(count(activeCategory())).toBe("52");
        await click(".asset-picker-pagination .app-pagination-next");
        expect(personalQueries.at(-1)).toEqual({ kind: "image", category: undefined, page: 2 });
        expect(count(activeCategory())).toBe("52");
        await selectMaterial();
        expect(personalQueries.at(-1)).toEqual({ kind: "image", category: "material", page: 1 });
        expect(count(activeCategory())).toBe("3");
        expect(count(categoryButtons()[0])).toBeUndefined();

        await click('.asset-picker-source-tabs [role="tab"]:nth-child(2)');
        expect(officialQueries).toEqual([{ mediaType: "image", category: undefined, page: 1 }]);
        expect(document.body.textContent).toContain("官方图片样本");
        expect(document.body.textContent).not.toContain("官方视频样本");
        expect(count(activeCategory())).toBe("61");
        await selectMaterial();
        expect(officialQueries.at(-1)).toEqual({ mediaType: "image", category: "material", page: 1 });
        expect(count(activeCategory())).toBe("5");
        expect(count(categoryButtons()[0])).toBeUndefined();

        await click('.asset-picker-source-tabs button[aria-haspopup="menu"]');
        await click('.asset-picker-source-dropdown [role="menuitem"]');
        expect(document.querySelector('[title="插件图片"]')).not.toBeNull();
        expect(document.querySelector('[title="插件视频"]')).toBeNull();
        await click('button[title="插件图片"]');
        await click(".asset-picker-footer button.ant-btn-primary");
        expect(promises).toEqual([[expect.objectContaining({ kind: "image", title: "插件图片" })]]);
        expect(close).toHaveBeenCalledTimes(1);
    } finally {
        await act(async () => root.unmount());
        client.clear();
        host.remove();
    }
});
