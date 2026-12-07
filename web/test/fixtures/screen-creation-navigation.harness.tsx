import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import type { ModalProps } from "antd";
import type { CanvasProject } from "../../src/stores/canvas/use-canvas-store";
import type { CanvasExportFile } from "../../src/types/canvas-export";
import type { CanvasLibrarySummary } from "../../src/services/api/user-data";

const dom = new Window({ url: "http://localhost/screen-creation" });
const globals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
    window: dom,
    document: dom.document,
    navigator: dom.navigator,
    HTMLElement: dom.HTMLElement,
    HTMLTextAreaElement: dom.HTMLTextAreaElement,
    HTMLInputElement: dom.HTMLInputElement,
    SVGElement: dom.SVGElement,
    ShadowRoot: dom.ShadowRoot,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    Element: dom.Element,
    Node: dom.Node,
    Event: dom.Event,
    MouseEvent: dom.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
})) {
    globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}

const saveFile = mock((_blob: Blob, _name: string) => {});
mock.module("file-saver", () => ({ saveAs: saveFile, default: saveFile }));
const { act, useEffect, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { createMemoryRouter, Outlet, RouterProvider } = await import("react-router");
const { notifyManager, onlineManager, QueryClient, QueryClientProvider, useInfiniteQuery, useQuery } = await import("@tanstack/react-query");
const libraryApi = await import("../../src/services/api/user-data");
const antd = await import("antd");
const useAntdApp = antd.App.useApp;
const showInfo = mock((_content: unknown) => {});
const useAppSpy = spyOn(antd.App, "useApp").mockImplementation(() => {
    const app = useAntdApp();
    return {
        ...app,
        message: {
            ...app.message,
            info: (...args) => {
                showInfo(args[0]);
                return app.message.info(...args);
            },
        },
    };
});
const { useUserStore } = await import("../../src/stores/use-user-store");
const initialUserState = useUserStore.getInitialState();
const restoreEntry = mock(async () => ({}));
const onNavigate = mock(() => {});
let mounts = 0;
let unmounts = 0;
const localProjects: CanvasProject[] = [];
const query = { isError: false, isFetching: false, hasNextPage: false };
const remoteScenes: CanvasLibrarySummary[] = [
    {
        id: "remote-scene",
        title: "已保存的旧项目",
        updatedAt: "2026-12-01T10:00:00Z",
        createdAt: "2026-12-01T09:00:00Z",
        revision: 4,
        previewNodes: [],
        nodeCount: 4,
        screen: { versionCount: 1, coverKey: "resource:cover", recentVersions: [{ taskId: "old-task", number: 1, storageKey: "resource:cover" }] },
    },
];
const olderProject = {
    ...remoteScenes[0],
    id: "beyond-first-page",
    title: "第二页的屏幕",
    updatedAt: "2026-11-29T10:00:00Z",
    screen: { versionCount: 2, recentVersions: [{ taskId: "recent-output", number: 2, storageKey: "resource:recent", createdAt: "2026-11-29T10:00:00Z" }] },
};
const recentQuery = { data: { projects: [olderProject, ...remoteScenes] }, isError: false, isPending: false };
let observeCloudLibrary = false;
const t = (key: string, options?: { defaultValue?: string }) => options?.defaultValue || key;
const noop = () => {};

// 被测范围保留真实 SidebarNav、ScreenCreationEntry 与 Router；替换媒体工作区和账号周边依赖。
mock.module("antd", () => ({
    ...antd,
    Popover: ({ children }: { children: React.ReactNode }) => children,
    Modal: ({ open, title, okText, cancelText, onOk, onCancel, children, okButtonProps, cancelButtonProps }: React.PropsWithChildren<ModalProps>) =>
        open ? (
            <div role="dialog" aria-label={typeof title === "string" ? title : undefined}>
                {children}
                <button disabled={cancelButtonProps?.disabled} onClick={onCancel}>
                    {cancelText || "取消"}
                </button>
                <button disabled={okButtonProps?.disabled || !!okButtonProps?.loading} onClick={onOk}>
                    {okText}
                </button>
            </div>
        ) : null,
}));
mock.module("react-i18next", () => ({
    initReactI18next: { type: "3rdParty", init: () => {} },
    useTranslation: () => ({ t, i18n: { language: "zh" } }),
}));
mock.module("motion/react", () => ({ LayoutGroup: ({ children }: { children: React.ReactNode }) => children, motion: { span: ({ className }: { className: string }) => <span className={className} /> }, useReducedMotion: () => true }));
mock.module("../../src/hooks/use-workspace-logout", () => ({ useWorkspaceLogout: () => ({ handleLogout: noop }) }));
mock.module("../../src/lib/workspace-route-modules", () => ({ preloadWorkspaceRoute: noop }));
mock.module("../../src/services/site-traffic", () => ({ trackSiteTrafficAction: noop }));
mock.module("../../src/components/layout/workspace-sidebar-history", () => ({ WorkspaceSidebarHistory: () => null }));
mock.module("../../src/components/layout/workspace-account-card", () => ({ WorkspaceAccountCard: () => null }));
mock.module("../../src/components/layout/workspace-account-menu", () => ({ WorkspaceAccountMenu: () => null }));
mock.module("../../src/components/layout/system-announcement-center", () => ({ SystemAnnouncementCenter: () => null }));
mock.module("../../src/components/feedback/topbar-feedback-button", () => ({ TopbarFeedbackButton: () => null }));
mock.module("../../src/themes/use-theme-pack", () => ({ useThemePack: () => undefined }));
mock.module("../../src/components/layout/workspace-sidebar-checkin", () => ({ WorkspaceSidebarCheckin: () => null }));
mock.module("../../src/components/layout/workspace-sidebar-storage-meter", () => ({ WorkspaceSidebarStorageMeter: () => null }));
mock.module("../../src/components/brand/brand-logo", () => ({ BrandLogoFrame: () => null }));
mock.module("../../src/components/layout/user-avatar", () => ({ UserAvatar: () => null }));
mock.module("../../src/components/layout/user-group-badge", () => ({ UserGroupAvatarRing: ({ children }: { children: React.ReactNode }) => children, UserGroupBadge: () => null }));
mock.module("../../src/components/auth/auth-login-link", () => ({ AuthLoginLink: () => null }));
mock.module("../../src/stores/use-appearance-store", () => ({ useAppearanceStore: (selector: (state: unknown) => unknown) => selector({ appearance: { logoConfigured: false, brandName: "影策" } }) }));
mock.module("../../src/components/layout/workspace-page", () => ({
    WorkspacePage: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    PageHeader: ({ title, actions }: { title: string; actions?: React.ReactNode }) => (
        <header>
            <h1>{title}</h1>
            {actions}
        </header>
    ),
}));
mock.module("../../src/components/layout/workspace-state", () => ({ WorkspaceNoResultsState: () => <p>没有搜索结果</p>, WorkspaceLoadingState: () => <p>正在恢复</p>, WorkspaceErrorState: () => <p>恢复失败</p> }));
const screenSession = await import("../../src/pages/screen-creation/screen-creation-session");
mock.module("../../src/pages/screen-creation/screen-creation-session", () => ({ ...screenSession, loadScreenCreationEntry: restoreEntry }));
mock.module("../../src/pages/screen-creation/screen-creation-preview-image", () => ({
    ScreenCreationPreviewImage: ({ variant }: { variant?: string }) => <img alt="" data-variant={variant} />,
}));
const syncModule = await import("../../src/services/user-data-sync");
const loadExportProject = mock<typeof syncModule.loadCanvasProjectForEditing>();
const deleteProjects = mock<typeof syncModule.deleteCanvasProjectsWithRemoteSync>();
mock.module("../../src/services/user-data-sync", () => ({
    ...syncModule,
    loadCanvasProjectForEditing: loadExportProject,
    deleteCanvasProjectsWithRemoteSync: deleteProjects,
    saveRemoteUserDataNow: async () => {},
}));
const { screenCreationScenesQueryOptions } = await import("../../src/pages/screen-creation/use-screen-creation-scenes");
mock.module("../../src/pages/screen-creation/use-screen-creation-scenes", () => ({
    screenCreationScenesQueryOptions,
    useScreenCreationReadiness: () => ({ ready: true, syncFailed: false }),
    useScreenCreationScenes: () => {
        const userId = useUserStore((state) => state.user?.id);
        const cloudPage = useInfiniteQuery({ ...screenCreationScenesQueryOptions(userId), enabled: observeCloudLibrary });
        const cloudRecent = useQuery({
            queryKey: ["canvas-library", userId, "irregular-screen", "recent-generations"],
            queryFn: ({ signal }) => libraryApi.listRemoteCanvasProjectsPage({ page: 1, pageSize: 3, sort: "recent-generation", sceneKind: "irregular-screen", signal }),
            enabled: observeCloudLibrary,
        });
        return {
            ready: true,
            userId,
            userHydrated: true,
            canvasHydrated: true,
            activeScope: userId || "guest",
            projects: localProjects,
            remoteScenes: observeCloudLibrary ? cloudPage.data?.pages.flatMap((page) => page.projects) : remoteScenes,
            query: observeCloudLibrary ? cloudPage : query,
            recentQuery: observeCloudLibrary ? cloudRecent : recentQuery,
        };
    },
}));
mock.module("../../src/pages/screen-creation/use-screen-creation", () => ({
    useScreenCreation: () => {
        const [prompt, setPrompt] = useState("");
        useEffect(() => {
            mounts++;
            return () => {
                unmounts++;
            };
        }, []);
        return { prompt, setPrompt };
    },
}));
mock.module("../../src/pages/screen-creation/screen-creation-workspace", () => ({
    ScreenCreationWorkspace: ({ prompt, setPrompt }: { prompt: string; setPrompt: (value: string) => void }) => <textarea aria-label="创作描述" value={prompt} onChange={(event) => setPrompt(event.target.value)} />,
}));

const { WorkspaceSidebarNav } = await import("../../src/components/layout/workspace-sidebar-nav");
const { WorkspaceTopBar } = await import("../../src/components/layout/workspace-top-bar");
const { default: ScreenCreationPage } = await import("../../src/pages/screen-creation");
const { useCreationConversationRoute } = await import("../../src/pages/create/use-creation-conversation-route");
const { getActiveUserScope } = await import("../../src/lib/user-scope");
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let router: ReturnType<typeof createMemoryRouter>;
let queryClient: InstanceType<typeof QueryClient>;

beforeEach(() => {
    useUserStore.setState({ ...initialUserState, user: { id: "user-a", username: "a", displayName: "甲", role: "user", status: "active" } });
    restoreEntry.mockClear();
    onNavigate.mockClear();
    showInfo.mockClear();
    observeCloudLibrary = false;
    mounts = 0;
    unmounts = 0;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
});
afterEach(async () => {
    await act(async () => root.unmount());
    router.dispose();
    queryClient.clear();
    host.remove();
});
afterAll(() => {
    useAppSpy.mockRestore();
    useUserStore.setState(initialUserState);
    dom.happyDOM.abort();
    for (const [key, descriptor] of globals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
    }
});

function CreationHome({ busy }: { busy: boolean }) {
    const [activeId, setActiveId] = useState("saved-conversation");
    const [ids, setIds] = useState([activeId]);
    const isEmpty = activeId !== "saved-conversation";
    const startNew = () => {
        const id = `empty-conversation-${ids.length}`;
        setIds([...ids, id]);
        setActiveId(id);
        return id;
    };
    useCreationConversationRoute({
        scope: getActiveUserScope(),
        ready: true,
        activeId,
        isEmpty,
        canSelect: !busy,
        ids,
        onSelect: setActiveId,
        onNew: startNew,
        onHome: () => (isEmpty ? activeId : startNew()),
    });
    return <output>{isEmpty ? "创作起始页" : "已保存的创作对话"}</output>;
}

async function render(path: string, { collapsed = false, busy = false, topBar = false } = {}) {
    router = createMemoryRouter(
        [
            {
                element: (
                    <>
                        <WorkspaceSidebarNav collapsed={collapsed} onNavigate={onNavigate} onOpenSearch={noop} onExpand={noop} onCollapse={noop} />
                        {topBar ? <WorkspaceTopBar sidebarOpen={!collapsed} onToggleSidebar={noop} /> : null}
                        <Outlet />
                    </>
                ),
                children: [
                    { path: "/", element: <CreationHome busy={busy} /> },
                    { path: "/create", element: <CreationHome busy={busy} /> },
                    { path: "/screen-creation/:canvasId?", element: <ScreenCreationPage /> },
                    { path: "*", element: <p>其他工作区</p> },
                ],
            },
        ],
        { initialEntries: [path] },
    );
    await act(async () =>
        root.render(
            <QueryClientProvider client={queryClient}>
                <antd.App>
                    <RouterProvider router={router} />
                </antd.App>
            </QueryClientProvider>,
        ),
    );
}
const input = () => host.querySelector<HTMLTextAreaElement>('[aria-label="创作描述"]')!;
async function enterPrompt(value: string) {
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input(), value);
        input().dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(input().value).toBe(value);
}
async function searchProjects(title: string) {
    const search = host.querySelector<HTMLInputElement>('[aria-label="搜索异形屏项目"]')!;
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, title);
        search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
        await Bun.sleep(250);
    });
    // Query observers notify after the debounced search has mounted its query.
    await act(async () => {
        await new Promise<void>((resolve) => notifyManager.schedule(resolve));
    });
}
function emptySearchResponse() {
    return spyOn(libraryApi, "listRemoteCanvasProjectsPage").mockResolvedValue({ page: 1, pageSize: 40, total: 0, hasMore: false, projects: [] });
}
async function clickNav(id: string, options: MouseEventInit = {}) {
    const link = host.querySelector<HTMLAnchorElement>(`a[data-nav-id="${id}"]`)!;
    expect(link).not.toBeNull();
    let prevented = false;
    const observe = (event: Event) => {
        prevented = event.defaultPrevented;
        // 浏览器新页默认动作由浏览器处理；这里仅阻止 Happy DOM 真正访问目标 URL。
        event.preventDefault();
    };
    document.addEventListener("click", observe, { once: true });
    await act(async () => link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...options })));
    return prevented;
}

