import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Input, Select } from "antd";
import { Images, Plus, RefreshCw, X } from "lucide-react";

import { AppModal } from "@/components/ui/product/app-modal";
import { CanvasImagePreview } from "@/components/canvas/canvas-image-preview";
import { createClientUUID } from "@/lib/client-id";
import { dramaKeys } from "@/lib/drama/drama-query-keys";
import { dramaChoiceKey } from "@/lib/drama/model-choice";
import { getDrama, getDramaEpisodeStyle, type DramaCast, type DramaCastImageOptions } from "@/services/api/drama";
import {
    adoptDramaCastView,
    deleteDramaCastView,
    executeDramaCastView,
    listDramaCastViews,
    preflightDramaCastView,
    quoteDramaCastViewDraft,
    saveDramaCastView,
    type CastView,
    type CastViewConfig,
    type CastViewDirection,
} from "@/services/api/drama-cast-views";
import { ApiError } from "@/services/api/request";
import { useUserStore } from "@/stores/use-user-store";

import { DramaModelPicker, useDramaModelCatalog } from "../drama-model-picker";
import { MediaThumb } from "../drama-shared";
import { generationLabel } from "../workflow-generation";
import { useCastHistoryDrag, type CastHistoryImage } from "./cast-history-drag";
import { CastLibraryPicker } from "./cast-library-picker";
import { readCastImageOptions, resolveCastImageSpecifications } from "./cast-image-options";
import { clearCastViewPending, readCastViewPending, writeCastViewPending, type PendingCastView } from "./cast-views-state";
import { useDramaOperationScope } from "./use-drama-operation-scope";
import "./cast-views.css";

const DIRECTIONS: { value: CastViewDirection; label: string }[] = [
    { value: "front", label: "正面" },
    { value: "back", label: "背面" },
    { value: "left", label: "左侧" },
    { value: "right", label: "右侧" },
    { value: "top", label: "俯视" },
    { value: "detail", label: "局部" },
    { value: "custom", label: "自定义" },
];
const STATUS: Record<string, string> = { idle: "待生成", ready: "已就绪", stale: "设定已更新", queued: "排队中", running: "生成中", succeeded: "已完成", failed: "生成失败", cancelled: "已取消" };
type Props = { projectId: string; episodeId?: string; cast: DramaCast; disabled: boolean; onChanged: () => void; preview?: boolean };
type CastViewSubmission = { submitted: boolean; message?: string };
type CastViewActionSlots = { status: HTMLDivElement | null; secondary: HTMLDivElement | null; buttons: HTMLDivElement | null };
export type SelectedCastView = {
    title: string;
    status: string;
    resourceId?: string;
    error?: string;
    dropDisabled: boolean;
    onDrop: (source: CastHistoryImage) => void;
    renderSettings: (slots: CastViewActionSlots) => ReactNode;
    secondaryActions: ReactNode;
    history: ReactNode;
    preview: ReactNode;
};
type Workspace = {
    renderWorkspace: (selector: ReactNode, viewBusy: boolean, view?: SelectedCastView) => ReactNode;
    onDropOnMain: (source: CastHistoryImage) => void;
    mainDropDisabled: boolean;
    mainDropPending: boolean;
    onDirtyChange?: (dirty: boolean, busy: boolean) => void;
};

function castViewGenerating(row: CastView) {
    return row.status === "queued" || row.status === "running" || row.takes.some((take) => take.status === "queued" || take.status === "running");
}

function castViewTakeReady(take: CastView["takes"][number]) {
    return Boolean(take.resourceId) && ["ready", "succeeded"].includes(take.status);
}

export function CastViewWorkspace(props: Props & Workspace) {
    const userId = useUserStore((state) => state.user?.id || "");
    return <CastViewsSession key={`${userId}:${props.projectId}:${props.episodeId || ""}:${props.cast.id}`} {...props} userId={userId} onClose={() => undefined} workspace={props} />;
}

export function CastViews(props: Props) {
    const [open, setOpen] = useState(false);
    const userId = useUserStore((state) => state.user?.id || "");
    const query = useQuery({
        queryKey: ["drama-cast-views", userId, props.projectId, props.cast.id],
        queryFn: ({ signal }) => listDramaCastViews(props.projectId, props.cast.id, signal),
        enabled: Boolean(props.preview),
        refetchInterval: (value) => (props.preview && value.state.data?.views.some((row) => ["queued", "running"].includes(row.status)) ? 3000 : false),
    });
    return (
        <section className="drama-cast-views" aria-label="资产多视图">
            <Button type="text" icon={<Images className="size-4" />} disabled={props.disabled} onClick={() => setOpen(true)}>
                {props.preview ? "管理多视图" : "多视图"}
            </Button>
            {props.preview ? (
                <div className="drama-cast-view-strip">
                    {query.isPending ? (
                        <p role="status">正在读取独立视图…</p>
                    ) : query.isError ? (
                        <p role="alert">
                            独立视图读取失败。
                            <Button size="small" onClick={() => void query.refetch()}>
                                重试
                            </Button>
                        </p>
                    ) : !query.data?.views.length ? (
                        <p>暂无独立视图，可按需添加正面、侧面、背面或局部图。</p>
                    ) : (
                        query.data.views.map((row) => (
                            <article key={row.id}>
                                <div>{row.resourceId ? <MediaThumb resourceId={row.resourceId} alt={`${row.config.name}当前图片`} /> : <span>{STATUS[row.status] || "待生成"}</span>}</div>
                                <strong>{row.config.name}</strong>
                                <small>
                                    {DIRECTIONS.find((item) => item.value === row.config.direction)?.label} · {STATUS[row.status] || row.status}
                                </small>
                            </article>
                        ))
                    )}
                </div>
            ) : null}
            {open ? <CastViewsSession key={`${userId}:${props.projectId}:${props.episodeId || ""}:${props.cast.id}`} {...props} userId={userId} onClose={() => setOpen(false)} /> : null}
        </section>
    );
}

