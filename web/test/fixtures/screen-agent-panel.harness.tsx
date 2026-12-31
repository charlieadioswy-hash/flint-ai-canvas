import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import type { ScreenWizardFields } from "../../src/lib/canvas/irregular-screen-fields";
import type { ScreenAgentReply } from "../../src/pages/screen-creation/screen-agent-task";
import type { ScreenAgentGeneration, ScreenStudioProps } from "../../src/pages/screen-creation/screen-creation-types";

const dom = new Window({ url: "http://localhost/screen-creation" });
// happy-dom 的原生动画在取消时会抛出未处理的 AbortError，让 motion 使用 JS 动画。
Reflect.deleteProperty(dom.Element.prototype, "animate");
Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    navigator: dom.navigator,
    HTMLElement: dom.HTMLElement,
    HTMLAnchorElement: dom.HTMLAnchorElement,
    HTMLTextAreaElement: dom.HTMLTextAreaElement,
    CustomEvent: dom.CustomEvent,
    requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
    cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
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
const { act, useState } = await import("react");
const { QueryClientProvider, QueryClient } = await import("@tanstack/react-query");
const { screenAgentStage } = await import("../../src/pages/screen-creation/screen-agent-guide");
const { createRoot } = await import("react-dom/client");
const { ScreenAgentPanel } = await import("../../src/pages/screen-creation/screen-agent-panel");
const { ScreenAgentPendingError } = await import("../../src/pages/screen-creation/screen-agent-task");
const { emptyScreenWizardFields, screenSceneDescription } = await import("../../src/lib/canvas/irregular-screen-fields");
const { defaultConfig } = await import("../../src/stores/use-config-store");

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
    window.sessionStorage.clear();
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
    const client = new QueryClient();
    const agent = {
        active: true,
        generation: undefined as ScreenAgentGeneration | undefined,
        recovering: false,
        isCurrentDraft: () => true,
        attachments: ["线稿工作图"],
        config: defaultConfig,
        choices: [],
        refiner: { model: "edit", choices: ["edit"], setModel: mock(), submit: mock(), versionId: undefined as string | undefined, unavailable: undefined as string | undefined },
        model: "",
        setModel: mock(),
        send,
    };
    const studio = {
        activeDraft: "main",
        config: defaultConfig,
        results: [],
        model: "demo",
        size: "1280x720",
        deliveryWidth: 1280,
        setDeliveryWidth: mock((value: number) => {
            studio.deliveryWidth = value;
        }),
        canGenerate: true,
        openVersionInCanvas: mock(),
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
    function Panel() {
        const [thread, saveThread] = useState<import("../../src/lib/canvas/irregular-screen-workflow").ScreenAgentThread>();
        const [skipped, setSkipped] = useState<import("../../src/lib/canvas/irregular-screen-workflow").ScreenAgentOptionalStep[]>([]);
        return (
            <ScreenAgentPanel
                studio={studio}
                agent={{ ...agent, thread, skipped, saveThread: (next) => saveThread(next), stage: screenAgentStage(studio.fields, !!studio.mask, !!studio.styleReference, skipped), skip: (stage) => setSkipped([...skipped, stage]) }}
            />
        );
    }
    const render = async () => {
        await act(async () =>
            root.render(
                <QueryClientProvider client={client}>
                    <Panel key={studio.activeDraft} />
                </QueryClientProvider>,
            ),
        );
    };
    return { studio, agent, send, render };
}

function button(label: string) {
    const found = [...host.querySelectorAll("button")].find((item) => item.getAttribute("aria-label") === label || item.textContent?.replace(/\s/g, "") === label);
    expect(found, label).toBeDefined();
    return found!;
}
const click = (label: string) => act(async () => button(label).click());
const field = () => host.querySelector<HTMLTextAreaElement>('[aria-label="Agent 输入"]')!;
const choice = () => host.querySelector('.screen-dialog-feed [aria-label="生图选择"]');
async function enterText(text: string) {
    await act(async () => {
        Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!.call(field(), text);
        field().dispatchEvent(new dom.Event("input", { bubbles: true }));
    });
}
async function ask(text: string) {
    await enterText(text);
    await click("发送");
}

function editFixture() {
    const fixture = setup({ productionStyle: "3D卡通", space: "海底", lighting: "日光" });
    const { studio, agent, send } = fixture;
    studio.results = ["new", "old"].map((id) => ({
        id,
        url: "",
        storageKey: "resource:" + id,
        snapshot: { draftId: "main", agentMessageCount: 0, draft: { fields: studio.fields, step: 4, model: "demo" }, modelLabel: "demo", prompt: "海底", createdAt: "2026-01-01" },
    }));
    agent.refiner.versionId = "new";
    send.mockImplementation(async () => ({ intent: "refine", targetVersion: agent.refiner.versionId === "old" ? "V01" : "V02", reply: "只调暖色温。", patch: {}, editMode: "detail", editPrompt: "保持构图，色温略暖。" }));
    return fixture;
}

test("优化上图只触发一次精修，输入栏常驻思考模型，精修不写基础草稿", async () => {
    const { studio, agent, render } = editFixture();
    await render();
    expect(host.querySelectorAll('.screen-dialog-dock .screen-dialog-model[aria-label="思考模型"]')).toHaveLength(1);
    expect(host.querySelector(".screen-agent-choice strong")?.textContent).toBe("选择精修模型");
    await ask("对上面的图片优化");
    expect(agent.refiner.submit).toHaveBeenCalledTimes(1);
    expect(agent.refiner.submit.mock.calls[0][0].refinement).toMatchObject({ versionId: "new", prompt: "保持构图，色温略暖。" });
    await render();
    expect(studio.onFieldsChange).not.toHaveBeenCalled();
    expect(studio.generate).not.toHaveBeenCalled();
    expect(agent.refiner.submit).toHaveBeenCalledTimes(1);
});

test("打字不切换参考图，始终展示本轮模型实际能读取的素材", async () => {
    const { agent, render } = editFixture();
    agent.attachments = ["V02 成图", "原版线稿", "线稿工作图"];
    await render();
    for (const text of ["把上图的熊猫往前挪", "先不要精修，重新生成一张", "这张哪里有问题？"]) {
        await enterText(text);
        expect(host.textContent).toContain("本轮文字模型将读取V02 成图、原版线稿、线稿工作图");
    }
});

