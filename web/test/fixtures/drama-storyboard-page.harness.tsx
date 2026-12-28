import { afterAll, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { createElement, type ReactNode } from "react";
import { create } from "zustand";
import type { DramaEpisodeDetail, DramaEpisodeStyle, DramaGenerationConfigurationPatch, DramaModelChoice, DramaModelOption, DramaSettings, DramaShot, DramaSummary, UpdateDramaEpisodeStyleRequest } from "@/services/api/drama";
import type { DramaShotMediaTake } from "@/services/api/drama-shot-media";

const browser = new Window({ url: "http://localhost/projects/p?step=story" });
// Exercise the actual page with the built-in methods available on older build targets.
const mapGroupBy = Object.getOwnPropertyDescriptor(Map, "groupBy");
const arrayToSorted = Object.getOwnPropertyDescriptor(Array.prototype, "toSorted");
Reflect.deleteProperty(Map, "groupBy");
Reflect.deleteProperty(Array.prototype, "toSorted");
for (const [key, value] of Object.entries({ window: browser, document: browser.document, navigator: browser.navigator, HTMLElement: browser.HTMLElement, Element: browser.Element, Node: browser.Node, Event: browser.Event, IS_REACT_ACT_ENVIRONMENT: true }))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
const { act, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { QueryClient, QueryClientProvider, useQuery } = await import("@tanstack/react-query");
const userStore = create(() => ({ user: { id: "user" } }));
const shotConfirmations: Array<{ title?: ReactNode; onOk?: () => unknown; onCancel?: () => unknown }> = [];
mock.module("@/pages/projects/studio/drama-media-action-context", () => ({
    DramaMediaActionProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    DramaMediaEpisodeScope: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    useDramaMediaContext: () => null,
    QuotedMediaButton: ({ label, onClick, disabled, title, "aria-label": ariaLabel }: { label: string; onClick?: () => void; disabled?: boolean; title?: string; "aria-label"?: string }) => (
        <button disabled={disabled} onClick={onClick} title={title} aria-label={ariaLabel}>
            {label}
        </button>
    ),
}));
mock.module("@/stores/use-user-store", () => ({ useUserStore: userStore }));
const FixtureSelect = ({ ariaLabel, options, onChange, ...props }: { ariaLabel?: string; options: { value: string; label: string }[]; onChange: (value: string) => void }) =>
    createElement(
        "select",
        { ...props, ...(ariaLabel ? { "aria-label": ariaLabel } : {}), onChange: (event: { target: { value: string } }) => onChange(event.target.value) },
        options.map((option) => createElement("option", { key: option.value, value: option.value }, option.label)),
    );
mock.module("@/components/ui/base/select", () => ({ Select: FixtureSelect }));
mock.module("antd", () => ({
    App: {
        useApp: () => ({
            message: { error: () => undefined, success: () => undefined },
            modal: {
                confirm: (options: (typeof shotConfirmations)[number]) => {
                    shotConfirmations.push(options);
                    return { destroy: () => undefined };
                },
            },
        }),
    },
    Button: ({ children, loading: _loading, type: _type, size: _size, icon: _icon, ...props }: Record<string, unknown>) => createElement("button", props, children as ReactNode),
    Select: FixtureSelect,
    InputNumber: ({ onChange, ...props }: { onChange?: (value: number) => void }) => createElement("input", { ...props, type: "number", onInput: (event: { target: { value: string } }) => onChange?.(Number(event.target.value)) }),
    Input: ({ onChange, autoFocus: _autoFocus, onPressEnter: _onPressEnter, suffix: _suffix, ...props }: { onChange: (event: { target: { value: string } }) => void; autoFocus?: boolean; onPressEnter?: unknown; suffix?: ReactNode }) =>
        createElement("input", { ...props, onInput: onChange }),
    Dropdown: ({ children }: { children: ReactNode }) => children,
    Slider: () => null,
}));
mock.module("@/components/ui/product/app-modal", () => ({
    AppModal: ({
        open,
        title,
        children,
        okText,
        onOk,
        onCancel,
        okButtonProps,
        footer,
    }: {
        open: boolean;
        title: string;
        children: ReactNode;
        okText?: string;
        onOk?: () => void;
        onCancel?: () => void;
        okButtonProps?: { disabled?: boolean };
        footer?: ReactNode;
    }) =>
        open ? (
            <section role="dialog" aria-label={title}>
                {children}
                {footer !== undefined ? (
                    footer
                ) : (
                    <>
                        {onCancel ? <button onClick={onCancel}>取消</button> : null}
                        {onOk ? (
                            <button onClick={onOk} disabled={okButtonProps?.disabled}>
                                {okText || "确定"}
                            </button>
                        ) : null}
                    </>
                )}
            </section>
        ) : null,
}));
mock.module("@/pages/projects/workflow-scene-splits", () => ({
    WorkflowSceneSplits: ({ initialSegmentIndex, buttonLabel, onOpenSegment }: { initialSegmentIndex: number; buttonLabel: string; onOpenSegment: (index: number) => void }) => {
        const [open, setOpen] = useState(false);
        return (
            <>
                <button data-split-segment={initialSegmentIndex} onClick={() => setOpen(true)}>
                    {buttonLabel}
                </button>
                {open ? (
                    <button
                        onClick={() => {
                            setOpen(false);
                            onOpenSegment(initialSegmentIndex);
                        }}
                    >
                        打开本镜头所在段编辑与媒体生成
                    </button>
                ) : null}
            </>
        );
    },
}));
mock.module("@/pages/projects/workflow-batch", () => ({
    WorkflowBatch: ({ triggerLabel, targetIds, scopeDescription }: { triggerLabel: string; targetIds: string[]; scopeDescription: string }) => (
        <button data-batch-targets={targetIds.join(",")} title={scopeDescription}>
            {triggerLabel}
        </button>
    ),
}));
mock.module("@/pages/projects/workflow-storyboard-dialog", () => ({
    WorkflowStoryboardDialog: ({ open, title, shots }: { open: boolean; title: string; shots: DramaShot[] }) => (open ? <section role="dialog" aria-label={title} data-board-shots={shots.map((shot) => shot.id).join(",")} /> : null),
}));
mock.module("@/pages/projects/drama-shared", () => ({
    CAST_KIND_LABEL: { character: "角色", scene: "场景", prop: "道具" },
    aspectRatioValue: (ratio: string) => ratio.replace(":", "/"),
    MediaThumb: ({ resourceId }: { resourceId: string }) => <img data-resource={resourceId} />,
    mediaBusy: (status: string) => status === "queued" || status === "running",
    useResourceMediaUrl: (resourceId?: string) => (resourceId ? `/resources/${resourceId}` : ""),
}));
mock.module("@/components/ui/base/tooltip/ant-tooltip", () => ({ AntTooltip: ({ children }: { children: ReactNode }) => children }));
const videoChoice = (modelKey: string): DramaModelChoice => ({ channelId: "channel", modelKey });
const defaultVideoOptions: DramaModelOption[] = ["video", "video-new", "episode-video"].map((modelKey) => ({
    choice: videoChoice(modelKey),
    capability: "video",
    label: modelKey,
    priceLabel: "",
    tailFrameChain: true,
    videoRatios: ["16:9", "9:16", "1:1"],
    videoResolutions: ["720p", "1080p"],
}));
let catalogVideoOptions: DramaModelOption[] = [];
mock.module("@/pages/projects/drama-model-picker", () => ({
    useDramaModelCatalog: () => ({ data: { options: { image: [], video: catalogVideoOptions.length ? catalogVideoOptions : defaultVideoOptions } } }),
    DramaModelPicker: ({ capability, value, onChange }: { capability: string; value: DramaModelChoice; onChange: (value: DramaModelChoice) => void }) =>
        capability === "video" && catalogVideoOptions.length ? (
            <select
                aria-label="选择分镜视频模型"
                value={value.logicalModelId}
                onChange={(event) => {
                    const next = catalogVideoOptions.find((option) => option.choice.logicalModelId === event.target.value);
                    if (next) onChange(next.choice);
                }}
            >
                {catalogVideoOptions.map((option) => (
                    <option key={option.choice.logicalModelId} value={option.choice.logicalModelId}>
                        {option.label}
                    </option>
                ))}
            </select>
        ) : (
            <button aria-label={`选择分镜${capability === "image" ? "图片" : "视频"}模型`} onClick={() => onChange(capability === "video" ? videoChoice("video-new") : { modelKey: "image-new" })}>
                模型选择
            </button>
        ),
}));
const inserted: Array<{ projectId: string; shotId: string; position: "before" | "after" }> = [];
const deleted: Array<{ projectId: string; shotId: string }> = [];
let insertResponse: Promise<void> | undefined;
let deleteResponseError: Error | undefined;
const draftApplies: Array<{ id: string; groups?: Array<{ firstShot: number; lastShot: number; title: string }> }> = [];
const draftRescripts: string[] = [];
const shotWrites: Array<{ projectId: string; shotId: string; patch: { name?: string; expectedRevision?: number } }> = [];
const generationWrites: Array<{ expectedRevision?: number; generation?: DramaGenerationConfigurationPatch }> = [];
const episodeWrites: Array<{ projectId: string; episodeId: string; input: UpdateDramaEpisodeStyleRequest }> = [];
let episodeWriteFailure = false;
let generationFailure = false;
let generationHold: Promise<void> | undefined;
let generationBase: DramaSummary | undefined;
const groupReads = mock(async (_project: string, _episode: string, { beforeTakeId }: { beforeTakeId?: string; groupMemberShotId?: string }) => {
    const group = { kind: "group", ownerId: "group-1", shotIds: ["s2", "s3"], status: "ready", id: "take-3", resourceId: "group-video", version: 3 };
    if (!beforeTakeId) return { takes: [group], nextBeforeTakeId: group.id };
    return {
        takes: [
            { ...group, id: "take-2", version: 2, resourceId: "earlier-video" },
            { ...group, id: "old", ownerId: "old-group", shotIds: ["s2", "removed"], version: 1, resourceId: "old-video" },
        ],
    };
});
mock.module("@/services/api/drama", () => ({
    listDramaEpisodeVideoTakes: groupReads,
    insertDramaShot: async (projectId: string, shotId: string, position: "before" | "after") => {
        inserted.push({ projectId, shotId, position });
        await insertResponse;
        const anchor = shots.find((shot) => shot.id === shotId)!;
        return { shot: { ...anchor, id: "inserted", position: anchor.position + (position === "after" ? 1 : 0) } };
    },
    deleteDramaShot: async (projectId: string, shotId: string) => {
        deleted.push({ projectId, shotId });
        if (deleteResponseError) throw deleteResponseError;
        return { deleted: true };
    },
    rescriptDramaEpisode: async (_projectId: string, episodeId: string) => {
        draftRescripts.push(episodeId);
        return detail;
    },
    applyDramaStoryboardDraft: async (_projectId: string, _episodeId: string, id: string, groups?: Array<{ firstShot: number; lastShot: number; title: string }>) => {
        draftApplies.push({ id, groups: groups ? structuredClone(groups) : undefined });
        return detail;
    },
    updateDramaShot: async (projectId: string, shotId: string, patch: { name?: string; expectedRevision?: number }) => {
        shotWrites.push({ projectId, shotId, patch: structuredClone(patch) });
        return { shot: { ...shots.find((shot) => shot.id === shotId), name: patch.name } };
    },
    updateDramaEpisodeStyle: async (projectId: string, episodeId: string, input: UpdateDramaEpisodeStyleRequest): Promise<DramaEpisodeStyle> => {
        episodeWrites.push({ projectId, episodeId, input: structuredClone(input) });
        if (episodeWriteFailure) throw new Error("本集配置写入失败");
        return { projectId, episodeId, revision: input.expectedRevision + 1, episodeRevision: input.expectedEpisodeRevision, settings: input.settings };
    },
    updateDramaSettings: async (_projectId: string, input: { expectedRevision?: number; generation?: DramaGenerationConfigurationPatch }) => {
        generationWrites.push(structuredClone(input));
        await generationHold;
        if (generationFailure) throw new Error("生成配置写入失败");
        const current = generationBase || summary;
        const { models, ...patch } = input.generation!;
        const saved = {
            ...current,
            production: {
                ...current.production,
                revision: input.expectedRevision! + 1,
                settings: { ...current.production.settings, ...patch, videoResolution: patch.videoResolution || undefined, models: { ...current.production.settings.models, ...models } },
            },
        };
        generationBase = saved;
        return saved;
    },
}));
const mediaStates = new Map<string, Error | { status: string; resourceId?: string; config?: { prompt: string; promptSourceHash: string }; totalTakes?: number; takes?: Pick<DramaShotMediaTake, "id" | "status" | "resourceId" | "current">[] }>();
const readShotMedia = mock(async (_projectId: string, shotId: string, kind: string) => {
    const media = mediaStates.get(`${shotId}:${kind}`);
    if (media instanceof Error) throw media;
    return { id: "", status: "idle", shotId, kind, takes: [], ...media };
});
mock.module("@/services/api/drama-shot-media", () => ({ getDramaShotMedia: readShotMedia }));
const { WorkflowStoryboardPage } = await import("@/pages/projects/workflow-storyboard-page");
const { WorkflowStoryboardDraft } = await import("@/pages/projects/workflow-storyboard-draft");
const { WorkflowModeDialog } = await import("@/pages/projects/workflow-mode-dialog");
const { StoryboardRules } = await import("@/pages/projects/storyboard-rules");
const { dramaKeys } = await import("@/lib/drama/drama-query-keys");
afterAll(() => {
    if (mapGroupBy) Object.defineProperty(Map, "groupBy", mapGroupBy);
    if (arrayToSorted) Object.defineProperty(Array.prototype, "toSorted", arrayToSorted);
    return browser.happyDOM.abort();
});

const settings = {
    stylePrompt: "",
    episodeSeconds: 60,
    aspectRatio: "16:9",
    videoResolution: "720p",
    models: { text: {}, image: { modelKey: "image" }, video: videoChoice("video") },
    storyboard: { generationMode: "reference_video", directorTemplate: "", targetShotCount: 0, segmentMode: "auto", segmentSeconds: 8 },
    assets: {},
} as DramaSettings;
const summary = { project: { id: "p" }, production: { revision: 2, settings } } as DramaSummary;
const shots = [
    { id: "s1", projectId: "p", episodeId: "e", position: 0, scene: "小区边缘 日 外", segmentIndex: 0, durationMs: 3000, action: "主角推门", dialogue: "别走", camera: "推镜头", shotSize: "近景" },
    { id: "s2", projectId: "p", episodeId: "e", position: 1, scene: "秦家卧室 夜 内", segmentIndex: 0, durationMs: 2000, action: "人物回头" },
    { id: "s3", projectId: "p", episodeId: "e", position: 2, scene: "秦家卧室 夜 内", segmentIndex: 1, durationMs: 4000, action: "主角打开灯" },
] as DramaShot[];
const detail = {
    episode: { id: "e", number: 1 },
    shots,
    segments: [
        { id: "segment1", index: 0, title: "推门与回头", durationMs: 5000, shotIds: ["s1", "s2"], promptStatus: "ready", videoStatus: "idle", videoPrompt: "完整段提示词", generated: "", request: { references: [] } },
        { id: "segment2", index: 1, title: "打开灯", durationMs: 4000, shotIds: ["s3"], promptStatus: "ready", videoStatus: "idle", videoPrompt: "后续段提示词", generated: "", request: { references: [] } },
    ],
} as DramaEpisodeDetail;
const segmentActions = { onOpenSegment: () => undefined, onWriteSegmentPrompt: () => undefined, selectedSegmentIds: new Set<string>(), onSelectSegments: () => undefined };

test("同一剧情段直接展示全部镜头和保留的段工具", async () => {
    const episode = {
        ...detail,
        shots: shots.map((shot) => ({ ...shot, segmentIndex: 0, durationMs: 5000, storyIndex: 1, storyTitle: "退回卧室" })),
        segments: [{ ...detail.segments[0], durationMs: 15000, shotIds: ["s1", "s2", "s3"], request: { ...detail.segments[0].request, seconds: 15 } }],
    };
    const view = await mount(
        <WorkflowStoryboardPage {...segmentActions} summary={summary} detail={episode} castById={new Map()} status="all" onChanged={() => undefined} onOpenShot={() => undefined} onEditShot={() => undefined} onOpenCast={() => undefined} />,
    );
    try {
        expect(view.host.querySelector("nav")?.textContent).toContain("共 1 段");
        expect(view.host.querySelector("nav")?.textContent).toContain("第 1–3 镜");
        expect(view.host.querySelectorAll(".drama-storyboard-shot")).toHaveLength(3);
        expect(view.host.textContent).not.toContain("视频片段");
        expect(view.host.textContent).not.toContain("生成本段视频");
        const toolbar = view.host.querySelector(".drama-storyboard-segment-toolbar");
        expect([...toolbar!.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["生成故事板", "重拆本段", "收起"]);
    } finally {
        await view.close();
    }
});

test("旧稿 storyIndex=0 正常展示，多段按真实段号切换", async () => {
    const legacy = {
        ...detail,
        shots: shots.map((shot) => ({ ...shot, storyIndex: 0, storyTitle: "" })),
    };
    const legacyView = await mount(
        <WorkflowStoryboardPage {...segmentActions} summary={summary} detail={legacy} castById={new Map()} status="all" onChanged={() => undefined} onOpenShot={() => undefined} onEditShot={() => undefined} onOpenCast={() => undefined} />,
    );
    try {
        expect(legacyView.host.querySelector("nav")?.textContent).toContain("共 2 段");
        expect(legacyView.host.querySelector("nav")?.textContent).toContain("第 1 段");
        expect(legacyView.host.querySelector("nav")?.textContent).toContain("第 2 段");
    } finally {
        await legacyView.close();
    }
});

test("分镜新稿预览列出遗漏原文台词并可直接应用", async () => {
    const missingDraft: DramaEpisodeDetail = {
        ...detail,
        storyboardDraft: {
            id: "draft-missing",
            story: true,
            groups: [{ firstShot: 1, lastShot: 2, title: "交付信件" }],
            shots: [
                { scene: "厅", action: "伸手", dialogue: "" },
                { scene: "厅", action: "沉默", dialogue: "" },
            ],
            durations: [5000, 5000],
            dialogueCheck: { sourceLines: 1, missingCount: 1, missing: ["请把最后一封信交给我。"] },
        },
    };
    const view = await mount(<WorkflowStoryboardDraft projectId="p" detail={missingDraft} onChanged={() => undefined} />);
    try {
        expect(view.host.textContent).toContain("分镜新稿遗漏原文台词");
        await click(view.host, "预览新稿");
        expect(view.host.textContent).toContain("请把最后一封信交给我。");
        const applyBtn = () => Array.from(view.host.querySelectorAll<HTMLButtonElement>("button")).find((btn) => btn.textContent?.trim() === "应用新稿");
        expect(view.host.querySelector('input[type="checkbox"]')).toBeNull();
        expect(applyBtn()?.disabled).toBe(false);
        await click(view.host, "应用新稿");
        expect(draftApplies).toEqual([{ id: "draft-missing", groups: missingDraft.storyboardDraft!.groups }]);
    } finally {
        draftApplies.length = 0;
        await view.close();
    }
});

test("补齐末尾剧情段的新稿可预览和应用，弹窗拒绝非整数尾镜，阻塞态支持重新生成", async () => {
    const videoDurationWarning = "第 1 镜约 6.1 秒，当前视频模型最长支持 5 秒，请在生成视频前更换模型或调整时长。";
    const draftDetail: DramaEpisodeDetail = {
        ...detail,
        storyboardDraft: {
            id: "draft-1",
            story: true,
            groups: [
                { firstShot: 1, lastShot: 2, title: "前半段" },
                { firstShot: 3, lastShot: 4, title: "后半段" },
            ],
            shots: [
                { scene: "厅", action: "一", dialogue: "" },
                { scene: "厅", action: "二", dialogue: "" },
                { scene: "院", action: "三", dialogue: "" },
                { scene: "院", action: "四", dialogue: "" },
            ],
            durations: [6100, 5000, 5000, 5000],
            videoDurationWarning,
            tailCompleted: true,
        },
    };
    const view = await mount(<WorkflowStoryboardDraft projectId="p" detail={draftDetail} onChanged={() => undefined} />);
    try {
        expect(view.host.textContent).toContain("已自动修正末尾剧情段。");
        await click(view.host, "预览新稿");
        expect(view.host.textContent).toContain(videoDurationWarning);
        expect(view.host.querySelector(".drama-storyboard-draft-shots")?.textContent).toContain("第 1 镜（6.1 秒）");
        const tailInput = view.host.querySelector<HTMLInputElement>('input[aria-label="第 1 段尾镜"]');
        expect(tailInput?.value).toBe("2");
        await act(async () => {
            if (!tailInput) return;
            tailInput.value = "1.5";
            tailInput.dispatchEvent(new Event("input", { bubbles: true }));
            tailInput.value = "99";
            tailInput.dispatchEvent(new Event("input", { bubbles: true }));
        });
        expect(view.host.textContent).toContain("第 3 镜至第");
        await click(view.host, "应用新稿");
        expect(draftApplies).toEqual([{ id: "draft-1", groups: draftDetail.storyboardDraft!.groups }]);
    } finally {
        draftApplies.length = 0;
        await view.close();
    }

    const blockedDetail: DramaEpisodeDetail = {
        ...detail,
        storyboardDraft: {
            ...draftDetail.storyboardDraft!,
            id: "draft-stale",
            stale: true,
            blocked: true,
            tailCompleted: undefined,
            error: "当前分镜或视频已更新，请重新编排以预览最新影响",
        },
    };
    const blockedView = await mount(<WorkflowStoryboardDraft projectId="p" detail={blockedDetail} onChanged={() => undefined} />);
    try {
        expect(blockedView.host.textContent).toContain("分镜新稿已过期");
        await click(blockedView.host, "预览新稿");
        const applyBtn = Array.from(blockedView.host.querySelectorAll<HTMLButtonElement>("button")).find((btn) => btn.textContent?.trim() === "应用新稿");
        expect(applyBtn?.disabled).toBe(true);
        await click(blockedView.host, "重新生成新稿");
        expect(draftRescripts).toEqual(["e"]);
    } finally {
        draftRescripts.length = 0;
        await blockedView.close();
    }
});

test("非剧情切段模式的分镜新稿可直接预览并应用", async () => {
    const fixedDraft: DramaEpisodeDetail = {
        ...detail,
        storyboardDraft: {
            id: "draft-fixed",
            story: false,
            groups: [],
            shots: [
                { scene: "厅", action: "推门", dialogue: "" },
                { scene: "院", action: "回头", dialogue: "" },
            ],
            durations: [5000, 5000],
        },
    };
    const view = await mount(<WorkflowStoryboardDraft projectId="p" detail={fixedDraft} onChanged={() => undefined} />);
    try {
        await click(view.host, "预览新稿");
        expect(view.host.textContent).toContain("新稿共 2 镜 · 10 秒");
        await click(view.host, "应用新稿");
        expect(draftApplies).toEqual([{ id: "draft-fixed", groups: undefined }]);
    } finally {
        draftApplies.length = 0;
        await view.close();
    }
});
async function settle() {
    await new Promise((resolve) => setTimeout(resolve, 0));
}
async function mount(content: ReactNode) {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
        root.render(<QueryClientProvider client={client}>{content}</QueryClientProvider>);
        await settle();
    });
    await act(settle);
    return {
        host,
        client,
        render: async (content: ReactNode) => {
            await act(async () => {
                root.render(<QueryClientProvider client={client}>{content}</QueryClientProvider>);
                await settle();
            });
        },
        close: async () => {
            await act(async () => root.unmount());
            client.clear();
            host.remove();
        },
    };
}
async function click(host: HTMLElement, label: string) {
    const button = [...host.querySelectorAll<HTMLButtonElement>("button")].find((element) => element.textContent === label || element.getAttribute("aria-label") === label);
    if (!button) throw new Error(`找不到 ${label}: ${host.textContent}`);
    await act(async () => {
        button.click();
        await settle();
    });
}
async function choose(host: HTMLElement, label: string, value: string) {
    await act(async () => {
        const select = host.querySelector<HTMLSelectElement>(`[aria-label='${label}']`)!;
        select.value = value;
        select.dispatchEvent(new Event("change", { bubbles: true }));
        await settle();
    });
}
const waitGeneration = () => act(async () => new Promise((resolve) => setTimeout(resolve, 400)));

test("关联多镜头按需分页，只打开原组合，缺失镜头的旧版仍可播放", async () => {
    const open = mock((_shots: DramaShot[]) => undefined);
    groupReads.mockClear();
    const view = await mount(
        <WorkflowStoryboardPage
            {...segmentActions}
            summary={summary}
            detail={detail}
            castById={new Map()}
            status="all"
            onChanged={() => undefined}
            onOpenShot={() => undefined}
            onEditShot={() => undefined}
            onOpenCast={() => undefined}
            onOpenShotGroup={open}
        />,
    );
    try {
        expect(groupReads).not.toHaveBeenCalled();
        await click(view.host, "关联多镜头：分镜 2");
        await act(settle);
        expect(view.host.textContent).toContain("已加载 1 个组合");
        await click(view.host, "加载更早版本");
        await act(settle);
        expect(groupReads.mock.calls.map(([project, episode, query]) => [project, episode, query])).toEqual([
            ["p", "e", { beforeTakeId: undefined, groupMemberShotId: "s2" }],
            ["p", "e", { beforeTakeId: "take-3", groupMemberShotId: "s2" }],
        ]);
        expect(view.host.textContent).toContain("共 2 个组合");
        expect(view.host.textContent).toContain("播放版本 2");
        expect(view.host.textContent).toContain("第 2–3 镜");
        expect(view.host.textContent).toContain("镜头已变更");
        expect([...view.host.querySelectorAll("button")].filter((node) => node.textContent === "打开组合")).toHaveLength(1);
        await click(view.host, "播放版本 1");
        expect(view.host.querySelector(".drama-storyboard-shot-video-preview")?.getAttribute("src")).toBe("/resources/old-video");
        await click(view.host, "打开组合");
        expect(open.mock.calls[0][0].map(({ id }) => id)).toEqual(["s2", "s3"]);
    } finally {
        await view.close();
    }
});

test("同一镜头的不同组合独立列出，版本号相同仍能播放和打开指定组合", async () => {
    const open = mock((_shots: DramaShot[]) => undefined);
    const left = { kind: "group", ownerId: "left", shotIds: ["s1", "s2"], status: "ready", id: "left-1", resourceId: "video-left", version: 1 };
    const right = { ...left, ownerId: "right", shotIds: ["s2", "s3"], id: "right-1", resourceId: "video-right" };
    groupReads.mockResolvedValueOnce({ takes: [{ ...left, id: "left-2", version: 2, resourceId: "video-left-2" }, right, left] });
    const view = await mount(
        <WorkflowStoryboardPage
            {...segmentActions}
            summary={summary}
            detail={detail}
            castById={new Map()}
            status="all"
            onChanged={() => undefined}
            onOpenShot={() => undefined}
            onEditShot={() => undefined}
            onOpenCast={() => undefined}
            onOpenShotGroup={open}
        />,
    );
    try {
        expect(view.host.textContent).not.toContain("生成本段");
        await click(view.host, "关联多镜头：分镜 2");
        await act(settle);
        expect(view.host.textContent).toContain("共 2 个组合");
        expect(view.host.querySelector('[aria-label="第 1–2 镜"]')?.textContent).toContain("播放版本 2");
        expect(view.host.querySelector('[aria-label="第 2–3 镜"]')?.textContent).not.toContain("播放版本 2");
        await click(view.host, "播放第 2–3 镜 · 版本 1");
        expect(view.host.querySelector(".drama-storyboard-shot-video-preview")?.getAttribute("src")).toBe("/resources/video-right");
        await click(view.host, "播放第 1–2 镜 · 版本 1");
        expect(view.host.querySelector(".drama-storyboard-shot-video-preview")?.getAttribute("src")).toBe("/resources/video-left");
        await click(view.host, "打开组合 · 第 2–3 镜");
        expect(open.mock.calls[0][0].map(({ id }) => id)).toEqual(["s2", "s3"]);
    } finally {
        await view.close();
    }
});

test("多选跨剧情段保留选择，阻止不连续组合，按镜头顺序打开编辑器", async () => {
    const open = mock((_shots: DramaShot[]) => undefined);
    const view = await mount(
        <WorkflowStoryboardPage
            {...segmentActions}
            summary={summary}
            detail={detail}
            castById={new Map()}
            status="ready"
            onChanged={() => undefined}
            onOpenShot={() => undefined}
            onEditShot={() => undefined}
            onOpenCast={() => undefined}
            onOpenShotGroup={open}
        />,
    );
    try {
        await click(view.host, "多选镜头");
        await click(view.host, "选择第 1 镜");
        await click(view.host, "查看第 2 段：打开灯");
        await click(view.host, "选择第 3 镜");
        expect(view.host.textContent).toContain("请补选中间镜头");
        await click(view.host, "生成多镜头视频");
        expect(open).not.toHaveBeenCalled();
        await click(view.host, "查看第 1 段：推门与回头");
        await click(view.host, "选择第 2 镜");
        await click(view.host, "生成多镜头视频");
        expect(open.mock.calls[0]?.[0].map((shot) => shot.id)).toEqual(["s1", "s2", "s3"]);
    } finally {
        await view.close();
    }
});

test("按真实段导航，段内跨场景仍显示完整镜头", async () => {
    const opened: Array<[string, string | undefined]> = [];
    const view = await mount(
        <WorkflowStoryboardPage
            {...segmentActions}
            summary={summary}
            detail={detail}
            castById={new Map()}
            status="all"
            onChanged={() => undefined}
            onOpenShot={(shot, kind) => opened.push([shot.id, kind])}
            onEditShot={() => undefined}
            onOpenCast={() => undefined}
        />,
    );
    try {
        expect(view.host.textContent).toContain("共 2 段");
        expect(view.host.textContent).not.toContain("幕");
        expect(view.host.textContent).toContain("分镜 1");
        expect(view.host.querySelectorAll(".drama-storyboard-shot")).toHaveLength(2);
        expect(view.host.textContent).toContain("人物回头");
        expect(view.host.querySelector("[data-split-segment='0']")).toBeTruthy();
        expect(view.host.textContent).not.toContain("主角打开灯");
        await click(view.host, "编辑分镜 1 的媒体");
        expect(opened).toEqual([["s1", "video"]]);
        await act(async () => {
            view.host.querySelectorAll<HTMLButtonElement>("nav[aria-label*='段列表'] .drama-storyboard-segment-row > button")[1].click();
            await settle();
        });
        expect(view.host.textContent).toContain("主角打开灯");
        expect(view.host.textContent).not.toContain("主角推门");
        expect(view.host.querySelector("[data-split-segment='1']")).toBeTruthy();
        expect(view.host.querySelectorAll(".drama-storyboard-shot")).toHaveLength(1);
    } finally {
        await view.close();
    }
});

const secondSegmentDetail: DramaEpisodeDetail = {
    ...detail,
    shots: [...shots.slice(0, 2), { ...shots[2], name: "开灯" }, { ...shots[2], id: "s4", name: "门口停留", position: 3, action: "在门口停留" }],
    segments: [detail.segments[0], { ...detail.segments[1], shotIds: ["s3", "s4"], durationMs: 8000 }],
};

test("卡片加号在当前镜头后插入并保留当前段", async () => {
    const insertedBefore = inserted.length;
    const edited: DramaShot[] = [];
    const opened: string[] = [];
    let changed = 0;
    const view = await mount(
        <WorkflowStoryboardPage
            {...segmentActions}
            summary={summary}
            detail={secondSegmentDetail}
            castById={new Map()}
            status="all"
            onChanged={() => {
                changed += 1;
            }}
            onOpenShot={(shot) => opened.push(shot.id)}
            onEditShot={(shot) => edited.push(shot)}
            onOpenCast={() => undefined}
        />,
    );
    try {
        await click(view.host, "查看第 2 段：打开灯");
        const firstCard = view.host.querySelectorAll<HTMLElement>(".drama-storyboard-shot")[0];
        await click(firstCard, "在此后增加镜头：开灯");

        expect(inserted.slice(insertedBefore)).toEqual([{ projectId: "p", shotId: "s3", position: "after" }]);
        expect(edited).toEqual([expect.objectContaining({ id: "inserted", position: 3, segmentIndex: 1 })]);
        expect(changed).toBe(1);
        expect(opened).toEqual([]);
        expect(view.host.querySelector('nav button[aria-pressed="true"]')?.getAttribute("aria-label")).toBe("查看第 2 段：打开灯");
    } finally {
        await view.close();
    }
});

test("卡片减号在确认后只删除当前镜头并保留当前段", async () => {
    const confirmationsBefore = shotConfirmations.length;
    const deletedBefore = deleted.length;
    const opened: string[] = [];
    const edited: string[] = [];
    const selectionChanges: string[][] = [];
    const selectedSegmentIds = new Set(["segment2"]);
    let changed = 0;
    const page = (episode: DramaEpisodeDetail) => (
        <WorkflowStoryboardPage
            {...segmentActions}
            summary={summary}
            detail={episode}
            castById={new Map()}
            status="all"
            selectedSegmentIds={selectedSegmentIds}
            onSelectSegments={(ids) => selectionChanges.push(ids)}
            onChanged={() => {
                changed += 1;
            }}
            onOpenShot={(shot) => opened.push(shot.id)}
            onEditShot={(shot) => edited.push(shot.id)}
            onOpenCast={() => undefined}
        />
    );
    const view = await mount(page(secondSegmentDetail));
    try {
        await click(view.host, "查看第 2 段：打开灯");
        const firstCard = view.host.querySelectorAll<HTMLElement>(".drama-storyboard-shot")[0];
        await click(firstCard, "删除镜头：开灯");
        expect(shotConfirmations).toHaveLength(confirmationsBefore + 1);
        const first = shotConfirmations.at(-1)!;
        expect(first.title).toBe("删除镜头");
        expect(deleted).toHaveLength(deletedBefore);

        await act(async () => {
            await first.onCancel?.();
            await settle();
        });
        expect(deleted).toHaveLength(deletedBefore);
        expect(changed).toBe(0);

        await click(firstCard, "删除镜头：开灯");
        expect(shotConfirmations).toHaveLength(confirmationsBefore + 2);
        const { onOk } = shotConfirmations.at(-1)!;
        expect(onOk).toBeFunction();
        await act(async () => {
            await onOk?.();
            await settle();
        });
        expect(deleted.slice(deletedBefore)).toEqual([{ projectId: "p", shotId: "s3" }]);
        expect(changed).toBe(1);
        expect(opened).toEqual([]);
        expect(edited).toEqual([]);
        expect(selectionChanges).toEqual([]);

        await view.render(
            page({
                ...secondSegmentDetail,
                shots: secondSegmentDetail.shots.filter((shot) => shot.id !== "s3"),
                segments: [secondSegmentDetail.segments[0], { ...secondSegmentDetail.segments[1], shotIds: ["s4"], durationMs: 4000 }],
            }),
        );
        expect(view.host.querySelector('nav button[aria-pressed="true"]')?.getAttribute("aria-label")).toBe("查看第 2 段：打开灯");
        expect(view.host.querySelector<HTMLInputElement>('input[aria-label="选择第1集第 2 段"]')?.checked).toBe(true);
        expect([...view.host.querySelectorAll(".drama-storyboard-shot h5")].map((name) => name.textContent)).toEqual(["门口停留"]);
    } finally {
        await view.close();
    }
});

test("删除响应丢失时刷新实际结果，刷新前锁住镜头增删", async () => {
    const refresh = Promise.withResolvers<void>();
    const deletedBefore = deleted.length;
    const insertedBefore = inserted.length;
    const confirmationsBefore = shotConfirmations.length;
    let refreshed = 0;
    function StoryboardFromServer() {
        const [episode, setEpisode] = useState(secondSegmentDetail);
        return (
            <WorkflowStoryboardPage
                {...segmentActions}
                summary={summary}
                detail={episode}
                castById={new Map()}
                status="all"
                onChanged={async () => {
                    refreshed += 1;
                    await refresh.promise;
                    setEpisode({
                        ...secondSegmentDetail,
                        shots: secondSegmentDetail.shots.filter((shot) => shot.id !== "s3"),
                        segments: [secondSegmentDetail.segments[0], { ...secondSegmentDetail.segments[1], shotIds: ["s4"], durationMs: 4000 }],
                    });
                }}
                onOpenShot={() => undefined}
                onEditShot={() => undefined}
                onOpenCast={() => undefined}
            />
        );
    }
    const view = await mount(<StoryboardFromServer />);
    let confirmationResult: Promise<unknown> | undefined;
    try {
        deleteResponseError = new Error("删除已执行，回包未收到");
        await click(view.host, "查看第 2 段：打开灯");
        await click(view.host, "删除镜头：开灯");
        expect(shotConfirmations).toHaveLength(confirmationsBefore + 1);
        const { onOk } = shotConfirmations.at(-1)!;
        expect(onOk).toBeFunction();
        await act(async () => {
            confirmationResult = Promise.resolve(onOk?.()).catch((error) => error);
            await settle();
        });

        expect(deleted.slice(deletedBefore)).toEqual([{ projectId: "p", shotId: "s3" }]);
        expect(refreshed).toBe(1);
        expect(view.host.querySelector<HTMLButtonElement>('[aria-label="在此后增加镜头：门口停留"]')?.disabled).toBe(true);
        expect(view.host.querySelector<HTMLButtonElement>('[aria-label="删除镜头：门口停留"]')?.disabled).toBe(true);
        await click(view.host, "在此后增加镜头：门口停留");
        await click(view.host, "删除镜头：门口停留");
        expect(inserted).toHaveLength(insertedBefore);
        expect(shotConfirmations).toHaveLength(confirmationsBefore + 1);

        await act(async () => {
            refresh.resolve();
            await confirmationResult;
            await settle();
        });
        expect([...view.host.querySelectorAll(".drama-storyboard-shot h5")].map((name) => name.textContent)).toEqual(["门口停留"]);
        expect(view.host.querySelector<HTMLButtonElement>('[aria-label="在此后增加镜头：门口停留"]')?.disabled).toBe(false);
    } finally {
        deleteResponseError = undefined;
        await act(async () => {
            refresh.resolve();
            await confirmationResult;
        });
        await view.close();
    }
});

test("新增期间从重拆窗口打开段编辑时，回执只刷新分镜", async () => {
    const response = Promise.withResolvers<void>();
    const refresh = Promise.withResolvers<void>();
    const insertedBefore = inserted.length;
    const editorSegments: number[] = [];
    const editedShots: string[] = [];
    let refreshed = 0;
    const view = await mount(
        <WorkflowStoryboardPage
            {...segmentActions}
            summary={summary}
            detail={secondSegmentDetail}
            castById={new Map()}
            status="all"
            onChanged={() => {
                refreshed += 1;
                return refresh.promise;
            }}
            onOpenSegment={(index) => editorSegments.push(index)}
            onOpenShot={() => undefined}
            onEditShot={(shot) => editedShots.push(shot.id)}
            onOpenCast={() => undefined}
        />,
    );
    try {
        insertResponse = response.promise;
        await click(view.host, "查看第 2 段：打开灯");
        await click(view.host, "在此后增加镜头：开灯");
        expect(inserted.slice(insertedBefore)).toEqual([{ projectId: "p", shotId: "s3", position: "after" }]);
        expect(refreshed).toBe(0);

        await click(view.host, "重拆本段");
        await click(view.host, "打开本镜头所在段编辑与媒体生成");
        expect(editorSegments).toEqual([1]);
        await act(async () => {
            response.resolve();
            await settle();
        });
        expect(refreshed).toBe(1);
        expect(editedShots).toEqual([]);
        await act(async () => {
            refresh.resolve();
            await settle();
        });
        expect(editorSegments).toEqual([1]);
        expect(editedShots).toEqual([]);
    } finally {
        await act(async () => {
            response.resolve();
            refresh.resolve();
            await settle();
        });
        insertResponse = undefined;
        await view.close();
    }
});

test("新增期间打开关联多镜头，插镜回执只刷新列表，不打断历史查看", async () => {
    const response = Promise.withResolvers<void>();
    const refresh = mock(() => undefined);
    const edit = mock(() => undefined);
    const view = await mount(
        <WorkflowStoryboardPage
            {...segmentActions}
            summary={summary}
            detail={secondSegmentDetail}
            castById={new Map()}
            status="all"
            onChanged={refresh}
            onOpenShot={() => undefined}
            onEditShot={edit}
            onOpenCast={() => undefined}
            onOpenShotGroup={() => undefined}
        />,
    );
    try {
        insertResponse = response.promise;
        await click(view.host, "查看第 2 段：打开灯");
        await click(view.host, "在此后增加镜头：开灯");
        await click(view.host, "关联多镜头：开灯");
        expect(refresh).not.toHaveBeenCalled();
        await act(async () => {
            response.resolve();
            await settle();
        });
        expect(refresh).toHaveBeenCalledTimes(1);
        expect(edit).not.toHaveBeenCalled();
        expect(view.host.querySelector('[role="dialog"][aria-label="第 3 镜 · 关联多镜头"]')).not.toBeNull();
    } finally {
        insertResponse = undefined;
        response.resolve();
        await view.close();
    }
});

test("卡片改名只保存目标分镜名称，取消时不修改分镜", async () => {
    const edited: string[] = [];
    let changed = 0;
    const namedDetail = { ...detail, shots: shots.map((shot) => (shot.id === "s2" ? { ...shot, name: "人物回头" } : shot)) };
    function StoryboardFromEpisodeCache() {
        const { data } = useQuery({ queryKey: dramaKeys.episode("p", "e"), initialData: namedDetail, enabled: false });
        return (
            <WorkflowStoryboardPage
                {...segmentActions}
                summary={summary}
                detail={data}
                castById={new Map()}
                status="all"
                onChanged={() => {
                    changed += 1;
                }}
                onOpenShot={() => undefined}
                onEditShot={(shot) => edited.push(shot.id)}
                onOpenCast={() => undefined}
            />
        );
    }
    const view = await mount(<StoryboardFromEpisodeCache />);
    try {
        const secondCard = view.host.querySelectorAll<HTMLElement>(".drama-storyboard-shot")[1];
        const getDialog = () => view.host.querySelector<HTMLElement>('[role="dialog"][aria-label="编辑分镜名称"]');
        const fillName = async (dialog: HTMLElement, value: string) => {
            await act(async () => {
                const field = dialog.querySelector<HTMLInputElement>('input[aria-label="分镜名称"]')!;
                field.value = value;
                field.dispatchEvent(new Event("input", { bubbles: true }));
                await settle();
            });
        };
        await click(secondCard, "编辑分镜名称");
        const firstDialog = getDialog()!;
        expect(firstDialog.querySelector<HTMLInputElement>('input[aria-label="分镜名称"]')?.value).toBe("人物回头");
        expect(firstDialog.querySelectorAll("input, textarea")).toHaveLength(1);
        await fillName(firstDialog, "取消的名称");
        await click(firstDialog, "取消");
        expect(getDialog()).toBeNull();
        expect(shotWrites).toEqual([]);

        await click(secondCard, "编辑分镜名称");
        const saveDialog = getDialog()!;
        expect(saveDialog.querySelector<HTMLInputElement>('input[aria-label="分镜名称"]')?.value).toBe("人物回头");
        await fillName(saveDialog, "门边回望");
        await click(saveDialog, "保存");
        await act(settle);
        expect(shotWrites).toEqual([{ projectId: "p", shotId: "s2", patch: { name: "门边回望", expectedRevision: 2 } }]);
        expect(secondCard.querySelector("h5")?.textContent).toBe("门边回望");
        expect(secondCard.querySelector(".drama-storyboard-shot-description")?.textContent).toContain("人物回头");
        expect(changed).toBe(1);
        expect(edited).toEqual([]);
        expect(getDialog()).toBeNull();
    } finally {
        await view.close();
    }
});

test("改名期间收到新版本时保留草稿，并阻止覆盖新名称", async () => {
    const page = (value: DramaSummary, episode: DramaEpisodeDetail) => (
        <WorkflowStoryboardPage {...segmentActions} summary={value} detail={episode} castById={new Map()} status="all" onChanged={() => undefined} onOpenShot={() => undefined} onEditShot={() => undefined} onOpenCast={() => undefined} />
    );
    const view = await mount(page(summary, detail));
    const writeCount = shotWrites.length;
    try {
        await click(view.host, "编辑分镜名称：分镜 1");
        const dialog = view.host.querySelector<HTMLElement>('[role="dialog"][aria-label="编辑分镜名称"]')!;
        const input = dialog.querySelector<HTMLInputElement>('input[aria-label="分镜名称"]')!;
        await act(async () => {
            input.value = "本地草稿";
            input.dispatchEvent(new Event("input", { bubbles: true }));
            await settle();
        });
        expect([...dialog.querySelectorAll("button")].find((button) => button.textContent === "保存")?.disabled).toBe(false);
        await view.render(page({ ...summary, production: { ...summary.production, revision: 3 } }, { ...detail, shots: shots.map((shot) => (shot.id === "s1" ? { ...shot, name: "另一个标签页的名称" } : shot)) }));
        expect(dialog.querySelector('[role="alert"]')?.textContent).toContain("分镜已更新");
        expect(input.value).toBe("本地草稿");
        expect([...dialog.querySelectorAll("button")].find((button) => button.textContent === "保存")?.disabled).toBe(true);
        await click(dialog, "保存");
        expect(shotWrites).toHaveLength(writeCount);
        expect(view.host.querySelector(".drama-storyboard-shot h5")?.textContent).toBe("另一个标签页的名称");
    } finally {
        await view.close();
    }
});

test("已有单镜视频可直接预览，缺图时无需打开视频生成编辑器", async () => {
    const opened: string[] = [];
    mediaStates.set("s1:video", { status: "stale", resourceId: "existing-shot-video" });
    const view = await mount(
        <WorkflowStoryboardPage {...segmentActions} summary={summary} detail={detail} castById={new Map()} status="all" onChanged={() => undefined} onOpenShot={(shot) => opened.push(shot.id)} onEditShot={() => undefined} onOpenCast={() => undefined} />,
    );
    try {
        await click(view.host, "预览分镜视频：分镜 1");
        const video = view.host.querySelector<HTMLVideoElement>('[role="dialog"][aria-label="预览分镜视频：分镜 1"] video');
        expect(video?.getAttribute("src")).toBe("/resources/existing-shot-video");
        expect(video?.controls).toBe(true);
        expect(opened).toEqual([]);
        expect(view.host.querySelector('[aria-label="预览分镜视频：分镜 2"]')).toBeNull();
    } finally {
        await view.close();
        mediaStates.clear();
    }
});

test("宫格与故事板保留独立模式入口，只使用当前段的完整镜头", async () => {
    for (const mode of ["grid_image", "storyboard"] as const) {
        const opened: string[] = [];
        const value = { ...summary, production: { ...summary.production, settings: { ...settings, storyboard: { ...settings.storyboard, generationMode: mode } } } };
        const view = await mount(
            <WorkflowStoryboardPage
                {...segmentActions}
                summary={value}
                detail={detail}
                castById={new Map()}
                status="all"
                onChanged={() => undefined}
                onOpenShot={(_shot, kind) => opened.push(kind || "")}
                onEditShot={() => undefined}
                onOpenCast={() => undefined}
            />,
        );
        try {
            await click(view.host, "编辑分镜 1 的媒体");
            expect(opened).toEqual(["image"]);
            await click(view.host, mode === "grid_image" ? "生成宫格图" : "生成故事板");
            expect(view.host.querySelector(`[role='dialog'][aria-label='${mode === "grid_image" ? "宫格图" : "故事板"}'][data-board-shots='s1,s2']`)).toBeTruthy();
        } finally {
            await view.close();
        }
    }
});

function videoFilterPage(status: string, data = detail) {
    return <WorkflowStoryboardPage {...segmentActions} summary={summary} detail={data} castById={new Map()} status={status} onChanged={() => undefined} onOpenShot={() => undefined} onEditShot={() => undefined} onOpenCast={() => undefined} />;
}

async function mountVideoFilter(status: string, data = detail) {
    return mount(videoFilterPage(status, data));
}

test("分镜卡片显示各镜头的视频版本数，并复用现有媒体读取", async () => {
    mediaStates.set("s1:video", {
        status: "ready",
        resourceId: "video-1",
        takes: [
            { id: "first-video-current", status: "ready", resourceId: "video-1", current: true },
            { id: "first-video-failed", status: "failed", resourceId: "", current: false },
        ],
    });
    mediaStates.set("s2:video", { status: "ready", resourceId: "video-2", totalTakes: 1, takes: [{ id: "second-video-current", status: "ready", resourceId: "video-2", current: true }] });
    mediaStates.set("s3:video", { status: "idle", totalTakes: 0 });
    mediaStates.set("s3:image", { status: "ready", resourceId: "image-3", takes: [{ id: "third-image-current", status: "ready", resourceId: "image-3", current: true }] });
    readShotMedia.mockClear();
    const view = await mountVideoFilter("all", {
        ...detail,
        shots: shots.map((shot) => ({ ...shot, segmentIndex: 0 })),
        segments: [{ ...detail.segments[0], shotIds: ["s1", "s2", "s3"] }],
    });
    try {
        const cards = [...view.host.querySelectorAll(".drama-storyboard-shot")];
        expect(cards.map((card) => card.querySelector(".drama-storyboard-shot-versions")?.textContent)).toEqual(["2 个版本", "1 个版本", "0 个版本"]);
        expect(readShotMedia.mock.calls.map(([, shotId, kind]) => `${shotId}:${kind}`).sort()).toEqual(["s1:image", "s1:video", "s2:image", "s2:video", "s3:image", "s3:video"]);
    } finally {
        await view.close();
        mediaStates.clear();
    }
});

test("分镜角标显示历史总数，刷新失败时隐藏并可重试", async () => {
    const videoWithHistory = (totalTakes: number) => ({
        status: "ready",
        resourceId: `video-${totalTakes}`,
        totalTakes,
        takes: Array.from({ length: 100 }, (_, offset) => ({
            id: `take-${totalTakes - offset}`,
            status: "ready",
            resourceId: `video-${totalTakes - offset}`,
            current: offset === 0,
        })),
    });
    mediaStates.set("s1:video", videoWithHistory(101));
    const view = await mountVideoFilter("all");
    const counts = () => [...view.host.querySelectorAll(".drama-storyboard-shot")].map((card) => card.querySelector(".drama-storyboard-shot-versions")?.textContent);
    try {
        const queryKey = ["drama-shot-media", "user", "p", "s1", "video"];
        expect(counts()).toEqual(["101 个版本", "0 个版本"]);
        mediaStates.set("s1:video", new Error("刷新媒体时读取失败"));
        await act(async () => {
            await view.client.invalidateQueries({ queryKey, exact: true });
            await settle();
        });
        expect(view.client.getQueryData<{ totalTakes: number }>(queryKey)?.totalTakes).toBe(101);
        expect(counts()).toEqual([undefined, "0 个版本"]);

        mediaStates.set("s1:video", videoWithHistory(102));
        await click(view.host, "重试读取视频状态");
        await act(settle);
        expect(counts()).toEqual(["102 个版本", "0 个版本"]);
    } finally {
        await view.close();
        mediaStates.clear();
    }
});

test("就绪筛选只显示已有单镜视频的镜头，图片和旧段视频状态不参与筛选", async () => {
    for (const imageStatus of ["failed", "queued", "stale"]) {
        mediaStates.set("s1:image", { status: imageStatus, resourceId: "image-1" });
        mediaStates.set("s1:video", { status: "ready", resourceId: "video-1" });
        const view = await mountVideoFilter("ready", { ...detail, segments: [{ ...detail.segments[0], videoStatus: "ready", videoResourceId: "segment-video" }, detail.segments[1]] });
        try {
            await act(settle);
            const cards = view.host.querySelectorAll(".drama-storyboard-shot");
            expect(cards).toHaveLength(1);
            expect(cards[0].getAttribute("data-tone")).toBe("ready");
            expect(cards[0].textContent).toContain("分镜 1");
            expect(cards[0].querySelector("[data-resource='image-1']")).toBeTruthy();
            const cover = cards[0].querySelector("video")!;
            expect(cover.getAttribute("src")).toBe("/resources/video-1#t=0.1");
            await act(async () => {
                cover.dispatchEvent(new Event("loadeddata"));
            });
            expect(cover.hasAttribute("data-ready")).toBe(true);
            expect(cards[0].querySelector("[data-resource='image-1']")).toBeNull();
            expect(cards[0].querySelector(".drama-storyboard-shot-state")?.textContent).toBe("视频已就绪");
            expect(view.host.querySelectorAll(".drama-storyboard-segment-row")).toHaveLength(2);
        } finally {
            await view.close();
            mediaStates.clear();
        }
    }
});

test("筛选依据镜头视频状态，段稿待核对时仍可继续处理镜头", async () => {
    for (const [promptStatus, shotStatus, tone] of [
        ["failed", "failed", "failed"],
        ["queued", "queued", "busy"],
        ["running", "running", "busy"],
        ["stale", "stale", "stale"],
        ["none", "idle", "idle"],
        ["ready", "idle", "idle"],
    ] as const) {
        mediaStates.set("s1:image", { status: "ready", resourceId: "image-1" });
        mediaStates.set("s1:video", { status: shotStatus });
        mediaStates.set("s2:video", { status: "ready", resourceId: "video-2" });
        const view = await mountVideoFilter(tone, {
            ...detail,
            segments: [
                { ...detail.segments[0], promptStatus, request: { ...detail.segments[0].request, firstFramePending: false } },
                { ...detail.segments[1], promptStatus: promptStatus === "none" ? "ready" : "none" },
            ],
        });
        try {
            const cards = view.host.querySelectorAll(".drama-storyboard-shot");
            expect(cards).toHaveLength(1);
            expect(cards[0].getAttribute("data-tone")).toBe(tone);
            expect(cards[0].textContent).toContain("分镜 1");
        } finally {
            await view.close();
            mediaStates.clear();
        }
    }
});

test("状态读取失败不混入就绪或生成失败筛选，可原地重试并回到匹配结果", async () => {
    mediaStates.set("s1:video", new Error("暂时无法读取视频状态"));
    mediaStates.set("s2:video", { status: "ready", resourceId: "video-2" });
    const view = await mountVideoFilter("ready");
    try {
        const cards = () => [...view.host.querySelectorAll(".drama-storyboard-shot")];
        expect(cards().map((card) => card.getAttribute("data-tone"))).toEqual(["ready"]);
        expect(view.host.textContent).toContain("本段有 1 个镜头的视频状态读取失败");
        await view.render(videoFilterPage("failed"));
        expect(cards()).toHaveLength(0);
        expect(view.host.textContent).toContain("重试读取视频状态");
        await view.render(videoFilterPage("all"));
        expect(cards().map((card) => card.getAttribute("data-tone"))).toEqual(["error", "ready"]);
        expect(cards()[0].querySelector(".drama-storyboard-shot-versions")).toBeNull();

        await view.render(videoFilterPage("ready"));
        mediaStates.set("s1:video", { status: "ready", resourceId: "video-1" });
        await click(view.host, "重试读取视频状态");
        await act(settle);
        expect(cards().map((card) => card.getAttribute("data-tone"))).toEqual(["ready", "ready"]);
        expect(view.host.textContent).not.toContain("重试读取视频状态");
    } finally {
        await view.close();
        mediaStates.clear();
    }
});

test("取消重做的镜头从就绪筛选移出，仍可预览旧版视频", async () => {
    mediaStates.set("s1:video", { status: "cancelled", resourceId: "old-video" });
    const view = await mountVideoFilter("ready");
    try {
        await act(settle);
        expect(view.host.querySelectorAll(".drama-storyboard-shot")).toHaveLength(0);
        await view.render(videoFilterPage("cancelled"));
        const card = view.host.querySelector(".drama-storyboard-shot[data-tone='cancelled']");
        expect(card?.querySelector(".drama-storyboard-shot-state")?.textContent).toBe("已取消");
        await click(view.host, "预览分镜视频：分镜 1");
        expect(view.host.querySelector("[role='dialog'] video")?.getAttribute("src")).toBe("/resources/old-video");
    } finally {
        await view.close();
        mediaStates.clear();
    }
});

test("预览保留打开时的视频，即使镜头换版或被筛选隐藏", async () => {
    mediaStates.set("s1:video", { status: "ready", resourceId: "old-video" });
    const view = await mountVideoFilter("ready");
    try {
        await act(settle);
        await click(view.host, "预览分镜视频：分镜 1");
        const player = () => view.host.querySelector("[role='dialog'] video");
        const opened = player();
        expect(opened?.getAttribute("src")).toBe("/resources/old-video");
        await act(async () => {
            view.client.setQueryData(["drama-shot-media", "user", shots[0].projectId, shots[0].id, "video"], { status: "ready", resourceId: "new-video", takes: [] });
            await settle();
        });
        expect(view.host.querySelector(".drama-storyboard-shot-cover video")?.getAttribute("src")).toBe("/resources/new-video#t=0.1");
        expect(player() === opened).toBe(true);
        expect(player()?.getAttribute("src")).toBe("/resources/old-video");
        await view.render(videoFilterPage("busy"));
        expect(view.host.querySelectorAll(".drama-storyboard-shot")).toHaveLength(0);
        expect(player() === opened).toBe(true);
        await view.render(videoFilterPage("ready", { ...detail, episode: { ...detail.episode, id: "different-episode" } }));
        expect(Boolean(player())).toBe(false);
    } finally {
        await view.close();
        mediaStates.clear();
    }
});

test("收起段分镜时停止读取镜头视频，展开时立即更新生成状态", async () => {
    const { projectId, id } = shots[0];
    const queryKey = ["drama-shot-media", "user", projectId, id, "video"];
    mediaStates.set("s1:video", { status: "running", resourceId: "old-video" });
    const view = await mountVideoFilter("all");
    try {
        const observed = () => view.client.getQueryCache().find({ queryKey })?.getObserversCount();
        const tone = () => view.host.querySelector(".drama-storyboard-shot")?.getAttribute("data-tone");
        await act(settle);
        expect(tone()).toBe("busy");
        expect(observed()).toBe(1);
        await click(view.host, "收起");
        expect(observed()).toBe(0);
        mediaStates.set("s1:video", { status: "ready", resourceId: "new-video" });
        await click(view.host, "展开");
        await act(settle);
        expect(observed()).toBe(1);
        expect(tone()).toBe("ready");
        expect(view.host.querySelector(".drama-storyboard-shot-cover video")?.getAttribute("src")).toBe("/resources/new-video#t=0.1");
    } finally {
        await view.close();
        mediaStates.clear();
    }
});

test("空镜头显示待完善，保存单镜提示词后可筛选为待生成，历史段稿冲突无需处理", async () => {
    const data = {
        ...detail,
        shots: [{ ...shots[0], action: "", imagePrompt: "", videoPrompt: "", dialogue: "" }, ...shots.slice(1)],
        segments: [{ ...detail.segments[0], promptStatus: "conflict" as const, promptError: "镜头数量已变化，请核对并保存完整提示词" }, detail.segments[1]],
    };
    for (const [prompt, promptSourceHash, tone, label] of [
        ["自动生成的默认提示词", "generated", "draft", "待完善"],
        ["本镜手动撰写的提示词", "", "idle", "待生成"],
    ]) {
        mediaStates.set("s1:video", { status: "idle", config: { prompt, promptSourceHash } });
        const view = await mountVideoFilter(tone, data);
        try {
            expect(view.host.querySelector(".drama-storyboard-shot-state")?.textContent).toBe(label);
            expect(view.host.textContent).not.toContain("提示词待核对");
            expect(view.host.textContent).not.toContain("镜头数量已变化");
            expect(view.host.textContent).not.toContain("重试本段提示词");
            expect(view.host.textContent?.includes("编辑本镜提示词")).toBe(tone === "draft");
        } finally {
            await view.close();
            mediaStates.clear();
        }
    }
});

test("提示词重试与旧版段视频预览只操作定位的真实段，勾选传真实段ID且不展示段视频生成按钮", async () => {
    const written: string[] = [];
    const navigated: number[] = [];
    const selected: Array<[string[], boolean]> = [];
    const data = { ...detail, segments: [detail.segments[0], { ...detail.segments[1], videoStatus: "failed", videoResourceId: "previous-segment-video", promptStatus: "failed" }] } as DramaEpisodeDetail;
    const view = await mount(
        <WorkflowStoryboardPage
            {...segmentActions}
            summary={summary}
            detail={data}
            castById={new Map()}
            status="all"
            segmentIndex={1}
            onChanged={() => undefined}
            onOpenShot={() => undefined}
            onEditShot={() => undefined}
            onOpenCast={() => undefined}
            onWriteSegmentPrompt={(segment) => written.push(segment.id)}
            onSegmentChange={(index) => navigated.push(index)}
            onSelectSegments={(ids, checked) => selected.push([ids, checked])}
        />,
    );
    try {
        expect(view.host.textContent).toContain("主角打开灯");
        expect(view.host.textContent).not.toContain("主角推门");
        for (const group of ["本段制作", "本段调整", "本段视图"]) expect(view.host.querySelector(`[role="group"][aria-label="${group}"]`)).not.toBeNull();
        expect(view.host.querySelector('[aria-label="本段制作"]')?.textContent).not.toContain("重试本段视频");
        expect(view.host.querySelector('[aria-label="本段制作"]')?.textContent).not.toContain("生成本段视频");
        expect(view.host.querySelector('[aria-label="本段调整"]')?.textContent).toContain("重拆本段");
        expect(view.host.querySelector('[aria-label="本段制作"]')?.textContent).toContain("预览旧版段视频");
        expect(view.host.querySelector('[aria-label="本段视图"]')?.textContent).toContain("收起");
        await click(view.host, "重试本段提示词");
        expect(written).toEqual(["segment2"]);
        await click(view.host, "预览旧版段视频");
        expect(view.host.querySelector("[aria-label='第 2 段视频预览'] video")?.getAttribute("src")).toBe("/resources/previous-segment-video");
        await act(async () => {
            view.host.querySelector<HTMLInputElement>("[aria-label='选择第1集第 2 段']")!.click();
            view.host.querySelector<HTMLInputElement>("[aria-label='选择第1集全部 2 段']")!.click();
            await settle();
        });
        expect(selected).toEqual([
            [["segment2"], true],
            [["segment1", "segment2"], true],
        ]);
        await click(view.host, "查看第 1 段：推门与回头");
        expect(navigated).toEqual([0]);
        expect(view.host.querySelector("[aria-label='第 2 段分镜']")).toBeTruthy();
    } finally {
        await view.close();
    }
});

test("没有真实段或筛选无匹配时不退回场景分组，也不显示其他范围生成入口", async () => {
    for (const [data, status, text] of [
        [{ ...detail, segments: [] }, "all", "本集暂无剧情段"],
        [detail, "failed", "本段没有符合筛选条件的镜头"],
    ] as const) {
        const view = await mountVideoFilter(status, data as DramaEpisodeDetail);
        try {
            expect(view.host.textContent).toContain(text);
            expect(view.host.querySelectorAll(".drama-storyboard-shot")).toHaveLength(0);
            expect(view.host.textContent).not.toContain("生成本段视频");
            expect(view.host.textContent).not.toContain("幕");
        } finally {
            await view.close();
        }
    }
});

test("段提示词状态变化时保持分组定位和已打开的宫格镜头快照", async () => {
    const value = { ...summary, production: { ...summary.production, settings: { ...settings, storyboard: { ...settings.storyboard, generationMode: "grid_image" as const } } } };
    const data = { ...detail, segments: detail.segments.map((segment) => ({ ...segment, promptStatus: "running" })) } as DramaEpisodeDetail;
    const page = (current: DramaEpisodeDetail) => (
        <WorkflowStoryboardPage {...segmentActions} summary={value} detail={current} castById={new Map()} status="busy" onChanged={() => undefined} onOpenShot={() => undefined} onEditShot={() => undefined} onOpenCast={() => undefined} />
    );
    const view = await mount(page(data));
    try {
        await click(view.host, "生成宫格图");
        expect(view.host.querySelector("[data-board-shots='s1,s2']")).toBeTruthy();
        await view.render(page({ ...data, segments: [{ ...data.segments[0], promptStatus: "ready" }, data.segments[1]] }));
        expect(view.host.querySelector("[aria-label='第 1 段分镜']")).toBeTruthy();
        expect(view.host.querySelector("[data-board-shots='s1,s2']")).toBeTruthy();
        expect(view.host.querySelector("[data-board-shots='s3']")).toBeNull();
    } finally {
        await view.close();
    }
});

test("首次编排弹窗只展示参考生视频，旧模式也要确认后才切换", async () => {
    const saved: DramaSettings[] = [];
    const value = { ...summary, production: { ...summary.production, settings: { ...settings, storyboard: { ...settings.storyboard, generationMode: "smart_director" as const, directorTemplate: "smart_drama" as const } } } };
    const view = await mount(
        <WorkflowModeDialog
            open
            summary={value}
            onCancel={() => undefined}
            onConfirm={async (value) => {
                saved.push(value);
            }}
        />,
    );
    try {
        expect(view.host.textContent).toContain("参考生视频模式");
        for (const mode of ["宫格图模式", "智能导演模式", "故事板模式"]) expect(view.host.textContent).not.toContain(mode);
        expect(view.host.querySelector("[aria-label='分镜视频与生图比例']")).toBeTruthy();
        expect(saved).toHaveLength(0);
        await click(view.host, "确认并进入分镜");
        expect(saved).toHaveLength(1);
        expect(saved[0]).toMatchObject({ aspectRatio: "16:9", videoResolution: "720p", models: settings.models, storyboard: { generationMode: "reference_video", directorTemplate: "" } });
    } finally {
        await view.close();
    }
});

test("统一确认失败仍保留同一弹窗与所选模式，可修复后重试", async () => {
    let attempts = 0;
    const view = await mount(
        <WorkflowModeDialog
            open
            summary={summary}
            onCancel={() => undefined}
            onConfirm={async () => {
                attempts++;
                throw new Error("当前设置有冲突");
            }}
        />,
    );
    try {
        await click(view.host, "确认并进入分镜");
        expect(view.host.textContent).toContain("当前设置有冲突");
        expect(view.host.querySelector("[role='dialog']")).toBeTruthy();
        await click(view.host, "确认并进入分镜");
        expect(attempts).toBe(2);
    } finally {
        await view.close();
    }
});

test("模式同帧重复确认只提交一次，提交未结束不能取消", async () => {
    let calls = 0;
    let cancels = 0;
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
        finish = resolve;
    });
    const view = await mount(
        <WorkflowModeDialog
            open
            summary={summary}
            onCancel={() => {
                cancels++;
            }}
            onConfirm={async () => {
                calls++;
                await pending;
            }}
        />,
    );
    try {
        const buttons = [...view.host.querySelectorAll<HTMLButtonElement>("button")];
        const confirm = buttons.find((button) => button.textContent === "确认并进入分镜")!;
        const cancel = buttons.find((button) => button.textContent === "取消")!;
        await act(async () => {
            confirm.click();
            confirm.click();
            cancel.click();
            await settle();
        });
        expect(calls).toBe(1);
        expect(cancels).toBe(0);
        await act(async () => {
            finish();
            await settle();
        });
    } finally {
        finish();
        await view.close();
    }
});

