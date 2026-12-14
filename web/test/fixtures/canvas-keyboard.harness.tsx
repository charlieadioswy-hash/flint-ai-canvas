import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import type { ReactNode } from "react";

const dom = new Window({ url: "http://localhost/" });
for (const key of [
    "document",
    "navigator",
    "HTMLElement",
    "HTMLBodyElement",
    "HTMLHtmlElement",
    "HTMLInputElement",
    "HTMLTextAreaElement",
    "HTMLSelectElement",
    "Element",
    "Node",
    "SVGElement",
    "ShadowRoot",
    "MutationObserver",
    "ResizeObserver",
] as const) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: dom[key] });
}
Object.assign(globalThis, {
    window: dom,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
    cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
    IS_REACT_ACT_ENVIRONMENT: true,
});
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useCanvasKeyboard } = await import("../../src/pages/canvas/use-canvas-keyboard");
type Options = Parameters<typeof useCanvasKeyboard>[0];
let root: ReturnType<typeof createRoot> | null = null;

async function mount(overrides: Partial<Options> = {}, content?: ReactNode) {
    const noop = () => {};
    const options: Options = {
        nodesRef: { current: [] },
        selectedNodeIdsRef: { current: new Set(["video"]) },
        selectedConnectionId: null,
        setSelectedNodeIds: noop,
        setSelectedConnectionId: noop,
        setContextMenu: noop,
        setShortcutRequestNonce: noop,
        setInfoNodeId: mock(noop),
        setCropNodeId: noop,
        setRegionEditNodeId: noop,
        setAnnotationNodeId: noop,
        saveCanvasProject: noop,
        zoomToActualSize: noop,
        fitCanvasContent: noop,
        fitCanvasSelection: noop,
        undoCanvas: noop,
        redoCanvas: noop,
        cancelSelectionBox: noop,
        copySelectedNodes: noop,
        pasteCopiedNodes: () => false,
        restoreCopiedNodesFromText: () => false,
        shouldPreferCopiedNodes: () => false,
        pasteSystemClipboard: () => false,
        deleteNodes: noop,
        deleteConnection: noop,
        deselectCanvas: mock(noop),
        zoomCanvasIn: noop,
        zoomCanvasOut: noop,
        focusMode: false,
        exitFocusMode: mock(noop),
        toggleFocusMode: noop,
        onOpenSearch: noop,
        beginBatchConnection: noop,
        ...overrides,
    };
    function Harness() {
        useCanvasKeyboard(options);
        return (
            <>
                <button data-testid="canvas">画布</button>
                {content}
            </>
        );
    }
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<Harness />));
    return {
        ...options,
        setEnabled: async (enabled: boolean) => {
            options.enabled = enabled;
            await act(async () => root!.render(<Harness />));
        },
    };
}

function overlay(className: string, rendered = true) {
    const element = document.createElement("div");
    element.className = className;
    element.getClientRects = () => (rendered ? [new dom.DOMRect(0, 0, 300, 200)] : []) as unknown as DOMRectList;
    const close = document.createElement("button");
    close.textContent = "关闭";
    element.append(close);
    document.body.append(element);
    return { element, close };
}

async function keyDown(target: Element, key: string, modifiers: ConstructorParameters<typeof dom.KeyboardEvent>[1] = {}) {
    const event = new dom.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...modifiers });
    await act(async () => target.dispatchEvent(event as unknown as Event));
    return event;
}

function escape(target: Element = document.querySelector('[data-testid="canvas"]')!) {
    return keyDown(target, "Escape", { keyCode: 27 });
}

afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    root = null;
    document.body.innerHTML = "";
});
afterAll(() => dom.happyDOM.abort());

test("放大弹窗关闭按钮上的 Esc 交给浮层，保留画布选中及编辑状态", async () => {
    const options = await mount();
    const { element, close } = overlay("ant-modal-wrap");
    const dismiss = mock(() => element.remove());
    element.addEventListener("keydown", dismiss);
    const event = await escape(close);
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(false);
    expect(options.deselectCanvas).not.toHaveBeenCalled();
    expect(options.setInfoNodeId).not.toHaveBeenCalled();
    await escape();
    expect(options.deselectCanvas).toHaveBeenCalledTimes(1);
});

