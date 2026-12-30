import { expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import type { ComponentProps } from "react";
import type * as Runtime from "../../src/pages/create/creation-runtime";
import type { CreationConversation } from "../../src/pages/create/creation-types";
import type * as Workspace from "../../src/pages/create/creation-workspace";
import type { LinkedSkillRuntimeResult } from "../../src/services/skill-runtime";

const dom = new Window({ url: "http://localhost/" });
// happy-dom 取消原生动画会产生未捕获的 AbortError，路由用例只验证会话切换。
Object.defineProperty(dom.Element.prototype, "animate", { configurable: true, value: undefined });
for (const [key, value] of Object.entries({
    window: dom,
    document: dom.document,
    navigator: dom.navigator,
    HTMLElement: dom.HTMLElement,
    HTMLTextAreaElement: dom.HTMLTextAreaElement,
    HTMLInputElement: dom.HTMLInputElement,
    SVGElement: dom.SVGElement,
    ShadowRoot: dom.ShadowRoot,
    Element: dom.Element,
    Node: dom.Node,
    Event: dom.Event,
    MouseEvent: dom.MouseEvent,
    requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
    cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
    getComputedStyle: dom.getComputedStyle.bind(dom),
    IS_REACT_ACT_ENVIRONMENT: true,
})) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}

const antd = await import("antd");
const noop = () => {};
const hidden = () => null;
const toast = { error: noop, warning: noop, info: noop, success: noop };
mock.module("antd", () => ({ ...antd, App: { useApp: () => ({ message: toast, modal: { confirm: noop } }) } }));

let skillPreparation = Promise.withResolvers<LinkedSkillRuntimeResult>();
const prepareSkill = mock(() => skillPreparation.promise);
const generation = Promise.withResolvers<Awaited<ReturnType<typeof Runtime.runBackendGenerationTask>>>();
let bindTask: Parameters<typeof Runtime.runBackendGenerationTask>[0]["onTaskUpdate"];
const runTask = mock<typeof Runtime.runBackendGenerationTask>((options) => {
    bindTask = options.onTaskUpdate;
    return generation.promise;
});
const retryPreparation = Promise.withResolvers<Awaited<ReturnType<typeof Runtime.createGenerationRetryContext>>>();
const prepareRetry = mock(() => retryPreparation.promise);
mock.module("../../src/pages/create/creation-runtime", () => ({
    skillRuntime: { prepare: prepareSkill },
    beginGenerationConsumer: (signal: AbortSignal) => ({ signal, release: noop }),
    runGenerationOperationOnce: (_id: string | undefined, run: () => unknown) => run(),
    runBackendGenerationTask: runTask,
    createGenerationRetryContext: prepareRetry,
}));

const date = "2026-12-07T00:00:00Z";
const conversations: CreationConversation[] = [
    {
        id: "saved",
        title: "历史对话",
        updatedAt: date,
        messages: [
            { id: "user-message", role: "user", content: "旧提示词", mode: "text", createdAt: date },
            { id: "failed-message", role: "assistant", content: "", status: "error", errorKind: "task", taskIds: ["old-task"], createdAt: date },
        ],
    },
];
const removeMessages = mock(async (_conversationId: string, _messageIds: string[]) => {});
mock.module("../../src/services/creation-history-sync", () => ({
    CREATION_HISTORY_SYNC_KEY: "test-history",
    CreationHistorySync: class {
        async load() {
            return conversations;
        }
        async sync() {}
        async save() {}
        removeMessages = removeMessages;
        dispose() {}
    },
}));

// 保留创作页、路由和品牌入口，用轻量视图触发真实的草稿、提交和重试回调。
mock.module("../../src/pages/create/creation-workspace", () => ({
    CreationComposer: ({ prompt, setPrompt, onSubmit }: ComponentProps<typeof Workspace.CreationComposer>) => (
        <>
            <textarea aria-label="草稿" value={prompt} onChange={(event) => setPrompt(event.target.value)} />
            <button type="button" onClick={onSubmit}>
                发送
            </button>
        </>
    ),
    CreationModeCard: ({ children, agentActive, onModeChange }: ComponentProps<typeof Workspace.CreationModeCard>) => (
        <>
            <button type="button" aria-pressed={agentActive} onClick={() => onModeChange("text")}>
                切换文本
            </button>
            {children}
        </>
    ),
    CreationHistoryDrawer: ({ canSelect }: ComponentProps<typeof Workspace.CreationHistoryDrawer>) => (
        <button type="button" disabled={!canSelect}>
            历史切换
        </button>
    ),
    CreationMessageView: ({ item, onRetryFailure }: ComponentProps<typeof Workspace.CreationMessageView>) =>
        item.status === "error" ? (
            <button type="button" onClick={onRetryFailure}>
                重试
            </button>
        ) : null,
    CreationEmptySuggest: hidden,
    CreationWorkspaceToolbar: hidden,
    creationAssetCategoryLabels: {},
}));
mock.module("@/pages/inspirations", () => ({ InspirationHall: hidden }));
mock.module("../../src/pages/create/creation-recent-canvases", () => ({ CreationRecentCanvases: hidden }));
mock.module("../../src/pages/create/creation-agent-entry", () => ({ CreationAgentEntry: hidden }));
mock.module("../../src/pages/create/creation-history-conflicts", () => ({ CreationHistoryConflicts: hidden }));
mock.module("../../src/components/layout/team-space-directory", () => ({ PersonalSpaceCreditOverview: hidden }));
mock.module("../../src/services/site-traffic", () => ({ trackSiteTrafficAction: noop, getSiteTrafficVisitId: () => "" }));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { createMemoryRouter, RouterProvider } = await import("react-router");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { default: CreatePage } = await import("../../src/pages/create");
const { createModelChannel, defaultConfig, normalizeConfigSnapshot, useConfigStore } = await import("../../src/stores/use-config-store");
const { useCreationPreferencesStore } = await import("../../src/stores/use-creation-preferences-store");
const { useUserStore } = await import("../../src/stores/use-user-store");
const { setActiveUserScope } = await import("../../src/lib/user-scope");
const { WorkspaceBrandHomeLink } = await import("../../src/components/layout/workspace-brand-home-link");