test("分镜模式允许更换为无尾帧模型，仍阻止不兼容画幅", async () => {
    catalogVideoOptions = [
        { choice: { logicalModelId: "old" }, capability: "video", label: "旧模型", priceLabel: "", tailFrameChain: true, videoRatios: ["16:9"], videoResolutions: ["1080p"] },
        { choice: { logicalModelId: "new" }, capability: "video", label: "新模型", priceLabel: "", tailFrameChain: false, videoRatios: ["9:16"], videoResolutions: ["720p"] },
    ];
    const saved: DramaSettings[] = [];
    const value = { ...summary, production: { ...summary.production, settings: { ...settings, videoResolution: "1080p", videoContinuity: "tail_frame" as const, models: { ...settings.models, video: { logicalModelId: "old" } } } } };
    const view = await mount(
        <WorkflowModeDialog
            open
            summary={value}
            onCancel={() => undefined}
            onConfirm={async (draft) => {
                saved.push(draft);
            }}
        />,
    );
    const choose = async (label: string, value: string) => {
        await act(async () => {
            const select = view.host.querySelector<HTMLSelectElement>(`[aria-label='${label}']`)!;
            select.value = value;
            select.dispatchEvent(new Event("change", { bubbles: true }));
            await settle();
        });
    };
    try {
        await choose("选择分镜视频模型", "new");
        expect(view.host.querySelector<HTMLSelectElement>("[aria-label='分镜视频与生图比例']")!.value).toBe("16:9");
        expect(Array.from(view.host.querySelector<HTMLSelectElement>("[aria-label='分镜视频分辨率']")!.options, (option) => option.value)).toEqual(["720p"]);
        expect(view.host.querySelector("[aria-label='分镜视频衔接']")).toBeNull();
        expect(view.host.textContent).toContain("不支持 16:9 画幅");
        expect([...view.host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "确认并进入分镜")!.disabled).toBe(true);
        await choose("分镜视频与生图比例", "9:16");
        await waitGeneration();
        await click(view.host, "确认并进入分镜");
        expect(saved).toHaveLength(1);
        expect(saved[0]).toMatchObject({ aspectRatio: "9:16", videoResolution: "720p", videoContinuity: "tail_frame", models: { video: { logicalModelId: "new" } } });
    } finally {
        await view.close();
        catalogVideoOptions = [];
    }
});

