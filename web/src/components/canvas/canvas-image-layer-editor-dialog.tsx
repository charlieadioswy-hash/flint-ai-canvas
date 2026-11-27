import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { Alert, Button, Input } from "antd";
import { ImageOff, Plus, RotateCcw, X } from "lucide-react";

import { CachedResourceImage } from "@/components/cached-resource-image";
import { ModelPicker } from "@/components/model-picker";
import { AppModal } from "@/components/ui/product/app-modal";
import { imageLayerScale, supportsLayerDecomposition } from "@/lib/canvas/canvas-image-layers";
import { imageLayerAlphaBounds } from "@/lib/canvas/canvas-image-layer-region";
import { nodeReferenceImage, resolveCanvasGenerationModel } from "@/lib/canvas/canvas-project-generation";
import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import { decodeLayer } from "@/services/canvas-image-layer-compositor";
import { selectableModelsByCapability, type AiConfig } from "@/stores/use-config-store";
import type { CanvasImageLayer, CanvasNodeData } from "@/types/canvas";
import type { ReferenceImage } from "@/types/image";
import { CanvasImageLayerPicker } from "./canvas-image-layer-picker";

export type CanvasImageLayerEditorDialogProps = {
    root: CanvasNodeData;
    nodes: CanvasNodeData[];
    layers: CanvasImageLayer[];
    config: AiConfig;
    saving: boolean;
    generating: boolean;
    retrySave?: boolean;
    error?: string;
    onTransform: (nodeId: string, transform: { x: number; y: number; scale: number }) => void;
    onRegenerate: (nodeId: string, prompt: string, model: string, references: ReferenceImage[]) => void;
    onReorder: (sourceId: string, targetId: string) => void;
    onRemove: (nodeId: string) => void;
    onAddAsset: (onAdded?: (nodeId: string) => void) => void;
    onPickReference: (onSelect: (reference: ReferenceImage) => void) => void;
    onGenerateLayer: (prompt: string, model: string, references: ReferenceImage[]) => Promise<string | undefined>;
    onSave: () => void;
    onClose: () => void;
};

type Bounds = { left: number; top: number; width: number; height: number };
const RESIZE_CORNERS = [
    { label: "从左上角缩放", x: 0, y: 0, cursor: "cursor-nwse-resize" },
    { label: "从右上角缩放", x: 1, y: 0, cursor: "cursor-nesw-resize" },
    { label: "从左下角缩放", x: 0, y: 1, cursor: "cursor-nesw-resize" },
    { label: "从右下角缩放", x: 1, y: 1, cursor: "cursor-nwse-resize" },
] as const;
type ResizeCorner = (typeof RESIZE_CORNERS)[number];
type TransformOrigin = { nodeId: string; x: number; y: number; scale: number; bounds: Bounds };
type Drag = TransformOrigin & { pointerId: number; clientX: number; clientY: number; pixelsPerClientX: number; pixelsPerClientY: number; corner?: ResizeCorner };
type LayerReferences = { includeCurrent: boolean; assets: ReferenceImage[] };
const DEFAULT_REFERENCES: LayerReferences = { includeCurrent: true, assets: [] };
const KEYBOARD_MOVES: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

function visibleLayerOffset(offset: number, boundsStart: number, boundsSize: number, scale: number, stageSize: number) {
    // Permit cropping at the edges while keeping a visible portion that can still be grabbed.
    const visible = Math.min(8, boundsSize * scale, stageSize);
    return Math.min(stageSize - visible - boundsStart * scale, Math.max(visible - (boundsStart + boundsSize) * scale, offset));
}