function CastViewsSession({ projectId, episodeId, cast, disabled, onChanged, onClose, userId, workspace }: Props & { userId: string; onClose: () => void; workspace?: Workspace }) {
    const { modal } = App.useApp();
    const queryClient = useQueryClient();
    const historyDrag = useCastHistoryDrag();
    const operation = useDramaOperationScope(projectId);
    const queryKey = ["drama-cast-views", userId, projectId, cast.id];
    const query = useQuery({
        queryKey,
        queryFn: ({ signal }) => listDramaCastViews(projectId, cast.id, signal),
        refetchInterval: (value) => (value.state.data?.views.some(castViewGenerating) ? 3000 : false),
    });
    const summary = useQuery({ queryKey: dramaKeys.summary(projectId), queryFn: ({ signal }) => getDrama(projectId, signal) });
    const [quoteEpoch, setQuoteEpoch] = useState(0);
    const [pending, setPending] = useState<PendingCastView>();
    const [loaded, setLoaded] = useState(false);
    const [loadError, setLoadError] = useState("");
    const [editor, setEditor] = useState<{ row?: CastView }>();
    const [busy, setBusy] = useState("");
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");
    const [selected, setSelected] = useState<string>();
    const [workspaceEditor, setWorkspaceEditor] = useState<{ row?: CastView; expectedRevision?: number; castRevision?: number }>();
    const [editorState, setEditorState] = useState({ dirty: false, busy: false });
    const [preview, setPreview] = useState<{ resourceId: string; label: string }>();
    const previewTrigger = useRef<HTMLButtonElement>(null);
    const locked = useRef(false);
    const revision = summary.data?.production.revision;
    const blocked = Boolean(disabled || busy || pending || !loaded || summary.isError || summary.isPending || query.isError || query.isPending);
    const selectedRow = query.data?.views.find((row) => row.id === selected);
    const stateChange = useRef(workspace?.onDirtyChange);
    stateChange.current = workspace?.onDirtyChange;
    useEffect(() => {
        if (preview) return;
        if (previewTrigger.current?.isConnected) previewTrigger.current.focus({ preventScroll: true });
        previewTrigger.current = null;
    }, [preview]);
    const openPreview = (trigger: HTMLButtonElement, resourceId: string, label: string) => {
        previewTrigger.current = trigger;
        setPreview({ resourceId, label });
    };
    useEffect(() => {
        if (workspace) stateChange.current?.(Boolean(selected && editorState.dirty), Boolean(busy) || Boolean(selected && editorState.busy));
    }, [Boolean(workspace), selected, editorState, busy]);
    useEffect(() => {
        if (workspace && selected && selected !== "new" && query.isSuccess && !selectedRow) {
            setSelected(undefined);
            setWorkspaceEditor(undefined);
            setQuoteEpoch((value) => value + 1);
            setNotice("所选独立视图已不存在，已返回主视觉");
            stateChange.current?.(false, false);
        }
    }, [workspace, selected, selectedRow, query.isSuccess]);
    useEffect(() => {
        if (!workspace || !selected || editorState.dirty || editorState.busy || busy || workspace.mainDropPending || revision === undefined) return;
        if (selected === "new") {
            if (!workspaceEditor || workspaceEditor.row !== undefined || workspaceEditor.expectedRevision !== revision || workspaceEditor.castRevision !== cast.revision) {
                setWorkspaceEditor({ expectedRevision: revision, castRevision: cast.revision });
            }
            return;
        }
        if (!selectedRow) return;
        if (workspaceEditor?.row?.revision !== selectedRow.revision || workspaceEditor.expectedRevision !== revision || workspaceEditor.castRevision !== cast.revision)
            setWorkspaceEditor({ row: selectedRow, expectedRevision: revision, castRevision: cast.revision });
    }, [workspace, selected, selectedRow, editorState.dirty, editorState.busy, busy, revision, cast.revision, workspaceEditor]);

    const load = async () => {
        const ticket = operation.capture();
        setLoadError("");
        try {
            const value = await readCastViewPending(userId, projectId, cast.id);
            if (operation.isCurrent(ticket)) {
                setPending(value);
                setLoaded(true);
            }
        } catch (reason) {
            if (operation.isCurrent(ticket)) setLoadError(reason instanceof Error ? reason.message : "读取提交记录失败");
        }
    };
    useEffect(() => {
        void load();
    }, []);
    const run = async (name: string, action: (ticket: ReturnType<typeof operation.capture>) => Promise<void>) => {
        if (locked.current) return;
        locked.current = true;
        const ticket = operation.capture();
        setBusy(name);
        setError("");
        try {
            await action(ticket);
        } catch (reason) {
            if (operation.isCurrent(ticket)) setError(reason instanceof Error ? reason.message : "操作失败");
        } finally {
            locked.current = false;
            if (operation.isCurrent(ticket)) setBusy("");
        }
    };
    const refresh = async (ticket: ReturnType<typeof operation.capture>, text?: string) => {
        if (!operation.isCurrent(ticket)) return;
        setQuoteEpoch((value) => value + 1);
        if (text) setNotice(text);
        onChanged();
        const refreshed = await Promise.all([query.refetch(), summary.refetch()]);
        if (operation.isCurrent(ticket) && refreshed.some((item) => item.isError)) setError("操作已完成，最新状态暂未刷新，请重新载入");
        return refreshed;
    };
    const execute = async (value: PendingCastView): Promise<CastViewSubmission> => {
        let result: CastViewSubmission = { submitted: false, message: "生成未提交，请重试" };
        await run("execute", async (ticket) => {
            await writeCastViewPending(userId, projectId, cast.id, value);
            if (!operation.isCurrent(ticket)) return;
            setPending(value);
            try {
                await executeDramaCastView(projectId, cast.id, value.viewId, value.action);
                result = { submitted: true };
                await clearCastViewPending(userId, projectId, cast.id);
                if (!operation.isCurrent(ticket)) return;
                setPending(undefined);
                await refresh(ticket, "视图生成已提交，进度将自动更新");
            } catch (reason) {
                const rejected = reason instanceof ApiError && [reason.status, reason.code].some((status) => status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429);
                result = { submitted: false, message: `${rejected ? "生成提交失败" : "生成提交结果待核对"}：${reason instanceof Error ? reason.message : "请求未完成"}` };
                if (rejected) {
                    await clearCastViewPending(userId, projectId, cast.id);
                    if (operation.isCurrent(ticket)) {
                        setPending(undefined);
                        setQuoteEpoch((value) => value + 1);
                    }
                }
                throw reason;
            }
        });
        return result;
    };
    const dropBlocked = blocked || editorState.dirty || editorState.busy || Boolean(editor) || revision === undefined;
    const viewDropBlocked = (row: CastView, source = historyDrag.source) => dropBlocked || (castViewGenerating(row) && source?.sourceViewId !== row.id);
    const adoptHistory = (row: CastView, source: CastHistoryImage) => {
        if (revision === undefined || viewDropBlocked(row, source)) return;
        if (source.sourceViewId === row.id && source.takeId === row.currentTakeId && row.status === "ready") return;
        void run(`adopt:${row.id}:${source.takeId}`, async (ticket) => {
            setNotice("");
            const sourceViewId = source.sourceViewId === row.id ? undefined : (source.sourceViewId ?? "");
            let updated: CastView;
            try {
                updated = await adoptDramaCastView(projectId, cast.id, row.id, {
                    expectedRevision: revision,
                    viewRevision: row.revision,
                    takeId: source.takeId,
                    ...(sourceViewId === undefined ? {} : { sourceViewId }),
                });
            } catch (reason) {
                if (operation.isCurrent(ticket) && reason instanceof ApiError && [reason.status, reason.code].includes(409)) {
                    await Promise.all([query.refetch(), summary.refetch()]);
                }
                throw reason;
            }
            if (!operation.isCurrent(ticket)) return;
            await queryClient.cancelQueries({ queryKey, exact: true });
            if (!operation.isCurrent(ticket)) return;
            queryClient.setQueryData<{ views: CastView[] }>(queryKey, (data) => data && { ...data, views: data.views.map((item) => (item.id === updated.id && item.revision <= updated.revision ? updated : item)) });
            await refresh(ticket, `已将图片设为「${row.config.name}」的当前版本`);
        });
    };
    const renderAdoption = (row: CastView, take: CastView["takes"][number]) => {
        if (!castViewTakeReady(take) || (take.current && row.status === "ready")) return null;
        const source = { takeId: take.id, sourceViewId: row.id };
        return (
            <Button
                size="small"
                className={workspace ? "ms-auto" : "justify-self-start"}
                aria-label={`选为当前版本（V${take.version}）`}
                disabled={viewDropBlocked(row, source)}
                loading={busy === `adopt:${row.id}:${take.id}`}
                onClick={() => adoptHistory(row, source)}
            >
                选为当前版本
            </Button>
        );
    };
    const renderHistory = (row: CastView) => (
        <div className="drama-cast-view-history">
            {row.takes.map((take) => (
                <div key={take.id}>
                    {take.resourceId ? (
                        <button
                            type="button"
                            className="drama-cast-view-history-preview"
                            aria-label={`放大查看${row.config.name}版本 ${take.version}`}
                            {...historyDrag.sourceProps({ takeId: take.id, sourceViewId: row.id }, dropBlocked || !castViewTakeReady(take))}
                            onClick={(event) => openPreview(event.currentTarget, take.resourceId, `${row.config.name}版本 ${take.version}`)}
                        >
                            <MediaThumb resourceId={take.resourceId} alt="" />
                        </button>
                    ) : null}
                    <span>
                        版本 {take.version} · {STATUS[take.status] || take.status}
                        {take.current ? " · 当前使用" : ""}
                    </span>
                    {take.error ? <p role="alert">{take.error}</p> : null}
                    {renderAdoption(row, take)}
                </div>
            ))}
        </div>
    );
    const renderWorkspaceHistory = (row: CastView) => (
        <ol className="drama-takes-list">
            {row.takes.map((take) => {
                const source = { takeId: take.id, sourceViewId: row.id };
                const ready = castViewTakeReady(take);
                const metadata = (
                    <>
                        <b>版本 {take.version}</b>
                        <span className="drama-take-source">{STATUS[take.status] || take.status}</span>
                        {take.current ? <em>当前使用</em> : null}
                    </>
                );
                const label = `放大查看${row.config.name}版本 ${take.version}`;
                return (
                    <li key={take.id} className={take.current ? "is-current" : undefined}>
                        {take.resourceId ? (
                            <button
                                type="button"
                                className="drama-take-preview"
                                aria-label={label}
                                aria-haspopup="dialog"
                                onClick={(event) => openPreview(event.currentTarget, take.resourceId, `${row.config.name}版本 ${take.version}`)}
                                {...historyDrag.sourceProps(source, dropBlocked || !ready)}
                            >
                                <span className="drama-take-thumb">
                                    <MediaThumb resourceId={take.resourceId} alt="" />
                                </span>
                                {metadata}
                            </button>
                        ) : (
                            metadata
                        )}
                        {take.error ? <p role="alert">{take.error}</p> : null}
                        {renderAdoption(row, take)}
                    </li>
                );
            })}
        </ol>
    );
    const imagePreview = preview && <CanvasImagePreview storageKey={`resource:${preview.resourceId}`} alt={preview.label} onClose={() => setPreview(undefined)} />;
    if (workspace) {
        const select = (id?: string, discard = false) => {
            if (disabled || busy || editorState.busy || id === selected) return;
            const apply = () => {
                setSelected(id);
                setQuoteEpoch((value) => value + 1);
                setError("");
                setPreview(undefined);
                setEditorState({ dirty: false, busy: false });
                setWorkspaceEditor(id ? { row: query.data?.views.find((row) => row.id === id), expectedRevision: revision, castRevision: cast.revision } : undefined);
                stateChange.current?.(false, false);
            };
            if (discard || !editorState.dirty) return apply();
            const ticket = operation.capture();
            modal.confirm({
                title: "放弃未保存的视图配置？",
                okText: "放弃并切换",
                cancelText: "继续编辑",
                onOk: () => {
                    if (operation.isCurrent(ticket)) apply();
                },
            });
        };
        const selector = (
            <section className="drama-cast-views" aria-label="选择主视觉或独立视图">
                <div className="drama-cast-view-strip" role="tablist" aria-label="主视觉与独立视图">
                    <button
                        type="button"
                        role="tab"
                        aria-label="选择主视觉"
                        aria-selected={!selected}
                        disabled={disabled || Boolean(busy) || editorState.busy}
                        onClick={() => select()}
                        {...historyDrag.targetProps(workspace.onDropOnMain, dropBlocked || workspace.mainDropDisabled)}
                    >
                        {cast.imageResourceId ? <MediaThumb resourceId={cast.imageResourceId} alt="主视觉" /> : <Images className="size-5" />}
                        <strong>主视觉</strong>
                    </button>
                    {(query.data?.views || []).map((row) => (
                        <button
                            type="button"
                            role="tab"
                            aria-label={`选择${row.config.name}独立视图`}
                            key={row.id}
                            aria-selected={selected === row.id}
                            disabled={disabled || Boolean(busy) || editorState.busy}
                            onClick={() => select(row.id)}
                            {...historyDrag.targetProps((source) => adoptHistory(row, source), viewDropBlocked(row))}
                        >
                            {row.resourceId ? <MediaThumb resourceId={row.resourceId} alt={row.config.name} /> : <Images className="size-5" />}
                            <strong>{row.config.name}</strong>
                            <small>{STATUS[row.status] || row.status}</small>
                        </button>
                    ))}
                    <button type="button" className="drama-cast-add-tile" disabled={blocked || editorState.busy || typeof cast.revision !== "number"} onClick={() => select("new")}>
                        <Plus className="size-5" aria-hidden />
                        <span>添加视图</span>
                    </button>
                </div>
                {query.isPending ? (
                    <p role="status">正在读取独立视图…</p>
                ) : query.isError ? (
                    <p role="alert">
                        独立视图读取失败。
                        <Button size="small" onClick={() => void query.refetch()}>
                            重试
                        </Button>
                    </p>
                ) : null}
                {summary.isError ? (
                    <p role="alert">
                        作品配置读取失败，请刷新状态后再操作独立视图。
                        <Button
                            size="small"
                            disabled={Boolean(busy)}
                            onClick={() =>
                                void run("refresh", async (ticket) => {
                                    await refresh(ticket);
                                })
                            }
                        >
                            刷新视图状态
                        </Button>
                    </p>
                ) : null}
                {error ? <p role="alert">{error}</p> : null}
                {notice ? <p role="status">{notice}</p> : null}
                {loadError ? (
                    <p role="alert">
                        {loadError}
                        <Button onClick={() => void load()}>重新读取提交记录</Button>
                    </p>
                ) : null}
                {pending ? (
                    <div role="status">
                        视图提交结果待确认，将复用原提交标识。
                        <Button disabled={Boolean(busy)} loading={busy === "execute"} onClick={() => void execute(pending)}>
                            确认提交结果
                        </Button>
                    </div>
                ) : null}
            </section>
        );
        if (!selected) return workspace.renderWorkspace(selector, Boolean(busy));
        const row = selectedRow;
        const active = Boolean(row && castViewGenerating(row));
        return workspace.renderWorkspace(selector, Boolean(busy) || editorState.busy, {
            title: row?.config.name || "新建独立视图",
            status: row ? STATUS[row.status] || row.status : "填写名称后自动保存",
            resourceId: row?.resourceId,
            error: row?.error,
            dropDisabled: !row || viewDropBlocked(row),
            onDrop: (source) => {
                if (row) adoptHistory(row, source);
            },
            renderSettings: (slots) => (
                <>
                    {workspaceEditor && revision !== undefined ? (
                        <CastViewEditor
                            key={`${selected}:${workspaceEditor.row?.revision || 0}:${workspaceEditor.expectedRevision ?? revision}:${workspaceEditor.castRevision ?? cast.revision}`}
                            projectId={projectId}
                            episodeId={episodeId}
                            cast={cast}
                            row={workspaceEditor.row}
                            expectedRevision={workspaceEditor.expectedRevision ?? revision}
                            slots={slots}
                            disabled={disabled || Boolean(busy) || active || Boolean(pending) || workspace.mainDropPending || summary.isError || query.isError}
                            onGenerate={execute}
                            onDirtyChange={(dirty, busy) => setEditorState((previous) => (previous.dirty === dirty && previous.busy === busy ? previous : { dirty, busy }))}
                            onClose={(discard) => select(undefined, discard)}
                            onSaved={async (saved, text) => {
                                await run("save", async (ticket) => {
                                    queryClient.setQueryData<{ views: CastView[] }>(queryKey, (previous) =>
                                        previous
                                            ? {
                                                  ...previous,
                                                  views: previous.views.some((item) => item.id === saved.id) ? previous.views.map((item) => (item.id === saved.id ? saved : item)) : [...previous.views, saved],
                                              }
                                            : { views: [saved] },
                                    );
                                    const refreshed = await refresh(ticket, text);
                                    if (!operation.isCurrent(ticket)) return;
                                    const nextRevision = refreshed && !refreshed[1]?.isError ? refreshed[1].data?.production.revision : undefined;
                                    setSelected(saved.id);
                                    setWorkspaceEditor({ row: saved, expectedRevision: nextRevision ?? revision, castRevision: cast.revision });
                                });
                            }}
                        />
                    ) : (
                        <p role="status">正在读取视图配置…</p>
                    )}
                    {editorState.dirty && row && (workspaceEditor?.row?.revision !== row.revision || workspaceEditor.expectedRevision !== revision || workspaceEditor.castRevision !== cast.revision) ? (
                        <p role="alert">已保存版本发生变化，当前草稿已保留。切换后重新载入再编辑，避免覆盖其他修改。</p>
                    ) : null}
                </>
            ),
            secondaryActions: row && (
                <Button
                    danger
                    disabled={blocked || editorState.dirty || editorState.busy || active}
                    onClick={() => {
                        const ticket = operation.capture();
                        modal.confirm({
                            title: `删除视图“${row.config.name}”？`,
                            content: "删除配置，资源与任务历史保留。",
                            okText: "删除视图",
                            cancelText: "取消",
                            onOk: () => {
                                if (!operation.isCurrent(ticket) || revision === undefined) return;
                                return run(`delete:${row.id}`, async (current) => {
                                    await deleteDramaCastView(projectId, cast.id, row.id, { expectedRevision: revision, viewRevision: row.revision });
                                    setSelected(undefined);
                                    setWorkspaceEditor(undefined);
                                    await refresh(current, "视图已删除");
                                });
                            },
                        });
                    }}
                >
                    删除视图
                </Button>
            ),
            history: row?.takes.length ? renderWorkspaceHistory(row) : <p role="status">暂无版本记录</p>,
            preview: imagePreview,
        });
    }
    return (
        <AppModal
            open
            centered
            width="min(920px, calc(100vw - 32px))"
            title={`${cast.lookName || cast.name} · 多视图`}
            footer={null}
            onCancel={onClose}
            closable={!busy && !editor}
            maskClosable={!busy && !editor}
            keyboard={!busy && !editor}
            rootClassName="drama-root"
        >
            <div className="drama-cast-views-body">
                <p aria-live="polite">{historyDrag.keyboardActive ? "按 Tab 选择目标，再按 Enter 确认" : "把历史图片拖到已创建的视图，设为当前版本。"}</p>
                <div className="drama-cast-views-actions">
                    <Button
                        icon={<Plus className="size-4" />}
                        disabled={blocked || typeof cast.revision !== "number"}
                        onClick={() => {
                            setQuoteEpoch((value) => value + 1);
                            setEditor({});
                        }}
                    >
                        新增视图
                    </Button>
                    <Button
                        icon={<RefreshCw className="size-4" />}
                        disabled={Boolean(busy)}
                        onClick={() =>
                            void run("refresh", async (ticket) => {
                                await refresh(ticket);
                            })
                        }
                    >
                        刷新
                    </Button>
                </div>
                {error ? <p role="alert">{error}</p> : null}
                {notice ? <p role="status">{notice}</p> : null}
                {loadError ? (
                    <p role="alert">
                        {loadError} <Button onClick={() => void load()}>重新读取提交记录</Button>
                    </p>
                ) : null}
                {pending ? (
                    <div role="status">
                        视图提交结果待确认，将复用原提交标识。
                        <Button disabled={Boolean(busy)} loading={busy === "execute"} onClick={() => void execute(pending)}>
                            确认提交结果
                        </Button>
                    </div>
                ) : null}
                {query.isPending || summary.isPending ? <p role="status">正在读取视图与当前配置…</p> : null}
                {query.isError || summary.isError ? <p role="alert">读取视图或作品配置失败，请刷新后再操作。</p> : null}
                {!query.isPending && !query.isError && !query.data?.views.length ? <p>还没有独立视图，点击“新增视图”填写名称并选择方向。</p> : null}
                <div className="drama-cast-views-grid">
                    {(query.data?.views || []).map((row) => {
                        const active = castViewGenerating(row);
                        const viewDropDisabled = viewDropBlocked(row);
                        return (
                            <article key={row.id} className="drama-cast-view-card">
                                <div
                                    className="drama-cast-view-image"
                                    aria-label={`${row.config.name}当前图片`}
                                    tabIndex={historyDrag.keyboardActive && !viewDropDisabled ? 0 : undefined}
                                    {...historyDrag.targetProps((source) => adoptHistory(row, source), viewDropDisabled)}
                                >
                                    {row.resourceId ? <MediaThumb resourceId={row.resourceId} alt="" /> : <span>{STATUS[row.status] || "待生成"}</span>}
                                </div>
                                <div className="drama-cast-views-actions">
                                    <strong>{row.config.name}</strong>
                                    <span>
                                        {DIRECTIONS.find((item) => item.value === row.config.direction)?.label} · {STATUS[row.status] || row.status}
                                    </span>
                                </div>
                                {row.error ? <p role="alert">{row.error}</p> : null}
                                <div className="drama-cast-views-actions">
                                    <Button
                                        size="small"
                                        disabled={blocked || active}
                                        onClick={() => {
                                            setQuoteEpoch((value) => value + 1);
                                            setEditor({ row });
                                        }}
                                    >
                                        编辑配置
                                    </Button>
                                    <CastViewGenerationButton
                                        projectId={projectId}
                                        episodeId={episodeId}
                                        cast={cast}
                                        row={row}
                                        revision={revision}
                                        epoch={quoteEpoch}
                                        blocked={blocked || active || Boolean(editor)}
                                        loading={busy === "execute"}
                                        onGenerate={execute}
                                        onVersionChange={() => void summary.refetch()}
                                    />
                                    <Button
                                        size="small"
                                        danger
                                        disabled={blocked || active}
                                        onClick={() => {
                                            const ticket = operation.capture();
                                            modal.confirm({
                                                title: `删除视图“${row.config.name}”？`,
                                                content: "删除视图配置，已生成的资源和任务历史会保留。",
                                                okText: "删除视图",
                                                cancelText: "取消",
                                                onOk: () => {
                                                    if (!operation.isCurrent(ticket) || revision === undefined) return;
                                                    return run(`delete:${row.id}`, async (current) => {
                                                        await deleteDramaCastView(projectId, cast.id, row.id, { expectedRevision: revision, viewRevision: row.revision });
                                                        await refresh(current, "视图已删除");
                                                    });
                                                },
                                            });
                                        }}
                                    >
                                        删除视图
                                    </Button>
                                </div>
                                <details>
                                    <summary>历史结果（{row.takes.length}）</summary>
                                    {renderHistory(row)}
                                </details>
                            </article>
                        );
                    })}
                </div>
                {editor && revision !== undefined ? (
                    <CastViewEditor
                        key={`${editor.row?.id || "new"}:${editor.row?.revision || 0}`}
                        projectId={projectId}
                        episodeId={episodeId}
                        cast={cast}
                        row={editor.row}
                        expectedRevision={revision}
                        disabled={blocked}
                        onGenerate={execute}
                        onClose={() => setEditor(undefined)}
                        onSaved={async (saved, text, keepOpen) => {
                            const ticket = operation.capture();
                            await refresh(ticket, text);
                            if (operation.isCurrent(ticket)) setEditor(keepOpen ? { row: saved } : undefined);
                        }}
                    />
                ) : null}
                {imagePreview}
            </div>
        </AppModal>
    );
}

