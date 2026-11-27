import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Input } from "antd";
import { Clapperboard, Minus, Pencil, Play, Plus, RefreshCw } from "lucide-react";

import { AppModal } from "@/components/ui/product/app-modal";
import { dramaKeys } from "@/lib/drama/drama-query-keys";
import { deleteDramaShot, insertDramaShot, updateDramaShot, type DramaCast, type DramaEpisodeDetail, type DramaSegment, type DramaShot, type DramaSummary } from "@/services/api/drama";
import { getDramaShotMedia, type DramaShotMedia } from "@/services/api/drama-shot-media";
import { useUserStore } from "@/stores/use-user-store";

import { MediaThumb, useResourceMediaUrl } from "./drama-shared";
import { SegmentStatus, SegmentVideo, secondsLabel, segmentState } from "./studio/segment-parts";
import { useDramaOperationScope } from "./studio/use-drama-operation-scope";
import { WorkflowSceneSplits } from "./workflow-scene-splits";
import { WorkflowStoryboardDialog } from "./workflow-storyboard-dialog";
import "./workflow-storyboard-page.css";

type Props = {
    summary: DramaSummary;
    detail: DramaEpisodeDetail;
    castById: Map<string, DramaCast>;
    status: string;
    videoAllowed: boolean;
    segmentIndex?: number;
    onSegmentChange?: (index: number) => void;
    onOpenSegment: (index: number) => void;
    onWriteSegmentPrompt: (segment: DramaSegment) => void;
    selectedSegmentIds: ReadonlySet<string>;
    onSelectSegments: (ids: string[], checked: boolean) => void;
    onChanged: () => void | Promise<void>;
    onOpenShot: (shot: DramaShot, kind?: "image" | "video" | "audio") => void;
    onEditShot: (shot: DramaShot) => void;
    onOpenCast: (id: string) => void;
    navigationVersion?: number;
    shotEditingUnavailable?: boolean;
};

const MEDIA_STATE: Record<string, string> = { idle: "待生成", ready: "已就绪", succeeded: "已就绪", queued: "排队中", running: "生成中", failed: "生成失败", cancelled: "已取消", stale: "待更新" };

