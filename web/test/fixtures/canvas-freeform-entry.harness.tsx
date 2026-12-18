import { afterAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
// React DOM 在首次加载时探测事件支持，使用独立 DOM 覆盖真实的键盘事件。
const dom = new Window({ url: "http://localhost/canvas" });
Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    HTMLElement: dom.HTMLElement,
    HTMLTextAreaElement: dom.HTMLTextAreaElement,
    Element: dom.Element,
    Node: dom.Node,
    SVGElement: dom.SVGElement,
    Event: dom.Event,
    ShadowRoot: dom.ShadowRoot,
    ResizeObserver: dom.ResizeObserver,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    IS_REACT_ACT_ENVIRONMENT: true,
});
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { CanvasFreeformEmptyState } = await import("../../src/components/canvas/canvas-short-drama-entry");
afterAll(() => dom.happyDOM.abort());
async function fixture() {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    return { host, render: (element: React.ReactElement) => act(async () => root.render(element)), dispose: () => act(async () => root.unmount()) };
}
test("空画布指令按画布隔离，切回后可提交；快捷入口直接创建对应节点", async () => {
    const f = await fixture();
    const calls: string[] = [];
    const render = (key: string) =>
        f.render(
            <CanvasFreeformEmptyState
                key={key}
                draftKey={key}
                commands={["image", "video", "text"].map((id) => ({ id, label: id, section: "node", icon: null, onClick: () => calls.push(id) }))}
                onOpenAgent={() => calls.push("agent")}
                onSubmitPrompt={(text) => calls.push(text)}
                onUpload={() => calls.push("import")}
            />,
        );
    const input = () => f.host.querySelector<HTMLTextAreaElement>("textarea")!;
    try {
        await render("one");
        await act(async () => {
            Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!.call(input(), "  展厅海报  ");
            input().dispatchEvent(new dom.Event("input", { bubbles: true }));
        });
        await render("two");
        expect(input().value).toBe("");
        await render("one");
        expect(input().value.trim()).toBe("展厅海报");
        await act(async () => input().dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Enter", bubbles: true, shiftKey: true })));
        expect(calls).toEqual([]);
        await act(async () => input().dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
        expect(input().value).toBe("");
        for (const b of [...f.host.querySelectorAll<HTMLButtonElement>(".canvas-start-links button")].slice(0, 4)) await act(async () => b.click());
        expect(calls).toEqual(["展厅海报", "image", "video", "text", "import"]);
    } finally {
        await f.dispose();
    }
});
