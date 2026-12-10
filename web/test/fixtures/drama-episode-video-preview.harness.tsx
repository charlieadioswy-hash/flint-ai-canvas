import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { createElement, type ReactNode } from "react";

import type { DramaEpisodeDetail, DramaEpisodeVideoExport, DramaEpisodeVideoTake } from "@/services/api/drama";

const browser = new Window({ url: "http://localhost/projects/project/e/episode?step=preview" });
for (const [key, value] of Object.entries({ window: browser, document: browser.document, navigator: browser.navigator, HTMLElement: browser.HTMLElement, Node: browser.Node, Event: browser.Event, IS_REACT_ACT_ENVIRONMENT: true })) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
}
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { ApiError } = await import("@/services/api/request");

const take = (id: string, kind: DramaEpisodeVideoTake["kind"], shotIds: string[], version: number, status: DramaEpisodeVideoTake["status"] = "ready"): DramaEpisodeVideoTake => ({
    id,
    ownerId: kind === "shot" ? shotIds[0] : id,
    kind,
    shotIds,
    version,
    status,
    resourceId: status === "ready" ? `video-${id}` : undefined,
    durationMs: 3000,
    current: false,
    createdAt: "2026-12-10T00:00:00Z",
});
const history = [take("group", "group", ["a", "b"], 1), take("b1", "shot", ["b"], 1), take("a2", "shot", ["a"], 2), take("failed", "shot", ["a"], 3, "failed"), take("old-left", "segment", [], 1), take("old-right", "segment", [], 1)];
const detail = {
    episode: { id: "episode", number: 1, revision: 5, finalResourceId: "previous-final" },
    shots: [
        { id: "a", position: 0, name: "推门" },
        { id: "b", position: 1, name: "回头" },
        { id: "c", position: 2, name: "开灯" },
    ],
    segments: [],
} as unknown as DramaEpisodeDetail;
const reads: Array<string | undefined> = [];
const exportReads: Array<string | undefined> = [];
const recentReads: Array<string | undefined> = [];
const renders: unknown[] = [];
const downloads: string[] = [];
let netErrorAfterSubmit = false;
let downloadFailed = false;
let exportFileAvailable = true;
let backendRevision = 5;
let exportWindow: "keep-requested" | "missing-requested" | undefined;
let queuedRenders = 0;
let storedExport: DramaEpisodeVideoExport | undefined;
let scopedReadError: Error | undefined;