test.each(["把上图的熊猫往前挪", "用精修模型优化上面的图片", "背景不要改变，让主角更有光泽", "Keep the framing, warm it up."])("模型判断为精修只提交一次 · %s", async (message) => {
    const { studio, agent, render } = editFixture();
    await render();
    await ask(message);
    expect(agent.refiner.submit).toHaveBeenCalledTimes(1);
    expect(agent.refiner.submit.mock.calls[0][0].refinement.versionId).toBe("new");
    expect(studio.generate).not.toHaveBeenCalled();
});

test("引用期间禁止上传、粘贴和拖入，取消后可继续给草稿上传附件", async () => {
    const { studio, agent, render } = editFixture();
    studio.uploadUV = mock(async () => {});
    await render();
    agent.refiner.versionId = "old";
    await click("引用精修");
    expect(button("添加图片、素材或引用").title).toContain("先取消引用");
    const files = [new File(["image"], "subject.png", { type: "image/png" })];
    const picker = host.querySelector<HTMLInputElement>('.screen-dialog > input[type="file"]')!;
    expect(picker.disabled).toBe(true);
    Object.defineProperty(picker, "files", { value: files });
    for (const event of [Object.assign(new dom.Event("paste", { bubbles: true }), { clipboardData: { files, getData: () => "" } }), Object.assign(new dom.Event("drop", { bubbles: true }), { dataTransfer: { files } })]) {
        await act(async () => {
            field().dispatchEvent(event);
        });
        expect(host.querySelector("[role=alert]")?.textContent).toContain("先取消引用");
        expect(document.body.textContent).not.toContain("选择图片用途");
    }
    await act(async () => {
        picker.dispatchEvent(new dom.Event("change", { bubbles: true }));
    });
    expect(studio.uploadUV).not.toHaveBeenCalled();
    await click("取消引用");
    expect(host.querySelector("[role=alert]")).toBeNull();
    expect(button("添加与工具")).toBeDefined();
    expect(picker.disabled).toBe(false);
    await act(async () => {
        picker.dispatchEvent(new dom.Event("change", { bubbles: true }));
    });
    expect(studio.uploadUV).toHaveBeenCalledWith(files[0]);
});

test.each([undefined, "V01"])("精修未确认当前版本时保留输入，不执行最新成图 · %s", async (targetVersion) => {
    const { studio, agent, send, render } = editFixture();
    send.mockResolvedValue({ intent: "refine", targetVersion, editPrompt: "调暖", patch: {}, reply: "调暖色温。" });
    await render();
    await ask("精修第一张");
    expect(host.querySelector("[role=alert]")?.textContent).toContain("引用精修");
    expect(field().value).toBe("精修第一张");
    await ask("优化 V01");
    expect(agent.refiner.submit).not.toHaveBeenCalled();
    expect(studio.generate).not.toHaveBeenCalled();
});

test("引用旧版后，纯回复与暂缓均保留引用，短句可精修，取消后恢复基础生图", async () => {
    const { studio, agent, send, render } = editFixture();
    send.mockResolvedValueOnce({ reply: "可以，这张有原始线稿。", patch: {} }).mockResolvedValueOnce({ intent: "answer", reply: "先保留原图。", patch: {} });
    await render();
    agent.refiner.versionId = "old";
    await click("引用精修");
    expect(host.querySelector(".screen-dialog-reference")?.textContent).toContain("V01");
    expect(agent.refiner.submit).not.toHaveBeenCalled();
    await ask("这张图可以精修吗？");
    expect(host.textContent).toContain("可以，这张有原始线稿。");
    expect(field().value).toBe("");
    expect(host.querySelector("[role=alert]")).toBeNull();
    await ask("先不要改");
    expect(send.mock.calls[1][1][0]).toMatchObject({ role: "user", text: "这张图可以精修吗？", referenceLabel: "V01" });
    expect(host.querySelector(".screen-dialog-reference")?.textContent).toContain("V01");
    expect(agent.refiner.submit).not.toHaveBeenCalled();
    await ask("颜色暖一点");
    expect(agent.refiner.submit).toHaveBeenCalledTimes(1);
    expect(agent.refiner.submit.mock.calls[0][0].refinement.versionId).toBe("old");
    await click("取消引用");
    expect(host.querySelector(".screen-dialog-reference")).toBeNull();
    expect(button("生成图片")).toBeDefined();
    expect(studio.generate).not.toHaveBeenCalled();
});

test("模型确认原精修方案时沿用底图、指令及构图模式，丢失方案时不执行", async () => {
    const { studio, agent, send, render } = editFixture();
    const confirm = { intent: "refine", targetVersion: "V02", base: "refinement", patch: {}, reply: "沿用之前的精修方案。" } as const;
    send.mockResolvedValueOnce(confirm)
        .mockResolvedValueOnce({ intent: "suggest", targetVersion: "V02", reply: "建议稍微拉近。", editPrompt: "主体放大一成，背景保持原样。", editMode: "composition", patch: {} })
        .mockResolvedValueOnce({ intent: "answer", reply: "会保留原背景。", patch: {} })
        .mockResolvedValueOnce(confirm);
    await render();
    await ask("照旧办");
    expect(host.textContent).toContain("上轮精修方案已失效");
    await ask("上面这张图你觉得该怎么修？");
    await ask("背景还在吧？");
    expect(agent.refiner.submit).not.toHaveBeenCalled();
    await ask("就照你的方案来，动手吧");
    expect(agent.refiner.submit).toHaveBeenCalledTimes(1);
    expect(agent.refiner.submit.mock.calls[0][0].refinement).toEqual({ versionId: "new", prompt: "主体放大一成，背景保持原样。", editMode: "composition" });
    expect(studio.generate).not.toHaveBeenCalled();
});

test("精修建议可确认，缺少原始蒙版、引用与生成意图冲突时均不会改走基础生图", async () => {
    const { studio, send, agent, render } = editFixture();
    await render();
    await click("引用精修");
    agent.refiner.versionId = "old";
    agent.refiner.unavailable = "此版本缺少原始显示范围蒙版，无法精修";
    await render();
    await ask("精修这张图");
    expect(button("精修这张").disabled).toBe(true);
    expect(host.textContent).toContain("缺少原始显示范围蒙版");
    expect(agent.refiner.submit).not.toHaveBeenCalled();
    agent.refiner.unavailable = undefined;
    await render();
    await click("精修这张");
    expect(agent.refiner.submit).toHaveBeenCalledTimes(1);
    send.mockResolvedValueOnce({ intent: "generate", patch: { lighting: "暖光" }, reply: "收到。" });
    await ask("用这张生成一张");
    expect(studio.generate).not.toHaveBeenCalled();
    expect(studio.onFieldsChange).not.toHaveBeenCalled();
    expect(field().value).toBe("用这张生成一张");
    expect(agent.refiner.submit).toHaveBeenCalledTimes(1);
});

