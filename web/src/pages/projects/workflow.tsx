import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Dropdown } from "antd";
import { ArrowRight, FolderKanban, MoreHorizontal } from "lucide-react";
import { useBlocker, useNavigate, useParams, useSearchParams } from "react-router";

import { dramaEpisodeLabel } from "@/lib/drama/drama-format";
import { WorkspacePage } from "@/components/layout/workspace-page";
import { AppModal } from "@/components/ui/product/app-modal";
import { WorkspaceErrorState, WorkspaceLoadingState } from "@/components/layout/workspace-state";
import { resolveDramaTextModels, dramaChoiceKey, dramaVideoRatioIssue, dramaVideoResolutionIssue } from "@/lib/drama/model-choice";
import { dramaDrawingConfiguration } from "@/lib/drama/drawing-configuration";
import { applyDramaGenerationConfiguration, dramaGenerationConfiguration } from "@/lib/drama/generation-configuration";
import { DRAMA_STYLE_PROMPT_MAX_LENGTH } from "@/lib/drama/style-limits";
import { withDramaTextThinkingDefaults } from "@/lib/drama/text-thinking";
import { ApiError } from "@/services/api/request";
import {
    confirmDramaGuide,
    ensureDramaEpisodeStoryboard,
    getDramaEpisodeStyle,
    listDramaJobs,
    rescriptDramaEpisode,
    retryDramaProjectText,
    startDrama,
    updateDramaEpisodeStyle,
    updateDramaSettings,
    updateDramaWorkflowStyle,
    type DramaSettings,
    type DramaSummary,
} from "@/services/api/drama";
import { useUserStore } from "@/stores/use-user-store";

import { DramaProjectTopbar } from "./studio/project-topbar";
import { WorkflowStepNav } from "./studio/workflow-step-nav";
import { CastEditorDialog } from "./studio/cast-editor-dialog";
import { DramaMediaActionDialog } from "./studio/drama-media-action-dialog";
import { useDramaMediaAction } from "./studio/use-drama-media-action";
import { DramaMediaActionProvider } from "./studio/drama-media-action-context";
import { dramaKeys, useDramaCast, useDramaSummary } from "./studio/use-studio";
import { useDramaModelCatalog, useDramaTextChoices } from "./drama-model-picker";
import { useDramaOperationScope } from "./studio/use-drama-operation-scope";
import { QueueBar } from "./studio/queue-bar";
import { dramaStudioPath, isAdvancedDramaStudio } from "./studio/studio-route";
import { WorkflowAssets } from "./workflow-assets";
import { WorkflowProduction } from "./workflow-production";
import { useWorkflowJobNavigation, workflowJobShotMedia } from "./workflow-job-navigation";
import { WorkflowConfiguration, type WorkflowConfigurationHandle } from "./workflow-configuration";
import { WorkflowImpact } from "./workflow-impact";
import { WorkflowSourceReview } from "./workflow-source";
import { WorkflowModeDialog } from "./workflow-mode-dialog";
import { WorkflowEpisodes } from "./workflow-episodes";
import { episodeAssetsPending, episodeWorkflowEntryStep, EPISODE_WORKFLOW_STEPS, isWorkflowStepAllowed, resolveWorkflowStep, smartDramaDirectoryPending, workflowBackTarget, WORKFLOW_STEPS, type WorkflowStep } from "./workflow-state";
import "./drama.css";
import "./guide.css";
import "./workflow.css";

type SettingsDraft = { value: DramaSettings; baseline: DramaSettings; revision: number; episodeRevision?: number };
type AutomaticGuideStep = "assets" | "story";
type AutomaticGuideFailure = { step: AutomaticGuideStep; revision: number; message: string };
const BIBLE_JOBS = { kinds: ["bible"] } as const;
const PLAN_JOBS = { kinds: ["plan"] } as const;

function sameSettings(left: DramaSettings, right: DramaSettings) {
    return JSON.stringify(left) === JSON.stringify(right);
}

export default function DramaWorkflowPage() {
    const { projectId = "", episodeId } = useParams();
    const [searchParams] = useSearchParams();
    const userId = useUserStore((state) => state.user?.id);
    const episodeScope = episodeId || (!searchParams.has("manage") && searchParams.get("episode")) || "project";
    return <DramaWorkflowProject key={`${userId}:${projectId}`} projectId={projectId} episodeScope={episodeScope} />;
}

function DramaWorkflowProject({ projectId, episodeScope }: { projectId: string; episodeScope: string }) {
    const [deletedEpisodeIds, setDeletedEpisodeIds] = useState<string[]>([]);
    const queryClient = useQueryClient();
    const { capture, isCurrent } = useDramaOperationScope(projectId);
    const automaticGuideAttempt = useRef({ revision: -1, failed: false });
    const {
        mutate: confirmAutomatically,
        variables: automaticGuideVariables,
        error: automaticGuideError,
    } = useMutation({
        mutationFn: ({ step, revision, ticket }: { step: AutomaticGuideStep; revision: number; ticket: ReturnType<typeof capture> }) => {
            if (!isCurrent(ticket)) throw new Error("作品或登录状态已变化");
            return confirmDramaGuide(ticket.projectId, { expectedStep: step, expectedRevision: revision, ...(step === "assets" ? { planOnly: true } : {}) });
        },
        onSuccess: (next, { ticket }) => {
            if (!isCurrent(ticket)) return;
            queryClient.setQueryData<DramaSummary>(dramaKeys.summary(ticket.projectId), (current) => (current && current.production.revision > next.production.revision ? current : next));
            void queryClient.invalidateQueries({ queryKey: ["drama", ticket.projectId] });
        },
        onError: (error, { revision, ticket }) => {
            if (!isCurrent(ticket)) return;
            if (automaticGuideAttempt.current.revision === revision) automaticGuideAttempt.current.failed = true;
            if (error instanceof ApiError && (error.reason === "conflict" || error.status === 409)) {
                void queryClient.invalidateQueries({ queryKey: dramaKeys.summary(ticket.projectId) });
            }
        },
    });
    const advanceGuide = useCallback(
        (step: AutomaticGuideStep, revision: number, retry = false) => {
            const previous = automaticGuideAttempt.current;
            // 切集和轮询不会重复推进，只有失败的版本可手动重试。
            if (retry ? revision !== previous.revision || !previous.failed : revision <= previous.revision) return;
            automaticGuideAttempt.current = { revision, failed: false };
            confirmAutomatically({ step, revision, ticket: capture() });
        },
        [capture, confirmAutomatically],
    );
    const automaticGuideFailure =
        automaticGuideError && automaticGuideVariables && isCurrent(automaticGuideVariables.ticket) ? { step: automaticGuideVariables.step, revision: automaticGuideVariables.revision, message: automaticGuideError.message } : undefined;
    return (
        <DramaWorkflowSession
            key={episodeScope}
            projectId={projectId}
            deletedEpisodeIds={deletedEpisodeIds}
            onEpisodeDeleted={(id) => setDeletedEpisodeIds((previous) => [...previous, id])}
            advanceGuide={advanceGuide}
            automaticGuideFailure={automaticGuideFailure}
        />
    );
}