test("编排弹窗优先预选模型默认分辨率，确认时应用，直接取消不写入", async () => {
    const video = { logicalModelId: "available-video" };
    catalogVideoOptions = [{ choice: video, capability: "video", label: "视频模型", priceLabel: "", tailFrameChain: true, videoRatios: ["16:9"], videoResolutions: ["1080p", "480p", "720p"], defaultVideoResolution: "720p" }];
    try {
        for (const videoResolution of [undefined, "1440p"]) {
            episodeWrites.length = 0;
            const confirmed: DramaSettings[] = [];
            let cancelled = false;
            const episodeStyle: DramaEpisodeStyle = { projectId: "p", episodeId: "e", revision: 2, episodeRevision: 8, settings: { ...settings, models: { ...settings.models, video }, videoResolution } };
            const dialog = (open: boolean) => (
                <WorkflowModeDialog
                    open={open}
                    summary={summary}
                    episodeStyle={episodeStyle}
                    onCancel={() => {
                        cancelled = true;
                    }}
                    onConfirm={(value) => confirmed.push(value)}
                />
            );
            const view = await mount(dialog(true));
            try {
                const select = view.host.querySelector<HTMLSelectElement>("[aria-label='分镜视频分辨率']")!;
                expect(Array.from(select.options, (option) => option.value)).toEqual(["480p", "720p", "1080p"]);
                expect(select.value).toBe("720p");
                await waitGeneration();
                await click(view.host, "取消");
                expect(cancelled).toBe(true);
                expect(episodeWrites).toHaveLength(0);
                expect(confirmed).toHaveLength(0);
                await view.render(dialog(false));
                await view.render(dialog(true));
                await click(view.host, "确认并进入分镜");
                expect(episodeWrites).toHaveLength(1);
                expect(episodeWrites[0]).toMatchObject({ episodeId: "e", input: { settings: { videoResolution: "720p" } } });
                expect(confirmed).toHaveLength(1);
                expect(confirmed[0].videoResolution).toBe("720p");
            } finally {
                await view.close();
            }
        }
    } finally {
        catalogVideoOptions = [];
    }
});