function CastViewGenerationButton({
    projectId,
    episodeId,
    cast,
    row,
    revision,
    epoch,
    blocked,
    loading,
    onGenerate,
    onVersionChange,
}: {
    projectId: string;
    episodeId?: string;
    cast: DramaCast;
    row: CastView;
    revision?: number;
    epoch: number;
    blocked: boolean;
    loading: boolean;
    onGenerate: (value: PendingCastView) => Promise<CastViewSubmission>;
    onVersionChange: () => void;
}) {
    const userId = useUserStore((state) => state.user?.id || "");
    const enabled = !blocked && revision !== undefined;
    const quote = useQuery({
        queryKey: ["drama-cast-view-quote", userId, projectId, episodeId || "", cast.id, cast.revision, row.id, row.revision, revision, epoch],
        queryFn: () => preflightDramaCastView(projectId, cast.id, row.id, { viewRevision: row.revision, ...(episodeId ? { episodeId } : {}) }),
        enabled,
        retry: false,
        staleTime: 30_000,
        refetchInterval: enabled ? 60_000 : false,
    });
    const changed = useRef(onVersionChange);
    changed.current = onVersionChange;
    useEffect(() => {
        if (quote.data && quote.data.revision !== revision) changed.current();
    }, [quote.data, revision]);
    const preview = quote.data;
    const stale = Boolean(preview && (preview.revision !== revision || preview.viewRevision !== row.revision));
    const quoting = enabled && (quote.isPending || quote.isFetching);
    const ready = enabled && !quoting && !quote.isError && !stale && preview?.ready && preview.priced && Boolean(preview.confirmationToken);
    const reason = quote.isError ? "报价读取失败，请重新进入后再试" : stale ? "作品配置已更新，正在更新报价" : preview && !preview.ready ? preview.reason || "当前无法生成" : preview && !preview.priced ? "当前参数暂无有效报价" : "";
    return (
        <span className="drama-cast-view-generation">
            <Button
                size="small"
                type="primary"
                disabled={!ready}
                loading={loading || quoting}
                title={reason || undefined}
                onClick={() => {
                    if (!ready || !preview) return;
                    void onGenerate({
                        viewId: row.id,
                        action: { expectedRevision: preview.revision, viewRevision: preview.viewRevision, confirmationToken: preview.confirmationToken, clientOperationId: `cast-view:${createClientUUID()}`, ...(episodeId ? { episodeId } : {}) },
                    });
                }}
            >
                {generationLabel("生成图片", preview, quoting)}
            </Button>
            {reason ? <small role="status">{reason}</small> : null}
        </span>
    );
}

