import { afterAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import "fake-indexeddb/auto";
import type { CanvasConnection, CanvasNodeData } from "../../src/types/canvas";

const dom = new Window({ url: "https://canvas.example/canvas/test" });
for (const [key, value] of Object.entries({
    window: dom,
    document: dom.document,
    navigator: dom.navigator,
    indexedDB: globalThis.indexedDB,
    localStorage: dom.localStorage,
    HTMLElement: dom.HTMLElement,
    SVGElement: dom.SVGElement,
    Element: dom.Element,
    Node: dom.Node,
    ShadowRoot: dom.ShadowRoot,
    MutationObserver: dom.MutationObserver,
    ResizeObserver: dom.ResizeObserver,
    Event: dom.Event,
    CustomEvent: dom.CustomEvent,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    IS_REACT_ACT_ENVIRONMENT: true,
})) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
Object.defineProperty(dom, "indexedDB", { value: globalThis.indexedDB });
const { act, useRef, useState } = await import("react");
const { flushSync } = await import("react-dom");
const { createRoot } = await import("react-dom/client");
const { App } = await import("antd");
const { CanvasProjectMediaDialogs } = await import("../../src/pages/canvas/canvas-project-media-dialogs");
const { useCanvasMediaTools } = await import("../../src/pages/canvas/use-canvas-media-tools");
const { useCanvasGenerationRetry } = await import("../../src/pages/canvas/use-canvas-generation-retry");
const { attachGeneratedImageLayer, persistCanvasImageLayerSubmission } = await import("../../src/services/canvas-generation-consumer");
const { CANVAS_STORE_KEY, flushCanvasStorePersistence, useCanvasStore, withCanvasStorePersistenceLock } = await import("../../src/stores/canvas/use-canvas-store");
const { localForageStorageForScope } = await import("../../src/lib/localforage-storage");
const { getActiveUserScope } = await import("../../src/lib/user-scope");
const { parseCanvasStorageDocument, rebaseCanvasProjects, serializeCanvasStorageDocument } = await import("../../src/lib/canvas/canvas-storage-revision");
const { apiClient } = await import("../../src/services/api/request");
const { createModelChannel, defaultConfig, encodeChannelModel, useConfigStore } = await import("../../src/stores/use-config-store");
const { defaultImageCapabilityConfig } = await import("../../src/lib/model-capabilities");
const { useUserStore } = await import("../../src/stores/use-user-store");
const { CanvasNodeType } = await import("../../src/types/canvas");

afterAll(() => dom.happyDOM.abort());

test("the dialog and media tools agree on the unchanged image model", async () => {
    const textModel = "default-text-model";
    const imageModel = "default-image-editor";
    const channel = createModelChannel({
        id: "system-fixture",
        scope: "system",
        baseUrl: "https://provider.example",
        apiKey: "fixture",
        models: [textModel, imageModel],
        modelCosts: [
            { model: textModel, capability: "text", protocol: "openai-chat", billingMode: "fixed_request", unitPriceMicrocredits: 1 },
            {
                model: imageModel,
                capability: "image",
                protocol: "openai-images",
                billingMode: "fixed_request",
                unitPriceMicrocredits: 1,
                capabilityConfig: { version: 1, image: { ...defaultImageCapabilityConfig(), references: { ...defaultImageCapabilityConfig().references, maxImages: 4 } } },
            },
        ],
    });
    const config = { ...defaultConfig, channels: [channel], model: encodeChannelModel(channel.id, textModel), textModel: encodeChannelModel(channel.id, textModel), imageModel: encodeChannelModel(channel.id, imageModel) };
    useConfigStore.setState({ config });
    useUserStore.setState((state) => ({ features: { ...state.features, creditsEnabled: false, frontendModelsEnabled: true } }));

    const source: CanvasNodeData = {
        id: "uploaded-image",
        title: "上传图片",
        type: CanvasNodeType.Image,
        position: { x: 0, y: 0 },
        width: 720,
        height: 405,
        metadata: { content: "/uploaded.png", storageKey: "resource:uploaded-image", status: "success" },
    };
    const layer: CanvasNodeData = {
        ...source,
        id: "foreground-layer",
        position: { x: 30, y: 45 },
        metadata: {
            ...source.metadata,
            storageKey: "resource:foreground-layer",
            assetId: "asset-foreground",
            batchRootId: "layer-group",
            imageLayer: { groupId: "layer-group", outputIndex: 1, kind: "transparent" },
            layerExtraction: { groupId: "layer-group", sourceNodeId: source.id, index: 1, phase: "complete" },
        },
    };
    const layerRoot: CanvasNodeData = {
        ...source,
        id: "layer-group",
        metadata: { ...source.metadata, imageLayerGroup: { width: 720, height: 405, layers: [{ nodeId: layer.id, x: 17, y: 8, visible: true }] } },
    };
    const canvasId = useCanvasStore.getState().createProject("图层编辑测试");
    useCanvasStore.getState().updateProject(canvasId, { nodes: [source, layerRoot, layer] });
    await flushCanvasStorePersistence();
    const requests: unknown[] = [];
    let interruptNextSubmission = false;
    const adapter = apiClient.defaults.adapter;
    apiClient.defaults.adapter = async (request) => {
        if (request.method === "post" && request.url === "/tasks") {
            requests.push(JSON.parse(request.data));
            if (interruptNextSubmission) {
                interruptNextSubmission = false;
                throw new Error("Network Error");
            }
        } else if (request.method !== "get" || (request.url !== "/tasks/image-edit-task" && request.url !== "/tasks")) throw new Error(`Unexpected request ${request.method} ${request.url}`);
        return {
            status: 200,
            statusText: "OK",
            headers: {},
            config: request,
            data: {
                code: 0,
                data: request.method === "get" && request.url === "/tasks" ? [] : { id: "image-edit-task", type: "canvas_image", status: "succeeded", resultJson: JSON.stringify({ mode: "image", images: [{ storageKey: "resource:edited-image" }] }) },
            },
        };
    };
    let editing: Promise<void | string> | undefined;
    const consumed: string[] = [];
    const layerConsumption: { nodeId: string; nodes: CanvasNodeData[] }[] = [];
    const noop = () => {};
    function Harness() {
        const [nodes, setNodes] = useState([source, layerRoot, layer]);
        const [connections, setConnections] = useState<CanvasConnection[]>([]);
        const nodesRef = useRef(nodes);
        const connectionsRef = useRef(connections);
        nodesRef.current = nodes;
        connectionsRef.current = connections;
        const generationOptions = {
            projectId: canvasId,
            nodesRef,
            connectionsRef,
            setNodes: (update: CanvasNodeData[] | ((current: CanvasNodeData[]) => CanvasNodeData[])) => {
                const current = nodesRef.current;
                nodesRef.current = typeof update === "function" ? update(current) : update;
                setNodes(nodesRef.current);
            },
            setRunningNodeId: noop,
            persistImageEditSubmission: async () => {
                useCanvasStore.getState().updateProject(canvasId, { nodes: nodesRef.current, connections: connectionsRef.current });
                await flushCanvasStorePersistence();
            },
            startGenerationRequest: () => new AbortController(),
            finishGenerationRequest: noop,
            bindGenerationTask: noop,
            applyGenerationTaskResult: async (nodeId: string, task: { id: string }) => {
                consumed.push(task.id);
                if (nodeId !== source.id) layerConsumption.push({ nodeId, nodes: nodesRef.current });
            },
        };
        const retryLayer = useCanvasGenerationRetry({ ...generationOptions, assets: [], addedSkills: [] });
        const tools = useCanvasMediaTools({
            ...generationOptions,
            selectedNodeIdsRef: useRef(new Set<string>()),
            setConnections,
            setSelectedNodeIds: noop,
            setSelectedConnectionId: noop,
            setDialogNodeId: noop,
            setContextMenu: noop,
            setHoveredNodeId: noop,
            setToolbarNodeId: noop,
            startUploadStatus: () => noop,
        });
        return (
            <>
                <button onClick={() => tools.openImageEditNode(source)}>打开图片编辑</button>
                <button
                    onClick={() => {
                        editing = tools.regenerateImageLayer(layerRoot.id, layer.id, "把前景改为红色", config.imageModel, [
                            { id: source.id, name: "chosen-source.png", type: "image/png", storageKey: source.metadata?.storageKey, dataUrl: "" },
                            { id: layerRoot.id, name: "chosen-composite.png", type: "image/png", storageKey: "resource:layer-group", dataUrl: "" },
                        ]);
                    }}
                >
                    重绘图层
                </button>
                <button
                    onClick={() => {
                        editing = tools.generateImageLayer(layerRoot.id, "生成一朵红花", config.imageModel, []);
                    }}
                >
                    生成新图层
                </button>
                <button
                    onClick={() => {
                        const pending = nodesRef.current.find((item) => item.metadata?.imagePromptEditSource?.newLayer);
                        if (pending) editing = retryLayer(pending);
                    }}
                >
                    恢复新图层
                </button>
                <CanvasProjectMediaDialogs
                    config={config}
                    cropNode={null}
                    annotationNode={null}
                    annotationEditNode={null}
                    regionEditNode={null}
                    imageEditNode={nodes.find((node) => node.id === tools.imageEditNodeId) || null}
                    imageEditMediaVersion={tools.imageEditMediaVersion}
                    layerDecompositionNode={null}
                    textEditNode={null}
                    upscaleNode={null}
                    onCloseCrop={noop}
                    onCloseAnnotation={noop}
                    onCloseAnnotationEdit={noop}
                    onCloseRegionEdit={noop}
                    onCloseUpscale={noop}
                    onCloseImageEdit={tools.closeImageEditNode}
                    onCloseLayerDecomposition={noop}
                    onCloseTextEdit={noop}
                    onCrop={noop}
                    onAnnotate={noop}
                    onAnnotationEdit={noop}
                    onRegionEdit={noop}
                    onUpscale={noop}
                    onImageOperation={(node, payload, version) => {
                        editing = tools.editImageNode(node, payload, version);
                    }}
                    onLayerDecomposition={noop}
                    onDetectText={async () => []}
                    onTextEdit={noop}
                />
            </>
        );
    }

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.replace(/\s+/g, "") === label)!;
    const prompt = "将背景改为黄昏海边";
    try {
        await act(async () =>
            root.render(
                <App>
                    <Harness />
                </App>,
            ),
        );
        await act(async () => button("打开图片编辑").click());
        expect(document.querySelector('[role="dialog"]')?.textContent).toContain(imageModel);
        expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain(textModel);
        expect(requests).toHaveLength(0);
        const field = document.querySelector("textarea")!;
        await act(async () => {
            Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!.call(field, prompt);
            field.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
        });
        const submit = button("开始编辑");
        expect(submit.disabled).toBe(false);
        await act(async () => {
            flushSync(() => submit.click());
            await editing;
        });
        expect(requests, document.body.textContent || undefined).toHaveLength(1);
        expect(requests[0]).toMatchObject({
            type: "canvas_image",
            prompt,
            model: config.imageModel,
            input: { config: { model: imageModel }, metadata: { sourceNodeId: source.id, edit: "text" }, referenceImages: [{ storageKey: source.metadata?.storageKey }] },
        });
        expect(consumed).toEqual(["image-edit-task"]);
        await act(async () => {
            flushSync(() => button("重绘图层").click());
            await editing;
        });
        expect(requests).toHaveLength(2);
        expect(requests[1]).toMatchObject({
            model: config.imageModel,
            input: { metadata: { sourceNodeId: layer.id, edit: "layer-regeneration" }, referenceImages: [{ storageKey: source.metadata?.storageKey }, { storageKey: "resource:layer-group" }] },
        });
        const layerSnapshot = layerConsumption.find((item) => item.nodeId === layer.id)?.nodes;
        expect(layerSnapshot?.filter((item) => item.metadata?.imagePromptEditSource?.nodeId === layer.id).map((item) => item.id)).toEqual([layer.id]);
        expect(layerSnapshot?.find((item) => item.id === layer.id)).toMatchObject({
            position: layer.position,
            width: layer.width,
            height: layer.height,
            metadata: { ...layer.metadata, status: "loading" },
        });
        expect(layerSnapshot?.find((item) => item.id === layerRoot.id)).toEqual(layerRoot);
        interruptNextSubmission = true;
        await act(async () => {
            flushSync(() => button("生成新图层").click());
            await expect(editing).rejects.toThrow("Network Error");
        });
        const firstSubmission = requests[2] as { input: { metadata: { nodeId: string } } };
        const newNodeId = firstSubmission.input.metadata.nodeId;
        useConfigStore.setState({ config: { ...config, imageResolution: "4k", imageParameters: '{"outputFormat":"jpeg"}' } });
        await act(async () => {
            flushSync(() => button("恢复新图层").click());
            await editing;
        });
        expect(requests).toHaveLength(4);
        expect(requests[3]).toEqual(requests[2]);
        expect(requests[2]).toMatchObject({ input: { metadata: { sourceNodeId: newNodeId!, edit: "layer-create" }, referenceImages: [] } });
        const pending = layerConsumption.find((item) => item.nodeId === newNodeId)?.nodes;
        expect(pending?.find((item) => item.id === layerRoot.id)).toEqual(layerRoot);
        const accepted = pending!.map((item) => (item.id === newNodeId ? { ...item, metadata: { ...item.metadata, status: "success" as const, storageKey: "resource:new-layer" } } : item));
        const attachment = { rootId: layerRoot.id, nodeId: newNodeId! as string, width: 720, height: 405 };
        const attached = attachGeneratedImageLayer(accepted, attachment);
        expect(attached.find((item) => item.id === layerRoot.id)?.metadata?.imageLayerGroup?.layers).toEqual([
            { nodeId: layer.id, x: 17, y: 8, visible: true },
            { nodeId: newNodeId!, x: 0, y: 0, visible: true },
        ]);
        expect(attachGeneratedImageLayer(attached, attachment)).toBe(attached);
    } finally {
        apiClient.defaults.adapter = adapter;
        await act(async () => root.unmount());
        host.remove();
    }
});

