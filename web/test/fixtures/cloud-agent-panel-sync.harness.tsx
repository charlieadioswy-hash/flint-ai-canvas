import { afterAll, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import type { AgentEvent, AgentRun } from "@/services/api/agent";
import type { CloudAgentConversation, CloudAgentPendingSubmission } from "@/services/cloud-agent-conversations";
import type { AgentOutbox } from "@/lib/canvas/agent-outbox";
import type { Skill } from "@/services/api/skills";
import type { TextThinkingConfig } from "@/lib/text-thinking";
import type { AgentRequestTarget } from "@/lib/agent-page-context";
import type { AgentPrefillRequest } from "@/stores/use-global-agent-store";

const dom = new Window({ url: "http://localhost/" });
for (const [key, value] of Object.entries({
    window: dom,
    document: dom.document,
    navigator: dom.navigator,
    localStorage: dom.localStorage,
    HTMLElement: dom.HTMLElement,
    SVGElement: dom.SVGElement,
    Element: dom.Element,
    Node: dom.Node,
    Event: dom.Event,
    CustomEvent: dom.CustomEvent,
    ShadowRoot: dom.ShadowRoot,
    MutationObserver: dom.MutationObserver,
    ResizeObserver: dom.ResizeObserver,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    IS_REACT_ACT_ENVIRONMENT: true,
}))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const agent = await import("@/services/api/agent");
const history = await import("@/services/cloud-agent-conversations");
const awaitImportHistory = await import("@/services/cloud-agent-history");
// mock.module 会改写已导入模块的导出，先留住真实的目录读取。
const realRefreshCloudAgentConversations = awaitImportHistory.refreshCloudAgentConversations;
const skillsApi = await import("@/services/api/skills");
const { setActiveUserScope } = await import("@/lib/user-scope");
const { defaultModelCapabilityConfig } = await import("@/lib/model-capabilities");
const { useUserStore } = await import("@/stores/use-user-store");
const { useGlobalAgentStore } = await import("@/stores/use-global-agent-store");
const { workspaceAgentPage } = await import("@/lib/agent-page-context");
const { DEFAULT_CANVAS_APPEARANCE } = await import("@/lib/canvas/agent-appearance");
const { commitPublicAppearance } = await import("@/stores/use-appearance-store");
const { createModelChannel, defaultConfig, normalizeConfigSnapshot, useConfigStore } = await import("@/stores/use-config-store");
const { ApiError } = await import("@/services/api/request");

let local: CloudAgentConversation[] = [];
let remote: CloudAgentConversation[] = [];
let activeId = "";
let pending: CloudAgentPendingSubmission | null = null;
let refreshOverride: (() => Promise<CloudAgentConversation[]>) | undefined;
let loadOverride: ((id: string) => Promise<CloudAgentConversation>) | undefined;
const conversationLoads: Array<{ id: string; scope: string }> = [];
const subscriptions: Array<{ id: string; after: number; event: (event: AgentEvent) => void; connection: (status: string) => void; closed: boolean }> = [];
const sent: string[] = [];
const interjected: string[] = [];
const canceled: string[] = [];
const sendInputs: Array<Record<string, any>> = [];
const createInputs: Array<Record<string, any>> = [];
let sendFailure: Error | undefined;
let capabilitiesOverride: (() => Promise<unknown>) | undefined;
let sendOverride: (() => Promise<{ run: AgentRun }>) | undefined;
let createOverride: ((input: any) => Promise<{ run: AgentRun }>) | undefined;
let interjectionFailure: Error | undefined;
let interjectionOverride: (() => Promise<{ accepted: boolean; pending: number }>) | undefined;
const outboxes = new Map<string, AgentOutbox>();
let outboxLoadOverride: ((id: string) => Promise<AgentOutbox | null>) | undefined;
// 新建画布首次保存前服务端没有这块画布：偏好要等 prepareCanvasForCloudAction 落库后才读得到。
let draftCanvasUntilPrepared = false;
let canvasPrepared = false;
const cloudCalls: string[] = [];
const skillRequests: string[] = [];
const refreshRequests: Array<{ observedConversationIds?: string[]; canvasId?: string }> = [];
let generated = 0;
let composer: Record<string, any>;
let header: Record<string, any>;
let conversationUI: Record<string, any>;
let historyUI: Record<string, any>;
let controls: Record<string, any>;
let outboxUI: Record<string, any>;
let settingsUI: { initialSection?: string; initialMcpTab?: string; onBack: () => void } | undefined;
let questionUI: Record<string, any> | undefined;
let addedSkills: Skill[] = [];
let modelPicker: { value: string; onChange: (model: string) => void };
const silent = () => {};
// Provide the platform model directory without a network request in this isolated panel test.
const { selectableModelsByCapability } = await import("@/stores/use-config-store");
mock.module("@/hooks/use-creation-agent-models", () => ({
    useCreationAgentModels(config: typeof defaultConfig) {
        const models = selectableModelsByCapability(config, "text");
        return { models, preferred: models.includes(config.textModel) ? config.textModel : models[0] || "", issue: "", loading: false };
    },
}));
mock.module("file-saver", () => ({ saveAs: silent }));
const MotionBox = ({ children, className, style }: any) => (
    <div className={className} style={style}>
        {children}
    </div>
);
mock.module("motion/react", () => ({ AnimatePresence: ({ children }: any) => children, motion: { aside: MotionBox, div: MotionBox }, useReducedMotion: () => true }));
mock.module("antd", () => ({
    App: { useApp: () => ({ message: { info: silent, error: silent, warning: silent, success: silent } }) },
    Dropdown: ({ children }: any) => children,
    Button: ({ children, loading: _loading, icon, size: _size, ...props }: any) => (
        <button {...props}>
            {icon}
            {children}
        </button>
    ),
}));
mock.module("@/services/api/agent", () => ({
    ...agent,
    getAgentProfile: async () => {
        cloudCalls.push("profile");
        if (draftCanvasUntilPrepared && !canvasPrepared) throw new Error("画布不存在或尚未保存到服务端，请先完成画布同步");
        return { revision: "profile", hash: "hash", layers: [] };
    },
    getAgentCapabilities: async () => (capabilitiesOverride ? capabilitiesOverride() : { permissionModes: ["request_approval"], skills: true }),
    subscribeAgentEvents: (id: string, event: (event: AgentEvent) => void, options: any) => {
        const subscription = { id, after: options.after, event, connection: options.onConnectionChange, closed: false };
        subscriptions.push(subscription);
        options.onConnectionChange("connected");
        return () => {
            subscription.closed = true;
        };
    },
    sendAgentMessage: async (id: string, input: any) => {
        sent.push(id);
        sendInputs.push(input);
        if (sendFailure) throw sendFailure;
        if (sendOverride) return sendOverride();
        return { run: { ...makeRun("submitted-child"), canvasId: input.canvasId, pageContext: input.pageContext, parentId: id, userPrompt: input.prompt, idempotencyKey: input.idempotencyKey } };
    },
    createAgentRun: async (input: any) => {
        generated++;
        createInputs.push(input);
        if (createOverride) return createOverride(input);
        throw new Error("不应新建独立轮次");
    },
    sendAgentInterjection: async (id: string) => {
        interjected.push(id);
        if (interjectionFailure) throw interjectionFailure;
        return interjectionOverride ? interjectionOverride() : { accepted: true, pending: 1 };
    },
    cancelAgentRun: async (id: string) => {
        canceled.push(id);
        throw new Error("测试禁止取消已有任务");
    },
    decideAgentApproval: async () => {
        generated++;
        throw new Error("测试禁止审批");
    },
}));
mock.module("@/services/cloud-agent-conversations", () => ({
    ...history,
    loadCloudAgentConversations: async (scope: string) => (scope === "sync-user" ? { version: 1, activeId, conversations: local } : { version: 1, activeId: null, conversations: [] }),
    saveCloudAgentConversations: async (id: string, conversations: CloudAgentConversation[], scope: string) => {
        if (scope !== "sync-user") return;
        activeId = id;
        local = conversations;
    },
    loadCloudAgentPendingSubmission: async (_id: string, scope: string) => (scope === "sync-user" ? pending : null),
    saveCloudAgentPendingSubmission: async (_id: string, value: CloudAgentPendingSubmission, scope: string) => {
        if (scope !== "sync-user") throw new Error("不能向其他账号保存原请求");
        pending = value;
    },
    clearCloudAgentPendingSubmission: async (_id: string, scope: string) => {
        if (scope !== "sync-user") throw new Error("不能清除其他账号原请求");
        pending = null;
    },
}));
mock.module("@/services/cloud-agent-history", () => ({
    ...awaitImportHistory,
    refreshCloudAgentConversations: async (options: any) => {
        refreshRequests.push(options);
        if (options.scope !== "sync-user") return [];
        // 草稿画布落库前，如果发出目录请求，服务端会返回 404。
        if (draftCanvasUntilPrepared && !canvasPrepared) {
            const missing = async () => {
                throw new ApiError("画布不存在", { status: 404, code: 404, reason: "not_found" });
            };
            return realRefreshCloudAgentConversations({ ...options, observedConversationIds: [], client: { listConversations: missing, getConversation: missing, listRuns: missing, getRun: missing } });
        }
        return refreshOverride ? refreshOverride() : remote;
    },
    loadCloudAgentConversation: async (id: string, options: { scope: string }) => {
        conversationLoads.push({ id, scope: options.scope });
        if (options.scope !== "sync-user") throw new ApiError("对话不存在", { status: 404 });
        return loadOverride ? loadOverride(id) : remote.find((item) => item.serverConversationId === id)!;
    },
}));
mock.module("@/services/api/skills", () => ({
    ...skillsApi,
    listSkillPresets: async () => {
        skillRequests.push("presets");
        return { presets: [] };
    },
    listSkills: async ({ scope }: { scope: string }) => {
        skillRequests.push(scope);
        return { skills: [] };
    },
    listAddedSkills: async () => {
        skillRequests.push("installed");
        return { skills: addedSkills };
    },
    listSkillLibraryCategories: async () => ({ categories: [] }),
    addSkill: async () => {
        throw new Error("不应安装技能");
    },
}));
mock.module("@/services/user-data-sync", () => ({
    prepareCanvasForCloudAction: async (canvasId: string) => {
        cloudCalls.push("prepare");
        canvasPrepared = true;
        const { canvas, setCanvas } = useGlobalAgentStore.getState();
        if (canvas?.canvasId === canvasId && !canvas.hasCloudRevision) setCanvas({ ...canvas, hasCloudRevision: true });
    },
    applyAgentCanvasPatches: async () => {},
    refreshCanvasAfterAgent: async () => {},
}));
mock.module("@/components/skills/skill-curation-browser", () => ({ useSkillCuration: () => ({ curation: null }), curationQuery: () => ({}) }));
mock.module("@/components/model-picker", () => ({
    ModelPicker: (props: typeof modelPicker) => {
        modelPicker = props;
        return null;
    },
}));
mock.module("@/components/canvas/canvas-cloud-agent-chat-ui", () => ({
    AGENT_SCENE_DEFS: [],
    parseCloudAgentFormAnswer: () => undefined,
    AgentChatComposer: (props: any) => {
        composer = props;
        return (
            <>
                {props.left}
                {props.tray}
                {props.submitAccessory}
                <textarea aria-label="草稿" value={props.prompt} readOnly />
            </>
        );
    },
    AgentPlanBar: () => null,
    AgentQuestionBar: (props: any) => {
        questionUI = props;
        const draftKey = `2:${props.question.options[1]?.label}`;
        return <input data-testid="question-option-draft" value={props.replyOptionDrafts?.values[draftKey] || ""} onChange={(event) => props.replyOptionDrafts?.onChange(draftKey, event.target.value)} />;
    },
    AgentSceneCapsules: () => null,
}));
mock.module("@/components/canvas/canvas-cloud-agent-panel-parts", () => ({
    AgentLauncher: (props: any) =>
        props.hidden ? null : (
            <button aria-label="打开 Agent" onClick={props.onOpen}>
                打开 Agent
            </button>
        ),
    AgentContextRing: () => null,
    ComposerControls: (props: any) => {
        controls = props;
        return null;
    },
    AgentHeader: (props: any) => {
        header = props;
        return <div>{props.statusLabel}</div>;
    },
    AgentConversation: (props: any) => {
        conversationUI = props;
        return (
            <div data-testid="conversation">
                {props.messages.map((item: any) => (
                    <div key={item.id}>{item.text}</div>
                ))}
            </div>
        );
    },
    AgentHistory: (props: any) => {
        historyUI = props;
        return <div>历史</div>;
    },
}));
mock.module("@/components/canvas/canvas-agent-skill-library-modal", () => ({ CanvasAgentSkillLibraryModal: () => null }));
mock.module("@/components/skills/skill-recommendations-modal", () => ({ SkillRecommendationsModal: () => null }));
mock.module("@/components/canvas/canvas-cloud-agent-settings", () => ({
    CanvasCloudAgentSettings: (props: NonNullable<typeof settingsUI>) => {
        settingsUI = props;
        return null;
    },
    agentPermissionLabel: (mode: string) => mode,
}));
mock.module("@/components/canvas/canvas-cloud-agent-composer", () => ({ AgentContextChip: () => null }));
mock.module("@/services/cloud-agent-outbox", () => ({
    loadCloudAgentOutbox: async (id: string) => (outboxLoadOverride ? outboxLoadOverride(id) : outboxes.get(id) || null),
    saveCloudAgentOutbox: async (id: string, value: AgentOutbox) => {
        outboxes.set(id, structuredClone(value));
    },
    clearCloudAgentOutbox: async (id: string) => outboxes.delete(id),
}));
mock.module("@/components/canvas/canvas-cloud-agent-outbox", () => ({
    AgentOutboxTray: (props: any) => {
        outboxUI = props;
        return <div data-testid="outbox">{props.outbox.items.map((item: any) => item.text).join("\n")}</div>;
    },
}));
mock.module("@/components/canvas/use-agent-panel-layout", () => ({ useAgentPanelLayout: () => ({ style: {}, pointerHandlers: {}, reset: silent, onResizeKeyDown: silent }) }));

const { CanvasCloudAgentPanel } = await import("@/components/canvas/canvas-cloud-agent-panel");
function makeRun(id: string, status: AgentRun["status"] = "completed"): AgentRun {
    return { id, conversationId: "shared-session", canvasId: "shared-canvas", status, userPrompt: `用户-${id}`, permissionMode: "request_approval", createdAt: "2026-10-23T01:00:00Z", updatedAt: `2026-10-23T01:00:0${id.length}Z`, revision: 1 };
}
function chat(id: string, latest: AgentRun | null): CloudAgentConversation {
    return {
        id,
        serverConversationId: latest?.conversationId,
        run: latest,
        lastEventSeq: 4,
        runs: latest ? [latest] : [],
        title: id,
        messages: latest
            ? [
                  { id: `user-${latest.id}`, role: "user", text: latest.userPrompt! },
                  { id: `assistant-${latest.id}`, role: "assistant", text: `结果-${latest.id}` },
              ]
            : [],
        permissionMode: "request_approval",
        createdAt: "2026-10-23T01:00:00Z",
        updatedAt: "2026-10-23T01:00:00Z",
    };
}
const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 10));
};
const focus = async () => {
    await act(async () => {
        window.dispatchEvent(new Event("focus"));
        await settle();
    });
};
// 面板合并写入本机对话缓存；断言缓存前先触发与页面隐藏相同的立即写入（缓存 mock 同步落盘）。
const persist = async () => {
    await act(async () => {
        window.dispatchEvent(new Event("pagehide"));
    });
};
function composerMenuItem(key: string) {
    const items = composer.addMenu.items as Array<{ key?: string; label?: string; onClick?: () => void }>;
    const item = items.find((candidate) => candidate.key === key);
    expect(item?.onClick, `找不到操作：${key}`).toBeDefined();
    return item!;
}
type MountOptions = {
    localConversations?: CloudAgentConversation[];
    initialOutbox?: AgentOutbox;
    outboxLoad?: (id: string) => Promise<AgentOutbox | null>;
    createRun?: (input: any) => Promise<{ run: AgentRun }>;
    loadConversation?: (id: string) => Promise<CloudAgentConversation>;
    offline?: boolean;
    strictMode?: boolean;
    initiallyOpen?: boolean;
    hidden?: boolean;
    skills?: Skill[];
    draftCanvas?: boolean;
};
async function mount(
    initial: CloudAgentConversation,
    cloud: CloudAgentConversation[],
    initialPending: CloudAgentPendingSubmission | null = null,
    context?: AgentRequestTarget | MountOptions,
    initialPrefill?: Omit<AgentPrefillRequest, "id">,
    draftOptions: MountOptions = {},
) {
    const target = context && "canvasId" in context ? context : { canvasId: "shared-canvas" };
    const options = context && !("canvasId" in context) ? context : draftOptions;
    draftCanvasUntilPrepared = Boolean(options.draftCanvas);
    canvasPrepared = false;
    cloudCalls.length = 0;
    skillRequests.length = 0;
    addedSkills = options.skills || [];
    local = options.localConversations || [initial];
    activeId = initial.id;
    remote = cloud;
    pending = initialPending;
    refreshOverride = undefined;
    loadOverride = options.loadConversation;
    conversationLoads.length = 0;
    sent.length = 0;
    interjected.length = 0;
    canceled.length = 0;
    sendInputs.length = 0;
    createInputs.length = 0;
    sendFailure = undefined;
    capabilitiesOverride = undefined;
    sendOverride = undefined;
    interjectionFailure = undefined;
    interjectionOverride = undefined;
    createOverride = options.createRun;
    outboxes.clear();
    if (options.initialOutbox) outboxes.set(initial.id, options.initialOutbox);
    outboxLoadOverride = options.outboxLoad;
    outboxUI = undefined!;
    settingsUI = undefined;
    questionUI = undefined;
    Object.defineProperty(navigator, "onLine", { configurable: true, value: !options.offline });
    generated = 0;
    subscriptions.length = 0;
    refreshRequests.length = 0;
    setActiveUserScope("sync-user");
    useUserStore.setState({ hydrated: true, user: { id: "sync-user", username: "test", displayName: "test", role: "user", status: "active" } });
    configureModels(false);
    useGlobalAgentStore.setState({
        open: options.initiallyOpen ?? true,
        canvas: target.canvasId ? { canvasId: target.canvasId, hasCloudRevision: !options.draftCanvas, nodeCount: 2, selectedNodeIds: [], references: [] } : null,
        page: target.pageContext ? { context: target.pageContext, label: "第 1 集 · 镜头 1" } : null,
        prefillRequest: null,
    });
    if (initialPrefill) useGlobalAgentStore.getState().requestPrefill(initialPrefill);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const renderPanel = (hidden = options.hidden ?? false) => (
        <MemoryRouter>
            {options.strictMode ? (
                <React.StrictMode>
                    <CanvasCloudAgentPanel hidden={hidden} />
                </React.StrictMode>
            ) : (
                <CanvasCloudAgentPanel hidden={hidden} />
            )}
        </MemoryRouter>
    );
    await act(async () => {
        root.render(renderPanel());
        await settle();
    });
    return {
        host,
        root,
        setHidden: async (hidden: boolean) => {
            await act(async () => {
                root.render(renderPanel(hidden));
                await settle();
            });
        },
        close: async () => {
            await act(async () => root.unmount());
            host.remove();
        },
    };
}
afterAll(() => dom.happyDOM.abort());

