import { App, Button, Segmented, Spin } from "antd";
import { ArrowDown, ArrowUp, ArrowUpToLine, GripVertical } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { ModelLogo } from "@/components/model-logo";
import { systemModelLogo } from "@/lib/model-logo-id";
import { displayGroupComparator, moveVisibleModelGroup } from "@/lib/model-display-order";
import { cn } from "@/lib/utils";
import { AdminModal } from "@/pages/admin/ui/overlays";
import { getModelGroupOrder, saveModelGroupOrder } from "@/services/api/model-group-order";
import { listAdminAllChannelModels, type AdminChannelModelListItem } from "@/services/api/wallet";
import { useConfigStore } from "@/stores/use-config-store";

const filters = [
    { label: "全部", value: "all" },
    { label: "视频", value: "video" },
    { label: "图片", value: "image" },
    { label: "文本", value: "text" },
    { label: "音频", value: "audio" },
];

export function ModelGroupOrderDialog({ onClose }: { onClose: () => void }) {
    const { message } = App.useApp();
    const [original, setOriginal] = useState<string[]>([]);
    const [order, setOrder] = useState<string[]>([]);
    const [models, setModels] = useState<AdminChannelModelListItem[]>([]);
    const [filter, setFilter] = useState("all");
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");
    const [saving, setSaving] = useState(false);
    const [drag, setDrag] = useState("");
    const [over, setOver] = useState("");

    useEffect(() => {
        let active = true;
        // 后台可能比当前会话目录更新，打开时按最新保存值初始化，保留已创建的空分组。
        Promise.all([getModelGroupOrder(), listAdminAllChannelModels()])
            .then(([saved, catalog]) => {
                if (!active) return;
                const names = [...new Set([...saved.order, ...catalog.models.map((model) => model.displayName?.trim() || "未分类")])].sort(displayGroupComparator(saved.order));
                setOriginal(names);
                setOrder(names);
                setModels(catalog.models);
            })
            .catch((e) => {
                if (active) setError(e instanceof Error ? e.message : "读取前台模型顺序失败");
            })
            .finally(() => {
                if (active) setLoading(false);
            });
        return () => {
            active = false;
        };
    }, []);

    const groups = useMemo(() => {
        const result = new Map<string, AdminChannelModelListItem[]>();
        for (const model of models) {
            if (filter !== "all" && model.capability !== filter) continue;
            const name = model.displayName?.trim() || "未分类";
            const group = result.get(name) ?? [];
            group.push(model);
            result.set(name, group);
        }
        return result;
    }, [models, filter]);
    const visible = order.filter((name) => filter === "all" || groups.has(name));
    const dirty = order.some((name, index) => name !== original[index]);
    const move = (from: number, to: number) => {
        if (!saving) setOrder(moveVisibleModelGroup(order, visible, from, to));
    };
    const endDrag = () => {
        setDrag("");
        setOver("");
    };
    const save = async () => {
        setSaving(true);
        try {
            const result = await saveModelGroupOrder(order);
            if (result.order.length !== order.length || result.order.some((name, index) => name !== order[index])) throw new Error("服务端返回的顺序不同，请重新打开核对");
            useConfigStore.getState().updateConfig("displayGroupOrder", result.order);
            message.success("前台模型顺序已保存");
            onClose();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存模型顺序失败");
        } finally {
            setSaving(false);
        }
    };

    return (
        <AdminModal
            open
            width={560}
            title="前台模型排序"
            onCancel={() => {
                if (!saving) onClose();
            }}
            footer={
                <>
                    <Button disabled={saving} onClick={onClose}>
                        取消
                    </Button>
                    <Button type="primary" loading={saving} disabled={!dirty} onClick={() => void save()}>
                        保存顺序
                    </Button>
                </>
            }
        >
            <Segmented aria-label="筛选模型类型" options={filters} value={filter} disabled={saving} onChange={(value) => setFilter(value)} />
            <p className="my-3 text-xs text-foreground/65">拖动或点击箭头调整前台顺序。同名模型一起移动，渠道顺序可在「全部模型」中调整。保存后刷新创作页即可查看。</p>
            {error ? (
                <p role="alert" className="text-sm text-destructive">
                    {error}
                </p>
            ) : loading ? (
                <Spin />
            ) : (
                <div key={filter} className="max-h-[50vh] space-y-1 overflow-auto">
                    {visible.map((name, index) => {
                        const members = groups.get(name) || [];
                        const enabled = members.filter((item) => item.enabled && item.channelEnabled);
                        return (
                            <div
                                key={name}
                                draggable={!saving}
                                className={cn("flex items-center gap-2 rounded-lg border border-[var(--admin-border)] px-2 py-2", drag === name && "opacity-50", over === name && "border-primary bg-primary/10")}
                                onDragStart={(event) => {
                                    event.dataTransfer.effectAllowed = "move";
                                    event.dataTransfer.setData("text/plain", name);
                                    setDrag(name);
                                }}
                                onDragOver={(event) => {
                                    if (drag) {
                                        event.preventDefault();
                                        setOver(name);
                                    }
                                }}
                                onDrop={(event) => {
                                    event.preventDefault();
                                    move(visible.indexOf(drag), index);
                                    endDrag();
                                }}
                                onDragEnd={endDrag}
                            >
                                <GripVertical className="size-4 shrink-0 cursor-grab text-foreground/40" aria-hidden="true" />
                                <span className="w-5 text-xs text-foreground/55 tabular-nums">{index + 1}</span>
                                <ModelLogo icon={systemModelLogo(name, (enabled[0] || members[0])?.icon)} />
                                <span className="min-w-0 flex-1 truncate text-sm" title={name}>
                                    {name}
                                </span>
                                <span className="text-xs text-foreground/55">{enabled.length ? `${enabled.length} 个渠道` : members.length ? "已停用" : "空分组"}</span>
                                <Button size="small" type="text" title="置顶" aria-label={`置顶 ${name}`} disabled={saving || index === 0} icon={<ArrowUpToLine className="size-3.5" />} onClick={() => move(index, 0)} />
                                <Button size="small" type="text" title="上移" aria-label={`上移 ${name}`} disabled={saving || index === 0} icon={<ArrowUp className="size-3.5" />} onClick={() => move(index, index - 1)} />
                                <Button size="small" type="text" title="下移" aria-label={`下移 ${name}`} disabled={saving || index === visible.length - 1} icon={<ArrowDown className="size-3.5" />} onClick={() => move(index, index + 1)} />
                            </div>
                        );
                    })}
                    {visible.length === 0 ? <p className="py-6 text-center text-sm text-foreground/45">暂无可排序的模型</p> : null}
                </div>
            )}
        </AdminModal>
    );
}
