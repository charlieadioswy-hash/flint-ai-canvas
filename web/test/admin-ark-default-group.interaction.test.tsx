import { afterAll, expect, test } from "bun:test";
import { Window } from "happy-dom";

const dom = new Window({ url: "http://localhost/admin/settings/ark-private-assets" });
const originals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
    window: dom,
    document: dom.document,
    navigator: dom.navigator,
    HTMLElement: dom.HTMLElement,
    HTMLInputElement: dom.HTMLInputElement,
    Document: dom.Document,
    DocumentFragment: dom.DocumentFragment,
    Element: dom.Element,
    Node: dom.Node,
    ShadowRoot: dom.ShadowRoot,
    SVGElement: dom.SVGElement,
    ResizeObserver: dom.ResizeObserver,
    MutationObserver: dom.MutationObserver,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    IS_REACT_ACT_ENVIRONMENT: true,
})) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App, ConfigProvider } = await import("antd");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { apiClient } = await import("@/services/api/request");
const { adminArkDefaultGroupAssetsQueryKey } = await import("@/pages/admin/settings/ark-assets/ark-admin-default-group-card");
const { ArkAdminGroupsTab, adminArkProjectAssetCountQueryKey } = await import("@/pages/admin/settings/ark-assets/ark-admin-groups-tab");

afterAll(() => {
    dom.happyDOM.abort();
    for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
    }
});

async function waitFor<T>(get: () => T | undefined | null | false, description: string): Promise<T> {
    for (let attempt = 0; attempt < 100; attempt++) {
        const value = get();
        if (value) return value;
        await act(async () => Bun.sleep(10));
    }
    throw new Error(`未找到${description}`);
}