test("本机上次停在旧短剧会话时恢复画布会话，历史列表和续发均不带短剧绑定", async () => {
    const retired = chat("retired-drama", { ...makeRun("retired-run", "running"), conversationId: "retired-session", canvasId: undefined, dramaProjectId: "old-project" });
    const canvas = chat("canvas-local", makeRun("canvas-parent"));
    const mounted = await mount(retired, [canvas], null, { localConversations: [retired, canvas] });
    try {
        expect(conversationUI.messages.some((message: any) => message.text === "结果-canvas-parent")).toBe(true);
        expect(subscriptions.every((entry) => entry.id !== "retired-run")).toBe(true);
        await act(async () => {
            header.onHistory();
            await settle();
        });
        expect(historyUI.conversations.map((entry: CloudAgentConversation) => entry.id)).toEqual([canvas.id]);
        await act(async () => {
            historyUI.onBack();
            await settle();
        });
        await act(async () => composer.onPromptChange("继续调整这个画布"));
        await act(async () => {
            composer.onSubmit();
            await settle();
        });
        expect(sent).toEqual(["canvas-parent"]);
        expect(sendInputs[0]).toMatchObject({ canvasId: "shared-canvas", prompt: "继续调整这个画布", contextScope: ["canvas"] });
        expect(sendInputs[0]).not.toHaveProperty("dramaProjectId");
        await persist();
        expect(local.some((entry) => entry.id === retired.id)).toBe(true);
        expect(generated).toBe(0);
    } finally {
        await mounted.close();
    }
});

