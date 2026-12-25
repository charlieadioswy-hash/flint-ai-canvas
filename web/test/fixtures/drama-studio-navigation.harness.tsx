import { afterAll, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ButtonHTMLAttributes, ReactNode } from "react";
import type { DramaCast, DramaEpisodeDetail, DramaJob, DramaSegment, DramaShot, DramaSummary } from "@/services/api/drama";
import type { CastEditorDialogProps } from "@/pages/projects/studio/cast-editor-dialog";
import type { EpisodeEmpty } from "@/pages/projects/studio/storyboard";
import { dramaKeys } from "@/lib/drama/drama-query-keys";

const browser = new Window({ url: "http://localhost/projects/project/e/episode" });
const originals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({ window: browser, document: browser.document, navigator: browser.navigator, HTMLElement: browser.HTMLElement, Element: browser.Element, Node: browser.Node, IS_REACT_ACT_ENVIRONMENT: true })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter, Route, Routes, useLocation, useNavigate } = await import("react-router");
type ButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type"> & { type?: string; size?: string; shape?: string; icon?: ReactNode; loading?: boolean };
const antd = await import("antd");
mock.module("antd", () => ({
    ...antd,
    App: { useApp: () => ({ message: { success() {}, error() {} }, modal: { confirm() {} } }) },
    Button: ({ type: _type, size: _size, shape: _shape, loading, icon, children, ...props }: ButtonProps) => (
        <button {...props} type="button" disabled={loading || props.disabled}>
            {icon}
            {children}
        </button>
    ),
    Dropdown: ({ children }: { children: ReactNode }) => children,
}));
mock.module("@/components/layout/workspace-page", () => ({ WorkspacePage: ({ children }: { children: ReactNode }) => children }));
mock.module("@/components/layout/workspace-state", () => ({ WorkspaceLoadingState: () => null, WorkspaceErrorState: () => null }));
mock.module("@/components/ui/base/segmented-control", () => ({ SegmentedControl: () => null }));
mock.module("@/pages/projects/workflow", () => ({ default: () => <div data-simple-studio /> }));
mock.module("@/pages/projects/workflow-batch", () => ({ WorkflowBatch: () => null }));
mock.module("@/pages/projects/workflow-storyboard-draft", () => ({ WorkflowStoryboardDraft: () => null }));
mock.module("@/pages/projects/studio/drama-media-action-dialog", () => ({ DramaMediaActionDialog: () => null }));
mock.module("@/pages/projects/studio/use-drama-media-action", () => ({ useDramaMediaAction: () => ({ state: { submitting: false }, requestVideo() {} }) }));
for (const [path, names] of [
    ["panels", ["CastPanel", "InboxPanel", "SettingsPanel"]],
    ["episode-delete-modal", ["EpisodeDeleteModal"]],
    ["episode-rewrite-modal", ["EpisodeRewriteModal"]],
    ["episode-rail", ["EpisodeRail"]],
    ["episode-source", ["AddEpisodeModal"]],
    ["asset-transfer", ["AssetImportModal", "AssetPackageModal"]],
    ["chapter-picker", ["ChapterPickerModal"]],
    ["final-view", ["FinalView"]],
    ["studio-opening", ["StudioOpening"]],
    ["project-asset-audit", ["ProjectAssetAudit"]],
    ["episode-rename-modal", ["EpisodeRenameModal"]],
    ["genesis", ["StudioGenesis"]],
    ["queue-bar", ["QueueBar"]],
    ["script-view", ["ScriptView"]],
] as const) {
    mock.module(`@/pages/projects/studio/${path}`, () => Object.fromEntries(names.map((name) => [name, () => null])));
}
mock.module("@/pages/projects/studio/storyboard", () => ({
    Storyboard: ({ empty }: { empty: EpisodeEmpty }) => (
        <div>
            <h2>{empty.title}</h2>
            <p>{empty.text}</p>
            {empty.action}
        </div>
    ),
}));
let dialog: { detail?: DramaEpisodeDetail; segmentIndex?: number; shotId?: string; onOpenCast: (id: string) => void; onInsertShot: (shot: DramaShot, position: "before" | "after") => void; onDeleteShot: (shot: DramaShot) => void };
mock.module("@/pages/projects/studio/segment-dialog", () => ({
    SegmentDialog: (props: typeof dialog) => {
        dialog = props;
        return null;
    },
}));
let castDialog: CastEditorDialogProps | undefined;
mock.module("@/pages/projects/studio/cast-editor-dialog", () => ({
    CastEditorDialog: (props: CastEditorDialogProps) => {
        castDialog = props;
        return (
            <div role="dialog" data-cast-dialog={props.castId}>
                <button type="button" onClick={props.onClose}>
                    关闭资产设定
                </button>
                <button type="button" onClick={props.onChanged}>
                    保存资产设定
                </button>
            </div>
        );
    },
}));
const noopRequest = async () => ({});
let insertResult: Promise<{ shot: DramaShot }> | undefined;
let removeResult: Promise<void> | undefined;
const approvals: string[] = [];
mock.module("@/services/api/drama", () => ({
    approveDramaEpisode: async (_projectId: string, episodeId: string) => {
        approvals.push(episodeId);
        return { ...detail, episode: { ...detail.episode, approved: true } };
    },
    composeDramaEpisode: noopRequest,
    formatDramaInboxCount: String,
    deleteDramaShot: async () => {
        await removeResult;
        return {};
    },
    generateDramaSegments: noopRequest,
    insertDramaShot: async () => insertResult || { shot: { id: "inserted" } as DramaShot },
    pauseDrama: noopRequest,
    reprocessDramaSegmentVideo: noopRequest,
    regenerateDramaCast: noopRequest,
    releaseDramaMedia: noopRequest,
    renameDramaEpisode: noopRequest,
    rescriptDramaEpisode: noopRequest,
    retryFailedDrama: noopRequest,
    retryDramaProjectText: noopRequest,
    startDrama: noopRequest,
    updateDramaSegment: noopRequest,
    updateDramaSegmentReferences: noopRequest,
    writeDramaSegmentPrompts: noopRequest,
    updateDramaShot: noopRequest,
}));
const episode = { id: "episode", projectId: "project", number: 1, title: "序章", stage: "review", stats: { segments: 1 }, shotCount: 1, awaitingMedia: false };
const summary = {
    project: { id: "project", name: "真实制作台导航" },
    production: { status: "running", chapterCount: 1, guideStep: "completed", planDone: true, settings: { assets: { characterRatio: "9:16" }, models: { video: {} }, reviewMode: "auto" } },
    episodes: [episode],
    inbox: [],
    jobCounts: {},
} as unknown as DramaSummary;
let detail = { episode, shots: [], segments: [], jobs: [] } as unknown as DramaEpisodeDetail;
const cast = [
    { id: "hero", projectId: "project", kind: "character", name: "林溪" },
    { id: "room", projectId: "project", kind: "scene", name: "卧室" },
] as DramaCast[];
const invalidations: { projectId: string; episodeId?: string }[] = [];
mock.module("@/pages/projects/studio/use-studio", () => ({
    dramaKeys,
    useDramaSummary: (projectId: string) => ({ data: { ...summary, project: { ...summary.project, id: projectId } }, isLoading: false, isError: false }),
    useDramaEpisode: () => ({ data: detail }),
    useDramaCast: () => ({ cast, byId: new Map(cast.map((item) => [item.id, item])) }),
    useDramaInvalidate: (projectId: string) => (episodeId?: string) => {
        invalidations.push({ projectId, episodeId });
    },
    useOpenDramaCanvas: () => ({ opening: null, open: noopRequest }),
    isTypingTarget: () => false,
}));
const { default: DramaStudioPage } = await import("@/pages/projects/detail");