test("中断后提出新的要求，继续精修卡仍显示原任务内容", async () => {
    const { studio, agent, render } = editFixture();
    agent.refiner.versionId = "old";
    agent.refiner.unavailable = "此底图已有精修任务，请先继续原任务。";
    studio.refinement!.run = {
        id: "resume",
        status: "running",
        textModel: "vision",
        imageModel: "edit",
        agent: { draftId: "main", messageCount: 0, sourceVersionId: "old", startedAt: "2026-01-01" },
        base: { storageKey: "resource:old", width: 1280, height: 720 },
        rounds: [{ round: 1, editPrompt: "移除路人" }],
    };
    studio.refinement!.onResume = mock();
    await render();
    await click("引用精修");
    await ask("颜色暖一点");
    const card = host.querySelector(".screen-agent-suggestion")!;
    expect(card.textContent).toContain("移除路人");
    expect(card.textContent).toContain("新的修改要求已保留");
    await click("继续精修任务");
    expect(studio.refinement!.onResume).toHaveBeenCalledTimes(1);
    const onReplace = mock();
    studio.refinement!.run.rounds[0].image = { storageKey: "resource:registered", width: 1280, height: 720 };
    studio.refinement!.replacement = { capability: "text", models: ["alternate"], onReplace };
    await render();
    expect(button("更换文本模型并继续校对").disabled).toBe(true);
    agent.model = "alternate";
    await render();
    await click("更换文本模型并继续校对");
    expect(onReplace).toHaveBeenCalledWith("alternate");
    expect(studio.refinement!.onResume).toHaveBeenCalledTimes(1);
    expect(agent.refiner.submit).not.toHaveBeenCalled();
});

test("精修对位失败时滚动到重试入口，继续校对不重新提交精修", async () => {
    const { studio, agent, render } = editFixture();
    agent.model = "vision";
    await render();
    await ask("优化上图");
    studio.busy = true;
    await render();
    const area = host.querySelector<HTMLElement>(".screen-dialog-scroll")!;
    Object.defineProperty(area, "scrollHeight", { value: 1200 });
    area.scrollTop = 200;
    const retry = mock();
    studio.refinement!.run = {
        id: "registration",
        status: "failed",
        textModel: "vision",
        imageModel: "edit",
        agent: { draftId: "main", messageCount: 2, sourceVersionId: "new", startedAt: "2026-01-01" },
        base: { storageKey: "resource:new", width: 1280, height: 720 },
        rounds: [{ round: 1, editPrompt: "调整光线", rawImage: { storageKey: "resource:raw", width: 1280, height: 720 }, outcome: "rejected" }],
    };
    studio.refinement!.onRetryRegistration = retry;
    studio.refinement!.retryTextModels = ["vision"];
    studio.busy = false;
    await render();
    expect(area.scrollTop).toBe(area.scrollHeight - area.clientHeight);
    await click("继续对位和校对");
    expect(retry).toHaveBeenCalledWith("vision");
    expect(agent.refiner.submit).toHaveBeenCalledTimes(1);
});

test("引导按实际草稿逐项推进，例句不会提交，只有点击生成才出图", async () => {
    const { studio, send, render } = setup({ scene: "", useSubject: true });
    studio.mask = null;
    await render();
    expect(button("上传线稿")).toBeDefined();
    expect(button("上传蒙版")).toBeDefined();
    expect(host.textContent).not.toContain("生成图片");
    studio.mask = { storageKey: "resource:structure", name: "结构图", url: "" };
    await render();
    await click("3D卡通");
    expect(studio.fields.productionStyle).toBe("3D卡通");
    await click("白鲸出屏");
    expect(field().value).toContain("白鲸");
    expect(send).not.toHaveBeenCalled();
    await click("填入主题");
    expect(studio.fields.scene).toContain("白鲸");
    expect(host.textContent).toContain("主体与空间");
    await click("跳过此项");
    expect(host.textContent).toContain("光影氛围");
    await click("暖金主光");
    expect(host.querySelector(".screen-agent-choice strong")?.textContent).toBe("选择生图模型");
    expect(studio.fields.lighting).toContain("暖金");
    expect(studio.generate).not.toHaveBeenCalled();
    expect(choice()?.contains(button("用这版生成"))).toBe(true);
    await click("生成图片");
    expect(studio.generate).toHaveBeenCalledTimes(1);
    expect(studio.goStep).not.toHaveBeenCalled();
    expect(studio.refinement!.onStart).not.toHaveBeenCalled();
    expect([...host.querySelectorAll(".screen-dialog-message")].map((item) => item.getAttribute("data-role"))).toEqual(["assistant", "user", "assistant", "user", "assistant", "user", "assistant", "user"]);
    expect([...host.querySelectorAll('.screen-dialog-message[data-role="user"]')].map((item) => item.textContent)).toEqual(["3D卡通", studio.fields.scene, "跳过此项", studio.fields.lighting]);
});
test("直接补充空间保留旧材质，助手修改完整场景需要确认且不重复拼接材质", async () => {
    const { studio, send, render } = setup({ productionStyle: "3D卡通", finish: "青铜拉丝" });
    await render();
    await enterText("远处有拱门");
    await click("填入场景描述");
    expect(screenSceneDescription(studio.fields)).toBe("远处有拱门\n屏内材质：青铜拉丝");
    expect(send).not.toHaveBeenCalled();

    const scene = "远处有三座拱门\n屏内材质：青铜拉丝";
    send.mockResolvedValueOnce({ reply: "调整拱门数量", patch: { space: scene } });
    await ask("改成三座拱门");
    expect(studio.fields.space).toBe("远处有拱门");
    expect(host.textContent).toContain("原屏内材质「青铜拉丝」");
    expect(host.textContent).not.toContain("清空");
    await click("只更新草稿");
    expect(screenSceneDescription(studio.fields)).toBe(scene);
});
test("仅有旧材质时，助手写入场景描述前也要等待确认", async () => {
    const { studio, send, render } = setup({ productionStyle: "3D卡通", finish: "青铜拉丝" });
    await render();
    send.mockResolvedValueOnce({ reply: "更换地板", patch: { space: "纯白石材" } });
    await ask("地板改为白色");
    await click("忽略");
    expect(screenSceneDescription(studio.fields)).toBe("屏内材质：青铜拉丝");
});
test("模型不能绕过未选择的风格提前进入构图", async () => {
    const { send, render } = setup({ scene: "" });
    send.mockResolvedValueOnce({ intent: "update", askFor: "composition", reply: "白鲸从哪一侧探出屏幕？", patch: { scene: "白鲸跃出水面" } }).mockResolvedValueOnce({ intent: "answer", reply: "沿用左侧。", patch: {} });
    await render();
    await ask("白鲸跃出水面");
    expect(host.textContent).toContain("白鲸从哪一侧探出屏幕？");
    expect(host.querySelector(".screen-dialog-guide")?.textContent).toContain("制作风格");
    expect(host.querySelector(".screen-dialog-guide")?.textContent).not.toContain("主体与空间");
    await ask("左侧");
    expect(send.mock.calls[1][5]?.stage).toBe("style");
    expect(host.querySelector(".screen-dialog-guide")).not.toBeNull();
});