test("准备提交时保留当前会话，绑定任务后恢复品牌导航", async () => {
    setActiveUserScope("test-user");
    useUserStore.setState({ hydrated: true, user: { id: "test-user", username: "tester", displayName: "测试用户", role: "user", status: "active" } });
    const channels = [createModelChannel({ id: "test", scope: "system", models: ["gpt-4o"], modelCosts: [{ model: "gpt-4o", channelModelId: "test-gpt", capability: "text", billingMode: "fixed_request", unitPriceMicrocredits: 0 }] })];
    useConfigStore.setState({ config: normalizeConfigSnapshot({ config: { ...defaultConfig, channels, textModel: "test::gpt-4o", model: "test::gpt-4o" } }).config });
    useCreationPreferencesStore.setState({ hydrated: true, preferences: { mode: "text" } });
    const savedRoute = "?conversation=saved";
    const router = createMemoryRouter(
        [
            {
                path: "/",
                element: (
                    <>
                        <WorkspaceBrandHomeLink className="app-workspace-sidebar-brand-button">品牌首页</WorkspaceBrandHomeLink>
                        <CreatePage />
                    </>
                ),
            },
        ],
        { initialEntries: [`/${savedRoute}`] },
    );
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const queryClient = new QueryClient();
    const brand = () => host.querySelector<HTMLAnchorElement>("a")!;
    const draft = () => host.querySelector<HTMLTextAreaElement>("textarea")!;
    const button = (label: string) => Array.from(host.querySelectorAll("button")).find((item) => item.textContent === label)!;
    const writeDraft = (value: string) => {
        Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!.call(draft(), value);
        draft().dispatchEvent(new dom.Event("input", { bubbles: true }));
    };
    try {
        await act(async () =>
            root.render(
                <QueryClientProvider client={queryClient}>
                    <RouterProvider router={router} />
                </QueryClientProvider>,
            ),
        );
        await act(async () => writeDraft("当前草稿"));
        await act(async () => button("发送").click());
        expect(prepareSkill).toHaveBeenCalledTimes(1);
        expect(brand().getAttribute("aria-disabled")).toBe("true");
        expect(button("历史切换").disabled).toBe(true);
        await act(async () => brand().click());
        expect(router.state.location.search).toBe(savedRoute);
        expect(draft().value).toBe("当前草稿");

        await act(async () => skillPreparation.reject(new Error("技能准备失败")));
        expect(brand().getAttribute("aria-disabled")).toBeNull();
        expect(draft().value).toBe("当前草稿");
        skillPreparation = Promise.withResolvers<LinkedSkillRuntimeResult>();
        await act(async () => button("发送").click());
        await act(async () => skillPreparation.resolve({ delivery: "linked-context", prompt: "当前草稿", selectedSkills: [], provenance: { skillIds: [], skillVersions: [], skillFiles: [] }, metadata: {} }));
        expect(runTask).toHaveBeenCalledTimes(1);
        expect(brand().getAttribute("aria-disabled")).toBe("true");
        await act(async () => bindTask?.({ id: "new-task", status: "running", type: "canvas_text", prompt: "当前草稿", attempts: 1, createdAt: date, updatedAt: date }));
        expect(brand().getAttribute("aria-disabled")).toBeNull();
        expect(button("历史切换").disabled).toBe(false);

        await act(async () => button("重试").click());
        expect(prepareRetry).toHaveBeenCalledTimes(1);
        await act(async () => brand().click());
        const freshRoute = router.state.location.search;
        expect(freshRoute).not.toBe(savedRoute);
        expect(button("切换文本").getAttribute("aria-pressed")).toBe("true");
        await act(async () => button("切换文本").click());
        expect(button("切换文本").getAttribute("aria-pressed")).toBe("false");
        await act(async () => writeDraft("新草稿"));
        await act(async () => {
            retryPreparation.resolve({ retryOf: "old-task", attemptGroupId: "old-task", clientOperationId: "retry" });
            generation.resolve({ text: "旧会话的结果" });
        });
        expect(removeMessages).not.toHaveBeenCalled();
        expect(draft().value).toBe("新草稿");
        await act(async () => brand().click());
        expect(router.state.location.search).toBe(freshRoute);
        expect(button("切换文本").getAttribute("aria-pressed")).toBe("true");
        await act(async () => button("切换文本").click());
        expect(draft().value).toBe("");
    } finally {
        await act(async () => root.unmount());
        router.dispose();
        queryClient.clear();
        dom.happyDOM.abort();
    }
});