function useLayerAlphaBounds(node: CanvasNodeData | undefined) {
    const content = node?.metadata?.content || "";
    const storageKey = node?.metadata?.storageKey;
    const transparent = node?.metadata?.imageLayer?.kind !== "base";
    const identity = storageKey || content;
    const [measured, setMeasured] = useState<{ identity: string; bounds: Bounds }>();
    useEffect(() => {
        if (!identity || !transparent) return;
        let current = true;
        void decodeLayer({ dataUrl: content, storageKey })
            .then(({ bitmap, info }) => {
                let canvas: HTMLCanvasElement | undefined;
                try {
                    if (!current || !info.transparent) return;
                    canvas = document.createElement("canvas");
                    // A downsampled alpha outline is enough for the resize pivot and selection frame.
                    const ratio = Math.min(1, 512 / Math.max(info.width, info.height));
                    canvas.width = Math.max(1, Math.round(info.width * ratio));
                    canvas.height = Math.max(1, Math.round(info.height * ratio));
                    const context = canvas.getContext("2d", { willReadFrequently: true });
                    if (!context) return;
                    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
                    const bounds = imageLayerAlphaBounds(canvas.width, canvas.height, context.getImageData(0, 0, canvas.width, canvas.height).data);
                    const scaleX = info.width / canvas.width;
                    const scaleY = info.height / canvas.height;
                    setMeasured({ identity, bounds: { left: bounds.left * scaleX, top: bounds.top * scaleY, width: bounds.width * scaleX, height: bounds.height * scaleY } });
                } finally {
                    if (canvas) canvas.width = canvas.height = 0;
                    bitmap.close();
                }
            })
            .catch(() => {});
        return () => {
            current = false;
        };
    }, [content, identity, storageKey, transparent]);
    return transparent && measured?.identity === identity ? measured.bounds : undefined;
}

export function CanvasImageLayerEditorDialog(props: CanvasImageLayerEditorDialogProps) {
    const group = props.root.metadata?.imageLayerGroup;
    return group ? <LayerEditor key={props.root.id} {...props} group={group} /> : null;
}

