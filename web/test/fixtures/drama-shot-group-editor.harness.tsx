import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import type { ReactNode } from "react";
import { create } from "zustand";

import type { DramaShot } from "@/services/api/drama";
import type { DramaShotGroupSubmission } from "@/services/api/drama-shot-group-media";
import type { DramaShotMediaConfig } from "@/services/api/drama-shot-media";

const browser = new Window({ url: "http://localhost/projects/p/e/e" });
for (const [key, value] of Object.entries({
    window: browser,
    document: browser.document,
    navigator: browser.navigator,
    HTMLElement: browser.HTMLElement,
    Element: browser.Element,
    Node: browser.Node,
    Event: browser.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
})) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");

const choice = { modelKey: "video", source: "system" } as const;
const base: DramaShotMediaConfig = { model: choice, operation: "reference_to_video", prompt: "", aspectRatio: "16:9", resolution: "720p", seconds: 6, generateAudio: false, referenceResourceIds: [] };
const shots = [
    { id: "A", projectId: "p", episodeId: "e", position: 0, durationMs: 3000, name: "开门" },
    { id: "B", projectId: "p", episodeId: "e", position: 1, durationMs: 3000, name: "回头" },
    { id: "C", projectId: "p", episodeId: "e", position: 2, durationMs: 3000, name: "开灯" },
] as DramaShot[];
const prompts = new Map<string, string>();
let failSaving = false;
let failExecuting = false;
let accepted = false;
const scopedPrompt = (ids: string[]) => ["水墨风格", ...ids.map((id) => prompts.get(id))].join("\n");
const read = (id: string) => ({ id, revision: 7, status: "idle", config: { ...base, prompt: prompts.get(id) }, takes: [] });
const savePrompt = mock(async (_project: string, id: string, input: { expectedRevision: number; prompt: string }) => {
    if (failSaving) throw new Error("镜头已在别处修改");
    prompts.set(id, input.prompt);
    return { ...read(id), revision: input.expectedRevision + 1 };
});
const getGroup = mock(async (_project: string, _episode: string, ids: string[], _signal?: AbortSignal, beforeTakeId?: string) => ({
    shotIds: ids,
    revision: accepted ? 2 : 1,
    status: accepted ? "queued" : "idle",
    config: { ...base, prompt: scopedPrompt(ids) },
    takes: ids[0] === "A" ? (beforeTakeId ? [{ id: "take-old", version: 1, status: "failed", error: "模型错误" }] : [{ id: "take-ab", version: 2, status: "succeeded", resourceId: "resource-ab" }]) : [],
    nextBeforeTakeId: ids[0] === "A" && !beforeTakeId ? "take-ab" : undefined,
}));
const quote = mock(async (_project: string, _episode: string, input: { shotIds: string[] }) => ({
    revision: 1,
    baseRevision: 4,
    ready: true,
    priced: true,
    amountMicrocredits: 1_000_000,
    scopeHash: scopedPrompt(input.shotIds),
    confirmationToken: "confirmation",
    config: { ...base, prompt: scopedPrompt(input.shotIds) },
}));
const submit = mock(async (_project: string, _episode: string, _input: DramaShotGroupSubmission) => {
    if (failExecuting) throw new Error("请求回执丢失");
    accepted = true;
    return { id: "task-1", status: "queued" };
});

mock.module("antd", () => ({
    App: { useApp: () => ({ message: { success() {} } }) },
    Button: ({ children, disabled, onClick }: { children: ReactNode; disabled?: boolean; onClick?: () => void }) => (
        <button disabled={disabled} onClick={onClick}>
            {children}
        </button>
    ),
    Select: () => null,
    Input: () => null,
    Switch: () => null,
}));
mock.module("@/stores/use-user-store", () => ({ useUserStore: create(() => ({ user: { id: "u" } })) }));
mock.module("@/pages/projects/drama-model-picker", () => ({
    DramaModelPicker: () => null,
    useDramaModelCatalog: () => ({ data: { options: { video: [{ choice, videoOperations: ["reference_to_video"], videoRatios: ["16:9"] }] } } }),
}));
mock.module("@/pages/projects/studio/segment-parts", () => ({ secondsLabel: (ms: number) => `${ms / 1000} 秒` }));
mock.module("@/pages/projects/drama-shared", () => ({ useResourceMediaUrl: (id?: string) => (id ? `/play/${id}` : "") }));
mock.module("@/pages/projects/workflow-shot-references", () => ({ WorkflowShotReferences: ({ shot }: { shot: DramaShot }) => <p>参考内容 {shot.name}</p> }));
mock.module("@/pages/projects/workflow-shot-prompt", () => ({
    WorkflowShotPromptEditor: ({ config, onChange }: { config: DramaShotMediaConfig; onChange: (config: Partial<DramaShotMediaConfig>) => void }) => (
        <textarea aria-label="镜头媒体提示词" value={config.prompt} onInput={(event) => onChange({ prompt: event.currentTarget.value, promptSourceHash: "" })} />
    ),
}));
mock.module("@/pages/projects/workflow-video-preview-dialog", () => ({ WorkflowVideoPreviewDialog: ({ resourceId }: { resourceId: string }) => <div role="dialog">正在播放 {resourceId}</div> }));
mock.module("@/services/api/drama-shot-media", () => ({
    getDramaShotMedia: async (_id: string, shotId: string) => read(shotId),
    saveDramaShotVideoPrompt: savePrompt,
    saveDramaShotMedia: () => {
        throw new Error("纯提示词不应覆盖参考图配置");
    },
}));
mock.module("@/services/api/drama-shot-group-media", () => ({ getDramaShotGroupMedia: getGroup, quoteDramaShotGroupMedia: quote, executeDramaShotGroupMedia: submit }));
const { WorkflowShotGroupEditor } = await import("@/pages/projects/workflow-shot-group-editor");