export function WorkflowStoryboardPage({
    summary,
    detail,
    castById,
    status,
    videoAllowed,
    segmentIndex,
    onSegmentChange,
    onOpenSegment,
    onWriteSegmentPrompt,
    selectedSegmentIds,
    onSelectSegments,
    onChanged,
    onOpenShot,
    onEditShot,
    onOpenCast,
    navigationVersion,
    shotEditingUnavailable = false,
}: Props) {
    const { message, modal } = App.useApp();
    const operation = useDramaOperationScope(summary.project.id);
    const queryClient = useQueryClient();
    const segments = detail.segments.toSorted((left, right) => left.index - right.index);
    const phase = "prompt" as const;
    const visibleSegments = segments.filter((item) => status === "all" || segmentState(item, phase).tone === status);
    const [selectedSegmentId, setSelectedSegmentId] = useState("");
    const [collapsed, setCollapsed] = useState(false);
    const [board, setBoard] = useState<{ projectId: string; episodeId: string; shots: DramaShot[]; title: string }>();
    const boardOpen = Boolean(board && board.projectId === summary.project.id && board.episodeId === detail.episode.id);
    const [previewSegmentId, setPreviewSegmentId] = useState<string>();
    const [nameEdit, setNameEdit] = useState<{ shot: DramaShot; draft: string; revision: number; ticket: ReturnType<typeof operation.capture> }>();
    const mode = summary.production.settings.storyboard.generationMode || "reference_video";
    const boardLabel = mode === "grid_image" ? "生成宫格图" : "生成故事板";
    const defaultKind = mode === "grid_image" || mode === "storyboard" ? "image" : "video";
    const segment = visibleSegments.find((item) => (segmentIndex === undefined ? item.id === selectedSegmentId : item.index === segmentIndex)) || visibleSegments[0];
    const storyOf = (shot?: DramaShot) => (shot?.storyIndex && shot.storyIndex > 0 ? shot.storyIndex : undefined);
    const shotsBySegment = Map.groupBy(detail.shots, (shot) => shot.segmentIndex);
    const shots = segment ? shotsBySegment.get(segment.index) || [] : [];
    const storyIndex = storyOf(shots[0]);
    const selectSegment = (item: DramaSegment) => {
        setSelectedSegmentId(item.id);
        onSegmentChange?.(item.index);
        setCollapsed(false);
        setPreviewSegmentId(undefined);
    };
    const activeSegment = useRef(segment?.id);
    activeSegment.current = segment?.id;
    const activeNavigationVersion = useRef(navigationVersion);
    activeNavigationVersion.current = navigationVersion;
    const editorIntent = useRef(0);
    const shotEditLock = useRef(false);
    const openSegmentEditor = (index: number) => {
        editorIntent.current += 1;
        onOpenSegment(index);
    };
    const finishShotEdit = async (ticket: ReturnType<typeof operation.capture>, afterRefresh?: () => void) => {
        try {
            if (!operation.isCurrent(ticket)) return;
            await onChanged();
            if (operation.isCurrent(ticket)) afterRefresh?.();
        } catch {
            if (operation.isCurrent(ticket)) message.error("刷新镜头列表失败，请刷新制作进度");
        } finally {
            shotEditLock.current = false;
        }
    };
    const insert = useMutation({
        mutationFn: ({ anchor, ticket }: { anchor: DramaShot; ticket: ReturnType<typeof operation.capture>; segmentId: string; navigationVersion?: number; editorIntent: number }) => {
            if (!operation.isCurrent(ticket)) throw new Error("作品或账号已切换，请重新操作");
            return insertDramaShot(summary.project.id, anchor.id, "after");
        },
        onError: (error, { ticket }) => {
            if (operation.isCurrent(ticket)) message.error(error instanceof Error ? error.message : "新增镜头失败");
        },
        onSettled: (result, _, target) => {
            const segmentStillSelected = activeSegment.current === target.segmentId;
            return finishShotEdit(target.ticket, () => {
                if (!result || !segmentStillSelected || activeNavigationVersion.current !== target.navigationVersion || editorIntent.current !== target.editorIntent) return;
                const { shot } = result;
                const episode = queryClient.getQueryState<DramaEpisodeDetail>(dramaKeys.episode(shot.projectId, shot.episodeId));
                if (episode?.status === "error") return;
                const refreshedShot = episode?.data ? episode.data.shots.find((item) => item.id === shot.id) : shot;
                if (refreshedShot) onEditShot(refreshedShot);
            });
        },
    });
    const remove = useMutation({
        mutationFn: ({ shot, ticket }: { shot: DramaShot; ticket: ReturnType<typeof operation.capture> }) => {
            if (!operation.isCurrent(ticket)) throw new Error("作品或账号已切换，请重新操作");
            return deleteDramaShot(shot.projectId, shot.id);
        },
        onError: (error, { ticket }) => {
            if (operation.isCurrent(ticket)) message.error(error instanceof Error ? error.message : "删除镜头失败");
        },
        onSettled: (_, __, { ticket }) => finishShotEdit(ticket),
    });
    const rename = useMutation({
        mutationFn: ({ shot, name, revision, ticket }: { shot: DramaShot; name: string; revision: number; ticket: ReturnType<typeof operation.capture> }) => {
            if (!operation.isCurrent(ticket)) throw new Error("作品或账号已切换，请重新操作");
            return updateDramaShot(shot.projectId, shot.id, { name, expectedRevision: revision });
        },
        onSuccess: ({ shot }, { ticket }) => {
            if (!operation.isCurrent(ticket)) return;
            queryClient.setQueryData<DramaEpisodeDetail>(dramaKeys.episode(shot.projectId, shot.episodeId), (current) =>
                current ? { ...current, shots: current.shots.map((item) => (item.id === shot.id ? { ...item, name: shot.name } : item)) } : current,
            );
            setNameEdit(undefined);
            onChanged();
        },
        onError: (error, { ticket }) => {
            if (operation.isCurrent(ticket)) message.error(error instanceof Error ? error.message : "分镜名称保存失败");
        },
    });
    const editedName = nameEdit?.draft.trim() || "";
    const nameTooLong = Array.from(editedName).length > 120;
    const renameStale = Boolean(nameEdit && (nameEdit.revision !== summary.production.revision || !operation.isCurrent(nameEdit.ticket) || !detail.shots.some((shot) => shot.id === nameEdit.shot.id && (shot.name || "") === (nameEdit.shot.name || ""))));
    const saveName = () => {
        if (!nameEdit || rename.isPending || renameStale || nameTooLong || editedName === (nameEdit.shot.name || "")) return;
        rename.mutate({ shot: nameEdit.shot, name: editedName, revision: nameEdit.revision, ticket: nameEdit.ticket });
    };

    if (!segments.length) return <p role="status">本集暂无剧情段，请先完成剧本与分镜。</p>;
    const writing = segment?.promptStatus === "queued" || segment?.promptStatus === "running";
    const editingShots = insert.isPending || remove.isPending;
    const shotActionsDisabled = editingShots || shotEditingUnavailable;
    const currentBusy = editingShots || writing;
    const insertAfter = (anchor?: DramaShot) => {
        if (!segment || !anchor || shotEditLock.current || shotActionsDisabled) return;
        shotEditLock.current = true;
        insert.mutate({ anchor, ticket: operation.capture(), segmentId: segment.id, navigationVersion, editorIntent: editorIntent.current });
    };
    const confirmDelete = (shot: DramaShot) => {
        if (!segment || shots.length <= 1 || shotEditLock.current || shotActionsDisabled) return;
        const ticket = operation.capture();
        modal.confirm({
            title: "删除镜头",
            content: `确定删除「${shot.name || `分镜 ${shot.position + 1}`}」？本段视频提示词与视频会标记过期。`,
            okText: "删除",
            okButtonProps: { danger: true },
            cancelText: "取消",
            centered: true,
            onOk: async () => {
                if (shotEditLock.current || activeSegment.current !== segment.id || activeNavigationVersion.current !== navigationVersion || !operation.isCurrent(ticket)) return;
                if (queryClient.getQueryState(dramaKeys.episode(shot.projectId, shot.episodeId))?.status === "error") return;
                shotEditLock.current = true;
                // 回包失败后也要重新从刷新过的列表选择镜头。
                await remove.mutateAsync({ shot, ticket }).catch(() => undefined);
            },
        });
    };
    return (
        <div className="drama-storyboard-page">
            <nav className="drama-storyboard-segments thin-scrollbar" aria-label={`第 ${detail.episode.number} 集段列表`}>
                <header>
                    <strong>共 {segments.length} 段</strong>
                    <span>{detail.shots.length} 镜</span>
                </header>
                <label className="drama-storyboard-segment-select-all">
                    <input
                        type="checkbox"
                        aria-label={`选择第 ${detail.episode.number} 集筛选出的 ${visibleSegments.length} 段`}
                        checked={Boolean(visibleSegments.length && visibleSegments.every((item) => selectedSegmentIds.has(item.id)))}
                        disabled={!visibleSegments.length}
                        onChange={(event) =>
                            onSelectSegments(
                                visibleSegments.map((item) => item.id),
                                event.target.checked,
                            )
                        }
                    />
                    选择当前列表
                </label>
                {visibleSegments.map((item) => {
                    const itemShots = shotsBySegment.get(item.index) || [];
                    const itemStory = storyOf(itemShots[0]);
                    const labelNumber = itemStory || item.index + 1;
                    const title = itemShots[0]?.storyTitle || item.title;
                    return (
                        <div key={item.id} className="drama-storyboard-segment-row" data-selected={item.id === segment?.id}>
                            <input type="checkbox" aria-label={`选择第 ${detail.episode.number} 集第 ${labelNumber} 段`} checked={selectedSegmentIds.has(item.id)} onChange={(event) => onSelectSegments([item.id], event.target.checked)} />
                            <button type="button" aria-pressed={item.id === segment?.id} aria-label={`查看第 ${labelNumber} 段${title ? `：${title}` : ""}`} disabled={editingShots || boardOpen} onClick={() => selectSegment(item)}>
                                <span>
                                    <strong>
                                        第 {labelNumber} 段{title ? ` · ${title}` : ""}
                                    </strong>
                                    <small>
                                        {itemShots.length
                                            ? `第 ${itemShots[0].position + 1}–${itemShots.at(-1)!.position + 1} 镜 · ${secondsLabel(itemShots.reduce((total, shot) => total + shot.durationMs, 0))}`
                                            : `0 镜 · ${secondsLabel(item.durationMs)}`}
                                    </small>
                                    <SegmentStatus segment={item} phase={phase} />
                                </span>
                            </button>
                        </div>
                    );
                })}
                {!visibleSegments.length ? (
                    <p className="drama-storyboard-filter-note" role="status">
                        没有符合筛选条件的段
                    </p>
                ) : null}
            </nav>
            <section className="drama-storyboard-segment" aria-label={segment ? `第 ${storyIndex || segment.index + 1} 段分镜` : undefined}>
                <header className="drama-storyboard-segment-toolbar" hidden={!segment}>
                    {segment ? (
                        <div>
                            <h4>
                                第 {storyIndex || segment.index + 1} 段{shots[0]?.storyTitle || segment.title ? ` · ${shots[0]?.storyTitle || segment.title}` : ""}{" "}
                                <span>
                                    {shots.length} 镜 · {secondsLabel(shots.reduce((total, shot) => total + shot.durationMs, 0))}
                                </span>
                            </h4>
                            <SegmentStatus segment={segment} phase={phase} />
                        </div>
                    ) : null}
                    <div className="drama-storyboard-segment-actions">
                        {segment ? (
                            <div className="drama-storyboard-action-group" role="group" aria-label="本段制作">
                                <span>制作</span>
                                <Button size="small" icon={<RefreshCw className="size-4" />} disabled={currentBusy} onClick={() => onWriteSegmentPrompt(segment)}>
                                    {writing ? "撰写中" : segment.promptStatus === "failed" ? "重试本段提示词" : "重新撰写本段提示词"}
                                </Button>
                                {segment.videoResourceId ? (
                                    <Button size="small" icon={<Play className="size-4" />} aria-expanded={previewSegmentId === segment.id} onClick={() => setPreviewSegmentId(previewSegmentId === segment.id ? undefined : segment.id)}>
                                        预览旧版段视频
                                    </Button>
                                ) : null}
                            </div>
                        ) : null}
                        <div className="drama-storyboard-action-group" role="group" aria-label="本段调整">
                            {segment ? (
                                <>
                                    <span>调整</span>
                                    <Button size="small" icon={<Pencil className="size-4" />} onClick={() => openSegmentEditor(segment.index)}>
                                        编辑本段
                                    </Button>
                                    <Button size="small" icon={<Plus className="size-4" />} loading={insert.isPending} disabled={!shots.length || shotActionsDisabled} onClick={() => insertAfter(shots.at(-1))}>
                                        新增镜头
                                    </Button>
                                    <Button
                                        size="small"
                                        disabled={!shots.length}
                                        onClick={() => setBoard({ projectId: summary.project.id, episodeId: detail.episode.id, shots: shots.map((shot) => ({ ...shot })), title: mode === "grid_image" ? "宫格图" : "故事板" })}
                                    >
                                        {boardLabel}
                                    </Button>
                                </>
                            ) : null}
                            <WorkflowSceneSplits summary={summary} detail={detail} initialSegmentIndex={segment?.index} triggerVisible={Boolean(segment)} buttonLabel="重拆本段" onChanged={onChanged} onOpenSegment={openSegmentEditor} />
                        </div>
                        {segment ? (
                            <div className="drama-storyboard-action-group" role="group" aria-label="本段视图">
                                <span>视图</span>
                                <Button size="small" type="text" aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}>
                                    {collapsed ? "展开" : "收起"}
                                </Button>
                            </div>
                        ) : null}
                    </div>
                </header>
                {segment && segment.videoResourceId && previewSegmentId === segment.id ? (
                    <section className="drama-storyboard-segment-preview" aria-label={`第 ${storyIndex || segment.index + 1} 段视频预览`}>
                        <SegmentVideo segment={segment} aspectRatio={summary.production.settings.aspectRatio} />
                    </section>
                ) : null}
                {segment && segment.promptError ? (
                    <p className="drama-storyboard-shot-error" role="status">
                        {segment.promptError}
                    </p>
                ) : null}
                {segment && !collapsed ? (
                    <div className="drama-storyboard-shots-grid">
                        {shots.map((shot) => (
                            <StoryboardShotCard
                                key={shot.id}
                                shot={shot}
                                castById={castById}
                                videoAllowed={videoAllowed}
                                defaultKind={defaultKind}
                                onOpen={(kind) => onOpenShot(shot, kind)}
                                onRename={() => setNameEdit({ shot, draft: shot.name || "", revision: summary.production.revision, ticket: operation.capture() })}
                                onOpenCast={onOpenCast}
                                onInsert={() => insertAfter(shot)}
                                onDelete={() => confirmDelete(shot)}
                                actionsDisabled={shotActionsDisabled}
                                canDelete={shots.length > 1}
                            />
                        ))}
                    </div>
                ) : null}
                {segment && !collapsed && !shots.length ? <p role="status">本段暂无镜头，请编辑本段或重新拆分。</p> : null}
                {!segment ? <p role="status">切换“全部状态”查看本集剧情段。</p> : null}
            </section>
            {nameEdit ? (
                <AppModal
                    open
                    title="编辑分镜名称"
                    width={420}
                    okText="保存"
                    cancelText="取消"
                    confirmLoading={rename.isPending}
                    okButtonProps={{ disabled: renameStale || nameTooLong || editedName === (nameEdit.shot.name || "") }}
                    cancelButtonProps={{ disabled: rename.isPending }}
                    closable={!rename.isPending}
                    keyboard={!rename.isPending}
                    mask={{ closable: !rename.isPending }}
                    onOk={saveName}
                    onCancel={() => !rename.isPending && setNameEdit(undefined)}
                >
                    <Input
                        autoFocus
                        aria-label="分镜名称"
                        placeholder={`分镜 ${nameEdit.shot.position + 1}`}
                        value={nameEdit.draft}
                        disabled={rename.isPending}
                        status={nameTooLong ? "error" : undefined}
                        onChange={(event) => setNameEdit({ ...nameEdit, draft: event.target.value })}
                        onPressEnter={(event) => !event.nativeEvent.isComposing && saveName()}
                    />
                    {renameStale ? <p role="alert">分镜已更新，请关闭后重新编辑。当前输入仍保留。</p> : nameTooLong ? <p role="alert">分镜名称不能超过 120 个字符</p> : null}
                </AppModal>
            ) : null}
            <WorkflowStoryboardDialog
                open={boardOpen}
                projectId={summary.project.id}
                shots={board?.shots || []}
                title={board?.title || boardLabel}
                onClose={() => {
                    setBoard(undefined);
                    onChanged();
                }}
            />
        </div>
    );
}