function nearlyFullLayerGroup() {
    const dimensions = { width: 4096, height: 4096 };
    const layer = (id: string): CanvasNodeData => ({
        id,
        title: id,
        type: CanvasNodeType.Image,
        position: { x: 0, y: 0 },
        ...dimensions,
        metadata: { imageLayer: { groupId: "root", outputIndex: 0, kind: "transparent" } },
    });
    const members = ["a", "b", "c"].map(layer);
    const root: CanvasNodeData = {
        ...layer("root"),
        metadata: { imageLayerGroup: { ...dimensions, layers: members.map(({ id }) => ({ nodeId: id, x: 0, y: 0, visible: true })) } },
    };
    const candidate = (id: string): CanvasNodeData => {
        const node = layer(id);
        return { ...node, metadata: { ...node.metadata, status: "loading", taskClientOperationId: `op:${id}`, imagePromptEditSource: { nodeId: id, newLayer: true } } };
    };
    return { root, members, candidates: [candidate("first"), candidate("second")], dimensions };
}

test("two tabs preparing new layers can dispatch only the persisted last slot", async () => {
    const { root, members, candidates, dimensions } = nearlyFullLayerGroup();
    const projectId = useCanvasStore.getState().createProject("并发新增图层测试");
    useCanvasStore.getState().updateProject(projectId, { nodes: [root, ...members] });
    await flushCanvasStorePersistence();
    const scope = getActiveUserScope();
    const base = parseCanvasStorageDocument(await localForageStorageForScope(scope).getItem(CANVAS_STORE_KEY));
    const baseProject = base.state.projects.find((project) => project.id === projectId)!;
    const dispatched: string[] = [];
    // 两个标签页从同一版本开始，各自在普通保存时合并最新落盘版本。
    const submit = async (candidate: CanvasNodeData) => {
        const operationId = candidate.metadata!.taskClientOperationId!;
        await persistCanvasImageLayerSubmission({ projectId, scope, rootId: root.id, nodeId: candidate.id, operationId, ...dimensions }, () =>
            withCanvasStorePersistenceLock(scope, async (guard) => {
                const storage = localForageStorageForScope(scope, guard);
                const document = parseCanvasStorageDocument(await storage.getItem(CANVAS_STORE_KEY));
                const merged = rebaseCanvasProjects({ document, baseProjects: [baseProject], localProjects: [{ ...baseProject, nodes: [...baseProject.nodes, candidate] }], baseRevision: base.storageRevision });
                await storage.setItem(CANVAS_STORE_KEY, serializeCanvasStorageDocument(merged.document));
            }),
        );
        dispatched.push(candidate.id);
    };
    const results = await Promise.allSettled(candidates.map(submit));
    expect(dispatched).toEqual(["first"]);
    expect(results[1]).toMatchObject({ status: "rejected", reason: { message: "图层组容量不足，请先移除一层后重试" } });
});

test("older pending layers compete for actual capacity only when their images arrive", () => {
    const { root, members, candidates, dimensions } = nearlyFullLayerGroup();
    const ready = (image: CanvasNodeData): CanvasNodeData => ({ ...image, metadata: { ...image.metadata, status: "success", storageKey: `resource:${image.id}` } });
    const [first, second] = candidates;
    const attached = attachGeneratedImageLayer([root, ...members, ready(first), second], { rootId: root.id, nodeId: first.id, ...dimensions });
    expect(attached[0].metadata?.imageLayerGroup?.layers.map(({ nodeId }) => nodeId)).toEqual(["a", "b", "c", "first"]);
    expect(() =>
        attachGeneratedImageLayer(
            attached.map((node) => (node.id === second.id ? ready(node) : node)),
            { rootId: root.id, nodeId: second.id, ...dimensions },
        ),
    ).toThrow("图层组容量不足");
});
