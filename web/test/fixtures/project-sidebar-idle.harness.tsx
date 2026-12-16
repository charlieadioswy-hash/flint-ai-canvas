import { afterAll, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";

const browser = new Window({ url: "http://localhost/projects/project" });
const originals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
    window: browser,
    document: browser.document,
    navigator: browser.navigator,
    HTMLElement: browser.HTMLElement,
    SVGElement: browser.SVGElement,
    getComputedStyle: browser.getComputedStyle.bind(browser),
    Element: browser.Element,
    Node: browser.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
})) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { projectSidebarScope, useProjectSidebarIdle } = await import("@/components/layout/use-project-sidebar-idle");

let now = 0;
let timerId = 0;
const timers = new Map<number, { at: number; run: () => void }>();
browser.setTimeout = ((run: () => void, delay: number) => {
    const id = ++timerId;
    timers.set(id, { at: now + delay, run });
    return id;
}) as typeof browser.setTimeout;
browser.clearTimeout = ((id: number) => timers.delete(id)) as typeof browser.clearTimeout;

const mediaListeners = new Set<() => void>();
const media = {
    get matches() {
        return browser.innerWidth >= 1024;
    },
    addEventListener: (_event: string, listener: () => void) => mediaListeners.add(listener),
    removeEventListener: (_event: string, listener: () => void) => mediaListeners.delete(listener),
};
const matchMedia = browser.matchMedia.bind(browser);
browser.matchMedia = ((query: string) => (query === "(min-width: 1024px)" ? media : matchMedia(query))) as typeof browser.matchMedia;

async function advance(ms: number) {
    await act(() => {
        const end = now + ms;
        while (true) {
            const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
            if (!next) break;
            now = next[1].at;
            timers.delete(next[0]);
            next[1].run();
        }
        now = end;
    });
}

function Probe({ pathname }: { pathname: string }) {
    const { collapsed, enabled, setManuallyCollapsed, interactionProps } = useProjectSidebarIdle(pathname);
    return (
        <>
            <aside {...interactionProps} data-collapsed={collapsed} data-enabled={enabled}>
                <button type="button">短剧制作</button>
                <div className="app-workspace-sidebar-brand-row">
                    <button type="button" data-workspace-sidebar-toggle onClick={() => setManuallyCollapsed(!collapsed)}>
                        {collapsed ? "展开菜单" : "收起菜单"}
                    </button>
                </div>
                <input aria-label="菜单搜索" />
            </aside>
            <button type="button" data-outside>
                内容区
            </button>
        </>
    );
}

async function fixture(pathname = "/projects/project", width = 1440) {
    browser.innerWidth = width;
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(() => root.render(<Probe pathname={pathname} />));
    const rail = host.querySelector("aside")!;
    return {
        host,
        rail,
        collapsed: () => rail.dataset.collapsed === "true",
        enabled: () => rail.dataset.enabled === "true",
        update: async (path: string) => await act(() => root.render(<Probe pathname={path} />)),
        resize: async (nextWidth: number) =>
            await act(() => {
                browser.innerWidth = nextWidth;
                mediaListeners.forEach((listener) => listener());
            }),
        close: async () => {
            await act(() => root.unmount());
            host.remove();
        },
    };
}

afterAll(() => {
    browser.happyDOM.abort();
    for (const [key, value] of originals) {
        if (value) Object.defineProperty(globalThis, key, value);
        else Reflect.deleteProperty(globalThis, key);
    }
});

test("只有具体短剧、引导和集制作路由启用", () => {
    for (const path of ["/projects/p", "/projects/p/", "/projects/p/guide", "/projects/p/e/ep"]) expect(projectSidebarScope(path)).toBe("p");
    for (const path of ["/", "/projects", "/projects/new", "/projects/new/guide", "/assets", "/projects/p/other"]) expect(projectSidebarScope(path)).toBeNull();
});

test("初始图文展开，满10秒才收起", async () => {
    const view = await fixture();
    try {
        expect(view.enabled()).toBe(true);
        expect(view.collapsed()).toBe(false);
        await advance(9_999);
        expect(view.collapsed()).toBe(false);
        await advance(1);
        expect(view.collapsed()).toBe(true);
    } finally {
        await view.close();
    }
});

