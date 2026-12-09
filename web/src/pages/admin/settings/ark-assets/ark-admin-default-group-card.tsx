import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { App, Button } from "antd";
import type { ColumnsType } from "antd/es/table";
import { ChevronLeft, ChevronRight, File, Image, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useCopyText } from "@/hooks/use-copy-text";
import { deleteAdminArkDefaultGroupAssets, getAdminArkDefaultGroupAssetCount, listAdminArkDefaultGroupAssets, type AdminArkDefaultGroupAsset, type AdminArkDefaultGroupDeleteResult } from "@/services/api/ark-portraits";
import { AdminBatchBar, AdminDataTable, AdminTableEmpty } from "../../components/admin-ui";
import { Callout, Checkbox } from "../../ui/controls";
import { ARK_ASSET_COUNT_REFRESH_INTERVAL, ArkAssetStatusBadge, ArkStatCard, formatArkAdminDate } from "./ark-admin-shared";

export const adminArkDefaultGroupAssetsQueryKey = ["admin-ark-default-group-assets"] as const;

const PAGE_SIZE = 20;
const DELETE_LIMIT = 20;
const ASSET_TYPE_LABEL: Record<string, string> = { image: "图片", video: "视频", audio: "音频" };

export function useArkAdminDefaultGroupCount() {
    return useQuery({
        queryKey: [...adminArkDefaultGroupAssetsQueryKey, "count"],
        queryFn: ({ signal }) => getAdminArkDefaultGroupAssetCount(signal),
        staleTime: ARK_ASSET_COUNT_REFRESH_INTERVAL,
        refetchInterval: ARK_ASSET_COUNT_REFRESH_INTERVAL,
        refetchIntervalInBackground: false,
    });
}

type ArkDefaultGroupCount = ReturnType<typeof useArkAdminDefaultGroupCount>;
type ArkDefaultGroupBatch = { groupId: string; selectedIds: string[]; result?: AdminArkDefaultGroupDeleteResult };

export function ArkAdminDefaultGroupCard({ active, count, onClick }: { active: boolean; count: ArkDefaultGroupCount; onClick: () => void }) {
    const summary = count.data;
    return (
        <ArkStatCard
            icon={ShieldCheck}
            label="默认可信素材组"
            value={!count.isError && summary?.groupId ? summary.total : undefined}
            detail={count.isError ? "组内素材数量读取失败" : summary && !summary.groupId ? "尚未配置素材组" : count.isPending ? "正在读取方舟素材" : "查看组内素材"}
            active={active}
            activeLabel=""
            onClick={onClick}
        />
    );
}