test("一次回复填写多项空白，不重复提问，不自动生图", async () => {
    const { studio, send, render } = setup({ scene: "", useSubject: true });
    send.mockResolvedValueOnce({ reply: "已整理出屏创意。", patch: { ...answer.patch, productionStyle: "次世代写实", scene: "海洋馆", lighting: "蓝色轮廓光" } });
    await render();
    await ask("海洋馆，次世代写实，白鲸跃出，蓝色轮廓光");
    expect(studio.fields).toMatchObject({ productionStyle: "次世代写实", scene: "海洋馆", lighting: "蓝色轮廓光" });
    expect(button("生成图片")).toBeDefined();
    expect(choice()?.contains(button("用这版生成"))).toBe(true);
    expect(studio.generate).not.toHaveBeenCalled();
});

const ready = { productionStyle: "3D卡通", scene: "熊猫", space: "竹林", lighting: "午后" };

test.each(["把主光改成暖色，再生成图片", "先不要精修，重新生成一张", "调整构图再生成图像", "主光偏暖，马上给我看效果", "换成图书馆再生成一张"])("明确基础生图不误入精修 · %s", async (message) => {
    const { studio, agent, send, render } = setup(ready);
    send.mockResolvedValueOnce({ intent: "generate", reply: "改成暖色。", patch: { lighting: "暖色" } });
    await render();
    await ask(message);
    expect(host.querySelector("[role=alert]")).toBeNull();
    expect(studio.fields.lighting).toBe("暖色");
    expect(studio.generate).toHaveBeenCalledTimes(1);
    expect(agent.refiner.submit).not.toHaveBeenCalled();
});

test("一句话使用上轮建议并补充新要求，只提交合并后的新版本", async () => {
    const { studio, send, render } = setup(ready);
    const submitted: ScreenWizardFields[] = [];
    studio.generate = () => {
        submitted.push(studio.fields);
    };
    send.mockResolvedValueOnce({ intent: "suggest", reply: "让竹林跨过转角，移除立柱。", patch: { space: "连续竹林，无立柱" } }).mockResolvedValueOnce({
        intent: "generate",
        base: "suggestion",
        reply: "保留连续竹林，改成傍晚。",
        patch: { lighting: "傍晚" },
    });
    await render();
    await ask("转角不自然，帮我优化");
    expect(studio.fields.space).toBe("竹林");
    expect(submitted).toHaveLength(0);
    await click("继续调整");
    expect(document.activeElement).toBe(field());
    await ask("就按这版改成傍晚再生成一张");
    expect(send.mock.calls[1][5]?.suggestion).toMatchObject({ space: "连续竹林，无立柱" });
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toMatchObject({ space: "连续竹林，无立柱", lighting: "傍晚" });
    expect(host.textContent).not.toContain("只更新草稿");
    await render();
    expect(submitted).toHaveLength(1);
});

test.each(["结构", "主题"])("缺少%s时建议只供选择，忽略不改稿，确认只写入不生图", async (missing) => {
    const { studio, send, render } = setup({ scene: missing === "主题" ? "" : "白鲸" });
    if (missing === "结构") studio.mask = null;
    send.mockResolvedValue({ intent: "suggest", reply: "建议用清晨逆光。", patch: { lighting: "清晨逆光" } });
    await render();
    await ask("给个光影建议");
    expect(studio.onFieldsChange).not.toHaveBeenCalled();
    expect(studio.fields.lighting).toBe("");
    expect(host.textContent).not.toContain("用这版生成");
    expect(button("只更新草稿").closest("details")).toBeNull();
    await click("忽略");
    expect(studio.fields.lighting).toBe("");
    await ask("再给个光影建议");
    await click("只更新草稿");
    expect(studio.fields.lighting).toBe("清晨逆光");
    expect(studio.generate).not.toHaveBeenCalled();
});

test("未完成引导前不自动提交，缺少结构时不会排队等补图后生图", async () => {
    const { studio, send, render } = setup({ scene: "" });
    const image = studio.mask;
    studio.mask = null;
    send.mockResolvedValue({ intent: "generate", reply: "准备熊猫画面。", patch: { scene: "熊猫吃竹子" } });
    await render();
    await ask("帮我画一张熊猫吃竹子的图");
    expect(studio.generate).not.toHaveBeenCalled();
    studio.mask = image;
    await render();
    expect(studio.generate).not.toHaveBeenCalled();
    await ask("就按这版生成");
    expect(studio.generate).not.toHaveBeenCalled();
    expect(host.querySelector("[aria-current=step]")?.textContent).toContain("制作风格");
});