test("旧集直接取消预选的分辨率不写入本集配置", async () => {
    catalogVideoOptions = [{ choice: { logicalModelId: "cancel-model" }, capability: "video", label: "视频模型", priceLabel: "", tailFrameChain: true, videoRatios: ["16:9"], videoResolutions: ["480p", "720p"] }];
    episodeWrites.length = 0;
    const episodeStyle: DramaEpisodeStyle = { projectId: "p", episodeId: "e", revision: 2, episodeRevision: 8, settings: { ...settings, models: { ...settings.models, video: { logicalModelId: "cancel-model" } }, videoResolution: undefined } };
    let cancelled = false;
    const view = await mount(<WorkflowModeDialog open summary={summary} episodeStyle={episodeStyle} onCancel={() => (cancelled = true)} onConfirm={() => undefined} />);
    try {
        expect(view.host.querySelector<HTMLSelectElement>("[aria-label='分镜视频分辨率']")?.value).toBe("480p");
        await click(view.host, "取消");
        expect(cancelled).toBe(true);
        expect(episodeWrites).toHaveLength(0);
    } finally {
        await view.close();
        catalogVideoOptions = [];
    }
});

test("参考生视频窗口的生成配置自动生效，镜头数量仍待确认", async () => {
    generationWrites.length = 0;
    const saved: DramaSettings[] = [];
    const view = await mount(
        <WorkflowModeDialog
            open
            summary={summary}
            onCancel={() => undefined}
            onConfirm={(value) => {
                saved.push(value);
            }}
        />,
    );
    try {
        await choose(view.host, "分镜数量方式", "fixed");
        await act(async () => {
            const target = view.host.querySelector<HTMLInputElement>("[aria-label='目标镜头数']")!;
            target.value = "18";
            target.dispatchEvent(new Event("input", { bubbles: true }));
            await settle();
        });
        await click(view.host, "选择分镜视频模型");
        await choose(view.host, "分镜视频与生图比例", "9:16");
        await waitGeneration();
        expect(generationWrites).toHaveLength(1);
        expect(generationWrites[0]).toEqual({ expectedRevision: 2, generation: { models: { image: settings.models.image, video: videoChoice("video-new") }, aspectRatio: "9:16", videoResolution: "720p" } });
        expect(saved).toHaveLength(0);
        expect(view.host.textContent).not.toContain("作品设置已有更新");
        await click(view.host, "确认并进入分镜");
        expect(saved).toHaveLength(1);
        expect(saved[0]).toMatchObject({ storyboard: { generationMode: "reference_video", directorTemplate: "", shotCountMode: "fixed", targetShotCount: 18 }, models: { video: { modelKey: "video-new" } }, aspectRatio: "9:16" });
    } finally {
        await view.close();
    }
});