test("悬停展开并保持，移出后重新等待10秒", async () => {
    const view = await fixture();
    try {
        await advance(10_000);
        await act(() => view.rail.dispatchEvent(new browser.MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body })));
        expect(view.collapsed()).toBe(false);
        await advance(30_000);
        expect(view.collapsed()).toBe(false);
        await act(() => view.rail.dispatchEvent(new browser.MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })));
        await advance(9_999);
        expect(view.collapsed()).toBe(false);
        await advance(1);
        expect(view.collapsed()).toBe(true);
    } finally {
        await view.close();
    }
});

test("点击重置闲置时间，鼠标点击留下焦点不会永久阻止收起", async () => {
    const view = await fixture();
    try {
        const button = view.rail.querySelector("button")!;
        await advance(5_000);
        await act(() => {
            button.dispatchEvent(new browser.PointerEvent("pointerdown", { bubbles: true }));
            button.focus();
            button.click();
        });
        await advance(9_999);
        expect(view.collapsed()).toBe(false);
        await advance(1);
        expect(view.collapsed()).toBe(true);
    } finally {
        await view.close();
    }
});

test("键盘焦点在菜单内保持展开，离开后开始计时", async () => {
    const view = await fixture();
    try {
        await advance(10_000);
        await act(() => view.rail.querySelector("button")!.focus());
        expect(view.collapsed()).toBe(false);
        await advance(30_000);
        expect(view.collapsed()).toBe(false);
        await act(() => view.rail.querySelector("input")!.focus());
        await advance(30_000);
        expect(view.collapsed()).toBe(false);
        await act(() => view.host.querySelector<HTMLButtonElement>("[data-outside]")!.focus());
        await advance(10_000);
        expect(view.collapsed()).toBe(true);
    } finally {
        await view.close();
    }
});

test("离开项目清理计时器，进入另一个项目恢复展开", async () => {
    const view = await fixture();
    try {
        await advance(10_000);
        await view.update("/projects/project/guide");
        expect(view.collapsed()).toBe(true);
        await view.update("/projects");
        expect(view.enabled()).toBe(false);
        expect(view.collapsed()).toBe(false);
        expect(timers.size).toBe(0);
        await view.update("/projects/another");
        expect(view.collapsed()).toBe(false);
        expect(timers.size).toBe(1);
    } finally {
        await view.close();
        expect(timers.size).toBe(0);
    }
});

test("手动收起不被悬停和键盘打断，同一作品切换分集保留选择", async () => {
    const view = await fixture();
    try {
        const toggle = view.rail.querySelector<HTMLButtonElement>("[data-workspace-sidebar-toggle]")!;
        const nav = view.rail.querySelector("button")!;
        await act(() => toggle.click());
        await act(() => {
            nav.dispatchEvent(new browser.MouseEvent("mouseover", { bubbles: true }));
            nav.focus();
            nav.dispatchEvent(new browser.KeyboardEvent("keydown", { bubbles: true, key: "Tab" }));
        });
        await view.update("/projects/project/e/second");
        expect(view.collapsed()).toBe(true);
        await view.resize(390);
        expect(view.collapsed()).toBe(false);
        await view.resize(1440);
        expect(view.collapsed()).toBe(true);
        await view.update("/projects/another");
        expect(view.collapsed()).toBe(false);
        await view.update("/projects/project");
        expect(view.collapsed()).toBe(false);
    } finally {
        await view.close();
    }
});

test("自动收起后操作开关不会先自动展开，手动展开后不再超时收起", async () => {
    const view = await fixture();
    try {
        const toggle = view.rail.querySelector<HTMLButtonElement>("[data-workspace-sidebar-toggle]")!;
        await advance(10_000);
        await act(() => toggle.parentElement!.dispatchEvent(new browser.MouseEvent("mouseover", { bubbles: true })));
        expect(view.collapsed()).toBe(true);
        await act(() => {
            toggle.dispatchEvent(new browser.MouseEvent("mouseover", { bubbles: true }));
            toggle.focus();
            toggle.dispatchEvent(new browser.KeyboardEvent("keydown", { bubbles: true, key: "Enter" }));
        });
        expect(view.collapsed()).toBe(true);
        await act(() => toggle.click());
        expect(view.collapsed()).toBe(false);
        await act(() => {
            toggle.dispatchEvent(new browser.MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body }));
            view.host.querySelector<HTMLButtonElement>("[data-outside]")!.focus();
        });
        await advance(30_000);
        expect(view.collapsed()).toBe(false);
        expect(timers.size).toBe(0);
    } finally {
        await view.close();
    }
});