test("只改设置不生图，越权、无效设置整组拒绝，新的草稿不会被部分写入", async () => {
    const { studio, send, render } = setup(ready);
    send.mockResolvedValueOnce({ intent: "update", reply: "交付宽度改为1920。", patch: {}, settings: { deliveryWidth: 1920 } }).mockResolvedValueOnce({
        intent: "generate",
        reply: "调整输出",
        patch: { scene: "仙境" },
        settings: { deliveryWidth: 1280, imageModel: "未知渠道" },
    });
    await render();
    await ask("把交付宽度改成1920，先不生图");
    expect(studio.deliveryWidth).toBe(1920);
    expect(studio.generate).not.toHaveBeenCalled();
    await ask("换一个模型再生成一张");
    expect(studio.deliveryWidth).toBe(1920);
    expect(studio.fields.scene).toBe("熊猫");
    expect(host.querySelector("[role=alert]")?.textContent).toContain("基础模型");
    expect(studio.generate).not.toHaveBeenCalled();
});

test("有待用提示词时单独改参数不改稿，追问后仍能按原建议生成", async () => {
    const { studio, send, render } = setup(ready);
    send.mockResolvedValueOnce({ intent: "suggest", reply: "保持竹林连续。", patch: { space: "连续竹林" } })
        .mockResolvedValueOnce({ intent: "update", base: "suggestion", reply: "仅调整交付宽度。", patch: {}, settings: { deliveryWidth: 1920 } })
        .mockResolvedValueOnce({ intent: "answer", base: "draft", reply: "原稿里是竹林。", patch: {} })
        .mockResolvedValueOnce({ intent: "generate", base: "suggestion", reply: "使用连续竹林。", patch: {} });
    await render();
    await ask("帮我优化转角");
    await ask("只把交付宽度改为1920，先别生成");
    await ask("原稿是什么？");
    expect(studio.deliveryWidth).toBe(1920);
    expect(studio.fields.space).toBe("竹林");
    expect(studio.generate).not.toHaveBeenCalled();
    expect(host.querySelector(".screen-agent-suggestion details")?.textContent).toContain("连续竹林");
    await ask("就按这版生成");
    expect(studio.fields.space).toBe("连续竹林");
    expect(studio.generate).toHaveBeenCalledTimes(1);
});

test("继续修改同一份建议保留前次改动，在用户点生成前不覆盖原草稿", async () => {
    const { studio, send, render } = setup(ready);
    send.mockResolvedValueOnce({ intent: "suggest", reply: "让竹林跨过转角。", patch: { space: "连续竹林" } }).mockResolvedValueOnce({ intent: "update", base: "suggestion", reply: "调成冷色光。", patch: { lighting: "冷色光" } });
    await render();
    await ask("帮我优化转角");
    await ask("在这版上把光改成冷色");
    expect(studio.fields.space).toBe("竹林");
    expect(studio.generate).not.toHaveBeenCalled();
    await click("用这版生成");
    expect(studio.fields).toMatchObject({ space: "连续竹林", lighting: "冷色光" });
    expect(studio.generate).toHaveBeenCalledTimes(1);
});

test("建议卡报价失败只允许重试费用确认，原建议不丢失", async () => {
    const { studio, send, render } = setup(ready);
    send.mockResolvedValueOnce({ intent: "suggest", reply: "换柔光。", patch: { lighting: "柔光" } });
    studio.generateLabel = "重试费用确认";
    studio.disabledReason = "报价失败";
    await render();
    await ask("帮我优化");
    expect(host.querySelector(".screen-agent-suggestion")?.textContent).toContain("报价失败");
    expect(host.textContent).not.toContain("用这版生成");
    await click("重试费用确认");
    expect(studio.fields.lighting).toBe("午后");
    studio.generateLabel = "生成单帧";
    studio.disabledReason = undefined;
    await render();
    expect(button("用这版生成").disabled).toBe(false);
    expect(studio.generate).toHaveBeenCalledTimes(1);
});

test("手改提示词有待确认的变动时，只写入明确要求的设置", async () => {
    const { studio, send, render } = setup({ ...ready, promptOverride: "手动描述", manualPrompt: true });
    send.mockResolvedValueOnce({ intent: "suggest", reply: "清晨。", patch: { lighting: "清晨" } }).mockResolvedValueOnce({ intent: "update", base: "suggestion", reply: "换成竹海。", patch: { space: "竹海" }, settings: { deliveryWidth: 1920 } });
    await render();
    await ask("改一下时间");
    await ask("再换成竹海，交付宽度调成1920");
    expect(studio.deliveryWidth).toBe(1920);
    expect(studio.fields.promptOverride).toBe("手动描述");
    expect(host.querySelector(".screen-agent-suggestion")?.textContent).toContain("竹海");
    expect(studio.generate).not.toHaveBeenCalled();
});

test("费用更新前不提交，取消、切换草稿或引用更新后不会继续生成", async () => {
    const { studio, send, render } = setup(ready);
    send.mockResolvedValue({ intent: "generate", reply: "沿用当前草稿。", patch: {} });
    studio.quotePending = true;
    await render();
    await ask("按当前草稿出图");
    expect(studio.generate).not.toHaveBeenCalled();
    await click("取消生图");
    studio.quotePending = false;
    await render();
    expect(studio.generate).not.toHaveBeenCalled();
    studio.quotePending = true;
    await render();
    await ask("再来一张");
    studio.mask = { storageKey: "resource:changed", url: "", name: "新图" };
    studio.quotePending = false;
    await render();
    expect(studio.generate).not.toHaveBeenCalled();
    expect(host.textContent).toContain("请核对后重新生成");
    studio.quotePending = true;
    await render();
    await ask("再来一张");
    studio.activeDraft = "v02";
    studio.quotePending = false;
    await render();
    expect(studio.generate).not.toHaveBeenCalled();
});

test.each(["size", "seed", "textModel", "quality", "imageResolution"])("等费用时同步进来的 %s 不能跟随上轮请求提交", async (parameter) => {
    const { studio, agent, send, render } = setup(ready);
    send.mockResolvedValueOnce({ intent: "generate", reply: "采用暖光。", patch: { lighting: "暖光" } });
    studio.quotePending = true;
    await render();
    await ask("按暖光来一张");
    expect(studio.fields.lighting).toBe("暖光");
    if (parameter === "size") studio.size = "720x1280";
    if (parameter === "seed") studio.advanced = { ...studio.advanced, seed: 42 };
    if (parameter === "textModel") agent.model = "other";
    if (parameter === "quality") studio.quality = "high";
    if (parameter === "imageResolution") studio.imageResolution = "2K";
    studio.quotePending = false;
    await render();
    expect(studio.generate).not.toHaveBeenCalled();
    expect(host.textContent).toContain("请核对后重新生成");
});

