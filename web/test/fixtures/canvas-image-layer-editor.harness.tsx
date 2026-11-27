import { afterAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { CanvasConnection, CanvasImageLayer, CanvasNodeData } from "../../src/types/canvas";
import type { ReferenceImage } from "../../src/types/image";

const dom = new Window({ url: "http://localhost/" });
for (const [key, value] of Object.entries({
    window: dom,
    document: dom.document,
    navigator: dom.navigator,
    localStorage: dom.localStorage,
    HTMLElement: dom.HTMLElement,
    HTMLBodyElement: dom.HTMLBodyElement,
    HTMLHtmlElement: dom.HTMLHtmlElement,
    SVGElement: dom.SVGElement,
    Element: dom.Element,
    Node: dom.Node,
    ShadowRoot: dom.ShadowRoot,
    Event: dom.Event,
    MouseEvent: dom.MouseEvent,
    KeyboardEvent: dom.KeyboardEvent,
    PointerEvent: dom.PointerEvent,
    ResizeObserver: dom.ResizeObserver,
    MutationObserver: dom.MutationObserver,
    requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
    cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
    getComputedStyle: dom.getComputedStyle.bind(dom),
    IS_REACT_ACT_ENVIRONMENT: true,
})) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
const { act, useRef, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App, ConfigProvider } = await import("antd");
const { CanvasNode } = await import("../../src/components/canvas/canvas-node");
const { CanvasImageLayerEditorDialog } = await import("../../src/components/canvas/canvas-image-layer-editor-dialog");
const { useCanvasImageLayerEditor } = await import("../../src/pages/canvas/use-canvas-image-layer-editor");
const { createModelChannel, defaultConfig, encodeChannelModel } = await import("../../src/stores/use-config-store");
const { defaultImageCapabilityConfig } = await import("../../src/lib/model-capabilities");
const { removeCanvasNodes } = await import("../../src/lib/canvas/canvas-project-domain");
const { CanvasNodeType } = await import("../../src/types/canvas");

afterAll(() => dom.happyDOM.abort());

test("an image layer group edits geometry and layer membership, and configures generation references", async () => {
    const image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/X2cAAAAASUVORK5CYII=";
    const imageCapability = defaultImageCapabilityConfig();
    imageCapability.references.maxImages = 2;
    const channel = createModelChannel({
        id: "layer-fixture",
        scope: "system",
        models: ["image-editor"],
        modelCosts: [{ model: "image-editor", capability: "image", protocol: "openai-images", billingMode: "fixed_request", unitPriceMicrocredits: 1, capabilityConfig: { version: 1, image: imageCapability } }],
    });
    const imageModel = encodeChannelModel(channel.id, "image-editor");
    const config = { ...defaultConfig, channels: [channel], imageModel };
    const refImage: ReferenceImage = { id: "reference", name: "参考素材", type: "image/png", dataUrl: image };
    const makeNode = (id: string, title: string, metadata: CanvasNodeData["metadata"] = {}): CanvasNodeData => ({
        id,
        title,
        type: CanvasNodeType.Image,
        position: { x: 0, y: 0 },
        width: 400,
        height: 200,
        metadata: { content: image, status: "success", ...metadata },
    });
    const layers: CanvasImageLayer[] = [
        { nodeId: "base", x: 0, y: 0, visible: true },
        { nodeId: "subject", x: 0, y: 0, visible: true },
    ];
    const batchCount = 2;
    const group = makeNode("group", "已拆分图片", { isBatchRoot: true, batchChildIds: layers.map((layer) => layer.nodeId), imageLayerGroup: { width: 400, height: 200, layers, compositeStatus: "ready" } });
    const plain = makeNode("plain", "普通批次", { isBatchRoot: true, batchChildIds: ["plain-first", "plain-second"], primaryImageId: "plain-first" });
    const base = makeNode("base", "背景", { batchRootId: group.id, imageLayer: { groupId: group.id, outputIndex: 0, kind: "base" } });
    const subject = makeNode("subject", "主体", { prompt: "重画主体", batchRootId: group.id, imageLayer: { groupId: group.id, outputIndex: 1, kind: "transparent" } });
    const noop = () => {};
    const toggles: string[] = [];
    const fullPreviews: string[] = [];
    let saveAttempts = 0;
    let assetPickerOpens = 0;
    const regenerated: { nodeId: string; prompt: string; model: string; references: ReferenceImage[] }[] = [];
    const generated: { prompt: string; model: string; references: ReferenceImage[] }[] = [];
    let currentLayers: CanvasImageLayer[] | undefined;

    function Harness() {
        const [nodes, setNodes] = useState([group, plain, base, subject]);
        const [, setConnections] = useState<CanvasConnection[]>([]);
        const nodesRef = useRef(nodes);
        nodesRef.current = nodes;
        const editor = useCanvasImageLayerEditor(
            nodes,
            nodesRef,
            setNodes,
            async () => {
                saveAttempts++;
                if (saveAttempts === 1) throw new Error("暂时无法保存画布");
            },
            async (_rootId, nodeId, prompt, model, references) => {
                regenerated.push({ nodeId, prompt, model, references: references ?? [] });
            },
            {
                projectId: "test-project",
                setConnections,
                deleteNodes: (ids) => setNodes((current) => removeCanvasNodes(current, ids).nodes),
                generate: async (_rootId, prompt, model, references) => {
                    generated.push({ prompt, model, references });
                    return "generated-layer";
                },
            },
        );
        currentLayers = nodes.find((node) => node.id === group.id)?.metadata?.imageLayerGroup?.layers;
        return (
            <>
                {nodes
                    .filter((node) => node.metadata?.isBatchRoot)
                    .map((node) => (
                        <CanvasNode
                            key={node.id}
                            data={node}
                            scale={1}
                            isSelected={false}
                            isRelated={false}
                            isFocusRelated={false}
                            isConnectionTarget={false}
                            showImageInfo={false}
                            batchCount={batchCount}
                            onMouseDown={noop}
                            onHoverStart={noop}
                            onHoverEnd={noop}
                            onConnectStart={noop}
                            onResize={noop}
                            onContentChange={noop}
                            onContextMenu={noop}
                            onToggleBatch={(id) => toggles.push(id)}
                            onViewImage={(target) => {
                                if (target.metadata?.imageLayerGroup) editor.open(target);
                                else fullPreviews.push(target.id);
                            }}
                        />
                    ))}
                {editor.props ? <CanvasImageLayerEditorDialog {...editor.props} config={config} onAddAsset={() => assetPickerOpens++} onPickReference={(onSelect) => onSelect(refImage)} /> : null}
            </>
        );
    }
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const click = async (text: string) => {
        const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find((element) => element.textContent?.replace(/\s+/g, "") === text)!;
        expect(button).toBeDefined();
        await act(async () => button.click());
    };
    const clickLabel = async (label: string) => {
        const button = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
        expect(button).not.toBeNull();
        await act(async () => button.click());
    };
    const doubleClickBatch = async (nodeId: string) => {
        const target = document.querySelector(`[data-node-id="${nodeId}"] [class~="group/batch"]`)!;
        expect(target).not.toBeNull();
        await act(async () => target.dispatchEvent(new dom.MouseEvent("dblclick", { bubbles: true, cancelable: true }) as unknown as Event));
    };
    try {
        await act(async () =>
            root.render(
                <ConfigProvider theme={{ token: { motion: false } }}>
                    <App>
                        <Harness />
                    </App>
                </ConfigProvider>,
            ),
        );
        await doubleClickBatch(plain.id);
        expect(toggles).toEqual([plain.id]);
        expect(document.querySelector('[role="dialog"]')).toBeNull();
        await doubleClickBatch(group.id);
        expect(toggles).toEqual([plain.id]);
        expect(fullPreviews).toEqual([]);
        expect(document.querySelector('[role="dialog"]')?.textContent).toContain("编辑图层");
        await clickLabel("图层");
        await click("背景");
        const move = document.querySelector<HTMLButtonElement>('button[aria-label="移动背景"]')!;
        const stage = document.querySelector<HTMLElement>('[aria-label="图层合成预览"]')!;
        expect(move).not.toBeNull();
        expect(document.querySelector('[role="slider"]')).toBeNull();
        expect([...stage.querySelectorAll('button[aria-label^="从"]')].map((handle) => handle.getAttribute("aria-label")).sort()).toEqual(["从左上角缩放", "从右上角缩放", "从左下角缩放", "从右下角缩放"].sort());
        const corner = stage.querySelector<HTMLButtonElement>('button[aria-label="从左上角缩放"]')!;
        const previewScale = () => parseFloat(stage.querySelector<HTMLDivElement>("img")!.parentElement!.style.width);
        const resizeWithKey = async (key: string, shiftKey = false) => {
            await act(async () => corner.dispatchEvent(new dom.KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }) as unknown as Event));
        };
        const initialWidth = previewScale();
        await resizeWithKey("ArrowRight");
        const keyboardStep = previewScale() - initialWidth;
        expect(keyboardStep).toBeGreaterThan(0);
        await resizeWithKey("ArrowLeft");
        expect(previewScale()).toBeCloseTo(initialWidth);
        await resizeWithKey("ArrowUp", true);
        expect(previewScale() - initialWidth).toBeGreaterThan(keyboardStep);
        await resizeWithKey("ArrowDown", true);
        expect(previewScale()).toBeCloseTo(initialWidth);

        // happy-dom does not calculate layout. Return the artwork's native dimensions so one pointer pixel maps to one source pixel.
        stage.getBoundingClientRect = () => new dom.DOMRect(0, 0, 400, 200) as unknown as DOMRect;
        for (const [type, clientX, clientY] of [
            ["pointerdown", 0, 0],
            ["pointermove", 40, 20],
            ["pointerup", 40, 20],
        ] as const) {
            await act(async () => corner.dispatchEvent(new dom.PointerEvent(type, { pointerId: 1, isPrimary: true, button: 0, clientX, clientY, bubbles: true, cancelable: true }) as unknown as Event));
        }
        expect(previewScale()).toBeCloseTo(90);
        expect(currentLayers).toEqual(layers);
        expect(saveAttempts).toBe(0);
        await click("应用变换");
        expect(document.querySelector('[role="dialog"]')?.textContent).toContain("暂时无法保存画布");
        expect(saveAttempts).toBe(1);
        await click("应用变换");
        expect(document.querySelector('[role="dialog"]')).toBeNull();
        expect(currentLayers?.[0].nodeId).toBe("base");
        expect(currentLayers?.[0].scale).toBeCloseTo(0.9);
        expect(currentLayers?.[0].x).toBeCloseTo(40);
        expect(currentLayers?.[0].y).toBeCloseTo(20);
        expect(currentLayers?.[1]).toEqual(layers[1]);
        expect(saveAttempts).toBe(2);

        await doubleClickBatch(group.id);
        await clickLabel("图层");
        const orderedLayers = () => [...document.querySelectorAll<HTMLElement>("[data-layer-id]")].map((row) => row.dataset.layerId);
        expect(orderedLayers()).toEqual([subject.id, base.id]);
        const backgroundHandle = document.querySelector<HTMLButtonElement>('button[aria-label="拖动背景排序"]')!;
        await act(async () => backgroundHandle.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }) as unknown as Event));
        expect(orderedLayers()).toEqual([base.id, subject.id]);
        expect(currentLayers?.map((layer) => layer.nodeId)).toEqual([subject.id, base.id]);
        await clickLabel("移除背景");
        expect(currentLayers?.map((layer) => layer.nodeId)).toEqual([subject.id]);
        if (document.querySelector('[aria-label="图层"]')?.getAttribute("aria-expanded") === "true") await clickLabel("图层");

        expect(document.querySelector('button[aria-label="移除参考图 主体"]')).not.toBeNull();
        await click("重生成此图层");
        expect(regenerated[0]).toMatchObject({ nodeId: subject.id, prompt: "重画主体", model: imageModel, references: [{ id: subject.id }] });
        await clickLabel("移除参考图 主体");
        await clickLabel("添加参考图");
        await click("重生成此图层");
        expect(regenerated[1]?.references).toEqual([refImage]);

        await clickLabel("图层");
        await clickLabel("移除主体");
        expect(currentLayers).toEqual([]);
        if (document.querySelector('[aria-label="图层"]')?.getAttribute("aria-expanded") === "false") await clickLabel("图层");
        await click("添加图层");
        await click("选择已有图片");
        expect(assetPickerOpens).toBe(1);
        await clickLabel("图层");
        await click("添加图层");
        await click("AI生成图层");
        const promptArea = document.querySelector<HTMLTextAreaElement>('textarea[placeholder="描述要生成的图层"]')!;
        expect(promptArea).not.toBeNull();
        await act(async () => {
            Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!.call(promptArea, "生成一只猫");
            promptArea.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
        });
        await clickLabel("添加参考图");
        await click("生成并添加");
        expect(generated).toEqual([{ prompt: "生成一只猫", model: imageModel, references: [refImage] }]);
    } finally {
        await act(async () => root.unmount());
        host.remove();
    }
});