test("默认组库存刷新重置旧游标和跨页选择，批删后保留失败项", async () => {
    const originalAdapter = apiClient.defaults.adapter;
    const groupId = "group-1";
    const writes: { groupId: string; assetIds: string[] }[] = [];
    let ids = ["asset-1", "asset-2", "asset-3", "asset-4"];
    let countReads = 0;
    let listReads = 0;
    let projectCountState: "unconfigured" | "configured" | "error" = "unconfigured";
    const path = "/admin/settings/ark-private-assets/default-group/assets";
    apiClient.defaults.adapter = async (config) => {
        let data: unknown;
        if (config.url === "/admin/ark-portraits/groups") {
            data = { items: [], total: 0, page: 1, pageSize: 20, stats: { real: 0, virtual: 0, ip: 0, expiring: 0, expired: 0 }, pendingReview: 0, sessions: [] };
        } else if (config.url === "/admin/settings/ark-private-assets/project-asset-count") {
            if (projectCountState === "error") return { config, headers: {}, status: 200, statusText: "OK", data: { code: 1, msg: "方舟暂不可用" } };
            data = { configured: projectCountState === "configured", total: projectCountState === "configured" ? ids.length + 10 : 0 };
        } else if (config.url === `${path}/batch-delete` && config.method === "post") {
            const request = JSON.parse(config.data) as (typeof writes)[number];
            writes.push(request);
            const failed = writes.length === 1 ? [{ id: "asset-3", error: "素材使用中" }] : [];
            const deleted = request.assetIds.filter((assetId) => !failed.some(({ id }) => id === assetId));
            ids = ids.filter((id) => !deleted.includes(id));
            data = { deleted, failed };
        } else if (config.url === path && config.params.pagination === "cursor") {
            listReads++;
            const next = config.params.nextToken === "page-2";
            data = {
                groupId,
                pageSize: 20,
                items: ids.slice(next ? 2 : 0, next ? 4 : 2).map((id) => ({ id, name: id, assetType: "Image", status: "Active" })),
                nextToken: !next && ids.length > 2 ? "page-2" : undefined,
            };
        } else {
            expect(config.url).toBe(path);
            countReads++;
            data = { groupId, total: ids.length };
        }
        return { config, headers: {}, status: 200, statusText: "OK", data: { code: 0, data } };
    };

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const clickButton = async (label: string) => {
        const button = await waitFor(() => Array.from(document.querySelectorAll("button")).find((node) => node.textContent?.replace(/\s/g, "") === label && !node.disabled), label);
        await act(async () => button.click());
    };
    const checkbox = (label: string) => waitFor(() => document.querySelector<HTMLInputElement>(`input[type="checkbox"][aria-label="${label}"]`), label);
    const bodyIncludes = (content: string) => waitFor(() => document.body.textContent?.includes(content), content);
    const refreshDefaultCount = () => queryClient.refetchQueries({ queryKey: [...adminArkDefaultGroupAssetsQueryKey, "count"], exact: true });
    const refreshDefaultList = () => queryClient.refetchQueries({ queryKey: [...adminArkDefaultGroupAssetsQueryKey, "list"], type: "active" });
    const refreshProjectCount = () => queryClient.refetchQueries({ queryKey: adminArkProjectAssetCountQueryKey, exact: true });
    try {
        await act(async () =>
            root.render(
                <ConfigProvider theme={{ token: { motion: false } }}>
                    <App>
                        <QueryClientProvider client={queryClient}>
                            <ArkAdminGroupsTab onOpenReviews={() => {}} />
                        </QueryClientProvider>
                    </App>
                </ConfigProvider>,
            ),
        );
        const defaultGroupCard = await waitFor(() => Array.from(host.querySelectorAll<HTMLButtonElement>(".admin-ark-stat")).find((card) => card.textContent?.includes("默认可信素材组")), "默认可信素材组卡片");
        const projectCountCard = await waitFor(() => Array.from(host.querySelectorAll<HTMLElement>(".admin-ark-stat")).find((card) => card.textContent?.includes("方舟项目素材总数")), "方舟项目素材总数卡片");
        const projectCountValue = () => projectCountCard.querySelector(".admin-ark-stat-value")?.textContent;
        await bodyIncludes("尚未配置方舟项目");
        expect(projectCountValue()).toBe("–");
        projectCountState = "configured";
        await act(async () => refreshProjectCount());
        await waitFor(() => projectCountValue() === "14", "方舟项目素材总数 14");
        expect(host.querySelector('input[placeholder="搜索名称或方舟素材组 ID"]')).not.toBeNull();
        await act(async () => defaultGroupCard.click());
        const firstAsset = await checkbox("选择素材 asset-1");
        expect(defaultGroupCard.getAttribute("aria-pressed")).toBe("true");
        expect(host.querySelector('input[placeholder="搜索名称或方舟素材组 ID"]')).toBeNull();
        expect(firstAsset.closest(".admin-ark-groups .admin-data-table table")).not.toBeNull();
        expect(document.querySelector('[role="dialog"]')).toBeNull();
        const selectPage = await checkbox("全选本页");
        await act(async () => selectPage.click());
        expect((await checkbox("选择素材 asset-2")).checked).toBe(true);
        await clickButton("下一页");
        const thirdAsset = await checkbox("选择素材 asset-3");
        await act(async () => thirdAsset.click());
        await bodyIncludes("已选择 3 项");

        const priorListReads = listReads;
        await act(async () => refreshDefaultCount());
        expect(listReads).toBe(priorListReads);
        await act(async () => refreshDefaultList());
        await bodyIncludes("第 2 页");
        expect((await checkbox("选择素材 asset-3")).checked).toBe(true);

        ids.unshift("asset-new");
        await act(async () => Promise.all([refreshDefaultCount(), refreshProjectCount()]));
        await bodyIncludes("共 5 个素材");
        await waitFor(() => projectCountValue() === "15", "方舟项目素材总数 15");
        await checkbox("选择素材 asset-new");
        await bodyIncludes("第 1 页");
        expect(document.body.textContent).not.toContain("已选择");
        expect((await checkbox("选择素材 asset-1")).checked).toBe(false);

        ids.shift();
        await act(async () => refreshDefaultCount());
        await checkbox("选择素材 asset-2");
        expect(document.body.textContent).not.toContain("asset-new");
        await clickButton("下一页");
        await act(async () => (await checkbox("选择素材 asset-3")).click());
        ids[2] = "asset-replacement";
        await act(async () => refreshDefaultList());
        await bodyIncludes("第 1 页");
        expect(document.body.textContent).not.toContain("已选择");

        ids[2] = "asset-3";
        await act(async () => (await checkbox("全选本页")).click());
        await clickButton("下一页");
        await act(async () => (await checkbox("选择素材 asset-3")).click());
        await bodyIncludes("已选择 3 项");
        expect((await checkbox("选择素材 asset-3")).checked).toBe(true);
        await bodyIncludes("第 2 页");
        await clickButton("刷新");
        await bodyIncludes("共 4 个素材");
        await bodyIncludes("第 2 页");
        expect((await checkbox("选择素材 asset-3")).checked).toBe(true);

        await clickButton("批量删除");
        await bodyIncludes("删除选中的 3 项方舟素材？");
        await clickButton("取消");
        expect(writes).toEqual([]);
        await clickButton("批量删除");
        await clickButton("确认删除");
        await bodyIncludes("已删除 2 项，1 项删除失败");
        await bodyIncludes("素材使用中");
        await bodyIncludes("共 2 个素材");
        expect(writes).toEqual([{ groupId, assetIds: ["asset-1", "asset-2", "asset-3"] }]);
        expect((await checkbox("选择素材 asset-3")).checked).toBe(true);

        await clickButton("批量删除");
        await clickButton("确认删除");
        await bodyIncludes("共 1 个素材");
        await waitFor(() => projectCountValue() === "11", "删除后的方舟项目素材总数");
        expect(writes.at(-1)).toEqual({ groupId, assetIds: ["asset-3"] });
        expect(document.body.textContent).not.toContain("素材使用中");
        expect(countReads).toBeGreaterThanOrEqual(3);

        projectCountState = "error";
        await act(async () => refreshProjectCount());
        await bodyIncludes("项目素材总数读取失败");
        expect(projectCountValue()).toBe("–");

        await act(async () => defaultGroupCard.click());
        expect(defaultGroupCard.getAttribute("aria-pressed")).toBe("false");
        expect(host.querySelector('input[placeholder="搜索名称或方舟素材组 ID"]')).not.toBeNull();
    } finally {
        await act(async () => root.unmount());
        queryClient.clear();
        host.remove();
        apiClient.defaults.adapter = originalAdapter;
    }
});