test("仅有旧短剧草稿时新建空画布对话，保留旧记录且不自动提交", async () => {
    const retired = { ...chat("retired-draft", null), localNewCanvasId: "drama:old-project", draft: "旧引导草稿" };
    const mounted = await mount(retired, []);
    try {
        expect(activeId).not.toBe(retired.id);
        expect(composer.prompt).toBe("");
        expect(conversationUI.messages).toHaveLength(0);
        expect(local.find((entry) => entry.id === retired.id)?.draft).toBe("旧引导草稿");
        expect(createInputs).toHaveLength(0);
        expect(sent).toHaveLength(0);
    } finally {
        await mounted.close();
    }
});

test("短剧页隐藏通用画布 Agent 时仍接收 SSE，回到画布恢复原会话和打开状态", async () => {
    const active = chat("canvas-background", makeRun("canvas-running", "running"));
    const mounted = await mount(active, [active]);
    try {
        const observation = subscriptions.at(-1)!;
        const count = subscriptions.length;
        expect(mounted.host.querySelector(".canvas-agent-panel")).not.toBeNull();
        await mounted.setHidden(true);
        expect(mounted.host.querySelector(".canvas-agent-panel")).toBeNull();
        expect(useGlobalAgentStore.getState().open).toBe(true);
        expect(observation.closed).toBe(false);
        expect(subscriptions).toHaveLength(count);
        await act(async () => {
            observation.event({ eventId: "while-hidden", runId: active.run!.id, seq: 5, type: "assistant_delta", payload: { messageId: "background-answer", text: "后台仍然接收结果" }, createdAt: active.updatedAt });
        });
        await mounted.setHidden(false);
        expect(mounted.host.textContent).toContain("后台仍然接收结果");
        expect(useGlobalAgentStore.getState().open).toBe(true);
        expect(subscriptions).toHaveLength(count);
        expect(canceled).toHaveLength(0);
        expect(generated).toBe(0);
    } finally {
        await mounted.close();
    }
});

test("隐藏期间不消费新的画布预填、不响应快捷键，返回后只填入一次", async () => {
    const mounted = await mount(chat("hidden-canvas", null), [], null, { hidden: true, initiallyOpen: false, strictMode: true });
    try {
        await act(async () => {
            const canvas = useGlobalAgentStore.getState().canvas!;
            useGlobalAgentStore.getState().setCanvas({ ...canvas, prefillRequest: { id: 91, text: "稍后才填入的要求" } });
            window.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "j", ctrlKey: true }));
            await settle();
        });
        expect(useGlobalAgentStore.getState().open).toBe(false);
        expect(mounted.host.textContent).toBe("");
        expect(generated).toBe(0);
        await mounted.setHidden(false);
        await act(async () => {
            window.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "j", ctrlKey: true }));
            await settle();
        });
        expect(useGlobalAgentStore.getState().open).toBe(true);
        expect(composer.prompt).toBe("稍后才填入的要求");
        await mounted.setHidden(true);
        await mounted.setHidden(false);
        expect(composer.prompt).toBe("稍后才填入的要求");
        expect(sent).toHaveLength(0);
    } finally {
        await mounted.close();
    }
});

test("创作入口带入独立画布对话、技能和图片草稿，上传完成前阻止发送且不自动计费", async () => {
    const skill = { skillId: "director-skill", skillName: "导演技能", description: "分镜编排", isAdded: true } as Skill;
    const previous = { ...chat("previous-chat", null), draft: "原会话未发送的内容" };
    const mounted = await mount(previous, [], null, { hidden: true, strictMode: true, skills: [skill] });
    const file = new File(["test-image"], "参考.png", { type: "image/png" });
    const inserted: File[][] = [];
    try {
        await act(async () => {
            useGlobalAgentStore.getState().setCanvas({
                ...useGlobalAgentStore.getState().canvas!,
                insertAgentFiles: (files) => {
                    inserted.push(files);
                    return ["entry-reference"];
                },
                prefillRequest: {
                    id: 93,
                    text: "请围绕参考图创作",
                    entryDraft: { canvasId: "shared-canvas", scope: "sync-user", userId: "sync-user", text: "请围绕 @[attachment:source-image] 创作 @[skill:director-skill]", skillIds: ["director-skill"], files: [{ id: "source-image", file }] },
                },
            });
            await settle();
        });
        expect(inserted).toHaveLength(0);
        await mounted.setHidden(false);
        expect(inserted).toEqual([[file]]);
        expect(composer.prompt).toBe("请围绕 @[node:entry-reference] 创作 @[skill:director-skill]");
        expect(composerMenuItem("skills").label).toContain("已固定 1 个");
        expect(composer.attachments).toHaveLength(1);
        expect(composer.attachments[0].nodeId).toBe("entry-reference");
        expect(composer.blockReason).toBe("图片还在上传，传完再发送");
        expect(generated).toBe(0);
        expect(sent).toHaveLength(0);
        await persist();
        expect(activeId).not.toBe(previous.id);
        expect(local.find((item) => item.id === previous.id)?.draft).toBe(previous.draft);
        expect(local.find((item) => item.id === activeId)?.skillIds).toEqual(["director-skill"]);
        await mounted.setHidden(true);
        await mounted.setHidden(false);
        expect(inserted).toHaveLength(1);
        expect(generated).toBe(0);
    } finally {
        await mounted.close();
    }
});

test("等待恢复的入口草稿不能填入其他画布或账号", async () => {
    const previous = { ...chat("safe-entry-chat", null), draft: "当前会话草稿" };
    const mounted = await mount(previous, []);
    let inserted = 0;
    try {
        for (const [index, mismatch] of [{ canvasId: "another-canvas" }, { scope: "another-scope" }, { userId: "another-user" }].entries()) {
            await act(async () => {
                useGlobalAgentStore.getState().setCanvas({
                    ...useGlobalAgentStore.getState().canvas!,
                    insertAgentFiles: () => {
                        inserted++;
                        return [];
                    },
                    prefillRequest: { id: 94 + index, text: "其他范围的草稿", entryDraft: { canvasId: "shared-canvas", scope: "sync-user", userId: "sync-user", text: "其他范围的草稿", skillIds: [], files: [], ...mismatch } },
                });
                await settle();
            });
            expect(composer.prompt).toBe(previous.draft);
        }
        expect(inserted).toBe(0);
        expect(generated).toBe(0);
        expect(sent).toHaveLength(0);
    } finally {
        await mounted.close();
    }
});

