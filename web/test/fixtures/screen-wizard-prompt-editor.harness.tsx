import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { ComponentProps } from "react";
import type { ScreenProjectStep, ScreenRefinementRun } from "../../src/lib/canvas/irregular-screen-workflow";

const dom = new Window({ url: "http://localhost/screen-creation" });
const globals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
    window: dom,
    document: dom.document,
    navigator: dom.navigator,
    HTMLAnchorElement: dom.HTMLAnchorElement,
    HTMLElement: dom.HTMLElement,
    Element: dom.Element,
    Node: dom.Node,
    HTMLBodyElement: dom.HTMLBodyElement,
    HTMLHtmlElement: dom.HTMLHtmlElement,
    SVGElement: dom.SVGElement,
    ShadowRoot: dom.ShadowRoot,
    CustomEvent: dom.CustomEvent,
    ResizeObserver: dom.ResizeObserver,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    IS_REACT_ACT_ENVIRONMENT: true,
})) {
    globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}

const { act, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { ScreenCreationWorkspace } = await import("../../src/pages/screen-creation/screen-creation-workspace");
const { ScreenWizardPromptEditor } = await import("../../src/pages/screen-creation/screen-wizard-prompt-editor");
const { WizardText } = await import("../../src/pages/screen-creation/screen-creation-inputs");
const { ScreenWizard } = await import("../../src/pages/screen-creation/screen-wizard");
const { ScreenRefinementReview, ScreenRefinementSession } = await import("../../src/pages/screen-creation/screen-refinement-review");
const { emptyScreenWizardFields } = await import("../../src/lib/canvas/irregular-screen-fields");
const { screenDefaultSettings } = await import("../../src/lib/canvas/irregular-screen-model");
const { createModelChannel, defaultConfig, normalizeConfigSnapshot } = await import("../../src/stores/use-config-store");

const sourcePrompt = "圆台中央的双人木雕";
const sourceNegative = "空圆台";
const optimizeLabel = "AI 优化提示词";
type Prompts = { positive: string; negative: string };
type OptimizationProps = Pick<ComponentProps<typeof ScreenWizardPromptEditor>, "onOptimize" | "optimizationUnavailableReason">;

function Editor(optimization: OptimizationProps) {
    const [prompts, setPrompts] = useState({ positive: sourcePrompt, negative: sourceNegative });
    return (
        <ScreenWizardPromptEditor
            restorePrompt={prompts.positive !== sourcePrompt ? sourcePrompt : undefined}
            prompt={prompts.positive}
            negativePrompt={prompts.negative}
            onChange={(positive, negative) => setPrompts({ positive, negative })}
            {...optimization}
        />
    );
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

const positive = () => host.querySelector<HTMLTextAreaElement>('[aria-label="正向提示词"]')!;
const negative = () => host.querySelector<HTMLTextAreaElement>('[aria-label="负向提示词"]')!;

async function enterPrompt(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
    await act(async () => {
        const prototype = input.tagName === "TEXTAREA" ? dom.HTMLTextAreaElement.prototype : dom.HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new dom.Event("input", { bubbles: true }));
    });
    expect(input.value).toBe(value);
}

function findButton(label: string) {
    const button = Array.from(host.querySelectorAll("button")).find((item) => item.textContent?.includes(label));
    expect(button).toBeDefined();
    return button!;
}

const noop = () => {};
const wizardProps: Omit<ComponentProps<typeof ScreenWizard>, "step" | "fields" | "onChange"> = {
    controls: {
        config: defaultConfig,
        model: "",
        setModel: noop,
        size: "",
        setSize: noop,
        mask: null,
        clearMask: noop,
        maskMode: "alpha",
        prompt: "",
        advanced: screenDefaultSettings(defaultConfig, ""),
        setAdvanced: noop,
        results: [],
        selectedResultId: "",
        setSelectedResultId: noop,
        busy: false,
        uploading: false,
        loading: false,
        canGenerate: false,
        generate: noop,
        openCanvas: noop,
        downloadResult: noop,
    },
    onUploadUV: noop,
    onUploadDisplayMask: noop,
    onClearDisplayMask: noop,
    onUploadSubject: noop,
    onUploadStyleReference: noop,
    onClearStyleReference: noop,
    onClearSubject: noop,
    onDeliveryWidthChange: noop,
};

test.each([false, true])("首次可手写精修提示词并切换画面调整，AI 建议不会覆盖输入（仅蒙版 %s）", async (maskOnly) => {
    const submissions: unknown[] = [];
    await act(async () =>
        root.render(
            <ScreenRefinementReview
                config={defaultConfig}
                models={["image"]}
                textModels={["vision"]}
                maskOnly={maskOnly}
                busy={false}
                onStart={() => submissions.push("AI")}
                onResume={() => {}}
                onSubmitPrompt={(prompt, selection) => submissions.push({ prompt, ...selection })}
            />,
        ),
    );
    expect(findButton("提交精修").disabled).toBe(true);
    const prompt = "把熊猫移到前景，矫正地面透视";
    await enterPrompt(host.querySelector("textarea")!, prompt);
    expect(findButton("生成精修提示词").disabled).toBe(true);
    expect(host.textContent).toContain("已有手写提示词，AI 建议已停用");
    expect(findButton("提交精修").disabled).toBe(false);
    await enterPrompt(host.querySelector("textarea")!, "");
    expect(findButton("生成精修提示词").disabled).toBe(false);
    expect(host.textContent).not.toContain("已有手写提示词");
    await enterPrompt(host.querySelector("textarea")!, prompt);
    await act(async () => host.querySelector<HTMLInputElement>('input[value="composition"]')!.click());
    expect(host.textContent).toContain(maskOnly ? "屏内装饰框可以移除" : "保留屏幕边框");
    if (maskOnly) expect(host.textContent).not.toContain("折缝");
    expect(host.querySelector("textarea")!.value).toBe(prompt);
    await act(async () => findButton("提交精修").click());
    expect(submissions).toEqual([{ prompt, imageModel: "image", textModel: "vision", editMode: "composition" }]);
    const base = { storageKey: "resource:base", width: 1280, height: 720 };
    const rawImage = { storageKey: "resource:raw", width: 1824, height: 1024 };
    const vision = createModelChannel({
        id: "review",
        scope: "system",
        name: "视觉",
        models: ["vision", "alternate"],
        modelCosts: [
            { model: "vision", capability: "text", displayName: "原评估模型", billingMode: "per_request", unitPriceMicrocredits: 10000 },
            { model: "alternate", capability: "text", displayName: "新评估模型", billingMode: "per_request", unitPriceMicrocredits: 10000 },
        ],
    });
    const config = normalizeConfigSnapshot({ config: { ...defaultConfig, channels: [vision] } }).config;
    const textModels = ["review::vision", "review::alternate"];
    await act(async () =>
        root.render(
            <ScreenRefinementReview
                config={config}
                models={[]}
                textModels={textModels}
                retryTextModels={textModels}
                run={{ id: "failed", imageModel: "image", textModel: textModels[0], base, status: "failed", rounds: [{ round: 1, editPrompt: prompt, rawImage, outcome: "rejected" }] }}
                busy={false}
                onStart={() => submissions.push("AI")}
                onResume={() => {}}
                onSubmitPrompt={() => submissions.push("image")}
                onRetryRegistration={(textModel) => submissions.push(textModel)}
            />,
        ),
    );
    expect(host.textContent).not.toContain("已校对 1 轮");
    expect(host.textContent).toContain("评估模型校对，可能消耗积分");
    expect(findButton("提交精修").disabled).toBe(true);
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="评估文本模型"]')!.click());
    const alternate = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="listbox"] button')).find((option) => option.textContent?.includes("新评估模型"));
    expect(alternate?.getAttribute("role")).toBe("option");
    await act(async () => alternate!.click());
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(host.textContent).toContain("新评估模型");
    await act(async () => findButton("重试上次对位与校对").click());
    expect(submissions.slice(1)).toEqual([textModels[1]]);
});