test("同一句话根据模型意图答疑、给出方案或生成，原任务待恢复时不重复提交", async () => {
    const { studio, agent, send, render } = setup(ready);
    send.mockResolvedValueOnce({ intent: "answer", reply: "先确认是否现在生成。", patch: {} })
        .mockResolvedValueOnce({ intent: "suggest", reply: "建议沿用当前草稿。", patch: {} })
        .mockResolvedValue({ intent: "generate", reply: "草稿已就绪。", patch: {} });
    await render();
    await ask("就这样来");
    expect(choice()).toBeNull();
    await ask("就这样来");
    expect(choice()).not.toBeNull();
    expect(studio.generate).not.toHaveBeenCalled();
    await ask("就这样来");
    expect(studio.generate).toHaveBeenCalledTimes(1);
    agent.recovering = true;
    await render();
    await ask("直接生成");
    expect(studio.generate).toHaveBeenCalledTimes(1);
});

test("助手确认可沿用现稿时在本轮提供生图选择，继续调整保留文字且不提交", async () => {
    const { studio, agent, send, render } = setup(ready);
    send.mockResolvedValueOnce({ reply: "草稿可直接使用。", patch: {}, offerGeneration: true });
    await render();
    await ask("用现稿再生成一张");
    expect(choice()?.contains(button("用这版生成"))).toBe(true);
    expect(studio.generate).not.toHaveBeenCalled();
    await enterText("换成清晨");
    expect(button("用这版生成").disabled).toBe(true);
    expect(button("生成图片").disabled).toBe(true);
    await click("继续调整");
    expect(choice()).toBeNull();
    expect(field().value).toBe("换成清晨");
    expect(document.activeElement).toBe(field());
    expect(send).toHaveBeenCalledTimes(1);
    expect(studio.generate).not.toHaveBeenCalled();

    send.mockResolvedValueOnce({ reply: "光影建议改成清晨。", patch: { lighting: "清晨" }, offerGeneration: true });
    await click("发送");
    expect(choice()).toBeNull();
    expect(studio.fields.lighting).toBe("午后");
    expect(host.textContent).not.toContain("采用建议");
    expect(host.querySelector(".screen-agent-suggestion details")?.hasAttribute("open")).toBe(false);
    expect(host.querySelector(".screen-agent-suggestion details")?.textContent).toContain("清晨");
    expect(studio.generate).not.toHaveBeenCalled();
    agent.isCurrentDraft = () => false;
    await render();
    await click("用这版生成");
    expect(studio.fields.lighting).toBe("清晨");
    expect(studio.generate).not.toHaveBeenCalled();
    agent.isCurrentDraft = () => true;
    await render();
    expect(studio.generate).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(2);
    studio.results = [
        { id: "image", url: "blob:result", createdAt: "2026-01-01", snapshot: { draftId: "main", agentMessageCount: 4, draft: { fields: studio.fields, model: "demo", step: 1 }, prompt: "panda", modelLabel: "F.1", createdAt: "2026-01-01" } },
    ];
    await render();
    expect(choice()).toBeNull();
});

test("模型不能跳过引导，咨询、忽略建议和未完成对话时不询问生图", async () => {
    const { studio, send, render } = setup({ ...ready, scene: "" });
    await render();
    send.mockResolvedValueOnce({ reply: "请补充主题。", patch: {}, offerGeneration: true });
    await ask("生成一张图");
    expect(choice()).toBeNull();
    expect(host.textContent).toContain("画面主题");
    await enterText("熊猫");
    await click("填入主题");
    send.mockResolvedValueOnce({ reply: "可以保留竹林。", patch: {}, offerGeneration: false });
    await ask("竹林适合吗？");
    expect(choice()).toBeNull();
    expect(button("生成图片").disabled).toBe(false);
    send.mockResolvedValueOnce({ reply: "换成竹海。", patch: { space: "竹海" }, offerGeneration: true });
    await ask("换个场景");
    await click("忽略");
    expect(choice()).toBeNull();
    expect(studio.fields.space).toBe("竹林");
    send.mockRejectedValueOnce(new Error("任务失败"));
    await ask("重新生成");
    expect(choice()).toBeNull();
    send.mockResolvedValueOnce({ reply: "沿用竹林。", patch: {}, offerGeneration: true });
    await click("发送");
    expect(choice()).not.toBeNull();
    expect(studio.generate).not.toHaveBeenCalled();
});

test("对话和输入区共享生图限制、费用重试与已有任务恢复", async () => {
    const { studio, send, agent, render } = setup(ready);
    send.mockResolvedValueOnce({ reply: "保留当前画面。", patch: {}, offerGeneration: true });
    studio.quotePending = true;
    studio.canGenerate = false;
    await render();
    await ask("按这版生成");
    expect(button("用这版生成").disabled).toBe(true);
    expect(button("生成图片").disabled).toBe(true);
    await click("用这版生成");
    expect(studio.generate).not.toHaveBeenCalled();
    studio.canGenerate = true;
    studio.quotePending = false;
    studio.generateLabel = "重试费用确认";
    await render();
    expect(choice()?.textContent).toContain("重试费用确认");
    expect(choice()?.textContent).not.toContain("用这版生成");
    agent.recovering = true;
    studio.generateLabel = "继续读取结果";
    await render();
    expect(choice()).toBeNull();
    expect(button("继续读取结果").disabled).toBe(false);
    expect(studio.generate).not.toHaveBeenCalled();
});

test("等待回复时草稿已变化，沿用旧稿的生图建议不再显示", async () => {
    const { studio, send, render } = setup(ready);
    const pending = Promise.withResolvers<ScreenAgentReply>();
    send.mockReturnValueOnce(pending.promise);
    await render();
    await ask("用这版生成");
    expect(choice()).toBeNull();
    studio.fields = { ...studio.fields, scene: "白鲸" };
    await render();
    await act(async () => pending.resolve({ reply: "沿用熊猫主题。", patch: {}, offerGeneration: true }));
    expect(choice()).toBeNull();
    expect(studio.generate).not.toHaveBeenCalled();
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
    await click("只更新草稿");
    await render();
    expect(studio.fields.subject).toBe("白鲸");
    expect(studio.goStep).not.toHaveBeenCalled();
    send.mockResolvedValueOnce(explanation);
    await ask("还有别的原因吗？");
    expect(host.textContent).not.toContain("只更新草稿");
});

