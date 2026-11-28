import { useCallback, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { nanoid } from "nanoid";
import type { InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import { imageLayerGroupCapacityError, imageLayerScale } from "@/lib/canvas/canvas-image-layers";
import { imageGenerationChildPosition, findAvailableGenerationGroupPosition } from "@/lib/canvas/canvas-generation-layout";
import { imageMetadata } from "@/lib/canvas/canvas-generation-task-sync";
import { generationErrorMessage } from "@/lib/generation-error";
import { getActiveUserScope } from "@/lib/user-scope";
import { fitAssetToImageLayer } from "@/services/canvas-image-layer-compositor";
import { prepareCanvasMediaNodeAsset } from "@/services/canvas-generation-consumer";
import { uploadImage } from "@/services/image-storage";
import { CanvasNodeType, type CanvasConnection, type CanvasImageLayer, type CanvasNodeData } from "@/types/canvas";
import type { ReferenceImage } from "@/types/image";

type LayerTransform = Required<Pick<CanvasImageLayer, "x" | "y" | "scale">>;
type LayerEditorSession = { rootId: string; transforms: Map<string, LayerTransform> };
type LayerAssetPicker = { rootId: string } & ({ kind: "asset"; onAdded?: (nodeId: string) => void } | { kind: "reference"; onSelect: (image: ReferenceImage) => void });
type LayerEditorActivity = "save" | "generate" | "asset";

export function useCanvasImageLayerEditor(
    nodes: CanvasNodeData[],
    nodesRef: { current: CanvasNodeData[] },
    setNodes: Dispatch<SetStateAction<CanvasNodeData[]>>,
    persist: () => Promise<void>,
    regenerate: (rootId: string, nodeId: string, prompt: string, model: string, references?: ReferenceImage[]) => Promise<void>,
    {
        projectId,
        setConnections,
        deleteNodes,
        generate,
    }: {
        projectId: string;
        setConnections: Dispatch<SetStateAction<CanvasConnection[]>>;
        deleteNodes(ids: Set<string>): void;
        generate(rootId: string, prompt: string, model: string, references: ReferenceImage[]): Promise<string>;
    },
) {
    const [session, setSession] = useState<LayerEditorSession | null>(null);
    const [picker, setPicker] = useState<LayerAssetPicker | null>(null);
    const [activity, setActivity] = useState<LayerEditorActivity | null>(null);
    const active = useRef(false);
    const [error, setError] = useState<{ activity: LayerEditorActivity; message: string }>();
    const root = session ? nodes.find((node) => node.id === session.rootId) : undefined;
    const group = root?.metadata?.imageLayerGroup;

    const open = useCallback((node: CanvasNodeData) => {
        if (active.current || !node.metadata?.imageLayerGroup || node.metadata.locked) return;
        setError(undefined);
        setSession({ rootId: node.id, transforms: new Map() });
    }, []);

    const close = useCallback(() => {
        if (!active.current) {
            setPicker(null);
            setSession(null);
        }
    }, []);

    function transform(nodeId: string, value: LayerTransform) {
        setSession((current) => (current ? { ...current, transforms: new Map(current.transforms).set(nodeId, value) } : current));
    }

    async function run<T>(kind: LayerEditorActivity, action: () => Promise<T>) {
        if (active.current) return;
        active.current = true;
        setActivity(kind);
        setError(undefined);
        try {
            return await action();
        } catch (failure) {
            setError({ activity: kind, message: generationErrorMessage(failure) });
        } finally {
            active.current = false;
            setActivity(null);
        }
    }

    function save() {
        if (!session) return;
        void run("save", async () => {
            if (session.transforms.size) {
                const live = nodesRef.current.find((node) => node.id === session.rootId);
                const liveGroup = live?.metadata?.imageLayerGroup;
                if (!live || !liveGroup || live.metadata?.locked) throw new Error("图层组已删除或锁定");
                const appliedTransforms = new Map<string, { before: { x: number; y: number; scale?: number }; after: { x: number; y: number; scale: number } }>();
                for (const layer of liveGroup.layers) {
                    const draft = session.transforms.get(layer.nodeId);
                    if (draft && (layer.x !== draft.x || layer.y !== draft.y || imageLayerScale(layer) !== draft.scale)) {
                        appliedTransforms.set(layer.nodeId, {
                            before: { x: layer.x, y: layer.y, scale: layer.scale },
                            after: { x: draft.x, y: draft.y, scale: draft.scale },
                        });
                    }
                }
                const changed = appliedTransforms.size > 0;
                if (changed) {
                    setNodes((current) =>
                        current.map((node) => {
                            const group = node.metadata?.imageLayerGroup;
                            if (node.id !== live.id || !group) return node;
                            const layers = group.layers.map((layer) => {
                                const entry = appliedTransforms.get(layer.nodeId);
                                return entry ? { ...layer, ...entry.after } : layer;
                            });
                            return { ...node, metadata: { ...node.metadata, imageLayerGroup: { ...group, layers } } };
                        }),
                    );
                }
                try {
                    await persist();
                } catch (error) {
                    if (changed) {
                        setNodes((current) =>
                            current.map((node) => {
                                const group = node.metadata?.imageLayerGroup;
                                if (node.id !== live.id || !group) return node;
                                const layers = group.layers.map((layer) => {
                                    const entry = appliedTransforms.get(layer.nodeId);
                                    if (!entry || layer.x !== entry.after.x || layer.y !== entry.after.y || imageLayerScale(layer) !== entry.after.scale) return layer;
                                    const restored = { ...layer, x: entry.before.x, y: entry.before.y };
                                    if (entry.before.scale === undefined) delete restored.scale;
                                    else restored.scale = entry.before.scale;
                                    return restored;
                                });
                                return { ...node, metadata: { ...node.metadata, imageLayerGroup: { ...group, layers } } };
                            }),
                        );
                    }
                    throw error;
                }
                if (changed) {
                    setNodes((current) =>
                        current.map((node) =>
                            node.id === live.id && node.metadata?.imageLayerGroup ? { ...node, metadata: { ...node.metadata, imageLayerGroup: { ...node.metadata.imageLayerGroup, compositeStatus: "updating", compositeError: undefined } } } : node,
                        ),
                    );
                }
            }
            setSession(null);
        });
    }

    function regenerateLayer(nodeId: string, prompt: string, model: string, references: ReferenceImage[]) {
        if (session) void run("generate", () => regenerate(session.rootId, nodeId, prompt, model, references));
    }

    function reorder(fromId: string, toId: string) {
        if (!root || active.current || fromId === toId) return;
        setNodes((current) =>
            current.map((node) => {
                const group = node.metadata?.imageLayerGroup;
                if (node.id !== root.id || !group || node.metadata?.locked) return node;
                const from = group.layers.findIndex((layer) => layer.nodeId === fromId);
                const to = group.layers.findIndex((layer) => layer.nodeId === toId);
                if (from < 0 || to < 0) return node;
                const layers = [...group.layers];
                const [moved] = layers.splice(from, 1);
                layers.splice(to, 0, moved);
                return { ...node, metadata: { ...node.metadata, imageLayerGroup: { ...group, layers, compositeStatus: "updating", compositeError: undefined } } };
            }),
        );
    }

    function remove(nodeId: string) {
        if (!root || active.current) return;
        const live = nodesRef.current.find((node) => node.id === root.id);
        if (!live?.metadata?.locked && live?.metadata?.imageLayerGroup?.layers.some((layer) => layer.nodeId === nodeId)) deleteNodes(new Set([nodeId]));
    }

    async function pickImage(payloads: InsertAssetPayload[]) {
        const asset = payloads[0];
        if (!picker || !root || picker.rootId !== root.id || asset?.kind !== "image") return;
        const image: ReferenceImage = {
            id: asset.assetId || asset.officialAssetId || asset.storageKey || asset.url || nanoid(),
            name: asset.title,
            type: asset.mimeType || "image/png",
            dataUrl: asset.dataUrl || asset.url || "",
            storageKey: asset.storageKey,
            width: asset.width,
            height: asset.height,
            bytes: asset.bytes,
        };
        if (picker.kind === "reference") {
            picker.onSelect(image);
            return;
        }
        const nodeId = await run("asset", async () => {
            const scope = getActiveUserScope();
            const live = nodesRef.current.find((node) => node.id === picker.rootId);
            const group = live?.metadata?.imageLayerGroup;
            if (!live || !group || live.metadata?.locked) throw new Error("图层组已删除或锁定");
            const capacityError = imageLayerGroupCapacityError(live, nodesRef.current);
            if (capacityError) throw new Error(capacityError);
            const png = await fitAssetToImageLayer(image, group);
            if (scope !== getActiveUserScope()) throw new Error("登录账号已变更，请重新添加图层");
            const uploaded = await uploadImage(png);
            if (uploaded.pendingRemoteUpload) throw new Error("图层素材尚未上传，请重试");
            if (scope !== getActiveUserScope()) throw new Error("登录账号已变更，请重新添加图层");
            const size = { width: live.width, height: live.height };
            const id = nanoid();
            const child = await prepareCanvasMediaNodeAsset(projectId, {
                id,
                type: CanvasNodeType.Image,
                title: asset.title,
                position: findAvailableGenerationGroupPosition(nodesRef.current, imageGenerationChildPosition(live.position, live.width, size, live.metadata?.batchChildIds?.length || 0), size),
                ...size,
                metadata: { ...imageMetadata(uploaded), status: "success", batchRootId: live.id, imageLayer: { groupId: live.id, outputIndex: group.layers.length, kind: "transparent" } },
            });
            const latest = nodesRef.current.find((node) => node.id === live.id);
            const target = latest?.metadata?.imageLayerGroup;
            if (scope !== getActiveUserScope()) throw new Error("登录账号已变更，请重新添加图层");
            if (!latest || !target || latest.metadata?.locked || target.width !== group.width || target.height !== group.height) throw new Error("图层组已变更，请重新添加");
            const latestCapacityError = imageLayerGroupCapacityError(latest, nodesRef.current);
            if (latestCapacityError) throw new Error(latestCapacityError);
            const layers = [...target.layers, { nodeId: id, x: 0, y: 0, visible: true }];
            setNodes((current) => [
                ...current.map((node) =>
                    node.id === latest.id
                        ? { ...node, metadata: { ...node.metadata, isBatchRoot: true, batchChildIds: [...(node.metadata?.batchChildIds || []), id], imageLayerGroup: { ...target, layers, compositeStatus: "updating" as const, compositeError: undefined } } }
                        : node,
                ),
                child,
            ]);
            setConnections((current) => [...current, { id: nanoid(), fromNodeId: live.id, toNodeId: id }]);
            return id;
        });
        if (nodeId) picker.onAdded?.(nodeId);
    }

    const layers = group?.layers.map((layer) => {
        const draft = session?.transforms.get(layer.nodeId);
        return draft ? { ...layer, ...draft } : layer;
    });

    return {
        open,
        picker: picker && root?.id === picker.rootId ? { onInsert: pickImage, onClose: () => setPicker(null) } : null,
        props:
            root && group && layers
                ? {
                      root,
                      layers,
                      nodes: nodes.filter((node) => group.layers.some((layer) => layer.nodeId === node.id)),
                      saving: activity === "save" || activity === "asset",
                      generating: activity === "generate",
                      error: error?.message,
                      retrySave: error?.activity === "save",
                      onTransform: transform,
                      onRegenerate: regenerateLayer,
                      onReorder: reorder,
                      onRemove: remove,
                      onAddAsset: (onAdded?: (nodeId: string) => void) => setPicker({ rootId: root.id, kind: "asset", onAdded }),
                      onPickReference: (onSelect: (image: ReferenceImage) => void) => setPicker({ rootId: root.id, kind: "reference", onSelect }),
                      onGenerateLayer: (prompt: string, model: string, references: ReferenceImage[]) => run("generate", () => generate(root.id, prompt, model, references)),
                      onSave: save,
                      onClose: close,
                  }
                : null,
    };
}