test("自由精修不带入旧提示词，按图片版本隔离草稿", async () => {
    const run: ScreenRefinementRun = {
        id: "plan",
        base: { storageKey: "resource:base", width: 1280, height: 720 },
        imageModel: "image",
        textModel: "vision",
        rounds: [],
        status: "awaiting-prompt",
        plan: { summary: "背景可加入暖光", editPrompt: "Increase warmth in the background." },
    };
    const renderEdit = (draftKey: string) =>
        act(async () =>
            root.render(
                <ScreenRefinementSession>
                    <ScreenRefinementReview config={defaultConfig} free draftKey={draftKey} models={["image"]} textModels={[]} run={run} busy={false} onStart={() => {}} onResume={() => {}} onSubmitPrompt={() => {}} />
                </ScreenRefinementSession>,
            ),
        );
    const editor = () => host.querySelector("textarea")!;
    await renderEdit("v1");
    expect(editor().value).toBe("");
    await enterPrompt(editor(), "新的指令");
    await renderEdit("v2");
    expect(editor().value).toBe("");
    await renderEdit("v1");
    expect(editor().value).toBe("新的指令");
});

test("同一底图只生成一次精修提示词，每次提交后继续编辑上次提示词", async () => {
    const starts: { imageModel: string; textModel: string }[] = [];
    const submissions: { prompt: string; imageModel: string; textModel: string }[] = [];
    const run: ScreenRefinementRun = {
        id: "plan",
        base: { storageKey: "resource:base", width: 1280, height: 720 },
        imageModel: "image",
        textModel: "vision",
        rounds: [],
        status: "awaiting-prompt",
        plan: { summary: "背景可加入暖光", editPrompt: "Increase warmth in the background." },
    };
    const renderRefinement = (checkpoint?: ScreenRefinementRun, busy = false, models = [run.imageModel]) =>
        act(async () =>
            root.render(
                <ScreenRefinementReview
                    config={defaultConfig}
                    models={models}
                    textModels={[run.textModel]}
                    run={checkpoint}
                    busy={busy}
                    onStart={(selection) => starts.push(selection)}
                    onResume={() => {}}
                    onSubmitPrompt={(prompt, selection) => submissions.push({ prompt, ...selection })}
                />,
            ),
        );
    await renderRefinement();
    await act(async () => findButton("生成精修提示词").click());
    expect(starts).toEqual([{ imageModel: "image", textModel: "vision", editMode: "detail" }]);
    expect(submissions).toEqual([]);

    await renderRefinement(run);
    expect(host.textContent).toContain("背景可加入暖光");
    const editor = host.querySelector("textarea")!;
    expect(editor.value).toBe(run.plan!.editPrompt);
    await enterPrompt(editor, " \n ");
    expect(findButton("提交精修").disabled).toBe(true);

    const edited = "Use softer amber light on the rear wall.";
    await enterPrompt(editor, edited);
    await renderRefinement({ ...run }, true);
    expect(findButton("提交精修").disabled).toBe(true);
    expect(editor.readOnly).toBe(true);
    await renderRefinement({ ...run }, false, []);
    expect(findButton("提交精修").disabled).toBe(true);
    await renderRefinement({ ...run });
    expect(editor.value).toBe(edited);
    expect(submissions).toEqual([]);
    await act(async () => findButton("提交精修").click());
    expect(submissions).toEqual([{ prompt: edited, imageModel: "image", textModel: "vision", editMode: "detail" }]);

    const submitted = { ...run, plan: undefined, rounds: [{ round: 1, editPrompt: edited }] };
    await renderRefinement({ ...submitted, status: "running" }, true);
    expect(editor.value).toBe(edited);
    expect(editor.readOnly).toBe(true);
    expect(host.textContent).not.toContain("提交精修");

    await renderRefinement({ ...submitted, status: "complete", rounds: [{ ...submitted.rounds[0], outcome: "accepted" }] }, false, ["replacement"]);
    expect(editor.value).toBe(edited);
    expect(editor.readOnly).toBe(false);
    expect([...host.querySelectorAll("button")].some((button) => button.textContent?.includes("生成精修提示词"))).toBe(false);
    const next = "Keep the amber light and soften the reflection on the floor.";
    await enterPrompt(editor, next);
    await act(async () => findButton("提交精修").click());
    expect(submissions).toEqual([
        { prompt: edited, imageModel: "image", textModel: "vision", editMode: "detail" },
        { prompt: next, imageModel: "replacement", textModel: "vision", editMode: "detail" },
    ]);
    expect(starts).toHaveLength(1);
});