test("重编窗口带入本集参数，媒体自动保存时保留旧模式，确认后才切换", async () => {
    generationWrites.length = 0;
    episodeWrites.length = 0;
    const episodeStyle: DramaEpisodeStyle = {
        projectId: "p",
        episodeId: "e",
        revision: 2,
        episodeRevision: 8,
        settings: {
            ...settings,
            aspectRatio: "9:16",
            videoResolution: "1080p",
            videoContinuity: "parallel",
            models: { ...settings.models, image: { modelKey: "episode-image" }, video: videoChoice("episode-video") },
            storyboard: { ...settings.storyboard, generationMode: "storyboard", directorTemplate: "storyboard_detail", shotCountMode: "fixed", targetShotCount: 32 },
        },
    };
    const confirmed: Array<{ writes: number; settings: DramaSettings }> = [];
    const view = await mount(
        <WorkflowModeDialog
            open
            summary={summary}
            episodeStyle={episodeStyle}
            onCancel={() => undefined}
            onConfirm={(value) => {
                confirmed.push({ writes: episodeWrites.length, settings: value });
            }}
        />,
    );
    try {
        expect(view.host.textContent).toContain("参考生视频模式");
        expect(view.host.textContent).not.toContain("故事板模式");
        expect(episodeWrites).toHaveLength(0);
        expect(view.host.querySelector<HTMLSelectElement>("[aria-label='分镜数量方式']")?.value).toBe("fixed");
        expect(view.host.querySelector<HTMLInputElement>("[aria-label='目标镜头数']")?.value).toBe("32");
        expect(view.host.querySelector<HTMLSelectElement>("[aria-label='分镜视频与生图比例']")?.value).toBe("9:16");
        expect(view.host.querySelector<HTMLSelectElement>("[aria-label='分镜视频分辨率']")?.value).toBe("1080p");
        expect(view.host.querySelector("[aria-label='分镜视频衔接']")).toBeNull();
        await click(view.host, "选择分镜视频模型");
        await choose(view.host, "分镜数量方式", "smart");
        await waitGeneration();
        expect(generationWrites).toHaveLength(0);
        expect(episodeWrites).toEqual([{ projectId: "p", episodeId: "e", input: { expectedRevision: 2, expectedEpisodeRevision: 8, settings: { ...episodeStyle.settings, models: { ...episodeStyle.settings.models, video: videoChoice("video-new") } } } }]);
        expect(confirmed).toHaveLength(0);
        await click(view.host, "确认并进入分镜");
        expect(episodeWrites).toHaveLength(2);
        expect(episodeWrites[1]).toMatchObject({
            projectId: "p",
            episodeId: "e",
            input: { expectedRevision: 3, expectedEpisodeRevision: 8, settings: { storyboard: { generationMode: "reference_video", directorTemplate: "", shotCountMode: "smart", targetShotCount: 0 } } },
        });
        expect(confirmed).toEqual([{ writes: 2, settings: episodeWrites[1].input.settings }]);
        expect(generationWrites).toHaveLength(0);
    } finally {
        await view.close();
    }
});

