import { createCanvasNode } from "./canvas-project-domain";
import { referencedStorageKeys } from "@/lib/media-package";
import { isResourceUrl, refreshResource, resourceFileUrl, resourceIdFromStorageKey, resourceStorageKey } from "@/services/api/resources";
import type { CanvasProject } from "@/stores/canvas/use-canvas-store";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";
import type { ImportedCanvasMedia } from "./canvas-import";

export function screenReferenceStorageKey(reference: string) {
    const resourceId = resourceIdFromStorageKey(reference);
    if (resourceId) return resourceStorageKey(resourceId);
    if (reference.startsWith("image:")) return reference;
    const match = reference.match(/\/resources\/([^/?#]+)\/file(?:[?#].*)?$/);
    if (match && (isResourceUrl(reference) || /\/api\/(?:teams\/[^/]+\/workspace\/)?resources\//.test(reference))) return resourceStorageKey(match[1]);
}

export function screenArchiveImageKey(storageKey: string | undefined, url: string) {
    return screenReferenceStorageKey(storageKey || url) ?? storageKey;
}

export function canvasArchiveMediaKeys(project: CanvasProject) {
    const keys = referencedStorageKeys(project);
    if (!project.creationScene) return keys;
    for (const { type, metadata } of project.nodes) {
        if (type !== CanvasNodeType.Image || !metadata) continue;
        for (const rotation of [metadata.imageRotation, ...(metadata.mediaVersions || []).map((v) => v.media.imageRotation)]) {
            if (!rotation) continue;
            // Older originals may identify an owned resource only by its file URL.
            for (const file of [rotation.original, ...Object.values(rotation.variants || {})]) {
                const key = screenArchiveImageKey(file.storageKey, file.content);
                if (key) keys.add(key);
            }
        }
        for (const source of [metadata.layerExtraction?.source, metadata.layerExtraction?.backgroundPatch?.source]) {
            if (!source) continue;
            const key = screenArchiveImageKey(source.storageKey, source.dataUrl);
            if (key) keys.add(key);
        }
        for (const binding of metadata.generationSpec?.referenceBindings || []) {
            if (binding.resourceId && binding.mediaType === "image") keys.add(resourceStorageKey(binding.resourceId));
        }
        for (const refs of [metadata.references, ...(metadata.mediaVersions || []).map((v) => v.generation?.references)]) {
            for (const ref of refs || []) {
                const key = screenReferenceStorageKey(ref);
                if (key) keys.add(key);
            }
        }
    }
    return keys;
}

function missingKeys(keys: Set<string>, files: { storageKey: string }[]) {
    const stored = new Set(files.map((file) => file.storageKey));
    return [...keys].filter((key) => !stored.has(key));
}

export function requireScreenArchiveFiles(project: CanvasProject, keys: Set<string>, files: { storageKey: string }[]) {
    if (!project.creationScene) return;
    const [missing] = missingKeys(keys, files);
    if (missing) throw new Error(`异形屏项目「${project.title}」缺少媒体文件 ${missing}，请在原项目恢复素材后重新导出`);
}

/** Older archives can omit cloud files. Only reuse them after a fresh access check in this workspace. */
export async function resolveMissingScreenArchiveFiles(project: CanvasProject, files: { storageKey: string }[]) {
    const media = new Map<string, ImportedCanvasMedia>();
    if (!project.creationScene) return media;
    for (const key of missingKeys(canvasArchiveMediaKeys(project), files)) {
        const resourceId = resourceIdFromStorageKey(key);
        if (!resourceId) throw new Error(`异形屏项目「${project.title}」缺少本地媒体 ${key}，请在原项目恢复素材后重新导出`);
        try {
            const resource = await refreshResource(resourceId);
            if (resource.status !== "ready") throw new Error(`资源状态为 ${resource.status}`);
            media.set(key, { storageKey: resourceStorageKey(resource.id), url: resourceFileUrl(resource.id) });
        } catch (error) {
            throw new Error(`异形屏项目「${project.title}」未打包媒体 ${key}，当前账号无法读取。请在原项目重新导出（${error instanceof Error ? error.message : String(error)}）`, { cause: error });
        }
    }
    return media;
}

/** File uploads in ControlNet can be bound directly to a resource, without a source canvas node. */
export function remapScreenResourceBindings(nodes: CanvasNodeData[], connections: CanvasConnection[], media: ReadonlyMap<string, ImportedCanvasMedia>) {
    const sourceNodes = new Map<string, CanvasNodeData>();
    const added: CanvasNodeData[] = [];
    const edges = [...connections];
    const remapped = nodes.map((node) => {
        const spec = node.metadata?.generationSpec;
        if (node.type !== CanvasNodeType.Image || !spec?.referenceBindings.some((b) => b.mediaType === "image" && b.resourceId)) return node;
        const referenceBindings = spec.referenceBindings.map((binding) => {
            if (!binding.resourceId || binding.mediaType !== "image") return binding;
            const file = media.get(resourceStorageKey(binding.resourceId));
            if (!file) throw new Error(`异形屏项目缺少参考图文件：${binding.resourceId}`);
            const resourceId = resourceIdFromStorageKey(file.storageKey);
            if (resourceId) return { ...binding, resourceId };
            // Offline files have an IndexedDB key. A source node lets cloud sync upload it later.
            let source = sourceNodes.get(file.storageKey);
            if (!source) {
                source = createCanvasNode(CanvasNodeType.Image, { x: node.position.x - 380, y: node.position.y + added.length * 260 }, { storageKey: file.storageKey, content: file.url, status: "success" });
                source.title = "导入的参考图";
                sourceNodes.set(file.storageKey, source);
                added.push(source);
            }
            const fromNodeId = source.id;
            if (!edges.some((e) => e.fromNodeId === fromNodeId && e.toNodeId === node.id)) edges.push({ id: `screen-${fromNodeId}-${node.id}`, fromNodeId, toNodeId: node.id });
            const { resourceId: _sourceResource, ...nodeBinding } = binding;
            return { ...nodeBinding, nodeId: source.id };
        });
        return { ...node, metadata: { ...node.metadata, generationSpec: { ...spec, referenceBindings } } };
    });
    return { nodes: [...remapped, ...added], connections: edges };
}