function DramaWorkflowSession({
    projectId,
    deletedEpisodeIds,
    onEpisodeDeleted,
    advanceGuide,
    automaticGuideFailure,
}: {
    projectId: string;
    deletedEpisodeIds: string[];
    onEpisodeDeleted: (id: string) => void;
    advanceGuide: (step: AutomaticGuideStep, revision: number, retry?: boolean) => void;
    automaticGuideFailure?: AutomaticGuideFailure;
}) {
    const { episodeId: routeEpisodeId } = useParams();
    const userId = useUserStore((state) => state.user?.id);
    const navigate = useNavigate();
    const [searchParams, setSearchParams] = useSearchParams();
    const { message } = App.useApp();
    const queryClient = useQueryClient();
    const summaryQuery = useDramaSummary(projectId);
    const summary = summaryQuery.data?.project.id === projectId ? summaryQuery.data : undefined;
    const catalog = useDramaModelCatalog();
    const jobsActive = Boolean(summary && (summary.jobCounts.queued || 0) + (summary.jobCounts.running || 0));
    const castQuery = useDramaCast(projectId, jobsActive, summary?.production.revision);
    const navigateToJob = useWorkflowJobNavigation(projectId);
    const [settingsDraft, setSettingsDraft] = useState<SettingsDraft | null>(null);
    const [configurationSyncError, setConfigurationSyncError] = useState("");
    const failedConfiguration = useRef("");
    const [editingCast, setEditingCast] = useState<string>();
    const [sourceEditorState, setSourceEditorState] = useState({ dirty: false, busy: false, automatic: false });
    const sourceState = sourceEditorState;
    const [modeTarget, setModeTarget] = useState<{ episodeId?: string; initial: boolean }>();
    const [modeConfigurationPending, setModeConfigurationPending] = useState(false);
    const modeGenerationFlush = useRef<(() => Promise<boolean>) | null>(null);
    const modeNavigationPending = useRef(false);
    const modeGenerationChanged = useCallback((pending: boolean) => setModeConfigurationPending(pending), []);
    const registerModeGenerationFlush = useCallback((flush: (() => Promise<boolean>) | null) => {
        modeGenerationFlush.current = flush;
    }, []);
    const configuration = useRef<WorkflowConfigurationHandle>(null);
    const sourceChanged = useCallback(
        (dirty: boolean, busy = false, automatic = false) => setSourceEditorState((current) => (current.dirty === dirty && current.busy === busy && current.automatic === automatic ? current : { dirty, busy, automatic })),
        [],
    );
    const operation = useDramaOperationScope(projectId);
    const media = useDramaMediaAction({
        projectId,
        revision: summary?.production.revision,
        refreshKey: JSON.stringify(summary?.jobCounts),
        onChanged: () => queryClient.invalidateQueries({ queryKey: ["drama", projectId] }),
    });

    const stage = summary?.guide?.step || summary?.production.guideStep || "";
    const smartPlanPending = Boolean(summary && smartDramaDirectoryPending(summary));
    const planning = stage === "story" && summary?.production.settings.episodeMode === "auto" && !summary.production.planDone;
    const extracting = stage === "assets" && summary?.production.stage === "bible";
    const initialTextJobFilter = planning ? PLAN_JOBS : BIBLE_JOBS;
    const initialTextJobs = useQuery({
        queryKey: [...dramaKeys.jobList(projectId, initialTextJobFilter), summary?.jobCounts.failed || 0],
        queryFn: ({ signal }) => listDramaJobs(projectId, 120, signal, initialTextJobFilter),
        enabled: planning || extracting,
        refetchInterval: jobsActive ? 2_500 : false,
    });
    const latestInitialTextJob = initialTextJobs.data?.jobs.filter((job) => job.kind === initialTextJobFilter.kinds[0]).sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
    const initialTextFailed = (extracting || planning) && latestInitialTextJob?.status === "failed";
    const smartPlanPaused = (smartPlanPending || planning) && summary?.production.status === "paused";
    const textFailed = Boolean(summary && (summary.inbox?.some((item) => item.kind === "segment_failed" && item.media === "prompt") || summary.episodes.some((episode) => episode.stage === "script" && episode.error) || initialTextFailed));
    const requested = searchParams.get("step");
    const management = searchParams.get("manage");
    const managing = management !== null || Boolean(summary && summary.episodes.length > 0 && stage !== "configuring" && !summary.production.hasDraftForm && !routeEpisodeId && !searchParams.has("step") && !searchParams.has("episode"));
    const managementTab = ["script", "style", "assets", "episodes"].includes(management || "") ? management : "episodes";
    const episodesView = managing && managementTab === "episodes";
    const queryEpisodeId = searchParams.get("episode");
    const allEpisodesPreview = requested === "preview" && !routeEpisodeId && !queryEpisodeId;
    const selectedEpisodeId = routeEpisodeId || queryEpisodeId || summary?.episodes.slice().sort((left, right) => left.number - right.number)[0]?.id;
    const assetsPending = Boolean(summary && episodeAssetsPending(summary, selectedEpisodeId));
    const resolvedStep = summary && allEpisodesPreview && isWorkflowStepAllowed(summary, "preview", { manualPreview: true }) ? "preview" : summary ? resolveWorkflowStep(summary, requested, selectedEpisodeId) : "review";
    const active = managing ? (managementTab === "script" ? "review" : managementTab === "style" ? "style" : managementTab === "assets" ? "assets" : "story") : routeEpisodeId && resolvedStep === "source" ? "review" : resolvedStep;
    const showSmartPlanStatus = (active === "assets" && !managing && smartPlanPending && (stage === "assets" || planning)) || (planning && (active === "assets" || episodesView) && (smartPlanPaused || initialTextFailed));
    const steps = routeEpisodeId ? EPISODE_WORKFLOW_STEPS : WORKFLOW_STEPS;
    const canStartSmartPlan = !managing && active === "assets" && summary?.guide?.step === "assets" && summary.guide.canConfirm && smartPlanPending && !extracting;
    const canFinishPreviewGuide = active === "preview" && summary?.guide?.step === "story" && summary.guide.canConfirm;
    const automaticGuideRevision = summary?.production.revision;
    const currentGuideFailure = automaticGuideFailure?.revision === automaticGuideRevision ? automaticGuideFailure : undefined;
    useEffect(() => {
        if (automaticGuideRevision === undefined) return;
        if (canStartSmartPlan) advanceGuide("assets", automaticGuideRevision);
        else if (canFinishPreviewGuide) advanceGuide("story", automaticGuideRevision);
    }, [automaticGuideRevision, canStartSmartPlan, canFinishPreviewGuide, advanceGuide]);
    useEffect(() => {
        if (!summary || managing) return;
        const explicitEpisodeId = routeEpisodeId || queryEpisodeId;
        const canResolveEpisode = !explicitEpisodeId || summary.episodes.some((episode) => episode.id === explicitEpisodeId);
        const blocked = (assetsPending && active === "assets" && requested !== "assets") || (canResolveEpisode && requested === "preview" && active !== "preview");
        if (!blocked) return;
        // 后台就绪后仍留在当前步骤，由用户主动继续。
        const next = new URLSearchParams(searchParams);
        for (const key of ["scope", "segment", "shot", "editor", "media", "status", "cast"]) next.delete(key);
        next.set("step", active);
        setSearchParams(next, { replace: true });
    }, [summary, managing, assetsPending, active, requested, routeEpisodeId, queryEpisodeId, searchParams, setSearchParams]);
    const modeOpen = Boolean(modeTarget && !managing && active === "assets" && modeTarget.episodeId === selectedEpisodeId && modeTarget.initial === (stage === "assets"));
    useEffect(() => {
        if (modeTarget && !modeOpen) setModeTarget(undefined);
    }, [modeTarget, modeOpen]);

    const revision = summary?.production.revision || 0;
    const episodeStyleId = managing || stage === "configuring" || (active === "preview" && allEpisodesPreview) ? undefined : routeEpisodeId || queryEpisodeId || (["assets", "story", "preview"].includes(active) ? selectedEpisodeId : undefined);
    const initialConfiguration = stage === "configuring" && !episodeStyleId;
    const episodeStyleKey = ["drama-episode-style", userId, projectId, episodeStyleId, revision];
    const episodeStyleQuery = useQuery({ queryKey: episodeStyleKey, queryFn: ({ signal }) => getDramaEpisodeStyle(projectId, episodeStyleId!, signal), enabled: Boolean(summary && episodeStyleId), placeholderData: keepPreviousData, staleTime: 0 });
    const episodeStyle = episodeStyleQuery.data && episodeStyleQuery.data.episodeId === episodeStyleId && episodeStyleQuery.data.projectId === projectId ? episodeStyleQuery.data : undefined;
    const episodeStyleNumber = episodeStyleId ? summary?.episodes.find((episode) => episode.id === episodeStyleId)?.number : undefined;
    const episodeConfigurationBusy = Boolean(episodeStyleId && (!episodeStyle || episodeStyleQuery.isPlaceholderData || episodeStyleQuery.isError));
    const episodeSummary = useMemo(() => (summary && episodeStyle ? { ...summary, production: { ...summary.production, settings: episodeStyle.settings } } : summary), [summary, episodeStyle]);
    const savedSettings = episodeStyleId ? episodeStyle?.settings : summary?.production.settings;
    const originalSettings = settingsDraft?.value || savedSettings || summary?.production.settings;
    const editingModels = active === "style" && (initialConfiguration || Boolean(episodeStyleId));
    const availableText = useDramaTextChoices(active === "style" ? catalog.data?.options.text : undefined);
    const models = useMemo(() => (originalSettings && availableText.length ? resolveDramaTextModels(originalSettings.models, availableText, catalog.data?.defaults?.text) : undefined), [originalSettings, availableText, catalog.data]);
    const corrected = Boolean(editingModels && models && models !== originalSettings?.models);
    const settings = useMemo(() => (originalSettings && models && corrected ? { ...originalSettings, models } : originalSettings), [originalSettings, models, corrected]);
    const settingsStale = Boolean(
        settingsDraft && (settingsDraft.revision !== revision || (episodeStyleId && settingsDraft.episodeRevision !== undefined && episodeStyle?.episodeRevision !== undefined && settingsDraft.episodeRevision !== episodeStyle.episodeRevision)),
    );
    const settingsDirty = Boolean(settingsDraft && !sameSettings(settingsDraft.value, settingsDraft.baseline));
    const generationKey = settings ? JSON.stringify(dramaGenerationConfiguration(settings)) : "";
    const generationDirty = Boolean(settingsDraft && generationKey !== JSON.stringify(dramaGenerationConfiguration(settingsDraft.baseline)));
    const otherSettingsDirty = Boolean(settingsDraft && !sameSettings(settingsDraft.value, applyDramaGenerationConfiguration(settingsDraft.baseline, settingsDraft.value)));
    const styleCatalogUnavailable = editingModels && (initialConfiguration || settingsDirty) && !models;
    const confirmedNavigation = useRef<string | undefined>(undefined);
    const confirmedPathNavigation = useRef<{ pathname: string; search: string } | undefined>(undefined);
    const blocker = useBlocker(({ currentLocation, nextLocation }) => {
        const pathNavigation = confirmedPathNavigation.current;
        if (pathNavigation) {
            confirmedPathNavigation.current = undefined;
            if (pathNavigation.pathname === nextLocation.pathname && pathNavigation.search === nextLocation.search) return false;
        }
        if (currentLocation.pathname === nextLocation.pathname && confirmedNavigation.current === nextLocation.search) {
            confirmedNavigation.current = undefined;
            return false;
        }
        if (saveStyle.isPending || modeConfigurationPending) return true;
        if (currentLocation.pathname !== nextLocation.pathname) return settingsDirty || sourceState.dirty || sourceState.busy;
        if (isAdvancedDramaStudio(new URLSearchParams(nextLocation.search))) return settingsDirty || sourceState.dirty || sourceState.busy;
        const current = new URLSearchParams(currentLocation.search);
        const next = new URLSearchParams(nextLocation.search);
        const pageChanged = ["step", "manage", "episode"].some((key) => current.get(key) !== next.get(key));
        const mediaChanged = [current.get("editor"), next.get("editor")].some((editor) => editor === "media" || editor === "multi-shot") && ["editor", "shot", "segment", "episode", "media", "scope"].some((key) => current.get(key) !== next.get(key));
        return (sourceState.dirty || sourceState.busy || (settingsDirty && !initialConfiguration)) && (pageChanged || mediaChanged);
    });
    const latestBlocker = useRef(blocker);
    latestBlocker.current = blocker;
    useEffect(() => {
        if (blocker.state !== "blocked" || !modeConfigurationPending || modeNavigationPending.current || !modeGenerationFlush.current) return;
        modeNavigationPending.current = true;
        const ticket = operation.capture();
        void modeGenerationFlush
            .current()
            .then((applied) => {
                if (!operation.isCurrent(ticket) || latestBlocker.current.state !== "blocked") return;
                if (!applied) latestBlocker.current.reset?.();
                else if (!settingsDirty && !sourceState.dirty && !sourceState.busy && !saveStyle.isPending) latestBlocker.current.proceed?.();
            })
            .finally(() => {
                modeNavigationPending.current = false;
            });
    }, [blocker.state, modeConfigurationPending]);
    useEffect(() => {
        if (!settingsDirty && !sourceState.dirty && !sourceState.busy && !modeConfigurationPending) return;
        const preventLeave = (event: BeforeUnloadEvent) => event.preventDefault();
        window.addEventListener("beforeunload", preventLeave);
        return () => window.removeEventListener("beforeunload", preventLeave);
    }, [settingsDirty, sourceState, modeConfigurationPending]);

    const refresh = () => {
        void summaryQuery.refetch();
        void castQuery.refetch();
        if (episodeStyleId) void episodeStyleQuery.refetch();
    };
    const openStep = (step: WorkflowStep) => {
        if (workflowBusy) return;
        if (managing) {
            openManagement(step === "review" ? "script" : step === "style" ? "style" : step === "assets" ? "assets" : "episodes");
            return;
        }
        if (!summary || !isWorkflowStepAllowed(summary, step, { manualPreview: true, episodeId: selectedEpisodeId })) return;
        if (sourceState.dirty || (sourceState.busy && !sourceEditorState.automatic) || (otherSettingsDirty && !initialConfiguration)) {
            message.info("请先保存或放弃当前修改，再切换步骤");
            return;
        }
        const next = new URLSearchParams(searchParams);
        next.delete("manage");
        if (!routeEpisodeId && selectedEpisodeId && stage !== "configuring") next.set("episode", selectedEpisodeId);
        if (step === "story") next.delete("scope");
        next.set("step", step);
        setSearchParams(next, { replace: true });
    };
    const openManagement = (tab: string) => {
        if (workflowBusy) return;
        const next = new URLSearchParams(searchParams);
        for (const key of ["step", "episode", "segment", "shot", "media", "editor", "scope", "status"]) next.delete(key);
        next.set("manage", tab);
        if (routeEpisodeId) navigate(`/projects/${encodeURIComponent(projectId)}/guide?${next}`, { replace: true });
        else setSearchParams(next, { replace: true });
    };

    const confirm = useMutation({
        mutationFn: async ({ ticket, episodeId }: { ticket: ReturnType<typeof operation.capture>; episodeId?: string; episodeNumber?: number }) => {
            if (!operation.isCurrent(ticket)) throw new Error("作品或登录状态已变化，请重新操作");
            if (!summary || !settings) throw new Error("作品还没加载完成");
            if (styleCatalogUnavailable) throw new Error("制作模型尚未加载完成");
            if (sourceState.dirty || sourceState.busy) throw new Error("请先保存或放弃当前修改");
            if (settingsDraft && settingsDraft.revision !== summary.production.revision) throw new Error("配置已有更新，请重新载入后再确认");
            return confirmDramaGuide(projectId, {
                expectedStep: "configuring",
                expectedRevision: summary.production.revision,
                ...(episodeId ? { episodeId } : {}),
                settings: withDramaTextThinkingDefaults(settings, catalog.data),
            });
        },
        onSuccess: async (next, { ticket, episodeNumber }) => {
            if (!operation.isCurrent(ticket)) return;
            setSettingsDraft(null);
            setModeTarget(undefined);
            queryClient.setQueryData(dramaKeys.summary(projectId), next);
            const params = new URLSearchParams(searchParams);
            params.delete("manage");
            const confirmedEpisodeId = (episodeNumber === undefined ? next.episodes.slice().sort((left, right) => left.number - right.number)[0] : next.episodes.find((episode) => episode.number === episodeNumber))?.id;
            for (const key of ["scope", "segment", "shot", "editor", "media", "status"]) params.delete(key);
            if (!routeEpisodeId && confirmedEpisodeId) params.set("episode", confirmedEpisodeId);
            params.set("step", resolveWorkflowStep(next, undefined, confirmedEpisodeId));
            // 只放行服务端确认成功后的这一次内部推进，编辑/确认期间的离开保护继续生效。
            if (routeEpisodeId && confirmedEpisodeId && routeEpisodeId !== confirmedEpisodeId) {
                const pathname = `/projects/${encodeURIComponent(projectId)}/e/${encodeURIComponent(confirmedEpisodeId)}`;
                params.delete("episode");
                confirmedPathNavigation.current = { pathname, search: `?${params}` };
                navigate(`${pathname}?${params}`, { replace: true });
            } else {
                confirmedNavigation.current = `?${params}`;
                setSearchParams(params, { replace: true });
            }
            void queryClient.invalidateQueries({ queryKey: ["drama", projectId] });
            message.success("已确认，进入下一步");
        },
        onError: (error, { ticket }) => {
            if (!operation.isCurrent(ticket)) return;
            message.error(error instanceof ApiError && (error.reason === "conflict" || error.status === 409) ? "内容已有更新，未推进。请重新载入后再确认。" : error instanceof Error ? error.message : "确认失败");
            refresh();
        },
    });

    const continueToAssets = () => {
        const params = new URLSearchParams(searchParams);
        if (managing) {
            params.delete("step");
            params.set("manage", "assets");
        } else {
            params.delete("manage");
            params.set("step", "assets");
        }
        confirmedNavigation.current = `?${params}`;
        setSearchParams(params, { replace: true });
    };
    const saveStyle = useMutation({
        mutationFn: async ({ ticket, draft, automatic }: { ticket: ReturnType<typeof operation.capture>; draft: SettingsDraft; automatic?: boolean }) => {
            if (!operation.isCurrent(ticket)) throw new Error("作品或登录状态已变化，请重新操作");
            if (draft.revision !== summary?.production.revision) throw new Error("配置已有更新，请重新载入后再保存");
            if (!automatic && styleCatalogUnavailable) throw new Error("制作模型尚未加载完成");
            const drawing = dramaDrawingConfiguration(draft.value);
            const drawingChange = JSON.stringify(drawing) !== JSON.stringify(dramaDrawingConfiguration(draft.baseline)) ? { drawing } : {};
            if (episodeStyleId) {
                if (draft.episodeRevision === undefined) throw new Error("本集配置尚未读取，请重新载入");
                const style = await updateDramaEpisodeStyle(ticket.projectId, episodeStyleId, {
                    expectedRevision: draft.revision,
                    expectedEpisodeRevision: draft.episodeRevision,
                    settings: automatic ? draft.value : withDramaTextThinkingDefaults(draft.value, catalog.data),
                });
                return { scope: "episode" as const, style };
            }
            if (initialConfiguration) {
                const settings = automatic ? draft.value : withDramaTextThinkingDefaults(draft.value, catalog.data);
                return { scope: "project" as const, summary: await updateDramaSettings(ticket.projectId, { expectedRevision: draft.revision, settings }) };
            }
            const styleSelection = draft.value.styleSelection ? { styleSelection: draft.value.styleSelection } : {};
            return { scope: "project" as const, summary: await updateDramaWorkflowStyle(ticket.projectId, { expectedRevision: draft.revision, styleName: draft.value.styleName, stylePrompt: draft.value.stylePrompt, ...styleSelection, ...drawingChange }) };
        },
        onSuccess: (result, { ticket, draft, automatic }) => {
            if (!operation.isCurrent(ticket)) return;
            const saved = result.scope === "episode" ? result.style.settings : result.summary.production.settings;
            const savedRevision = result.scope === "episode" ? result.style.revision : result.summary.production.revision;
            const cachedRevision = queryClient.getQueryData<DramaSummary>(dramaKeys.summary(ticket.projectId))?.production.revision || 0;
            if (cachedRevision > savedRevision) {
                failedConfiguration.current = JSON.stringify(dramaGenerationConfiguration(draft.value));
                setConfigurationSyncError("配置已有更新，请重新载入后再调整。当前修改已保留。");
                return;
            }
            setConfigurationSyncError("");
            failedConfiguration.current = "";
            setSettingsDraft((current) => {
                if (!automatic || !current) return null;
                const value = applyDramaGenerationConfiguration(current.value, saved);
                return sameSettings(value, saved) ? null : { value, baseline: saved, revision: savedRevision, ...(result.scope === "episode" ? { episodeRevision: result.style.episodeRevision } : {}) };
            });
            if (result.scope === "episode") {
                const { style } = result;
                queryClient.setQueryData(["drama-episode-style", userId, projectId, episodeStyleId, style.revision], style);
                queryClient.setQueryData<DramaSummary>(dramaKeys.summary(ticket.projectId), (current) =>
                    current && current.production.revision <= style.revision
                        ? {
                              ...current,
                              production: { ...current.production, revision: style.revision },
                              episodes: current.episodes.map((episode) => (episode.id === style.episodeId ? { ...episode, revision: style.episodeRevision } : episode)),
                          }
                        : current,
                );
            } else {
                const next = result.summary;
                queryClient.setQueryData<DramaSummary>(dramaKeys.summary(ticket.projectId), (current) => (current && current.production.revision > next.production.revision ? current : next));
            }
            void queryClient.invalidateQueries({ queryKey: ["drama-episode-style", userId, projectId] });
            void queryClient.invalidateQueries({ queryKey: ["drama", ticket.projectId] });
            if (automatic) {
                if (blocker.state === "blocked" && !otherSettingsDirty && !sourceState.dirty && !sourceState.busy && !modeConfigurationPending) blocker.proceed?.();
            } else {
                blocker.reset?.();
                message.success(episodeStyleId ? "本集配置已保存，已有产物保持当前版本" : "作品配置已保存，各集保持自己的配置");
                continueToAssets();
            }
        },
        onError: (error, { ticket, draft, automatic }) => {
            if (!operation.isCurrent(ticket)) return;
            const text = error instanceof ApiError && (error.reason === "conflict" || error.status === 409) ? "内容已有更新，配置未同步。请重新载入后再调整。" : error instanceof Error ? error.message : "配置同步失败，已保留你的调整";
            if (automatic) {
                failedConfiguration.current = JSON.stringify(dramaGenerationConfiguration(draft.value));
                setConfigurationSyncError(text);
                blocker.reset?.();
            } else {
                blocker.reset?.();
                message.error(text);
            }
            if (episodeStyleId) void queryClient.invalidateQueries({ queryKey: ["drama-episode-style", userId, projectId, episodeStyleId] });
            refresh();
        },
    });
    useEffect(() => {
        if (blocker.state === "blocked" && sourceEditorState.automatic && !settingsDirty && !sourceState.dirty && !sourceState.busy && !saveStyle.isPending && !modeConfigurationPending) blocker.proceed?.();
    }, [blocker.state, sourceEditorState.automatic, settingsDirty, sourceState.dirty, sourceState.busy, saveStyle.isPending, modeConfigurationPending]);

    const rescript = useMutation({
        mutationFn: ({ episodeId, ticket }: { episodeId: string; ticket: ReturnType<typeof operation.capture> }) => {
            if (!operation.isCurrent(ticket)) throw new Error("作品或登录状态已变化，请重新操作");
            const episode = summary?.episodes.find((item) => item.id === episodeId);
            if (stage === "configuring" || !episode || episode.assetsReady === false) throw new Error("本集状态已更新，请刷新后再编排剧本");
            if (stage === "assets" && !episode.shotCount && !episode.stats?.segments) return ensureDramaEpisodeStoryboard(ticket.projectId, episodeId);
            return rescriptDramaEpisode(ticket.projectId, episodeId);
        },
        onSuccess: (detail, { episodeId, ticket }) => {
            if (!operation.isCurrent(ticket)) return;
            setModeTarget(undefined);
            queryClient.setQueryData(dramaKeys.episode(ticket.projectId, episodeId), detail);
            const params = new URLSearchParams(searchParams);
            for (const key of ["manage", "scope", "segment", "shot", "editor", "media", "status"]) params.delete(key);
            if (!routeEpisodeId) params.set("episode", episodeId);
            params.set("step", "story");
            confirmedNavigation.current = `?${params}`;
            setSearchParams(params, { replace: true });
            void queryClient.invalidateQueries({ queryKey: ["drama", ticket.projectId] });
            void queryClient.invalidateQueries({ queryKey: ["drama-episode-style", userId, ticket.projectId, episodeId] });
            message.success("已提交本集分镜编排");
        },
        onError: (error, { ticket }) => {
            if (!operation.isCurrent(ticket)) return;
            message.error(error instanceof Error ? error.message : "本集剧本编排未能提交");
            refresh();
        },
    });
    const workflowBusy = confirm.isPending || saveStyle.isPending || rescript.isPending;
    const manualStyleSaving = saveStyle.isPending && !saveStyle.variables?.automatic;

    const retryText = useMutation({
        mutationFn: (ticket: ReturnType<typeof operation.capture>) => {
            if (!operation.isCurrent(ticket)) throw new Error("作品或登录状态已变化，请重新操作");
            return retryDramaProjectText(ticket.projectId);
        },
        onSuccess: (result, ticket) => {
            if (!operation.isCurrent(ticket)) return;
            refresh();
            message.info(result.jobs ? `已重新排队 ${result.jobs} 项文字任务` : "没有可重试的失败文字任务");
        },
        onError: (error, ticket) => {
            if (operation.isCurrent(ticket)) message.error(error instanceof Error ? error.message : "重试失败");
        },
    });

    const resumeSmartPlan = useMutation({
        mutationFn: (ticket: ReturnType<typeof operation.capture>) => {
            if (!operation.isCurrent(ticket)) throw new Error("作品或登录状态已变化，请重新操作");
            return startDrama(ticket.projectId);
        },
        onSuccess: (next, ticket) => {
            if (!operation.isCurrent(ticket)) return;
            queryClient.setQueryData<DramaSummary>(dramaKeys.summary(ticket.projectId), (current) => (current && current.production.revision > next.production.revision ? current : next));
            void queryClient.invalidateQueries({ queryKey: ["drama", ticket.projectId] });
        },
        onError: (error, ticket) => {
            if (!operation.isCurrent(ticket)) return;
            message.error(error instanceof Error ? error.message : "继续制作失败");
            refresh();
        },
    });

    const videoOption = catalog.data?.options.video.find((item) => dramaChoiceKey(item.choice) === dramaChoiceKey(settings?.models.video));
    const configIssue = settings ? dramaVideoRatioIssue(videoOption, settings.aspectRatio) || dramaVideoResolutionIssue(videoOption, settings.videoResolution) : "";
    const episodeStyleIssue =
        episodeStyleId && settings
            ? Array.from(settings.styleName).length > 60
                ? "本集风格名称不能超过 60 字，请缩短名称后再保存。"
                : Array.from(settings.stylePrompt).length > DRAMA_STYLE_PROMPT_MAX_LENGTH
                  ? `本集风格说明不能超过 ${DRAMA_STYLE_PROMPT_MAX_LENGTH} 字，请缩短说明后再保存。`
                  : ""
            : "";
    useEffect(() => {
        if (!generationDirty || !settingsDraft || settingsStale || episodeConfigurationBusy || workflowBusy || configIssue || failedConfiguration.current === generationKey) return;
        const timeout = window.setTimeout(
            () => {
                setConfigurationSyncError("");
                saveStyle.mutate({ ticket: operation.capture(), draft: { ...settingsDraft, value: applyDramaGenerationConfiguration(settingsDraft.baseline, settingsDraft.value) }, automatic: true });
            },
            blocker.state === "blocked" && !otherSettingsDirty ? 0 : 350,
        );
        return () => window.clearTimeout(timeout);
    }, [generationKey, generationDirty, settingsDraft, settingsStale, episodeConfigurationBusy, workflowBusy, configIssue, blocker.state, otherSettingsDirty, configurationSyncError]);
    const canConfirm = Boolean(summary?.guide?.canConfirm) && !episodeConfigurationBusy && !settingsStale && !generationDirty && !workflowBusy && !sourceState.dirty && !sourceState.busy && !(settingsDirty && !initialConfiguration);
    const canArrange =
        Boolean(selectedEpisodeId && summary?.episodes.some((episode) => episode.id === selectedEpisodeId)) &&
        !assetsPending &&
        !workflowBusy &&
        !episodeConfigurationBusy &&
        !settingsStale &&
        !settingsDirty &&
        !sourceState.dirty &&
        !sourceState.busy &&
        !media.state.submitting &&
        !retryText.isPending;
    const footerStatus = configurationSyncError ? (
        <span role="alert">
            {configurationSyncError}
            {!settingsStale && generationDirty ? (
                <Button
                    type="link"
                    size="small"
                    disabled={saveStyle.isPending}
                    onClick={() => {
                        failedConfiguration.current = "";
                        setConfigurationSyncError("");
                    }}
                >
                    重新同步配置
                </Button>
            ) : null}
        </span>
    ) : settingsStale ? (
        <span role="alert">配置已有更新，请重新载入后再继续。未保存的调整不会被悄悄覆盖。</span>
    ) : generationDirty && configIssue ? (
        <span role="alert">当前视频模型{configIssue}，生成配置尚未生效。</span>
    ) : generationDirty && episodeConfigurationBusy ? (
        <span role="alert">本集配置尚未读取完成，暂时无法同步你的调整。</span>
    ) : generationDirty && !otherSettingsDirty ? (
        <span role="status">正在同步生成配置…</span>
    ) : settingsDirty ? (
        <span>{initialConfiguration ? "配置调整会随确认一起提交。" : "风格调整尚未保存，保存只应用于后续制作。"}</span>
    ) : sourceState.dirty ? (
        <span>当前内容尚未保存</span>
    ) : null;
    const hasFooterAction = active === "style" || active === "source" || (active === "review" && (managing || Boolean(routeEpisodeId) || stage !== "configuring"));
    const storyHeaderActions =
        active === "story" && footerStatus ? (
            <>
                {footerStatus}
                {settingsStale ? <Button onClick={() => setSettingsDraft(null)}>重新载入配置</Button> : null}
            </>
        ) : undefined;

    return (
        <DramaMediaActionProvider controller={media} projectId={projectId} revision={summary?.production.revision} episodeId={routeEpisodeId}>
            <WorkspacePage className="drama-root drama-workflow-page" fluid scroll={false}>
                <DramaProjectTopbar
                    back={workflowBackTarget(projectId, searchParams, active, Boolean(routeEpisodeId), managing, stage === "configuring" ? undefined : selectedEpisodeId)}
                    backDisabled={workflowBusy || summaryQuery.isLoading}
                    name={summary?.project.name || "短剧制作"}
                    stage={managing ? "作品管理" : routeEpisodeId ? "单集创作" : "短剧创作"}
                    inlineControls={!managing}
                    controls={
                        managing ? (
                            <nav className="drama-workflow-management-tabs" aria-label="作品管理">
                                {[
                                    { key: "script", label: "剧本设定" },
                                    { key: "style", label: "风格设置" },
                                    { key: "assets", label: "主体资产" },
                                    { key: "episodes", label: "分集管理" },
                                ].map((tab) => (
                                    <button key={tab.key} type="button" aria-current={managementTab === tab.key ? "page" : undefined} disabled={workflowBusy} onClick={() => openManagement(tab.key)}>
                                        {tab.label}
                                    </button>
                                ))}
                            </nav>
                        ) : (
                            <WorkflowStepNav
                                active={active}
                                steps={steps.map((step) => ({
                                    ...step,
                                    disabled: workflowBusy || !summary || !isWorkflowStepAllowed(summary, step.key, { manualPreview: step.key === "preview", episodeId: selectedEpisodeId }),
                                }))}
                                onSelect={openStep}
                            />
                        )
                    }
                >
                    <Button type="text" icon={<FolderKanban className="size-4" />} disabled={workflowBusy} aria-label={managing ? "选择分集" : "作品管理"} title={managing ? "选择分集" : "作品管理"} onClick={() => openManagement("episodes")}>
                        <span className="drama-project-action-label">{managing ? "选择分集" : "作品管理"}</span>
                    </Button>
                    <Dropdown
                        trigger={["click"]}
                        menu={{
                            items: [
                                {
                                    key: "advanced",
                                    disabled: workflowBusy,
                                    label: (
                                        <span className="drama-workflow-advanced-menu">
                                            <strong>高级制作台</strong>
                                            <small>分集维护、任务处理与制作设置</small>
                                        </span>
                                    ),
                                    onClick: () => {
                                        if (workflowBusy) return;
                                        if (otherSettingsDirty || sourceState.dirty || sourceState.busy) {
                                            message.info("请先保存或放弃当前修改，再打开高级制作台");
                                            return;
                                        }
                                        navigate(dramaStudioPath(projectId, routeEpisodeId || searchParams.get("episode") || undefined, searchParams, "advanced"));
                                    },
                                },
                            ],
                        }}
                    >
                        <Button type="text" icon={<MoreHorizontal className="size-4" />} disabled={workflowBusy} aria-label="更多操作" title="更多操作">
                            <span className="drama-project-action-label">更多</span>
                        </Button>
                    </Dropdown>
                </DramaProjectTopbar>
                {summaryQuery.isLoading ? <WorkspaceLoadingState label="正在读取短剧" /> : null}
                {summaryQuery.isError ? <WorkspaceErrorState title="短剧暂时无法读取" description={summaryQuery.error instanceof Error ? summaryQuery.error.message : "请重试"} onRetry={refresh} /> : null}
                {summary && settings ? (
                    <>
                        <div className={`drama-workflow-body app-workspace-scroll${!episodesView && (active === "story" || active === "preview") ? " is-production" : ""}`}>
                            {showSmartPlanStatus ? (
                                canStartSmartPlan && currentGuideFailure?.step === "assets" ? (
                                    <div className="drama-workflow-notice" role="alert">
                                        <p>{currentGuideFailure.message}</p>
                                        <Button onClick={() => advanceGuide("assets", revision, true)}>重试启动分集规划</Button>
                                    </div>
                                ) : (
                                    <div className="drama-workflow-notice">
                                        <p role={initialTextFailed ? "alert" : "status"}>
                                            {initialTextFailed
                                                ? latestInitialTextJob?.error || (planning ? "分集规划失败" : "主体资产提取失败")
                                                : smartPlanPaused
                                                  ? summary.production.pauseReason || (extracting ? "主体资产提取已暂停" : "分集规划已暂停")
                                                  : extracting
                                                    ? "主体资产提取完成后将自动规划分集"
                                                    : "正在规划分集"}
                                        </p>
                                        {initialTextFailed ? (
                                            <Button loading={retryText.isPending} onClick={() => retryText.mutate(operation.capture())}>
                                                重试失败的文字任务
                                            </Button>
                                        ) : smartPlanPaused && (extracting || planning) ? (
                                            <Button loading={resumeSmartPlan.isPending} onClick={() => resumeSmartPlan.mutate(operation.capture())}>
                                                {extracting ? "继续资产提取" : "继续分集规划"}
                                            </Button>
                                        ) : null}
                                    </div>
                                )
                            ) : null}
                            {canFinishPreviewGuide && currentGuideFailure?.step === "story" ? (
                                <div className="drama-workflow-notice flex items-center gap-3 px-3 py-2" role="alert">
                                    <p>制作引导未能自动完成。{currentGuideFailure.message}</p>
                                    <Button onClick={() => advanceGuide("story", revision, true)}>重试更新制作状态</Button>
                                </div>
                            ) : null}
                            {episodeStyleId && episodeStyleQuery.isError ? (
                                <WorkspaceErrorState compact title="本集配置读取失败" description="请重新读取后再编辑或生成。" onRetry={() => void episodeStyleQuery.refetch()} />
                            ) : episodeConfigurationBusy ? (
                                <WorkspaceLoadingState label="正在读取本集配置" rows={1} />
                            ) : null}
                            {episodesView ? (
                                <WorkflowEpisodes
                                    summary={summary}
                                    busy={confirm.isPending || saveStyle.isPending}
                                    onChanged={refresh}
                                    onDirtyChange={sourceChanged}
                                    onOpenEpisode={(episodeId, step) => {
                                        const episode = summary.episodes.find((item) => item.id === episodeId);
                                        if (!episode) return;
                                        const entry = resolveWorkflowStep(summary, step ?? episodeWorkflowEntryStep(episode), episodeId);
                                        navigate(`/projects/${encodeURIComponent(projectId)}/e/${encodeURIComponent(episodeId)}?step=${entry}`);
                                    }}
                                />
                            ) : null}
                            {!episodesView && (active === "source" || active === "review") ? (
                                <WorkflowSourceReview
                                    summary={summary}
                                    step={active}
                                    episodeId={managing ? undefined : routeEpisodeId || queryEpisodeId || undefined}
                                    busy={confirm.isPending}
                                    onChanged={refresh}
                                    deletedEpisodeIds={deletedEpisodeIds}
                                    onEpisodeDeleted={onEpisodeDeleted}
                                    onEpisodeChange={(episodeId) => {
                                        const params = new URLSearchParams(searchParams);
                                        for (const key of ["scope", "segment", "shot", "editor", "media", "status", "cast"]) params.delete(key);
                                        params.set("step", "review");
                                        if (routeEpisodeId) {
                                            const pathname = `/projects/${encodeURIComponent(projectId)}/e/${encodeURIComponent(episodeId)}`;
                                            params.delete("episode");
                                            confirmedPathNavigation.current = { pathname, search: `?${params}` };
                                            navigate(`${pathname}?${params}`, { replace: true });
                                        } else {
                                            params.set("episode", episodeId);
                                            confirmedNavigation.current = `?${params}`;
                                            setSearchParams(params, { replace: true });
                                        }
                                    }}
                                    onStoryboardStarted={() => {
                                        const params = new URLSearchParams(searchParams);
                                        params.delete("manage");
                                        params.set("step", "story");
                                        confirmedNavigation.current = `?${params}`;
                                        setSearchParams(params, { replace: true });
                                    }}
                                    onDirtyChange={sourceChanged}
                                    onContinue={() => {
                                        const params = new URLSearchParams(searchParams);
                                        if (managing) {
                                            params.delete("step");
                                            params.set("manage", "style");
                                        } else {
                                            params.delete("manage");
                                            params.set("step", "style");
                                        }
                                        confirmedNavigation.current = `?${params}`;
                                        setSearchParams(params, { replace: true });
                                    }}
                                />
                            ) : null}
                            {active === "style" ? (
                                <>
                                    {episodeStyleId && episodeStyle ? (
                                        <p className="drama-workflow-notice">{episodeStyleNumber ? dramaEpisodeLabel(episodeStyleNumber) : "当前集"}配置；修改仅作用于本集，已有产物保持当前版本。</p>
                                    ) : !episodeStyleId ? (
                                        <p className="drama-workflow-notice">首次配置作为各集初始值；后续每集可单独修改，已有集保持各自配置。</p>
                                    ) : null}
                                    {settingsStale ? (
                                        <p className="drama-workflow-notice" role="alert">
                                            服务端配置已更新，当前调整基于旧版本，未覆盖你的修改。请重新载入后再继续。
                                            <Button size="small" type="link" onClick={() => setSettingsDraft(null)}>
                                                重新载入
                                            </Button>
                                        </p>
                                    ) : null}
                                    {!episodeStyleId || (episodeStyle && !episodeStyleQuery.isError) ? (
                                        <WorkflowConfiguration
                                            ref={configuration}
                                            summary={summary}
                                            settings={settings}
                                            textModel={models?.text}
                                            disabled={confirm.isPending || saveStyle.isPending || settingsStale || episodeConfigurationBusy}
                                            styleOnly={stage !== "configuring" && !episodeStyleId}
                                            scope={episodeStyleId ? "episode" : "project"}
                                            onChange={(value) => {
                                                if (settingsDraft && settingsDraft.revision !== revision) return;
                                                if (!savedSettings || (episodeStyleId && !episodeStyle)) return;
                                                setConfigurationSyncError("");
                                                if (failedConfiguration.current !== JSON.stringify(dramaGenerationConfiguration(value))) failedConfiguration.current = "";
                                                setSettingsDraft({
                                                    value,
                                                    baseline: settingsDraft?.baseline || savedSettings,
                                                    revision: settingsDraft?.revision || revision,
                                                    ...(episodeStyle ? { episodeRevision: settingsDraft?.episodeRevision ?? episodeStyle.episodeRevision } : {}),
                                                });
                                            }}
                                        />
                                    ) : null}
                                    {stage !== "configuring" && !episodeStyleId ? <WorkflowImpact projectId={projectId} revision={revision} /> : null}
                                </>
                            ) : null}
                            {active === "assets" ? (
                                <div className="drama-workflow-assets">
                                    {!managing && assetsPending ? (
                                        <p className="drama-workflow-notice" role="status">
                                            本集角色、场景和道具尚未提取完毕
                                        </p>
                                    ) : null}
                                    {textFailed && !(showSmartPlanStatus && initialTextFailed) ? (
                                        <Button loading={retryText.isPending} onClick={() => retryText.mutate(operation.capture())}>
                                            重试失败的文字任务
                                        </Button>
                                    ) : null}
                                    <WorkflowAssets
                                        variant={managing ? "library" : "episode"}
                                        episodeId={managing ? undefined : selectedEpisodeId}
                                        onEpisodeChange={(episodeId) => {
                                            const next = new URLSearchParams(searchParams);
                                            next.delete("episode");
                                            next.delete("manage");
                                            next.set("step", "assets");
                                            navigate(`/projects/${encodeURIComponent(projectId)}/e/${encodeURIComponent(episodeId)}?${next}`, { replace: true });
                                        }}
                                        summary={episodeSummary!}
                                        cast={castQuery.cast}
                                        busy={workflowBusy || media.state.submitting || retryText.isPending || episodeConfigurationBusy}
                                        loading={castQuery.isLoading}
                                        error={castQuery.error}
                                        onRetry={() => void castQuery.refetch()}
                                        onChanged={refresh}
                                        onGenerate={(cast, selectedId) => {
                                            if (!episodeConfigurationBusy) media.requestCastImage(cast, selectedId || episodeStyleId);
                                        }}
                                        onDirtyChange={sourceChanged}
                                        onContinue={
                                            !managing && !smartPlanPending
                                                ? () => {
                                                      if (canArrange) setModeTarget({ episodeId: selectedEpisodeId, initial: stage === "assets" });
                                                  }
                                                : undefined
                                        }
                                        continueDisabled={!canArrange}
                                        continuing={confirm.isPending || rescript.isPending}
                                    />
                                </div>
                            ) : null}
                            {!episodesView && (active === "story" || active === "preview") ? (
                                <WorkflowProduction
                                    summary={episodeSummary!}
                                    step={active}
                                    headerActions={storyHeaderActions}
                                    onChanged={refresh}
                                    busy={confirm.isPending || saveStyle.isPending || episodeConfigurationBusy}
                                    onDirtyChange={sourceChanged}
                                    onAllowMediaNavigation={(next) => {
                                        confirmedPathNavigation.current = next;
                                    }}
                                    embedded
                                />
                            ) : null}
                            {active === "assets" ? (
                                <QueueBar
                                    projectId={projectId}
                                    summary={summary}
                                    onJump={(job) => {
                                        if (episodeConfigurationBusy) return;
                                        if (job.kind === "cast_image" && job.shotId) setEditingCast(job.shotId);
                                        else if (job.kind === "video_export" || workflowJobShotMedia(job.kind)) void navigateToJob(job);
                                    }}
                                />
                            ) : null}
                        </div>
                        {!episodesView && active !== "story" && (footerStatus || hasFooterAction) ? (
                            <footer className="drama-workflow-footer" aria-label="制作流程引导">
                                {footerStatus}
                                {settingsStale ? (
                                    <Button onClick={() => setSettingsDraft(null)}>重新载入配置</Button>
                                ) : active === "style" && (stage !== "configuring" || episodeStyleId) ? (
                                    <>
                                        {otherSettingsDirty ? (
                                            <Button disabled={saveStyle.isPending} onClick={() => setSettingsDraft(null)}>
                                                放弃修改
                                            </Button>
                                        ) : null}
                                        <Button
                                            type="primary"
                                            disabled={
                                                styleCatalogUnavailable || saveStyle.isPending || episodeConfigurationBusy || (episodeStyleId ? Boolean(configIssue || episodeStyleIssue) : !settings?.styleName.trim() || !settings?.stylePrompt.trim())
                                            }
                                            loading={saveStyle.isPending}
                                            onClick={() => {
                                                if ((settingsDirty || corrected) && settings && savedSettings) {
                                                    saveStyle.mutate({ ticket: operation.capture(), draft: { ...(settingsDraft ?? { baseline: savedSettings, revision, episodeRevision: episodeStyle?.episodeRevision }), value: settings } });
                                                } else continueToAssets();
                                            }}
                                        >
                                            {otherSettingsDirty || corrected ? "保存并继续" : managing ? "继续：主体资产" : "继续：角色场景"}
                                        </Button>
                                    </>
                                ) : active === "source" ? (
                                    <Button type="primary" icon={<ArrowRight className="size-4" />} disabled={sourceState.dirty || sourceState.busy || !summary.production.chapterCount} onClick={() => openStep("review")}>
                                        下一步：剧本格式
                                    </Button>
                                ) : active === "review" && (managing || routeEpisodeId || stage !== "configuring") ? (
                                    <Button type="primary" icon={<ArrowRight className="size-4" />} disabled={sourceState.dirty || sourceState.busy || !summary.production.chapterCount} onClick={() => openStep("style")}>
                                        下一步：风格设置
                                    </Button>
                                ) : stage === "configuring" && active === "style" ? (
                                    <Button
                                        type="primary"
                                        disabled={styleCatalogUnavailable || !canConfirm || Boolean(configIssue)}
                                        loading={confirm.isPending}
                                        onClick={() => confirm.mutate({ ticket: operation.capture(), episodeId: selectedEpisodeId, episodeNumber: summary.episodes.find((episode) => episode.id === selectedEpisodeId)?.number })}
                                    >
                                        下一步：角色场景
                                    </Button>
                                ) : null}
                                {active === "style" && styleCatalogUnavailable ? (
                                    <span role={catalog.isError ? "alert" : "status"}>
                                        {catalog.isError ? "制作模型加载失败" : catalog.data ? "暂无可用文本模型" : "正在加载制作模型…"}
                                        {catalog.isError || catalog.data ? (
                                            <Button type="link" size="small" loading={catalog.isFetching} onClick={() => void catalog.refetch()}>
                                                重新加载
                                            </Button>
                                        ) : null}
                                    </span>
                                ) : null}
                                {active === "style" && (initialConfiguration || episodeStyleId) && configIssue ? (
                                    <span role="alert">
                                        当前视频模型{configIssue}，请先调整后再确认。
                                        <Button type="link" size="small" onClick={() => configuration.current?.focusIssue()}>
                                            去修改
                                        </Button>
                                    </span>
                                ) : null}
                                {active === "style" && episodeStyleIssue ? <span role="alert">{episodeStyleIssue}</span> : null}
                            </footer>
                        ) : null}
                    </>
                ) : null}
                {episodeSummary && editingCast ? <CastEditorDialog summary={episodeSummary} cast={castQuery.cast} castId={editingCast} episodeId={episodeStyleId} onClose={() => setEditingCast(undefined)} onChanged={refresh} /> : null}
                {summary && modeTarget && (!modeTarget.episodeId || episodeStyle?.episodeId === modeTarget.episodeId) ? (
                    <WorkflowModeDialog
                        open={modeOpen}
                        summary={summary}
                        episodeStyle={episodeStyle}
                        onCancel={() => setModeTarget(undefined)}
                        onConfirm={() => {
                            if (!modeOpen || confirm.isPending || rescript.isPending) throw new Error("当前操作已变化，请关闭后重新打开设置");
                            if (!modeTarget.episodeId || episodeStyle?.episodeId !== modeTarget.episodeId) throw new Error("本集配置尚未读取，请重新打开设置");
                            return rescript.mutateAsync({ episodeId: modeTarget.episodeId, ticket: operation.capture() });
                        }}
                        onGenerationStateChange={modeGenerationChanged}
                        registerGenerationFlush={registerModeGenerationFlush}
                    />
                ) : null}
                <DramaMediaActionDialog controller={media} />
                <AppModal
                    open={
                        blocker.state === "blocked" &&
                        (manualStyleSaving ||
                            otherSettingsDirty ||
                            sourceState.dirty ||
                            (sourceState.busy && !sourceEditorState.automatic) ||
                            settingsStale ||
                            (generationDirty && Boolean(configIssue || episodeConfigurationBusy || configurationSyncError)))
                    }
                    title={manualStyleSaving ? "风格正在保存" : "当前修改尚未保存"}
                    onCancel={() => blocker.reset?.()}
                    footer={[
                        <Button key="stay" onClick={() => blocker.reset?.()}>
                            继续编辑
                        </Button>,
                        <Button
                            key="leave"
                            danger
                            disabled={manualStyleSaving}
                            onClick={() => {
                                if (manualStyleSaving) return;
                                setSettingsDraft(null);
                                blocker.proceed?.();
                            }}
                        >
                            放弃修改并离开
                        </Button>,
                    ]}
                >
                    <p>{manualStyleSaving ? "请等待风格保存完成后再离开。保存成功后将进入当前范围的主体页。" : "离开后未保存的正文、范围或配置将丢失。正在提交的操作仍可能在服务端完成。"}</p>
                </AppModal>
            </WorkspacePage>
        </DramaMediaActionProvider>
    );
}