const brandLink = (topBar = false) => host.querySelector<HTMLAnchorElement>(topBar ? ".app-workspace-topbar-breadcrumb > a" : "a.app-workspace-sidebar-brand-button")!;
async function clickBrand(topBar = false) {
    const link = brandLink(topBar);
    expect(link).not.toBeNull();
    await act(async () => link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })));
}

test.each([
    { path: "/", collapsed: false, topBar: false },
    { path: "/create?panel=advanced#preview", collapsed: false, topBar: false },
    { path: "/?conversation=saved-conversation", collapsed: false, topBar: false },
    { path: "/screen-creation/scene-a", collapsed: true, topBar: false },
    { path: "/canvas", collapsed: false, topBar: true },
])("点击品牌返回创作起始页，浏览器后退恢复原页面：$path", async ({ path, collapsed, topBar }) => {
    await render(path, { collapsed, topBar });
    const previous = router.state.location;
    if (previous.pathname === "/" || previous.pathname === "/create") {
        expect(new URLSearchParams(previous.search).get("conversation")).toBe("saved-conversation");
        expect(host.querySelector("output")?.textContent).toBe("已保存的创作对话");
    }
    if (previous.pathname === "/create") {
        expect(new URLSearchParams(previous.search).get("panel")).toBe("advanced");
        expect(previous.hash).toBe("#preview");
    }

    await clickBrand(topBar);
    expect(router.state.location.pathname).toBe("/");
    expect(router.state.location.search).toBe("?conversation=empty-conversation-1");
    expect(host.querySelector("output")?.textContent).toBe("创作起始页");
    expect(onNavigate).toHaveBeenCalledTimes(topBar ? 0 : 1);

    await act(async () => router.navigate(-1));
    expect(router.state.location).toMatchObject(previous);
    if (collapsed) expect(input()).not.toBeNull();
    else if (!topBar) expect(host.querySelector("output")?.textContent).toBe("已保存的创作对话");
});