function configureModels(ambiguous: boolean, thinking?: TextThinkingConfig) {
    const entry = (id: string, model: string, price: number) =>
        createModelChannel({
            id,
            scope: "system",
            models: [model],
            modelCosts: [
                {
                    model,
                    channelModelId: `${id}-${model}`,
                    capability: "text",
                    billingMode: "fixed_request",
                    unitPriceMicrocredits: price,
                    capabilityConfig: thinking ? { version: 1, text: { ...defaultModelCapabilityConfig().text!, thinking } } : undefined,
                },
            ],
        });
    const channels = [entry("paid-channel", "paid-model", 10_000_000), entry("local-test", "local-agent-test", 0), ...(ambiguous ? [entry("another-test", "local-agent-test", 0)] : [])];
    const config = normalizeConfigSnapshot({ config: { ...defaultConfig, channels, textModel: "paid-channel::paid-model", model: "paid-channel::paid-model" } }).config;
    useConfigStore.setState({ config });
}

test("站点外观页的输入提示使用已保存的助手名称并随保存更新", async () => {
    commitPublicAppearance({ canvas: { ...DEFAULT_CANVAS_APPEARANCE, agentName: "星河助手" } });
    const mounted = await mount(chat("local", null), [], null, { canvasId: "" });
    try {
        const page = workspaceAgentPage("/admin/settings/appearance", { admin: true, features: useUserStore.getState().features });
        await act(async () => useGlobalAgentStore.getState().setPage(page ?? null));
        expect(composer.placeholder).toBe("问问站点外观怎么用，或告诉星河助手你要做什么…");

        await act(async () => {
            commitPublicAppearance({ canvas: { ...DEFAULT_CANVAS_APPEARANCE, agentName: "绘境Agent" } });
        });
        expect(composer.placeholder).toBe("问问站点外观怎么用，或告诉绘境Agent你要做什么…");
    } finally {
        await mounted.close();
        commitPublicAppearance();
    }
});

test("普通聊天和窗口聚焦跳过技能查询，输入技能快捷键才读取已装技能", async () => {
    const mounted = await mount(chat("local", null), []);
    try {
        await act(async () => composer.onPromptChange("你好"));
        await focus();
        expect(skillRequests).toEqual([]);
        await act(async () => composer.onPromptChange("/"));
        expect(skillRequests).toEqual(["installed"]);
        await act(async () => composer.onPromptChange("/分镜"));
        expect(skillRequests).toEqual(["installed"]);
        await act(async () => composerMenuItem("skills").onClick!());
        expect(skillRequests).toContain("presets");
        expect(skillRequests).toContain("created");
    } finally {
        await mounted.close();
    }
});

test("输入区菜单可打开连接器管理或市场，返回后保留草稿", async () => {
    const mounted = await mount(chat("local", null), []);
    try {
        await act(async () => composer.onPromptChange("保留画布草稿"));
        const destinations = [
            ["connections", "管理连接器"],
            ["market", "浏览插件市场"],
        ];
        for (const [destination, label] of destinations) {
            const item = composerMenuItem(destination);
            expect(item.label).toBe(label);
            await act(async () => item.onClick!());
            expect(settingsUI?.initialSection).toBe("mcp");
            expect(settingsUI?.initialMcpTab).toBe(destination);
            await act(async () => settingsUI!.onBack());
            expect(composer.prompt).toBe("保留画布草稿");
        }
    } finally {
        await mounted.close();
    }
});

test("手机空缓存接续同画布桌面会话，审批被另一端处理后自动收敛且不重复提交", async () => {
    const waiting = makeRun("desktop", "waiting_approval");
    waiting.approval = { approvalId: "approval-one", call: { id: "call", function: { name: "generate_media", arguments: "{}" } } };
    const mounted = await mount(chat("new-phone", null), [chat("server", waiting)]);
    try {
        expect(conversationUI.messages.map((item: any) => item.text)).toContain("结果-desktop");
        expect(conversationUI.approval.approvalId).toBe("approval-one");
        expect(subscriptions.at(-1)).toMatchObject({ id: "desktop", after: 4 });
        await act(async () => {
            conversationUI.onApprovalReasonChange("手机保留的理由");
        });
        await focus();
        expect(conversationUI.approval.reason).toBe("手机保留的理由");
        const observation = subscriptions.at(-1)!;
        await act(async () => {
            observation.event({ eventId: "decision", runId: "desktop", seq: 5, type: "approval_decided", payload: { approvalId: "approval-one", decision: "approve" }, createdAt: waiting.updatedAt });
            observation.event({ eventId: "status", runId: "desktop", seq: 6, type: "run_status", payload: { status: "running", revision: 2 }, createdAt: waiting.updatedAt });
        });
        expect(conversationUI.approval).toBeNull();
        await persist();
        expect(local.find((item) => item.id === "server")?.lastEventSeq).toBe(6);
        expect(generated).toBe(0);
    } finally {
        await mounted.close();
    }
});

test("旧轮次结束后仍发现手机新轮次，电脑下一条消息使用最新 child 续接", async () => {
    const first = chat("desktop-local", makeRun("first"));
    const mounted = await mount(first, [chat("server", makeRun("first"))]);
    try {
        expect(refreshRequests.some((item) => item.canvasId === "shared-canvas" && item.observedConversationIds?.includes("shared-session"))).toBe(true);
        remote = [chat("server", { ...makeRun("second"), parentId: "first" })];
        await focus();
        expect(conversationUI.messages.map((item: any) => item.text)).toContain("结果-second");
        expect(subscriptions.find((item) => item.id === "first")?.closed).toBe(true);
        expect(subscriptions.at(-1)?.id).toBe("second");
        await act(async () => {
            subscriptions.find((item) => item.id === "first")!.event({ eventId: "late-old-event", runId: "first", seq: 5, type: "assistant_delta", payload: { messageId: "old-output", text: "不应出现在新轮次" }, createdAt: first.updatedAt });
        });
        expect(conversationUI.messages.map((item: any) => item.text)).not.toContain("不应出现在新轮次");
        await act(async () => {
            composer.onPromptChange("电脑接着这一轮继续");
        });
        await act(async () => {
            composer.onSubmit();
            await settle();
        });
        expect(sent).toEqual(["second"]);
        expect(generated).toBe(0);
        expect(pending).toBeNull();
    } finally {
        await mounted.close();
    }
});

test("草稿画布落库前跳过对话目录，首条消息先保存画布并恢复目录查询", async () => {
    const mounted = await mount(chat("draft-canvas", makeRun("first")), [], null, undefined, undefined, { draftCanvas: true });
    try {
        expect(cloudCalls).toEqual(["profile"]);
        await focus();
        expect(refreshRequests.length).toBeGreaterThan(0);
        expect(refreshRequests.every((request) => request.canvasId === undefined)).toBe(true);
        await act(async () => {
            composer.onPromptChange("生成2个小海獭的图片");
        });
        await act(async () => {
            composer.onSubmit();
            await settle();
        });
        expect(cloudCalls).toEqual(["profile", "prepare", "profile"]);
        expect(refreshRequests.some((request) => request.canvasId === "shared-canvas")).toBe(true);
        expect(sent).toEqual(["first"]);
        expect(sendInputs[0]?.profileRevision).toBe("profile");
        expect(generated).toBe(0);
    } finally {
        await mounted.close();
    }
});

test("新建草稿画布上排队的消息，在本轮结束后自动发出，不会一直显示正在准备", async () => {
    const initial = chat("draft-queued", makeRun("working", "running"));
    const mounted = await mount(initial, [initial], null, undefined, undefined, { draftCanvas: true });
    try {
        await act(async () => composer.onPromptChange("生成2个小海獭的图片"));
        await act(async () => {
            composer.onSubmit();
            await settle();
        });
        expect(composer.tray.props.outbox.items).toHaveLength(1);
        expect(sendInputs).toHaveLength(0);
        await act(async () => {
            subscriptions.at(-1)!.event({ eventId: "finished", runId: "working", seq: 5, type: "run_status", payload: { status: "completed" }, createdAt: initial.updatedAt });
            await settle();
        });
        expect(cloudCalls).toEqual(["profile", "prepare", "profile"]);
        expect(sendInputs).toHaveLength(1);
        expect(sendInputs[0]?.profileRevision).toBe("profile");
        expect(composer.tray?.props.outbox.items ?? []).toHaveLength(0);
    } finally {
        await mounted.close();
    }
});

test("云端发现不能替换未提交草稿，明确新建后不会重新接回旧会话", async () => {
    const initial = { ...chat("phone-draft", null), draft: "尚未发送的草稿" };
    const mounted = await mount(initial, [chat("server", makeRun("desktop"))]);
    try {
        expect(composer.prompt).toBe("尚未发送的草稿");
        expect(conversationUI.messages).toHaveLength(0);
        await act(async () => {
            header.onNew();
            await settle();
        });
        expect(composer.prompt).toBe("");
        await persist();
        expect(local.some((item) => item.id === "phone-draft" && item.draft === "尚未发送的草稿")).toBe(true);
        await focus();
        expect(conversationUI.messages).toHaveLength(0);
        await persist();
        expect(local.find((item) => item.id === activeId)?.localNewCanvasId).toBe("shared-canvas");
        expect(generated).toBe(0);
    } finally {
        await mounted.close();
    }
});

