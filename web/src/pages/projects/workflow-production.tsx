import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Select } from "antd";
import { Clapperboard, Film, Package, RefreshCw } from "lucide-react";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router";

import { WorkspaceErrorState, WorkspaceLoadingState } from "@/components/layout/workspace-state";
import { ensureDramaEpisodeStoryboard, getDramaEpisode, getDramaWorkflowReadiness, renderDramaEpisode, retryFailedDrama, type DramaEpisodeDetail, type DramaEpisodeRow, type DramaJob, type DramaSegment, type DramaSummary } from "@/services/api/drama";
import { useUserStore } from "@/stores/use-user-store";

import { SimpleEpisodeFinalCard } from "./simple-studio-final-card";
import { SimpleStudioSegmentEditor } from "./simple-studio-segment-editor";
import { CastEditorDialog } from "./studio/cast-editor-dialog";
import { AssetPackageModal } from "./studio/asset-transfer";
import { DramaMediaActionDialog } from "./studio/drama-media-action-dialog";
import { QueueBar } from "./studio/queue-bar";
import { dramaKeys, useDramaCast, useDramaInvalidate } from "./studio/use-studio";
import { useDramaMediaAction } from "./studio/use-drama-media-action";
import { DramaMediaActionProvider } from "./studio/drama-media-action-context";
import { useDramaOperationScope } from "./studio/use-drama-operation-scope";
import { WorkflowBatch } from "./workflow-batch";
import { WorkflowStoryboardPage } from "./workflow-storyboard-page";
import { WorkflowStoryboardDraft } from "./workflow-storyboard-draft";
import { WorkflowShotMediaDialog } from "./workflow-shot-media-dialog";
import { keepWorkflowQuery, useWorkflowJobNavigation, useWorkflowShotVideoGate, workflowPath } from "./workflow-job-navigation";
import { episodeAssetsPending, episodeCanPreview, isWorkflowStepAllowed } from "./workflow-state";
import "./drama.css";
import "./simple-studio.css";
import "./workflow-production.css";

export type WorkflowProductionProps = {
    summary: DramaSummary;
    step: "story" | "preview";
    onChanged: () => void | Promise<unknown>;
    headerActions?: ReactNode;
    onConfirmPreview?: (episodeId: string) => void;
    previewPending?: boolean;
    embedded?: boolean;
    busy?: boolean;
    onDirtyChange?: (dirty: boolean, busy?: boolean, automatic?: boolean) => void;
    onAllowMediaNavigation?: (next: { pathname: string; search: string }) => void;
};

function selectedEpisodeId(routeEpisodeId: string, queryEpisodeId: string | null) {
    return routeEpisodeId || queryEpisodeId || "";
}

function textFailure(episode: DramaEpisodeRow, detail?: DramaEpisodeDetail) {
    const current = detail?.episode || episode;
    if (current.stage === "render") return "";
    const failedJob = !detail?.storyboardPreview && detail?.scriptJob?.status === "failed" ? detail.scriptJob : undefined;
    const draft = detail?.storyboardDraft;
    // 首次编排失败时，后台以失败作业 ID 保存新稿。新稿可用时，引导用户先预览。
    if (current.stage === "script" && failedJob && draft?.id === failedJob.id && draft.shots.length > 0 && !draft.stale && !draft.blocked && (!current.error || current.error === failedJob.error)) {
        return "";
    }
    const scriptError = failedJob ? failedJob.error || current.error || episode.error : "";
    if (current.stage === "script") return current.error || scriptError;
    const failedWithoutSegments = Boolean(current.error) && (detail ? !detail.segments.length : episode.stats.segments === 0);
    return scriptError || (failedWithoutSegments ? current.error : "");
}

function renderFailure(episode: DramaEpisodeRow, detail?: DramaEpisodeDetail) {
    const current = detail?.episode || episode;
    return current.stage === "render" ? current.error : "";
}

function readyVideos(detail?: DramaEpisodeDetail) {
    return (detail?.segments || []).filter((segment) => segment.videoStatus === "ready" && segment.videoResourceId && (segment.videoSeconds || 0) > 0).length;
}

function needsStoryboard(detail: DramaEpisodeDetail) {
    return (
        !detail.shots.length &&
        !detail.segments.length &&
        !detail.episode.error &&
        !["queued", "running", "failed"].includes(detail.scriptJob?.status || "") &&
        ["draft", "done"].includes(detail.episode.stage) &&
        !detail.jobs.some((job) => job.kind === "script" && (job.status === "queued" || job.status === "running"))
    );
}

