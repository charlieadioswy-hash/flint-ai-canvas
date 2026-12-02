import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { ComponentProps } from "react";

const dom = new Window({ url: "http://localhost/screen-creation" });
const globals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
    window: dom,
    document: dom.document,
    navigator: dom.navigator,
    HTMLElement: dom.HTMLElement,
    Element: dom.Element,
    Node: dom.Node,
    SVGElement: dom.SVGElement,
    ShadowRoot: dom.ShadowRoot,
    ResizeObserver: dom.ResizeObserver,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    IS_REACT_ACT_ENVIRONMENT: true,
})) {
    globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}

const { act, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ScreenWizardPromptEditor } = await import("../../src/pages/screen-creation/screen-wizard-prompt-editor");
const { Screen3DPromptEditor } = await import("../../src/pages/screen-creation/screen-3d-prompt-editor");

const sourcePrompt = "圆台中央的双人木雕";
const sourceNegative = "空圆台";
const optimizeLabel = "AI 优化并译为英文";
type Prompts = { positive: string; negative: string };
type OptimizationProps = Pick<ComponentProps<typeof ScreenWizardPromptEditor>, "onOptimize" | "optimizationUnavailableReason">;

function Editor(optimization: OptimizationProps) {
    const [prompts, setPrompts] = useState({ positive: sourcePrompt, negative: sourceNegative });
    return <ScreenWizardPromptEditor sourcePrompt={sourcePrompt} prompt={prompts.positive} negativePrompt={prompts.negative} onChange={(positive, negative) => setPrompts({ positive, negative })} {...optimization} />;
}

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
});

afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
});

afterAll(() => {
    dom.happyDOM.abort();
    for (const [key, descriptor] of globals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
    }
});

async function render(onOptimize: OptimizationProps["onOptimize"], optimizationUnavailableReason?: string) {
    await act(async () => root.render(<Editor onOptimize={onOptimize} optimizationUnavailableReason={optimizationUnavailableReason} />));
}

const positive = () => host.querySelector<HTMLTextAreaElement>('[aria-label="发送给模型的正向提示词"]')!;
const negative = () => host.querySelector<HTMLTextAreaElement>('[aria-label="发送给模型的负向提示词"]')!;

async function enterPrompt(input: HTMLTextAreaElement, value: string) {
    await act(async () => {
        Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new dom.Event("input", { bubbles: true }));
    });
    expect(input.value).toBe(value);
}

function findButton(label: string) {
    const button = Array.from(host.querySelectorAll("button")).find((item) => item.textContent?.includes(label));
    expect(button).toBeDefined();
    return button!;
}

test("AI 收到发送框里的完整手改中英文，应用两段优化结果后仍可恢复分步描述", async () => {
    const result = {
        positive: "Two wooden dancers on the circular pedestal, detailed wood grain, warm lighting beneath the arched windows.",
        negative: "empty pedestal, heavy grain, blur",
    };
    const calls: Prompts[] = [];
    await render(async (input) => {
        calls.push(input);
        return result;
    });

    const edited = { positive: `${sourcePrompt}\n\nDetailed wood grain\n拱窗下方 warm lighting`, negative: "空圆台, heavy grain, blur" };
    await enterPrompt(positive(), edited.positive);
    await enterPrompt(negative(), edited.negative);
    await act(async () => findButton(optimizeLabel).click());

    expect(calls).toEqual([edited]);
    expect(positive().value).toBe(result.positive);
    expect(negative().value).toBe(result.negative);

    await act(async () => findButton("恢复分步描述").click());
    expect(positive().value).toBe(sourcePrompt);
    expect(negative().value).toBe(result.negative);
});

test("缺少文本模型时仍可手动编辑并显示原因", async () => {
    const reason = "没有可用的文本模型";
    await render(async () => {
        throw new Error("无文本模型时不应提交优化");
    }, reason);

    expect(findButton(optimizeLabel).disabled).toBe(true);
    expect(host.textContent).toContain(reason);
    await enterPrompt(positive(), "Wooden dancers centered on the pedestal");
    await enterPrompt(negative(), "empty pedestal");
});

test("AI 优化失败保留正向和负向提示词", async () => {
    const failure = "模型返回的提示词格式无效";
    await render(async () => {
        throw new Error(failure);
    });
    await act(async () => findButton(optimizeLabel).click());

    expect(host.querySelector('[role="alert"]')?.textContent).toContain(failure);
    expect(positive().value).toBe(sourcePrompt);
    expect(negative().value).toBe(sourceNegative);
});

test("优化在途修改输入时，结果不能覆盖最新文字", async () => {
    let finishOptimization!: (result: Prompts) => void;
    const pendingOptimization = new Promise<Prompts>((resolve) => {
        finishOptimization = resolve;
    });
    let activeSignal: AbortSignal | undefined;
    await render((_input, signal) => {
        activeSignal = signal;
        return pendingOptimization;
    });
    await act(async () => findButton(optimizeLabel).click());
    expect(activeSignal?.aborted).toBe(false);

    const editedPrompt = `${sourcePrompt}\n后墙增加木雕面板`;
    await enterPrompt(positive(), editedPrompt);
    expect(activeSignal?.aborted).toBe(true);
    await act(async () => finishOptimization({ positive: "Old positive prompt", negative: "Old negative prompt" }));

    expect(positive().value).toBe(editedPrompt);
    expect(negative().value).toBe(sourceNegative);
});

test("3D 构图提示词默认收起，展开后可修改并恢复服务端默认文本", async () => {
    const defaultPrompt = "Build a continuous perspective across the screen faces.";
    const changes: (string | undefined)[] = [];
    function Editor3D() {
        const [value, setValue] = useState<string>();
        return (
            <Screen3DPromptEditor
                value={value}
                defaultPrompt={defaultPrompt}
                onRetry={() => {}}
                onChange={(prompt) => {
                    changes.push(prompt);
                    setValue(prompt);
                }}
            />
        );
    }
    await act(async () => root.render(<Editor3D />));
    const disclosure = host.querySelector("details")!;
    expect(disclosure.open).toBe(false);
    await act(async () => {
        disclosure.open = true;
    });
    const input = host.querySelector("textarea")!;
    expect(input.getAttribute("aria-labelledby")).toBe(disclosure.querySelector("summary")!.id);
    expect(input.value).toBe(defaultPrompt);
    await enterPrompt(input, "");
    expect(changes).toEqual([""]);
    await act(async () => findButton("恢复默认提示词").click());
    expect(changes).toEqual(["", undefined]);
    expect(input.value).toBe(defaultPrompt);
});

test("3D 构图默认提示词读取失败时可主动重试", async () => {
    let loads = 0;
    await act(async () => root.render(<Screen3DPromptEditor error="默认提示词读取失败" onRetry={() => loads++} onChange={() => {}} />));
    const disclosure = host.querySelector("details")!;
    await act(async () => {
        disclosure.open = true;
    });
    expect(loads).toBe(0);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("默认提示词读取失败");
    await act(async () => findButton("重新读取默认提示词").click());
    expect(loads).toBe(1);
});