function castIds(shot: DramaShot) {
    const ids: string[] = [];
    for (const value of [shot.castIdsJson, shot.lookCastIdsJson, shot.propIdsJson]) {
        try {
            const parsed: unknown = JSON.parse(value || "[]");
            if (Array.isArray(parsed)) ids.push(...parsed.filter((id): id is string => typeof id === "string"));
        } catch {
            /* Older shots may not have references. */
        }
    }
    if (shot.sceneCastId) ids.push(shot.sceneCastId);
    return [...new Set(ids)];
}

function shotTone(video?: DramaShotMedia, allowed = true) {
    if (video?.status === "failed") return "failed";
    if (video?.status === "queued" || video?.status === "running") return "busy";
    if (video?.status === "stale") return "stale";
    if (video?.resourceId && ["ready", "succeeded"].includes(video.status)) return "ready";
    return allowed ? "idle" : "blocked";
}

function StoryboardShotCard({
    shot,
    castById,
    videoAllowed,
    defaultKind,
    onOpen,
    onRename,
    onOpenCast,
    onInsert,
    onDelete,
    actionsDisabled,
    canDelete,
}: {
    shot: DramaShot;
    castById: Map<string, DramaCast>;
    videoAllowed: boolean;
    defaultKind: "image" | "video";
    onOpen: (kind?: "image" | "video" | "audio") => void;
    onRename: () => void;
    onOpenCast: (id: string) => void;
    onInsert: () => void;
    onDelete: () => void;
    actionsDisabled: boolean;
    canDelete: boolean;
}) {
    const userId = useUserStore((state) => state.user?.id || "");
    const [previewOpen, setPreviewOpen] = useState(false);
    const image = useQuery({
        queryKey: ["drama-shot-media", userId, shot.projectId, shot.id, "image"],
        queryFn: ({ signal }) => getDramaShotMedia(shot.projectId, shot.id, "image", signal),
        staleTime: 20_000,
        refetchInterval: (query) => (["queued", "running"].includes(query.state.data?.status || "") ? 3000 : false),
    });
    const video = useQuery({
        queryKey: ["drama-shot-media", userId, shot.projectId, shot.id, "video"],
        queryFn: ({ signal }) => getDramaShotMedia(shot.projectId, shot.id, "video", signal),
        staleTime: 20_000,
        refetchInterval: (query) => (["queued", "running"].includes(query.state.data?.status || "") ? 3000 : false),
    });
    const videoUrl = useResourceMediaUrl(video.data?.resourceId, "playback");
    const tone = shotTone(video.data, videoAllowed);
    const name = shot.name || `分镜 ${shot.position + 1}`;
    const subjects = castIds(shot).flatMap((id) => {
        const cast = castById.get(id);
        return cast ? [cast] : [];
    });
    const visibleSubjects = subjects.length > 6 ? subjects.slice(0, 5) : subjects;
    const overflowSubjects = subjects.slice(visibleSubjects.length);
    const overflowSubjectLabel = `另有 ${overflowSubjects.length} 个主体：${overflowSubjects.map((cast) => cast.name).join("、")}`;
    return (
        <article className="drama-storyboard-shot" data-tone={tone}>
            <button className="drama-storyboard-shot-cover" type="button" aria-label={`编辑分镜 ${shot.position + 1} 的媒体`} onClick={() => onOpen(video.data?.resourceId ? "video" : defaultKind)}>
                {image.data?.resourceId ? (
                    <MediaThumb resourceId={image.data.resourceId} alt={`分镜 ${shot.position + 1}`} />
                ) : videoUrl ? (
                    <video src={videoUrl} muted preload="metadata" playsInline />
                ) : (
                    <span>
                        <Clapperboard className="size-7" />
                        {defaultKind === "video" ? "生成视频" : "生成图片"}
                    </span>
                )}
                <span className="drama-storyboard-shot-time">{(shot.durationMs / 1000).toFixed(1)}s</span>
            </button>
            <div className="drama-storyboard-shot-content">
                <header>
                    <h5 title={name}>{name}</h5>
                    <span className="drama-storyboard-shot-state">{MEDIA_STATE[video.data?.status || "idle"] || video.data?.status}</span>
                </header>
                <p className="drama-storyboard-shot-description">
                    <span>【镜头语言】</span>
                    {[shot.shotSize, shot.camera].filter(Boolean).join("。")}。<span>【场景与氛围】</span>
                    {shot.scene || "待补充"}。<span>【主体与画面】</span>
                    {shot.action || shot.imagePrompt || "暂无画面描述"}
                    {shot.dialogue ? (
                        <>
                            {" "}
                            <span>【{shot.speaker || "对白"}】</span>
                            {shot.dialogue}
                        </>
                    ) : null}
                </p>
                {subjects.length ? (
                    <section className="drama-storyboard-shot-subjects" aria-label="镜头主体">
                        <strong>主体</strong>
                        <div>
                            {visibleSubjects.map((cast) => (
                                <button type="button" key={cast.id} title={cast.name} onClick={() => onOpenCast(cast.id)}>
                                    {cast.imageResourceId ? <MediaThumb resourceId={cast.imageResourceId} alt="" /> : null}
                                    <span>{cast.name}</span>
                                </button>
                            ))}
                            {overflowSubjects.length ? (
                                <span className="drama-storyboard-shot-subject-overflow" title={overflowSubjectLabel}>
                                    <span aria-hidden>....</span>
                                    <span className="sr-only">{overflowSubjectLabel}</span>
                                </span>
                            ) : null}
                        </div>
                    </section>
                ) : null}
                {image.isError || video.isError ? (
                    <p className="drama-storyboard-shot-error" role="status">
                        媒体状态读取失败，可打开镜头重试
                    </p>
                ) : null}
            </div>
            <footer>
                {video.data?.resourceId ? <Button type="text" size="small" aria-label={`预览分镜视频：${name}`} title="预览视频" icon={<Play className="size-3.5" />} onClick={() => setPreviewOpen(true)} /> : null}
                <Button className="drama-storyboard-shot-edit" type="text" size="small" aria-label={`编辑分镜名称：${name}`} icon={<Pencil className="size-3.5" />} onClick={onRename}>
                    编辑分镜名称
                </Button>
            </footer>
            <button type="button" className="drama-storyboard-shot-action is-delete" aria-label={`删除镜头：${name}`} title={canDelete ? "删除镜头" : "本段至少保留一个镜头"} disabled={actionsDisabled || !canDelete} onClick={onDelete}>
                <Minus aria-hidden="true" />
            </button>
            <button type="button" className="drama-storyboard-shot-action is-insert" aria-label={`在此后增加镜头：${name}`} title="在此后增加镜头" disabled={actionsDisabled} onClick={onInsert}>
                <Plus aria-hidden="true" />
            </button>
            {previewOpen ? (
                <AppModal open centered title={`预览分镜视频：${name}`} width={760} footer={null} onCancel={() => setPreviewOpen(false)}>
                    {videoUrl ? <video className="drama-storyboard-shot-video-preview" controls src={videoUrl} preload="metadata" playsInline /> : <p role="status">正在读取视频…</p>}
                </AppModal>
            ) : null}
        </article>
    );
}