test("重复点击侧栏品牌保留空白对话，浏览器后退只需一次", async () => {
    await render("/");
    await clickBrand();
    const empty = router.state.location.search;
    expect(empty).toBe("?conversation=empty-conversation-1");

    await clickBrand();
    expect(router.state.location.search).toBe(empty);
    expect(host.querySelector("output")?.textContent).toBe("创作起始页");

    await act(async () => router.navigate(-1));
    expect(host.querySelector("output")?.textContent).toBe("已保存的创作对话");
});

test("重复打开已激活的创作入口不会增加历史条目", async () => {
    await render("/assets");
    await clickNav("home");
    expect(router.state.location.search).toBe("?conversation=saved-conversation");

    await clickNav("home");
    await act(async () => router.navigate(-1));
    expect(router.state.location.pathname).toBe("/assets");
});

test.each([
    { topBar: false, surface: "侧栏" },
    { topBar: true, surface: "顶栏" },
])("有生成任务时 $surface 品牌入口保留当前对话并提示", async ({ topBar }) => {
    await render("/?conversation=saved-conversation", { busy: true, topBar });
    const previous = router.state.location;
    expect(brandLink(topBar).getAttribute("aria-disabled")).toBe("true");

    await clickBrand(topBar);
    expect(router.state.location).toBe(previous);
    expect(onNavigate).not.toHaveBeenCalled();
    expect(showInfo).toHaveBeenCalledWith("nav.sidebar.switchUnavailable");
    expect(host.querySelector("output")?.textContent).toBe("已保存的创作对话");
});

