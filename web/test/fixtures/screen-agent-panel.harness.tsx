import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import type { ScreenWizardFields } from "../../src/lib/canvas/irregular-screen-fields";
import type { ScreenAgentReply } from "../../src/pages/screen-creation/screen-agent-task";
import type { ScreenStudioProps } from "../../src/pages/screen-creation/screen-creation-types";

const dom = new Window({ url: "http://localhost/screen-creation" });
Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    navigator: dom.navigator,
    HTMLElement: dom.HTMLElement,
    HTMLBodyElement: dom.HTMLBodyElement,
    HTMLHtmlElement: dom.HTMLHtmlElement,
    Element: dom.Element,
    Node: dom.Node,
    SVGElement: dom.SVGElement,
    ShadowRoot: dom.ShadowRoot,
    ResizeObserver: dom.ResizeObserver,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    IS_REACT_ACT_ENVIRONMENT: true,
});
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ScreenAgentPanel } = await import("../../src/pages/screen-creation/screen-agent-panel");
const { ScreenAgentPendingError } = await import("../../src/pages/screen-creation/screen-agent-task");
const { emptyScreenWizardFields } = await import("../../src/lib/canvas/irregular-screen-fields");
const { defaultConfig } = await import("../../src/stores/use-config-store");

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
afterAll(() => dom.happyDOM.abort());

const answer: ScreenAgentReply = { reply: "建议用白鲸表现出屏效果。", patch: { subject: "白鲸", action: "跃出内框", pop: true, styleTags: ["动物", "未来"] }, nextStep: 4 };

function setup(initial: Partial<ScreenWizardFields> = {}) {
    const send = mock<NonNullable<ScreenStudioProps["agent"]>["send"]>(async () => answer);
    const agent = { active: true, setActive: mock(), attachments: ["线稿工作图"], config: defaultConfig, choices: [], model: "", setModel: mock(), send };
    const studio = {
        activeDraft: "main",
        fields: { ...emptyScreenWizardFields(), scene: "海底世界", useSubject: false, ...initial },
        mask: { storageKey: "resource:structure", name: "结构图", url: "" },
        completedSteps: [1],
        step: 2,
        goStep: mock(),
        generate: mock(),
        refinement: { onStart: mock(), onSubmitPrompt: mock() },
        onFieldsChange: mock((patch: Partial<ScreenWizardFields>) => {
            studio.fields = { ...studio.fields, ...patch };
        }),
    } as unknown as ScreenStudioProps;
    const render = async (visible = true) => {
        await act(async () => root.render(<ScreenAgentPanel key={studio.activeDraft} studio={studio} agent={agent} visible={visible} />));
    };
    return { studio, send, render };
}

function button(label: string) {
    const found = [...host.querySelectorAll("button")].find((item) => item.getAttribute("aria-label") === label || item.textContent?.replace(/\s/g, "") === label);
    expect(found, label).toBeDefined();
    return found!;
}
const click = (label: string) => act(async () => button(label).click());
const field = () => host.querySelector<HTMLTextAreaElement>('[aria-label="描述裸眼 3D 画面"]')!;
async function ask(text: string) {
    await act(async () => {
        Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!.call(field(), text);
        field().dispatchEvent(new dom.Event("input", { bubbles: true }));
    });
    await click("发送");
}

test("快捷示例只填入输入框，切回对话保留建议，采用后仅更新草稿并允许前往生成页", async () => {
    const { studio, send, render } = setup();
    await render();
    await click("未来科技动物");
    expect(field().value).toContain("未来科技");
    expect(send).not.toHaveBeenCalled();
    await click("发送");
    expect(send).toHaveBeenCalledTimes(1);
    expect(studio.onFieldsChange).not.toHaveBeenCalled();
    expect(studio.goStep).not.toHaveBeenCalled();
    await render(false);
    expect(host.querySelector("[role=log]")).toBeNull();
    await render();
    expect(host.textContent).toContain(answer.reply);
    expect(host.textContent).toContain("动物、未来");
    await click("采用建议");
    await render();
    expect(studio.onFieldsChange).toHaveBeenCalledTimes(1);
    expect(studio.fields).toMatchObject({ ...answer.patch, scene: "海底世界", useSubject: true });
    expect(studio.goStep).toHaveBeenCalledWith(3);
    expect(host.textContent).toContain("已写入当前草稿");
    await click("前往生成单帧");
    expect(studio.goStep).toHaveBeenCalledWith(4);
    expect(studio.generate).not.toHaveBeenCalled();
    expect(studio.refinement!.onStart).not.toHaveBeenCalled();
    expect(studio.refinement!.onSubmitPrompt).not.toHaveBeenCalled();
});

test("追问原因保留待采用的建议和步骤，采用后问答不会再次提示写入", async () => {
    const { studio, send, render } = setup();
    await render();
    await ask("设计一个海洋馆");
    const explanation = { reply: "白鲸轮廓清晰。", patch: {} };
    send.mockResolvedValueOnce(explanation);
    await ask("为什么选白鲸？");
    expect(host.textContent).toContain(explanation.reply);
    expect(studio.onFieldsChange).not.toHaveBeenCalled();
    await click("采用建议");
    await render();
    expect(studio.fields.subject).toBe("白鲸");
    expect(button("前往生成单帧")).toBeDefined();
    send.mockResolvedValueOnce(explanation);
    await ask("还有别的原因吗？");
    expect(host.textContent).not.toContain("采用建议");
});