test("追问时已改稿不能恢复过期建议，明确忽略后也不恢复", async () => {
    const { studio, send, render } = setup();
    await render();
    await ask("设计主体");
    await click("忽略");
    send.mockResolvedValueOnce({ reply: "好的", patch: {} });
    await ask("刚才是什么？");
    expect(host.textContent).not.toContain("只更新草稿");
    await ask("重新设计");
    const pending = Promise.withResolvers<ScreenAgentReply>();
    send.mockReturnValueOnce(pending.promise);
    await ask("解释一下");
    studio.fields = { ...studio.fields, scene: "用户修改" };
    await render();
    await act(async () => pending.resolve({ reply: "白鲸轮廓清晰。", patch: {} }));
    expect(host.textContent).not.toContain("只更新草稿");
    expect(studio.onFieldsChange).not.toHaveBeenCalled();
});

test("生图在当前轮预留画幅，45 秒按预估进度等待，收到成图才显示 100%", async () => {
    const { studio, agent, render } = setup(ready);
    const start = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(start);
    const interval = spyOn(window, "setInterval");
    const result = (id: string) => ({
        id,
        url: "blob:" + id,
        width: 1280,
        height: 720,
        snapshot: { agentMessageCount: 0, draft: { fields: studio.fields, model: "demo", step: 1 as const }, prompt: "panda", modelLabel: "F.1", createdAt: new Date(start).toISOString() },
    });
    const old = result("old");
    studio.results = [old];
    studio.busy = true;
    const progress = () => host.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow");
    try {
        await render();
        expect(progress()).toBeUndefined();
        expect(host.querySelector(".screen-dialog-complete")).toBeNull();
        agent.generation = { messageCount: 0, size: "1280x720", phase: "generate", startedAt: new Date(start).toISOString() };
        await render();
        expect(progress()).toBe("0");
        expect(host.querySelector<HTMLElement>(".screen-dialog-pending .screen-dialog-photo")?.style.aspectRatio).toBe("1280 / 720");
        expect(host.querySelectorAll(".screen-dialog-result")).toHaveLength(2);
        const tick = interval.mock.calls.find(([, delay]) => delay === 450)?.[0] as () => void;
        clock.mockReturnValue(start + 22_500);
        await act(async () => tick());
        expect(progress()).toBe("50");
        clock.mockReturnValue(start + 60_000);
        await act(async () => tick());
        expect(progress()).toBe("99");
        expect(host.textContent).toContain("仍在生成");
        agent.generation = undefined;
        studio.results = [result("new"), old];
        studio.busy = false;
        await render();
        expect(progress()).toBeUndefined();
        expect(host.querySelectorAll(".screen-dialog-result")).toHaveLength(2);
        expect(host.querySelectorAll(".screen-dialog-complete")).toHaveLength(1);
        expect(host.querySelector('.screen-dialog-result[aria-label="V02"] .screen-dialog-complete')?.textContent).toBe("100%");
        expect(studio.generate).not.toHaveBeenCalled();
    } finally {
        interval.mockRestore();
        clock.mockRestore();
    }
});

test.each(["generate", "refine"] as const)("准备图片时进度按时间增长，进入 %s 后继续计时", async (phase) => {
    const { studio, agent, render } = setup(ready);
    const start = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(start);
    const interval = spyOn(window, "setInterval");
    studio.busy = true;
    agent.generation = { phase: "prepare", startedAt: new Date(start).toISOString(), messageCount: 0, size: "720x1280" };
    try {
        await render();
        const pending = () => host.querySelector(".screen-dialog-pending")?.textContent;
        expect(pending()).toContain("正在准备图片");
        const tick = interval.mock.calls.find(([, delay]) => delay === 450)?.[0] as () => void;
        clock.mockReturnValue(start + 4_500);
        await act(async () => tick());
        expect(pending()).toContain("预估 10%");
        expect(host.querySelector<HTMLElement>('[role="progressbar"] > span')?.style.width).toBe("10%");
        agent.generation = { ...agent.generation, phase };
        await render();
        expect(pending()).toContain(phase === "refine" ? "正在精修图片" : "正在生成图片");
        expect(pending()).toContain("预估 10%");
        clock.mockReturnValue(start + 22_500);
        await act(async () => tick());
        expect(pending()).toContain("预估 50%");
    } finally {
        interval.mockRestore();
        clock.mockRestore();
    }
});

test("生图准备中显示占位，失败后撤掉进度，不为上传和保存画布显示生图框", async () => {
    const { studio, agent, render } = setup(ready);
    studio.busy = true;
    agent.generation = { messageCount: 0, size: "720x1280", phase: "prepare", startedAt: new Date().toISOString() };
    await render();
    expect(host.querySelector(".screen-dialog-pending")?.textContent).toContain("正在准备图片");
    agent.generation = undefined;
    studio.busy = false;
    studio.error = "生图失败";
    await render();
    expect(host.querySelector(".screen-dialog-result")).toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("生图失败");
    studio.busy = true;
    studio.statusText = "正在保存画布…";
    await render();
    expect(host.querySelector(".screen-dialog-pending")).toBeNull();
    studio.busy = false;
    studio.uploading = true;
    await render();
    expect(host.querySelector(".screen-dialog-pending")).toBeNull();
});

test("每张成图使用自己的画布入口，其他草稿的结果不会混入", async () => {
    const { studio, render } = setup({ scene: "ocean", space: "coral", productionStyle: "3D卡通", lighting: "noon" });
    const result = (id: string, draftId: string) => ({
        id,
        url: "blob:" + id,
        createdAt: "2026-01-01",
        snapshot: { draftId, agentMessageCount: 0, draft: { fields: studio.fields, model: "demo", step: 1 as const }, prompt: "whale", modelLabel: "F.1", createdAt: "2026-01-01" },
    });
    studio.results = [result("new", "main"), result("other", "from-1"), result("old", "main")];
    studio.selectedResultId = "new";
    await render();
    expect(host.querySelectorAll(".screen-dialog-result").length).toBe(2);
    await click("进入画布");
    expect(studio.openVersionInCanvas).toHaveBeenCalledWith("old");
    expect(studio.generate).not.toHaveBeenCalled();
});