test.each(["/screen-creation/scene-a?panel=advanced#preview"])("重复鼠标与键盘点击当前入口保留 URL、输入和会话：%s", async (path) => {
    await render(path);
    await enterPrompt("尚未保存的创作描述");
    const originalInput = input();
    const location = router.state.location;
    const restores = restoreEntry.mock.calls.length;
    expect(await clickNav("screen-creation", { detail: 1 })).toBe(true);
    // 键盘激活链接会产生 detail=0、button=0 的 click。
    expect(await clickNav("screen-creation", { detail: 0 })).toBe(true);
    expect(router.state.location).toEqual(location);
    expect(input()).toBe(originalInput);
    expect(input().value).toBe("尚未保存的创作描述");
    expect(mounts).toBe(1);
    expect(unmounts).toBe(0);
    expect(restoreEntry.mock.calls.length).toBe(restores);
    expect(onNavigate).toHaveBeenCalledTimes(2);
});

test("同场景的 query、hash 与历史 key 变化不重挂创作表单", async () => {
    await render("/screen-creation/scene-a?panel=first#original");
    await enterPrompt("保留编辑");
    const key = router.state.location.key;
    await act(async () => {
        await router.navigate("/screen-creation/scene-a?panel=first#original");
    });
    expect(router.state.location.key).not.toBe(key);
    expect(input().value).toBe("保留编辑");
    await act(async () => {
        await router.navigate("/screen-creation/scene-a?panel=second#result");
    });
    expect(router.state.location.key).not.toBe(key);
    expect(input().value).toBe("保留编辑");
    await act(async () => {
        await router.navigate(-1);
    });
    expect(input().value).toBe("保留编辑");
    expect(mounts).toBe(1);
    expect(unmounts).toBe(0);
    expect(restoreEntry).not.toHaveBeenCalled();
});