test("追问时已改稿不能恢复过期建议，明确忽略后也不恢复", async () => {
    const { studio, send, render } = setup();
    await render();
    await ask("设计主体");
    await click("忽略");
    send.mockResolvedValueOnce({ reply: "好的", patch: {} });
    await ask("刚才是什么？");
    expect(host.textContent).not.toContain("采用建议");
    await ask("重新设计");
    const pending = Promise.withResolvers<ScreenAgentReply>();
    send.mockReturnValueOnce(pending.promise);
    await ask("解释一下");
    studio.fields = { ...studio.fields, scene: "用户修改" };
    await render();
    await act(async () => pending.resolve({ reply: "白鲸轮廓清晰。", patch: {} }));
    expect(host.textContent).not.toContain("采用建议");
    expect(studio.onFieldsChange).not.toHaveBeenCalled();
});

test("同一轮对话中断后续读任务，完成或改动请求后不复用上一轮", async () => {
    const { studio, send, render } = setup();
    const receipt = { clientOperationId: "op", taskId: "task", step: 2 };
    send.mockRejectedValueOnce(new ScreenAgentPendingError(receipt, new Error("连接中断")));
    await render();
    await ask("设计海底世界");
    expect(field().value).toBe("设计海底世界");
    await render(false);
    await render();
    await click("继续读取");
    expect(send.mock.calls[1][3]).toEqual(receipt);
    send.mockRejectedValueOnce(new ScreenAgentPendingError({ clientOperationId: "other", step: 2 }, new Error("连接中断")));
    await ask("设计海底世界");
    expect(send.mock.calls[2][3]).toBeUndefined();
    expect(button("重试发送")).toBeDefined();
    studio.fields = { ...studio.fields, scene: "新的场景" };
    await render();
    expect(host.textContent).toContain("将创建新任务");
    await click("发送");
    expect(send.mock.calls[3][3]).toBeUndefined();
});

test("有手工提示词时提示替换风险，忽略保留原稿，继续追问能引用上份提案", async () => {
    const { studio, send, render } = setup({ promptOverride: "My edited prompt", manualPrompt: true });
    await render();
    await ask("给我一个主体建议");
    expect(host.textContent).toContain("替换当前手改的正向提示词");
    await click("忽略");
    expect(studio.onFieldsChange).not.toHaveBeenCalled();
    expect(studio.fields.promptOverride).toBe("My edited prompt");
    await ask("还是用刚才的白鲸");
    expect(send.mock.calls[1][1]).toEqual([
        { role: "user", text: "给我一个主体建议" },
        { role: "assistant", text: answer.reply, proposal: answer.patch },
    ]);
    await click("采用并重新汇总");
    expect(studio.fields).toMatchObject({ promptOverride: "", manualPrompt: false, subject: "白鲸" });
});

test("请求期间修改描述或更换参考图后，迟到建议不能覆盖草稿", async () => {
    const { studio, send, render } = setup();
    for (const change of [
        () => {
            studio.fields = { ...studio.fields, scene: "改成森林" };
        },
        () => {
            studio.styleReference = { storageKey: "resource:style", name: "水彩", url: "" };
        },
    ]) {
        const pending = Promise.withResolvers<ScreenAgentReply>();
        send.mockReturnValueOnce(pending.promise);
        await render();
        await ask("建议一个角色");
        expect(field().disabled).toBe(true);
        change();
        await render();
        await act(async () => pending.resolve(answer));
        expect(host.textContent).toContain("草稿或参考素材已变化");
        expect(host.textContent).not.toContain("采用建议");
        expect(host.textContent).not.toContain("前往生成单帧");
    }
    expect(studio.fields.scene).toBe("改成森林");
    expect(studio.onFieldsChange).not.toHaveBeenCalled();
    expect(studio.generate).not.toHaveBeenCalled();
});

test("失败保留输入，换草稿后取消原请求并隔离回答", async () => {
    const { studio, send, render } = setup();
    const pending = Promise.withResolvers<ScreenAgentReply>();
    send.mockRejectedValueOnce(new Error("文本模型不可用")).mockReturnValueOnce(pending.promise);
    await render();
    await ask("设计海底世界");
    expect(host.querySelector("[role=alert]")?.textContent).toContain("文本模型不可用");
    expect(field().value).toBe("设计海底世界");
    await click("发送");
    const signal = send.mock.calls[1][2];
    studio.activeDraft = "revision";
    await render();
    expect(signal.aborted).toBe(true);
    await act(async () => pending.resolve(answer));
    expect(host.textContent).not.toContain(answer.reply);
    expect(field().value).toBe("");
    expect(studio.onFieldsChange).not.toHaveBeenCalled();
});