test("选择预设不会清掉未发送的描述，发送新描述前不能误用旧稿生成", async () => {
    const { studio, render } = setup({ scene: "sea", space: "waves", lighting: "sunshine" });
    await render();
    await act(async () => {
        Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!.call(field(), "加一些珊瑚");
        field().dispatchEvent(new dom.Event("input", { bubbles: true }));
    });
    await click("3D卡通");
    expect(field().value).toBe("加一些珊瑚");
    expect(button("生成图片").disabled).toBe(true);
    expect(studio.generate).not.toHaveBeenCalled();
});

test("同一轮对话中断后续读任务，完成或改动请求后不复用上一轮", async () => {
    const { studio, send, render } = setup();
    const receipt = { clientOperationId: "op", taskId: "task", step: 2 };
    send.mockRejectedValueOnce(new ScreenAgentPendingError(receipt, new Error("连接中断")));
    await render();
    await ask("设计海底世界");
    expect(field().value).toBe("设计海底世界");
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

test("回执中断后改发另一条，仍按原顺序展示两次输入，未确认的内容不丢失", async () => {
    const { send, render } = setup({ productionStyle: "次世代写实" });
    const receipt = { clientOperationId: "op", taskId: "task", step: 3 };
    const pending = Promise.withResolvers<ScreenAgentReply>();
    send.mockImplementationOnce(async (_text, _history, _signal, _retry, onReceipt) => {
        onReceipt?.(receipt);
        return pending.promise;
    }).mockResolvedValueOnce({ reply: "好的，改成竹林。", patch: {} });
    const outgoing = () => [...host.querySelectorAll('.screen-dialog-message[data-role="user"]')].map((item) => item.textContent);
    await render();
    await ask("夜景");
    expect(outgoing()).toEqual(["夜景"]);
    await act(async () => {
        pending.reject(new ScreenAgentPendingError(receipt, new Error("连接中断")));
    });
    expect(outgoing()).toEqual(["夜景"]);
    expect(button("继续读取")).toBeDefined();
    await ask("改成竹林");
    expect(outgoing()).toEqual(["夜景", "改成竹林"]);
    expect(host.textContent).toContain("本轮未完成");
    expect(host.textContent).toContain("好的，改成竹林。");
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
        { role: "user", text: "给我一个主体建议", question: expect.stringContaining("制作风格") },
        { role: "assistant", text: answer.reply, proposal: answer.patch },
    ]);
    await click("只更新草稿");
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
        expect(host.textContent).toContain("草稿、参考素材或生成设置已变化");
        expect(host.textContent).not.toContain("只更新草稿");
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
    expect(host.querySelector('.screen-dialog-message[data-role="user"]')?.textContent).toBe("设计海底世界");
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

test("重试成功只留一轮，换草稿再返回恢复未发送原文，已发内容不再回填", async () => {
    const { studio, send, render } = setup({ productionStyle: "3D卡通", scene: "熊猫", space: "竹林", lighting: "午后" });
    studio.canvasId = "screen-a";
    const text = "帮我检查和蒙版的匹配程度";
    send.mockRejectedValueOnce(new Error("回复格式无效")).mockResolvedValueOnce({ reply: "折角附近建议留出余量。", patch: {} });
    await render();
    await ask(text);
    expect(field().value).toBe(text);
    expect(host.textContent).toContain("本轮未完成");
    await click("发送");
    expect(send.mock.calls[1][1]).toEqual([]);
    expect(host.querySelectorAll('.screen-dialog-message[data-role="user"]')).toHaveLength(1);
    expect(studio.onFieldsChange).not.toHaveBeenCalled();
    expect(field().value).toBe("");
    await enterText("原稿尚未发送");
    studio.activeDraft = "other";
    await render();
    expect(field().value).toBe("");
    studio.activeDraft = "main";
    await render();
    expect(field().value).toBe("原稿尚未发送");
    await ask(text);
    studio.activeDraft = "other";
    await render();
    studio.activeDraft = "main";
    await render();
    expect(field().value).toBe("");
});

test("异形屏不发送无关问题，也不允许填入草稿", async () => {
    const { send, render, studio } = setup();
    await render();
    await ask("成都天气怎么样？");
    expect(send).not.toHaveBeenCalled();
    expect(studio.onFieldsChange).not.toHaveBeenCalled();
    expect(host.querySelector("[role=alert]")?.textContent).toContain("异形屏制作");
});

test("画面描述弹窗关闭 X 回滚草稿，完成按钮校验必填并保留修改", async () => {
    const { render, studio } = setup();
    await render();
    const dialog = () => document.querySelector(".screen-agent-scene");
    const setScene = async (value: string) => {
        const input = dialog()!.querySelector<HTMLTextAreaElement>('[aria-required="true"]')!;
        await act(async () => {
            Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!.call(input, value);
            input.dispatchEvent(new dom.Event("input", { bubbles: true }));
        });
        await render();
    };
    const complete = async () => {
        const found = [...dialog()!.querySelectorAll("button")].find((item) => item.textContent?.replace(/\s/g, "") === "完成")!;
        await act(async () => found.click());
    };

    await click("编辑画面描述");
    expect(dialog()).not.toBeNull();
    await setScene("临时主题");
    expect(studio.fields.scene).toBe("临时主题");
    await act(async () => dialog()!.querySelector<HTMLButtonElement>(".ant-modal-close")!.click());
    expect(dialog()).toBeNull();
    expect(studio.fields.scene).toBe("海底世界");

    await click("编辑画面描述");
    await setScene("");
    await complete();
    expect(dialog()?.textContent).toContain("请填写画面主题后再完成");
    await setScene("确认后的主题");
    await complete();
    expect(dialog()).toBeNull();
    expect(studio.fields.scene).toBe("确认后的主题");
});

test("输入 @ 选中旧版底图后保留修改文字并高亮精修提示", async () => {
    const { render } = editFixture();
    await render();
    expect(host.querySelector(".screen-next-action")?.textContent).toContain("检查成图");
    field().focus();
    await enterText("提亮天空 @V01");
    expect(document.querySelector("[data-canvas-resource-mention-menu]")?.textContent).toContain("V01");
    await act(async () => {
        field().dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(host.querySelector(".screen-dialog-reference")?.textContent).toContain("V01");
    expect(field().value.trim()).toBe("提亮天空");
    await render();
    expect(host.querySelector(".screen-next-action")?.textContent).toContain("精修图片");
});