function LayerEditor({
    nodes,
    layers,
    config,
    saving,
    generating,
    retrySave,
    error,
    onTransform,
    onRegenerate,
    onReorder,
    onRemove,
    onAddAsset,
    onPickReference,
    onGenerateLayer,
    onSave,
    onClose,
    group,
}: CanvasImageLayerEditorDialogProps & { group: NonNullable<NonNullable<CanvasNodeData["metadata"]>["imageLayerGroup"]> }) {
    const { width, height } = group;
    const busy = saving || generating;
    const nodesById = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);
    const [selectedId, setSelectedId] = useState("");
    const [prompts, setPrompts] = useState<Record<string, string>>({});
    const [models, setModels] = useState<Record<string, string>>({});
    const [referenceSettings, setReferenceSettings] = useState<Record<string, LayerReferences>>({});
    const [adding, setAdding] = useState(false);
    const stageRef = useRef<HTMLDivElement>(null);
    const drag = useRef<Drag | null>(null);
    const selected = adding ? undefined : (layers.find((layer) => layer.nodeId === selectedId) ?? layers.findLast((layer) => layer.visible && nodesById.has(layer.nodeId)) ?? layers.at(-1));
    const selectedNode = selected ? nodesById.get(selected.nodeId) : undefined;
    const alphaBounds = useLayerAlphaBounds(selectedNode);
    const bounds = alphaBounds ?? { left: 0, top: 0, width, height };
    const scale = selected ? imageLayerScale(selected) : 1;
    const selection = selected?.visible && selectedNode ? { left: selected.x + bounds.left * scale, top: selected.y + bounds.top * scale, width: bounds.width * scale, height: bounds.height * scale } : undefined;
    const formId = selected?.nodeId ?? "";
    const prompt = prompts[formId] ?? selectedNode?.metadata?.composerContent ?? selectedNode?.metadata?.prompt ?? "";
    const nodeReference = selectedNode ? nodeReferenceImage(selectedNode) : null;
    const referenceSetting = referenceSettings[formId] ?? DEFAULT_REFERENCES;
    const currentReference = nodeReference && referenceSetting.includeCurrent ? { ...nodeReference, name: selectedNode?.title || "当前图层" } : null;
    const references = currentReference ? [currentReference, ...referenceSetting.assets] : referenceSetting.assets;
    const referenceLimit = (value: string) => modelCapabilityConfigFor(config, value).image?.references.maxImages ?? 0;
    const modelFilter = (value: string) => Boolean(value) && !supportsLayerDecomposition(config, value) && references.length <= referenceLimit(value);
    const model = [models[formId], selectedNode?.metadata?.model, config.imageModel, ...selectableModelsByCapability(config, "image")].map((value) => resolveCanvasGenerationModel(config, value, "image")).find(modelFilter) || "";

    function addReference() {
        onPickReference((reference) => {
            setReferenceSettings((current) => {
                const setting = current[formId] ?? DEFAULT_REFERENCES;
                const sameImage = (image: ReferenceImage) => image.id === reference.id || (image.storageKey && image.storageKey === reference.storageKey);
                if ((setting.includeCurrent && nodeReference && sameImage(nodeReference)) || setting.assets.some(sameImage)) return current;
                return { ...current, [formId]: { ...setting, assets: [...setting.assets, reference] } };
            });
        });
    }

    function removeReference(reference: ReferenceImage) {
        setReferenceSettings((current) => {
            const setting = current[formId] ?? DEFAULT_REFERENCES;
            return { ...current, [formId]: reference === currentReference ? { ...setting, includeCurrent: false } : { ...setting, assets: setting.assets.filter((image) => image.id !== reference.id) } };
        });
    }

    async function generateLayer() {
        const newLayerId = await onGenerateLayer(prompt.trim(), model, references);
        if (!newLayerId) return;
        setSelectedId(newLayerId);
        setAdding(false);
        setPrompts((current) => ({ ...current, "": "" }));
        setReferenceSettings((current) => ({ ...current, "": DEFAULT_REFERENCES }));
    }
    const dirty = layers.some((layer, index) => {
        const original = group.layers[index];
        return !original || original.nodeId !== layer.nodeId || original.x !== layer.x || original.y !== layer.y || imageLayerScale(original) !== imageLayerScale(layer);
    });
    const imageStyle = (x: number, y: number, w: number, h: number) => ({ left: `${(100 * x) / width}%`, top: `${(100 * y) / height}%`, width: `${(100 * w) / width}%`, height: `${(100 * h) / height}%` });
    const transform = (nodeId: string, x: number, y: number, nextScale: number, extent: Bounds) =>
        onTransform(nodeId, { x: visibleLayerOffset(x, extent.left, extent.width, nextScale, width), y: visibleLayerOffset(y, extent.top, extent.height, nextScale, height), scale: nextScale });

    const resize = (origin: TransformOrigin, corner: ResizeCorner, nextScale: number) => {
        const scale = Math.max(0.1, Math.min(4, nextScale));
        const anchorX = origin.bounds.left + (1 - corner.x) * origin.bounds.width;
        const anchorY = origin.bounds.top + (1 - corner.y) * origin.bounds.height;
        const shift = origin.scale - scale;
        transform(origin.nodeId, origin.x + anchorX * shift, origin.y + anchorY * shift, scale, origin.bounds);
    };
    const startDrag = (event: PointerEvent<HTMLButtonElement>, corner?: ResizeCorner) => {
        const rect = stageRef.current?.getBoundingClientRect();
        if (!selected || busy || drag.current || !event.isPrimary || event.button !== 0 || !rect?.width || !rect.height) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = {
            pointerId: event.pointerId,
            nodeId: selected.nodeId,
            clientX: event.clientX,
            clientY: event.clientY,
            x: selected.x,
            y: selected.y,
            scale,
            bounds,
            pixelsPerClientX: width / rect.width,
            pixelsPerClientY: height / rect.height,
            corner,
        };
    };
    const continueDrag = (event: PointerEvent<HTMLButtonElement>) => {
        const start = drag.current;
        if (!start || start.pointerId !== event.pointerId || start.nodeId !== selected?.nodeId || busy) return;
        const dx = (event.clientX - start.clientX) * start.pixelsPerClientX;
        const dy = (event.clientY - start.clientY) * start.pixelsPerClientY;
        if (start.corner) {
            const diagonalX = (start.corner.x * 2 - 1) * start.bounds.width;
            const diagonalY = (start.corner.y * 2 - 1) * start.bounds.height;
            // Project the pointer motion onto the diagonal in image pixels to keep the aspect ratio.
            const scaleDelta = (dx * diagonalX + dy * diagonalY) / (diagonalX ** 2 + diagonalY ** 2);
            resize(start, start.corner, start.scale + scaleDelta);
        } else {
            transform(start.nodeId, Math.round(start.x + dx), Math.round(start.y + dy), start.scale, start.bounds);
        }
    };
    const finishDrag = (event: PointerEvent<HTMLButtonElement>) => {
        if (drag.current?.pointerId === event.pointerId) drag.current = null;
    };
    const transformByKey = (event: KeyboardEvent<HTMLButtonElement>, corner?: ResizeCorner) => {
        if (!selected || busy) return;
        const delta = KEYBOARD_MOVES[event.key];
        if (!delta) return;
        event.preventDefault();
        event.stopPropagation();
        const step = event.shiftKey ? 10 : 1;
        if (corner) {
            resize({ ...selected, bounds, scale }, corner, scale + (step * (delta[0] - delta[1])) / 100);
        } else {
            transform(selected.nodeId, selected.x + step * delta[0], selected.y + step * delta[1], scale, bounds);
        }
    };

    return (
        <AppModal
            open
            centered
            title="编辑图层"
            width={1000}
            keyboard={!busy}
            closable={!busy}
            mask={{ closable: !busy }}
            onCancel={busy ? undefined : onClose}
            footer={
                <>
                    <Button disabled={busy} onClick={onClose}>
                        关闭
                    </Button>
                    <Button type="primary" disabled={(!dirty && !retrySave) || generating} loading={saving} onClick={onSave}>
                        应用变换
                    </Button>
                </>
            }
        >
            <div className="grid max-h-[calc(100dvh-10rem)] gap-4 overflow-y-auto sm:grid-cols-[minmax(0,1fr)_17rem]" data-canvas-no-zoom data-canvas-wheel-scroll>
                <div className="grid min-h-48 min-w-0 place-items-center rounded-[var(--r-lg)] bg-[var(--media-surface)] p-3">
                    <div ref={stageRef} className="relative isolate bg-background ring-1 ring-border" style={{ aspectRatio: `${width} / ${height}`, width: `min(100%, ${(52 * width) / height}dvh)` }} role="group" aria-label="图层合成预览">
                        <div className="absolute inset-0 overflow-hidden">
                            {layers.map((layer) => {
                                const node = nodesById.get(layer.nodeId);
                                if (!layer.visible || !node) return null;
                                const layerScale = imageLayerScale(layer);
                                return (
                                    <div key={layer.nodeId} className="pointer-events-none absolute" style={imageStyle(layer.x, layer.y, width * layerScale, height * layerScale)}>
                                        <CachedResourceImage src={node.metadata?.content} storageKey={node.metadata?.storageKey} alt="" draggable={false} eager className="block size-full" />
                                    </div>
                                );
                            })}
                            {selection ? (
                                <button
                                    type="button"
                                    className="absolute z-10 touch-none cursor-grab border border-ring bg-transparent outline-none active:cursor-grabbing focus-visible:ring-2 disabled:cursor-default"
                                    style={imageStyle(selection.left, selection.top, selection.width, selection.height)}
                                    aria-label={`移动${selectedNode?.title || "选中图层"}`}
                                    disabled={busy}
                                    onPointerDown={(event) => startDrag(event)}
                                    onPointerMove={continueDrag}
                                    onPointerUp={finishDrag}
                                    onPointerCancel={finishDrag}
                                    onLostPointerCapture={finishDrag}
                                    onKeyDown={(event) => transformByKey(event)}
                                />
                            ) : null}
                        </div>
                        {selection
                            ? RESIZE_CORNERS.map((corner) => {
                                  const x = selection.left + selection.width * corner.x;
                                  const y = selection.top + selection.height * corner.y;
                                  return (
                                      <button
                                          key={corner.label}
                                          type="button"
                                          className={`absolute z-20 grid size-6 -translate-x-1/2 -translate-y-1/2 touch-none place-items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default ${corner.cursor}`}
                                          style={{ left: `clamp(0%, ${(100 * x) / width}%, 100%)`, top: `clamp(0%, ${(100 * y) / height}%, 100%)` }}
                                          aria-label={corner.label}
                                          disabled={busy}
                                          onPointerDown={(event) => startDrag(event, corner)}
                                          onPointerMove={continueDrag}
                                          onPointerUp={finishDrag}
                                          onPointerCancel={finishDrag}
                                          onLostPointerCapture={finishDrag}
                                          onKeyDown={(event) => transformByKey(event, corner)}
                                      >
                                          <span className="pointer-events-none size-2 rounded-full border border-black/70 bg-white shadow-sm" />
                                      </button>
                                  );
                              })
                            : null}
                    </div>
                </div>
                <div className="min-w-0 space-y-4">
                    <CanvasImageLayerPicker
                        layers={layers}
                        nodesById={nodesById}
                        selectedId={selected?.nodeId}
                        disabled={busy}
                        onSelect={(nodeId) => {
                            setSelectedId(nodeId);
                            setAdding(false);
                        }}
                        onReorder={(sourceId, targetId) => {
                            if (selected) setSelectedId(selected.nodeId);
                            onReorder(sourceId, targetId);
                        }}
                        onRemove={onRemove}
                        onAddAsset={() =>
                            onAddAsset((nodeId) => {
                                setSelectedId(nodeId);
                                setAdding(false);
                            })
                        }
                        onAddAI={() => setAdding(true)}
                    />
                    {adding || (selected && selectedNode) ? (
                        <>
                            {adding ? (
                                <div className="flex items-center justify-between gap-2">
                                    <h3 className="m-0 text-sm font-medium">AI 生成图层</h3>
                                    <Button type="text" size="small" disabled={busy} onClick={() => setAdding(false)}>
                                        取消
                                    </Button>
                                </div>
                            ) : selected ? (
                                <div className="flex justify-end">
                                    <Button type="text" size="small" icon={<RotateCcw className="size-3.5" />} disabled={busy || (!selected.x && !selected.y && scale === 1)} onClick={() => onTransform(selected.nodeId, { x: 0, y: 0, scale: 1 })}>
                                        重置变换
                                    </Button>
                                </div>
                            ) : null}
                            <div className="space-y-1" role="group" aria-label="参考图">
                                <div className="text-sm">参考图</div>
                                <ul className="m-0 flex list-none flex-wrap gap-2 p-0">
                                    {references.map((reference) => (
                                        <li key={reference.id} className="relative" title={reference.name}>
                                            <div className="grid size-11 place-items-center overflow-hidden rounded-[var(--r-sm)] border border-border bg-[var(--media-surface)]">
                                                <CachedResourceImage
                                                    src={reference.dataUrl || reference.url}
                                                    storageKey={reference.storageKey}
                                                    alt={reference.name}
                                                    variant="thumbnail"
                                                    draggable={false}
                                                    className="block size-full object-contain"
                                                    fallback={<ImageOff className="size-4 text-muted-foreground" aria-hidden />}
                                                />
                                            </div>
                                            <button
                                                type="button"
                                                aria-label={`移除参考图 ${reference.name}`}
                                                disabled={busy}
                                                className="absolute -right-1 -top-1 grid size-4 place-items-center rounded-full border border-border bg-background text-foreground hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring"
                                                onClick={() => removeReference(reference)}
                                            >
                                                <X className="size-3" aria-hidden />
                                            </button>
                                        </li>
                                    ))}
                                    <li>
                                        <button
                                            type="button"
                                            aria-label="添加参考图"
                                            title="添加参考图"
                                            disabled={busy}
                                            className="grid size-11 place-items-center rounded-[var(--r-sm)] border border-dashed border-border text-muted-foreground hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                                            onClick={addReference}
                                        >
                                            <Plus className="size-4" aria-hidden />
                                        </button>
                                    </li>
                                </ul>
                            </div>
                            <label className="block space-y-1 text-sm">
                                <span>图层提示词</span>
                                <Input.TextArea
                                    value={prompt}
                                    onChange={(event) => setPrompts((current) => ({ ...current, [formId]: event.target.value }))}
                                    rows={4}
                                    maxLength={3200}
                                    disabled={busy}
                                    placeholder={adding ? "描述要生成的图层" : "描述你要修改的内容"}
                                />
                            </label>
                            <div className="space-y-1">
                                <div className="text-sm">{adding ? "生成模型" : "编辑模型"}</div>
                                <div className={busy ? "pointer-events-none opacity-60" : ""} inert={busy}>
                                    <ModelPicker config={config} value={model} onChange={(value) => setModels((current) => ({ ...current, [formId]: value }))} modelFilter={modelFilter} fullWidth capability="image" />
                                </div>
                                {!model ? <p className="m-0 text-xs text-muted-foreground">{references.length ? `没有支持 ${references.length} 张参考图的可用模型。` : "当前没有可用的图片生成模型。"}</p> : null}
                            </div>
                            <Button
                                block
                                loading={generating}
                                disabled={saving || !model || !prompt.trim()}
                                onClick={() => {
                                    if (adding) void generateLayer();
                                    else if (selected) onRegenerate(selected.nodeId, prompt.trim(), model, references);
                                }}
                            >
                                {adding ? "生成并添加" : "重生成此图层"}
                            </Button>
                        </>
                    ) : null}
                    {error ? <Alert type="error" title={error} /> : null}
                </div>
            </div>
        </AppModal>
    );
}