export function WorkflowProduction({ summary, step, onChanged, headerActions, onConfirmPreview, previewPending = false, embedded = false, busy = false, onDirtyChange, onAllowMediaNavigation }: WorkflowProductionProps) {
    const projectId = summary.project.id;
    const userId = useUserStore((state) => state.user?.id || "");
    const selectionOwner = `${userId}:${projectId}`;
    const { episodeId: routeEpisodeId = "" } = useParams();
    const navigate = useNavigate();
    const [search, setSearch] = useSearchParams();
    const location = useLocation();
    const navigation = useRef({ location, version: 0 });
    if (navigation.current.location !== location) navigation.current = { location, version: navigation.current.version + 1 };
    const { message } = App.useApp();
    const queryClient = useQueryClient();
    const operation = useDramaOperationScope(projectId);
    const invalidate = useDramaInvalidate(projectId);
    const [castSelection, setCastSelection] = useState<{ owner: string; episodeId: string; id: string }>();
    const [exportProjectId, setExportProjectId] = useState<string>();
    const [batchNoticeMount, setBatchNoticeMount] = useState<HTMLDivElement | null>(null);
    const [mediaEditingState, setMediaEditingState] = useState({ dirty: false, busy: false });
    const mediaEditingChanged = useCallback(
        (dirty: boolean, busy = false, automatic = false) => {
            setMediaEditingState((current) => (current.dirty === dirty && current.busy === busy ? current : { dirty, busy }));
            onDirtyChange?.(dirty, busy, automatic);
        },
        [onDirtyChange],
    );
    const [selection, setSelection] = useState<{ owner: string; ids: Set<string> }>(() => ({ owner: selectionOwner, ids: new Set() }));
    const selected = selection.owner === selectionOwner ? selection.ids : new Set<string>();
    const selectionRef = useRef(selected);
    selectionRef.current = selected;
    useEffect(() => setSelection({ owner: selectionOwner, ids: new Set() }), [selectionOwner]);
    const jobsActive = Boolean((summary.jobCounts.queued || 0) + (summary.jobCounts.running || 0));
    const castQuery = useDramaCast(projectId, jobsActive, summary.production.revision);
    const canOpenVideo = useWorkflowShotVideoGate(castQuery);
    const navigateToJob = useWorkflowJobNavigation(projectId, canOpenVideo);
    const refresh = useCallback(async () => {
        await queryClient.invalidateQueries({ queryKey: dramaKeys.episodes(projectId) });
        void invalidate();
        void queryClient.invalidateQueries({ queryKey: ["drama", projectId, "workflow-readiness"] });
        void queryClient.invalidateQueries({ queryKey: ["drama-shot-media", userId, projectId] });
        await onChanged();
    }, [invalidate, onChanged, projectId, queryClient, userId]);
    const media = useDramaMediaAction({ projectId, revision: summary.production.revision, refreshKey: JSON.stringify(summary.jobCounts), onChanged: refresh });
    const episodes = summary.episodes;
    const queryEpisodeId = search.get("episode");
    const activeEpisodeId = selectedEpisodeId(routeEpisodeId, queryEpisodeId) || (step === "story" ? episodes.slice().sort((left, right) => left.number - right.number)[0]?.id || "" : "");
    const all = step === "preview" && !activeEpisodeId;
    const castSelectionOwner = JSON.stringify([userId, projectId, activeEpisodeId, all]);
    useEffect(() => setCastSelection(undefined), [castSelectionOwner]);
    const selectableEpisodes = step === "preview" ? episodes.filter(episodeCanPreview) : episodes;
    const visibleEpisodes = all ? selectableEpisodes : selectableEpisodes.filter((episode) => episode.id === activeEpisodeId);
    const visibleEpisodeIds = new Set(visibleEpisodes.map((episode) => episode.id));
    const queries = useQueries({
        queries: episodes.map((episode) => ({
            queryKey: dramaKeys.episode(projectId, episode.id),
            queryFn: ({ signal }: { signal: AbortSignal }) => getDramaEpisode(projectId, episode.id, signal),
            enabled: Boolean(projectId && visibleEpisodeIds.has(episode.id)),
            refetchInterval: jobsActive ? 2_500 : false,
        })),
    });
    const previous = useRef(summary);
    useEffect(() => {
        const last = previous.current;
        previous.current = summary;
        if (last.project.id === projectId && (last.episodes !== summary.episodes || last.production.revision !== summary.production.revision)) {
            void queryClient.invalidateQueries({ queryKey: dramaKeys.episodes(projectId) }, { cancelRefetch: false });
        }
    }, [projectId, queryClient, summary]);

    const retry = useMutation({
        mutationFn: ({ episodeId, target, ticket }: { episodeId: string; target: "text" | "render"; ticket: ReturnType<typeof operation.capture> }) => {
            if (!operation.isCurrent(ticket)) throw new Error("作品或账号已切换，请重新操作");
            if (target === "render" && !textConfirmed) {
                const ready = episodeReadiness(episodeId);
                if (!ready?.canRender) throw new Error(mediaBlocker(episodeId) || "本集视频或合成任务尚未就绪");
                return renderDramaEpisode(ticket.projectId, episodeId, { expectedRevision: ready.revision });
            }
            return retryFailedDrama(ticket.projectId, episodeId, target);
        },
        onSuccess: (result, { target, ticket }) => {
            if (!operation.isCurrent(ticket)) return;
            void refresh();
            if (result.jobs > 0) message.success(target === "render" ? "已提交本集成片合成重试" : "已提交本集重试");
            else message.info(target === "render" ? "本集没有可重试的失败合成任务，已刷新最新状态" : "本集没有可重试的失败文字任务，已刷新最新状态");
        },
        onError: (error, { ticket }) => {
            if (operation.isCurrent(ticket)) message.error(error instanceof Error ? error.message : "重试失败");
        },
    });

    const indexParam = search.get("segment");
    const segmentIndex = indexParam !== null && /^\d+$/.test(indexParam) ? Number(indexParam) : undefined;
    const status = search.get("status") || "all";
    const guideStep = summary.guide?.step || summary.production.guideStep;
    const textConfirmed = guideStep === "completed" || !guideStep;
    const canStartStoryboard = (textConfirmed || guideStep === "story") && !episodeAssetsPending(summary, activeEpisodeId);
    const automaticallyStarted = useRef(new Set<string>());
    const storyboard = useMutation({
        mutationFn: ({ episodeId, ticket }: { episodeId: string; ticket: ReturnType<typeof operation.capture> }) => {
            if (!operation.isCurrent(ticket)) throw new Error("作品或账号已切换，请重新操作");
            if (!canStartStoryboard || episodeAssetsPending(summary, episodeId) || busy || media.state.submitting || mediaEditingState.dirty || mediaEditingState.busy) throw new Error("请先完成当前操作再生成分镜");
            const current = queries.find((query) => query.data?.episode.id === episodeId);
            if (!current?.data || current.isError || !needsStoryboard(current.data)) throw new Error("本集状态已更新，请刷新后再操作");
            return ensureDramaEpisodeStoryboard(ticket.projectId, episodeId);
        },
        onSuccess: (detail, { episodeId, ticket }) => {
            if (!operation.isCurrent(ticket)) return;
            queryClient.setQueryData(dramaKeys.episode(projectId, episodeId), detail);
            void refresh();
            message.success("已开始生成本集分镜");
        },
        onError: (error, { ticket }) => {
            if (operation.isCurrent(ticket)) message.error(error instanceof Error ? error.message : "分镜生成未能提交");
        },
    });
    const activeEpisodeQuery = queries[episodes.findIndex((episode) => episode.id === activeEpisodeId)];
    useEffect(() => {
        if (step !== "story" || !userId || !canStartStoryboard || busy || storyboard.isPending || retry.isPending || media.state.submitting || mediaEditingState.dirty || mediaEditingState.busy) return;
        if (!activeEpisodeQuery?.data || activeEpisodeQuery.isError || activeEpisodeQuery.isFetching || !needsStoryboard(activeEpisodeQuery.data)) return;
        const key = JSON.stringify([selectionOwner, activeEpisodeId]);
        if (automaticallyStarted.current.has(key)) return;
        automaticallyStarted.current.add(key);
        storyboard.mutate({ episodeId: activeEpisodeId, ticket: operation.capture() });
    }, [
        step,
        userId,
        canStartStoryboard,
        busy,
        storyboard.isPending,
        storyboard.mutate,
        retry.isPending,
        media.state.submitting,
        mediaEditingState,
        activeEpisodeQuery?.data,
        activeEpisodeQuery?.isError,
        activeEpisodeQuery?.isFetching,
        selectionOwner,
        activeEpisodeId,
        operation,
    ]);
    const readiness = useQuery({
        queryKey: ["drama", projectId, "workflow-readiness", userId, summary.production.revision],
        queryFn: ({ signal }) => getDramaWorkflowReadiness(projectId, signal),
        enabled: Boolean(projectId && userId && (guideStep === "story" || step === "preview")),
        refetchInterval: jobsActive ? 2_500 : false,
    });
    const readinessCurrent = !readiness.isError && readiness.data?.revision === summary.production.revision && readiness.data.guideStep === guideStep;
    const episodeReadiness = (episodeId: string) => {
        if (!readinessCurrent) return undefined;
        const row = readiness.data?.episodes.find((item) => item.episodeId === episodeId);
        const query = queries.find((query) => query.data?.episode.id === episodeId);
        const detail = query?.data;
        return row && detail && !query.isError && row.revision === detail.episode.revision ? row : undefined;
    };
    const videoAllowed = (episodeId: string) => textConfirmed || Boolean(episodeReadiness(episodeId)?.canGenerateVideo);
    const mediaBlocker = (episodeId: string) => {
        if (textConfirmed) return "";
        if (guideStep !== "story") return "请先确认资产文字设定，再推进分集制作";
        if (readiness.isError) return "本集制作状态读取失败，请刷新后再生成";
        return episodeReadiness(episodeId)?.blockingReason || (videoAllowed(episodeId) ? "" : "正在核对本集文字与提示词，请稍后或刷新");
    };
    const openDetail = queries.find((query) => query.data?.episode.id === activeEpisodeId)?.data;
    const currentEpisode = episodes.find((episode) => episode.id === activeEpisodeId);
    const storyboardNotice = step === "story" && currentEpisode ? mediaBlocker(currentEpisode.id) || (guideStep === "story" ? "本集文字已就绪，可独立生成视频；其他集可继续处理。" : "") : "";
    const canPreview = step === "story" && currentEpisode && isWorkflowStepAllowed(summary, "preview", { manualPreview: true, episodeId: currentEpisode.id });
    const selectedLabels = Object.fromEntries(
        queries.flatMap((query) => {
            const detail = query.data;
            return detail ? detail.segments.map((segment) => [segment.id, `第 ${detail.episode.number} 集 · 第 ${segment.index + 1} 段${segment.title ? ` · ${segment.title}` : ""}`]) : [];
        }),
    );
    const selectSegments = (ids: string[], checked: boolean) => {
        const next = new Set(selectionRef.current);
        for (const id of ids) {
            if (checked) next.add(id);
            else next.delete(id);
        }
        if (next.size > 200) {
            message.info("每批最多选择 200 段，请缩小范围");
            return;
        }
        selectionRef.current = next;
        setSelection({ owner: selectionOwner, ids: next });
    };

    const replaceQuery = (episodeId: string | undefined, mutate: (next: URLSearchParams) => void, replace = true, authorizedMediaNavigation = false) => {
        const next = keepWorkflowQuery(search, step);
        mutate(next);
        if (routeEpisodeId || episodeId) {
            const destination = workflowPath(projectId, episodeId, next, step);
            if (authorizedMediaNavigation) {
                const queryStart = destination.indexOf("?");
                onAllowMediaNavigation?.({ pathname: destination.slice(0, queryStart), search: destination.slice(queryStart) });
            }
            navigate(destination, { replace });
        } else setSearch(next, { replace });
    };
    const openSegment = (episodeId: string, index: number | null, shotId?: string) => {
        replaceQuery(
            episodeId,
            (next) => {
                next.delete("editor");
                next.delete("media");
                if (all) next.set("scope", "all");
                else next.delete("scope");
                if (!routeEpisodeId) next.set("episode", episodeId);
                else next.delete("episode");
                if (index === null) {
                    next.delete("segment");
                    next.delete("shot");
                } else {
                    next.set("segment", String(index));
                    next.set("editor", "segment");
                    if (shotId) next.set("shot", shotId);
                    else next.delete("shot");
                }
            },
            index === null,
        );
    };
    const openShot = (episodeId: string, shotId?: string, kind?: "image" | "video" | "audio", authorizedMediaNavigation = false) => {
        replaceQuery(
            episodeId,
            (next) => {
                if (!routeEpisodeId) next.set("episode", episodeId);
                else next.delete("episode");
                const shot = queries.find((query) => query.data?.episode.id === episodeId)?.data?.shots.find((shot) => shot.id === (shotId || search.get("shot")));
                if (shot) next.set("segment", String(shot.segmentIndex));
                if (shotId) {
                    if (!shot) next.delete("segment");
                    next.set("editor", "media");
                    next.set("shot", shotId);
                    if (kind) next.set("media", kind);
                } else {
                    next.delete("editor");
                    next.delete("shot");
                    next.delete("media");
                }
            },
            !shotId,
            authorizedMediaNavigation,
        );
    };
    const closeSegmentEditor = () =>
        replaceQuery(activeEpisodeId, (next) => {
            next.delete("editor");
            next.delete("shot");
            next.delete("media");
        });
    const mediaShot = step === "story" && search.get("editor") === "media" ? openDetail?.shots.find((shot) => shot.id === search.get("shot")) : undefined;
    const mediaSegmentShots = mediaShot ? openDetail?.shots.filter((shot) => shot.segmentIndex === mediaShot.segmentIndex) : undefined;
    const requestPrompt = (episode: DramaEpisodeRow, segment: DramaSegment) => {
        media.requestAction({ action: "segment_prompt", targetId: segment.id, episodeId: episode.id, episodeNumber: episode.number, segmentTitle: segment.title, targetRevision: segment.revision });
    };
    const jumpToJob = (job: DramaJob) => {
        if (mediaEditingState.dirty || mediaEditingState.busy) {
            message.info("请先保存或放弃当前镜头修改，再定位其他任务");
            return;
        }
        void navigateToJob(job);
    };

    return (
        <DramaMediaActionProvider controller={media} projectId={projectId} revision={summary.production.revision} episodeId={activeEpisodeId}>
            <div className={`drama-workflow-production ${embedded ? "is-embedded" : ""}`}>
                {mediaShot ? (
                    <WorkflowShotMediaDialog
                        open
                        presentation="page"
                        projectId={projectId}
                        shot={mediaShot}
                        shots={mediaSegmentShots}
                        segmentLabel={`第 ${mediaShot.segmentIndex + 1} 段`}
                        initialKind={search.get("media") === "video" ? "video" : search.get("media") === "audio" ? "audio" : "image"}
                        onKindChange={(kind) => replaceQuery(mediaShot.episodeId, (next) => next.set("media", kind), true, true)}
                        canOpenVideo={canOpenVideo}
                        onSelectShot={(shot, kind) => openShot(shot.episodeId, shot.id, kind, true)}
                        onClose={() => openShot(mediaShot.episodeId, undefined, undefined, true)}
                        onChanged={() => void refresh()}
                        onDirtyChange={mediaEditingChanged}
                    />
                ) : (
                    <div className="drama-workflow-production-scroll thin-scrollbar">
                        <div className="drama-workflow-production-toolbar">
                            <h2>{step === "preview" ? "视频预览" : "分镜管理"}</h2>
                            <div className="drama-workflow-production-filters">
                                <Select
                                    className="drama-workflow-production-episode-filter"
                                    aria-label="选择集数"
                                    disabled={busy}
                                    value={all ? "all" : activeEpisodeId}
                                    options={[...(step === "preview" ? [{ value: "all", label: "全部集" }] : []), ...selectableEpisodes.map((episode) => ({ value: episode.id, label: `第 ${episode.number} 集 · ${episode.title || "未命名"}` }))]}
                                    onChange={(id: string) =>
                                        replaceQuery(id === "all" ? undefined : id, (next) => {
                                            next.delete("segment");
                                            next.delete("shot");
                                            next.delete("editor");
                                            next.delete("media");
                                            if (id === "all") {
                                                next.set("scope", "all");
                                                next.delete("episode");
                                            } else {
                                                next.delete("scope");
                                                if (!routeEpisodeId) next.set("episode", id);
                                                else next.delete("episode");
                                            }
                                        })
                                    }
                                />
                                {step === "story" ? (
                                    <Select
                                        className="drama-workflow-production-status-filter"
                                        aria-label="筛选当前段的镜头视频状态"
                                        value={status}
                                        options={[
                                            { value: "all", label: "全部状态" },
                                            { value: "draft", label: "待完善" },
                                            { value: "idle", label: "待生成" },
                                            { value: "busy", label: "处理中" },
                                            { value: "ready", label: "已就绪" },
                                            { value: "failed", label: "失败" },
                                            { value: "cancelled", label: "已取消" },
                                            { value: "blocked", label: "等待条件" },
                                            { value: "stale", label: "核对视频版本" },
                                        ]}
                                        onChange={(value: string) =>
                                            replaceQuery(activeEpisodeId || undefined, (next) => {
                                                if (value === "all") next.delete("status");
                                                else next.set("status", value);
                                            })
                                        }
                                    />
                                ) : null}
                                <Button
                                    type="text"
                                    icon={<RefreshCw className="size-4" />}
                                    aria-label="刷新制作进度"
                                    onClick={() => {
                                        void refresh();
                                    }}
                                />
                                <Button icon={<Package className="size-4" />} onClick={() => setExportProjectId(projectId)}>
                                    下载全部素材
                                </Button>
                                {step === "story" ? (
                                    <div className="drama-workflow-production-episode-notices">
                                        {storyboardNotice ? (
                                            <span className="drama-workflow-production-episode-notice" role="status">
                                                {storyboardNotice}
                                            </span>
                                        ) : null}
                                        <div ref={setBatchNoticeMount} className="drama-workflow-production-batch-notices" />
                                    </div>
                                ) : null}
                            </div>
                            {headerActions || step === "story" ? (
                                <div className="drama-workflow-production-guidance" aria-label="制作流程引导">
                                    {headerActions}
                                    {step === "story" ? (
                                        <div role="group" aria-label="已选剧情段批量操作">
                                            <WorkflowBatch
                                                projectId={projectId}
                                                revision={summary.production.revision}
                                                targetIds={[...selected]}
                                                targetLabels={selectedLabels}
                                                actions={textConfirmed || readinessCurrent ? ["segment_prompt", "segment_assets"] : ["segment_prompt"]}
                                                compact
                                                popover
                                                noticeMount={batchNoticeMount}
                                                scopeDescription={`范围：实际已选 ${selected.size} 个剧情段，包含跨筛选与切集保留的选择。`}
                                                onChanged={() => refresh()}
                                                onClearSelection={() => selectSegments([...selected], false)}
                                            />
                                        </div>
                                    ) : null}
                                    {canPreview ? (
                                        <Button
                                            type="primary"
                                            disabled={busy || mediaEditingState.dirty || mediaEditingState.busy}
                                            loading={previewPending}
                                            onClick={() => {
                                                if (onConfirmPreview) onConfirmPreview(currentEpisode.id);
                                                else
                                                    replaceQuery(currentEpisode.id, (next) => {
                                                        for (const key of ["scope", "segment", "shot", "editor", "media", "status"]) next.delete(key);
                                                        next.set("step", "preview");
                                                    });
                                            }}
                                        >
                                            视频预览
                                        </Button>
                                    ) : null}
                                </div>
                            ) : null}
                        </div>
                        {!episodes.length ? (
                            <div className="drama-workflow-production-empty">
                                <Clapperboard className="size-7" />
                                <h3>{step === "preview" ? "还没有可预览的集" : "还没有分集分镜"}</h3>
                                <p>确认正文并完成文字制作后，这里会显示真实的集、段和视频。</p>
                            </div>
                        ) : null}
                        {step === "story"
                            ? visibleEpisodes.map((episode) => {
                                  const query = queries[episodes.findIndex((item) => item.id === episode.id)];
                                  const detail = query?.data;
                                  const episodeCanGenerate = videoAllowed(episode.id);
                                  const scriptError = textFailure(episode, detail);
                                  const current = detail?.episode || episode;
                                  const canRetrySegmentPrompt = !textConfirmed || (current.stage === "prompts" && !current.finalResourceId);
                                  return (
                                      <section key={episode.id} className="drama-workflow-production-episode" aria-label={`第 ${episode.number} 集`}>
                                          {query?.isError ? <WorkspaceErrorState description="本集内容读取失败" onRetry={() => void query.refetch()} /> : null}
                                          {query?.isLoading ? <WorkspaceLoadingState label="正在读取本集分镜" /> : null}
                                          {detail?.storyboardDraft || detail?.storyboardPreview ? <WorkflowStoryboardDraft key={`${projectId}:${detail.episode.id}`} projectId={projectId} detail={detail} onChanged={() => void refresh()} /> : null}
                                          {scriptError ? (
                                              <div className="drama-workflow-production-error" role="alert">
                                                  <strong>第 {episode.number} 集剧本与分镜未就绪</strong>
                                                  <p>{scriptError}</p>
                                                  <Button
                                                      size="small"
                                                      icon={<RefreshCw className="size-3.5" />}
                                                      loading={retry.isPending && retry.variables?.episodeId === episode.id && retry.variables.target === "text"}
                                                      disabled={retry.isPending || !detail || query?.isError}
                                                      onClick={() => retry.mutate({ episodeId: episode.id, target: "text", ticket: operation.capture() })}
                                                  >
                                                      重试本集文字
                                                  </Button>
                                              </div>
                                          ) : null}
                                          {detail && !detail.segments.length && !current.error && !scriptError ? (
                                              <div className="drama-workflow-production-empty">
                                                  <p>
                                                      {needsStoryboard(detail)
                                                          ? storyboard.isError && storyboard.variables?.episodeId === episode.id
                                                              ? "本集分镜未能开始，可重新生成。"
                                                              : "正在准备本集分镜…"
                                                          : detail.jobs.some((job) => job.status === "queued" || job.status === "running")
                                                            ? "正在准备本集剧本与分镜，完成后自动显示"
                                                            : "本集还没有分镜"}
                                                  </p>
                                                  {storyboard.isError && storyboard.variables?.episodeId === episode.id ? <p role="alert">{storyboard.error instanceof Error ? storyboard.error.message : "分镜生成未能提交"}</p> : null}
                                                  {needsStoryboard(detail) ? (
                                                      <Button
                                                          type="primary"
                                                          loading={storyboard.isPending && storyboard.variables?.episodeId === episode.id}
                                                          disabled={!canStartStoryboard || busy || media.state.submitting || mediaEditingState.dirty || mediaEditingState.busy || retry.isPending || storyboard.isPending}
                                                          title={!canStartStoryboard ? "请先完成首次配置并确认主体资产" : undefined}
                                                          onClick={() => storyboard.mutate({ episodeId: episode.id, ticket: operation.capture() })}
                                                      >
                                                          {storyboard.isPending && storyboard.variables?.episodeId === episode.id ? "正在生成分镜…" : "生成分镜"}
                                                      </Button>
                                                  ) : null}
                                              </div>
                                          ) : null}
                                          {detail?.segments.length ? (
                                              <WorkflowStoryboardPage
                                                  summary={summary}
                                                  detail={detail}
                                                  castById={castQuery.byId}
                                                  status={status}
                                                  videoAllowed={episodeCanGenerate}
                                                  onChanged={refresh}
                                                  navigationVersion={navigation.current.version}
                                                  shotEditingUnavailable={Boolean(query?.isError)}
                                                  onOpenShot={(shot, kind) => {
                                                      if (kind !== "video" || canOpenVideo(shot)) openShot(episode.id, shot.id, kind);
                                                  }}
                                                  onEditShot={(shot) => openShot(episode.id, shot.id, "video")}
                                                  onOpenCast={(id) => setCastSelection({ owner: castSelectionOwner, episodeId: episode.id, id })}
                                                  segmentIndex={episode.id === activeEpisodeId ? segmentIndex : undefined}
                                                  onSegmentChange={(index) =>
                                                      replaceQuery(episode.id, (next) => {
                                                          next.set("segment", String(index));
                                                          next.delete("editor");
                                                          next.delete("shot");
                                                          next.delete("media");
                                                          if (all) next.set("scope", "all");
                                                          else next.delete("scope");
                                                          if (!routeEpisodeId) next.set("episode", episode.id);
                                                          else next.delete("episode");
                                                      })
                                                  }
                                                  onOpenSegment={(index) => openSegment(episode.id, index)}
                                                  onWriteSegmentPrompt={canRetrySegmentPrompt ? (segment) => requestPrompt(episode, segment) : undefined}
                                                  selectedSegmentIds={selected}
                                                  onSelectSegments={selectSegments}
                                              />
                                          ) : null}
                                      </section>
                                  );
                              })
                            : null}
                        {step === "preview"
                            ? visibleEpisodes.map((episode) => {
                                  const query = queries[episodes.findIndex((item) => item.id === episode.id)];
                                  const detail = query?.data;
                                  const renderReadiness = episodeReadiness(episode.id);
                                  const renderCount = renderReadiness?.renderVideoCount ?? detail?.shotComposition?.total ?? detail?.segments.length ?? episode.stats.segments;
                                  const renderReady = renderReadiness?.renderReadyVideos ?? detail?.shotComposition?.ready ?? (detail ? readyVideos(detail) : episode.stats.videoReady);
                                  const renderSource = renderReadiness?.renderSource ?? detail?.shotComposition?.source;
                                  const renderUnit = renderSource === "shots" ? "镜" : renderSource === "mixed" ? "个" : "段";
                                  const missing = Math.max(0, renderCount - renderReady);
                                  const failed = renderFailure(episode, detail);
                                  return (
                                      <section key={episode.id} className="drama-workflow-production-episode" aria-label={`第 ${episode.number} 集预览`}>
                                          <header>
                                              <span className="drama-workflow-production-number">{String(episode.number).padStart(2, "0")}</span>
                                              <div>
                                                  <h3>{episode.title || `第 ${episode.number} 集`}</h3>
                                                  <p>
                                                      {renderReady}/{renderCount} {renderUnit}视频就绪
                                                      {failed ? " · 成片合成失败" : ""}
                                                  </p>
                                              </div>
                                              <div className="drama-workflow-production-actions">
                                                  <Button size="small" icon={<Film className="size-3.5" />} onClick={() => replaceQuery(episode.id, (next) => next.set("step", "story"))}>
                                                      回到分镜
                                                  </Button>
                                              </div>
                                          </header>
                                          {query?.isError ? <WorkspaceErrorState description="本集内容读取失败" onRetry={() => void query.refetch()} /> : null}
                                          {query?.isLoading ? <WorkspaceLoadingState label="正在读取本集视频" /> : null}
                                          {failed ? (
                                              <div className="drama-workflow-production-error" role="alert">
                                                  <strong>第 {episode.number} 集成片合成失败</strong>
                                                  <p>{failed}</p>
                                                  <Button
                                                      size="small"
                                                      icon={<RefreshCw className="size-3.5" />}
                                                      loading={retry.isPending && retry.variables?.episodeId === episode.id && retry.variables.target === "render"}
                                                      disabled={retry.isPending || (!textConfirmed && !episodeReadiness(episode.id)?.canRender)}
                                                      onClick={() => retry.mutate({ episodeId: episode.id, target: "render", ticket: operation.capture() })}
                                                  >
                                                      重试本集成片
                                                  </Button>
                                              </div>
                                          ) : null}
                                          {missing > 0 ? (
                                              <div className="drama-workflow-production-notice" role="status">
                                                  <p>
                                                      还有 {missing} {renderUnit}视频未就绪，生成完成后可合成本集。
                                                  </p>
                                                  {renderReadiness?.renderBlockingReason ? <p>{renderReadiness.renderBlockingReason}</p> : null}
                                              </div>
                                          ) : null}
                                          <div className="drama-workflow-production-preview-grid">
                                              <div className="drama-workflow-production-final">
                                                  <SimpleEpisodeFinalCard
                                                      projectId={projectId}
                                                      title={summary.project.name}
                                                      episode={episode}
                                                      detail={detail}
                                                      readiness={renderReadiness}
                                                      unavailable={Boolean(query?.isError)}
                                                      blockingReason={
                                                          renderReadiness
                                                              ? renderReadiness.renderBlockingReason || (renderReadiness.canRender ? "" : renderReadiness.blockingReason || "本集视频或合成任务尚未就绪")
                                                              : mediaBlocker(episode.id) || (!textConfirmed ? "本集视频或合成任务尚未就绪" : "")
                                                      }
                                                      onChanged={refresh}
                                                  />
                                              </div>
                                          </div>
                                      </section>
                                  );
                              })
                            : null}
                        {episodes.length && !all && !currentEpisode ? (
                            <WorkspaceErrorState title="所选集不存在" description="该集可能已被删除，请选择其他集。" onRetry={() => replaceQuery(undefined, (next) => next.set("scope", "all"))} actionLabel="查看全部集" />
                        ) : null}
                    </div>
                )}
                <QueueBar key={`${projectId}:${step}`} projectId={projectId} summary={summary} onJump={(job) => void jumpToJob(job)} />
                {step === "story" ? (
                    <SimpleStudioSegmentEditor
                        summary={summary}
                        detail={openDetail}
                        episodeId={activeEpisodeId}
                        segmentIndex={search.get("editor") === "segment" ? segmentIndex : undefined}
                        shotId={search.get("shot") || undefined}
                        castById={castQuery.byId}
                        onClose={closeSegmentEditor}
                        onNavigate={(index, shotId) => openSegment(activeEpisodeId, index, shotId)}
                        onGenerate={(segment, model) => {
                            if (!currentEpisode) return;
                            if (!videoAllowed(currentEpisode.id)) {
                                message.info(mediaBlocker(currentEpisode.id));
                                return;
                            }
                            closeSegmentEditor();
                            media.requestVideo(currentEpisode, segment, model);
                        }}
                        onOpenCast={(id) => setCastSelection({ owner: castSelectionOwner, episodeId: activeEpisodeId, id })}
                    />
                ) : null}
                {castSelection?.owner === castSelectionOwner ? (
                    <CastEditorDialog
                        key={`${castSelectionOwner}:${castSelection.episodeId}:${castSelection.id}`}
                        summary={summary}
                        episodeId={castSelection.episodeId}
                        cast={castQuery.cast}
                        castId={castSelection.id}
                        onClose={() => setCastSelection(undefined)}
                        onChanged={() => void refresh()}
                    />
                ) : null}
                {exportProjectId === projectId ? <AssetPackageModal key={projectId} open projectId={projectId} episodes={episodes} onClose={() => setExportProjectId(undefined)} /> : null}
                <DramaMediaActionDialog controller={media} />
            </div>
        </DramaMediaActionProvider>
    );
}
