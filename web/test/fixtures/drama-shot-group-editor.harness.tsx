import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import type { ReactNode } from "react";
import { create } from "zustand";

import type { CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import type { DramaCast, DramaShot } from "@/services/api/drama";
import type { DramaShotGroupSubmission, DramaShotGroupVideoSettings } from "@/services/api/drama-shot-group-media";
import type { DramaShotGroupReferenceMode, DramaShotGroupReferences, DramaShotMediaConfig } from "@/services/api/drama-shot-media";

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
const { act, useEffect } = await import("react");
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
const revisions = new Map<string, number>();
const alternateReferences = new Map<string, DramaShotMediaConfig["groupReferences"]>();
const singleMode = new Map<string, DramaShotMediaConfig["operation"]>();
let failSaving = false;
let failExecuting = false;
let accepted = false;
let mismatchedReferences = false;
let referenceRefreshes = 0;
let historyVersions: number | undefined;
let failRefreshedOlderPage = false;
let groupPreview: Partial<DramaShotMediaConfig>;
let quotedPreviews: Partial<Record<DramaShotMediaConfig["operation"], Partial<DramaShotMediaConfig>>>;
let castRows: DramaCast[];
let holdQuote: Promise<void> | undefined;
let videoDuration: { min?: number; max?: number; values?: number[] } | undefined;
const scopedPrompt = (ids: string[]) => ["水墨风格", ...ids.map((id) => prompts.get(id))].join("\n");
const read = (id: string) => ({ id, revision: revisions.get(id) ?? 7, status: "idle", config: { ...base, operation: singleMode.get(id) ?? base.operation, prompt: prompts.get(id), groupReferences: alternateReferences.get(id) }, takes: [] });
const getMedia = mock(async (_project: string, id: string) => read(id));
const savePrompt = mock(async (_project: string, id: string, input: { expectedRevision: number; prompt: string }) => {
    if (failSaving || input.expectedRevision !== read(id).revision) throw new Error("镜头已在别处修改");
    prompts.set(id, input.prompt);
    revisions.set(id, input.expectedRevision + 1);
    return read(id);
});
const saveGroupReferences = mock(async (_project: string, id: string, input: { expectedRevision: number; mode: DramaShotGroupReferenceMode; references: DramaShotGroupReferences; prompt?: string }) => {
    const existing = alternateReferences.get(id);
    alternateReferences.set(id, { ...existing, [input.mode]: { ...existing?.[input.mode], ...input.references } });
    if (input.prompt !== undefined) prompts.set(id, input.prompt);
    revisions.set(id, input.expectedRevision + 1);
    return read(id);
});
const getGroup = mock(async (_project: string, _episode: string, ids: string[], _signal?: AbortSignal, beforeTakeId?: string) => {
    const group = { shotIds: ids, revision: accepted ? 2 : 1, status: accepted ? "queued" : "idle", config: { ...base, prompt: scopedPrompt(ids), ...groupPreview } };
    if (historyVersions !== undefined) {
        if (failRefreshedOlderPage && accepted && beforeTakeId) throw new Error("旧历史读取失败");
        const totalTakes = historyVersions + Number(accepted);
        const newest = beforeTakeId ? Number(beforeTakeId.slice("take-".length)) - 1 : totalTakes;
        const count = Math.min(newest, beforeTakeId ? 50 : 100);
        return {
            ...group,
            totalTakes,
            takes: Array.from({ length: count }, (_, index) => {
                const version = newest - index;
                return { id: `take-${version}`, version, status: "succeeded", resourceId: `resource-${version}` };
            }),
            nextBeforeTakeId: newest > count ? `take-${newest - count + 1}` : undefined,
        };
    }
    return {
        ...group,
        takes: ids[0] === "A" ? (beforeTakeId ? [{ id: "take-old", version: 1, status: "failed", error: "模型错误" }] : [{ id: "take-ab", version: 2, status: "succeeded", resourceId: "resource-ab" }]) : [],
        nextBeforeTakeId: ids[0] === "A" && !beforeTakeId ? "take-ab" : undefined,
    };
});
const quote = mock(async (_project: string, _episode: string, input: { shotIds: string[]; config: DramaShotGroupVideoSettings }) => {
    await holdQuote;
    return {
        revision: 1,
        baseRevision: 4,
        ready: true,
        priced: true,
        amountMicrocredits: 1_000_000,
        scopeHash: scopedPrompt(input.shotIds),
        confirmationToken: "confirmation",
        config: { ...base, operation: input.config.operation, prompt: scopedPrompt(input.shotIds), ...quotedPreviews[input.config.operation] },
    };
});
const submit = mock(async (_project: string, _episode: string, _input: DramaShotGroupSubmission) => {
    if (failExecuting) throw new Error("请求回执丢失");
    accepted = true;
    return { id: "task-1", status: "queued" };
});
const listCast = mock(async () => ({ cast: castRows }));

mock.module("@/components/ui/product/app-drawer", () => ({ AppDrawer: ({ children }: { children: ReactNode }) => <aside>{children}</aside> }));
mock.module("antd", () => ({
    Segmented: () => null,
    Empty: () => null,
    message: { error() {} },
    App: { useApp: () => ({ message: { success() {} } }) },
    Tooltip: ({ children }: { children: ReactNode }) => children,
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
    useDramaModelCatalog: () => ({ data: { options: { video: [{ choice, videoDuration, videoOperations: ["reference_to_video", "image_to_video", "text_to_video"], videoRatios: ["16:9"] }] } } }),
}));
mock.module("@/pages/projects/studio/segment-parts", () => ({ secondsLabel: (ms: number) => `${ms / 1000} 秒` }));
mock.module("@/pages/projects/drama-shared", () => ({
    downloadResource: async () => {},
    useResourceMediaUrl: (id?: string) => (id ? `/play/${id}` : ""),
    MediaThumb: ({ resourceId, alt }: { resourceId: string; alt: string }) => <img src={`/thumbnail/${resourceId}`} alt={alt} />,
    parseList: (raw?: string) => (raw ? JSON.parse(raw) : []),
}));
mock.module("@/services/api/drama", () => ({
    listDramaCast: listCast,
    listDramaEpisodeVideoTakes: async () => ({ takes: [{ id: "film", shotIds: ["A", "B"], kind: "group", status: "ready", resourceId: "film-video", version: 1, createdAt: "2026-01-01" }] }),
}));
mock.module("@/pages/projects/workflow-shot-references", () => ({
    WorkflowShotReferences: ({
        shot,
        config,
        frameRole,
        onChange,
        onRefreshReferences,
    }: {
        shot: DramaShot;
        config: DramaShotMediaConfig;
        frameRole?: "first" | "last";
        onChange: (patch: Partial<DramaShotMediaConfig>) => void;
        onRefreshReferences: () => void;
    }) => {
        useEffect(() => {
            if (!mismatchedReferences || referenceRefreshes >= 5) return;
            referenceRefreshes++;
            onRefreshReferences();
        }, [onRefreshReferences]);
        return (
            <>
                <p>参考内容 {shot.name}</p>
                {config.operation === "image_to_video" ? (
                    <button onClick={() => onChange(frameRole === "first" ? { firstFrameResourceId: "frame-a" } : { lastFrameResourceId: "frame-end" })}>添加{frameRole === "first" ? "首帧" : "尾帧"}</button>
                ) : (
                    <button onClick={() => onChange({ referenceResourceIds: ["ref-b"] })}>添加普通参考图</button>
                )}
            </>
        );
    },
}));
mock.module("@/components/canvas/canvas-image-preview", () => ({ CanvasImagePreview: () => null }));
mock.module("@/components/canvas/canvas-resource-mention-textarea", () => ({
    CanvasResourceMentionTextarea: ({ value, onChange, references }: { value: string; onChange: (next: string) => void; references: CanvasResourceReference[] }) => (
        <>
            <textarea aria-label="镜头媒体提示词" value={value} onInput={(event) => onChange(event.currentTarget.value)} />
            {references
                .filter(({ mentionMenuHidden }) => !mentionMenuHidden)
                .map((reference) => (
                    <button key={reference.id} onClick={() => onChange(value + reference.mentionToken)}>
                        引用{reference.label}
                    </button>
                ))}
        </>
    ),
}));
mock.module("@/pages/projects/workflow-video-preview-dialog", () => ({ WorkflowVideoPreviewDialog: ({ resourceId }: { resourceId: string }) => <div role="dialog">正在播放 {resourceId}</div> }));
mock.module("@/pages/projects/workflow-shot-image-preview", () => ({
    WorkflowShotImagePreview: ({ resourceId, name }: { resourceId: string; name: string }) => (
        <div role="dialog">
            {name} · {resourceId}
        </div>
    ),
}));
mock.module("@/services/api/drama-shot-media", () => ({
    getDramaShotMedia: getMedia,
    saveDramaShotVideoPrompt: savePrompt,
    saveDramaShotGroupReferences: saveGroupReferences,
    saveDramaShotMedia: () => {
        throw new Error("纯提示词不应覆盖参考图配置");
    },
}));
mock.module("@/services/api/drama-shot-group-media", () => ({ getDramaShotGroupMedia: getGroup, quoteDramaShotGroupMedia: quote, executeDramaShotGroupMedia: submit }));
const { WorkflowShotGroupEditor } = await import("@/pages/projects/workflow-shot-group-editor");

beforeEach(() => {
    shots.forEach((shot) => prompts.set(shot.id, shot.name || ""));
    revisions.clear();
    alternateReferences.clear();
    singleMode.clear();
    failSaving = false;
    failExecuting = false;
    accepted = false;
    mismatchedReferences = false;
    referenceRefreshes = 0;
    failRefreshedOlderPage = false;
    historyVersions = undefined;
    groupPreview = {};
    quotedPreviews = {};
    castRows = [];
    holdQuote = undefined;
    videoDuration = undefined;
    for (const callback of [getMedia, getGroup, quote, submit, savePrompt, saveGroupReferences, listCast]) callback.mockClear();
});
afterAll(() => browser.happyDOM.abort());

async function settle() {
    await new Promise((resolve) => setTimeout(resolve, 15));
}

async function mount(selected: DramaShot[], prefetchMedia = false) {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    if (prefetchMedia) {
        for (const shot of selected) client.setQueryData(["drama-shot-media", "u", "p", shot.id, "video"], read(shot.id));
    }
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

test.each([
    [{ min: 4, max: 15 }, "4–15 秒", false],
    [{ min: 4, max: 30 }, "4–30 秒", true],
    [{ values: [6, 10] }, "6、10 秒", false],
] as const)("20 秒的多镜头使用所选模型的时长范围判断能否报价 %j", async (limits, label, supported) => {
    videoDuration = { ...limits, values: "values" in limits ? [...limits.values] : undefined };
    groupPreview = { seconds: 20 };
    const view = await mount(shots.slice(0, 2).map((shot) => ({ ...shot, durationMs: 10_000 })));
    try {
        expect(view.host.textContent).toContain("当前模型支持 " + label);
        expect(view.host.textContent?.includes("所选 20 秒不在支持范围内")).toBe(!supported);
        expect(quote.mock.calls.length > 0).toBe(supported);
        expect(view.button("生成多镜头视频").disabled).toBe(!supported);
        expect(submit).not.toHaveBeenCalled();
    } finally {
        await view.close();
    }
});

test("合成提示词的引用标签直接显示素材缩略图，点击可预览", async () => {
    groupPreview = { prompt: "参考图1对应旧资产", referenceResourceIds: ["old"], referenceNames: { old: "旧资产" } };
    castRows = [
        { id: "qin", kind: "character", name: "秦子文", aliasesJson: '["子文"]', imageResourceId: "old-qin" },
        { id: "xie", kind: "character", name: "谢军", imageResourceId: "unattached-xie" },
        { id: "elder", kind: "character", name: "老人" },
    ] as DramaCast[];
    const prompt = "参考图1对应秦子文\n参考图2对应秦子武\n【镜头 4｜10.00—15.00 秒】\n子文抬头望向天空，谢军走向@参考图2，老人站在原地，〔缺少参考图2〕，参考图20。";
    quotedPreviews.reference_to_video = {
        prompt,
        referenceResourceIds: ["ref-z", "ref-a"],
        referenceNames: { "ref-a": "秦子武", "ref-z": "秦子文", "text-only": "谢军" },
        referenceSubjects: { "ref-z": "qin" },
    };
    const view = await mount([{ ...shots[0], castIdsJson: '["qin","xie","elder"]' }, shots[1]], true);
    try {
        const references = view.host.querySelector('ul[aria-label="合成提示词的参考资产"]')!;
        const body = view.host.querySelector("pre")!;
        expect(body.textContent).toBe(prompt);
        expect([...references.querySelectorAll("button")].map((button) => button.getAttribute("aria-label"))).toEqual(["预览参考图1 · 秦子文", "预览参考图2 · 秦子武", "预览谢军 · 未附图"]);
        expect([...references.querySelectorAll("img")].map((image) => image.getAttribute("src"))).toEqual(["/thumbnail/ref-z", "/thumbnail/ref-a", "/thumbnail/unattached-xie"]);
        expect(references.lastElementChild?.textContent).toContain("老人未生成图片");
        expect([...body.querySelectorAll("button")].map((button) => [button.textContent, button.querySelector("img")?.getAttribute("src")])).toEqual([
            ["参考图1", "/thumbnail/ref-z"],
            ["秦子文", "/thumbnail/ref-z"],
            ["参考图2", "/thumbnail/ref-a"],
            ["子文", "/thumbnail/ref-z"],
            ["谢军", "/thumbnail/unattached-xie"],
            ["@参考图2", "/thumbnail/ref-a"],
        ]);
        expect(body.querySelector('button[title^="谢军"]')?.getAttribute("title")).toContain("未附图，按文字设定");
        const textOnly = body.querySelector("pre > span.drama-shot-group-prompt-reference");
        expect(textOnly?.textContent).toBe("老人");
        expect(textOnly?.querySelector("img")).toBeNull();
        await view.click("子文，预览参考图1 · 秦子文");
        expect(view.host.querySelector('[role="dialog"]')?.textContent).toContain("秦子文 · ref-z");
        await view.click("@参考图2，预览参考图2 · 秦子武");
        expect(view.host.querySelector('[role="dialog"]')?.textContent).toContain("秦子武 · ref-a");
    } finally {
        await view.close();
    }
});

test("同一资产有多张附图时，正文通过各自的编号打开图片", async () => {
    castRows = [{ id: "qin", kind: "character", name: "秦子文", imageResourceId: "ref-z" }] as DramaCast[];
    quotedPreviews.reference_to_video = {
        prompt: "秦子文抬头。参考图1是近景，参考图2是远景。",
        referenceResourceIds: ["ref-z", "ref-a"],
        referenceNames: { "ref-z": "近景", "ref-a": "远景" },
        referenceSubjects: { "ref-z": "qin", "ref-a": "qin" },
    };
    const view = await mount(shots.slice(0, 2), true);
    try {
        const body = view.host.querySelector("pre")!;
        expect(body.querySelector("pre > span.drama-shot-group-prompt-reference")?.getAttribute("title")).toBe("秦子文 · 参考图1、参考图2");
        expect([...body.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["参考图1", "参考图2"]);
        await view.click("参考图2，预览参考图2 · 远景");
        expect(view.host.querySelector('[role="dialog"]')?.textContent).toContain("远景 · ref-a");
    } finally {
        await view.close();
    }
});

test("生成期间使用已读取的合成内容展示参考图", async () => {
    accepted = true;
    groupPreview = { prompt: "参考图1对应秦子文", referenceResourceIds: ["saved"], referenceNames: { saved: "秦子文" } };
    const view = await mount(shots.slice(0, 2));
    try {
        expect(quote).not.toHaveBeenCalled();
        expect(view.host.querySelector("pre")?.textContent).toBe(groupPreview.prompt);
        expect(view.button("预览参考图1 · 秦子文")?.querySelector("img")?.getAttribute("src")).toBe("/thumbnail/saved");
    } finally {
        await view.close();
    }
});

test("文生视频生成期间在合成提示词上方显示关联资产的缩略图和缺图状态", async () => {
    accepted = true;
    groupPreview = { operation: "text_to_video", prompt: "秦子文在大厅捡起信封。" };
    castRows = [
        { id: "qin", kind: "character", name: "秦子文", imageResourceId: "qin-image" },
        { id: "letter", kind: "prop", name: "信封" },
    ] as DramaCast[];
    const view = await mount(shots.slice(0, 2).map((shot) => ({ ...shot, castIdsJson: '["qin"]', propIdsJson: '["letter"]' })));
    try {
        const references = view.host.querySelector('ul[aria-label="合成提示词的参考资产"]')!;
        expect(quote).not.toHaveBeenCalled();
        expect(references.querySelectorAll("li")).toHaveLength(2);
        expect(references.querySelector("img")?.getAttribute("src")).toBe("/thumbnail/qin-image");
        expect(references.lastElementChild?.textContent).toContain("信封未生成图片");
        expect(references.lastElementChild?.querySelector("button")).toBeNull();
        expect(view.host.querySelector("pre")?.textContent).toBe(groupPreview.prompt);
        await view.click("预览秦子文 · 未附图");
        expect(view.host.querySelector('[role="dialog"]')?.textContent).toContain("秦子文 · 未附图 · qin-image");
    } finally {
        await view.close();
    }
});

test("跨段选择同时保留基础角色和另一段使用的造型，并识别紧凑造型名", async () => {
    accepted = true;
    groupPreview = { operation: "text_to_video", prompt: "秦子文站在窗前。秦子文·礼服走进大厅。" };
    castRows = [
        { id: "qin", kind: "character", name: "秦子文", imageResourceId: "qin-image" },
        { id: "qin-look", parentId: "qin", kind: "character", name: "秦子文", lookName: "礼服", imageResourceId: "dress-image" },
    ] as DramaCast[];
    const view = await mount([
        { ...shots[0], segmentIndex: 0, castIdsJson: '["qin"]' },
        { ...shots[1], segmentIndex: 1, castIdsJson: '["qin"]', lookCastIdsJson: '["qin-look"]' },
    ]);
    try {
        const cards = view.host.querySelector('ul[aria-label="合成提示词的参考资产"]');
        expect([...cards!.querySelectorAll("img")].map((image) => image.getAttribute("src"))).toEqual(["/thumbnail/qin-image", "/thumbnail/dress-image"]);
        expect([...view.host.querySelectorAll("pre button")].map((button) => [button.textContent, button.querySelector("img")?.getAttribute("src")])).toEqual([
            ["秦子文", "/thumbnail/qin-image"],
            ["秦子文·礼服", "/thumbnail/dress-image"],
        ]);
    } finally {
        await view.close();
    }
});

test("关联资产读取失败时保留合成提示词并提供重试", async () => {
    accepted = true;
    groupPreview = { operation: "text_to_video", prompt: "秦子文站在窗前。" };
    castRows = [{ id: "qin", kind: "character", name: "秦子文", imageResourceId: "qin-image" }] as DramaCast[];
    listCast.mockImplementationOnce(async () => {
        throw new Error("暂时无法读取资产");
    });
    const view = await mount([{ ...shots[0], castIdsJson: '["qin"]' }, shots[1]]);
    try {
        expect(view.host.querySelector("pre")?.textContent).toBe(groupPreview.prompt);
        expect(view.host.textContent).toContain("关联资产读取失败");
        expect(view.host.textContent).not.toContain("未附带参考图片");
        await view.click("重试读取关联资产");
        expect(view.button("预览秦子文 · 未附图")?.querySelector("img")?.getAttribute("src")).toBe("/thumbnail/qin-image");
        expect(view.host.textContent).not.toContain("关联资产读取失败");
    } finally {
        await view.close();
    }
});

test("切换视频模式后显示首尾帧角色，文生视频只显示文字设定", async () => {
    groupPreview = { prompt: "参考图1对应旧资产", referenceResourceIds: ["old"], referenceNames: { old: "旧资产" } };
    quotedPreviews.reference_to_video = groupPreview;
    quotedPreviews.image_to_video = {
        prompt: "首帧对应巷口，画面向前移动，尾帧对应街道。",
        firstFrameResourceId: "frame-z",
        lastFrameResourceId: "frame-a",
        referenceNames: { "frame-a": "街道", "frame-z": "巷口" },
    };
    quotedPreviews.text_to_video = { prompt: "秦子文的最新外观设定：26岁。" };
    const view = await mount(shots.slice(0, 2));
    const nextQuote = Promise.withResolvers<void>();
    try {
        expect(view.button("预览参考图1 · 旧资产")).toBeDefined();
        holdQuote = nextQuote.promise;
        await view.click("首尾帧");
        expect(view.host.textContent).toContain("正在合成提示词…");
        expect(view.host.querySelector('ul[aria-label="合成提示词的参考资产"]')).toBeNull();
        expect(view.host.querySelector("pre")).toBeNull();
        await act(async () => nextQuote.resolve());
        await act(settle);
        const references = view.host.querySelector('ul[aria-label="合成提示词的参考资产"]')!;
        expect([...references.querySelectorAll("button")].map((button) => button.getAttribute("aria-label"))).toEqual(["预览首帧 · 巷口", "预览尾帧 · 街道"]);
        expect([...view.host.querySelectorAll("pre button")].map((button) => button.textContent)).toEqual(["首帧", "尾帧"]);
        expect([...view.host.querySelectorAll("pre button img")].map((image) => image.getAttribute("src"))).toEqual(["/thumbnail/frame-z", "/thumbnail/frame-a"]);
        await view.click("文生视频");
        expect(view.host.querySelector('ul[aria-label="合成提示词的参考资产"]')).toBeNull();
        expect(view.host.textContent).toContain("未附带参考图片");
        expect(view.host.querySelector("pre")?.textContent).toBe("秦子文的最新外观设定：26岁。");
        expect(view.host.querySelectorAll("pre button")).toHaveLength(0);
    } finally {
        nextQuote.resolve();
        await view.close();
    }
});

test("按组读取历史，切镜先保存当前提示词，回执丢失复用提交标识", async () => {
    const view = await mount(shots.slice(0, 2), true);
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
        expect(view.host.querySelectorAll("textarea")).toHaveLength(1);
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
        for (let i = 0; i < 20 && !view.host.querySelector("aside video[src]"); i++)
            await act(async () => {
                await Bun.sleep(10);
            });
        expect(view.host.querySelector('aside video[src="/play/film-video"]')).not.toBeNull();
    } finally {
        await view.close();
    }
});

test("参考图仍不匹配时不随重新渲染反复刷新", async () => {
    mismatchedReferences = true;
    const view = await mount(shots.slice(0, 2), true);
    try {
        await view.edit("推开木门");
        await act(settle);
        expect(referenceRefreshes).toBe(1);
    } finally {
        await view.close();
    }
});

test("切回镜头后返回的旧读取不会覆盖已保存的提示词和版本", async () => {
    const view = await mount(shots.slice(0, 2), true);
    const lateRead = Promise.withResolvers<void>();
    try {
        await view.click("切换分镜 2");
        getMedia.mockImplementationOnce(async (_project, id) => {
            const snapshot = read(id);
            await lateRead.promise;
            return snapshot;
        });
        await view.click("切换分镜 1");
        expect(getMedia.mock.calls.at(-1)?.[1]).toBe("A");
        await view.edit("推开木门");
        await view.click("保存本镜修改");
        expect(read("A").revision).toBe(8);

        await act(async () => lateRead.resolve());
        await act(settle);
        expect(view.host.querySelector("textarea")?.value).toBe("推开木门");
        await view.edit("推开木门后停步");
        await view.click("保存本镜修改");
        expect(savePrompt.mock.calls.at(-1)?.[2].expectedRevision).toBe(8);
        expect(read("A").config.prompt).toBe("推开木门后停步");
    } finally {
        lateRead.resolve();
        await view.close();
    }
});

test("按多镜头模式保存边界图和普通参考图，保留原单镜模式", async () => {
    singleMode.set("C", "image_to_video");
    const view = await mount(shots, true);
    try {
        await view.click("首尾帧");
        expect(view.button("添加普通参考图")).toBeUndefined();
        expect(view.button("添加尾帧")).toBeUndefined();
        await view.click("添加首帧");
        await view.edit("推开门");
        await view.click("切换分镜 2");
        expect(saveGroupReferences.mock.calls[0]).toEqual(["p", "A", { expectedRevision: 7, mode: "image_to_video", references: { firstFrameResourceId: "frame-a", referenceNames: {}, referenceSubjects: {} }, prompt: "推开门" }]);
        expect(read("A").config.operation).toBe("reference_to_video");
        expect(view.button("添加首帧")).toBeUndefined();
        expect(view.button("添加尾帧")).toBeUndefined();
        await view.click("切换分镜 3");
        await view.click("添加尾帧");
        await view.click("保存本镜修改");
        expect(saveGroupReferences.mock.calls[1]?.[2].references.lastFrameResourceId).toBe("frame-end");
        await view.click("参考生视频");
        await view.click("添加普通参考图");
        await view.click("保存本镜修改");
        expect(saveGroupReferences.mock.calls[2]?.[2].references.referenceResourceIds).toEqual(["ref-b"]);
        expect(read("C").config.operation).toBe("image_to_video");
    } finally {
        await view.close();
    }
});

test("多镜头专用图片可插入独立提示词，切换模式仍保留单镜提示词", async () => {
    singleMode.set("A", "image_to_video");
    const view = await mount(shots.slice(0, 2), true);
    try {
        expect(view.button("插入资产或参考图引用").disabled).toBe(true);
        await view.click("添加普通参考图");
        expect(view.button("插入资产或参考图引用").disabled).toBe(false);
        await view.click("引用参考图1");
        await view.click("保存本镜修改");
        expect(saveGroupReferences.mock.calls[0]?.[2].references).toMatchObject({ referenceResourceIds: ["ref-b"], prompt: "开门@[shot-image:ref-b]" });
        expect(read("A").config.prompt).toBe("开门");
        await view.click("首尾帧");
        expect(view.host.querySelector("textarea")?.value).toBe("开门");
        await view.click("参考生视频");
        expect(view.host.querySelector("textarea")?.value).toBe("开门@[shot-image:ref-b]");
        await view.edit("");
        await view.click("保存本镜修改");
        expect(saveGroupReferences.mock.calls[1]?.[2].references.prompt).toBe("");
        expect(view.host.querySelector("textarea")?.value).toBe("");
    } finally {
        await view.close();
    }
});

test("生成新版本后按新的游标刷新已加载的历史页", async () => {
    historyVersions = 101;
    const view = await mount(shots.slice(0, 2));
    try {
        await view.click("加载更早的版本");
        expect(getGroup.mock.calls.at(-1)?.[4]).toBe("take-2");
        expect(view.host.querySelectorAll(".drama-shot-media-take")).toHaveLength(101);
        await view.click("生成多镜头视频");
        expect(view.host.textContent).toContain("102 个版本");
        expect(getGroup.mock.calls.at(-1)?.[4]).toBe("take-3");
        expect(view.host.querySelectorAll(".drama-shot-media-take")).toHaveLength(102);
        expect(view.button("加载更早的版本")).toBeUndefined();
    } finally {
        await view.close();
    }
});

test("旧历史读取失败仍保留最新版本和任务状态，并可单独重试历史页", async () => {
    historyVersions = 101;
    failRefreshedOlderPage = true;
    const view = await mount(shots.slice(0, 2));
    try {
        await view.click("加载更早的版本");
        expect(view.host.querySelectorAll(".drama-shot-media-take")).toHaveLength(101);
        await view.click("生成多镜头视频");
        expect(getGroup.mock.calls.at(-2)?.[4]).toBeUndefined();
        expect(getGroup.mock.calls.at(-1)?.[4]).toBe("take-3");
        expect(view.host.textContent).toContain("旧历史读取失败");
        expect(view.host.textContent).toContain("已提交，等待任务更新");
        expect(view.host.textContent).toContain("102 个版本");
        expect(view.button("播放版本 102")).toBeDefined();
        expect(view.host.querySelectorAll(".drama-shot-media-take")).toHaveLength(100);

        failRefreshedOlderPage = false;
        const readsBeforeRetry = getGroup.mock.calls.length;
        await view.click("重试读取历史版本");
        expect(getGroup.mock.calls.slice(readsBeforeRetry).map((call) => call[4])).toEqual(["take-3"]);
        expect(view.host.querySelectorAll(".drama-shot-media-take")).toHaveLength(102);
        expect(view.host.textContent).not.toContain("旧历史读取失败");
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
