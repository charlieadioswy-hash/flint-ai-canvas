import assert from "node:assert/strict";
import { mock } from "bun:test";
import { Window } from "happy-dom";
const dom = new Window({ url: "http://localhost/" });
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: dom.localStorage });
for (const [key, value] of Object.entries({
    window: dom,
    document: dom.document,
    navigator: dom.navigator,
    HTMLElement: dom.HTMLElement,
    Element: dom.Element,
    Node: dom.Node,
    SVGElement: dom.SVGElement,
    ShadowRoot: dom.ShadowRoot,
    MutationObserver: dom.MutationObserver,
    ResizeObserver: dom.ResizeObserver,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
    cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
    IS_REACT_ACT_ENVIRONMENT: true,
}))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
// 只替换媒体加载，不替换真实版本面板、大图或事件处理。
const loader = await import("../../src/services/canvas-image-loader");
mock.module("@/services/canvas-image-loader", () => ({ ...loader, prepareCanvasImage: async () => {} }));
const { act, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App, ConfigProvider } = await import("antd");
const { CanvasAssetView } = await import("../../src/components/canvas/canvas-asset-view");
const { CanvasMediaVersionModal } = await import("../../src/components/canvas/canvas-media-version-modal");
const { translate } = await import("../../src/i18n");
const { adoptMediaVersion } = await import("../../src/lib/canvas/canvas-media-versions");
const { CanvasNodeType } = await import("../../src/types/canvas");
const image = (width: number, height: number) => "data:image/svg+xml," + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"/>`);
const versions = [image(300, 500), image(600, 300), image(300, 300)].map((content, index) => ({ id: `v${index + 1}`, number: index + 1, createdAt: "2026-11-10T00:00:00Z", source: "upload" as const, media: { content } }));
const node = { id: "node", type: CanvasNodeType.Image, title: "图片", position: { x: 0, y: 0 }, width: 300, height: 500, metadata: { content: versions[2].media.content, currentMediaVersionId: "v3", mediaVersions: versions } };
const host = document.createElement("div");
document.body.append(host);
const root = createRoot(host);
let closeCount = 0,
    adoptCount = 0;