test("移动端保持完整菜单，跨断点时重新按桌面计时", async () => {
    const view = await fixture("/projects/project", 390);
    try {
        await advance(30_000);
        expect(view.collapsed()).toBe(false);
        expect(timers.size).toBe(0);
        await view.resize(1440);
        await advance(10_000);
        expect(view.collapsed()).toBe(true);
        await view.resize(390);
        expect(view.collapsed()).toBe(false);
        expect(timers.size).toBe(0);
    } finally {
        await view.close();
    }
});

test("短剧作品从顶栏返回列表，简易单集制作从手机侧栏回到创作首页", async () => {
    mock.module("@/components/auth/auth-login-link", () => ({ AuthLoginLink: () => null }));
    mock.module("@/components/layout/banner-announcements-slider", () => ({ BannerAnnouncementsSlider: () => null }));
    mock.module("@/components/layout/workspace-account-menu", () => ({ WorkspaceAccountMenu: () => null }));
    mock.module("@/components/layout/workspace-wallet-modal", () => ({ WorkspaceWalletHost: () => null }));
    mock.module("@/components/layout/workspace-storage-limit-notice", () => ({ WorkspaceStorageLimitNotice: () => null }));
    mock.module("@/components/layout/generation-success-notifier", () => ({ GenerationSuccessNotifier: () => null }));
    mock.module("@/components/layout/model-setup-guide", () => ({ ModelSetupGuide: () => null }));
    const { createMemoryRouter, RouterProvider } = await import("react-router");
    const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
    const { AppWorkspaceShell } = await import("@/components/layout/app-top-nav");
    const { DramaProjectTopbar } = await import("@/pages/projects/studio/project-topbar");
    const client = new QueryClient();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    browser.innerWidth = 1440;
    const router = createMemoryRouter(
        [
            {
                path: "/projects/:projectId/*",
                element: (
                    <AppWorkspaceShell>
                        <DramaProjectTopbar name="短剧" stage="分镜" />
                    </AppWorkspaceShell>
                ),
            },
            { path: "/projects", element: <div>短剧列表</div> },
            { path: "/", element: <div>创作首页</div> },
        ],
        { initialEntries: ["/projects/p"] },
    );
    try {
        await act(() =>
            root.render(
                <QueryClientProvider client={client}>
                    <RouterProvider router={router} />
                </QueryClientProvider>,
            ),
        );
        const sidebar = host.querySelector(".app-workspace-sidebar");
        expect(sidebar).not.toBeNull();
        await act(() => sidebar!.querySelector<HTMLButtonElement>("[data-workspace-sidebar-toggle]")!.click());
        expect(sidebar!.classList.contains("is-collapsed")).toBe(true);
        await act(() => host.querySelector<HTMLAnchorElement>('.app-workspace-topbar a[aria-label="返回短剧列表"]')!.click());
        expect(router.state.location.pathname).toBe("/projects");

        browser.innerWidth = 390;
        await act(() => router.navigate("/projects/p/e/ep"));
        expect(host.querySelector('.app-workspace-topbar a[aria-label="返回短剧列表"]')).not.toBeNull();
        await act(() => host.querySelector<HTMLButtonElement>(".app-workspace-mobile-menu")!.click());
        await act(() => host.querySelector<HTMLAnchorElement>(".app-workspace-sidebar.is-mobile-expanded .app-workspace-sidebar-brand-button")!.click());
        expect(router.state.location.pathname + router.state.location.search).toBe("/?conversation=home");
    } finally {
        await act(() => root.unmount());
        router.dispose();
        client.clear();
        host.remove();
    }
});