test("重编设置写入失败时不编排，成功后编排失败可直接重试", async () => {
    episodeWrites.length = 0;
    episodeWriteFailure = true;
    let attempts = 0;
    const episodeStyle: DramaEpisodeStyle = { projectId: "p", episodeId: "e", revision: 2, episodeRevision: 8, settings };
    const view = await mount(
        <WorkflowModeDialog
            open
            summary={summary}
            episodeStyle={episodeStyle}
            onCancel={() => undefined}
            onConfirm={() => {
                attempts++;
                if (attempts === 1) throw new Error("重编暂时失败");
            }}
        />,
    );
    try {
        await choose(view.host, "分镜数量方式", "fixed");
        await click(view.host, "确认并进入分镜");
        expect(view.host.textContent).toContain("本集配置写入失败");
        expect(attempts).toBe(0);
        episodeWriteFailure = false;
        await click(view.host, "确认并进入分镜");
        expect(view.host.textContent).toContain("重编暂时失败");
        expect(attempts).toBe(1);
        expect(episodeWrites).toHaveLength(2);
        await click(view.host, "确认并进入分镜");
        expect(attempts).toBe(2);
        expect(episodeWrites).toHaveLength(2);
    } finally {
        episodeWriteFailure = false;
        await view.close();
    }
});