let navigateTo: (path: string) => void;
function Location() {
    const location = useLocation();
    navigateTo = useNavigate();
    return (
        <output data-location data-pathname={location.pathname}>
            {location.search}
        </output>
    );
}
async function fixture(search: string) {
    const query = new QueryClient();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(() =>
        root.render(
            <QueryClientProvider client={query}>
                <MemoryRouter initialEntries={[`/projects/project/e/episode?${search}`]}>
                    <Location />
                    <Routes>
                        <Route path="/projects" element={null} />
                        <Route path="/projects/:projectId/e/:episodeId" element={<DramaStudioPage />} />
                    </Routes>
                </MemoryRouter>
            </QueryClientProvider>,
        ),
    );
    return {
        host,
        query,
        close: async () => {
            await act(() => root.unmount());
            host.remove();
            query.clear();
        },
    };
}

function clickLabel(host: HTMLElement, label: string) {
    const button = [...host.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim() === label);
    expect(button).toBeDefined();
    button!.click();
}

afterAll(() => {
    browser.happyDOM.abort();
    for (const [key, value] of originals) {
        if (value) Object.defineProperty(globalThis, key, value);
        else Reflect.deleteProperty(globalThis, key);
    }
});

for (const search of ["tab=script", "tab=final", "view=cast", "view=inbox", "view=settings"]) {
    test(`旧详细深链 ${search} 返回分镜仍留在详细制作台`, async () => {
        const view = await fixture(search);
        try {
            const selector = search.startsWith("tab=") ? ".drama-tabs button" : ".drama-nav button";
            const text = search.startsWith("tab=") ? "分镜" : "制作";
            expect(view.host.querySelector("[data-simple-studio]")).toBeNull();
            const button = [...view.host.querySelectorAll<HTMLButtonElement>(selector)].find((item) => item.textContent?.trim() === text);
            expect(button).toBeDefined();
            await act(() => button!.click());
            expect(view.host.querySelector("[data-simple-studio]")).toBeNull();
            const params = new URLSearchParams(view.host.querySelector("[data-location]")!.textContent!);
            expect(params.get("mode")).toBe("advanced");
            expect(params.has(search.split("=")[0])).toBe(false);
            expect(view.host.querySelector(".drama-studio")).not.toBeNull();
        } finally {
            await view.close();
        }
    });
}

