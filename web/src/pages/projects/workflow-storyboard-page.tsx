import { GroupFilms, useGroupFilms } from "./use-group-films";
import { useLayoutEffect, useRef, useState } from "react";
import { queryOptions, useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Input } from "antd";
import { Checkbox } from "@/components/ui/base/checkbox";
import { ChevronDown, ChevronUp, Clock3, Clapperboard, ListChecks, Minus, Pencil, Play, Plus, RefreshCw, Video } from "lucide-react";

import { dramaEpisodeLabel } from "@/lib/drama/drama-format";
import { AppModal } from "@/components/ui/product/app-modal";
import { dramaKeys } from "@/lib/drama/drama-query-keys";
import { deleteDramaShot, insertDramaShot, updateDramaShot, type DramaCast, type DramaEpisodeDetail, type DramaSegment, type DramaShot, type DramaSummary } from "@/services/api/drama";
import { getDramaShotMedia, type DramaShotMedia } from "@/services/api/drama-shot-media";
import { useUserStore } from "@/stores/use-user-store";

import { MediaThumb, useResourceMediaUrl } from "./drama-shared";
import { SegmentVideo, secondsLabel } from "./studio/segment-parts";
import { useDramaOperationScope } from "./studio/use-drama-operation-scope";
import { WorkflowRelatedShotGroups } from "./workflow-related-shot-groups";
import { WorkflowSceneSplits } from "./workflow-scene-splits";
import { WorkflowStoryboardDialog } from "./workflow-storyboard-dialog";
import "./workflow-storyboard-page.css";

type Props = {
    summary: DramaSummary;
    detail: DramaEpisodeDetail;
    castById: Map<string, DramaCast>;
    status: string;
    segmentIndex?: number;
    onSegmentChange?: (index: number) => void;
    onOpenSegment: (index: number) => void;
    onWriteSegmentPrompt?: (segment: DramaSegment) => void;
    selectedSegmentIds: ReadonlySet<string>;
    onSelectSegments: (ids: string[], checked: boolean) => void;
    onChanged: () => void | Promise<void>;
    onOpenShot: (shot: DramaShot, kind?: "image" | "video" | "audio") => void;
    onEditShot: (shot: DramaShot) => void;
    onOpenShotGroup?: (shots: DramaShot[]) => void;
    onOpenCast: (id: string) => void;
    navigationVersion?: number;
    shotEditingUnavailable?: boolean;
};