export function ArkAdminDefaultGroupTable({ count, onRefreshCounts }: { count: ArkDefaultGroupCount; onRefreshCounts: () => void }) {
    const { message, modal } = App.useApp();
    const copyText = useCopyText();
    const summary = count.data;
    const [tokens, setTokens] = useState<(string | undefined)[]>([undefined]);
    const [batch, setBatch] = useState<ArkDefaultGroupBatch>();
    const [deleting, setDeleting] = useState(false);
    const nextToken = tokens.at(-1);
    const query = useQuery({
        queryKey: [...adminArkDefaultGroupAssetsQueryKey, "list", summary?.groupId, nextToken],
        queryFn: ({ signal }) => listAdminArkDefaultGroupAssets({ pageSize: PAGE_SIZE, nextToken }, signal),
        enabled: !count.isPending,
        gcTime: 0,
        refetchInterval: ARK_ASSET_COUNT_REFRESH_INTERVAL,
        refetchIntervalInBackground: false,
        placeholderData: keepPreviousData,
    });
    const data = query.data;
    const currentPage = query.isError || query.isPlaceholderData ? undefined : data;
    const groupId = data?.groupId ?? summary?.groupId;
    const next = query.isPlaceholderData ? undefined : data?.nextToken;
    const page = tokens.length;
    const currentBatch = batch?.groupId === groupId ? batch : undefined;
    const selectedIds = currentBatch?.selectedIds ?? [];
    const items = currentPage?.items ?? [];
    const pageIds = items.map(({ id }) => id);
    const selectedOnPage = pageIds.filter((id) => selectedIds.includes(id)).length;
    const pageSelected = pageIds.length > 0 && selectedOnPage === pageIds.length;
    const selectionFull = selectedIds.length >= DELETE_LIMIT;
    const pageExceedsLimit = selectedIds.length + pageIds.length - selectedOnPage > DELETE_LIMIT;
    const failure = currentBatch?.result?.failed.length ? currentBatch.result : undefined;
    const busy = deleting || query.isFetching;
    const total = summary?.total;
    const previousTotal = useRef(total);
    const previousPage = useRef<{ token: typeof nextToken; data: NonNullable<typeof currentPage> }>(undefined);
    const { refetch } = query;

    useEffect(() => {
        const totalChanged = total !== undefined && previousTotal.current !== undefined && total !== previousTotal.current;
        previousTotal.current = total;
        const lastPage = previousPage.current;
        const pageChanged =
            currentPage &&
            lastPage &&
            lastPage.token === nextToken &&
            lastPage.data.groupId === currentPage.groupId &&
            (lastPage.data.items.length !== currentPage.items.length || lastPage.data.items.some(({ id }, index) => id !== currentPage.items[index]?.id));
        if (currentPage) previousPage.current = { token: nextToken, data: currentPage };
        if (!totalChanged && !pageChanged) return;

        // 库存变动时旧游标及跨页勾选可能失效，保留上次批删返回的待重试项。
        setBatch((previous) => previous && { ...previous, selectedIds: previous.selectedIds.filter((id) => previous.result?.failed.some((item) => item.id === id)) });
        if (nextToken) setTokens([undefined]);
        else if (!pageChanged) void refetch({ cancelRefetch: false });
    }, [total, currentPage, nextToken, refetch]);

    const refresh = (restart = false) => {
        onRefreshCounts();
        if (restart && page > 1) setTokens([undefined]);
        else void query.refetch();
    };

    const toggleSelection = (ids: string[], checked: boolean) => {
        if (!groupId) return;
        setBatch((previous) => {
            const current = previous?.groupId === groupId ? previous : undefined;
            const selectedIds = current?.selectedIds ?? [];
            const nextIds = checked ? [...new Set([...selectedIds, ...ids])] : selectedIds.filter((id) => !ids.includes(id));
            return nextIds.length <= DELETE_LIMIT ? { groupId, selectedIds: nextIds, result: current?.result } : previous;
        });
    };

    const confirmDelete = () => {
        if (!groupId || !selectedIds.length) return;
        modal.confirm({
            title: `删除选中的 ${selectedIds.length} 项方舟素材？`,
            content: "选中的素材将从方舟素材库删除，影策原图仍可用于重新同步。",
            okText: "确认删除",
            cancelText: "取消",
            okButtonProps: { danger: true },
            onOk: async () => {
                setDeleting(true);
                try {
                    const result = await deleteAdminArkDefaultGroupAssets(groupId, selectedIds);
                    setBatch({ groupId, selectedIds: result.failed.map(({ id }) => id), result });
                    if (!result.failed.length) message.success(`已删除 ${result.deleted.length} 项方舟素材`);
                    // 删除会改变游标指向的数据，从首页重新读取。
                    refresh(result.deleted.length > 0);
                } catch (error) {
                    message.error(error instanceof Error ? error.message : "删除方舟素材失败");
                    throw error;
                } finally {
                    setDeleting(false);
                }
            },
        });
    };

    const columns: ColumnsType<AdminArkDefaultGroupAsset> = [
        {
            key: "selection",
            width: 48,
            title: (
                <Checkbox bare aria-label="全选本页" checked={pageSelected} indeterminate={selectedOnPage > 0 && !pageSelected} disabled={!pageIds.length || pageExceedsLimit || busy} onChange={(event) => toggleSelection(pageIds, event.target.checked)} />
            ),
            render: (_, asset) => {
                const checked = selectedIds.includes(asset.id);
                return <Checkbox bare checked={checked} disabled={busy || (selectionFull && !checked)} aria-label={`选择素材 ${asset.name || "未命名素材"}`} onChange={(event) => toggleSelection([asset.id], event.target.checked)} />;
            },
        },
        {
            title: "素材",
            key: "name",
            render: (_, asset) => (
                <div className="admin-ark-group-cell">
                    <ArkDefaultGroupThumbnail asset={asset} />
                    <div className="min-w-0">
                        <div className="truncate font-medium" title={asset.name}>
                            {asset.name || "未命名素材"}
                        </div>
                        <button type="button" className="admin-ark-group-id block max-w-full text-left" title="复制方舟素材 ID" onClick={() => copyText(asset.id)}>
                            {asset.id}
                        </button>
                    </div>
                </div>
            ),
        },
        { title: "类型", key: "type", width: 112, render: (_, asset) => ASSET_TYPE_LABEL[asset.assetType.toLowerCase()] || asset.assetType || "-" },
        { title: "状态", key: "status", width: 148, render: (_, asset) => <ArkAssetStatusBadge status={asset.status.toLowerCase() || "未知状态"} /> },
        { title: "创建时间", key: "createdAt", width: 168, render: (_, asset) => <span className="admin-ark-muted">{formatArkAdminDate(asset.createdAt, true)}</span> },
    ];

    return (
        <AdminDataTable<AdminArkDefaultGroupAsset>
            toolbar={
                <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                    <strong className="text-sm font-medium">默认可信素材组</strong>
                    {groupId ? (
                        <button type="button" className="admin-ark-group-id max-w-full" title="复制方舟素材组 ID" onClick={() => copyText(groupId)}>
                            {groupId}
                        </button>
                    ) : null}
                    {groupId && summary?.groupId === groupId && !count.isError ? <span className="admin-ark-muted">共 {summary.total} 个素材</span> : null}
                </div>
            }
            trailing={
                <Button icon={<RefreshCw className="size-4" />} loading={query.isFetching} disabled={deleting} onClick={() => refresh()}>
                    刷新
                </Button>
            }
            batchActions={
                <>
                    <AdminBatchBar
                        count={selectedIds.length}
                        onClear={() => {
                            if (!deleting) setBatch((previous) => previous && { ...previous, selectedIds: [] });
                        }}
                    >
                        <span className="admin-ark-muted">每次最多 {DELETE_LIMIT} 项</span>
                        <Button danger size="small" icon={<Trash2 className="size-4" />} disabled={query.isFetching} loading={deleting} onClick={confirmDelete}>
                            批量删除
                        </Button>
                    </AdminBatchBar>
                    {failure ? (
                        <Callout tone="warning" title={`已删除 ${failure.deleted.length} 项，${failure.failed.length} 项删除失败`}>
                            <ul className="m-0 list-none space-y-1 p-0">
                                {failure.failed.map(({ id, error }) => (
                                    <li key={id} className="break-all">
                                        <span className="font-mono">{id}</span> · {error}
                                    </li>
                                ))}
                            </ul>
                        </Callout>
                    ) : null}
                </>
            }
            table={{ rowKey: "id", columns, dataSource: items, loading: query.isPending || query.isPlaceholderData, pagination: false, size: "middle", scroll: items.length ? { x: 640 } : undefined }}
            empty={
                query.isError ? (
                    <AdminTableEmpty title="读取方舟素材失败" description={query.error.message} />
                ) : groupId ? (
                    <AdminTableEmpty title={page === 1 ? "组内暂无素材" : "本页暂无素材"} />
                ) : (
                    <AdminTableEmpty title="尚未配置默认可信素材组" description="可在「配置」填写素材组 ID，或由首次素材同步自动创建。" />
                )
            }
            footer={
                page > 1 || next ? (
                    <nav className="flex flex-wrap items-center justify-end gap-2" aria-label="方舟素材分页">
                        <Button size="small" icon={<ChevronLeft className="size-4" />} disabled={page === 1 || busy} onClick={() => setTokens((history) => history.slice(0, -1))}>
                            上一页
                        </Button>
                        <span aria-live="polite">第 {page} 页</span>
                        <Button size="small" icon={<ChevronRight className="size-4" />} disabled={!next || busy || query.isError} onClick={() => next && setTokens((history) => [...history, next])}>
                            下一页
                        </Button>
                    </nav>
                ) : null
            }
            skeletonColumns={columns.length}
        />
    );
}

function ArkDefaultGroupThumbnail({ asset }: { asset: AdminArkDefaultGroupAsset }) {
    const [failedUrl, setFailedUrl] = useState<string>();
    const assetType = asset.assetType.toLowerCase();
    const Icon = assetType === "image" ? Image : File;
    return (
        <span className="admin-ark-group-avatar overflow-hidden" aria-hidden="true">
            {assetType === "image" && asset.url && asset.url !== failedUrl ? (
                <img className="size-full object-cover" src={asset.url} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailedUrl(asset.url)} />
            ) : (
                <Icon className="size-4" />
            )}
        </span>
    );
}