test("单集成片深链在有待生成视频时可返回本集制作台", async () => {
    episode.awaitingMedia = true;
    const view = await fixture("tab=final");
    try {
        expect(view.host.querySelector('[role="tab"][aria-selected="true"]')?.textContent?.trim()).toBe("成片");
        expect(view.host.querySelector('button[aria-label="待生成内容 · 1 集"]')).not.toBeNull();
        const back = view.host.querySelector<HTMLAnchorElement>('a[aria-label="返回制作台"]');
        expect(back).not.toBeNull();
        await act(() => back!.click());
        const location = view.host.querySelector("[data-location]")!;
        expect(location.getAttribute("data-pathname")).toBe("/projects/project/e/episode");
        expect(location.textContent).toBe("?mode=advanced");
    } finally {
        episode.awaitingMedia = false;
        await view.close();
    }
});

test("确认本集后进入分镜，提示用户逐镜生成", async () => {
    summary.production.settings.reviewMode = "every";
    detail.segments = [{ index: 0, videoPrompt: "镜头推进", promptStatus: "ready" } as DramaSegment];
    const view = await fixture("tab=script");
    try {
        await act(() => clickLabel(view.host, "确认并进入分镜"));
        expect(approvals).toEqual(["episode"]);
        const params = new URLSearchParams(view.host.querySelector("[data-location]")!.textContent!);
        expect(params.get("tab")).toBe("board");
        expect(params.get("mode")).toBe("advanced");
        expect(view.host.textContent).toContain("进入分镜逐镜生成视频");
    } finally {
        summary.production.settings.reviewMode = "auto";
        detail.segments = [];
        await view.close();
    }
});

test("首次编排的末尾剧情段补齐后，详细台引导预览新稿", async () => {
    const original = detail;
    const error = "第 3 镜起的分镜尚未划入剧情段";
    const scriptJob = { id: "failed-script", kind: "script", status: "failed", error } as DramaJob;
    try {
        for (const tailCompleted of [true, undefined]) {
            detail = {
                ...original,
                episode: { ...original.episode, stage: "script", shotCount: 0, error },
                scriptJob,
                storyboardDraft: {
                    id: scriptJob.id,
                    story: true,
                    groups: [{ firstShot: 1, lastShot: 3, title: "归来" }],
                    shots: Array.from({ length: 3 }, () => ({ scene: "客厅", action: "环顾四周", dialogue: "" })),
                    durations: [5000, 5000, 5000],
                    tailCompleted,
                },
            };
            const view = await fixture("mode=advanced");
            try {
                if (tailCompleted) {
                    expect(view.host.textContent).toContain("本集分镜新稿待应用");
                    expect(view.host.textContent).not.toContain(error);
                    expect(view.host.textContent).not.toContain("重新改编本集");
                } else {
                    expect(view.host.textContent).toContain(error);
                    expect(view.host.textContent).toContain("重新改编本集");
                }
            } finally {
                await view.close();
            }
        }
    } finally {
        detail = original;
    }
});