test("没有浮层时 Esc 仍取消画布选择", async () => {
    const options = await mount();
    await escape();
    expect(options.deselectCanvas).toHaveBeenCalledTimes(1);
    expect(options.setInfoNodeId).toHaveBeenCalledWith(null);
});

test("已关闭但未卸载的 modal/dropdown 不阻止画布 Esc", async () => {
    const options = await mount();
    overlay("ant-modal-wrap", false).element.style.display = "none";
    overlay("ant-dropdown", false).element.style.display = "none";
    await escape();
    expect(options.deselectCanvas).toHaveBeenCalledTimes(1);
});

test("visibility、hidden、aria-hidden 与 inert 的残留浮层均不拦截 Esc", async () => {
    const options = await mount();
    overlay("ant-modal-wrap").element.style.visibility = "hidden";
    overlay("ant-popover").element.hidden = true;
    overlay("ant-dropdown").element.setAttribute("aria-hidden", "true");
    const parent = document.createElement("div");
    parent.setAttribute("inert", "");
    document.body.append(parent);
    parent.append(overlay("ant-select-dropdown").element);
    await escape();
    expect(options.deselectCanvas).toHaveBeenCalledTimes(1);
});

test("可见弹出菜单优先处理 Esc；关闭后无选中可退出专注模式", async () => {
    const options = await mount({ focusMode: true, selectedNodeIdsRef: { current: new Set() } });
    const { element } = overlay("ant-popover");
    await escape();
    expect(options.exitFocusMode).not.toHaveBeenCalled();
    expect(options.deselectCanvas).not.toHaveBeenCalled();
    element.style.display = "none";
    element.getClientRects = () => [] as unknown as DOMRectList;
    await escape();
    expect(options.exitFocusMode).toHaveBeenCalledTimes(1);
    expect(options.deselectCanvas).not.toHaveBeenCalled();
});

test("Agent 添加菜单的按键和粘贴不修改画布，关闭后恢复画布快捷键", async () => {
    const { ConfigProvider } = await import("antd");
    const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
    const { AgentChatComposer } = await import("@/components/canvas/canvas-cloud-agent-composer");
    const { canvasThemes } = await import("@/lib/canvas-theme");
    const noop = () => {};
    const deleteNodes = mock(noop);
    const undoCanvas = mock(noop);
    const pasteSystemClipboard = mock(() => false);
    await mount(
        { deleteNodes, undoCanvas, pasteSystemClipboard },
        <ConfigProvider theme={{ token: { motion: false } }}>
            <QueryClientProvider client={new QueryClient()}>
                <aside data-canvas-no-zoom>
                    <AgentChatComposer prompt="" theme={canvasThemes.light} placeholder="描述创作想法" onPromptChange={noop} onSubmit={noop} onAddFiles={noop} addMenu={{ items: [{ key: "connections", label: "管理连接器", onClick: noop }] }} />
                </aside>
            </QueryClientProvider>
        </ConfigProvider>,
    );

    const trigger = document.querySelector<HTMLButtonElement>('button[aria-label="添加与工具"]')!;
    await act(async () => trigger.click());
    await act(async () => dom.happyDOM.waitUntilComplete());
    const focused = document.activeElement!;
    expect(focused.closest('[role="menu"]')).not.toBeNull();
    await keyDown(focused, "Delete");
    await keyDown(focused, "Backspace");
    await keyDown(focused, "z", { metaKey: true });
    const paste = (target: Element) => act(async () => target.dispatchEvent(new dom.ClipboardEvent("paste", { bubbles: true, cancelable: true }) as unknown as Event));
    await paste(focused);
    expect(deleteNodes).not.toHaveBeenCalled();
    expect(undoCanvas).not.toHaveBeenCalled();
    expect(pasteSystemClipboard).not.toHaveBeenCalled();

    await escape(focused);
    expect(document.activeElement).toBe(trigger);
    const canvas = document.querySelector<HTMLButtonElement>('[data-testid="canvas"]')!;
    canvas.focus();
    await keyDown(canvas, "Delete");
    await keyDown(canvas, "z", { metaKey: true });
    await paste(canvas);
    expect(deleteNodes).toHaveBeenCalledWith(new Set(["video"]));
    expect(undoCanvas).toHaveBeenCalledTimes(1);
    expect(pasteSystemClipboard).toHaveBeenCalledTimes(1);
});