mock.module("antd", () => ({
    Button: ({ children, icon, loading: _loading, type: _type, size: _size, ...props }: { children?: ReactNode; icon?: ReactNode } & Record<string, unknown>) => createElement("button", props, icon, children),
}));
mock.module("@/stores/use-user-store", () => ({ useUserStore: (select: (state: { user: { id: string } }) => string) => select({ user: { id: "user" } }) }));
mock.module("@/pages/projects/studio/use-drama-operation-scope", () => ({ useDramaOperationScope: () => ({ capture, isCurrent }) }));
const capture = () => ({});
const isCurrent = () => true;
mock.module("@/services/api/drama", () => ({
    listDramaEpisodeVideoTakes: async (_projectId: string, _episodeId: string, beforeTakeId?: string) => {
        reads.push(beforeTakeId);
        return beforeTakeId ? { takes: [take("a1", "shot", ["a"], 1)] } : { takes: history, nextBeforeTakeId: "b1" };
    },
    renderDramaEpisode: async (projectId: string, episodeId: string, input: { expectedRevision: number; takeIds: string[] }) => {
        renders.push({ projectId, episodeId, ...input });
        if (input.expectedRevision !== backendRevision) throw new Error("本集内容已修改，请刷新后重试");
        if (storedExport && exportFileAvailable) return { jobs: 0, jobId: storedExport.jobId, export: storedExport };
        queuedRenders++;
        const receipt = { jobId: `selected-job-${queuedRenders}`, status: "queued" as const, takeIds: input.takeIds, matchesCurrentAspect: true };
        storedExport = { ...receipt, status: "succeeded", resourceId: queuedRenders === 1 ? "selected-result" : "recovered-result" };
        exportFileAvailable = true;
        return { jobs: 1, jobId: receipt.jobId, export: receipt };
    },
    listDramaEpisodeVideoExports: async (_projectId: string, _episodeId: string, jobId?: string) => {
        exportReads.push(jobId);
        if (storedExport && netErrorAfterSubmit) throw new Error("任务暂时无法读取");
        if (exportWindow) {
            const laterJobs: DramaEpisodeVideoExport[] = Array.from({ length: 20 }, (_, index) => ({
                jobId: `later-${index}`,
                status: "succeeded",
                takeIds: ["a2"],
                resourceId: `later-resource-${index}`,
                matchesCurrentAspect: true,
            }));
            if (exportWindow === "keep-requested" && storedExport && storedExport.jobId === jobId) laterJobs.push(storedExport);
            return { exports: laterJobs };
        }
        return { exports: storedExport ? [storedExport] : [] };
    },
    getRecentDramaEpisodeVideoExport: async (_projectId: string, _episodeId: string, jobId?: string) => {
        recentReads.push(jobId);
        if (jobId && scopedReadError) throw scopedReadError;
        if (!storedExport || !exportFileAvailable || (jobId && storedExport.jobId !== jobId)) throw new ApiError("没有可下载的历史合成视频", { status: 404 });
        return storedExport;
    },
}));
mock.module("@/pages/projects/drama-shared", () => ({
    downloadResource: async (id: string) => {
        if (id === "selected-result" && downloadFailed) throw new Error("下载链接暂不可用");
        downloads.push(id);
    },
}));
mock.module("@/pages/projects/studio/segment-parts", () => ({ secondsLabel: (ms: number) => `${ms / 1000}s` }));
mock.module("@/pages/projects/studio/asset-transfer", () => ({
    JianyingDraftModal: ({ takeIds, onClose }: { takeIds: string[]; onClose: () => void }) => (
        <div role="dialog" aria-label="剪映草稿" data-take-ids={takeIds.join(",")}>
            <button onClick={onClose}>关闭剪映</button>
        </div>
    ),
}));
mock.module("@/pages/projects/workflow-video-preview-dialog", () => ({
    WorkflowVideoPreviewDialog: ({ resourceId, title, onClose }: { resourceId: string; title: string; onClose: () => void }) => (
        <div role="dialog" aria-label={title} data-resource={resourceId}>
            <button onClick={onClose}>关闭播放</button>
        </div>
    ),
}));

const { WorkflowEpisodeVideoPreview } = await import("@/pages/projects/workflow-episode-video-preview");
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

async function waitFor(predicate: () => unknown) {
    for (let round = 0; round < 30 && !predicate(); round++) await act(settle);
    expect(Boolean(predicate())).toBe(true);
}

beforeEach(() => {
    reads.length = 0;
    exportReads.length = 0;
    recentReads.length = 0;
    renders.length = 0;
    downloads.length = 0;
    netErrorAfterSubmit = false;
    downloadFailed = false;
    exportFileAvailable = true;
    backendRevision = 5;
    exportWindow = undefined;
    queuedRenders = 0;
    storedExport = undefined;
    scopedReadError = undefined;
});

afterAll(async () => browser.happyDOM.abort());

