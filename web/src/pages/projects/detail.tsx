import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { App, Button, Dropdown } from "antd";
import { ArrowLeft, Brush, CheckCheck, Clapperboard, FileDown, FileUp, Film, Inbox, Package, Pause, Pencil, Play, ScrollText, Settings2, UsersRound } from "lucide-react";
import { Link, Navigate, useLocation, useNavigate, useParams, useSearchParams } from "react-router";

import { WorkspacePage } from "@/components/layout/workspace-page";
import { dramaTextModelFor } from "@/lib/drama/model-choice";
import { DramaMediaActionProvider } from "./studio/drama-media-action-context";
import { DramaMediaActionDialog } from "./studio/drama-media-action-dialog";
import { useDramaMediaAction } from "./studio/use-drama-media-action";
import { WorkflowBatch } from "./workflow-batch";
import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { WorkspaceErrorState, WorkspaceLoadingState } from "@/components/layout/workspace-state";
import {
    approveDramaEpisode,
    composeDramaEpisode,
    deleteDramaShot,
    insertDramaShot,
    pauseDrama,
    reprocessDramaSegmentVideo,
    rescriptDramaEpisode,
    retryDramaProjectText,
    startDrama,
    updateDramaSegment,
    updateDramaSegmentReferences,
    writeDramaSegmentPrompts,
    updateDramaShot,
    type DramaEpisodeRow,
    formatDramaInboxCount,
    type DramaInboxItem,
    type DramaJob,
    type DramaSegment,
    type DramaShot,
    type DramaShotPatch,
} from "@/services/api/drama";

import { formatCount, formatDuration, sourceFormatOf, StagePips, STAGE_LABEL, STATUS_LABEL } from "./drama-shared";
import { CastPanel, InboxPanel, SettingsPanel } from "./studio/panels";
import { CastEditorDialog } from "./studio/cast-editor-dialog";
import { EpisodeDeleteModal } from "./studio/episode-delete-modal";
import { EpisodeRail } from "./studio/episode-rail";
import { EpisodeRewriteModal, type EpisodeRewriteTarget } from "./studio/episode-rewrite-modal";
import { promptReady, segmentState } from "./studio/segment-parts";
import { EpisodeRenameModal } from "./studio/episode-rename-modal";
import { AddEpisodeModal, type EpisodePlacement } from "./studio/episode-source";
import { StudioOpening } from "./studio/studio-opening";
import { StudioGenesis } from "./studio/genesis";
import { SegmentDialog } from "./studio/segment-dialog";
import { QueueBar } from "./studio/queue-bar";
import { ScriptView } from "./studio/script-view";
import { Storyboard, type EpisodeEmpty } from "./studio/storyboard";
import { dramaKeys, isTypingTarget, useDramaCast, useDramaEpisode, useDramaInvalidate, useDramaSummary, useOpenDramaCanvas } from "./studio/use-studio";
import { progressFillStyle } from "@/lib/progress-fill";
import DramaWorkflowPage from "./workflow";
import { advancedBackTarget, dramaStudioPath, isAdvancedDramaStudio } from "./studio/studio-route";
import { ProjectAssetAudit } from "./studio/project-asset-audit";
import { WorkflowStoryboardDraft } from "./workflow-storyboard-draft";
import { agentPageContextKey, type AgentPageContext } from "@/lib/agent-page-context";
import { StudioSegmentFocus } from "./studio/segment-focus";
import { useGlobalAgentStore } from "@/stores/use-global-agent-store";
import "./drama.css";
import "./studio/pipeline-board.css";

type Tab = "board" | "script" | "final";
type StudioView = "production" | "cast" | "inbox" | "settings";

const PipelineBoard = lazy(() => import("./studio/pipeline-board").then((module) => ({ default: module.PipelineBoard })));
const StudioInspector = lazy(() => import("./studio/studio-inspector").then((module) => ({ default: module.StudioInspector })));
const BatchSettings = lazy(() => import("./studio/batch-settings").then((module) => ({ default: module.BatchSettings })));
const FinalView = lazy(() => import("./studio/final-view").then((module) => ({ default: module.FinalView })));
const AssetImportModal = lazy(() => import("./studio/asset-transfer").then((module) => ({ default: module.AssetImportModal })));
const AssetPackageModal = lazy(() => import("./studio/asset-transfer").then((module) => ({ default: module.AssetPackageModal })));
const ChapterPickerModal = lazy(() => import("./studio/chapter-picker").then((module) => ({ default: module.ChapterPickerModal })));

// 提示条在单行里会截断说明，正文同时放进悬停提示。
const AWAITING_MEDIA_BANNER = {
    title: "剧本与视频提示词已就绪，还没有生成视频",
    text: "核对剧情、镜头和参考图后，进入分镜逐镜生成视频。",
};

export default function DramaStudioPage() {
    const [search] = useSearchParams();
    return isAdvancedDramaStudio(search) ? <AdvancedDramaStudioPage /> : <DramaWorkflowPage />;
}