test("旧账号云端请求迟到时不得写入已切换账号的面板", async () => {
    const mounted = await mount(chat("safe-local", null), []);
    try {
        let release: ((value: CloudAgentConversation[]) => void) | undefined;
        refreshOverride = () =>
            new Promise((resolve) => {
                release = resolve;
            });
        await act(async () => {
            window.dispatchEvent(new Event("focus"));
            await settle();
        });
        expect(release).toBeDefined();
        await act(async () => {
            setActiveUserScope("other-user");
            useUserStore.setState({ user: { id: "other-user", username: "other", displayName: "other", role: "user", status: "active" } });
            release!([chat("old-account-secret", makeRun("secret"))]);
            await settle();
        });
        expect(conversationUI.messages.map((item: any) => item.text)).not.toContain("结果-secret");
        await persist();
        expect(local.some((item) => item.serverConversationId === "shared-session")).toBe(false);
    } finally {
        await mounted.close();
    }
});

test("手选同画布较早历史后不被其他会话抢走，但仍能跟随所选会话的新轮次", async () => {
    const earlier = chat("earlier", makeRun("earlier"));
    const newer = chat("newer", { ...makeRun("newer"), conversationId: "different-session" });
    const mounted = await mount(earlier, [earlier, newer]);
    try {
        await act(async () => {
            header.onHistory();
            await new Promise((resolve) => setTimeout(resolve, 350));
        });
        expect(historyUI).toBeDefined();
        await act(async () => {
            historyUI.onOpen(earlier);
            await new Promise((resolve) => setTimeout(resolve, 350));
        });
        await focus();
        expect(conversationUI.messages.map((item: any) => item.text)).toContain("结果-earlier");
        await persist();
        expect(local.find((item) => item.id === activeId)?.localSelectedCanvasId).toBe("shared-canvas");
        remote = [{ ...earlier, run: { ...makeRun("earlier-child"), parentId: "earlier" }, messages: [{ id: "new-result", role: "assistant", text: "所选会话的新轮次" }] }, newer];
        await focus();
        expect(conversationUI.messages.map((item: any) => item.text)).toContain("所选会话的新轮次");
    } finally {
        await mounted.close();
    }
});

test("未知提交的原请求与幂等身份保留，不能因发现云端同文本会话而被换掉", async () => {
    const original = { key: "original-key", fingerprint: "frozen-body", request: { canvasId: "shared-canvas", prompt: "生成森林", idempotencyKey: "original-key" } };
    const other = chat("other", { ...makeRun("other"), userPrompt: "生成森林", idempotencyKey: "another-key" });
    const mounted = await mount(chat("uncertain", null), [other], original);
    try {
        await focus();
        expect(pending).toEqual(original);
        expect(composer.prompt).toBe("生成森林");
        expect(conversationUI.messages).toHaveLength(0);
        await persist();
        expect(activeId).toBe("uncertain");
        expect(generated).toBe(0);
    } finally {
        await mounted.close();
    }
});

test("手机后台断线后在前台恢复同一事件订阅，focus与visibility不会发送或审批", async () => {
    const waiting = makeRun("background", "waiting_approval");
    waiting.approval = { approvalId: "remain-pending", call: { id: "call", function: { name: "generate_media", arguments: "{}" } } };
    const mounted = await mount(chat("mobile", waiting), [chat("server", waiting)]);
    try {
        const first = subscriptions.at(-1)!;
        await act(async () => {
            first.connection("disconnected");
        });
        const count = subscriptions.length;
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
        await act(async () => {
            document.dispatchEvent(new Event("visibilitychange"));
            window.dispatchEvent(new Event("focus"));
            await settle();
        });
        expect(subscriptions).toHaveLength(count);
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
        await act(async () => {
            document.dispatchEvent(new Event("visibilitychange"));
            window.dispatchEvent(new Event("focus"));
            await settle();
        });
        expect(subscriptions).toHaveLength(count + 1);
        expect(first.closed).toBe(true);
        expect(subscriptions.at(-1)).toMatchObject({ id: "background", after: 4 });
        await act(async () => {
            subscriptions.at(-1)!.connection("disconnected");
        });
        await focus();
        expect(subscriptions).toHaveLength(count + 2);
        expect(conversationUI.approval.approvalId).toBe("remain-pending");
        expect(sent).toHaveLength(0);
        expect(generated).toBe(0);
    } finally {
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
        await mounted.close();
    }
});

test("第二端恢复裸模型key为唯一完整option，续发保持原零积分渠道", async () => {
    const cloud = { ...chat("server", { ...makeRun("mock-turn"), model: "local-agent-test" }), model: "local-agent-test" };
    const mounted = await mount(chat("new-device", null), [cloud]);
    try {
        expect(modelPicker.value).toBe("local-test::local-agent-test");
        await act(async () => {
            composer.onPromptChange("接着免费测试模型继续");
        });
        await act(async () => {
            composer.onSubmit();
            await settle();
        });
        expect(sendInputs).toHaveLength(1);
        expect(sendInputs[0]).toMatchObject({ model: "local-agent-test", channelId: "local-test", channelModelKey: "local-agent-test" });
        expect(generated).toBe(0);
    } finally {
        await mounted.close();
    }
});

test("同名多渠道不能自动换到默认收费模型，手动选择后才允许继续", async () => {
    const mounted = await mount(chat("new-device", null), []);
    try {
        await act(async () => {
            configureModels(true);
        });
        remote = [{ ...chat("server", { ...makeRun("ambiguous"), model: "local-agent-test" }), model: "local-agent-test" }];
        await focus();
        expect(modelPicker.value).toBe("");
        expect(composer.submitDisabled).toBe(true);
        await persist();
        expect(local.find((item) => item.id === activeId)?.model).toBe("local-agent-test");
        await act(async () => {
            composer.onPromptChange("等待确认渠道的草稿");
            composer.onSubmit();
            await settle();
        });
        expect(sendInputs).toHaveLength(0);
        await act(async () => {
            modelPicker.onChange("another-test::local-agent-test");
        });
        expect(modelPicker.value).toBe("another-test::local-agent-test");
        expect(composer.submitDisabled).toBe(false);
        await act(async () => {
            composer.onSubmit();
            await settle();
        });
        expect(sendInputs[0]).toMatchObject({ channelId: "another-test", channelModelKey: "local-agent-test" });
    } finally {
        await mounted.close();
    }
});

test("另一端已推进parent的明确拒绝只同步上下文，保留草稿而不自动重发", async () => {
    const first = chat("local", makeRun("first"));
    const mounted = await mount(first, [first]);
    try {
        await act(async () => {
            composer.onPromptChange("确认新上下文后再发送这条");
        });
        remote = [chat("server", { ...makeRun("other-device-child"), parentId: "first" })];
        sendFailure = new ApiError("会话已在另一端推进", { status: 409, reason: "agent_conversation_stale_parent" });
        await act(async () => {
            composer.onSubmit();
            await settle();
        });
        expect(sent).toEqual(["first"]);
        expect(pending).toBeNull();
        expect(composer.prompt).toBe("确认新上下文后再发送这条");
        expect(conversationUI.messages.some((item: any) => item.text === "结果-other-device-child")).toBe(true);
        expect(conversationUI.messages.some((item: any) => item.role === "user" && item.text === "确认新上下文后再发送这条")).toBe(false);
        expect(generated).toBe(0);
    } finally {
        await mounted.close();
    }
});

test.each([400, 422])("ask_user输入回答被HTTP%s明确拒绝后，问题重挂仍保留同一草稿", async (status) => {
    const existing = chat("canvas-local", makeRun(`question-rejected-${status}`));
    const question = { questionId: "custom-direction", question: "选择创作方向", options: [{ label: "悬疑" }, { label: "其他（请直接描述）" }] };
    existing.messages.push({ id: "pending-question", role: "assistant", text: "", question });
    const mounted = await mount(existing, [existing]);
    let rejectSend: ((reason: Error) => void) | undefined;
    try {
        const draftKey = `2:${question.options[1].label}`;
        await act(async () => questionUI!.replyOptionDrafts.onChange(draftKey, "按原设定保留兄弟关系，补充森林背景"));
        expect(mounted.host.querySelector<HTMLInputElement>('[data-testid="question-option-draft"]')!.value).toBe("按原设定保留兄弟关系，补充森林背景");
        sendOverride = () =>
            new Promise((_resolve, reject) => {
                rejectSend = reject;
            });
        await act(async () => {
            questionUI!.onAnswer("按原设定保留兄弟关系，补充森林背景");
            await settle();
        });
        expect(rejectSend).toBeDefined();
        expect(mounted.host.querySelector('[data-testid="question-option-draft"]')).toBeNull();
        await act(async () => {
            rejectSend!(new ApiError("回答未被受理", { status }));
            await settle();
        });
        expect(mounted.host.querySelector<HTMLInputElement>('[data-testid="question-option-draft"]')!.value).toBe("按原设定保留兄弟关系，补充森林背景");
        expect(sendInputs[0].prompt).toBe("按原设定保留兄弟关系，补充森林背景");
        expect(pending).toBeNull();
        expect(composer.prompt).toBe("");
        expect(sent).toHaveLength(1);
        expect(createInputs).toHaveLength(0);
    } finally {
        rejectSend?.(new ApiError("测试清理", { status }));
        await mounted.close();
    }
});