for (const operation of ["insert", "delete"] as const) {
    test(`详细台${operation === "insert" ? "插入" : "删除"}镜头在途切回简易台后不被旧回执切回`, async () => {
        const view = await fixture("mode=advanced&segment=0");
        let finish!: () => void;
        if (operation === "insert") {
            insertResult = new Promise((resolve) => {
                finish = () => resolve({ shot: { id: "inserted" } as DramaShot });
            });
        } else
            removeResult = new Promise((resolve) => {
                finish = resolve;
            });
        try {
            const shot = { id: "shot-one", episodeId: "episode", projectId: "project", segmentIndex: 0 } as DramaShot;
            await act(() => {
                if (operation === "insert") dialog.onInsertShot(shot, "after");
                else dialog.onDeleteShot(shot);
            });
            await act(() => clickLabel(view.host, "简易制作台"));
            expect(view.host.querySelector("[data-simple-studio]")).not.toBeNull();
            await act(async () => {
                finish();
                await Promise.resolve();
            });
            expect(view.host.querySelector("[data-simple-studio]")).not.toBeNull();
        } finally {
            insertResult = undefined;
            removeResult = undefined;
            await view.close();
        }
    });
}

test("详细台段参考打开精确资产弹窗，关闭后保留原集段镜头与地址", async () => {
    const shot = { id: "shot-one", episodeId: "episode", projectId: "project", segmentIndex: 0 } as DramaShot;
    detail.shots = [shot];
    const view = await fixture("mode=advanced&segment=0&shot=shot-one&scope=all");
    try {
        const originalLocation = view.host.querySelector("[data-location]")!.textContent;
        for (const id of ["hero", "room", "missing"]) {
            await act(() => dialog.onOpenCast(id));
            expect(view.host.querySelector("[data-cast-dialog]")?.getAttribute("data-cast-dialog")).toBe(id);
            expect(castDialog?.castId).toBe(id);
            expect(castDialog?.cast).toBe(cast);
            expect(castDialog?.summary.project.id).toBe("project");
            expect(view.host.querySelector("[data-location]")!.textContent).toBe(originalLocation);
            expect(view.host.querySelector("[data-location]")!.getAttribute("data-pathname")).toBe("/projects/project/e/episode");
            expect(dialog.detail).toBe(detail);
            expect(dialog.segmentIndex).toBe(0);
            expect(dialog.shotId).toBe("shot-one");
            await act(() => clickLabel(view.host, "关闭资产设定"));
            expect(view.host.querySelector("[data-cast-dialog]")).toBeNull();
            expect(view.host.querySelector("[data-location]")!.textContent).toBe(originalLocation);
            expect(dialog.segmentIndex).toBe(0);
            expect(dialog.shotId).toBe("shot-one");
        }
    } finally {
        detail.shots = [];
        await view.close();
    }
});

for (const nextPath of ["/projects/project/e/episode?mode=advanced&segment=1", "/projects/another-project/e/episode?mode=advanced&segment=0"]) {
    test(`详细台资产弹窗随路由变化清除：${nextPath}`, async () => {
        const view = await fixture("mode=advanced&segment=0");
        try {
            await act(() => dialog.onOpenCast("hero"));
            expect(view.host.querySelector("[data-cast-dialog]")).not.toBeNull();
            await act(() => navigateTo(nextPath));
            expect(view.host.querySelector("[data-cast-dialog]")).toBeNull();
            expect(view.host.querySelector("[data-location]")!.getAttribute("data-pathname")).toBe(nextPath.split("?")[0]);
        } finally {
            await view.close();
        }
    });
}

test("详细台资产保存刷新共享数据与当前作品全部集详情，保留弹窗和路由", async () => {
    const view = await fixture("mode=advanced&segment=0&scope=all");
    const ownKeys = [dramaKeys.episode("project", "episode"), dramaKeys.episode("project", "another-episode")];
    const otherKey = dramaKeys.episode("another-project", "episode");
    try {
        for (const key of [...ownKeys, otherKey]) view.query.setQueryData(key, detail);
        invalidations.length = 0;
        await act(() => dialog.onOpenCast("room"));
        const originalLocation = view.host.querySelector("[data-location]")!.textContent;
        await act(() => clickLabel(view.host, "保存资产设定"));
        expect(invalidations).toEqual([{ projectId: "project", episodeId: undefined }]);
        for (const key of ownKeys) expect(view.query.getQueryState(key)?.isInvalidated).toBe(true);
        expect(view.query.getQueryState(otherKey)?.isInvalidated).toBe(false);
        expect(view.host.querySelector("[data-cast-dialog]")?.getAttribute("data-cast-dialog")).toBe("room");
        expect(view.host.querySelector("[data-location]")!.textContent).toBe(originalLocation);
    } finally {
        invalidations.length = 0;
        await view.close();
    }
});