function AdvancedDramaStudioPage() {
    const { projectId = "", episodeId: routeEpisodeId = "" } = useParams();
    const location = useLocation();
    const navigate = useNavigate();
    const { message } = App.useApp();
    const [searchParams, setSearchParams] = useSearchParams();
    const tab = (["board", "script", "final"].includes(searchParams.get("tab") || "") ? searchParams.get("tab") : "board") as Tab;
    const shotParam = searchParams.get("shot") || "";
    const view = (["cast", "inbox", "settings"].includes(searchParams.get("view") || "") ? searchParams.get("view") : "production") as StudioView;
    const [boardLayout, setBoardLayout] = useState<"pipeline" | "grid">(() => (window.localStorage.getItem("drama-board-layout") === "grid" ? "grid" : "pipeline"));
    const [batchSettings, setBatchSettings] = useState(false);
    const castFocus = searchParams.get("cast") || "";
    const assetView = searchParams.get("assets") === "episodes" ? "episodes" : "library";
    const [rewriting, setRewriting] = useState<EpisodeRewriteTarget | null>(null);
    const [renaming, setRenaming] = useState<DramaEpisodeRow | null>(null);
    const [adding, setAdding] = useState(false);
    const [pickingChapters, setPickingChapters] = useState(false);
    // 有值时“添加一集”弹窗插到这一集前后，否则追加到末尾。
    const [placement, setPlacement] = useState<EpisodePlacement>();
    const [deleting, setDeleting] = useState<DramaEpisodeRow | null>(null);
    const [assetDialog, setAssetDialog] = useState<"export" | "import" | null>(null);
    const [castSelection, setCastSelection] = useState<{ projectId: string; id: string; episodeId: string }>();
    // 窄屏只显示一栏：集列表与制作区用分段切换（宽屏两栏并排，不受影响）。
    const [mobilePane, setMobilePane] = useState<"episodes" | "production">("production");
    const invalidate = useDramaInvalidate(projectId);
    const queryClient = useQueryClient();
    useEffect(() => setCastSelection(undefined), [projectId, location.key]);

    const summaryQuery = useDramaSummary(projectId);
    const summary = summaryQuery.data;
    const media = useDramaMediaAction({ projectId, revision: summary?.production.revision, refreshKey: JSON.stringify(summary?.jobCounts), onChanged: () => invalidate(episodeId) });
    const canvas = useOpenDramaCanvas(summary);
    const episodes = summary?.episodes || [];
    const episodeId = episodes.some((episode) => episode.id === routeEpisodeId) ? routeEpisodeId : (episodes.find((episode) => episode.stage === "review") || episodes.find((episode) => episode.stage !== "done") || episodes[0])?.id || "";
    const episodeRow = episodes.find((episode) => episode.id === episodeId);
    const awaitingCount = episodes.filter((episode) => episode.awaitingMedia).length;
    const running = summary?.production.status === "running";
    const episodeQuery = useDramaEpisode(projectId, view === "settings" ? undefined : episodeRow, Boolean(running || (summary?.jobCounts.running || 0) + (summary?.jobCounts.queued || 0) > 0));
    const detail = episodeQuery.data?.episode.id === episodeId ? episodeQuery.data : undefined;
    const castQuery = useDramaCast(projectId, Boolean(running || (summary?.jobCounts.running || 0) + (summary?.jobCounts.queued || 0) > 0), summary?.production.revision);
    const { cast, byId: castById } = castQuery;
    const shots = useMemo(() => detail?.shots || [], [detail]);
    const currentShot = shots.find((shot) => shot.id === shotParam);

    const openSimpleStudio = useCallback(() => navigate(dramaStudioPath(projectId, routeEpisodeId || episodeId, searchParams, "simple")), [navigate, projectId, routeEpisodeId, episodeId, searchParams]);
    const activePage = useRef<{ projectId: string; episodeId: string } | null>({ projectId, episodeId: routeEpisodeId });
    useEffect(() => {
        activePage.current = { projectId, episodeId: routeEpisodeId };
        return () => {
            activePage.current = null;
        };
    }, [projectId, routeEpisodeId]);
    // 短剧制作台向全局小影助手发布当前页面的资源身份。正文始终由服务端读取，
    // 页面只冻结项目、集和镜头 ID，避免助手拿到切页前的旧脚本继续写入。
    const pageContext = useMemo<AgentPageContext | null>(() => {
        if (!projectId || !episodeId) return null;
        return { kind: "drama", projectId, episodeId, ...(currentShot ? { shotId: currentShot.id } : {}) };
    }, [currentShot, episodeId, projectId]);
    useEffect(() => {
        const store = useGlobalAgentStore.getState();
        if (!pageContext) {
            if (store.page?.context.projectId === projectId) store.setPage(null);
            return;
        }
        store.setPage({
            context: pageContext,
            label: `短剧 · 第 ${episodeRow?.number || "—"} 集${currentShot ? ` · 镜头 ${currentShot.position + 1}` : ""}`,
        });
        const publishedKey = agentPageContextKey(pageContext);
        return () => {
            const current = useGlobalAgentStore.getState().page?.context;
            if (agentPageContextKey(current) === publishedKey) useGlobalAgentStore.getState().setPage(null);
        };
    }, [currentShot, episodeRow?.number, episodeId, pageContext, projectId]);

    const setParams = useCallback(
        (patch: Record<string, string | null>) => {
            if (activePage.current?.projectId !== projectId || activePage.current.episodeId !== routeEpisodeId) return;
            const next = new URLSearchParams(searchParams);
            next.set("mode", "advanced");
            for (const [key, value] of Object.entries(patch)) {
                if (value) next.set(key, value);
                else next.delete(key);
            }
            setSearchParams(next, { replace: true });
        },
        [projectId, routeEpisodeId, searchParams, setSearchParams],
    );
    const discussShot = useCallback(
        (shot: DramaShot) => {
            const context: AgentPageContext = { kind: "drama", projectId, episodeId, shotId: shot.id };
            useGlobalAgentStore.getState().setPage({ context, label: `短剧 · 第 ${episodeRow?.number || "—"} 集 · 镜头 ${shot.position + 1}` });
            setParams({ tab: "script", shot: shot.id, segment: null });
            useGlobalAgentStore.getState().requestPrefill({
                text: `请优化当前短剧制作台的这个分镜。先读取最新镜头内容，再根据我的要求提出或执行修改。项目 ID：${projectId}；集 ID：${episodeId}；镜头 ID：${shot.id}。`,
                displayText: `讨论镜头 ${shot.position + 1}`,
            });
        },
        [episodeId, episodeRow?.number, projectId, setParams],
    );
    const selectEpisode = useCallback(
        (id: string) => {
            navigate({ pathname: `/projects/${projectId}/e/${id}`, search: tab === "board" ? "?mode=advanced" : `?mode=advanced&tab=${tab}` });
        },
        [navigate, projectId, tab],
    );
    const segmentParam = searchParams.get("segment");
    const openSegmentIndex = segmentParam !== null && /^\d+$/.test(segmentParam) ? Number(segmentParam) : undefined;
    // 剧情段弹窗的打开状态放在地址里，刷新或从待处理跳转都能直接回到同一段、同一镜头。
    const openSegment = useCallback((index: number | null, shotId?: string, target?: "prompt") => setParams({ segment: index === null ? null : String(index), shot: index === null ? null : shotId || null, edit: target || null }), [setParams]);
    const openView = useCallback((next: StudioView, extra: Record<string, string | null> = {}) => setParams({ view: next === "production" ? null : next, cast: null, ...extra }), [setParams]);

    // [ / ] 切换上一集 / 下一集。
    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if (isTypingTarget(event.target) || event.metaKey || event.ctrlKey || event.altKey) return;
            if (event.key !== "[" && event.key !== "]") return;
            const index = episodes.findIndex((episode) => episode.id === episodeId);
            const next = episodes[index + (event.key === "]" ? 1 : -1)];
            if (next) selectEpisode(next.id);
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [episodeId, episodes, selectEpisode]);

    const errorMessage = (error: unknown, fallback: string) => message.error(error instanceof Error ? error.message : fallback);
    const toggleRun = useMutation({
        mutationFn: () => (running ? pauseDrama(projectId) : startDrama(projectId)),
        onSuccess: () => {
            invalidate(episodeId);
            message.success(running ? "已暂停，正在运行的任务完成后停止" : "已继续制作");
        },
        onError: (error) => errorMessage(error, "操作失败"),
    });
    const patchShot = useMutation({
        mutationFn: ({ shot, patch }: { shot: DramaShot; patch: DramaShotPatch }) => updateDramaShot(projectId, shot.id, patch),
        onSuccess: () => {
            invalidate(episodeId);
            message.success("分镜已保存；可安全同步的对白已更新到提示词");
        },
        onError: (error) => errorMessage(error, "保存失败"),
    });
    const insertShot = useMutation({
        mutationFn: ({ shot, position }: { shot: DramaShot; position: "before" | "after" | "segment_after" }) => insertDramaShot(projectId, shot.id, position),
        onSuccess: ({ shot }) => {
            invalidate(episodeId);
            setParams({ shot: shot.id });
            message.success("已插入空镜头，原提示词已保留，请核对镜头内容");
        },
        onError: (error) => errorMessage(error, "插入失败"),
    });
    const removeShot = useMutation({
        mutationFn: (shot: DramaShot) => deleteDramaShot(projectId, shot.id),
        onSuccess: () => {
            invalidate(episodeId);
            setParams({ shot: null });
            message.success("已删除镜头，原提示词已保留，请核对镜头内容");
        },
        onError: (error) => errorMessage(error, "删除失败"),
    });
    const saveSegment = useMutation({
        mutationFn: ({ segment, override }: { segment: DramaSegment; override: string }) => updateDramaSegment(projectId, episodeId, segment.index, override, summary?.production.revision),
        onSuccess: async (_, { override }) => {
            await invalidate(episodeId);
            message.success(override ? "已保存完整视频提示词" : "已恢复模型撰写的版本");
        },
        onError: (error) => {
            void invalidate(episodeId);
            errorMessage(error, "保存失败");
        },
    });
    const saveReferences = useMutation({
        mutationFn: ({ segment, patch }: { segment: DramaSegment; patch: Parameters<typeof updateDramaSegmentReferences>[3] }) =>
            // 直接插入和置顶参考校验段版本，普通关联修改校验作品版本。
            updateDramaSegmentReferences(projectId, episodeId, segment.index, { ...patch, expectedRevision: patch.mentionReference || patch.prioritizeReference ? segment.revision : summary?.production.revision }),
        onSuccess: async () => {
            // 二级菜单支持连续添加；等服务端选择刷新后再允许下一次修改。
            await invalidate(episodeId);
            message.success("已保存本段参考与音色选择，请核对提示词中的参考编号");
        },
        onError: (error) => errorMessage(error, "保存失败"),
    });
    const writeSegment = useMutation({
        mutationFn: (indexes: number[]) => writeDramaSegmentPrompts(projectId, episodeId, indexes),
        onSuccess: (result) => {
            invalidate(episodeId);
            message.success(`已开始撰写 ${result.queued} 段视频提示词`);
        },
        onError: (error) => errorMessage(error, "操作失败"),
    });
    const approve = useMutation({
        mutationFn: ({ targetId, existingPromptRevision }: { targetId: string; existingPromptRevision?: number }) =>
            approveDramaEpisode(projectId, targetId, existingPromptRevision === undefined ? undefined : { useExistingPrompts: true, revision: existingPromptRevision }),
        onSuccess: (updated, { targetId, existingPromptRevision }) => {
            queryClient.setQueryData(dramaKeys.episode(projectId, targetId), updated);
            message.success(existingPromptRevision === undefined ? "审阅已通过" : "已沿用本集现有提示词");
        },
        onSettled: (_, __, { targetId }) => invalidate(targetId),
        onError: (error) => errorMessage(error, "确认失败"),
    });

    const reprocessSegment = useMutation({
        mutationFn: (segmentIndex: number) => reprocessDramaSegmentVideo(projectId, episodeId, segmentIndex),
        onSuccess: (_, segmentIndex) => {
            invalidate(episodeId);
            message.success(`正在重新处理第 ${segmentIndex + 1} 段视频`);
        },
        onError: (error) => {
            invalidate(episodeId);
            errorMessage(error, "重新处理失败");
        },
    });
    const rescript = useMutation({
        mutationFn: () => rescriptDramaEpisode(projectId, episodeId),
        onSuccess: (next) => {
            invalidate(episodeId);
            if (!next.shots.length) setParams({ shot: null, segment: null });
            message.success(running ? "正在重新改编本集" : "已继续制作，正在重新改编本集");
        },
        // 剧本已重置但恢复制作被拒（如预算或模型不可用）时，也要刷新到真实状态。
        onError: (error) => {
            invalidate(episodeId);
            errorMessage(error, "操作失败");
        },
    });
    const composeFinal = useMutation({
        mutationFn: () => composeDramaEpisode(projectId, episodeId),
        onSuccess: () => {
            invalidate(episodeId);
            message.success("已提交成片合成任务");
        },
        onError: (error) => {
            invalidate(episodeId);
            errorMessage(error, "合成失败");
        },
    });
    const retry = useMutation({
        // 卡片键只用于显示加载状态，文字重试按作品执行。
        mutationFn: (_groupKey: string | void) => retryDramaProjectText(projectId),
        onSuccess: (result) => {
            invalidate(episodeId);
            if (result.jobs > 0) message.success(`已重新排队 ${result.jobs} 项文字任务`);
            else message.info("没有可重试的文字任务");
        },
        onError: (error) => errorMessage(error, "重试失败"),
    });
    const openPendingGeneration = () => openView("inbox");
    const busy = approve.isPending || rescript.isPending || media.state.submitting || patchShot.isPending || insertShot.isPending || removeShot.isPending || saveSegment.isPending || saveReferences.isPending;

    const openInbox = (item: DramaInboxItem) => {
        if (item.castId) {
            openView("cast", { cast: item.castId, assets: null });
            return;
        }
        if (item.kind === "paused") {
            openView("settings");
            return;
        }
        if (item.episodeId) navigate({ pathname: `/projects/${projectId}/e/${item.episodeId}`, search: item.kind === "segment_failed" ? `?mode=advanced&segment=${item.segmentIndex}` : "?mode=advanced" });
    };
    const jumpToJob = (job: DramaJob) => {
        if (job.episodeId) navigate({ pathname: `/projects/${projectId}/e/${job.episodeId}`, search: "?mode=advanced" });
    };

    // 直接打开草稿的制作台地址时回到创建页，草稿参数都在那里编辑。
    if (summary?.production.hasDraftForm) return <Navigate to={`/projects/new?draft=${encodeURIComponent(summary.project.id)}`} replace />;
    const back = advancedBackTarget(projectId, routeEpisodeId, searchParams);
    if (summaryQuery.isLoading) return <StudioOpening back={back} />;
    if (summaryQuery.isError || !summary)
        return (
            <WorkspacePage>
                <WorkspaceErrorState title="作品不可用" description="作品不存在、已被删除，或当前账号没有访问权限。" actionLabel="返回作品列表" onRetry={() => navigate("/projects")} />
            </WorkspacePage>
        );

    const { production } = summary;
    const runLabel = running ? "暂停" : production.status === "draft" ? "开始制作" : "继续制作";
    const doneEpisodes = episodes.filter((episode) => episode.stage === "done" && !episode.finalStale).length;
    const progress = episodes.length ? doneEpisodes / episodes.length : 0;
    const aspectRatio = production.settings.aspectRatio;
    const sampleReview = production.settings.reviewMode === "sample" && !production.sampleApproved && detail?.episode.number === 1 && detail.episode.stage === "done" && !detail.episode.finalStale;
    const rewriteReview = detail?.episode.rewriteReviewRequired === true;
    const pendingPrompts = detail?.segments.filter((segment) => !promptReady(segment)) ?? [];
    const allPromptsReady = Boolean(detail?.segments.length) && pendingPrompts.length === 0;
    const canApproveRewrite = rewriteReview && allPromptsReady && (detail.episode.stage === "prompts" || detail.episode.stage === "review");
    const reviewing = sampleReview || canApproveRewrite || (!rewriteReview && production.settings.reviewMode === "every" && detail?.episode.stage === "review" && !detail.episode.approved && allPromptsReady);
    const rewritingScript = rewriteReview && detail.episode.stage === "script";
    const scriptWork = rewritingScript ? (detail.jobs.find((job) => job.kind === "script") ?? detail.scriptJob) : undefined;
    const scriptFailed = rewritingScript && scriptWork?.status === "failed";
    const canUseExistingPrompts = scriptFailed && Boolean(shots.length) && allPromptsReady && !detail.jobs.some((job) => job.kind === "segment_prompt");
    const promptToReview = pendingPrompts.find((segment) => segment.promptStatus !== "queued" && segment.promptStatus !== "running") ?? pendingPrompts[0];
    const promptReviewAction = promptToReview ? { label: `查看第 ${promptToReview.index + 1} 段提示词`, run: () => setParams({ tab: "board", segment: String(promptToReview.index), shot: null, edit: "prompt" }) } : undefined;
    const reviewBanner = sampleReview
        ? { title: "第 1 集样片已完成，确认画风与角色形象", text: "样片确认后，可在其他集的分镜页逐镜制作。" }
        : rewriteReview
          ? { title: "本集重写稿已就绪", text: "核对新稿后可继续逐镜制作。" }
          : { title: "本集视频提示词已就绪，等待你的确认", text: "核对提示词和参考图后，进入分镜逐镜生成视频。" };
    const awaitingBanner = episodeRow && episodeRow.stats.promptReady < episodeRow.stats.segments ? { title: "部分段的提示词已就绪", text: "可以继续编辑镜头，缺少的提示词可以单独撰写。" } : AWAITING_MEDIA_BANNER;
    let rewriteProgress: { title: string; text: string; action?: { label: string; run: () => void } } | undefined;
    if (rewriteReview && !canApproveRewrite) {
        if (rewritingScript) {
            if (scriptFailed) {
                const continueText = production.settings.mediaMode === "manual" && !episodeRow?.mediaReleased ? "沿用后可手动开始生成视频。" : "沿用后，作品按当前设置继续制作。";
                rewriteProgress = {
                    title: "本集分镜重写失败",
                    text: [scriptWork?.error || detail.episode.error, canUseExistingPrompts ? continueText : "当前展示的是上一次的分镜和提示词。"].filter(Boolean).join(" "),
                    action: canUseExistingPrompts
                        ? { label: "沿用现有提示词", run: () => approve.mutate({ targetId: detail.episode.id, existingPromptRevision: detail.episode.revision }) }
                        : (promptReviewAction ?? (!detail.segments.length && episodeRow ? { label: "重新提交分镜重写", run: () => setRewriting({ episode: episodeRow, scope: "storyboard_and_prompts" }) } : undefined)),
                };
            } else if (scriptWork?.status === "queued" || scriptWork?.status === "running") {
                rewriteProgress = {
                    title: scriptWork.status === "queued" ? "本集分镜重写排队中" : "正在重写本集分镜",
                    text: scriptWork.wait || "新分镜和各段提示词就绪后即可确认。",
                };
            } else {
                rewriteProgress = {
                    title: "本集分镜重写尚未完成",
                    text: detail.episode.error || "当前展示的是上一次的分镜和提示词。",
                    action: episodeRow ? { label: "重新提交分镜重写", run: () => setRewriting({ episode: episodeRow, scope: "storyboard_and_prompts" }) } : undefined,
                };
            }
        } else if (promptToReview) {
            const status = promptToReview.promptStatus === "ready" ? "提示词缺少正文" : segmentState(promptToReview).label;
            rewriteProgress = {
                title: "本集提示词尚未全部就绪",
                text: `${detail.segments.length - pendingPrompts.length}/${detail.segments.length} 段已就绪。第 ${promptToReview.index + 1} 段 · ${status}`,
                action: promptReviewAction,
            };
        } else {
            rewriteProgress = { title: "本集重写尚未完成", text: detail.episode.error || "分镜与各段提示词就绪后即可确认。" };
        }
    }

    // 手动模式下流水线可能在“运行”却无事可做：明确告诉用户在等他放行。
    const waitingForMedia = awaitingCount > 0 && !(summary.jobCounts.running || summary.jobCounts.queued) && production.status === "running";
    const draft = detail?.storyboardDraft;
    const scriptJob = detail?.scriptJob;
    // 补齐末尾剧情段后，首次编排的旧错误已经可以通过应用新稿解决。
    const recoveredDraft =
        detail &&
        draft &&
        (draft.tailCompleted || draft.recovered) &&
        !draft.stale &&
        !draft.blocked &&
        draft.shots.length > 0 &&
        !detail.storyboardPreview &&
        detail.episode.stage === "script" &&
        detail.episode.shotCount === 0 &&
        scriptJob?.status === "failed" &&
        scriptJob.id === draft.id &&
        (!detail.episode.error || detail.episode.error === scriptJob.error);
    const episodeError = recoveredDraft ? "" : detail?.episode.error;
    // 本集还没有镜头时按真实状态说明：失败、暂停、未开始、排队都不能显示成“正在编写”。
    const episodeEmpty: EpisodeEmpty = recoveredDraft
        ? { title: "本集分镜新稿待应用", text: "请在上方预览新稿，确认剧情段和镜头后应用。", active: false }
        : episodeError
          ? {
                title: "本集剧本编写失败",
                text: "失败原因见上方提示。可以重新改编本集，或在底部队列重试失败文字。",
                active: false,
                action: (
                    <Button type="primary" loading={rescript.isPending} onClick={() => rescript.mutate()}>
                        重新改编本集
                    </Button>
                ),
            }
          : production.status === "paused"
            ? {
                  title: "制作已暂停，本集剧本还没开始写",
                  text: "继续制作后会立即为本集编写剧本与分镜。",
                  active: false,
                  action: (
                      <Button type="primary" icon={<Play className="size-4" />} loading={toggleRun.isPending} onClick={() => toggleRun.mutate()}>
                          继续制作
                      </Button>
                  ),
              }
            : production.status === "draft"
              ? { title: "制作还没开始", text: "点击右上角“开始制作”后按集编写剧本与分镜。", active: false }
              : detail?.episode.stage === "queued"
                ? { title: "排队等待改编", text: "同时只改编少量集，前面的集写完剧本后会自动开始本集。", active: false }
                : { title: "正在编写剧本与分镜", text: "分镜完成后，可以逐镜生成视频。", active: true };
    const sampleWaiting = production.settings.reviewMode === "sample" && !production.sampleApproved && episodeRow && episodeRow.number !== 1 && ["prompts", "review", "video"].includes(episodeRow.stage);
    const hasBoard = tab === "board" && Boolean(detail?.shots.length && detail.segments.length);
    const pipeline = hasBoard && boardLayout === "pipeline";
    const showInspector = hasBoard && boardLayout === "grid";
    const boardViewControl = (
        <SegmentedControl<"pipeline" | "grid">
            size="sm"
            ariaLabel="片场视图"
            value={boardLayout}
            onChange={(value) => {
                setBoardLayout(value);
                window.localStorage.setItem("drama-board-layout", value);
            }}
            options={[
                { value: "pipeline", label: "流水线" },
                { value: "grid", label: "卡片网格" },
            ]}
        />
    );

    return (
        <DramaMediaActionProvider controller={media} projectId={projectId} revision={summary.production.revision} episodeId={episodeId}>
            <WorkspacePage className="!overflow-hidden" fluid scroll={false}>
                <StudioSegmentFocus className="drama-root drama-studio" episodeId={episodeId} openIndex={openSegmentIndex}>
                    <header className="drama-topbar">
                        <Link to={back.to} replace viewTransition className="product-icon-button" aria-label={back.label} title={back.label}>
                            <ArrowLeft className="size-4" />
                        </Link>
                        <div className="drama-topbar-title">
                            <h1 title={summary.project.name}>{summary.project.name}</h1>
                            {waitingForMedia ? (
                                <span className="drama-chip is-ready">
                                    <span className="drama-dot" />
                                    剧本就绪 · 待生成视频
                                </span>
                            ) : (
                                <span className={`drama-chip is-${production.status}`}>
                                    <span className="drama-dot" />
                                    {STATUS_LABEL[production.status]}
                                </span>
                            )}
                        </div>
                        {episodes.length ? (
                            <div className="drama-topbar-progress">
                                <span className="drama-meter" aria-label={`成片进度 ${Math.round(progress * 100)}%`}>
                                    <span style={progressFillStyle(Math.max(progress * 100, 2))} />
                                </span>
                                <span>
                                    {doneEpisodes}/{episodes.length} 集成片{production.planDone ? "" : " · 分集中"}
                                </span>
                                <span>· {formatCount(production.chapterCount)} 章原文</span>
                            </div>
                        ) : null}
                        <nav className="drama-nav" aria-label="制作台视图">
                            <button type="button" className="drama-nav-item" aria-current={view === "production" ? "page" : undefined} onClick={() => openView("production")}>
                                <Clapperboard className="size-4" />
                                制作
                            </button>
                            <button type="button" className="drama-nav-item" aria-current={view === "cast" ? "page" : undefined} onClick={() => openView("cast")}>
                                <UsersRound className="size-4" />
                                设定{summary.castCount ? <span className="drama-nav-count">{summary.castCount}</span> : null}
                            </button>
                            <button type="button" className="drama-nav-item" aria-current={view === "inbox" ? "page" : undefined} onClick={() => openView("inbox")}>
                                <Inbox className="size-4" />
                                待处理{(summary.inboxCount ?? summary.inbox.length) ? <span className="drama-nav-count is-alert">{formatDramaInboxCount(summary.inboxCount ?? summary.inbox.length)}</span> : null}
                            </button>
                            <button type="button" className="drama-nav-item" aria-current={view === "settings" ? "page" : undefined} onClick={() => openView("settings")}>
                                <Settings2 className="size-4" />
                                设置
                            </button>
                        </nav>
                        {/* 窄屏只保留图标（全部生成保留集数），文字由 aria-label 与 title 提供。 */}
                        <div className="drama-topbar-actions" role="group" aria-label="制作操作">
                            <Button onClick={openSimpleStudio}>简易制作台</Button>
                            <button type="button" className="drama-batch-trigger" aria-label="批产设置" title="批产设置" onClick={() => setBatchSettings(true)}>
                                <Settings2 aria-hidden="true" />
                                <strong>批产设置</strong>
                            </button>
                            <Dropdown
                                trigger={["click"]}
                                placement="bottomRight"
                                menu={{
                                    items: [
                                        { key: "export", icon: <FileDown className="size-3.5" />, label: "一键打包全部资产", onClick: () => setAssetDialog("export") },
                                        { key: "import", icon: <FileUp className="size-3.5" />, label: "导入资产包", onClick: () => setAssetDialog("import") },
                                    ],
                                }}
                            >
                                <Button icon={<Package className="size-4" />} aria-label="资产包" title="打包导出设定、视频与提示词，或把资产包套用到本作品">
                                    <span className="drama-topbar-action-label">资产包</span>
                                </Button>
                            </Dropdown>
                            <Button icon={<Brush className="size-4" />} loading={canvas.opening === "canvas"} onClick={() => void canvas.open()} aria-label="精修画布" title="打开这部短剧的精修画布：投送设定、剧情段或成片，精修后采用回短剧">
                                <span className="drama-topbar-action-label">精修画布</span>
                            </Button>
                            {awaitingCount ? (
                                <Button icon={<Play className="size-4" />} onClick={openPendingGeneration} aria-label={`待生成内容 · ${awaitingCount} 集`} title={`待生成内容 · ${awaitingCount} 集`}>
                                    <span className="drama-topbar-action-label">待生成内容 · </span>
                                    {awaitingCount} 集
                                </Button>
                            ) : null}
                            {production.status !== "completed" ? (
                                <Button
                                    type={running ? "default" : "primary"}
                                    icon={running ? <Pause className="size-4" /> : <Play className="size-4" />}
                                    loading={toggleRun.isPending}
                                    onClick={() => toggleRun.mutate()}
                                    aria-label={runLabel}
                                    title={runLabel}
                                >
                                    <span className="drama-topbar-action-label">{runLabel}</span>
                                </Button>
                            ) : null}
                        </div>
                    </header>

                    {view === "cast" ? (
                        <section className="drama-assets-workspace" aria-label="项目资产">
                            <div className="drama-assets-workspace-head">
                                <SegmentedControl<"library" | "episodes">
                                    ariaLabel="项目资产视图"
                                    value={assetView}
                                    onChange={(value) => setParams({ assets: value === "episodes" ? "episodes" : null, cast: null })}
                                    options={[
                                        { label: "资产库", value: "library" },
                                        { label: "按集核查", value: "episodes" },
                                    ]}
                                />
                            </div>
                            {castQuery.isLoading ? (
                                <WorkspaceLoadingState label="正在读取项目资产" />
                            ) : castQuery.isError ? (
                                <WorkspaceErrorState title="项目资产读取失败" description="当前无法核对资产配置，请重试。" onRetry={() => void castQuery.refetch()} />
                            ) : assetView === "episodes" ? (
                                <ProjectAssetAudit
                                    projectId={projectId}
                                    episodes={episodes}
                                    cast={cast}
                                    activeEpisodeId={episodeId}
                                    onOpenCast={(id) => setParams({ assets: null, cast: id })}
                                    onOpenSegment={(id, index) => navigate({ pathname: "/projects/" + projectId + "/e/" + id, search: "?mode=advanced&segment=" + index })}
                                />
                            ) : (
                                <CastPanel
                                    projectId={projectId}
                                    cast={cast}
                                    ratios={{ character: production.settings.assets.characterRatio }}
                                    focusId={castFocus}
                                    retrying={retry.isPending}
                                    assetsPending={production.settings.mediaMode === "manual" && !production.assetsReleased}
                                    releasing={media.state.submitting}
                                    onReleaseAssets={() => openView("cast")}
                                    onFocus={(id) => setParams({ cast: id })}
                                    onRetry={() => retry.mutate()}
                                    onChanged={() => invalidate(episodeId)}
                                    onOpenCanvas={(castId) => void canvas.open({ kind: "cast", castId })}
                                    canvasOpening={canvas.opening?.startsWith("cast:") ? canvas.opening.slice("cast:".length) : undefined}
                                />
                            )}
                        </section>
                    ) : view === "inbox" ? (
                        <InboxPanel
                            projectId={projectId}
                            revision={production.revision}
                            onChanged={() => invalidate(episodeId)}
                            items={summary.inbox}
                            failureCount={summary.inboxFailureCount}
                            castById={castById}
                            retrying={retry.isPending}
                            retryingGroup={retry.isPending ? retry.variables || "" : ""}
                            releasing={media.state.submitting}
                            onRetryAll={() => retry.mutate()}
                            onRetryGroup={(key) => retry.mutate(key)}
                            onOpen={openInbox}
                            onOpenSettings={() => openView("settings")}
                            onReleaseAll={openPendingGeneration}
                        />
                    ) : view === "settings" ? (
                        <SettingsPanel projectId={projectId} summary={summary} cast={cast} onChanged={() => invalidate()} />
                    ) : !episodes.length ? (
                        <StudioGenesis summary={summary} />
                    ) : (
                        <div className={`drama-body ${showInspector ? "" : "is-inspector-hidden"} ${pipeline ? "is-pipeline" : ""} ${openSegmentIndex !== undefined ? "is-covered" : ""}`} data-mobile-pane={mobilePane}>
                            <div className="drama-mobile-tabs">
                                <SegmentedControl<"episodes" | "production">
                                    block
                                    size="sm"
                                    ariaLabel="切换集列表与制作区"
                                    value={mobilePane}
                                    onChange={setMobilePane}
                                    options={[
                                        { label: `剧集 · ${episodes.length}`, value: "episodes" },
                                        { label: "制作", value: "production" },
                                    ]}
                                />
                            </div>
                            <EpisodeRail
                                episodes={episodes}
                                currentId={episodeId}
                                planning={!production.planDone}
                                onSelect={(id) => {
                                    selectEpisode(id);
                                    setMobilePane("production");
                                }}
                                onAdd={() => {
                                    setPlacement(undefined);
                                    setAdding(true);
                                }}
                                onInsert={(episode, position) => {
                                    setPlacement({ anchorId: episode.id, anchorNumber: episode.number, position });
                                    setAdding(true);
                                }}
                                onRename={setRenaming}
                                onRewrite={(episode, scope) => setRewriting({ episode, scope })}
                                onAddChapters={production.reservedChapterCount ? () => setPickingChapters(true) : undefined}
                                onDelete={setDeleting}
                            />
                            <main className="drama-main">
                                {episodeRow ? (
                                    <div className="drama-ep-header">
                                        <div className="drama-ep-heading">
                                            <div className="drama-eyebrow">
                                                第 {episodeRow.number} 集 · {STAGE_LABEL[episodeRow.stage]}
                                            </div>
                                            <h2 title={episodeRow.title}>
                                                {episodeRow.title}
                                                <button type="button" className="drama-title-edit" aria-label="重命名本集" onClick={() => setRenaming(episodeRow)}>
                                                    <Pencil className="size-3.5" />
                                                </button>
                                            </h2>
                                            <p>
                                                <span>{episodeRow.shotCount} 镜</span>
                                                {episodeRow.durationMs ? <span>{formatDuration(episodeRow.durationMs)}</span> : null}
                                                <StagePips episode={episodeRow} size="md" />
                                            </p>
                                        </div>
                                        <div className="drama-tabs" role="tablist" aria-label="视图">
                                            <button type="button" role="tab" className="drama-tab" aria-selected={tab === "script"} onClick={() => setParams({ tab: "script" })}>
                                                <ScrollText className="size-3.5" />
                                                剧本
                                            </button>
                                            <button type="button" role="tab" className="drama-tab" aria-selected={tab === "board"} onClick={() => setParams({ tab: null })}>
                                                <Clapperboard className="size-3.5" />
                                                分镜
                                            </button>
                                            <button type="button" role="tab" className="drama-tab" aria-selected={tab === "final"} onClick={() => setParams({ tab: "final" })}>
                                                <Film className="size-3.5" />
                                                成片
                                            </button>
                                        </div>
                                        <Button
                                            size="small"
                                            icon={<Brush className="size-3.5" />}
                                            disabled={!episodeRow.stats.segments}
                                            loading={canvas.opening === `episode:${episodeRow.id}`}
                                            onClick={() => void canvas.open({ kind: "episode", episodeId: episodeRow.id })}
                                            title={episodeRow.stats.segments ? "把本集全部剧情段投送到精修画布" : "本集还没有剧情段"}
                                        >
                                            在画布中打开本集
                                        </Button>
                                    </div>
                                ) : null}
                                <div className="drama-banners">
                                    {production.status === "paused" ? (
                                        <div className="drama-banner">
                                            <div className="drama-banner-text">
                                                <strong>制作已暂停</strong>
                                                <span title={production.pauseReason || undefined}>{production.pauseReason || "不会再派发新的生成任务；重新改编、生成视频或重试会自动继续制作。"}</span>
                                            </div>
                                            <Button size="small" type="primary" icon={<Play className="size-3.5" />} loading={toggleRun.isPending} onClick={() => toggleRun.mutate()}>
                                                继续制作
                                            </Button>
                                        </div>
                                    ) : null}
                                    {rewriteProgress ? (
                                        <div className={`drama-banner${scriptFailed ? " is-error" : " is-info"}`}>
                                            <div className="drama-banner-text" title={`${rewriteProgress.title}\n${rewriteProgress.text}`}>
                                                <strong>{rewriteProgress.title}</strong>
                                                <span>{rewriteProgress.text}</span>
                                            </div>
                                            {rewriteProgress.action ? (
                                                <Button type={canUseExistingPrompts ? "primary" : "default"} loading={approve.isPending} disabled={busy} onClick={rewriteProgress.action.run}>
                                                    {rewriteProgress.action.label}
                                                </Button>
                                            ) : null}
                                        </div>
                                    ) : null}
                                    {episodeRow?.awaitingMedia && !rewriteReview ? (
                                        <div className="drama-banner is-ready">
                                            <Clapperboard className="size-5 shrink-0 text-[var(--workspace-accent)]" />
                                            <div className="drama-banner-text" title={`${awaitingBanner.title}\n${awaitingBanner.text}`}>
                                                <strong>{awaitingBanner.title}</strong>
                                                <span>{awaitingBanner.text}</span>
                                            </div>
                                            <div className="flex shrink-0 gap-2">
                                                {tab !== "script" ? <Button onClick={() => setParams({ tab: "script" })}>看剧本与原文</Button> : null}
                                                {detail?.segments.length ? (
                                                    <WorkflowBatch
                                                        compact
                                                        projectId={projectId}
                                                        episodeId={episodeRow.id}
                                                        revision={production.revision}
                                                        targetIds={detail.segments.map((segment) => segment.id)}
                                                        actions={["segment_assets"]}
                                                        disabled={busy}
                                                        onChanged={() => invalidate(episodeId)}
                                                    />
                                                ) : (
                                                    <Button onClick={() => setParams({ tab: "board" })}>查看本集分镜</Button>
                                                )}
                                            </div>
                                        </div>
                                    ) : null}
                                    {reviewing ? (
                                        <div className="drama-banner is-info">
                                            <CheckCheck className="size-5 shrink-0 text-[var(--workspace-accent)]" />
                                            <div className="drama-banner-text" title={`${reviewBanner.title}\n${reviewBanner.text}`}>
                                                <strong>{reviewBanner.title}</strong>
                                                <span>{reviewBanner.text}</span>
                                            </div>
                                            <Button type="primary" loading={approve.isPending} onClick={() => approve.mutate({ targetId: episodeId }, sampleReview || rewriteReview ? undefined : { onSuccess: () => setParams({ tab: "board" }) })}>
                                                {sampleReview ? "确认样片" : rewriteReview ? "确认本集新稿" : "确认并进入分镜"}
                                            </Button>
                                        </div>
                                    ) : null}
                                    {sampleWaiting ? (
                                        <div className="drama-banner is-info">
                                            <div className="drama-banner-text">
                                                <strong>剧本已就绪，等待样片确认</strong>
                                                <span>第 1 集样片确认后，可在本集分镜页逐镜生成视频。</span>
                                            </div>
                                            <Button size="small" onClick={() => selectEpisode(episodes[0].id)}>
                                                去看样片
                                            </Button>
                                        </div>
                                    ) : null}
                                    {episodeError ? (
                                        <div className="drama-banner is-error">
                                            <div className="drama-banner-text">
                                                <strong>本集遇到问题</strong>
                                                <span>{episodeError}</span>
                                            </div>
                                            <span className="text-[var(--fs-tiny)] text-foreground/50">文字可在底部队列重试；图片与视频在对应生成位置重试。</span>
                                        </div>
                                    ) : null}
                                </div>
                                <div className={`drama-scroll thin-scrollbar${tab === "final" ? " drama-cut-host" : ""}`}>
                                    {detail && (detail.storyboardDraft || detail.storyboardPreview) ? (
                                        <WorkflowStoryboardDraft key={`${projectId}:${detail.episode.id}`} projectId={projectId} detail={detail} onChanged={() => void invalidate(episodeId)} />
                                    ) : null}
                                    {!detail ? (
                                        <WorkspaceLoadingState label="正在读取本集" rows={2} />
                                    ) : tab === "board" ? (
                                        pipeline ? (
                                            <Suspense fallback={<WorkspaceLoadingState label="正在读取流水线" rows={2} />}>
                                                <PipelineBoard
                                                    key={episodeId}
                                                    detail={detail}
                                                    castById={castById}
                                                    settings={production.settings}
                                                    busy={busy || writeSegment.isPending}
                                                    onSettings={() => setBatchSettings(true)}
                                                    viewControl={boardViewControl}
                                                    onOpenStoryboard={() => navigate(dramaStudioPath(projectId, episodeId, new URLSearchParams({ step: "story" }), "simple"))}
                                                    actions={{
                                                        onOpen: openSegment,
                                                        onWrite: (indexes) => writeSegment.mutate(indexes),
                                                        onPatch: (shot, patch) => patchShot.mutateAsync({ shot, patch }),
                                                        onDelete: (shot) => removeShot.mutate(shot),
                                                        onInsert: (shot, position) => insertShot.mutate({ shot, position }),
                                                        onRecover: (index) => reprocessSegment.mutate(index),
                                                        onSave: (segment, override) => saveSegment.mutateAsync({ segment, override }),
                                                        onReferences: (segment, patch) => saveReferences.mutateAsync({ segment, patch }),
                                                    }}
                                                />
                                            </Suspense>
                                        ) : (
                                            <>
                                                {hasBoard && <div className="drama-board-layout">{boardViewControl}</div>}
                                                <Storyboard
                                                    key={episodeId}
                                                    shots={shots}
                                                    segments={detail.segments}
                                                    aspectRatio={aspectRatio}
                                                    castById={castById}
                                                    busy={busy}
                                                    keyboardEnabled={openSegmentIndex === undefined && view === "production"}
                                                    onOpen={openSegment}
                                                    onReprocess={(index) => reprocessSegment.mutate(index)}
                                                    reprocessing={reprocessSegment.isPending ? reprocessSegment.variables : undefined}
                                                    onWritePrompts={(indexes) => writeSegment.mutate(indexes)}
                                                    empty={episodeEmpty}
                                                />
                                            </>
                                        )
                                    ) : tab === "script" ? (
                                        <ScriptView
                                            projectId={projectId}
                                            detail={detail}
                                            storyboard={production.settings.storyboard}
                                            expectedRevision={production.revision}
                                            currentId={currentShot?.id || ""}
                                            busy={busy}
                                            onCurrent={(id) => setParams({ shot: id })}
                                            onRescript={() => rescript.mutate()}
                                            onPatchShot={(shot, patch) => patchShot.mutate({ shot, patch })}
                                            onInsertShot={(shot, position) => insertShot.mutate({ shot, position })}
                                            onDeleteShot={(shot) => removeShot.mutate(shot)}
                                            onDiscussShot={discussShot}
                                            onSourceSaved={(again) => {
                                                invalidate(episodeId);
                                                if (again) rescript.mutate();
                                            }}
                                            empty={episodeEmpty}
                                        />
                                    ) : (
                                        <Suspense fallback={<span role="status">正在打开成片…</span>}>
                                            <FinalView
                                                key={`${projectId}:${detail.episode.id}`}
                                                onOpenStudio={() => setParams({ tab: null, segment: null, shot: null })}
                                                onFinalSaved={() => void invalidate(episodeId)}
                                                projectId={projectId}
                                                title={summary.project.name}
                                                detail={detail}
                                                aspectRatio={aspectRatio}
                                                onCompose={() => composeFinal.mutate()}
                                                composing={composeFinal.isPending}
                                                onOpenSegment={(index) => setParams({ tab: null, segment: String(index), shot: null })}
                                            />
                                        </Suspense>
                                    )}
                                </div>
                            </main>
                            {showInspector && detail && (
                                <Suspense fallback={null}>
                                    <StudioInspector
                                        detail={detail}
                                        onEditPrompt={(segment) => openSegment(segment.index, undefined, "prompt")}
                                        onOpenAssets={(castId) => (castId ? setCastSelection({ projectId, episodeId, id: castId }) : openView("cast", { assets: "episodes", segment: null, shot: null, edit: null }))}
                                    />
                                </Suspense>
                            )}
                            <SegmentDialog
                                focusPrompt={searchParams.get("edit") === "prompt"}
                                detail={tab === "board" ? detail : undefined}
                                segmentIndex={openSegmentIndex}
                                shotId={currentShot?.id}
                                castById={castById}
                                aspectRatio={aspectRatio}
                                busy={busy}
                                writing={writeSegment.isPending}
                                onClose={() => openSegment(null)}
                                onNavigate={openSegment}
                                onPatchShot={(shot, patch) => patchShot.mutate({ shot, patch })}
                                onInsertShot={(shot, position) => insertShot.mutate({ shot, position })}
                                onDeleteShot={(shot) => removeShot.mutate(shot)}
                                onDiscussShot={discussShot}
                                promptModel={dramaTextModelFor(production.settings.models, "promptText")}
                                onOpenAssets={() => openView("cast", { assets: "episodes", segment: null, shot: null })}
                                onSavePrompt={(segment, override) => saveSegment.mutateAsync({ segment, override })}
                                onSaveReferences={(segment, patch) => saveReferences.mutateAsync({ segment, patch })}
                                onWritePrompt={(segment) => writeSegment.mutate([segment.index])}
                                reprocessing={reprocessSegment.isPending}
                                onReprocess={(segment) => reprocessSegment.mutate(segment.index)}
                                videoResolution={production.settings.videoResolution}
                                onOpenCast={(id) => setCastSelection({ projectId, id, episodeId })}
                                onOpenCanvas={(segment, target) => void canvas.open({ kind: "segment", episodeId, segmentIndex: segment.index }, target)}
                                onChanged={() => void invalidate(episodeId)}
                                canvasEditorMenu
                                canvasOpening={Boolean(canvas.opening?.startsWith("segment:"))}
                            />
                        </div>
                    )}

                    {castSelection?.projectId === projectId ? (
                        <CastEditorDialog
                            key={`${projectId}:${castSelection.episodeId}:${castSelection.id}`}
                            summary={summary}
                            cast={cast}
                            castId={castSelection.id}
                            appearanceEpisodeId={castSelection.episodeId}
                            onClose={() => setCastSelection(undefined)}
                            onChanged={() => {
                                void invalidate();
                                void queryClient.invalidateQueries({ queryKey: dramaKeys.episodes(projectId) });
                            }}
                        />
                    ) : null}
                    <QueueBar projectId={projectId} summary={summary} retrying={retry.isPending} onRetry={() => retry.mutate()} onJump={jumpToJob} />
                    {batchSettings && (
                        <Suspense fallback={null}>
                            <BatchSettings
                                key={projectId}
                                projectId={projectId}
                                production={production}
                                onClose={() => setBatchSettings(false)}
                                onChanged={() => void invalidate(episodeId)}
                                onAdvanced={() => {
                                    setBatchSettings(false);
                                    openView("settings");
                                }}
                            />
                        </Suspense>
                    )}
                    <AddEpisodeModal
                        open={adding}
                        projectId={projectId}
                        expectedRevision={production.revision}
                        nextNumber={placement ? placement.anchorNumber + (placement.position === "after" ? 1 : 0) : (episodes[episodes.length - 1]?.number || 0) + 1}
                        placement={placement}
                        defaultFormat={sourceFormatOf((placement ? episodes.find((episode) => episode.id === placement.anchorId) : episodes[episodes.length - 1])?.sourceFormat)}
                        blockedReason={production.planDone ? undefined : `前面的章节还在分集规划，完成后才能${placement ? "插入" : "追加"}新的一集。`}
                        onClose={() => setAdding(false)}
                        onAdded={(id) => {
                            setAdding(false);
                            invalidate(id, { renumbered: Boolean(placement) });
                            selectEpisode(id);
                        }}
                    />
                    {rewriting ? (
                        <EpisodeRewriteModal
                            key={`${rewriting.episode.id}:${rewriting.scope}`}
                            projectId={projectId}
                            target={rewriting}
                            settings={production.settings}
                            paused={production.status === "paused"}
                            onClose={() => setRewriting(null)}
                            onQueued={() => {
                                void invalidate(rewriting.episode.id);
                                if (rewriting.episode.id === episodeId) setParams({ shot: null, segment: null });
                                setRewriting(null);
                            }}
                        />
                    ) : null}
                    {renaming ? <EpisodeRenameModal key={renaming.id} projectId={projectId} episode={renaming} onClose={() => setRenaming(null)} /> : null}
                    <EpisodeDeleteModal
                        projectId={projectId}
                        episode={deleting}
                        blockedReason={!production.planDone ? "前面的章节还在分集规划，完成后才能删除。" : episodes.length <= 1 ? "作品至少保留一集；不再需要这部作品时，可以在作品列表里删除整部作品。" : undefined}
                        onClose={() => setDeleting(null)}
                        onDeleted={(id) => {
                            setDeleting(null);
                            // 删掉当前集时停在原位置的下一集，没有下一集时回到上一集。
                            const index = episodes.findIndex((episode) => episode.id === id);
                            const neighbor = episodes[index + 1] || episodes[index - 1];
                            if (id === episodeId && neighbor) selectEpisode(neighbor.id);
                            invalidate(undefined, { renumbered: true, removedEpisodeId: id });
                        }}
                    />
                    <Suspense
                        fallback={
                            <span role="status" className="drama-dialog-loading">
                                正在打开面板…
                            </span>
                        }
                    >
                        {pickingChapters ? (
                            <ChapterPickerModal
                                open={pickingChapters}
                                summary={summary}
                                busy={busy}
                                blockedReason={production.planDone ? undefined : "前面的章节还在分集规划，完成后才能加入新的章节。"}
                                onClose={() => setPickingChapters(false)}
                                onProduced={(ids) => {
                                    setPickingChapters(false);
                                    invalidate(ids[0]);
                                    if (ids[0]) selectEpisode(ids[0]);
                                }}
                            />
                        ) : null}
                        {assetDialog === "export" ? <AssetPackageModal open projectId={projectId} episodes={episodes} onClose={() => setAssetDialog(null)} /> : null}
                        {assetDialog === "import" ? <AssetImportModal open projectId={projectId} onClose={() => setAssetDialog(null)} /> : null}
                    </Suspense>
                </StudioSegmentFocus>
                <DramaMediaActionDialog controller={media} />
            </WorkspacePage>
        </DramaMediaActionProvider>
    );
}