test("同轮历史已追赶到新水位后，延迟的旧 SSE delta 不会再次追加正文", async () => {
    const current = chat("local", makeRun("streaming", "running"));
    const mounted = await mount(current, [current]);
    try {
        const observation = subscriptions.at(-1)!;
        remote = [{ ...current, run: { ...current.run!, revision: 2 }, lastEventSeq: 6, messages: [{ id: "live-answer", role: "assistant", text: "完整回答" }] }];
        await focus();
        expect(conversationUI.messages.find((item: any) => item.id === "live-answer")?.text).toBe("完整回答");
        expect(subscriptions.at(-1)).toBe(observation);
        await act(async () => {
            observation.event({ eventId: "delayed-five", runId: "streaming", seq: 5, type: "assistant_delta", payload: { messageId: "live-answer", text: "重复片段" }, createdAt: current.updatedAt });
        });
        expect(conversationUI.messages.find((item: any) => item.id === "live-answer")?.text).toBe("完整回答");
        await act(async () => {
            observation.event({ eventId: "new-seven", runId: "streaming", seq: 7, type: "assistant_delta", payload: { messageId: "live-answer", text: "新内容" }, createdAt: current.updatedAt });
        });
        expect(conversationUI.messages.find((item: any) => item.id === "live-answer")?.text).toBe("完整回答新内容");
        await persist();
        expect(local.find((item) => item.id === activeId)?.lastEventSeq).toBe(7);
        expect(generated).toBe(0);
    } finally {
        await mounted.close();
    }
});

test("等待能力校验时切换账号，旧账号的请求不得以新账号身份提交", async () => {
    const initial = chat("original", makeRun("first"));
    const mounted = await mount(initial, [initial]);
    let release: ((value: unknown) => void) | undefined;
    try {
        capabilitiesOverride = () =>
            new Promise((resolve) => {
                release = resolve;
            });
        await act(async () => {
            composer.onPromptChange("属于原账号的输入");
        });
        await act(async () => {
            composer.onSubmit();
            await settle();
        });
        expect(release).toBeDefined();
        await act(async () => {
            setActiveUserScope("other-user");
            useUserStore.setState({ user: { id: "other-user", username: "other", displayName: "other", role: "user", status: "active" } });
            release!({ permissionModes: ["request_approval"], skills: true });
            await settle();
        });
        expect(sent).toHaveLength(0);
        expect(pending).toBeNull();
        expect(composer.prompt).toBe("");
        expect(generated).toBe(0);
    } finally {
        release?.({ permissionModes: ["request_approval"], skills: true });
        await mounted.close();
    }
});

test.each(["accepted", "unknown"] as const)("提交在途不展示待重试行，新草稿和真实未确认请求分别保留：%s", async (outcome) => {
    const initial = chat("pending-tray", makeRun("first"));
    const mounted = await mount(initial, [initial]);
    const response = Promise.withResolvers<{ run: AgentRun }>();
    try {
        sendOverride = () => response.promise;
        await act(async () => composer.onPromptChange("第一条消息"));
        await act(async () => {
            composer.onSubmit();
            await settle();
        });
        expect(sent).toEqual(["first"]);
        expect(pending?.request?.prompt).toBe("第一条消息");
        expect(composer.sending).toBe(true);
        expect(composer.tray).toBeNull();
        await act(async () => composer.onPromptChange("下一条草稿"));
        expect(composer.tray).toBeNull();
        await act(async () => {
            if (outcome === "accepted") response.resolve({ run: { ...makeRun("accepted"), parentId: "first" } });
            else response.reject(new TypeError("network failed after POST"));
            await settle();
        });
        expect(composer.sending).toBe(false);
        expect(composer.prompt).toBe("下一条草稿");
        if (outcome === "accepted") {
            expect(pending).toBeNull();
            expect(composer.tray).toBeNull();
        } else {
            expect(composer.tray.props.pendingRetry.text).toBe("第一条消息");
            expect(pending?.request?.idempotencyKey).toBe(sendInputs[0].idempotencyKey);
        }
    } finally {
        response.resolve({ run: makeRun("accepted") });
        await mounted.close();
    }
});

test("旧账号 POST 的迟到响应不覆盖新账号面板，清理也只使用原账号范围", async () => {
    const initial = chat("original", makeRun("first"));
    const mounted = await mount(initial, [initial]);
    let release: ((value: { run: AgentRun }) => void) | undefined;
    try {
        sendOverride = () =>
            new Promise((resolve) => {
                release = resolve;
            });
        await act(async () => {
            composer.onPromptChange("原账号已提交的输入");
        });
        await act(async () => {
            composer.onSubmit();
            await settle();
        });
        expect(sent).toEqual(["first"]);
        expect(release).toBeDefined();
        await act(async () => {
            setActiveUserScope("other-user");
            useUserStore.setState({ user: { id: "other-user", username: "other", displayName: "other", role: "user", status: "active" } });
            await settle();
            release!({ run: { ...makeRun("original-late-child"), parentId: "first" } });
            await settle();
        });
        expect(subscriptions.some((item) => item.id === "original-late-child")).toBe(false);
        expect(conversationUI.messages).toHaveLength(0);
        expect(composer.prompt).toBe("");
        expect(pending).toBeNull();
        expect(generated).toBe(0);
    } finally {
        release?.({ run: makeRun("original-late-child") });
        await mounted.close();
    }
});

test("打开已删除的旧会话可保留待核对记录并开始空白对话", async () => {
    const initial = chat("original", makeRun("previous", "rejected"));
    const original = { key: "uncertain-original-key", fingerprint: "frozen", parentRunId: "previous", request: { canvasId: "shared-canvas", prompt: "保留原消息", idempotencyKey: "uncertain-original-key" } };
    const mounted = await mount(initial, [{ ...initial, cloudMissing: true }], original);
    try {
        const recovery = mounted.host.querySelector('[aria-label="对话恢复"]')!;
        expect(recovery.textContent).toContain("上一条消息的结果待确认");
        expect(recovery.querySelector("textarea")?.value).toBe(original.request.prompt);
        expect(subscriptions.every((sub) => sub.closed)).toBe(true);
        const start = Array.from(recovery.querySelectorAll("button")).find((button) => button.textContent === "开始新对话")!;
        await act(async () => {
            start.click();
            await settle();
        });
        await focus();
        await persist();
        expect(mounted.host.querySelector('[aria-label="对话恢复"]')).toBeNull();
        expect(local.find((item) => item.id === activeId)?.run).toBeNull();
        expect(local.find((item) => item.id === initial.id)?.draft).toBe(original.request.prompt);
        expect(pending).toEqual(original);
        expect(sent).toHaveLength(0);
        expect(generated).toBe(0);
    } finally {
        await mounted.close();
    }
});

test("服务端确认原幂等请求后撤下这次提交的旧报错", async () => {
    const initial = chat("original", makeRun("first"));
    const mounted = await mount(initial, [initial]);
    try {
        sendFailure = new ApiError("系统处理失败，请稍后重试", { status: 500, code: 500 });
        await act(async () => {
            composer.onPromptChange("我的问题");
            await settle();
        });
        await act(async () => {
            composer.onSubmit();
            await settle();
        });
        const key = sendInputs[0]?.idempotencyKey;
        expect(key).toBeTruthy();
        expect(conversationUI.messages.some((item: { id: string }) => item.id === `submit-error-original-${key}`)).toBe(true);
        sendFailure = undefined;
        await act(async () => {
            composer.onSubmit();
            await settle();
        });
        expect(sendInputs.map((input) => input.idempotencyKey)).toEqual([key, key]);
        expect(conversationUI.messages.some((item: { id: string }) => item.id === `submit-error-original-${key}`)).toBe(false);
        expect(pending).toBeNull();
    } finally {
        await mounted.close();
    }
});

test("原样重试未知 POST 后得到明确 stale_parent 可解除旧身份，仍保留草稿且不自动重发", async () => {
    const initial = chat("original", makeRun("first"));
    const original: CloudAgentPendingSubmission = {
        key: "uncertain-original-key",
        fingerprint: "frozen",
        parentRunId: "first",
        messageId: "user-uncertain-original-key",
        request: { canvasId: "shared-canvas", prompt: "原请求内容", idempotencyKey: "uncertain-original-key" },
    };
    const mounted = await mount(initial, [initial], original);
    try {
        remote = [chat("server", { ...makeRun("other-device-child"), parentId: "first" })];
        sendFailure = new ApiError("已确认该 key 未受理，另一端已推进", { status: 409, reason: "agent_conversation_stale_parent" });
        await act(async () => {
            composer.onSubmit();
            await settle();
        });
        expect(sent).toEqual(["first"]);
        expect(sendInputs[0]).toEqual(original.request);
        expect(pending).toBeNull();
        expect(composer.prompt).toBe("原请求内容");
        expect(conversationUI.messages.some((item: any) => item.text === "结果-other-device-child")).toBe(true);
        expect(generated).toBe(0);
    } finally {
        await mounted.close();
    }
});