test("其他导航和未激活的异形屏入口仍正常跳转", async () => {
    await render("/canvas?from=screen#preview");
    const key = router.state.location.key;
    await clickNav("canvas");
    expect(router.state.location.pathname).toBe("/canvas");
    expect(router.state.location.search).toBe("");
    expect(router.state.location.hash).toBe("");
    expect(router.state.location.key).not.toBe(key);
    await clickNav("screen-creation");
    expect(router.state.location.pathname).toBe("/screen-creation");
    expect(host.textContent).toContain("我的创作");
    expect(input()).toBeNull();
    expect(restoreEntry).not.toHaveBeenCalled();
    await clickNav("canvas");
    expect(router.state.location.pathname).toBe("/canvas");
    expect(unmounts).toBe(0);
});

test.each([{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }])("当前入口保留浏览器修改键和其他鼠标按键手势：%j", async (gesture) => {
    await render("/screen-creation/scene-a?panel=advanced#preview");
    const location = router.state.location;
    expect(await clickNav("screen-creation", gesture)).toBe(false);
    expect(router.state.location).toEqual(location);
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(mounts).toBe(1);
});

test("明确切换场景或账号会重建创作会话", async () => {
    await render("/screen-creation/scene-a");
    await enterPrompt("场景甲的输入");
    await act(async () => {
        await router.navigate("/screen-creation/scene-b");
    });
    expect(input().value).toBe("");
    expect(mounts).toBe(2);
    await enterPrompt("账号甲的输入");
    await act(async () => useUserStore.setState({ user: { ...useUserStore.getState().user!, id: "user-b" } }));
    expect(input().value).toBe("");
    expect(mounts).toBe(3);
    expect(unmounts).toBe(2);
});

test("首页的新建入口从命名项目进入制作台", async () => {
    await render("/screen-creation?new=1");
    const dialog = host.querySelector('[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    const name = dialog.querySelector<HTMLInputElement>("input[placeholder]")!;
    const create = [...dialog.querySelectorAll("button")].find((b) => b.textContent === "创建并开始")!;
    expect(create.disabled).toBe(true);
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "中庭新作");
        name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(create.disabled).toBe(false);
    await act(async () => create.click());
    expect(router.state.location.pathname).toMatch(/^\/screen-creation\/.+/);
    expect(mounts).toBe(1);
});

