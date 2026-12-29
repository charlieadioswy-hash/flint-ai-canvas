import { afterEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";

const dom = new Window({ url: "http://localhost/create" });
for (const [key, value] of Object.entries({
    window: dom,
    document: dom.document,
    navigator: dom.navigator,
    HTMLElement: dom.HTMLElement,
    HTMLInputElement: dom.HTMLInputElement,
    HTMLTextAreaElement: dom.HTMLTextAreaElement,
    Element: dom.Element,
    Node: dom.Node,
    Event: dom.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
}))
    Object.defineProperty(globalThis, key, { configurable: true, value });

let signedIn = false;
let confirmInstall = true;
const openAuth = mock(() => {});
const enqueue = mock(() => {});
const navigate = mock(() => {});
const warning = mock(() => {});
const account = () => ({ user: signedIn ? { id: "owner" } : null });
const installed = (id: string) => ({ skillId: id, skillName: id, isAdded: true, description: "" });
const mine = mock(async () => ({ skills: [installed("zen-drama-storyboard"), ...Array.from({ length: 9 }, (_, n) => installed("personal-" + n))] }));
const detail = mock(async (id: string) => ({ skill: { ...installed(id), isAdded: false } }));
const add = mock(async (id: string) => ({ skill: { ...installed(id), isAdded: confirmInstall } }));
mock.module("@/stores/use-config-store",()=>({useEffectiveConfig:()=>({}),selectableModelsByCapability:()=>["a::first","a::second","hidden::third"]}));
mock.module("@/services/api/request",()=>({http:{get:async()=>({enabled:true,default:"a::first",allowed:["a::first","a::second"]})}}));
mock.module("@/components/model-picker",()=>({ModelPicker:({value,onChange,modelFilter}:{value:string;onChange:(key:string)=>void;modelFilter:(key:string)=>boolean})=><button onClick={()=>onChange("a::second")}>{modelFilter("hidden::third")?"过滤错误":value}</button>}));
mock.module("react-i18next", () => ({ useTranslation: () => ({ t: (v: string) => v }) }));
mock.module("antd", () => ({ App: { useApp: () => ({ message: { warning } }) } }));
mock.module("react-router", () => ({ useNavigate: () => navigate }));
mock.module("@/hooks/use-auth-entry", () => ({ useAuthEntry: () => ({ openAuth }) }));
mock.module("@/lib/canvas/canvas-resource-references", () => ({ canvasNodeMentionToken: mock(), canvasResourceMentionToken: mock() }));
mock.module("@/lib/user-scope", () => ({ getActiveUserScope: () => (signedIn ? "owner" : "guest") }));
mock.module("@/lib/skill-access", () => ({ useSkillLibraryAccess: () => signedIn }));
mock.module("@/stores/use-user-store", () => ({ useUserStore: Object.assign((selector: (state: ReturnType<typeof account>) => unknown) => selector(account()), { getState: account }) }));
mock.module("@/stores/canvas/use-canvas-store", () => ({
    useCanvasStore: Object.assign(() => true, { getState: () => ({ createDraftProject: () => "test-canvas" }) }),
    canvasDraftNavigationState: () => ({}),
}));
mock.module("@/services/user-data-sync", () => ({ hasRemoteUserDataSyncSession: () => true }));
mock.module("@/services/api/skills", () => ({ addSkill: add, getSkill: detail, listAddedSkills: mine }));
mock.module("@/services/canvas-agent-entry", () => ({ queueCanvasAgentEntry: enqueue }));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { CreationAgentEntry } = await import("../../src/pages/create/creation-agent-entry");
const { homeStyles, skillGuides } = await import("../../src/pages/create/creation-agent-catalog");

let client: InstanceType<typeof QueryClient>;
let root: ReturnType<typeof createRoot>;
const host = document.body.appendChild(document.createElement("div"));
const flush = () =>
    act(async () => {
        await Bun.sleep(12);
    });
async function render(login: boolean) {
    signedIn = login;
    confirmInstall = true;
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    root = createRoot(host);
    await act(async () =>
        root.render(
            <QueryClientProvider client={client}>
                <CreationAgentEntry />
            </QueryClientProvider>,
        ),
    );
    await flush();
}
afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    for (const fn of [mine, detail, add, openAuth, enqueue, warning, navigate]) fn.mockClear();
});
const button = (name: string) => Array.from(host.querySelectorAll("button")).find((el) => el.getAttribute("aria-label") === name || el.textContent === name);
async function click(name: string) {
    const control = button(name);
    expect(control, name).toBeDefined();
    await act(async () => control!.click());
    await flush();
}

test("游客试选风格和填入示例均不读个人技能，切换风格不改草稿，发送时要求登录", async () => {
    await render(false);
    await click("导演分镜");
    await click("填入示例");
    await click("雨夜电影");
    await click("晴空手绘");
    expect(host.querySelector("textarea")?.value).toBe(skillGuides[0].example);
    expect(button("填入示例")).toBeUndefined();
    expect(button("移除风格 雨夜电影")).toBeUndefined();
    await click("移除风格 晴空手绘");
    await click("发送给 Agent");
    expect(openAuth).toHaveBeenCalledTimes(1);
    for (const fn of [mine, detail, add, enqueue, navigate]) expect(fn).not.toHaveBeenCalled();
});

test("已安装的技能直接选用，新增技能须主动安装，发送只携带真实 ID 与最后选择的风格", async () => {
    await render(true);
    await click("导演分镜");
    await click("填入示例");
    await click("角色设定");
    expect(add).not.toHaveBeenCalled();
    await click("添加并选用");
    expect(add).toHaveBeenCalledWith("zen-drama-assets");
    await click("高定红幕");
    await click("雨夜电影");
    await click("a::first");
    await click("发送给 Agent");
    expect(enqueue).toHaveBeenCalledWith("test-canvas", {
        text: [skillGuides[0].example, "", homeStyles[0].title, homeStyles[0].prompt].join("\n"),
        skillIds: ["zen-drama-storyboard", "zen-drama-assets"],
        files: [],
        autoSubmit: true,
        model:"a::second",
    });
    expect(navigate).toHaveBeenCalledTimes(1);
});

test("服务端未确认安装不选用，个人技能支持多选、移除和上限", async () => {
    await render(true);
    confirmInstall = false;
    await click("角色设定");
    await click("添加并选用");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("未能确认");
    expect(button("移除技能 zen-drama-assets")).toBeUndefined();
    await click("收起选择面板");
    for (let i = 0; i < 9; i++) {
        await click("技能");
        await click("我的");
        await click(`personal-${i}`);
    }
    expect(warning).toHaveBeenCalledTimes(1);
    expect(host.querySelectorAll('[aria-label^="移除技能"]')).toHaveLength(8);
    await click("移除技能 personal-0");
    expect(host.querySelectorAll('[aria-label^="移除技能"]')).toHaveLength(7);
});
