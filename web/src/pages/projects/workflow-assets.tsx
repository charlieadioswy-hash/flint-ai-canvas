import { useEffect, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Input, Select } from "antd";
import { ArrowRight, ChevronLeft, ChevronRight, Gem, Check, MapPinned, Plus, ScanText, UsersRound } from "lucide-react";

import { dramaEpisodeLabel } from "@/lib/drama/drama-format";
import { AppModal } from "@/components/ui/product/app-modal";
import { dramaKeys } from "@/lib/drama/drama-query-keys";
import { createDramaCast, deleteDramaCast, extractDramaCast, getDramaCastImpact, getDramaEpisodeStyle, listDramaJobs, type DramaCast, type DramaCastKind, type DramaJob, type DramaSummary } from "@/services/api/drama";
import { ApiError } from "@/services/api/request";
import { useUserStore } from "@/stores/use-user-store";

import { CAST_KIND_LABEL } from "./drama-shared";
import { GuideAssets } from "./guide-panels";
import { DramaMediaEpisodeScope } from "./studio/drama-media-action-context";
import { WorkflowAssetBatchImport } from "./workflow-asset-batch-import";
import { WorkflowAssetScope } from "./workflow-asset-scope";
import { WorkflowAssetLibrary } from "./workflow-asset-library";
import { WorkflowBatch } from "./workflow-batch";
import { WorkflowCharacterLibrary, type WorkflowCharacterLibraryControls } from "./workflow-character-library";
import { CastEditorDialog } from "./studio/cast-editor-dialog";
import { useDramaOperationScope } from "./studio/use-drama-operation-scope";
import "./workflow-assets.css";

const KINDS = ["character", "scene", "prop"] as const satisfies readonly DramaCastKind[];
const TEXT_JOBS = { kinds: ["bible", "plan", "script", "segment_prompt"] } as const;

export type WorkflowAssetsProps = {
    variant?: "library" | "episode";
    episodeId?: string;
    onEpisodeChange?: (episodeId: string) => void;
    summary: DramaSummary;
    cast: DramaCast[];
    loading?: boolean;
    busy?: boolean;
    error?: unknown;
    onRetry?: () => void;
    onChanged: () => void;
    onGenerate: (cast: DramaCast, episodeId?: string) => void;
    onDirtyChange?: (dirty: boolean, busy: boolean) => void;
    onContinue?: () => void;
    continueDisabled?: boolean;
    continuing?: boolean;
};

type AddDraft = { name: string };

function belongsToProject(item: DramaCast, projectId: string) {
    return item.projectId === projectId;
}

export function WorkflowAssets(props: WorkflowAssetsProps) {
    const userId = useUserStore((state) => state.user?.id || "");
    return <WorkflowAssetsSession key={`${userId}:${props.summary.project.id}:${props.variant || "episode"}:${props.episodeId || ""}`} {...props} />;
}