test("精修手稿和模式在交付往返时保留，按草稿及底图隔离，新的精修记录优先", async () => {
    const submissions: unknown[] = [];
    const run: ScreenRefinementRun = {
        id: "plan",
        base: { storageKey: "resource:base", width: 1280, height: 720 },
        imageModel: "image",
        textModel: "vision",
        rounds: [],
        status: "awaiting-prompt",
        plan: { summary: "暖光", editPrompt: "增加暖光" },
    };
    function Studio({ activeDraft, checkpoint }: { activeDraft: string; checkpoint: ScreenRefinementRun }) {
        const [step, goStep] = useState<ScreenProjectStep>(5);
        const [selected, select] = useState("base");
        return (
            <MemoryRouter>
                <ScreenCreationWorkspace
                    {...wizardProps.controls}
                    step={step}
                    goStep={goStep}
                    activeDraft={activeDraft}
                    drafts={[{ id: activeDraft, label: activeDraft }]}
                    switchDraft={noop}
                    completedSteps={[1, 2, 3, 4]}
                    fields={emptyScreenWizardFields()}
                    onFieldsChange={noop}
                    originalUV={null}
                    subject={null}
                    uploadUV={async () => {}}
                    uploadSubject={async () => {}}
                    uploadDisplayMask={async () => {}}
                    uploadStyleReference={async () => {}}
                    clearStyleReference={noop}
                    clearSubject={noop}
                    clearDisplayMask={noop}
                    deliveryWidth={1280}
                    setDeliveryWidth={noop}
                    advance={noop}
                    openHistory={noop}
                    editVersion={noop}
                    loadFailed={false}
                    exportSelected={async () => {}}
                    openVersionInCanvas={async () => {}}
                    selectedResultId={selected}
                    setSelectedResultId={select}
                    results={["other", "base"].map((id) => ({ id, url: "blob:" + id }))}
                    refinement={{
                        config: defaultConfig,
                        models: ["image"],
                        textModels: ["vision"],
                        onResume: noop,
                        onStart: () => submissions.push("AI"),
                        onSubmitPrompt: (prompt, selection) => submissions.push({ prompt, ...selection }),
                        run: { ...checkpoint, base: { ...checkpoint.base, storageKey: "resource:" + selected } },
                    }}
                />
            </MemoryRouter>
        );
    }
    const show = (activeDraft: string, checkpoint = run) =>
        act(async () =>
            root.render(
                <ScreenRefinementSession>
                    <Studio key={activeDraft} activeDraft={activeDraft} checkpoint={checkpoint} />
                </ScreenRefinementSession>,
            ),
        );
    const click = (button: string) => act(async () => findButton(button).click());
    const editor = () => host.querySelector<HTMLTextAreaElement>('[aria-label="AI 精修"] textarea')!;
    const composition = () => host.querySelector<HTMLInputElement>('input[value="composition"]')!;
    const handEdited = "将舞者移到前景，增加暖光";
    await show("main");
    await enterPrompt(editor(), handEdited);
    await act(async () => composition().click());
    await click("前往交付");
    expect(editor()).toBeNull();
    await click("上一步");
    expect(editor().value).toBe(handEdited);
    expect(composition().checked).toBe(true);
    await click("V02");
    expect(editor().value).toBe("增加暖光");
    expect(composition().checked).toBe(false);
    await enterPrompt(editor(), "柔化光影");
    await click("V01");
    expect(editor().value).toBe(handEdited);
    await show("revision");
    expect(editor().value).toBe("增加暖光");
    await show("main");
    expect(submissions).toEqual([]);
    await click("提交精修");
    expect(submissions).toEqual([{ prompt: handEdited, editMode: "composition", imageModel: "image", textModel: "vision" }]);
    await show("main", { ...run, rounds: [{ round: 1, editPrompt: "另一个设备的提交" }], status: "complete" });
    expect(editor().value).toBe("另一个设备的提交");
    expect(composition().checked).toBe(false);
});