test("剧集历史可逐片段选版、重排、播放，并按同一顺序合成和导出剪映", async () => {
    netErrorAfterSubmit = true;
    downloadFailed = true;
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const renderPreview = (unavailable = false) =>
        act(async () => {
            root.render(
                <QueryClientProvider client={client}>
                    <WorkflowEpisodeVideoPreview projectId="project" title="测试短剧" detail={detail} jobsActive={false} unavailable={unavailable} onChanged={() => undefined} />
                </QueryClientProvider>,
            );
            await settle();
        });
    await renderPreview();
    const input = (label: string) => host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
    const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent === label || node.getAttribute("aria-label") === label);
    const order = () => [...host.querySelectorAll("[aria-label='成片顺序'] li strong")].map((node) => node.textContent);
    const click = async (element: HTMLElement | undefined | null) => {
        expect(element).toBeTruthy();
        await act(async () => {
            element!.click();
            await settle();
        });
    };
    try {
        await waitFor(() => input("选择 回头 · 版本 1"));
        expect([...host.querySelectorAll(".drama-episode-video-row h4")].map((row) => row.textContent)).toEqual(["推门", "多镜头 · 第 1、2 镜", "回头", "开灯", "多镜头 · 历史剧情段", "多镜头 · 历史剧情段"]);
        const oldTakes = [...host.querySelectorAll<HTMLInputElement>('input[aria-label="选择 多镜头 · 历史剧情段 · 版本 1"]')];
        expect(oldTakes).toHaveLength(2);
        await click(oldTakes[0]);
        await click(oldTakes[1]);
        expect(order()).toHaveLength(2);
        await click(oldTakes[0]);
        await click(oldTakes[1]);
        expect(input("选择 推门 · 版本 3")).toBeNull();
        expect(button("播放 推门 · 版本 3")?.disabled).toBe(true);
        expect(button("下载成片")?.disabled).toBe(true);

        await click(button("播放 推门 · 版本 2"));
        expect(host.querySelector("[role='dialog']")?.getAttribute("data-resource")).toBe("video-a2");
        await click(button("关闭播放"));
        const group = button("播放 多镜头 · 第 1、2 镜 · 版本 1")?.closest("li");
        expect(group).toBeTruthy();
        await act(async () => group!.dispatchEvent(new browser.MouseEvent("dblclick", { bubbles: true })));
        expect(host.querySelector("[role='dialog']")?.getAttribute("data-resource")).toBe("video-group");
        await click(button("关闭播放"));

        await click(input("选择 回头 · 版本 1"));
        await click(input("选择 推门 · 版本 2"));
        expect(order()).toEqual(["推门", "回头"]);
        await click(button("加载更早版本"));
        await waitFor(() => input("选择 推门 · 版本 1"));
        expect(reads).toEqual([undefined, "b1"]);
        await click(input("选择 推门 · 版本 1"));
        expect(input("选择 推门 · 版本 2")?.checked).toBe(false);
        expect(order()).toEqual(["推门", "回头"]);
        await click(input("选择 多镜头 · 第 1、2 镜 · 版本 1"));
        await click(button("上移 回头 · 版本 1"));
        await click(button("上移 回头 · 版本 1"));
        expect(order()).toEqual(["回头", "推门", "多镜头 · 第 1、2 镜"]);

        await click(button("导出剪映草稿"));
        expect(host.querySelector("[aria-label='剪映草稿']")?.getAttribute("data-take-ids")).toBe("b1,a1,group");
        await click(button("关闭剪映"));
        await renderPreview(true);
        expect(button("下载成片")?.disabled).toBe(true);
        await renderPreview();
        await click(button("下载成片"));
        await waitFor(() => button("重试读取合成状态"));
        expect(renders).toEqual([{ projectId: "project", episodeId: "episode", expectedRevision: 5, takeIds: ["b1", "a1", "group"] }]);
        expect(downloads).toEqual([]);
        netErrorAfterSubmit = false;
        await renderPreview(true);
        await click(button("重试读取合成状态"));
        await waitFor(() => host.textContent?.includes("下载链接暂不可用"));
        expect(downloads).toEqual([]);
        downloadFailed = false;
        backendRevision++;
        scopedReadError = new ApiError("暂时无法查询成片", { status: 502 });
        await click(button("下载成片"));
        await waitFor(() => host.textContent?.includes("暂时无法查询成片"));
        expect(renders).toHaveLength(1);
        expect(downloads).toEqual([]);
        scopedReadError = undefined;
        await click(button("下载成片"));
        await waitFor(() => downloads.length);
        expect(recentReads).toEqual(["selected-job-1", "selected-job-1"]);
        expect(downloads).toEqual(["selected-result"]);
        expect(renders).toHaveLength(1);
        expect(queuedRenders).toBe(1);
        await click(button("下载已有成片"));
        expect(downloads).toEqual(["selected-result", "previous-final"]);

        const finished = storedExport!;
        expect(button("下载上次合成")).toBeUndefined();
        storedExport = { ...finished, matchesCurrentAspect: false };
        await act(async () => client.invalidateQueries({ queryKey: ["drama", "project", "episode-video-exports"] }));
        await waitFor(() => button("下载上次合成"));
        expect(button("下载成片")?.disabled).toBe(true);
        await click(button("下载上次合成"));
        await waitFor(() => downloads.length === 3);
        expect(downloads.at(-1)).toBe("selected-result");
        expect(renders).toHaveLength(1);

        storedExport = { ...finished, status: "running", resourceId: undefined };
        await act(async () => root.render(null));
        client.clear();
        await renderPreview();
        await waitFor(() => host.textContent?.includes("正在合成所选片段"));
        expect(order()).toEqual([]);
        storedExport = finished;
        await act(async () => client.invalidateQueries({ queryKey: ["drama", "project", "episode-video-exports"] }));
        await waitFor(() => button("下载上次合成"));
        expect(downloads).toEqual(["selected-result", "previous-final", "selected-result"]);
        await click(button("下载上次合成"));
        await waitFor(() => downloads.length === 4);
        expect(downloads.at(-1)).toBe("selected-result");
        expect(renders).toHaveLength(1);
        expect(queuedRenders).toBe(1);

        exportFileAvailable = false;
        await click(button("下载上次合成"));
        await waitFor(() => host.textContent?.includes("没有可下载的历史合成视频"));
        expect(renders).toHaveLength(1);
        expect(downloads).toHaveLength(4);

        exportFileAvailable = true;
        await click(button("加载更早版本"));
        await waitFor(() => input("选择 推门 · 版本 1"));
        await click(input("选择 推门 · 版本 1"));
        await click(input("选择 回头 · 版本 1"));
        await click(input("选择 多镜头 · 第 1、2 镜 · 版本 1"));
        await click(button("上移 回头 · 版本 1"));
        await click(button("上移 回头 · 版本 1"));
        await click(button("下载成片"));
        expect(recentReads.at(-1)).toBe(finished.jobId);
        await waitFor(() => downloads.length === 5);
        expect(downloads.at(-1)).toBe("selected-result");
        expect(renders).toHaveLength(1);

        exportFileAvailable = false;
        await renderPreview(true);
        await click(button("下载成片"));
        await waitFor(() => host.textContent?.includes("本集内容读取失败，请刷新后重新合成"));
        expect(renders).toHaveLength(1);
        await renderPreview();
        backendRevision--;
        await click(button("下载成片"));
        await waitFor(() => downloads.includes("recovered-result"));
        expect(recentReads.at(-1)).toBe(finished.jobId);
        expect(renders).toHaveLength(2);
        expect(renders.at(-1)).toEqual(renders[0]);
        expect(queuedRenders).toBe(2);
    } finally {
        await act(async () => root.unmount());
        client.clear();
        host.remove();
    }
});

test.each(["keep-requested", "missing-requested"] as const)("按任务 ID 查询历史窗口外的合成任务（%s）", async (windowMode) => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const select = () => host.querySelector<HTMLInputElement>('input[aria-label="选择 回头 · 版本 1"]');
    const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent === label);
    try {
        await act(async () => {
            root.render(
                <QueryClientProvider client={client}>
                    <WorkflowEpisodeVideoPreview projectId="project" title="测试短剧" detail={detail} jobsActive={false} onChanged={() => undefined} />
                </QueryClientProvider>,
            );
        });
        await waitFor(select);
        await act(async () => select()!.click());
        exportWindow = windowMode;
        await act(async () => button("下载成片")!.click());
        await waitFor(() => button("下载上次合成"));
        await waitFor(() => button("下载成片")?.disabled === false);
        expect(exportReads).toEqual([undefined, "selected-job-1"]);
        expect(downloads).toEqual(windowMode === "keep-requested" ? ["selected-result"] : []);
        expect(host.textContent).not.toContain("正在合成所选片段");
        expect(renders).toHaveLength(1);
    } finally {
        await act(async () => root.unmount());
        client.clear();
        host.remove();
    }
});