function WorkflowAssetsSession({
    summary,
    cast,
    variant = "episode",
    episodeId,
    onEpisodeChange,
    loading = false,
    busy = false,
    error,
    onRetry,
    onChanged,
    onGenerate,
    onDirtyChange,
    onContinue,
    continueDisabled = false,
    continuing = false,
}: WorkflowAssetsProps) {
    const { message } = App.useApp();
    const queryClient = useQueryClient();
    const userId = useUserStore((state) => state.user?.id || "");
    const projectId = summary.project.id;
    const revision = summary.production.revision;
    const guideStep = summary.guide?.step || summary.production.guideStep;
    const assetEditBlocked = guideStep === "configuring";
    const extractionStageBlocked = summary.production.stage === "bible" || Boolean(guideStep && !["assets", "story", "completed"].includes(guideStep));
    const operation = useDramaOperationScope(projectId);
    const [deleteDraft, setDeleteDraft] = useState<{ cast: DramaCast; revision: number; ticket: ReturnType<typeof operation.capture> }>();
    const deleteImpact = useQuery({
        queryKey: ["drama", projectId, "cast-impact", deleteDraft?.cast.id, "delete", userId, deleteDraft?.revision],
        queryFn: ({ signal }) => getDramaCastImpact(projectId, deleteDraft!.cast.id, signal),
        enabled: Boolean(deleteDraft),
        retry: false,
        refetchOnWindowFocus: false,
    });
    const [kind, setKind] = useState<DramaCastKind>("character");
    const [localEpisodeId, setLocalEpisodeId] = useState(() => summary.episodes.slice().sort((left, right) => left.number - right.number)[0]?.id || "");
    const [addOpen, setAddOpen] = useState(false);
    const [batchAddOpen, setBatchAddOpen] = useState(false);
    const [batchAddState, setBatchAddState] = useState({ dirty: false, busy: false });
    const [addKind, setAddKind] = useState<DramaCastKind>("character");
    const [addDraft, setAddDraft] = useState<AddDraft>({ name: "" });
    const [created, setCreated] = useState<DramaCast>();
    const [editingId, setEditingId] = useState<string>();
    const [libraryStates, setLibraryStates] = useState<Partial<Record<DramaCastKind, { dirty: boolean; busy: boolean }>>>({});
    const [editorState, setEditorState] = useState({ dirty: false, busy: false });
    const [batchActivity, setBatchActivity] = useState<Partial<Record<DramaCastKind, boolean>>>({});
    const [extractingKinds, setExtractingKinds] = useState<Partial<Record<DramaCastKind, boolean>>>({});
    const attempted = useRef(new Set<string>());
    const [failedRequests, setFailedRequests] = useState<Record<string, string>>({});
    const activeExtractionIds = useRef(new Set<string>());
    const mutationLock = useRef(false);
    const latest = useRef({ onChanged, onGenerate, onDirtyChange });

    const projectCast = cast.filter((item) => belongsToProject(item, projectId));
    const counts = Object.fromEntries(KINDS.map((item) => [item, projectCast.filter((entry) => entry.kind === item && !entry.parentId).length])) as Record<DramaCastKind, number>;
    const episodes = summary.episodes.filter((episode) => episode.id).sort((left, right) => left.number - right.number);
    const selectedEpisodeId = episodeId ?? localEpisodeId;
    const configurationEpisodeId = variant === "episode" ? selectedEpisodeId : "";
    const episodeSettingsQuery = useQuery({
        queryKey: ["drama-episode-style", userId, projectId, configurationEpisodeId, revision],
        queryFn: ({ signal }) => getDramaEpisodeStyle(projectId, configurationEpisodeId, signal),
        enabled: Boolean(configurationEpisodeId),
    });
    const episodeConfiguration = episodeSettingsQuery.data?.episodeId === configurationEpisodeId && episodeSettingsQuery.data.projectId === projectId ? episodeSettingsQuery.data : undefined;
    const configurationBusy = variant === "episode" && (!episodeConfiguration || episodeSettingsQuery.isError);
    const effectiveSettings = variant === "episode" ? episodeConfiguration?.settings || summary.production.settings : summary.production.settings;
    const assetSummary = effectiveSettings === summary.production.settings ? summary : { ...summary, production: { ...summary.production, settings: effectiveSettings } };
    const episodeIndex = episodes.findIndex((episode) => episode.id === selectedEpisodeId);
    const extractionJobs = useQuery({
        queryKey: dramaKeys.jobList(projectId, TEXT_JOBS),
        queryFn: ({ signal }) => listDramaJobs(projectId, 120, signal, TEXT_JOBS),
        enabled: !extractionStageBlocked || guideStep === "assets",
        refetchInterval: (query) => (query.state.status === "error" || query.state.data?.jobs.some((job) => job.status === "queued" || job.status === "running") || summary.jobCounts.queued || summary.jobCounts.running ? 2_500 : false),
    });
    const activeTextJobs = (extractionJobs.data?.jobs || []).filter((job) => ["bible", "plan", "script", "segment_prompt"].includes(job.kind) && (job.status === "queued" || job.status === "running"));
    const otherTextJobs = activeTextJobs.filter((job) => job.kind !== "bible" || !job.assetKind);
    const initialExtractionActive = otherTextJobs.some((job) => job.kind === "bible" && (variant === "library" || !job.sourceEpisodeIds?.length || job.sourceEpisodeIds.includes(selectedEpisodeId)));
    useEffect(() => {
        if (created && cast.some((item) => item.id === created.id && item.projectId === projectId)) setCreated(undefined);
    }, [cast, created, projectId]);
    const editorCast = created && created.projectId === projectId && !projectCast.some((item) => item.id === created.id) ? [...projectCast, created] : projectCast;
    const locked = busy || configurationBusy;

    const refreshProject = (ticket: ReturnType<typeof operation.capture>) => {
        if (!operation.isCurrent(ticket)) return;
        void queryClient.invalidateQueries({ queryKey: dramaKeys.summary(ticket.projectId) });
        void queryClient.invalidateQueries({ queryKey: dramaKeys.cast(ticket.projectId) });
        void queryClient.invalidateQueries({ queryKey: dramaKeys.assetScope(ticket.projectId, userId) });
        void queryClient.invalidateQueries({ queryKey: dramaKeys.chapters(ticket.projectId) });
        void queryClient.invalidateQueries({ queryKey: ["drama-shot-reference-cast", userId, ticket.projectId] });
        latest.current.onChanged();
    };
    useEffect(() => {
        if (!extractionJobs.data || extractionJobs.isError) return;
        let finished = false;
        for (const job of extractionJobs.data.jobs) {
            if (job.kind !== "bible") continue;
            if (job.status === "queued" || job.status === "running") activeExtractionIds.current.add(job.id);
            else if (activeExtractionIds.current.delete(job.id)) finished = true;
        }
        if (finished) refreshProject(operation.capture());
    }, [extractionJobs.data, extractionJobs.isError]);

    const create = useMutation({
        mutationFn: async (input: { kind: DramaCastKind; name: string; expectedRevision: number; ticket: ReturnType<typeof operation.capture> }) => {
            if (!operation.isCurrent(input.ticket)) throw new Error("作品或登录状态已变化，请重新操作");
            const name = input.name.trim();
            if (!name) throw new Error("请填写名称");
            if (name.length > 60) throw new Error("名称不能超过 60 字");
            return createDramaCast(input.ticket.projectId, { kind: input.kind, name, expectedRevision: input.expectedRevision, ...(configurationEpisodeId ? { episodeId: configurationEpisodeId } : {}) });
        },
        onSuccess: ({ cast: createdCast }, input) => {
            if (!operation.isCurrent(input.ticket)) return;
            setCreated(createdCast);
            setEditingId(createdCast.id);
            setAddDraft({ name: "" });
            setAddOpen(false);
            refreshProject(input.ticket);
            message.success(variant === "episode" ? "已新增本集资产，可继续编辑文字设定" : "已保存到作品资产，可继续编辑文字设定");
        },
        onError: (error, input) => {
            if (!operation.isCurrent(input.ticket)) return;
            message.error(error instanceof Error ? error.message : "新增失败");
        },
        onSettled: () => {
            mutationLock.current = false;
        },
    });

    const remove = useMutation({
        mutationFn: async (input: NonNullable<typeof deleteDraft> & { deleteScopeToken: string }) => {
            if (!operation.isCurrent(input.ticket)) throw new Error("作品或登录状态已变化，请重新操作");
            return deleteDramaCast(input.ticket.projectId, input.cast.id, input.revision, input.deleteScopeToken);
        },
        onSuccess: (_, input) => {
            if (!operation.isCurrent(input.ticket)) return;
            setDeleteDraft(undefined);
            void queryClient.invalidateQueries({ queryKey: ["drama-shot-reference-cast", userId, input.ticket.projectId] });
            void queryClient.invalidateQueries({ queryKey: ["drama-shot-media", userId, input.ticket.projectId] });
            refreshProject(input.ticket);
            message.success(`已删除${CAST_KIND_LABEL[input.cast.kind]}「${input.cast.name}」`);
        },
        onError: (error, input) => {
            if (!operation.isCurrent(input.ticket)) return;
            if (error instanceof ApiError && error.reason === "drama_cast_delete_scope_changed") {
                void deleteImpact.refetch();
                return;
            }
            message.error(error instanceof Error ? error.message : "删除失败");
        },
        onSettled: () => {
            mutationLock.current = false;
        },
    });
    const extract = useMutation({
        mutationFn: async (input: { kind: DramaCastKind; expectedRevision: number; episodeId: string; key: string; ticket: ReturnType<typeof operation.capture> }) => {
            if (!operation.isCurrent(input.ticket)) throw new Error("作品或登录状态已变化，请重新操作");
            const source = input.episodeId && episodes.some((episode) => episode.id === input.episodeId) ? { episodeIds: [input.episodeId] } : null;
            if (!source) throw new Error("请先选择有效剧集，再提取本集资产");
            return extractDramaCast(input.ticket.projectId, { expectedRevision: input.expectedRevision, kind: input.kind, ...source });
        },
        onSuccess: async (result, input) => {
            if (!operation.isCurrent(input.ticket)) return;
            const queryKey = dramaKeys.jobList(input.ticket.projectId, TEXT_JOBS);
            await queryClient.cancelQueries({ queryKey, exact: true });
            if (!operation.isCurrent(input.ticket)) return;
            activeExtractionIds.current.add(result.job.id);
            queryClient.setQueryData<{ jobs: DramaJob[] }>(queryKey, (previous) => ({ jobs: [result.job, ...(previous?.jobs || []).filter((job) => job.id !== result.job.id)] }));
            refreshProject(input.ticket);
        },
        onError: (error, input) => {
            if (!operation.isCurrent(input.ticket)) return;
            refreshProject(input.ticket);
            setFailedRequests((prev) => ({ ...prev, [input.key]: error instanceof Error ? error.message : "资产提取失败，请重试" }));
        },
        onSettled: (_, __, input) => {
            if (operation.isCurrent(input.ticket)) setExtractingKinds((previous) => ({ ...previous, [input.kind]: false }));
        },
    });
    const pending = create.isPending || remove.isPending;
    const extractionSubmitting = KINDS.some((kind) => extractingKinds[kind]);
    const libraryState = { dirty: KINDS.some((kind) => libraryStates[kind]?.dirty), busy: KINDS.some((kind) => libraryStates[kind]?.busy) };
    const batchBusy = KINDS.some((kind) => batchActivity[kind]);
    const editingFrozen = locked || pending || Boolean(deleteDraft) || libraryState.busy || editorState.busy || batchBusy;
    const frozen = editingFrozen || extractionSubmitting;
    let assetDisabledReason: string | undefined;
    if (configurationBusy) {
        if (!configurationEpisodeId) assetDisabledReason = "请先选择剧集";
        else if (episodeSettingsQuery.isError || episodeSettingsQuery.isSuccess) assetDisabledReason = "本集配置读取失败，请重新读取";
        else assetDisabledReason = "正在读取本集配置，请稍候";
    } else if (assetEditBlocked) assetDisabledReason = "请先完成作品制作配置";
    else if (frozen || batchAddOpen) assetDisabledReason = "请等待当前操作完成";
    const assetFrozen = Boolean(assetDisabledReason);
    latest.current = { onChanged, onGenerate, onDirtyChange };
    const dirty = Boolean(addDraft.name.trim()) || batchAddState.dirty || libraryState.dirty || editorState.dirty;
    useEffect(() => {
        latest.current.onDirtyChange?.(dirty, pending || batchAddState.busy || extractionSubmitting || locked || Boolean(deleteDraft) || libraryState.busy || editorState.busy || batchBusy);
    }, [dirty, pending, batchAddState.busy, extractionSubmitting, locked, deleteDraft, libraryState.busy, editorState.busy, batchBusy]);
    useEffect(() => () => latest.current.onDirtyChange?.(false, false), []);
    const reportLibraryState = (kind: DramaCastKind, dirty: boolean, busy: boolean) => setLibraryStates((previous) => (previous[kind]?.dirty === dirty && previous[kind]?.busy === busy ? previous : { ...previous, [kind]: { dirty, busy } }));
    const libraryBlocked = (kind: DramaCastKind) => locked || pending || extractionSubmitting || Boolean(deleteDraft) || assetEditBlocked || editorState.busy || batchBusy || KINDS.some((other) => other !== kind && libraryStates[other]?.busy);

    const submitAdd = () => {
        if (assetFrozen || mutationLock.current) return;
        mutationLock.current = true;
        const expectedRevision = revision;
        const ticket = operation.capture();
        create.mutate({ kind: addKind, name: addDraft.name, expectedRevision, ticket });
    };

    const openAdd = (nextKind: DramaCastKind) => {
        if (assetFrozen) return;
        if (addDraft.name.trim() && addKind !== nextKind) {
            message.info(`请先保存或取消正在新增的${CAST_KIND_LABEL[addKind]}`);
            return;
        }
        setAddKind(nextKind);
        setAddOpen(true);
    };
    const selectEpisode = (id: string) => {
        if (frozen || dirty || editingId || !episodes.some((episode) => episode.id === id)) return;
        if (onEpisodeChange) onEpisodeChange(id);
        else setLocalEpisodeId(id);
    };
    const openDelete = (item: DramaCast) => {
        if (assetFrozen || !projectCast.some((current) => current.id === item.id && !current.parentId)) return;
        if (dirty || editingId) {
            message.info("请先保存或取消当前修改，再删除资产");
            return;
        }
        remove.reset();
        setDeleteDraft({ cast: item, revision, ticket: operation.capture() });
    };
    const deleteStale = Boolean(
        deleteDraft &&
        (deleteDraft.revision !== revision ||
            !projectCast.some((item) => item.id === deleteDraft.cast.id) ||
            !operation.isCurrent(deleteDraft.ticket) ||
            (deleteImpact.isSuccess && (deleteImpact.data.castId !== deleteDraft.cast.id || deleteImpact.data.revision !== deleteDraft.revision))),
    );
    const deleteScopeToken = deleteImpact.data?.deleteScopeToken;
    const deleteImpactReady = deleteImpact.isSuccess && !deleteImpact.isFetching && !deleteStale && Boolean(deleteScopeToken);
    const deleteUsage = [deleteImpact.data?.segments ? `${deleteImpact.data.segments} 个剧情段` : "", deleteImpact.data?.shots ? `${deleteImpact.data.shots} 个镜头` : ""].filter(Boolean).join("、");
    const deleteLooks = deleteImpactReady ? deleteImpact.data.assetIds.filter((id) => id !== deleteDraft?.cast.id).length : 0;
    const submitDelete = () => {
        if (!deleteDraft || !deleteScopeToken || !deleteImpactReady || mutationLock.current || locked || pending || assetEditBlocked || libraryState.busy || editorState.busy || batchBusy) return;
        mutationLock.current = true;
        remove.mutate({ ...deleteDraft, deleteScopeToken });
    };
    const extractionBlocked =
        busy ||
        pending ||
        Boolean(deleteDraft) ||
        libraryState.busy ||
        editorState.busy ||
        batchBusy ||
        assetEditBlocked ||
        loading ||
        dirty ||
        Boolean(editingId) ||
        extractionStageBlocked ||
        (variant === "episode" && !episodes.some((episode) => episode.id === selectedEpisodeId)) ||
        extractionJobs.isPending ||
        extractionJobs.isError ||
        otherTextJobs.length > 0;
    const needsAssets = variant === "episode" && episodes[episodeIndex]?.assetsReady === false;
    const scopedJobs = (extractionJobs.data?.jobs || []).filter((job) => job.kind === "bible" && job.sourceEpisodeIds?.includes(selectedEpisodeId)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const initialJob = scopedJobs.find((job) => !job.assetKind);
    const tasks = KINDS.map((kind) => {
        const key = JSON.stringify([userId, projectId, selectedEpisodeId, kind]);
        const job = scopedJobs.find((job) => job.assetKind === kind);
        const active = extractingKinds[kind] || activeTextJobs.some((item) => item.assetKind === kind && item.sourceEpisodeIds?.includes(selectedEpisodeId));
        const failed = failedRequests[key] || (job && ["failed", "canceled"].includes(job.status) && (job.error || "任务未完成"));
        return { kind, key, job, active, failed };
    });
    // The first episode is already queued by guide confirmation. Only fill gaps in later episodes.
    const submitMissing = (retry = false) => {
        if (!needsAssets || extractionBlocked || configurationBusy || mutationLock.current || extractionJobs.isFetching || summary.production.status === "paused" || initialJob?.status === "succeeded") return;
        for (const { kind, key, job, failed } of tasks) {
            if (job?.status === "succeeded" || activeTextJobs.some((item) => item.assetKind === kind) || extractingKinds[kind]) continue;
            if (retry ? !failed : failed || attempted.current.has(key)) continue;
            attempted.current.add(key);
            setFailedRequests((prev) => ({ ...prev, [key]: "" }));
            setExtractingKinds((prev) => ({ ...prev, [kind]: true }));
            extract.mutate({ kind, key, expectedRevision: revision, episodeId: selectedEpisodeId, ticket: operation.capture() });
        }
    };
    useEffect(() => {
        submitMissing();
    }, [needsAssets, selectedEpisodeId, projectId, userId, extractionBlocked, configurationBusy, extractionJobs.isFetching, extractionJobs.data, summary.production.status]);
    const inProgress = initialExtractionActive || tasks.some((task) => task.active);
    const paused = summary.production.status === "paused";
    const failure = tasks.find((task) => task.failed && !task.active);
    const showProgress = variant === "episode" && !assetEditBlocked && (inProgress || needsAssets || (!selectedEpisodeId && summary.production.stage === "bible"));
    const initialFailure = initialJob?.status === "failed" || initialJob?.status === "canceled";
    const waitingForOtherJob = !inProgress && !!otherTextJobs.length;
    const showMotion = !paused && !extractionJobs.isError && (inProgress || (!failure && !initialFailure && !waitingForOtherJob));
    let progressTitle = "正在准备本集资产";
    let progressHint = "任务状态将自动更新。";
    if (extractionJobs.isError) progressTitle = "暂时无法读取提取进度";
    else if (paused) {
        progressTitle = "提取已暂停";
        progressHint = summary.production.pauseReason || "恢复制作后可继续提取。";
    } else if (inProgress) {
        progressTitle = "正在提取角色、场景和道具";
        progressHint = "正在分析剧本，完成后自动更新本集资产。";
    } else if (failure) progressTitle = "部分资产提取未完成";
    else if (initialFailure) {
        progressTitle = "本集资产提取失败";
        progressHint = initialJob.error || "请重试失败的文字任务。";
    } else if (waitingForOtherJob) progressTitle = "等待当前文字任务完成";

    const renderAssets = (libraryControls: WorkflowCharacterLibraryControls) => (
        <section className={`drama-workflow-assets is-${variant}`} aria-label="主体资产">
            <header className="drama-workflow-assets-head">
                <div className="drama-workflow-assets-heading">
                    <h2>{variant === "library" ? "主体资产" : "主体管理"}</h2>
                    {variant === "episode" ? (
                        <nav className="drama-workflow-assets-episode-nav" aria-label="主体管理选集">
                            <Button
                                type="text"
                                icon={<ChevronLeft className="size-4" />}
                                aria-label="上一集主体资产"
                                disabled={frozen || dirty || Boolean(editingId) || episodeIndex <= 0}
                                onClick={() => selectEpisode(episodes[episodeIndex - 1]?.id || "")}
                            />
                            <Select
                                aria-label="主体管理剧集"
                                value={selectedEpisodeId || undefined}
                                placeholder="暂无剧集"
                                disabled={frozen || dirty || Boolean(editingId) || !episodes.length}
                                onChange={selectEpisode}
                                options={episodes.map((episode) => ({ value: episode.id, label: dramaEpisodeLabel(episode.number), title: dramaEpisodeLabel(episode.number, episode.title) }))}
                            />
                            <Button
                                type="text"
                                icon={<ChevronRight className="size-4" />}
                                aria-label="下一集主体资产"
                                disabled={frozen || dirty || Boolean(editingId) || episodeIndex < 0 || episodeIndex >= episodes.length - 1}
                                onClick={() => selectEpisode(episodes[episodeIndex + 1]?.id || "")}
                            />
                        </nav>
                    ) : null}
                </div>
                <div className="drama-workflow-assets-actions">
                    {variant === "library" ? (
                        <Button icon={<Plus className="size-3.5" />} disabled={assetFrozen} onClick={() => openAdd(kind)}>
                            新增{CAST_KIND_LABEL[kind]}
                        </Button>
                    ) : null}
                    {onContinue ? (
                        <Button type="primary" icon={<ArrowRight className="size-3.5" />} disabled={continueDisabled || frozen || dirty || showProgress} loading={continuing} onClick={onContinue}>
                            编排剧本
                        </Button>
                    ) : null}
                </div>
            </header>

            {showProgress && (
                <div className="drama-extraction" role="status" aria-live="polite" aria-busy={showMotion}>
                    <div className="drama-extraction-sheet" aria-hidden>
                        <ScanText size={26} />
                    </div>
                    <div className="drama-extraction-copy">
                        <strong>{progressTitle}</strong>
                        <p>{failure?.failed || progressHint}</p>
                    </div>
                    <div className="drama-extraction-items">
                        {tasks.map(({ kind, job, active, failed }) => {
                            const done = !initialExtractionActive && job?.status === "succeeded";
                            const Icon = done ? Check : kind === "character" ? UsersRound : kind === "scene" ? MapPinned : Gem;
                            return (
                                <span key={kind} data-active={!!(showMotion && (initialExtractionActive || active))}>
                                    <Icon size={16} aria-hidden />
                                    {CAST_KIND_LABEL[kind]}
                                    {done ? "已完成" : failed && !active ? "待重试" : ""}
                                </span>
                            );
                        })}
                    </div>
                    {failure && !paused && (
                        <Button disabled={extractionBlocked || extractionJobs.isFetching || configurationBusy} onClick={() => submitMissing(true)}>
                            重试失败项
                        </Button>
                    )}
                    {extractionJobs.isError && <Button onClick={() => void extractionJobs.refetch()}>刷新进度</Button>}
                </div>
            )}
            {assetEditBlocked ? <p role="status">请先完成风格设置，进入角色场景后再新增或编辑资产。</p> : null}
            {variant === "episode" && episodeSettingsQuery.isError ? (
                <p role="alert">
                    本集配置读取失败，暂不能修改或生成资产。<Button onClick={() => void episodeSettingsQuery.refetch()}>重新读取</Button>
                </p>
            ) : configurationBusy ? (
                <p role="status">{configurationEpisodeId ? "正在读取本集配置…" : "请先创建或选择剧集"}</p>
            ) : null}

            {variant === "library" ? (
                <div className="drama-workflow-assets-library-toolbar">
                    <div className="drama-workflow-assets-tabs" role="group" aria-label="主体资产分类">
                        {KINDS.map((item) => (
                            <button key={item} type="button" aria-pressed={kind === item} disabled={(editingFrozen || libraryState.dirty) && kind !== item} onClick={() => setKind(item)}>
                                {CAST_KIND_LABEL[item]}
                                <span>{counts[item]}</span>
                            </button>
                        ))}
                    </div>
                    <div className="drama-workflow-assets-actions">
                        {kind === "character" ? (
                            libraryControls.importTrigger
                        ) : (
                            <WorkflowAssetLibrary
                                key={kind}
                                projectId={projectId}
                                kind={kind}
                                cast={projectCast}
                                busy={libraryBlocked(kind)}
                                onChanged={() => refreshProject(operation.capture())}
                                onDirtyChange={(dirty, busy) => reportLibraryState(kind, dirty, busy)}
                            />
                        )}
                    </div>
                </div>
            ) : null}

            {addOpen ? (
                <form
                    className="drama-workflow-assets-add"
                    aria-label={`快速新增${CAST_KIND_LABEL[addKind]}`}
                    onSubmit={(event) => {
                        event.preventDefault();
                        submitAdd();
                    }}
                >
                    <fieldset disabled={frozen}>
                        <legend>快速新增{CAST_KIND_LABEL[addKind]}</legend>
                        <p>先保存名称，再补充文字设定。这里不会猜测描述或开始生成图片。</p>
                        <label>
                            名称
                            <Input aria-label="资产名称" disabled={assetEditBlocked} maxLength={60} value={addDraft.name} onChange={(event) => setAddDraft((current) => ({ ...current, name: event.target.value }))} />
                        </label>
                        <div className="drama-workflow-assets-actions">
                            <Button htmlType="button" disabled={assetFrozen} onClick={() => setBatchAddOpen(true)}>
                                批量录入
                            </Button>
                            <Button
                                htmlType="button"
                                disabled={create.isPending}
                                onClick={() => {
                                    setAddOpen(false);
                                    setAddDraft({ name: "" });
                                }}
                            >
                                取消
                            </Button>
                            <Button htmlType="submit" type="primary" loading={create.isPending} disabled={assetFrozen || !addDraft.name.trim()}>
                                保存资产
                            </Button>
                        </div>
                    </fieldset>
                </form>
            ) : null}

            {batchAddOpen ? (
                <WorkflowAssetBatchImport
                    projectId={projectId}
                    episodeId={configurationEpisodeId || undefined}
                    expectedRevision={revision}
                    kind={addKind}
                    existingCast={projectCast}
                    castStatus={loading ? "loading" : error ? "error" : "ready"}
                    onRetryCast={onRetry || onChanged}
                    disabled={frozen || assetEditBlocked}
                    onClose={() => {
                        setBatchAddOpen(false);
                        setBatchAddState({ dirty: false, busy: false });
                    }}
                    onChanged={() => {
                        refreshProject(operation.capture());
                        if (!addDraft.name.trim()) setAddOpen(false);
                    }}
                    onConflict={() => refreshProject(operation.capture())}
                    onStateChange={setBatchAddState}
                />
            ) : null}

            <div className="drama-workflow-assets-results" aria-label="角色、场景与道具列表">
                {error ? (
                    <p role="alert">
                        资产读取失败，已加载的设定会保留。<Button onClick={onRetry || onChanged}>重试</Button>
                    </p>
                ) : null}
                {loading && !counts[kind] ? (
                    <p className="drama-workflow-assets-status" role="status">
                        正在读取本作品资产
                    </p>
                ) : null}
                <DramaMediaEpisodeScope episodeId={configurationEpisodeId || undefined}>
                    <WorkflowAssetScope
                        key={variant}
                        summary={summary}
                        cast={projectCast}
                        kind={variant === "library" ? kind : undefined}
                        episodeId={variant === "episode" ? selectedEpisodeId : undefined}
                        showToolbar={variant === "library"}
                        blockedReason={assetDisabledReason}
                        onChanged={onChanged}
                    >
                        {(visible, refreshBlockReason) => (
                            <div className="drama-workflow-assets-columns">
                                {(variant === "library" ? [kind] : KINDS).map((columnKind) => (
                                    <WorkflowAssetColumn
                                        key={`${selectedEpisodeId}:${columnKind}`}
                                        summary={assetSummary}
                                        episodeId={configurationEpisodeId || undefined}
                                        kind={columnKind}
                                        cast={visible.filter((item) => item.kind === columnKind)}
                                        blockedReason={assetDisabledReason || refreshBlockReason}
                                        loading={loading}
                                        selectable={variant === "episode"}
                                        headerActions={
                                            variant === "episode" ? (
                                                columnKind === "character" ? (
                                                    libraryControls.importTrigger
                                                ) : (
                                                    <WorkflowAssetLibrary
                                                        projectId={projectId}
                                                        episodeId={configurationEpisodeId || undefined}
                                                        kind={columnKind}
                                                        cast={projectCast}
                                                        busy={libraryBlocked(columnKind) || Boolean(refreshBlockReason)}
                                                        onChanged={() => refreshProject(operation.capture())}
                                                        onDirtyChange={(dirty, busy) => reportLibraryState(columnKind, dirty, busy)}
                                                    />
                                                )
                                            ) : null
                                        }
                                        onBusyChange={(busy) => setBatchActivity((previous) => (previous[columnKind] === busy ? previous : { ...previous, [columnKind]: busy }))}
                                        onChanged={onChanged}
                                        onAdd={() => openAdd(columnKind)}
                                        onEdit={(item) => {
                                            if (!assetFrozen) setEditingId(item.id);
                                        }}
                                        onGenerate={(item) => {
                                            if (!assetFrozen) onGenerate(item, configurationEpisodeId || undefined);
                                        }}
                                        onDelete={openDelete}
                                        onSaveToLibrary={libraryControls.saveToLibrary}
                                    />
                                ))}
                            </div>
                        )}
                    </WorkflowAssetScope>
                </DramaMediaEpisodeScope>
            </div>

            <AppModal
                open={Boolean(deleteDraft)}
                title={deleteDraft ? `删除「${deleteDraft.cast.name}」？` : "删除资产"}
                rootClassName="drama-root"
                okText="确认删除"
                cancelText="取消"
                confirmLoading={remove.isPending}
                okButtonProps={{ danger: true, disabled: !deleteImpactReady || locked || assetEditBlocked || create.isPending || libraryState.busy || editorState.busy || batchBusy }}
                cancelButtonProps={{ disabled: remove.isPending }}
                maskClosable={!remove.isPending}
                keyboard={!remove.isPending}
                closable={!remove.isPending}
                onCancel={() => {
                    if (!remove.isPending) setDeleteDraft(undefined);
                }}
                onOk={submitDelete}
            >
                <p>{deleteLooks ? `将从整个作品中移除此角色及其 ${deleteLooks} 个造型。` : "将从整个作品中移除此资产。"}</p>
                {deleteStale ? (
                    <p role="alert">作品内容已更新，请关闭后重新选择要删除的资产。</p>
                ) : deleteImpact.isError || (deleteImpact.isSuccess && !deleteImpact.isFetching && !deleteScopeToken) ? (
                    <p role="alert">
                        无法检查资产引用。
                        <Button type="link" size="small" onClick={() => void deleteImpact.refetch()}>
                            重试
                        </Button>
                    </p>
                ) : !deleteImpactReady ? (
                    <p role="status">正在检查资产引用…</p>
                ) : deleteUsage ? (
                    <p>已关联 {deleteUsage}。删除后解除关联，提示词和已生成的媒体保留。</p>
                ) : null}
                {remove.isError && !deleteStale ? <p role="alert">{remove.error instanceof Error ? remove.error.message : "删除失败，请重试"}</p> : null}
            </AppModal>
            <CastEditorDialog
                summary={assetSummary}
                episodeId={configurationEpisodeId || undefined}
                cast={editorCast}
                castId={editingId}
                onDirtyChange={(dirty, busy) => setEditorState((previous) => (previous.dirty === dirty && previous.busy === busy ? previous : { dirty, busy }))}
                onClose={() => {
                    setEditingId(undefined);
                    setCreated(undefined);
                }}
                onChanged={() => {
                    const ticket = operation.capture();
                    if (operation.isCurrent(ticket)) refreshProject(ticket);
                }}
            />
        </section>
    );
    return (
        <WorkflowCharacterLibrary
            summary={assetSummary}
            episodeId={configurationEpisodeId || undefined}
            cast={projectCast}
            busy={libraryBlocked("character")}
            onChanged={() => refreshProject(operation.capture())}
            onDirtyChange={(dirty, busy) => reportLibraryState("character", dirty, busy)}
        >
            {renderAssets}
        </WorkflowCharacterLibrary>
    );
}

function WorkflowAssetColumn({
    summary,
    episodeId,
    kind,
    cast,
    blockedReason,
    loading,
    selectable,
    headerActions,
    onChanged,
    onBusyChange,
    onAdd,
    onEdit,
    onGenerate,
    onDelete,
    onSaveToLibrary,
}: {
    summary: DramaSummary;
    episodeId?: string;
    kind: DramaCastKind;
    cast: DramaCast[];
    blockedReason?: string;
    loading: boolean;
    selectable: boolean;
    headerActions?: ReactNode;
    onChanged: () => void;
    onBusyChange: (busy: boolean) => void;
    onAdd: () => void;
    onEdit: (cast: DramaCast) => void;
    onGenerate: (cast: DramaCast) => void;
    onDelete: (cast: DramaCast) => void;
    onSaveToLibrary?: (cast: DramaCast) => void;
}) {
    const [selection, setSelection] = useState<Set<string>>(() => new Set());
    const busy = Boolean(blockedReason);
    const ids = cast.map((item) => item.id);
    const selected = ids.filter((id) => selection.has(id));
    const selectedCurrent = ids.filter((id) => selection.has(id));
    const allSelected = ids.length > 0 && selectedCurrent.length === ids.length;
    const base = cast.filter((item) => !item.parentId);
    const label = CAST_KIND_LABEL[kind];
    const Icon = kind === "character" ? UsersRound : kind === "scene" ? MapPinned : Gem;
    const toggle = (item: DramaCast, checked: boolean) => {
        if (busy) return;
        setSelection((previous) => {
            const next = new Set(previous);
            if (checked) next.add(item.id);
            else next.delete(item.id);
            return next;
        });
    };
    return (
        <section className="drama-workflow-assets-column" aria-label={`${label}资产`}>
            <header className="drama-workflow-assets-column-head">
                <h3>
                    <Icon className="size-4" aria-hidden />
                    {label}
                </h3>
                <div className="drama-workflow-assets-column-actions">
                    {selectable ? (
                        <WorkflowBatch
                            projectId={summary.project.id}
                            episodeId={episodeId}
                            revision={summary.production.revision}
                            targetIds={selected}
                            targetLabels={Object.fromEntries(cast.map((item) => [item.id, item.name]))}
                            actions={["cast_image"]}
                            compact
                            triggerLabel={`生成${label}图片`}
                            scopeDescription={`范围：当前集已选 ${selected.length} 项${label}及关联造型。`}
                            disabledReason={blockedReason || (loading ? "正在读取资产，请稍候" : undefined)}
                            onChanged={onChanged}
                            onBusyChange={onBusyChange}
                        />
                    ) : null}
                    {headerActions}
                    <Button size="small" type="text" icon={<Plus className="size-3.5" />} aria-label={`新增${label}`} disabled={busy} onClick={onAdd}>
                        新增
                    </Button>
                </div>
            </header>
            {selectable ? (
                <label className="drama-workflow-assets-column-count">
                    <input
                        type="checkbox"
                        aria-label={`选择本集全部${label}`}
                        checked={allSelected}
                        ref={(input) => {
                            if (input) input.indeterminate = selectedCurrent.length > 0 && !allSelected;
                        }}
                        disabled={busy || loading || !ids.length}
                        onChange={(event) => {
                            const checked = event.target.checked;
                            setSelection((previous) => {
                                const next = new Set(previous);
                                for (const id of ids) {
                                    if (checked) next.add(id);
                                    else next.delete(id);
                                }
                                return next;
                            });
                        }}
                    />
                    共 {base.length} 项{selected.length ? ` · 已选 ${selected.length} 项` : ""}
                </label>
            ) : null}
            <div className="drama-workflow-assets-column-content thin-scrollbar">
                {base.length ? (
                    <GuideAssets
                        compact
                        cast={cast}
                        busy={busy}
                        loading={loading}
                        onEdit={onEdit}
                        onGenerate={onGenerate}
                        onDelete={onDelete}
                        onSaveToLibrary={onSaveToLibrary}
                        selectedIds={selectable ? selection : undefined}
                        onSelect={selectable ? toggle : undefined}
                    />
                ) : (
                    <div className="drama-workflow-assets-column-empty" role="status">
                        <Icon className="size-7" aria-hidden />
                        <strong>{loading ? `正在读取${label}` : selectable ? `本集暂无关联${label}` : `暂无${label}资产`}</strong>
                        <p>{loading ? "请稍候" : `可点击右上角新增${label}。`}</p>
                    </div>
                )}
            </div>
        </section>
    );
}