beforeEach(() => {
    shots.forEach((shot) => prompts.set(shot.id, shot.name || ""));
    failSaving = false;
    failExecuting = false;
    accepted = false;
    for (const callback of [getGroup, quote, submit, savePrompt]) callback.mockClear();
});
afterAll(() => browser.happyDOM.abort());

async function settle() {
    await new Promise((resolve) => setTimeout(resolve, 15));
}

async function mount(selected: DramaShot[]) {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () =>
        root.render(
            <QueryClientProvider client={client}>
                <WorkflowShotGroupEditor projectId="p" episodeId="e" userId="u" shots={selected} onClose={() => undefined} />
            </QueryClientProvider>,
        ),
    );
    await act(settle);
    await act(settle);
    const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.startsWith(label) || item.getAttribute("aria-label") === label)!;
    return {
        host,
        button,
        click: async (label: string) => {
            expect(button(label)).toBeDefined();
            await act(async () => button(label).click());
            await act(settle);
        },
        edit: async (text: string) => {
            const input = host.querySelector("textarea")!;
            await act(async () => {
                input.value = text;
                input.dispatchEvent(new Event("input", { bubbles: true }));
            });
        },
        close: async () => {
            await act(async () => root.unmount());
            host.remove();
            client.clear();
        },
    };
}

test("按组读取历史，切镜先保存当前提示词，回执丢失复用提交标识", async () => {
    const view = await mount(shots.slice(0, 2));
    try {
        expect(view.host.querySelector("pre")?.textContent).toBe("水墨风格\n开门\n回头");
        expect(view.host.querySelectorAll("nav button")).toHaveLength(2);
        await act(async () => view.host.querySelector(".drama-shot-media-take")!.dispatchEvent(new browser.MouseEvent("dblclick", { bubbles: true }) as unknown as Event));
        expect(view.host.querySelector('[role="dialog"]')?.textContent).toContain("resource-ab");
        await view.click("加载更早的版本");
        expect(getGroup.mock.calls.at(-1)?.[4]).toBe("take-ab");
        expect(view.host.textContent).toContain("版本 1 · 生成失败");
        await view.edit("推开木门");
        expect(view.button("生成多镜头视频").disabled).toBe(true);
        await view.click("切换分镜 2");
        await act(settle);
        expect(savePrompt.mock.calls).toEqual([["p", "A", { expectedRevision: 7, prompt: "推开木门" }]]);
        expect(view.host.querySelector("textarea")?.value).toBe("回头");
        expect(view.host.textContent).toContain("参考内容 回头");
        expect(view.host.querySelector("pre")?.textContent).toBe("水墨风格\n推开木门\n回头");
        failExecuting = true;
        await view.click("生成多镜头视频");
        expect(view.host.textContent).toContain("回执丢失");
        failExecuting = false;
        await view.click("核对提交结果");
        expect(submit.mock.calls).toHaveLength(2);
        expect(submit.mock.calls[0][2]).toEqual(submit.mock.calls[1][2]);
        expect(submit.mock.calls[0][2].shotIds).toEqual(["A", "B"]);
    } finally {
        await view.close();
    }
});

test("另一连续组合不继承历史，保存冲突时保留当前输入", async () => {
    const view = await mount(shots.slice(1));
    try {
        expect(getGroup.mock.calls[0][2]).toEqual(["B", "C"]);
        expect(view.host.textContent).toContain("暂无生成记录");
        await view.edit("人回头看灯");
        failSaving = true;
        await view.click("切换分镜 3");
        expect(view.host.textContent).toContain("镜头已在别处修改");
        expect(view.host.querySelector("textarea")?.value).toBe("人回头看灯");
        expect(view.host.textContent).toContain("参考内容 回头");
    } finally {
        await view.close();
    }
});