test("已有智能参考镜头数以只读方式回显并随确认保留", async () => {
    const saved: DramaSettings[] = [];
    const value = { ...summary, production: { ...summary.production, settings: { ...settings, storyboard: { ...settings.storyboard, targetShotCount: 27 } } } };
    const view = await mount(<WorkflowModeDialog open summary={value} onCancel={() => undefined} onConfirm={(draft) => saved.push(draft)} />);
    try {
        expect(view.host.querySelector<HTMLSelectElement>("[aria-label='分镜数量方式']")!.value).toBe("smart");
        const reference = view.host.querySelector<HTMLInputElement>("[aria-label='参考镜头数']")!;
        expect(reference.disabled).toBe(true);
        expect(reference.value).toBe("27");
        await click(view.host, "确认并进入分镜");
        expect(saved[0].storyboard).toEqual(value.production.settings.storyboard);
    } finally {
        await view.close();
    }
});

test("智能分镜按原文拆镜，切到固定时才预填镜数", async () => {
    const saved: DramaSettings[] = [];
    const value = { ...summary, production: { ...summary.production, settings: { ...settings, episodeSeconds: 120 } } };
    const view = await mount(<WorkflowModeDialog open summary={value} onCancel={() => undefined} onConfirm={(draft) => saved.push(draft)} />);
    try {
        expect(view.host.querySelector("[aria-label='参考镜头数']")).toBeNull();
        expect(view.host.textContent).toContain("确定镜数与总时长");
        await choose(view.host, "分镜数量方式", "fixed");
        const target = view.host.querySelector<HTMLInputElement>("[aria-label='目标镜头数']")!;
        expect(target.disabled).toBe(false);
        expect(target.value).toBe("24");
        await choose(view.host, "分镜数量方式", "smart");
        expect(view.host.querySelector("[aria-label='参考镜头数']")).toBeNull();
        await click(view.host, "确认并进入分镜");
        expect(saved[0].storyboard).toMatchObject({ shotCountMode: "smart", targetShotCount: 0 });
    } finally {
        await view.close();
    }
});