test("用键盘切换到仅使用线稿图后，焦点移到蒙版上传按钮", async () => {
    const lineDrawing = { url: "blob:line-drawing", name: "线稿图.png", width: 1280, height: 720 };
    function StructureStep() {
        const [mask, setMask] = useState<string | undefined>("blob:display-mask");
        return <ScreenWizard {...wizardProps} step={1} fields={emptyScreenWizardFields()} onChange={noop} controls={{ ...wizardProps.controls, mask: lineDrawing, effectiveMaskUrl: mask }} onClearDisplayMask={() => setMask(undefined)} />;
    }
    await act(async () => root.render(<StructureStep />));
    const clear = findButton("仅使用线稿图");
    clear.focus();
    expect(document.activeElement).toBe(clear);
    await act(async () => clear.dispatchEvent(new dom.MouseEvent("click", { bubbles: true, detail: 0 })));
    expect(clear.isConnected).toBe(false);
    expect(document.activeElement?.getAttribute("aria-label")).toBe("上传显示范围蒙版");
});

test("光照预设与光影、氛围在第三步独立编辑，第四步同步更新生成提示词", async () => {
    let changes = 0;
    function LightingWizard({ step }: Pick<ComponentProps<typeof ScreenWizard>, "step">) {
        const [fields, setFields] = useState(emptyScreenWizardFields);
        return (
            <ScreenWizard
                {...wizardProps}
                step={step}
                fields={fields}
                onChange={(patch) => {
                    changes++;
                    setFields((current) => ({ ...current, ...patch }));
                }}
            />
        );
    }
    const renderStep = (step: ComponentProps<typeof ScreenWizard>["step"]) => act(async () => root.render(<LightingWizard step={step} />));
    const presets = () => host.querySelector('[role="group"][aria-label="光照预设"]');
    const field = (name: string) => [...host.querySelectorAll("label")].find((label) => label.textContent === name)?.control as HTMLInputElement | undefined;

    await renderStep(1);
    expect(presets()).toBeNull();
    await renderStep(2);
    expect(presets()).toBeNull();
    expect(field("光影")).toBeUndefined();
    await renderStep(3);
    expect([...presets()!.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["暖金主光", "冷蓝轮廓", "侧面柔光"]);
    const coldLight = findButton("冷蓝轮廓");
    await act(async () => coldLight.click());
    expect(coldLight.getAttribute("aria-pressed")).toBe("true");
    expect(changes).toBe(1);

    await act(async () => findButton("冷蓝轮廓").click());
    expect(changes).toBe(1);

    const input = field("光影")!;
    expect(input.getAttribute("aria-required")).toBe("false");
    const presetText = "冷蓝色光从后方勾勒主体轮廓，正面用柔光补亮。";
    expect(input.value).toBe(presetText);
    const edited = "后墙保留冷蓝轮廓光，右侧增加柔和补光。";
    await enterPrompt(input, edited);
    await enterPrompt(field("氛围")!, "雨夜静谧");
    await renderStep(4);
    expect(presets()).toBeNull();
    expect(field("光影")).toBeUndefined();
    expect(positive().value).toContain(edited);
    expect(positive().value).toContain("氛围：雨夜静谧");

    await renderStep(3);
    const previousPreset = findButton("冷蓝轮廓");
    expect(previousPreset.getAttribute("aria-pressed")).toBe("false");
    await act(async () => previousPreset.click());
    expect(previousPreset.getAttribute("aria-pressed")).toBe("true");
    await renderStep(4);
    expect(positive().value).toContain(presetText);
    expect(positive().value).toContain("氛围：雨夜静谧");
});

test("问号显示说明与示例，Escape 和键盘移动焦点都能关闭弹层", async () => {
    const description = "用圆台作为主体位置的参照。";
    const example = "舞者站在圆台中央。";
    await act(async () =>
        root.render(
            <>
                <WizardText label="主体位置" value="折角前方" setValue={() => {}} help={{ description, example }} />
                <details open>
                    <summary>前中远景与探出效果</summary>
                    <WizardText label="前景" value="低矮栏杆" setValue={() => {}} help={{ description: "写明靠近观众的物体。", example: "低矮栏杆靠近画面下沿。" }} />
                </details>
            </>,
        ),
    );
    const help = host.querySelector<HTMLButtonElement>('button[aria-label="查看主体位置说明"]')!;
    expect(help.getAttribute("aria-expanded")).toBe("false");
    await act(async () => {
        help.focus();
        help.click();
    });
    expect(help.getAttribute("aria-expanded")).toBe("true");
    const popup = document.getElementById(help.getAttribute("aria-describedby")!);
    expect(popup?.textContent).toContain(description);
    expect(popup?.textContent).toContain(example);
    expect(host.querySelector<HTMLInputElement>("input")?.value).toBe("折角前方");
    await act(async () => help.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(help.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(help);

    const foreground = host.querySelector<HTMLButtonElement>('button[aria-label="查看前景说明"]')!;
    await act(async () => help.click());
    expect(help.getAttribute("aria-expanded")).toBe("true");
    await act(async () => foreground.focus());
    expect(help.getAttribute("aria-expanded")).toBe("false");
    await act(async () => foreground.dispatchEvent(new dom.MouseEvent("click", { bubbles: true, detail: 0 })));
    expect(foreground.getAttribute("aria-expanded")).toBe("true");

    const summary = host.querySelector("summary")!;
    await act(async () => summary.focus());
    expect(foreground.getAttribute("aria-expanded")).toBe("false");
});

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

for (const label of ["英文正向发送稿", "英文负向发送稿"]) {
    test(`优化在途修改${label}时取消旧请求，保留手稿`, async () => {
        const pending = Promise.withResolvers<Prompts>();
        let activeSignal: AbortSignal | undefined;
        function CorrectionEditor() {
            const [correction, setCorrection] = useState({ positive: "Original", negative: "Blur" });
            return (
                <ScreenWizardPromptEditor
                    prompt={sourcePrompt}
                    negativePrompt={sourceNegative}
                    englishCorrection={{ ...correction, change: (patch) => setCorrection({ ...correction, ...patch }) }}
                    onOptimize={(_, signal) => {
                        activeSignal = signal;
                        return pending.promise;
                    }}
                    onChange={() => setCorrection({ positive: "Overwritten", negative: "" })}
                />
            );
        }
        await act(async () => root.render(<CorrectionEditor />));
        await act(async () => findButton(optimizeLabel).click());
        expect(activeSignal?.aborted).toBe(false);
        const input = host.querySelector<HTMLTextAreaElement>(`[aria-label="${label}"]`)!;
        await enterPrompt(input, "My edit");
        expect(activeSignal?.aborted).toBe(true);
        await act(async () => pending.resolve({ positive: "Late response", negative: "" }));
        expect(input.value).toBe("My edit");
    });
}

function textPickerConfig() {
    const models = ["gpt-test-a", "gpt-test-b"];
    const channel = createModelChannel({
        id: "prompt-picker",
        scope: "system",
        baseUrl: "https://provider.example",
        apiKey: "system",
        interfaceType: "chat-completion",
        models,
        modelCosts: models.map((model) => ({ model, capability: "text", protocol: "chat-completion", billingMode: "token", inputTokenPriceMicrocredits: 0, outputTokenPriceMicrocredits: 0, cachedTokenPriceMicrocredits: 0 })),
    });
    return { ...defaultConfig, channels: [channel] };
}

test("精修暂停后手选替代评估模型，离开精修面板再返回仍使用所选模型", async () => {
    const { ConfigProvider } = await import("antd");
    const config = textPickerConfig();
    const choices = ["prompt-picker::gpt-test-a", "prompt-picker::gpt-test-b"];
    const submissions: string[] = [];
    const run: ScreenRefinementRun = { id: "paused", base: { storageKey: "resource:base", width: 1280, height: 720 }, imageModel: "image", textModel: "missing", status: "running", rounds: [] };
    const show = (visible: boolean) =>
        act(async () =>
            root.render(
                <ConfigProvider theme={{ token: { motion: false } }}>
                    <ScreenRefinementSession>
                        {visible && (
                            <ScreenRefinementReview
                                draftKey="main/base"
                                config={config}
                                models={["image"]}
                                textModels={choices}
                                run={run}
                                busy={false}
                                onStart={noop}
                                onSubmitPrompt={noop}
                                onResume={noop}
                                replacement={{ capability: "text", models: choices, onReplace: (value) => submissions.push(value) }}
                            />
                        )}
                    </ScreenRefinementSession>
                </ConfigProvider>,
            ),
        );
    await show(true);
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="评估模型"]')!.click());
    const second = [...document.querySelectorAll<HTMLButtonElement>('button[role="option"]')].find((button) => button.textContent?.includes("gpt-test-b"));
    await act(async () => second!.click());
    await show(false);
    await show(true);
    await act(async () => findButton("更换模型并继续").click());
    expect(submissions).toEqual([choices[1]]);
});

test("键盘启动优化后关闭文本模型弹层，延迟的选项点击不会中断优化", async () => {
    const { ConfigProvider } = await import("antd");
    const { ModelPicker } = await import("../../src/components/model-picker");
    const config = textPickerConfig();
    let finishOptimization!: (result: Prompts) => void;
    const pendingOptimization = new Promise<Prompts>((resolve) => {
        finishOptimization = resolve;
    });
    let activeSignal: AbortSignal | undefined;
    const selections: string[] = [];

    function EditorWithPicker() {
        const [model, setModel] = useState("prompt-picker::gpt-test-a");
        const [prompt, setPrompt] = useState(sourcePrompt);
        return (
            <ScreenWizardPromptEditor
                restorePrompt={prompt !== sourcePrompt ? sourcePrompt : undefined}
                prompt={prompt}
                negativePrompt={sourceNegative}
                onChange={(positive) => setPrompt(positive)}
                optimizationContext={model}
                onOptimize={(_input, signal) => {
                    activeSignal = signal;
                    return pendingOptimization;
                }}
                modelPicker={(disabled) => (
                    <ModelPicker
                        config={config}
                        value={model}
                        capability="text"
                        placeholder="选择文本模型"
                        disabled={disabled}
                        showSelectedPrice={false}
                        onChange={(next) => {
                            selections.push(next);
                            setModel(next);
                        }}
                    />
                )}
            />
        );
    }

    await act(async () =>
        root.render(
            <ConfigProvider theme={{ token: { motion: false } }}>
                <EditorWithPicker />
            </ConfigProvider>,
        ),
    );
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="选择文本模型"]')!;
    const optimize = findButton(optimizeLabel);
    await act(async () => trigger.click());
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const previousOption = [...document.querySelectorAll<HTMLButtonElement>('button[role="option"]')].find((button) => button.textContent?.includes("gpt-test-b"));
    expect(previousOption).toBeDefined();
    expect(host.contains(previousOption!)).toBe(false);

    // 键盘激活按钮会触发 click，没有触发弹层外部关闭逻辑的 pointerdown。
    await act(async () => {
        optimize.focus();
        optimize.dispatchEvent(new dom.MouseEvent("click", { bubbles: true, detail: 0 }));
    });
    expect(trigger.disabled).toBe(true);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(activeSignal?.aborted).toBe(false);
    await act(async () => previousOption!.click());
    expect(selections).toEqual([]);
    expect(activeSignal?.aborted).toBe(false);

    await act(async () => finishOptimization({ positive: "Two wooden dancers", negative: sourceNegative }));
    expect(positive().value).toBe("Two wooden dancers");
    expect(trigger.disabled).toBe(false);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
});

test("制作风格单选，类型标签可多选、自定义、去重和移除，切换步骤后仍纳入生成提示词", async () => {
    function StyleWizard({ step }: { step: 2 | 3 | 4 }) {
        const [fields, setFields] = useState(emptyScreenWizardFields);
        return <ScreenWizard {...wizardProps} step={step} fields={fields} onChange={(patch) => setFields((current) => ({ ...current, ...patch }))} />;
    }
    const renderStep = (step: 2 | 3 | 4) => act(async () => root.render(<StyleWizard step={step} />));
    const click = (label: string) => act(async () => findButton(label).click());
    await renderStep(2);
    await click("真人写实");
    await click("3D卡通");
    expect(findButton("真人写实").getAttribute("aria-pressed")).toBe("false");
    expect(findButton("3D卡通").getAttribute("aria-pressed")).toBe("true");
    await click("未来");
    await click("产品");
    const input = host.querySelector<HTMLInputElement>('input[placeholder="输入标签，按回车添加"]')!;
    const submit = () =>
        act(async () => {
            input.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        });
    await enterPrompt(input, "  复古机械  ");
    await submit();
    expect(input.value).toBe("");
    await enterPrompt(input, "复古机械");
    await submit();
    expect(host.querySelector('[role="status"]')?.textContent).toContain("已添加");
    await enterPrompt(input, "真人写实");
    await submit();
    expect(host.querySelector('[role="status"]')?.textContent).toContain("制作风格");
    expect(host.querySelectorAll('[aria-label="类型风格"] [aria-pressed="true"]')).toHaveLength(3);
    await renderStep(3);
    const action = [...host.querySelectorAll("label")].find((label) => label.textContent === "动作")!.control as HTMLInputElement;
    await enterPrompt(action, "向前跃起");
    await renderStep(4);
    expect(positive().value).toContain("制作风格：3D卡通");
    expect(positive().value).toContain("类型标签：未来、产品、复古机械");
    expect(positive().value).toContain("动作：向前跃起");
    await renderStep(2);
    expect(host.querySelector(".screen-wizard-summary")?.textContent).toContain("复古机械");
    await click("复古机械");
    await click("产品");
    expect(host.querySelectorAll('[aria-label="类型风格"] [aria-pressed="true"]')).toHaveLength(1);
    expect(findButton("未来").getAttribute("aria-pressed")).toBe("true");
});

test("从旧稿恢复被跳过的主体，无需重新输入", async () => {
    function ExistingDraft({ step }: { step: 3 | 4 }) {
        const [fields, setFields] = useState({ ...emptyScreenWizardFields(), useSubject: false, subject: "一只狮子" });
        return <ScreenWizard {...wizardProps} step={step} fields={fields} onChange={(patch) => setFields((current) => ({ ...current, ...patch }))} />;
    }
    await act(async () => root.render(<ExistingDraft step={4} />));
    expect(positive().value).not.toContain("一只狮子");
    await act(async () => root.render(<ExistingDraft step={3} />));
    await act(async () => findButton("恢复主体设置").click());
    await act(async () => root.render(<ExistingDraft step={4} />));
    expect(positive().value).toContain("主体：一只狮子");
});