export function WorkflowStoryboardPage({
    summary,
    detail,
    castById,
    status,
    segmentIndex,
    onSegmentChange,
    onOpenSegment,
    onWriteSegmentPrompt,
    selectedSegmentIds,
    onSelectSegments,
    onChanged,
    onOpenShot,
    onEditShot,
    onOpenShotGroup,
    onOpenCast,
    navigationVersion,
    shotEditingUnavailable = false,
}: Props) {
    const { message, modal } = App.useApp();
    const operation = useDramaOperationScope(summary.project.id);
    const queryClient = useQueryClient();
    const userId = useUserStore((state) => state.user?.id || "");
    const segments = detail.segments.slice().sort((left, right) => left.index - right.index);
    const selectedHere = segments.filter((item) => selectedSegmentIds.has(item.id)).length;
    const [selectedSegmentId, setSelectedSegmentId] = useState("");
    const [collapsed, setCollapsed] = useState(false);
    const selectionScope = JSON.stringify([userId, summary.project.id, detail.episode.id]);
    const [shotSelection, setShotSelection] = useState<{ scope: string; ids: ReadonlySet<string> }>();
    const selectedShotIds = shotSelection?.scope === selectionScope ? shotSelection.ids : undefined;
    const library = useGroupFilms(userId, summary.project.id, detail.episode.id);
    const episodeShots = detail.shots.slice().sort((left, right) => left.position - right.position);
    const selectedShots = selectedShotIds ? episodeShots.filter((shot) => selectedShotIds.has(shot.id)) : [];
    const firstSelectedIndex = episodeShots.findIndex((shot) => shot.id === selectedShots[0]?.id);
    const continuous = selectedShots.every((shot, offset) => episodeShots[firstSelectedIndex + offset]?.id === shot.id);
    const [board, setBoard] = useState<{ projectId: string; episodeId: string; shots: DramaShot[]; title: string }>();
    const boardOpen = Boolean(board && board.projectId === summary.project.id && board.episodeId === detail.episode.id);
    const [previewSegmentId, setPreviewSegmentId] = useState<string>();
    const [shotPreview, setShotPreview] = useState<{ userId: string; projectId: string; episodeId: string; resourceId: string; title: string }>();
    const currentShotPreview = shotPreview?.userId === userId && shotPreview.projectId === summary.project.id && shotPreview.episodeId === detail.episode.id ? shotPreview : undefined;
    const shotPreviewUrl = useResourceMediaUrl(currentShotPreview?.resourceId, "playback");
    const [nameEdit, setNameEdit] = useState<{ shot: DramaShot; draft: string; revision: number; ticket: ReturnType<typeof operation.capture> }>();
    const mode = summary.production.settings.storyboard.generationMode || "reference_video";
    const boardLabel = mode === "grid_image" ? "生成宫格图" : "生成故事板";
    const defaultKind = mode === "grid_image" || mode === "storyboard" ? "image" : "video";
    const segment = segments.find((item) => (segmentIndex === undefined ? item.id === selectedSegmentId : item.index === segmentIndex)) || segments[0];
    const storyOf = (shot?: DramaShot) => (shot?.storyIndex && shot.storyIndex > 0 ? shot.storyIndex : undefined);
    const shotsBySegment = new Map<number, DramaShot[]>();
    for (const shot of episodeShots) {
        const group = shotsBySegment.get(shot.segmentIndex);
        if (group) group.push(shot);
        else shotsBySegment.set(shot.segmentIndex, [shot]);
    }
    const shots = segment ? shotsBySegment.get(segment.index) || [] : [];
    const [related, setRelated] = useState<{ scope: string; shotId: string }>();
    const relatedShot = related?.scope === selectionScope ? shots.find((shot) => shot.id === related.shotId) : undefined;
    const expandedShots = collapsed ? [] : shots;
    const videos = useQueries({
        queries: expandedShots.map((shot) =>
            queryOptions({
                queryKey: ["drama-shot-media", userId, shot.projectId, shot.id, "video"],
                queryFn: ({ signal }) => getDramaShotMedia(shot.projectId, shot.id, "video", signal),
                staleTime: 20_000,
                refetchOnMount: "always",
                refetchInterval: (query) => (["queued", "running"].includes(query.state.data?.status || "") ? 3000 : false),
            }),
        ),
    });
    const visibleShots = expandedShots
        .map((shot, index) => {
            const video = videos[index];
            return { shot, video: video.data, state: shotVideoState(shot, video.data, video.isPending, video.isError) };
        })
        .filter(({ state }) => selectedShotIds || status === "all" || (state.tone !== "error" && state.tone === status));
    const failedVideos = videos.filter((video) => video.isError);
    const storyIndex = storyOf(shots[0]);
    const selectSegment = (item: DramaSegment) => {
        editorIntent.current += 1;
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
            return finishShotEdit(target.ticket, () => {
                if (!result || activeSegment.current !== target.segmentId || activeNavigationVersion.current !== target.navigationVersion || editorIntent.current !== target.editorIntent) return;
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
        onSuccess: (_, { shot, ticket }) => {
            if (operation.isCurrent(ticket)) message.success(`已删除第 ${shot.position + 1} 镜`);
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
    const promptFailed = Boolean(onWriteSegmentPrompt && segment?.promptStatus === "failed");
    const editingShots = insert.isPending || remove.isPending;
    const shotActionsDisabled = editingShots || shotEditingUnavailable;
    const previewVideo = (resourceId: string, title: string) => {
        editorIntent.current += 1;
        setShotPreview({ userId, projectId: summary.project.id, episodeId: detail.episode.id, resourceId, title });
    };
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
            content: `确定删除「${shot.name || `分镜 ${shot.position + 1}`}」？${detail.episode.finalResourceId ? "已有成片需重新合成。" : ""}`,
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
            <nav className="drama-storyboard-segments thin-scrollbar" aria-label={`${dramaEpisodeLabel(detail.episode.number)}段列表`}>
                <header>
                    <strong>共 {segments.length} 段</strong>
                    <span>{detail.shots.length} 镜</span>
                </header>
                <label className="drama-storyboard-segment-select-all">
                    <Checkbox
                        bare
                        className="story-check"
                        disabled={!segments.length}
                        indeterminate={selectedHere > 0 && selectedHere < segments.length}
                        aria-label={`选择${dramaEpisodeLabel(detail.episode.number)}全部 ${segments.length} 段`}
                        checked={segments.length > 0 && selectedHere === segments.length}
                        onChange={(event) =>
                            onSelectSegments(
                                segments.map((item) => item.id),
                                event.target.checked,
                            )
                        }
                    />
                    <span>选择本集全部段</span>
                    <span className="story-check-count" aria-live="polite">
                        {selectedHere} / {segments.length}
                    </span>
                </label>
                {segments.map((item) => {
                    const itemShots = shotsBySegment.get(item.index) || [];
                    const itemStory = storyOf(itemShots[0]);
                    const labelNumber = itemStory || item.index + 1;
                    const title = itemShots[0]?.storyTitle || item.title;
                    return (
                        <div key={item.id} className="drama-storyboard-segment-row" data-selected={item.id === segment?.id} data-checked={selectedSegmentIds.has(item.id)}>
                            <Checkbox
                                className="story-check story-segment-check"
                                aria-label={`选择${dramaEpisodeLabel(detail.episode.number)}第 ${labelNumber} 段`}
                                checked={selectedSegmentIds.has(item.id)}
                                onChange={(event) => onSelectSegments([item.id], event.target.checked)}
                            />
                            <button type="button" aria-pressed={item.id === segment?.id} aria-label={`查看第 ${labelNumber} 段${title ? `：${title}` : ""}`} disabled={editingShots || boardOpen} onClick={() => selectSegment(item)}>
                                <span>
                                    <strong title={title}>
                                        第 {labelNumber} 段{title ? ` · ${title}` : ""}
                                    </strong>
                                    <small>
                                        {itemShots.length
                                            ? `第 ${itemShots[0].position + 1}${itemShots.length > 1 ? `–${itemShots.at(-1)!.position + 1}` : ""} 镜 · ${secondsLabel(itemShots.reduce((total, shot) => total + shot.durationMs, 0))}`
                                            : `0 镜 · ${secondsLabel(item.durationMs)}`}
                                    </small>
                                </span>
                            </button>
                        </div>
                    );
                })}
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
                        </div>
                    ) : null}
                    <div className="drama-storyboard-segment-actions">
                        {segment && (promptFailed || segment.videoResourceId) ? (
                            <div className="drama-storyboard-action-group" role="group" aria-label="本段制作">
                                {promptFailed ? (
                                    <Button size="small" icon={<RefreshCw className="size-4" />} disabled={editingShots} onClick={() => onWriteSegmentPrompt?.(segment)}>
                                        重试本段提示词
                                    </Button>
                                ) : null}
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
                                    <Button
                                        size="small"
                                        disabled={editingShots || !shots.length}
                                        onClick={() => {
                                            editorIntent.current += 1;
                                            setBoard({ projectId: summary.project.id, episodeId: detail.episode.id, shots: shots.map((shot) => ({ ...shot })), title: mode === "grid_image" ? "宫格图" : "故事板" });
                                        }}
                                    >
                                        {boardLabel}
                                    </Button>
                                </>
                            ) : null}
                            <WorkflowSceneSplits summary={summary} detail={detail} initialSegmentIndex={segment?.index} triggerVisible={Boolean(segment)} buttonLabel="重拆本段" onChanged={onChanged} onOpenSegment={openSegmentEditor} />
                        </div>
                        {segment ? (
                            <div className="drama-storyboard-action-group" role="group" aria-label="本段视图">
                                <Button size="small" type="text" icon={collapsed ? <ChevronDown /> : <ChevronUp />} aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}>
                                    {collapsed ? "展开" : "收起"}
                                </Button>
                            </div>
                        ) : null}
                        <Button size="small" icon={<Play className="size-4" />} onClick={library.show}>
                            多镜头成片{library.films.length ? " · " + library.films.length + (library.history.hasNextPage ? "+" : "") : ""}
                        </Button>
                        {onOpenShotGroup && episodeShots.length > 1 ? (
                            <Button
                                size="small"
                                aria-pressed={Boolean(selectedShotIds)}
                                icon={<ListChecks className="size-4" />}
                                disabled={shotActionsDisabled}
                                onClick={() => {
                                    setShotSelection(selectedShotIds ? undefined : { scope: selectionScope, ids: new Set() });
                                    setCollapsed(false);
                                }}
                            >
                                {selectedShotIds ? "取消多选" : "多选镜头"}
                            </Button>
                        ) : null}
                    </div>
                </header>
                {selectedShotIds ? (
                    <div className="drama-storyboard-shot-selection">
                        <span role="status">
                            {selectedShots.length < 2
                                ? `已选 ${selectedShots.length} 镜 · 请选择至少两个连续镜头`
                                : continuous
                                  ? `已选第 ${selectedShots[0].position + 1}–${selectedShots.at(-1)!.position + 1} 镜 · ${secondsLabel(selectedShots.reduce((sum, shot) => sum + shot.durationMs, 0))}`
                                  : `已选 ${selectedShots.length} 镜 · 请补选中间镜头，使选择连续`}
                        </span>
                        <Button type="primary" size="small" disabled={selectedShots.length < 2 || !continuous || shotActionsDisabled} onClick={() => onOpenShotGroup?.(selectedShots)}>
                            生成多镜头视频
                        </Button>
                    </div>
                ) : null}
                {segment && segment.videoResourceId && previewSegmentId === segment.id ? (
                    <section className="drama-storyboard-segment-preview" aria-label={`第 ${storyIndex || segment.index + 1} 段视频预览`}>
                        <SegmentVideo segment={segment} aspectRatio={summary.production.settings.aspectRatio} />
                    </section>
                ) : null}
                {!collapsed && failedVideos.length > 0 ? (
                    <div className="drama-storyboard-filter-note">
                        <span role="status">本段有 {failedVideos.length} 个镜头的视频状态读取失败。</span>
                        <Button
                            type="link"
                            size="small"
                            loading={failedVideos.some((video) => video.isFetching)}
                            onClick={() => {
                                for (const video of failedVideos) void video.refetch();
                            }}
                        >
                            重试读取视频状态
                        </Button>
                    </div>
                ) : null}
                {segment && !collapsed ? (
                    <div className="drama-storyboard-shots-grid">
                        {visibleShots.map(({ shot, video, state }) => (
                            <StoryboardShotCard
                                key={shot.id}
                                shot={shot}
                                castById={castById}
                                video={video}
                                state={state}
                                onPreview={previewVideo}
                                filmCount={library.counts.get(shot.id)}
                                onRelated={
                                    onOpenShotGroup && !selectedShotIds
                                        ? () => {
                                              editorIntent.current += 1;
                                              setRelated({ scope: selectionScope, shotId: shot.id });
                                          }
                                        : undefined
                                }
                                defaultKind={defaultKind}
                                onOpen={(kind) => onOpenShot(shot, kind)}
                                onEditVideo={() => onEditShot(shot)}
                                onRename={() => {
                                    editorIntent.current += 1;
                                    setNameEdit({ shot, draft: shot.name || "", revision: summary.production.revision, ticket: operation.capture() });
                                }}
                                onOpenCast={onOpenCast}
                                onInsert={() => insertAfter(shot)}
                                onDelete={() => confirmDelete(shot)}
                                actionsDisabled={shotActionsDisabled || Boolean(selectedShotIds)}
                                canDelete={shots.length > 1}
                                selected={selectedShotIds?.has(shot.id)}
                                onSelect={
                                    selectedShotIds
                                        ? (checked) => {
                                              setShotSelection((current) => {
                                                  if (current?.scope !== selectionScope) return current;
                                                  const ids = new Set(current.ids);
                                                  if (checked) ids.add(shot.id);
                                                  else ids.delete(shot.id);
                                                  return { scope: selectionScope, ids };
                                              });
                                          }
                                        : undefined
                                }
                            />
                        ))}
                    </div>
                ) : null}
                {segment && !collapsed && !shots.length ? <p role="status">本段暂无镜头。</p> : null}
                {!collapsed && shots.length > 0 && !visibleShots.length ? (
                    <p className="drama-storyboard-filter-note" role="status">
                        {videos.some((video) => video.isPending) ? "正在读取镜头状态…" : "本段没有符合筛选条件的镜头。"}
                    </p>
                ) : null}
            </section>
            <GroupFilms key={library.scope} library={library} shots={episodeShots} onEdit={shotActionsDisabled ? undefined : onOpenShotGroup} />
            {relatedShot && (
                <WorkflowRelatedShotGroups
                    userId={userId}
                    shot={relatedShot}
                    episodeShots={episodeShots}
                    onClose={() => setRelated(undefined)}
                    onPreview={previewVideo}
                    onOpen={
                        onOpenShotGroup && !shotActionsDisabled
                            ? (members) => {
                                  setRelated(undefined);
                                  onOpenShotGroup(members);
                              }
                            : undefined
                    }
                />
            )}
            {currentShotPreview ? (
                <AppModal open centered title={currentShotPreview.title} width={760} footer={null} onCancel={() => setShotPreview(undefined)}>
                    {shotPreviewUrl ? <video className="drama-storyboard-shot-video-preview" controls src={shotPreviewUrl} preload="metadata" playsInline /> : <p role="status">正在读取视频…</p>}
                </AppModal>
            ) : null}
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

function shotVideoState(shot: DramaShot, video: DramaShotMedia | undefined, loading: boolean, failedToLoad: boolean) {
    if (failedToLoad) return { tone: "error", label: "状态读取失败" };
    if (loading) return { tone: "loading", label: "读取中" };
    if (video?.status === "failed") return { tone: "failed", label: "生成失败" };
    if (video?.status === "queued") return { tone: "busy", label: "排队中" };
    if (video?.status === "running") return { tone: "busy", label: "生成中" };
    if (video?.status === "stale") return { tone: "stale", label: "核对视频版本" };
    if (video?.status === "cancelled") return { tone: "cancelled", label: "已取消" };
    if (video?.resourceId) return { tone: "ready", label: "视频已就绪" };
    const hasShotContent = [shot.action, shot.imagePrompt, shot.videoPrompt, shot.dialogue].some((value) => value?.trim());
    const manualPrompt = video?.config?.promptSourceHash === "" ? (video.config.prompt?.trim() ?? "") : undefined;
    if (!(manualPrompt ?? hasShotContent)) return { tone: "draft", label: "待完善" };
    return { tone: "idle", label: "待生成" };
}

function StoryboardShotCard({
    shot,
    castById,
    video,
    state,
    onPreview,
    filmCount,
    onRelated,
    defaultKind,
    onOpen,
    onEditVideo,
    onRename,
    onOpenCast,
    onInsert,
    onDelete,
    actionsDisabled,
    canDelete,
    selected,
    onSelect,
}: {
    shot: DramaShot;
    castById: Map<string, DramaCast>;
    video?: DramaShotMedia;
    state: ReturnType<typeof shotVideoState>;
    onPreview: (resourceId: string, title: string) => void;
    filmCount?: number;
    onRelated?: () => void;
    defaultKind: "image" | "video";
    onOpen: (kind: "image" | "video") => void;
    onEditVideo: () => void;
    onRename: () => void;
    onOpenCast: (id: string) => void;
    onInsert: () => void;
    onDelete: () => void;
    actionsDisabled: boolean;
    canDelete: boolean;
    selected?: boolean;
    onSelect?: (checked: boolean) => void;
}) {
    const userId = useUserStore((state) => state.user?.id || "");
    const image = useQuery({
        queryKey: ["drama-shot-media", userId, shot.projectId, shot.id, "image"],
        queryFn: ({ signal }) => getDramaShotMedia(shot.projectId, shot.id, "image", signal),
        staleTime: 20_000,
        refetchInterval: (query) => (["queued", "running"].includes(query.state.data?.status || "") ? 3000 : false),
    });
    const videoResourceId = video?.resourceId;
    const videoUrl = useResourceMediaUrl(videoResourceId, "playback");
    const draft = state.tone === "draft";
    const hasManualVideoPrompt = video?.config?.promptSourceHash === "";
    const coverKind = draft || video?.resourceId ? "video" : defaultKind;
    const openVideoForEditing = coverKind === "video" && (draft || hasManualVideoPrompt || state.tone === "error");
    const showVideoEditor = coverKind === "image" && (hasManualVideoPrompt || ["failed", "stale", "error", "cancelled"].includes(state.tone));
    const name = shot.name || `分镜 ${shot.position + 1}`;
    const [expanded, setExpanded] = useState(false);
    const action = shot.action || shot.imagePrompt || "暂无画面描述";
    const description = useRef<HTMLDivElement>(null);
    const [clipped, setClipped] = useState(false);
    useLayoutEffect(() => {
        const box = description.current;
        if (!box || expanded) return;
        const measure = () => setClipped(Array.from(box.querySelectorAll("p")).some((p) => p.scrollHeight > p.clientHeight + 1));
        measure();
        if (typeof ResizeObserver === "undefined") return;
        const observer = new ResizeObserver(measure);
        observer.observe(box);
        return () => observer.disconnect();
    }, [expanded, action, shot.dialogue, shot.speaker]);
    const subjects = castIds(shot).flatMap((id) => {
        const cast = castById.get(id);
        return cast ? [cast] : [];
    });
    const visibleSubjects = subjects.length > 6 ? subjects.slice(0, 5) : subjects;
    const overflowSubjects = subjects.slice(visibleSubjects.length);
    const overflowSubjectLabel = `另有 ${overflowSubjects.length} 个主体：${overflowSubjects.map((cast) => cast.name).join("、")}`;
    return (
        <article className="drama-storyboard-shot" data-tone={state.tone} data-selected={selected}>
            <button
                className="drama-storyboard-shot-cover"
                type="button"
                aria-label={onSelect ? `${selected ? "取消选择" : "选择"}第 ${shot.position + 1} 镜` : `编辑分镜 ${shot.position + 1} 的${draft ? "提示词" : "媒体"}`}
                aria-pressed={onSelect ? selected : undefined}
                onClick={() => (onSelect ? onSelect(!selected) : openVideoForEditing ? onEditVideo() : onOpen(coverKind))}
            >
                {image.data?.resourceId ? (
                    <MediaThumb resourceId={image.data.resourceId} alt={`分镜 ${shot.position + 1}`} />
                ) : videoUrl ? (
                    <video src={videoUrl} muted preload="metadata" playsInline />
                ) : (
                    <span>
                        <Clapperboard className="size-7" />
                        {draft ? "编辑本镜提示词" : coverKind === "video" ? "生成视频" : "生成图片"}
                    </span>
                )}
                <span className="drama-storyboard-shot-time">
                    <Clock3 size={12} aria-hidden />
                    {(shot.durationMs / 1000).toFixed(1)}s
                </span>
            </button>
            {onSelect ? (
                <label className="drama-storyboard-shot-checkbox">
                    <Checkbox bare className="story-check" aria-label={`选择分镜：${name}`} checked={Boolean(selected)} onChange={(event) => onSelect(event.target.checked)} />
                </label>
            ) : null}
            {video && state.tone !== "error" ? <span className="drama-storyboard-shot-versions">{video.totalTakes ?? video.takes.length} 个版本</span> : null}
            <div className="drama-storyboard-shot-content">
                <header>
                    <h5 title={name}>{name}</h5>
                    <span className="drama-storyboard-shot-state">{state.label}</span>
                </header>
                <div className="story-shot-specs">
                    {[shot.shotSize, shot.camera, shot.scene].map((text, i) =>
                        text?.trim() ? (
                            <span key={i} title={text}>
                                {text}
                            </span>
                        ) : null,
                    )}
                </div>
                <div ref={description} className="drama-storyboard-shot-description" data-expanded={expanded}>
                    <p title={action}>{action}</p>
                    {shot.dialogue && (
                        <p className="story-dialogue">
                            <strong>【{shot.speaker || "对白"}】</strong>
                            {shot.dialogue}
                        </p>
                    )}
                    {(clipped || expanded) && (
                        <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
                            {expanded ? "收起全文" : "查看全文"}
                        </button>
                    )}
                </div>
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
                                    <span aria-hidden>+{overflowSubjects.length}</span>
                                    <span className="sr-only">{overflowSubjectLabel}</span>
                                </span>
                            ) : null}
                        </div>
                    </section>
                ) : null}
                {image.isError || state.tone === "error" ? (
                    <p className="drama-storyboard-shot-error" role="status">
                        媒体状态读取失败，可打开镜头重试
                    </p>
                ) : null}
            </div>
            <footer>
                {showVideoEditor ? <Button type="text" size="small" aria-label={`打开分镜视频：${name}`} title="打开视频工作区" icon={<Video className="size-3.5" />} onClick={onEditVideo} /> : null}
                {videoResourceId ? <Button type="text" size="small" aria-label={`预览分镜视频：${name}`} title="预览视频" icon={<Play className="size-3.5" />} onClick={() => onPreview(videoResourceId, `预览分镜视频：${name}`)} /> : null}
                {onRelated && (
                    <Button type="text" size="small" aria-label={`关联多镜头：${name}`} onClick={onRelated}>
                        关联多镜头{filmCount ? " · " + filmCount : ""}
                    </Button>
                )}
                <Button className="drama-storyboard-shot-edit" type="text" size="small" aria-label={`编辑分镜名称：${name}`} title="编辑分镜名称" icon={<Pencil className="size-3.5" />} onClick={onRename}>
                    {onRelated ? null : "编辑分镜名称"}
                </Button>
            </footer>
            <button type="button" className="drama-storyboard-shot-action is-delete" aria-label={`删除镜头：${name}`} title={canDelete ? "删除镜头" : "本段至少保留一个镜头"} disabled={actionsDisabled || !canDelete} onClick={onDelete}>
                <Minus aria-hidden="true" />
            </button>
            <button type="button" className="drama-storyboard-shot-action is-insert" aria-label={`在此后增加镜头：${name}`} title="在此后增加镜头" disabled={actionsDisabled} onClick={onInsert}>
                <Plus aria-hidden="true" />
            </button>
        </article>
    );
}