test("思考期间快速切换模型只改变下一轮设置，当前订阅和历史连续", async () => {
    const current = chat("local", { ...makeRun("thinking", "running"), model: "paid-model" });
    const mounted = await mount(current, [current]);
    try {
        const observation = subscriptions.at(-1)!;
        const subscriptionCount = subscriptions.length;
        for (const model of ["local-test::local-agent-test", "paid-channel::paid-model", "local-test::local-agent-test"]) {
            await act(async () => modelPicker.onChange(model));
        }
        expect(modelPicker.value).toBe("local-test::local-agent-test");
        expect(subscriptions).toHaveLength(subscriptionCount);
        expect(observation.closed).toBe(false);
        await act(async () => {
            observation.event({ eventId: "thinking:5", runId: "thinking", seq: 5, type: "assistant_delta", payload: { messageId: "thinking-answer", text: "思考中的模型继续回答" }, createdAt: current.updatedAt });
        });
        expect(conversationUI.messages.some((item: any) => item.text === "结果-thinking")).toBe(true);
        expect(conversationUI.messages.find((item: any) => item.id === "thinking-answer")?.text).toBe("思考中的模型继续回答");
        await persist();
        expect(local.find((item) => item.id === activeId)?.run).toMatchObject({ id: "thinking", status: "running", model: "paid-model" });
        expect(sent).toHaveLength(0);
        expect(generated).toBe(0);
    } finally {
        await mounted.close();
    }
});

const alwaysThinking: TextThinkingConfig = { mode: "always", levels: ["low", "medium", "high"], default: "medium", switch: { kind: "none" }, intensity: { kind: "effort" } };

const dramaTarget: AgentRequestTarget = { canvasId: "", pageContext: { kind: "drama", projectId: "drama", episodeId: "episode", shotId: "shot-1" } };

test("首次打开助手时先恢复历史，再保留镜头讨论预填且不自动发送", async () => {
    const initial = chat("drama-first-open", { ...makeRun("first"), ...dramaTarget });
    const mounted = await mount(initial, [initial], null, dramaTarget, { text: "先读取镜头 shot-1 的最新内容", displayText: "讨论镜头 1" }, { hidden: true });
    try {
        expect(composer.prompt).toBe("讨论镜头 1");
        expect(sendInputs).toHaveLength(0);
        expect(useGlobalAgentStore.getState().prefillRequest).toBeNull();
        await act(async () => {
            composer.onSubmit();
            await settle();
        });
        expect(sendInputs).toHaveLength(1);
        expect(sendInputs[0]).toMatchObject({ ...dramaTarget, prompt: "先读取镜头 shot-1 的最新内容" });
    } finally {
        await mounted.close();
    }
});

test("短剧页讨论镜头只预填，补充要求后发送冻结身份和完整要求", async () => {
    const initial = chat("drama-chat", { ...makeRun("first"), ...dramaTarget });
    const mounted = await mount(initial, [initial], null, dramaTarget);
    try {
        await act(async () => {
            useGlobalAgentStore.getState().requestPrefill({ text: "先读取镜头 shot-1 的最新内容", displayText: "讨论镜头 1" });
            await settle();
        });
        expect(sent).toHaveLength(0);
        expect(composer.prompt).toBe("讨论镜头 1");
        expect(useGlobalAgentStore.getState().prefillRequest).toBeNull();
        await act(async () => composer.onPromptChange("讨论镜头 1，把对白缩短"));
        await act(async () => {
            composer.onSubmit();
            await settle();
        });
        expect(sendInputs).toHaveLength(1);
        expect(sendInputs[0]).toMatchObject({ ...dramaTarget, prompt: "先读取镜头 shot-1 的最新内容，把对白缩短", contextScope: [], focusNodeIds: [] });
        expect(conversationUI.messages.some((item: any) => item.role === "user" && item.text === "讨论镜头 1，把对白缩短")).toBe(true);
        expect(generated).toBe(0);
    } finally {
        await mounted.close();
    }
});

test("讨论草稿跨页刷新后保留原镜头，回到原页才发送完整要求", async () => {
    const initial = chat("drama-draft-reload", { ...makeRun("first"), ...dramaTarget });
    const first = await mount(initial, [], null, dramaTarget);
    let saved: CloudAgentConversation;
    try {
        await act(async () => useGlobalAgentStore.getState().requestPrefill({ text: "先读取镜头 shot-1", displayText: "讨论镜头 1" }));
        await act(async () => composer.onPromptChange("讨论镜头 1，把台词缩短"));
        await persist();
        saved = local.find((item) => item.id === activeId)!;
        expect(saved.draftPrefill).toMatchObject({ text: "先读取镜头 shot-1，把台词缩短", target: dramaTarget });
    } finally {
        await first.close();
    }
    const secondTarget = { canvasId: "", pageContext: { ...dramaTarget.pageContext!, shotId: "shot-2" } };
    const reloaded = await mount(saved!, [], null, secondTarget);
    try {
        expect(composer.prompt).toBe("讨论镜头 1，把台词缩短");
        await act(async () => {
            composer.onSubmit();
            await settle();
        });
        expect(sendInputs).toHaveLength(0);
        await act(async () => useGlobalAgentStore.getState().setPage({ context: dramaTarget.pageContext!, label: "镜头 1" }));
        await act(async () => {
            composer.onSubmit();
            await settle();
        });
        expect(sendInputs).toHaveLength(1);
        expect(sendInputs[0]).toMatchObject({ ...dramaTarget, prompt: "先读取镜头 shot-1，把台词缩短" });
    } finally {
        await reloaded.close();
    }
});

test("切换同名镜头讨论草稿恢复各自目标，新建对话清除旧预填", async () => {
    const initial = chat("drama-draft-a", { ...makeRun("first"), ...dramaTarget });
    const otherTarget = { canvasId: "", pageContext: { ...dramaTarget.pageContext!, projectId: "project-b", episodeId: "episode-b", shotId: "shot-b" } };
    const other = { ...chat("drama-draft-b", { ...makeRun("other"), conversationId: "other-session", ...otherTarget }), draft: "讨论镜头 1", draftPrefill: { text: "先读取另一个项目的 shot-b", displayText: "讨论镜头 1", target: otherTarget } };
    const mounted = await mount(initial, [initial, other], null, dramaTarget);
    try {
        await act(async () => useGlobalAgentStore.getState().requestPrefill({ text: "读取旧的 shot-1", displayText: "讨论镜头 1" }));
        await act(async () => {
            header.onHistory();
            await settle();
        });
        await act(async () => {
            useGlobalAgentStore.getState().setPage({ context: otherTarget.pageContext, label: "另一个项目的镜头 1" });
            historyUI.onOpen(other);
            await settle();
        });
        expect(composer.prompt).toBe("讨论镜头 1");
        await act(async () => {
            composer.onSubmit();
            await settle();
        });
        expect(sendInputs).toHaveLength(1);
        expect(sendInputs[0]).toMatchObject({ ...otherTarget, prompt: "先读取另一个项目的 shot-b" });
        await act(async () => useGlobalAgentStore.getState().requestPrefill({ text: "读取 shot-b", displayText: "讨论镜头 1" }));
        await act(async () => {
            header.onNew();
            await settle();
        });
        await act(async () => composer.onPromptChange("讨论镜头 1"));
        await persist();
        expect(local.find((item) => item.id === activeId)?.draftPrefill).toBeUndefined();
    } finally {
        await mounted.close();
    }
});

test("等待提交时切换分镜，已点击发送的请求仍绑定原镜头", async () => {
    const initial = chat("drama-frozen", { ...makeRun("first"), ...dramaTarget });
    const mounted = await mount(initial, [initial], null, dramaTarget);
    let release: ((value: unknown) => void) | undefined;
    try {
        capabilitiesOverride = () =>
            new Promise((resolve) => {
                release = resolve;
            });
        await act(async () => composer.onPromptChange("优化当前镜头"));
        await act(async () => {
            composer.onSubmit();
            await settle();
        });
        expect(release).toBeDefined();
        await act(async () => {
            useGlobalAgentStore.getState().setPage({ context: { ...dramaTarget.pageContext!, shotId: "shot-2" }, label: "镜头 2" });
            release!({ permissionModes: ["request_approval"], skills: true });
            await settle();
        });
        expect(sendInputs).toHaveLength(1);
        expect(sendInputs[0].pageContext).toEqual(dramaTarget.pageContext);
    } finally {
        release?.({ permissionModes: ["request_approval"], skills: true });
        await mounted.close();
    }
});

test("运行中在镜头1排队后切到镜头2，本轮结束不会自动发送到新目标", async () => {
    const initial = chat("drama-queued", { ...makeRun("working", "running"), ...dramaTarget });
    const mounted = await mount(initial, [initial], null, dramaTarget);
    try {
        await act(async () => composer.onPromptChange("这镜的动作再自然一点"));
        await act(async () => {
            composer.onSubmit();
            await settle();
        });
        expect(composer.tray.props.outbox.items[0].pageContext).toEqual(dramaTarget.pageContext);
        await act(async () => {
            useGlobalAgentStore.getState().setPage({ context: { ...dramaTarget.pageContext!, shotId: "shot-2" }, label: "镜头 2" });
            subscriptions.at(-1)!.event({ eventId: "finished", runId: "working", seq: 5, type: "run_status", payload: { status: "completed" }, createdAt: initial.updatedAt });
            await settle();
        });
        expect(sendInputs).toHaveLength(0);
        expect(composer.tray.props.subtitle).toContain("另一个页面");
        expect(composer.tray.props.outbox.items).toHaveLength(1);
    } finally {
        await mounted.close();
    }
});