const edited: Array<[string, string]> = [];
try {
    await act(async () =>
        root.render(
            <ConfigProvider theme={{ token: { motion: false } }}>
                <CanvasMediaVersionModal
                    node={node}
                    onClose={() => closeCount++}
                    onAdopt={() => {
                        adoptCount++;
                        return true;
                    }}
                    onDelete={() => true}
                    onExtract={() => {}}
                    onEditImage={(nodeId, versionId) => edited.push([nodeId, versionId])}
                />
            </ConfigProvider>,
        ),
    );
    const thumb = document.querySelector<HTMLButtonElement>('[data-version-id="v1"]')!;
    await act(async () => thumb.click());
    const stage = () => document.querySelector<HTMLImageElement>(".canvas-version-stage img")!;
    assert.equal(stage().src, versions[0].media.content);
    assert.match(stage().className, /object-contain/);
    for (const thumbImage of document.querySelectorAll('[role="option"] img')) assert.match(thumbImage.className, /object-contain/);
    await act(async () => stage().dispatchEvent(new dom.MouseEvent("dblclick", { bubbles: true }) as unknown as Event));
    const enlarged = document.querySelector<HTMLImageElement>(".canvas-image-preview-modal img")!;
    assert.ok(enlarged);
    assert.equal(enlarged.src, versions[0].media.content);
    await act(async () => enlarged.dispatchEvent(new dom.Event("load") as unknown as Event));
    enlarged.parentElement!.getBoundingClientRect = () => new dom.DOMRect(0, 0, 600, 400) as unknown as DOMRect;
    const wheel = new dom.WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -100 });
    Object.assign(wheel, { clientX: 300, clientY: 200 });
    await act(async () => enlarged.dispatchEvent(wheel as unknown as Event));
    assert.ok(Number(enlarged.style.transform.match(/scale\(([^)]+)\)/)![1]) > 1);
    const wrap = document.querySelector<HTMLElement>(".canvas-image-preview-modal")!.closest(".ant-modal-wrap")!;
    await act(async () => wrap.dispatchEvent(new dom.KeyboardEvent("keydown", { bubbles: true, key: "Escape", keyCode: 27 }) as unknown as Event));
    assert.equal(Boolean(document.querySelector(".canvas-image-preview-modal")), false);
    assert.equal(closeCount, 0);
    assert.equal(adoptCount, 0);
    assert.equal(thumb.getAttribute("aria-selected"), "true");
    assert.equal(stage().src, versions[0].media.content);
    await act(async () => document.querySelector<HTMLButtonElement>(".canvas-version-stage button")!.click());
    assert.ok(document.querySelector(".canvas-image-preview-modal"));
    await act(async () => document.querySelector<HTMLButtonElement>(".canvas-image-preview-modal .ant-modal-close")!.click());
    assert.equal(Boolean(document.querySelector(".canvas-image-preview-modal")), false);
    assert.equal(closeCount, 0);
    assert.equal(thumb.getAttribute("aria-selected"), "true");

    const findButton = (text: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === text)!;
    await act(async () => findButton(translate("canvasB.mediaVersion.compareVersions")).click());
    const comparison = document.querySelector<HTMLSelectElement>("select")!;
    assert.equal(comparison.value, "v3");
    await act(async () => {
        comparison.value = "v2";
        comparison.dispatchEvent(new dom.Event("change", { bubbles: true }) as unknown as Event);
    });
    const comparedImages = [...document.querySelectorAll<HTMLImageElement>(".canvas-version-stage img")].map((item) => item.src);
    assert.deepEqual(new Set(comparedImages), new Set([versions[0].media.content, versions[1].media.content]));
    assert.ok(document.querySelector(".canvas-version-stage [role='slider']"));
    await act(async () => findButton(translate("canvasB.mediaVersion.editVersion")).click());
    assert.deepEqual(edited, [["node", "v1"]]);
    assert.equal(closeCount, 1);
    assert.equal(adoptCount, 0);

    const second = { ...node, id: "second", title: "同轮图片", metadata: { content: image(400, 400), assetId: "asset-second" } };
    const third = { ...node, id: "third", title: "锁定图片", metadata: { ...node.metadata, assetId: "asset-third", locked: true } };
    const assetEdits: Array<[string, string | undefined]> = [];
    const { mediaVersions, ...metadata } = node.metadata;
    const assetNode = { ...node, title: "首轮图片", metadata: { ...metadata, mediaVersions, assetId: "asset-first" } };
    const creationTurns = [
        { conversationId: "creation-1", messageId: "message-1", prompt: "首轮提示词", createdAt: "2026-11-10T00:00:00Z", assetIds: ["asset-first", "asset-second"] },
        { conversationId: "creation-1", messageId: "message-2", prompt: "次轮提示词", createdAt: "2026-11-10T00:03:00Z", assetIds: ["asset-third"] },
    ];

    function AssetViewTest() {
        const [nodes, setNodes] = useState<import("../../src/types/canvas").CanvasNodeData[]>([assetNode, second, third]);
        return (
            <CanvasAssetView
                nodes={nodes}
                creationTurns={creationTurns}
                onLocate={() => {}}
                onRename={() => {}}
                onPromoteVersion={(version) => setNodes((current) => current.map((item) => (item.id === version.nodeId && version.mediaVersionId ? adoptMediaVersion(item, version.mediaVersionId) || item : item)))}
                onEditImage={(nodeId, versionId) => assetEdits.push([nodeId, versionId])}
                onDownloadMedia={() => {}}
                onUpload={() => {}}
            />
        );
    }

    await act(async () =>
        root.render(
            <ConfigProvider theme={{ token: { motion: false } }}>
                <App>
                    <AssetViewTest />
                </App>
            </ConfigProvider>,
        ),
    );
    const firstRound = [...document.querySelectorAll("section")].find((section) => section.getAttribute("aria-label") === translate("canvasA.assetView.creationRound", { round: 1 }))!;
    assert.equal(firstRound.querySelectorAll("li").length, 2);
    assert.match(firstRound.textContent!, /首轮提示词/);
    const firstRoundTree = [...document.querySelectorAll("[role='treeitem']")].find((row) => row.textContent?.includes(translate("canvasA.assetView.creationRound", { round: 1 })))!;
    assert.equal(firstRoundTree.getAttribute("aria-expanded"), "true");
    await act(async () => firstRound.querySelector<HTMLButtonElement>("button")!.click());
    await act(async () => findButton("V1").click());
    await act(async () => findButton(translate("canvasB.mediaVersion.compareVersions")).click());
    const assetComparison = document.querySelector<HTMLSelectElement>(".canvas-asset-view select")!;
    await act(async () => {
        assetComparison.value = [...assetComparison.options].find((option) => option.textContent === "V2")!.value;
        assetComparison.dispatchEvent(new dom.Event("change", { bubbles: true }) as unknown as Event);
    });
    const comparedAssets = [...document.querySelectorAll<HTMLImageElement>(".canvas-asset-view > section img")].map((item) => item.src);
    assert.deepEqual(new Set(comparedAssets), new Set([versions[0].media.content, versions[1].media.content]));
    await act(async () => findButton(translate("canvasB.mediaVersion.editVersion")).click());
    assert.deepEqual(assetEdits, [["node", "v1"]]);
    await act(async () => findButton(translate("canvasB.mediaVersion.restoreVersion")).click());
    assert.equal(findButton(translate("canvasB.mediaVersion.restoreVersion")), undefined);
    assert.ok(findButton("V2"));
    assert.ok(findButton("V3"));
    const findTreeRow = (title: string) => [...document.querySelectorAll<HTMLElement>("[role='treeitem']")].find((row) => row.textContent?.includes(title))!;
    await act(async () => findTreeRow("同轮图片").click());
    await act(async () => findButton(translate("canvasB.mediaVersion.editVersion")).click());
    assert.deepEqual(assetEdits, [
        ["node", "v1"],
        ["second", undefined],
    ]);
    await act(async () => findTreeRow("锁定图片").click());
    assert.ok(findButton("V3"));
    assert.equal(findButton(translate("canvasB.mediaVersion.editVersion")), undefined);
    console.log("version preview: passed");
} finally {
    await act(async () => root.unmount());
    host.remove();
    dom.happyDOM.abort();
}
