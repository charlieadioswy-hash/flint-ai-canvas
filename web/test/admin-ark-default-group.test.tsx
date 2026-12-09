import { expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";

import { ArkAdminDefaultGroupCard, adminArkDefaultGroupAssetsQueryKey, useArkAdminDefaultGroupCount } from "@/pages/admin/settings/ark-assets/ark-admin-default-group-card";
import { getAdminArkDefaultGroupAssetCount, listAdminArkDefaultGroupAssets } from "@/services/api/ark-portraits";
import { apiClient } from "@/services/api/request";

test("默认可信素材组区分未配置、空组和远端数量", () => {
    const queryClient = new QueryClient();
    function Card({ active }: { active: boolean }) {
        const count = useArkAdminDefaultGroupCount();
        return <ArkAdminDefaultGroupCard count={count} active={active} onClick={() => {}} />;
    }
    const renderCard = (groupId: string, total: number, active = false) => {
        queryClient.setQueryData([...adminArkDefaultGroupAssetsQueryKey, "count"], { groupId, total });
        return renderToStaticMarkup(
            <QueryClientProvider client={queryClient}>
                <Card active={active} />
            </QueryClientProvider>,
        );
    };

    const missing = renderCard("", 0);
    expect(missing).toContain("默认可信素材组");
    expect(missing).toContain('aria-pressed="false"');
    expect(missing).not.toContain("aria-haspopup");
    expect(missing).toContain("尚未配置素材组");
    expect(missing).toContain('class="admin-ark-stat-value">–');
    expect(renderCard("group-1", 0)).toContain('class="admin-ark-stat-value">0');
    const active = renderCard("group-1", 93000, true);
    expect(active).toContain('aria-pressed="true"');
    expect(active).toContain('class="admin-ark-stat-value">93000');
    queryClient.clear();
});

test("默认可信素材数量和清单使用对应的方舟分页模式", async () => {
    const originalAdapter = apiClient.defaults.adapter;
    const controller = new AbortController();
    const params: unknown[] = [];
    const assets = { groupId: "group-1", items: [{ id: "asset-1", name: "参考图", assetType: "Image", status: "Active" }], pageSize: 20, nextToken: "cursor/+=" };
    apiClient.defaults.adapter = async (config) => {
        expect(config.url).toBe("/admin/settings/ark-private-assets/default-group/assets");
        expect(config.method).toBe("get");
        expect(config.signal?.aborted).toBe(false);
        params.push(config.params);
        const data = config.params.pagination === "cursor" ? assets : { groupId: "group-1", total: 93000 };
        return { config, headers: {}, status: 200, statusText: "OK", data: { code: 0, data } };
    };

    try {
        expect(await getAdminArkDefaultGroupAssetCount(controller.signal)).toEqual({ groupId: "group-1", total: 93000 });
        expect(await listAdminArkDefaultGroupAssets({ pageSize: 20 }, controller.signal)).toEqual(assets);
        expect(await listAdminArkDefaultGroupAssets({ pageSize: 20, nextToken: assets.nextToken }, controller.signal)).toEqual(assets);
        expect(params).toEqual([
            { page: 1, pageSize: 1 },
            { pagination: "cursor", pageSize: 20 },
            { pagination: "cursor", pageSize: 20, nextToken: "cursor/+=" },
        ]);
    } finally {
        apiClient.defaults.adapter = originalAdapter;
    }
});