test("首页加载完整项目后导出可编辑 ZIP，失败后可重试且不会重复下载", async () => {
    const [{ createCanvasNode }, { CanvasNodeType }, { emptyScreenWorkflow }, { readZip }] = await Promise.all([
        import("../../src/lib/canvas/canvas-project-domain"),
        import("../../src/types/canvas"),
        import("../../src/lib/canvas/irregular-screen-workflow"),
        import("../../src/lib/zip"),
    ]);
    const full: CanvasProject = {
        id: remoteScenes[0].id,
        createdAt: remoteScenes[0].createdAt,
        updatedAt: remoteScenes[0].updatedAt,
        title: "完整项目名称",
        nodes: [createCanvasNode(CanvasNodeType.Text, { x: 0, y: 10 }, { content: "画布中编辑过的节点" })],
        connections: [],
        creationScene: { kind: "irregular-screen", version: 1, nodeIds: { generation: "gen", controlImage: "uv", outputMask: "mask" }, workflow: emptyScreenWorkflow() },
        chatSessions: [],
        activeChatId: null,
        viewport: { x: 0, y: 0, k: 1 },
        backgroundMode: "dots",
        showImageInfo: false,
        previsScenes: [],
    };
    const loading = Promise.withResolvers<CanvasProject>();
    loadExportProject.mockClear();
    loadExportProject.mockRejectedValueOnce(new Error("项目读取失败")).mockReturnValueOnce(loading.promise);
    const showError = mock();
    const app = spyOn(antd.App, "useApp").mockReturnValue({ message: { error: showError } } as unknown as ReturnType<typeof antd.App.useApp>);
    try {
        await render("/screen-creation");
        const button = Array.from(host.querySelectorAll("article button")).find((b) => b.textContent?.includes("导出项目 ZIP")) as HTMLButtonElement;
        expect(button).toBeDefined();
        await act(async () => button.click());
        expect(showError).toHaveBeenCalledWith("项目读取失败");
        await act(async () => {
            button.click();
            button.click();
        });
        expect(loadExportProject.mock.calls).toEqual([["remote-scene"], ["remote-scene"]]);
        expect(button.disabled).toBe(true);
        const finished = Promise.withResolvers<void>();
        showError.mockImplementationOnce((message) => finished.reject(new Error(message)));
        saveFile.mockImplementationOnce(() => finished.resolve());
        await act(async () => {
            loading.resolve(full);
            await finished.promise;
        });
        expect(showError.mock.calls).toEqual([["项目读取失败"]]);
        expect(saveFile).toHaveBeenCalledTimes(1);
        const zip = await readZip(saveFile.mock.calls[0][0]);
        const item = (JSON.parse(await zip.get("projects.json")!.text()) as CanvasExportFile).projects[0].project;
        expect(item.nodes).toEqual(full.nodes);
        expect(item.creationScene?.workflow).toEqual(full.creationScene?.workflow);
        expect(saveFile.mock.calls[0][1]).toContain(full.title);
        expect(button.disabled).toBe(false);
    } finally {
        app.mockRestore();
    }
});