test("暂停画布快捷键时，弹窗底部和嵌套弹窗的按键不修改画布，关闭后恢复", async () => {
    const deleteNodes = mock(() => {});
    const undoCanvas = mock(() => {});
    const options = await mount({ deleteNodes, undoCanvas });
    const { close } = overlay("ant-modal-wrap");
    const { close: nestedClose } = overlay("ant-modal-wrap");
    await options.setEnabled(false);
    await keyDown(close, "Delete");
    await keyDown(nestedClose, "Backspace");
    await keyDown(nestedClose, "z", { metaKey: true });
    expect(deleteNodes).not.toHaveBeenCalled();
    expect(undoCanvas).not.toHaveBeenCalled();

    await options.setEnabled(true);
    const canvas = document.querySelector('[data-testid="canvas"]')!;
    await keyDown(canvas, "Delete");
    await keyDown(canvas, "z", { metaKey: true });
    expect(deleteNodes).toHaveBeenCalledWith(new Set(["video"]));
    expect(undoCanvas).toHaveBeenCalledTimes(1);
});

test("画布参考模式保留搜索、缩放、撤销和画布粘贴", async () => {
    const options = await mount({
        onExitReferencePick: mock(() => {}),
        onOpenSearch: mock(() => {}),
        zoomCanvasIn: mock(() => {}),
        zoomCanvasOut: mock(() => {}),
        zoomToActualSize: mock(() => {}),
        undoCanvas: mock(() => {}),
        pasteSystemClipboard: mock(() => true),
    });
    const canvas = document.querySelector('[data-testid="canvas"]')!;
    await act(async () => {
        for (const key of ["f", "=", "-", "0", "z"]) {
            canvas.dispatchEvent(new dom.KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true, cancelable: true }) as unknown as Event);
        }
        canvas.dispatchEvent(new dom.ClipboardEvent("paste", { bubbles: true, cancelable: true }) as unknown as Event);
    });
    expect(options.onOpenSearch).toHaveBeenCalledTimes(1);
    expect(options.zoomCanvasIn).toHaveBeenCalledTimes(1);
    expect(options.zoomCanvasOut).toHaveBeenCalledTimes(1);
    expect(options.zoomToActualSize).toHaveBeenCalledTimes(1);
    expect(options.undoCanvas).toHaveBeenCalledTimes(1);
    expect(options.pasteSystemClipboard).toHaveBeenCalledTimes(1);
    expect(options.onExitReferencePick).not.toHaveBeenCalled();
});

test("画布参考模式沿用输入框和控件的快捷键焦点规则，Esc 优先交给浮层", async () => {
    const options = await mount({ onExitReferencePick: mock(() => {}), deleteNodes: mock(() => {}), pasteSystemClipboard: mock(() => true) });
    const input = document.createElement("input");
    const control = document.createElement("button");
    control.setAttribute("data-canvas-no-zoom", "");
    document.body.append(input, control);
    await act(async () => {
        for (const target of [input, control]) {
            target.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true }) as unknown as Event);
        }
        input.dispatchEvent(new dom.ClipboardEvent("paste", { bubbles: true, cancelable: true }) as unknown as Event);
    });
    expect(options.deleteNodes).not.toHaveBeenCalled();
    expect(options.pasteSystemClipboard).not.toHaveBeenCalled();

    const { element, close } = overlay("ant-modal-wrap");
    await escape(close);
    expect(options.onExitReferencePick).not.toHaveBeenCalled();
    element.remove();
    const exitEvent = await escape(control);
    expect(exitEvent.defaultPrevented).toBe(true);
    expect(options.onExitReferencePick).toHaveBeenCalledTimes(1);
    expect(options.deselectCanvas).not.toHaveBeenCalled();
});