function CastViewEditor({
    projectId,
    episodeId,
    cast,
    row,
    expectedRevision,
    onClose,
    onSaved,
    onGenerate,
    slots,
    disabled,
    onDirtyChange,
}: {
    projectId: string;
    episodeId?: string;
    cast: DramaCast;
    row?: CastView;
    expectedRevision: number;
    onClose: (discard?: boolean) => void;
    onSaved: (saved: CastView, text?: string, keepOpen?: boolean) => Promise<void>;
    onGenerate: (value: PendingCastView) => Promise<CastViewSubmission>;
    slots?: CastViewActionSlots;
    disabled?: boolean;
    onDirtyChange?: (dirty: boolean, busy: boolean) => void;
}) {
    const userId = useUserStore((state) => state.user?.id || "");
    const operation = useDramaOperationScope(projectId);
    const [draft, setDraft] = useState<CastViewConfig>(() => (row ? structuredClone(row.config) : { name: "", direction: "front", prompt: "", imageOptions: { model: {}, ratio: "", resolution: "" } }));
    const initial = useRef(JSON.stringify(draft));
    const baseVersions = useRef({ expectedRevision, expectedCastRevision: cast.revision, viewRevision: row?.revision || 0 });
    const [saving, setSaving] = useState(false);
    const [quotableDraft, setQuotableDraft] = useState(draft);
    const [error, setError] = useState("");
    const [picker, setPicker] = useState<"subjectReferenceIds" | "styleReferenceIds">();
    const locked = useRef(false);
    const attempted = useRef("");
    const stateChange = useRef(onDirtyChange);
    stateChange.current = onDirtyChange;
    const dirty = initial.current !== JSON.stringify(draft);
    if (!dirty && !saving && !locked.current) {
        baseVersions.current = { expectedRevision, expectedCastRevision: cast.revision, viewRevision: row?.revision || 0 };
    }
    const canAutoSave = Boolean(draft.name.trim() && (draft.direction !== "custom" || draft.prompt.trim()) && typeof cast.revision === "number");
    useEffect(() => {
        stateChange.current?.(dirty && (!canAutoSave || Boolean(error)), saving || (dirty && canAutoSave && !error));
    }, [dirty, saving, error, canAutoSave]);
    useEffect(() => () => stateChange.current?.(false, false), []);
    const catalog = useDramaModelCatalog();
    let inherited: DramaCastImageOptions | undefined;
    try {
        inherited = readCastImageOptions(cast.imageOptionsJson);
    } catch {
        /* The server refuses invalid inherited configuration on save. */
    }
    const summary = useQuery({ queryKey: dramaKeys.summary(projectId), queryFn: ({ signal }) => getDrama(projectId, signal) });
    const episodeSettings = useQuery({
        queryKey: ["drama-episode-style", userId, projectId, episodeId, summary.data?.production.revision || 0],
        queryFn: ({ signal }) => getDramaEpisodeStyle(projectId, episodeId!, signal),
        enabled: Boolean(episodeId && summary.data),
    });
    const contextBlocked = Boolean(summary.isPending || summary.isError || (episodeId && (!episodeSettings.data || episodeSettings.isError)));
    const draftKey = JSON.stringify(draft);
    const validDraft = canAutoSave;
    const quoteEnabled = !disabled && !saving && !contextBlocked && validDraft && JSON.stringify(quotableDraft) === draftKey;
    const quote = useQuery({
        queryKey: ["drama-cast-view-editor-quote", userId, projectId, episodeId || "", cast.id, baseVersions.current, row?.id || "new", draftKey, summary.data?.production.revision],
        queryFn: () =>
            dirty || !row
                ? quoteDramaCastViewDraft(projectId, cast.id, row?.id, { ...baseVersions.current, expectedCastRevision: baseVersions.current.expectedCastRevision!, config: draft, ...(episodeId ? { episodeId } : {}) })
                : preflightDramaCastView(projectId, cast.id, row.id, { expectedRevision: expectedRevision, viewRevision: row.revision, ...(episodeId ? { episodeId } : {}) }),
        enabled: quoteEnabled,
        retry: false,
        staleTime: 30_000,
        refetchInterval: quoteEnabled ? 60_000 : false,
    });
    useEffect(() => {
        const timer = setTimeout(() => setQuotableDraft(draft), 250);
        return () => clearTimeout(timer);
    }, [draft]);
    const quotePending = validDraft && !disabled && !saving && !contextBlocked && (!quoteEnabled || quote.isPending || quote.isFetching);
    const quoteVersionStale = Boolean(quote.data && (quote.data.revision !== baseVersions.current.expectedRevision || quote.data.viewRevision !== baseVersions.current.viewRevision));
    const quoteReady = !dirty && quoteEnabled && !quote.isFetching && !quote.isError && quote.data?.ready && quote.data.priced && !quoteVersionStale;
    const quoteReason = !validDraft
        ? "请先填写视图名称及必需的说明"
        : quote.isError
          ? "报价读取失败，请重新进入后再试"
          : quoteVersionStale
            ? "版本已有更新，请刷新或重新打开后再生成"
            : quote.data && (!quote.data.ready || !quote.data.priced)
              ? quote.data.reason || "当前参数暂无有效报价"
              : "";
    const settings = episodeId ? episodeSettings.data?.settings : summary.data?.production.settings;
    const { effectiveModel, inheritedRatio, inheritedResolution, defaultResolution, ratios, resolutions } = resolveCastImageSpecifications(
        cast.kind,
        { ...draft.imageOptions, model: dramaChoiceKey(draft.imageOptions.model) ? draft.imageOptions.model : (inherited?.model ?? {}) },
        settings,
        catalog.data?.options.image,
    );
    const fallbackRatio = inherited?.ratio || inheritedRatio;
    const fallbackResolution = inherited?.resolution || defaultResolution;
    const fallbackScope = episodeId ? "本集" : "作品";
    const ratioScope = inherited?.ratio ? "沿用本资产" : cast.kind === "character" ? `沿用${fallbackScope}` : "默认画幅";
    const ratioLabel = fallbackRatio ? `${fallbackRatio} · ${ratioScope}` : "沿用本资产画幅";
    const resolutionScope = inherited?.resolution ? "本资产" : inheritedResolution ? fallbackScope : "模型默认";
    const resolutionSource = resolutionScope === "模型默认" ? resolutionScope : `沿用${resolutionScope}`;
    const resolutionLabel = fallbackResolution ? `${fallbackResolution.toUpperCase()} · ${resolutionSource}` : "沿用本资产分辨率";
    const patch = (value: Partial<CastViewConfig>) => {
        if (!locked.current) setDraft((current) => ({ ...current, ...value }));
    };
    const patchOptions = (value: Partial<CastViewConfig["imageOptions"]>) => {
        if (!locked.current) setDraft((current) => ({ ...current, imageOptions: { ...current.imageOptions, ...value } }));
    };
    const close = () => {
        if (locked.current) return;
        if (initial.current === JSON.stringify(draft)) return onClose();
        if (!validDraft || error) return onClose(true);
        void save().then((saved) => {
            if (saved) onClose();
        });
    };
    const save = async () => {
        if (disabled || contextBlocked || locked.current || typeof baseVersions.current.expectedCastRevision !== "number") return false;
        locked.current = true;
        setSaving(true);
        setError("");
        const ticket = operation.capture();
        try {
            const saved = await saveDramaCastView(projectId, cast.id, row?.id, { ...baseVersions.current, expectedCastRevision: baseVersions.current.expectedCastRevision, config: draft, ...(episodeId ? { episodeId } : {}) });
            if (operation.isCurrent(ticket)) {
                initial.current = JSON.stringify(draft);
                await onSaved(saved, undefined, true);
                return true;
            }
        } catch (reason) {
            if (operation.isCurrent(ticket)) setError(reason instanceof Error ? reason.message : "保存视图失败");
        } finally {
            locked.current = false;
            if (operation.isCurrent(ticket)) setSaving(false);
        }
        return false;
    };
    useEffect(() => {
        if (!dirty || !validDraft || disabled || contextBlocked || saving || attempted.current === draftKey) return;
        const timer = setTimeout(() => {
            attempted.current = draftKey;
            void save();
        }, 350);
        return () => clearTimeout(timer);
    }, [dirty, validDraft, disabled, contextBlocked, saving, draftKey]);
    const generate = async () => {
        if (!quoteReady || !quote.data || locked.current || disabled) return;
        const displayed = quote.data;
        const ticket = operation.capture();
        locked.current = true;
        setSaving(true);
        setError("");
        let saved: CastView | undefined;
        try {
            let preview = displayed;
            let viewId = row?.id;
            if (dirty || !row) {
                saved = await saveDramaCastView(projectId, cast.id, row?.id, { ...baseVersions.current, expectedCastRevision: baseVersions.current.expectedCastRevision!, config: draft, ...(episodeId ? { episodeId } : {}) });
                if (!operation.isCurrent(ticket)) return;
                initial.current = draftKey;
                viewId = saved.id;
                preview = await preflightDramaCastView(projectId, cast.id, saved.id, { viewRevision: saved.revision, ...(episodeId ? { episodeId } : {}) });
                if (!operation.isCurrent(ticket)) return;
                if (!preview.ready || !preview.priced || preview.amountMicrocredits !== displayed.amountMicrocredits || !displayed.scopeHash || preview.scopeHash !== displayed.scopeHash) {
                    await onSaved(saved, preview.reason || "报价或生成配置已更新，请核对更新后的按钮后再次生成", true);
                    return;
                }
            }
            if (!viewId || !preview.confirmationToken || !operation.isCurrent(ticket)) return;
            const submission = await onGenerate({
                viewId,
                action: { expectedRevision: preview.revision, viewRevision: preview.viewRevision, confirmationToken: preview.confirmationToken, clientOperationId: `cast-view:${createClientUUID()}`, ...(episodeId ? { episodeId } : {}) },
            });
            if (saved && operation.isCurrent(ticket)) await onSaved(saved, submission.submitted ? "视图配置已保存，生成已提交" : `视图配置已保存；${submission.message || "生成未提交"}`, !submission.submitted);
            else if (!submission.submitted && operation.isCurrent(ticket)) setError(submission.message || "生成未提交，请重试");
        } catch (reason) {
            if (!operation.isCurrent(ticket)) return;
            const text = reason instanceof Error ? reason.message : "生成提交失败";
            if (saved) await onSaved(saved, `视图配置已保存，${text}`, true);
            else {
                const rejected = reason instanceof ApiError && [reason.status, reason.code].some((status) => status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429);
                setError(`${rejected ? "生成提交失败" : "生成提交结果待核对"}：${text}`);
            }
        } finally {
            locked.current = false;
            if (operation.isCurrent(ticket)) setSaving(false);
        }
    };
    const preventActions = saving || disabled || contextBlocked;
    const status = (
        <>
            {contextBlocked ? <p role={summary.isError || episodeSettings.isError ? "alert" : "status"}>{summary.isError || episodeSettings.isError ? "制作配置读取失败，请重新进入后再操作。" : "正在读取制作配置…"}</p> : null}
            {error ? <p role="alert">{error}</p> : null}
            {!contextBlocked && quoteReason ? <p role="status">{quoteReason}</p> : null}
        </>
    );
    const secondary = (
        <>
            {(!slots || (dirty && (!validDraft || error))) && (
                <Button disabled={saving} onClick={close}>
                    {dirty && (!validDraft || error) ? "放弃修改并关闭" : "关闭"}
                </Button>
            )}
            {error && dirty && validDraft ? (
                <Button disabled={preventActions} loading={saving} onClick={() => void save()}>
                    重试保存
                </Button>
            ) : null}
        </>
    );
    const generateButton = (
        <Button className="drama-editor-generate" type="primary" icon={slots ? <RefreshCw className="size-4" /> : undefined} loading={saving || quotePending} disabled={!quoteReady} onClick={() => void generate()}>
            {generationLabel("生成图片", quote.data, quotePending)}
        </Button>
    );
    return (
        <CastViewEditorShell inline={Boolean(slots)} title={row ? "编辑视图配置" : "新增独立视图"} onClose={close} saving={saving}>
            <fieldset className={slots ? "drama-cast-view-form drama-cast-image-options drama-cast-image-options-body" : "drama-cast-view-form"} disabled={preventActions} inert={preventActions}>
                <div className="drama-cast-view-identity">
                    <label>
                        <span>视图名称</span>
                        <Input aria-label="视图名称" value={draft.name} maxLength={60} onChange={(event) => patch({ name: event.target.value })} />
                    </label>
                    <label>
                        <span>方向</span>
                        <Select aria-label="视图方向" value={draft.direction} options={DIRECTIONS} onChange={(direction) => patch({ direction })} />
                    </label>
                </div>
                <label>
                    <span>图片模型</span>
                    <DramaModelPicker capability="image" value={effectiveModel} showPrice={false} onChange={(value) => patchOptions({ model: value, ratio: "", resolution: "" })} />
                </label>
                <Button size="small" disabled={!dramaChoiceKey(draft.imageOptions.model)} onClick={() => patchOptions({ model: {}, ratio: "", resolution: "" })}>
                    沿用本资产模型
                </Button>
                <div className={slots ? "drama-cast-image-options-grid" : "drama-cast-view-parameters"}>
                    <label>
                        <span>画幅</span>
                        <Select
                            aria-label="视图画幅"
                            value={draft.imageOptions.ratio}
                            labelRender={() => draft.imageOptions.ratio || fallbackRatio || "未配置"}
                            options={[{ value: "", label: ratioLabel }, ...ratios.map((value) => ({ value, label: value }))]}
                            onChange={(ratio) => patchOptions({ ratio })}
                        />
                        {!draft.imageOptions.ratio && fallbackRatio ? <small>{ratioScope}</small> : null}
                    </label>
                    <label>
                        <span>分辨率</span>
                        <Select
                            aria-label="视图分辨率"
                            value={draft.imageOptions.resolution}
                            labelRender={() => (draft.imageOptions.resolution || fallbackResolution)?.toUpperCase() || "未提供"}
                            options={[{ value: "", label: resolutionLabel }, ...resolutions.map((value) => ({ value, label: value.toUpperCase() }))]}
                            onChange={(resolution) => patchOptions({ resolution })}
                        />
                        {!draft.imageOptions.resolution && fallbackResolution ? <small>{resolutionSource}</small> : null}
                    </label>
                </div>
                {(["subjectReferenceIds", "styleReferenceIds"] as const).map((key) => {
                    const own = draft.imageOptions[key];
                    const refs = own ?? inherited?.[key] ?? [];
                    const label = key === "subjectReferenceIds" ? "主体" : "风格";
                    return (
                        <section key={key}>
                            <div className="drama-cast-views-actions">
                                <strong>{label}参考</strong>
                                <Select
                                    aria-label={`${label}参考来源`}
                                    value={own == null ? "inherit" : "custom"}
                                    options={[
                                        { value: "inherit", label: "沿用本资产参考" },
                                        { value: "custom", label: "单独设置" },
                                    ]}
                                    onChange={(value) => patchOptions({ [key]: value === "inherit" ? undefined : [...refs] })}
                                />
                            </div>
                            <div className="drama-cast-view-references">
                                {refs.map((id, index) => (
                                    <div key={id}>
                                        <MediaThumb resourceId={id} alt={`${label}参考${index + 1}`} />
                                        {own != null ? <Button size="small" type="text" icon={<X className="size-3" />} aria-label={`移除${label}参考${index + 1}`} onClick={() => patchOptions({ [key]: own.filter((item) => item !== id) })} /> : null}
                                    </div>
                                ))}
                                <Button size="small" onClick={() => setPicker(key)}>
                                    从资产库添加{label}参考
                                </Button>
                                {own != null ? (
                                    <Button size="small" onClick={() => patchOptions({ [key]: [] })}>
                                        清空{label}参考
                                    </Button>
                                ) : null}
                            </div>
                        </section>
                    );
                })}
                <label>
                    <span>补充提示词</span>
                    <Input.TextArea aria-label="视图补充提示词" value={draft.prompt} rows={3} maxLength={12000} onChange={(event) => patch({ prompt: event.target.value })} />
                </label>
            </fieldset>
            {slots ? (
                <>
                    {slots.status && createPortal(status, slots.status)}
                    {slots.secondary && createPortal(secondary, slots.secondary)}
                    {slots.buttons && createPortal(generateButton, slots.buttons)}
                </>
            ) : (
                <>
                    {status}
                    <div className="drama-cast-views-actions">
                        {secondary}
                        {generateButton}
                    </div>
                </>
            )}
            {picker ? (
                <CastLibraryPicker
                    open
                    projectId={projectId}
                    cast={cast}
                    referenceGroup={picker === "subjectReferenceIds" ? "主体" : "风格"}
                    onClose={() => setPicker(undefined)}
                    onPick={async (id) => {
                        if (locked.current) throw new Error("正在保存，请稍后再选择");
                        const ticket = operation.capture();
                        if (!operation.isCurrent(ticket)) throw new Error("会话已变化，请重新选择");
                        const refs = draft.imageOptions[picker] ?? inherited?.[picker] ?? [];
                        if (refs.includes(id)) throw new Error("图片已在此参考组中");
                        patchOptions({ [picker]: [...refs, id] });
                    }}
                />
            ) : null}
        </CastViewEditorShell>
    );
}

function CastViewEditorShell({ inline, title, onClose, saving, children }: { inline?: boolean; title: string; onClose: () => void; saving: boolean; children: ReactNode }) {
    if (inline) return <>{children}</>;
    return (
        <AppModal open centered title={title} onCancel={onClose} footer={null} width="min(620px, calc(100vw - 32px))" closable={!saving} maskClosable={!saving} keyboard={!saving} rootClassName="drama-root">
            {children}
        </AppModal>
    );
}