test("真实首页可继续远端旧项目或直接打开指定历史版本", async () => {
    await render("/screen-creation");
    const row = host.querySelector('article[aria-label="已保存的旧项目"]')!;
    expect(row.textContent).toContain("历史项目");
    await act(async () => row.querySelector("button")!.click());
    expect(router.state.location.pathname).toBe("/screen-creation/remote-scene");
    await act(async () => {
        await router.navigate(-1);
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="查看 已保存的旧项目 V01"]')!.click());
    expect(router.state.location.pathname).toBe("/screen-creation/remote-scene");
    expect(router.state.location.search).toBe("?review=1&version=old-task");
});

test("删除异形屏作品支持取消和失败后重试，成功后首页与搜索缓存一起移除", async () => {
    const project = remoteScenes[0];
    const other = olderProject;
    const libraryPage = (projects: CanvasLibrarySummary[]) => ({ page: 1, pageSize: 40, total: projects.length, hasMore: false, projects });
    const pageKey = screenCreationScenesQueryOptions("user-a").queryKey;
    const searchKey = screenCreationScenesQueryOptions("user-a", project.title).queryKey;
    const recentKey = ["canvas-library", "user-a", "irregular-screen", "recent-generations"];
    const otherAccountKey = screenCreationScenesQueryOptions("user-b").queryKey;
    const otherAccountPage = { pages: [libraryPage([project])], pageParams: [1] };
    queryClient.setQueryData(pageKey, { pages: [libraryPage([project, other])], pageParams: [1] });
    queryClient.setQueryData(searchKey, { pages: [libraryPage([project])], pageParams: [1] });
    queryClient.setQueryData(recentKey, libraryPage([project, other]));
    queryClient.setQueryData(otherAccountKey, otherAccountPage);

    observeCloudLibrary = true;
    const deletion = Promise.withResolvers<void>();
    const refresh = Promise.withResolvers<void>();
    const error = mock();
    const useApp = antd.App.useApp;
    const app = spyOn(antd.App, "useApp").mockImplementation(() => {
        const context = useApp();
        return { ...context, message: { ...context.message, error } };
    });
    const list = spyOn(libraryApi, "listRemoteCanvasProjectsPage").mockImplementation(async ({ query }) => {
        await refresh.promise;
        return libraryPage(query ? [] : [other]);
    });
    deleteProjects.mockClear();
    deleteProjects.mockRejectedValueOnce(new Error("服务繁忙")).mockReturnValueOnce(deletion.promise);
    const row = () => host.querySelector(`article[aria-label="${project.title}"]`);
    const dialog = () => host.querySelector('[role="dialog"][aria-label="删除异形屏作品"]');
    const button = (parent: Element, title: string) => [...parent.querySelectorAll("button")].find((item) => (item.getAttribute("aria-label") || item.textContent?.trim()) === title)!;
    const openDialog = () => act(async () => button(row()!, "删除").click());
    try {
        await render("/screen-creation");
        expect(row()).not.toBeNull();
        expect(host.querySelector(".screen-home-last")?.textContent).toContain(project.title);
        expect(host.querySelector(`[aria-label="查看 ${project.title} V01"]`)).not.toBeNull();
        await openDialog();
        expect(dialog()?.textContent).toContain(project.title);
        await act(async () => button(dialog()!, "取消").click());
        expect(dialog()).toBeNull();
        expect(row()).not.toBeNull();
        expect(deleteProjects).not.toHaveBeenCalled();

        await searchProjects(project.title);
        await openDialog();
        await act(async () => button(dialog()!, "删除").click());
        expect(error.mock.calls[0][0]).toContain("服务繁忙");
        expect(row()).not.toBeNull();
        expect(dialog()).not.toBeNull();
        await act(async () => {
            const confirm = button(dialog()!, "删除");
            confirm.click();
            confirm.click();
        });
        expect(deleteProjects.mock.calls).toEqual([[[project.id]], [[project.id]]]);
        expect(button(dialog()!, "删除").disabled).toBe(true);
        expect(button(dialog()!, "取消").disabled).toBe(true);
        await act(async () => {
            deletion.resolve();
            await deletion.promise;
            await new Promise<void>((resolve) => notifyManager.schedule(resolve));
        });
        expect(dialog()).toBeNull();
        expect(row()).toBeNull();
        expect(host.querySelector(".screen-home-last")?.textContent).toContain(other.title);
        expect(host.querySelector(`[aria-label="查看 ${project.title} V01"]`)).toBeNull();
        expect(host.querySelector(`[aria-label="查看 ${other.title} V02"]`)).not.toBeNull();
        await searchProjects("");
        expect(row()).toBeNull();
        expect(host.querySelector(`article[aria-label="${other.title}"]`)).not.toBeNull();
        expect(queryClient.getQueryData(otherAccountKey)).toEqual(otherAccountPage);
    } finally {
        await act(async () => {
            const activeFetches = queryClient
                .getQueryCache()
                .findAll({ queryKey: ["canvas-library", "user-a", "irregular-screen"] })
                .map((entry) => entry.promise);
            refresh.resolve();
            await Promise.allSettled(activeFetches);
            await new Promise<void>((resolve) => notifyManager.schedule(resolve));
        });
        app.mockRestore();
        list.mockRestore();
    }
});

test("最近出图可直接打开未载入项目页中的版本", async () => {
    await render("/screen-creation");
    for (const section of [".screen-home-last", ".screen-home-film", ".screen-home-library"]) {
        const covers = [...host.querySelectorAll(section + " .screen-home-cover img")];
        expect(covers.length).toBeGreaterThan(0);
        expect(covers.every((cover) => cover.getAttribute("data-variant") === "thumbnail")).toBe(true);
    }
    expect(host.querySelector('article[aria-label="第二页的屏幕"]')).toBeNull();
    const recent = host.querySelector<HTMLButtonElement>('[aria-label="查看 第二页的屏幕 V02"]')!;
    await act(async () => recent.click());
    expect(router.state.location.pathname + router.state.location.search).toBe("/screen-creation/beyond-first-page?review=1&version=recent-output");
});

test("最近出图完成时间相同时按数据库的项目 ID 字节顺序取前三项", async () => {
    const previous = recentQuery.data.projects;
    recentQuery.data.projects = ["screen-𐀀", "screen-\uE000", "screen-a", "screen-A"].map((id) => ({ ...olderProject, id, title: id }));
    try {
        await render("/screen-creation");
        const titles = [...host.querySelectorAll(".screen-home-film button")].map((button) => button.getAttribute("aria-label"));
        expect(titles).toEqual(["查看 screen-A V02", "查看 screen-a V02", "查看 screen-\uE000 V02"]);
    } finally {
        recentQuery.data.projects = previous;
    }
});

test("首页以最新项目摘要过滤旧名称及已删除的成图，同时保留本机新草稿", async () => {
    const { createCanvasNode } = await import("../../src/lib/canvas/canvas-project-domain");
    const { useCanvasStore } = await import("../../src/stores/canvas/use-canvas-store");
    const { createScreenProject } = await import("../../src/pages/screen-creation/screen-project-storage");
    const id = createScreenProject("过期展厅");
    const draft = useCanvasStore.getState().openProject(id)!;
    const result = createCanvasNode("image", { x: 0, y: 0 }, { status: "success", screenVersionId: "removed-version", storageKey: "resource:removed" });
    const stale = { ...remoteScenes[0], id, title: draft.title };
    // A cached search and full document can be older than the unfiltered cloud page.
    localProjects.push({ ...draft, revision: 3, nodes: [result] }, { ...draft, id: "local-new", title: "本机新草稿" });
    remoteScenes.push({ ...stale, revision: 5, title: "新展厅", screen: { versionCount: 0, recentVersions: [] } });
    const key = screenCreationScenesQueryOptions("user-a", draft.title).queryKey;
    queryClient.setQueryDefaults(key, { staleTime: Infinity });
    queryClient.setQueryData(key, { pages: [{ projects: [stale], page: 1, hasMore: false }], pageParams: [1] });
    try {
        await render("/screen-creation");
        expect(host.querySelector('article[aria-label="新展厅"]')?.textContent).toContain("0 个版本");
        expect(host.querySelector('article[aria-label="本机新草稿"]')).not.toBeNull();
        expect(host.querySelector(".screen-home-film")?.textContent).not.toContain("过期展厅");
        await searchProjects(draft.title);
        expect(host.textContent).toContain("没有搜索结果");
        expect(host.querySelector('article[aria-label="过期展厅"]')).toBeNull();
    } finally {
        remoteScenes.pop();
        localProjects.length = 0;
        useCanvasStore.getState().deleteProjects([id]);
    }
});

test("在线最近出图和搜索各自采用服务端返回的项目，首页缓存的旧记录不会补回", async () => {
    const staleTitle = "已在别处更名的展厅";
    const stale = { ...olderProject, id: "stale-main", title: staleTitle, screen: { versionCount: 1, recentVersions: [{ number: 1, taskId: "deleted", storageKey: "resource:deleted", createdAt: "2026-12-02T00:00:00Z" }] } };
    const previous = recentQuery.data.projects;
    const fresh = ["甲", "乙", "丙"].map((title, i) => ({ ...olderProject, id: "fresh-" + i, title }));
    remoteScenes.push(stale);
    recentQuery.data.projects = fresh;
    const search = emptySearchResponse();
    try {
        await render("/screen-creation");
        expect(host.querySelector(`article[aria-label="${staleTitle}"]`)).not.toBeNull();
        expect([...host.querySelectorAll(".screen-home-film button")].map((button) => button.getAttribute("aria-label"))).toEqual(fresh.map((p) => `查看 ${p.title} V02`));
        await searchProjects(staleTitle);
        expect(search.mock.calls.map(([request]) => request.query)).toEqual([staleTitle]);
        expect(host.querySelectorAll("article")).toHaveLength(0);
        expect(host.textContent).toContain("没有搜索结果");
    } finally {
        search.mockRestore();
        recentQuery.data.projects = previous;
        remoteScenes.pop();
    }
});

test("第 41 个项目已有本机完整缓存，在线搜索无匹配后断网仍可找到该项目", async () => {
    const { createScreenProject } = await import("../../src/pages/screen-creation/screen-project-storage");
    const { useCanvasStore } = await import("../../src/stores/canvas/use-canvas-store");
    const id = createScreenProject("本机缓存的第 41 个项目");
    const full = { ...useCanvasStore.getState().openProject(id)!, revision: 7, updatedAt: "2026-11-28T10:00:00Z" };
    const page = Array.from({ length: 39 }, (_, i) => ({ ...remoteScenes[0], id: "page-one-" + i, title: "已加载项目 " + i }));
    remoteScenes.push(...page);
    query.hasNextPage = true;
    localProjects.push(full);
    const dirty = spyOn(syncModule, "hasUnsyncedCanvasChanges").mockReturnValue(false);
    const search = emptySearchResponse();
    const online = onlineManager.isOnline();
    try {
        await render("/screen-creation");
        expect(host.querySelectorAll("article")).toHaveLength(40);
        await searchProjects(full.title);
        expect(search.mock.calls.map(([request]) => request.query)).toEqual([full.title]);
        expect(host.textContent).toContain("没有搜索结果");
        await act(async () => {
            onlineManager.setOnline(false);
        });
        expect([...host.querySelectorAll("article")].map((entry) => entry.getAttribute("aria-label"))).toEqual([full.title]);
        expect(search).toHaveBeenCalledTimes(1);
    } finally {
        await act(async () => {
            onlineManager.setOnline(online);
        });
        dirty.mockRestore();
        search.mockRestore();
        localProjects.pop();
        remoteScenes.splice(-page.length);
        query.hasNextPage = false;
        useCanvasStore.getState().deleteProjects([id]);
    }
});