test("通用分镜规则只在固定模式允许编辑镜头数", async () => {
    const Rules = () => {
        const [storyboard, setStoryboard] = useState<DramaSettings["storyboard"]>({ ...settings.storyboard, targetShotCount: 27 });
        return <StoryboardRules value={storyboard} episodeSeconds={120} onChange={setStoryboard} onEpisodeSecondsChange={() => undefined} />;
    };
    const view = await mount(<Rules />);
    try {
        const reference = view.host.querySelector<HTMLInputElement>("[aria-label='参考镜头数']")!;
        expect(view.host.querySelector("input[aria-label='分集与预算参考时长']")).not.toBeNull();
        expect(reference.disabled).toBe(true);
        await click(view.host, "智能");
        expect(reference.value).toBe("27");
        await click(view.host, "固定");
        expect(view.host.querySelector("input[aria-label='单集参考时长']")).not.toBeNull();
        expect(view.host.querySelector<HTMLInputElement>("[aria-label='目标镜头数']")!.disabled).toBe(false);
        await click(view.host, "智能");
        expect(view.host.querySelector("[aria-label='参考镜头数']")).toBeNull();
        expect(view.host.textContent).not.toContain("24 个镜头");
    } finally {
        await view.close();
    }
});

test("取消模式选择会先同步已改媒体配置，不确认模式或生成", async () => {
    generationWrites.length = 0;
    let cancels = 0;
    const saved: DramaSettings[] = [];
    const view = await mount(
        <WorkflowModeDialog
            open
            summary={summary}
            onCancel={() => {
                cancels++;
            }}
            onConfirm={(value) => {
                saved.push(value);
            }}
        />,
    );
    try {
        await choose(view.host, "分镜视频与生图比例", "9:16");
        await click(view.host, "取消");
        expect(generationWrites).toHaveLength(1);
        expect(generationWrites[0].generation?.aspectRatio).toBe("9:16");
        expect(cancels).toBe(1);
        expect(saved).toHaveLength(0);
    } finally {
        await view.close();
    }
});

test("模式窗口自动同步失败保留配置，可原位重试", async () => {
    generationWrites.length = 0;
    generationFailure = true;
    const view = await mount(<WorkflowModeDialog open summary={summary} onCancel={() => undefined} onConfirm={() => undefined} />);
    try {
        await choose(view.host, "分镜视频与生图比例", "9:16");
        await waitGeneration();
        expect(view.host.textContent).toContain("生成配置写入失败");
        expect(view.host.querySelector<HTMLSelectElement>("[aria-label='分镜视频与生图比例']")!.value).toBe("9:16");
        await waitGeneration();
        expect(generationWrites).toHaveLength(1);
        generationFailure = false;
        await click(view.host, "重新应用生成配置");
        expect(generationWrites).toHaveLength(2);
        expect(view.host.textContent).not.toContain("生成配置写入失败");
    } finally {
        generationFailure = false;
        await view.close();
    }
});

test("模式窗口配置回执晚于其他更新时不覆盖更新，关闭后可重进", async () => {
    generationWrites.length = 0;
    let finish!: () => void;
    generationHold = new Promise<void>((resolve) => {
        finish = resolve;
    });
    let cancels = 0;
    const content = (value: DramaSummary) => (
        <WorkflowModeDialog
            open
            summary={value}
            onCancel={() => {
                cancels++;
            }}
            onConfirm={() => undefined}
        />
    );
    const view = await mount(content(summary));
    try {
        await choose(view.host, "分镜视频与生图比例", "9:16");
        await waitGeneration();
        const newer = { ...summary, production: { ...summary.production, revision: 4 } };
        await view.render(content(newer));
        await act(async () => {
            finish();
            await settle();
        });
        expect(view.host.textContent).toContain("作品设置已有更新");
        await click(view.host, "取消");
        expect(cancels).toBe(1);
    } finally {
        finish();
        generationHold = undefined;
        await view.close();
    }
});