test("旧镜头的讨论草稿不会在切镜头后直接提交，回原镜头可继续发送", async () => {
    const initial = chat("drama-prefill-target", { ...makeRun("first"), ...dramaTarget });
    const mounted = await mount(initial, [initial], null, dramaTarget);
    try {
        await act(async () => useGlobalAgentStore.getState().requestPrefill({ text: "读取镜头 shot-1", displayText: "讨论镜头 1" }));
        await act(async () => useGlobalAgentStore.getState().setPage({ context: { ...dramaTarget.pageContext!, shotId: "shot-2" }, label: "镜头 2" }));
        await act(async () => {
            composer.onSubmit();
            await settle();
        });
        expect(sendInputs).toHaveLength(0);
        expect(composer.prompt).toBe("讨论镜头 1");
        await act(async () => useGlobalAgentStore.getState().setPage({ context: dramaTarget.pageContext!, label: "镜头 1" }));
        await act(async () => {
            composer.onSubmit();
            await settle();
        });
        expect(sendInputs).toHaveLength(1);
        expect(sendInputs[0]).toMatchObject({ ...dramaTarget, prompt: "读取镜头 shot-1" });
    } finally {
        await mounted.close();
    }
});

test("全局预填消费后不重放旧画布预填，自动发送也不留下重复草稿", async () => {
    const initial = chat("prefill-once", makeRun("first"));
    const mounted = await mount(initial, [initial]);
    try {
        await act(async () => {
            const current = useGlobalAgentStore.getState().canvas!;
            useGlobalAgentStore.getState().setCanvas({ ...current, prefillRequest: { id: 1, text: "旧画布预填" } });
        });
        await act(async () => useGlobalAgentStore.getState().requestPrefill({ text: "当前镜头", displayText: "讨论镜头" }));
        expect(composer.prompt).toBe("旧画布预填 讨论镜头");
        await act(async () => composer.onPromptChange(""));
        await act(async () => {
            useGlobalAgentStore.getState().requestPrefill({ text: "自动发送一次", autoSubmit: true });
            await settle();
        });
        expect(sendInputs).toHaveLength(1);
        expect(sendInputs[0].prompt).toBe("自动发送一次");
        expect(composer.prompt).toBe("");
        expect(useGlobalAgentStore.getState().prefillRequest).toBeNull();
    } finally {
        await mounted.close();
    }
});

test("Agent 推理档位按账号和模型保存，面板重建后恢复并用于下一轮", async () => {
    const initial = chat("reasoning-preference", makeRun("first"));
    const mounted = await mount(initial, [initial]);
    try {
        await act(async () => configureModels(false, alwaysThinking));
        expect(controls.reasoningMode).toBe("low");
        await act(async () => controls.onReasoningModeChange("high"));
        await act(async () => modelPicker.onChange("local-test::local-agent-test"));
        expect(controls.reasoningMode).toBe("low");
        await act(async () => controls.onReasoningModeChange("low"));
    } finally {
        await mounted.close();
    }

    const reloaded = await mount(initial, [initial]);
    try {
        await act(async () => configureModels(false, alwaysThinking));
        expect(controls.reasoningMode).toBe("high");
        await act(async () => modelPicker.onChange("local-test::local-agent-test"));
        expect(controls.reasoningMode).toBe("low");
        await act(async () => modelPicker.onChange("paid-channel::paid-model"));
        expect(controls.reasoningMode).toBe("high");
        await act(async () => composer.onPromptChange("沿用上次的推理档位"));
        await act(async () => {
            composer.onSubmit();
            await settle();
        });
        expect(sendInputs).toHaveLength(1);
        expect(sendInputs[0].reasoningMode).toBe("high");

        await act(async () => {
            setActiveUserScope("other-user");
            useUserStore.setState({ user: { id: "other-user", username: "other", displayName: "other", role: "user", status: "active" } });
            await settle();
        });
        expect(controls.reasoningMode).toBe("low");
    } finally {
        await reloaded.close();
    }
});

test("后台取消关闭档位后，Agent 读取和提交低档", async () => {
    const initial = chat("reasoning-default", makeRun("first"));
    const mounted = await mount(initial, [initial]);
    try {
        await act(async () => configureModels(false, { ...alwaysThinking, mode: "levels", levels: ["off", "low", "medium", "high"] }));
        await act(async () => controls.onReasoningModeChange("off"));
        expect(controls.reasoningMode).toBe("off");
    } finally {
        await mounted.close();
    }

    const reloaded = await mount(initial, [initial]);
    try {
        await act(async () => configureModels(false, alwaysThinking));
        expect(controls.reasoningMode).toBe("low");
        await act(async () => composer.onPromptChange("使用低档"));
        await act(async () => {
            composer.onSubmit();
            await settle();
        });
        expect(sendInputs).toHaveLength(1);
        expect(sendInputs[0].reasoningMode).toBe("low");
    } finally {
        await reloaded.close();
    }
});

test("网宿 GPT-6.3 的 Agent 默认低档，用户可调至高档并发送", async () => {
    dom.localStorage.clear();
    const initial = chat("wangsu-default", makeRun("first"));
    const mounted = await mount(initial, [initial]);
    try {
        await act(async () => {
            configureModels(false, alwaysThinking);
            const { config } = useConfigStore.getState();
            const channels = config.channels.map((channel) => ({ ...channel, modelCosts: channel.modelCosts?.map((cost) => ({ ...cost, channelLabel: "网宿聚合 | GPT-6.3-Astra" })) }));
            useConfigStore.setState({ config: { ...config, channels } });
        });
        expect(controls.reasoningMode).toBe("low");
        await act(async () => controls.onReasoningModeChange("high"));
        expect(controls.reasoningMode).toBe("high");
        await act(async () => composer.onPromptChange("帮我构思一个宣传片"));
        await act(async () => {
            composer.onSubmit();
            await settle();
        });
        expect(sendInputs[0].reasoningMode).toBe("high");
    } finally {
        await mounted.close();
    }
});

test("提交等待与未确认重试之间切换模型，原请求正文、渠道和幂等键保持冻结", async () => {
    const initial = chat("original", makeRun("first"));
    const mounted = await mount(initial, [initial]);
    let release: ((value: unknown) => void) | undefined;
    try {
        capabilitiesOverride = () => new Promise((resolve) => (release = resolve));
        sendFailure = new TypeError("network failed after POST");
        await act(async () => composer.onPromptChange("冻结提交时选择的模型"));
        await act(async () => {
            composer.onSubmit();
            await settle();
        });
        expect(release).toBeDefined();
        await act(async () => modelPicker.onChange("local-test::local-agent-test"));
        await act(async () => {
            release!({ permissionModes: ["request_approval"], skills: true });
            await settle();
        });
        expect(sendInputs).toHaveLength(1);
        const frozen = structuredClone(sendInputs[0]);
        expect(frozen).toMatchObject({ model: "paid-model", channelId: "paid-channel", channelModelKey: "paid-model", prompt: "冻结提交时选择的模型" });
        expect(pending?.request).toEqual(frozen);
        expect(composer.prompt).toBe("冻结提交时选择的模型");
        await act(async () => modelPicker.onChange("paid-channel::paid-model"));
        await act(async () => modelPicker.onChange("local-test::local-agent-test"));
        sendFailure = undefined;
        await act(async () => {
            composer.onSubmit();
            await settle();
        });
        expect(sent).toEqual(["first", "first"]);
        expect(sendInputs[1]).toEqual(frozen);
        expect(pending).toBeNull();
        expect(generated).toBe(0);
    } finally {
        release?.({ permissionModes: ["request_approval"], skills: true });
        await mounted.close();
    }
});

test("手动重新打开当前云端历史时同步水位，旧 SSE 缓冲不会重复正文", async () => {
    const current = chat("local", makeRun("same-current"));
    const mounted = await mount(current, [current]);
    try {
        const observation = subscriptions.at(-1)!;
        await act(async () => {
            header.onHistory();
            await new Promise((resolve) => setTimeout(resolve, 350));
        });
        remote = [{ ...current, run: { ...current.run!, revision: 2 }, lastEventSeq: 6, messages: [{ id: "manual-history-answer", role: "assistant", text: "手动恢复的完整回复" }] }];
        await act(async () => {
            historyUI.onOpen(current);
            await new Promise((resolve) => setTimeout(resolve, 350));
        });
        expect(conversationUI.messages.find((item: any) => item.id === "manual-history-answer")?.text).toBe("手动恢复的完整回复");
        await act(async () => {
            observation.event({ eventId: "history-delayed-five", runId: "same-current", seq: 5, type: "assistant_delta", payload: { messageId: "manual-history-answer", text: "重复内容" }, createdAt: current.updatedAt });
        });
        expect(conversationUI.messages.find((item: any) => item.id === "manual-history-answer")?.text).toBe("手动恢复的完整回复");
        await persist();
        expect(local.find((item) => item.id === activeId)?.lastEventSeq).toBe(6);
        expect(generated).toBe(0);
    } finally {
        await mounted.close();
    }
});
