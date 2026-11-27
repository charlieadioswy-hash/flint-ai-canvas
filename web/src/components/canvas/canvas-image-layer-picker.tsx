import { useId, useRef, useState, type PointerEvent } from "react";
import { Popover } from "antd";
import { ChevronDown, EyeOff, GripVertical, ImageOff, Images, Layers, Plus, Sparkles, X } from "lucide-react";
import { CachedResourceImage } from "@/components/cached-resource-image";
import type { CanvasImageLayer, CanvasNodeData } from "@/types/canvas";

export function CanvasImageLayerPicker({
    layers,
    nodesById,
    selectedId,
    disabled,
    onSelect,
    onReorder,
    onRemove,
    onAddAsset,
    onAddAI,
}: {
    layers: CanvasImageLayer[];
    nodesById: Map<string, CanvasNodeData>;
    selectedId?: string;
    disabled: boolean;
    onSelect: (nodeId: string) => void;
    onReorder: (sourceId: string, targetId: string) => void;
    onRemove: (nodeId: string) => void;
    onAddAsset: () => void;
    onAddAI: () => void;
}) {
    const [open, setOpen] = useState(false);
    const [adding, setAdding] = useState(false);
    const [dropTarget, setDropTarget] = useState<string>();
    const listId = useId();
    const list = useRef<HTMLOListElement>(null);
    const trigger = useRef<HTMLButtonElement>(null);
    const dragging = useRef<{ pointerId: number; nodeId: string } | null>(null);
    // The canvas paints bottom to top. This list reads in the opposite order.
    const visualLayers = layers.slice().reverse();
    const selectedIndex = layers.findIndex((layer) => layer.nodeId === selectedId);
    const selectedNode = selectedId ? nodesById.get(selectedId) : undefined;

    function targetAt(event: PointerEvent<HTMLButtonElement>) {
        const row = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-layer-id]");
        return row && list.current?.contains(row) ? row.dataset.layerId : undefined;
    }

    function finishDrag(event: PointerEvent<HTMLButtonElement>) {
        const drag = dragging.current;
        if (!drag || event.pointerId !== drag.pointerId) return;
        dragging.current = null;
        setDropTarget(undefined);
        const target = event.type === "pointerup" ? targetAt(event) : undefined;
        if (target && target !== drag.nodeId && !disabled) onReorder(drag.nodeId, target);
    }

    function toggle(next: boolean) {
        setOpen(next);
        setAdding(false);
    }

    const content = (
        <div
            id={listId}
            className="w-[min(15.5rem,calc(100vw-4rem))]"
            role="group"
            aria-label="图层列表"
            onKeyDown={(event) => {
                if (event.key !== "Escape") return;
                event.stopPropagation();
                toggle(false);
                trigger.current?.focus();
            }}
        >
            <ol className="thin-scrollbar m-0 max-h-[min(36dvh,18rem)] list-none space-y-0.5 overflow-y-auto p-0" ref={list}>
                {visualLayers.map((layer, index) => {
                    const node = nodesById.get(layer.nodeId);
                    const label = node?.title || `图层 ${layers.length - index}`;
                    return (
                        <li
                            key={layer.nodeId}
                            data-layer-id={layer.nodeId}
                            data-drop-target={dropTarget === layer.nodeId || undefined}
                            className="flex items-center gap-0.5 rounded-[var(--r-md)] border border-transparent data-[drop-target=true]:border-ring"
                        >
                            <button
                                type="button"
                                title="拖动排序，或使用上下方向键"
                                aria-label={`拖动${label}排序`}
                                disabled={disabled || layers.length < 2}
                                className="grid size-7 shrink-0 touch-none cursor-grab place-items-center rounded-[var(--r-sm)] text-muted-foreground hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing disabled:cursor-default disabled:opacity-40"
                                onPointerDown={(event) => {
                                    if (!event.isPrimary || event.button !== 0 || dragging.current) return;
                                    event.currentTarget.setPointerCapture(event.pointerId);
                                    dragging.current = { pointerId: event.pointerId, nodeId: layer.nodeId };
                                }}
                                onPointerMove={(event) => {
                                    if (dragging.current?.pointerId !== event.pointerId) return;
                                    setDropTarget(targetAt(event));
                                }}
                                onPointerUp={finishDrag}
                                onPointerCancel={finishDrag}
                                onLostPointerCapture={finishDrag}
                                onKeyDown={(event) => {
                                    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                                    event.preventDefault();
                                    event.stopPropagation();
                                    const neighbor = visualLayers[index + (event.key === "ArrowUp" ? -1 : 1)];
                                    if (neighbor) onReorder(layer.nodeId, neighbor.nodeId);
                                }}
                            >
                                <GripVertical className="size-3.5" aria-hidden />
                            </button>
                            <button
                                type="button"
                                aria-pressed={layer.nodeId === selectedId}
                                className="flex min-w-0 flex-1 items-center gap-2 rounded-[var(--r-md)] p-1 text-start hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-surface-tertiary"
                                onClick={() => {
                                    onSelect(layer.nodeId);
                                    toggle(false);
                                    trigger.current?.focus();
                                }}
                            >
                                <span className="grid size-8 shrink-0 place-items-center overflow-hidden rounded-[var(--r-sm)] bg-[var(--media-surface)]">
                                    <CachedResourceImage
                                        src={node?.metadata?.content}
                                        storageKey={node?.metadata?.storageKey}
                                        alt=""
                                        variant="thumbnail"
                                        draggable={false}
                                        className="block size-full object-contain"
                                        fallback={<ImageOff className="size-4 text-muted-foreground" aria-hidden />}
                                    />
                                </span>
                                <span className="min-w-0 flex-1 truncate text-sm" title={label}>
                                    {label}
                                </span>
                                {!layer.visible ? <EyeOff className="size-3.5 shrink-0 text-muted-foreground" aria-label="隐藏图层" /> : null}
                            </button>
                            <button
                                type="button"
                                aria-label={`移除${label}`}
                                disabled={disabled}
                                className="grid size-7 shrink-0 place-items-center rounded-[var(--r-sm)] text-muted-foreground hover:bg-surface-hover hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                                onClick={() => {
                                    trigger.current?.focus();
                                    onRemove(layer.nodeId);
                                }}
                            >
                                <X className="size-3.5" aria-hidden />
                            </button>
                        </li>
                    );
                })}
            </ol>
            <div className="mt-1 space-y-0.5 border-t border-border pt-1">
                <button
                    type="button"
                    aria-expanded={adding}
                    disabled={disabled}
                    className="flex w-full items-center gap-2 rounded-[var(--r-md)] px-2 py-1.5 text-start text-sm hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => setAdding((current) => !current)}
                >
                    <Plus className="size-3.5 shrink-0" aria-hidden />
                    添加图层
                </button>
                {adding ? (
                    <div className="grid gap-0.5 pl-4">
                        <button
                            type="button"
                            disabled={disabled}
                            className="flex items-center gap-2 rounded-[var(--r-md)] px-2 py-1.5 text-start text-sm hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring"
                            onClick={() => {
                                toggle(false);
                                onAddAsset();
                            }}
                        >
                            <Images className="size-3.5 shrink-0" aria-hidden />
                            选择已有图片
                        </button>
                        <button
                            type="button"
                            disabled={disabled}
                            className="flex items-center gap-2 rounded-[var(--r-md)] px-2 py-1.5 text-start text-sm hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring"
                            onClick={() => {
                                toggle(false);
                                onAddAI();
                            }}
                        >
                            <Sparkles className="size-3.5 shrink-0" aria-hidden />
                            AI 生成图层
                        </button>
                    </div>
                ) : null}
            </div>
        </div>
    );

    return (
        <div>
            <Popover content={content} open={open && !disabled} onOpenChange={toggle} placement="bottomLeft" trigger="click" arrow={false} getPopupContainer={(button) => button.parentElement ?? document.body}>
                <button
                    ref={trigger}
                    type="button"
                    aria-label="图层"
                    aria-controls={listId}
                    aria-expanded={open && !disabled}
                    disabled={disabled}
                    className="flex w-full items-center gap-2 rounded-[var(--r-md)] border border-border bg-surface px-2.5 py-2 text-start text-sm hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
                >
                    <Layers className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="min-w-0 flex-1 truncate">{selectedNode?.title || (selectedIndex >= 0 ? `图层 ${selectedIndex + 1}` : "图层")}</span>
                    <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                </button>
            </Popover>
        </div>
    );
}
