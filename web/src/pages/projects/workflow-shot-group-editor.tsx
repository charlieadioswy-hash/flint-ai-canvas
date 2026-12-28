import { GroupFilms, useGroupFilms } from "./use-group-films";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Input, Select, Switch } from "antd";
import { ImageIcon, Play } from "lucide-react";

import { splitMentionText } from "@/components/canvas/canvas-mention-editable";
import type { MentionTextPart } from "@/components/canvas/canvas-resource-mention-textarea";
import type { CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { createClientUUID } from "@/lib/client-id";
import { dramaChoiceKey, dramaVideoDurationLimits, dramaVideoOptionFits, dramaVideoResolutionValue, snapDramaVideoSeconds } from "@/lib/drama/model-choice";
import { formatVideoResolutionLabel } from "@/lib/video-generation-options";
import type { DramaShot } from "@/services/api/drama";
import { executeDramaShotGroupMedia, getDramaShotGroupMedia, quoteDramaShotGroupMedia, type DramaShotGroupMedia, type DramaShotGroupSubmission, type DramaShotGroupVideoSettings } from "@/services/api/drama-shot-group-media";
import {
    getDramaShotMedia,
    saveDramaShotGroupReferences,
    saveDramaShotMedia,
    saveDramaShotVideoPrompt,
    type DramaShotGroupReferenceMode,
    type DramaShotGroupReferences,
    type DramaShotMediaConfig,
    type DramaShotMediaTake,
} from "@/services/api/drama-shot-media";
import { ApiError } from "@/services/api/request";
import { resourceIdFromStorageKey } from "@/services/api/resources";

import { DramaModelPicker, useDramaModelCatalog } from "./drama-model-picker";
import { MediaThumb, useResourceMediaUrl } from "./drama-shared";
import { secondsLabel } from "./studio/segment-parts";
import { useDramaOperationScope } from "./studio/use-drama-operation-scope";
import { generationReason, sameGenerationCost } from "./workflow-generation";
import { WorkflowShotImagePreview } from "./workflow-shot-image-preview";
import { buildShotAssetPromptReferences, useDramaShotReferenceCasts, WorkflowShotPromptEditor } from "./workflow-shot-prompt";
import { preserveShotImageMentions, shotImageMentionToken } from "./workflow-shot-reference-bindings";
import { WorkflowShotReferences } from "./workflow-shot-references";
import { WorkflowVideoPreviewDialog } from "./workflow-video-preview-dialog";
import "./workflow-shot-media.css";
import "./workflow-shot-group-editor.css";

type Props = {
    projectId: string;
    episodeId: string;
    userId: string;
    shots: DramaShot[];
    episodeShots?: DramaShot[];
    onClose: () => void;
    onChanged?: () => void;
    onDirtyChange?: (dirty: boolean, busy?: boolean) => void;
};

type ShotDraft = { revision: number; patch: Partial<DramaShotMediaConfig>; groupReferences?: { mode: DramaShotGroupReferenceMode; references: DramaShotGroupReferences } };

const MODES = [
    { value: "text_to_video", label: "文生视频" },
    { value: "reference_to_video", label: "参考生视频" },
    { value: "image_to_video", label: "首尾帧" },
] as const;

const TAKE_STATUS: Record<string, string> = { queued: "排队中", running: "生成中", ready: "已完成", succeeded: "已完成", failed: "生成失败", cancelled: "已取消", stale: "已失效" };

function activeTask(status?: string) {
    return status === "queued" || status === "running";
}

function groupSettings(config: DramaShotMediaConfig): DramaShotGroupVideoSettings {
    const { model, operation, aspectRatio, resolution, seconds, generateAudio } = config;
    return { model, operation, aspectRatio, resolution, seconds, generateAudio };
}

function groupReferenceDisplay(config: DramaShotMediaConfig, operation: DramaShotMediaConfig["operation"], separate: boolean, frameRole?: "first" | "last", effectiveFrames?: DramaShotMediaConfig): DramaShotMediaConfig {
    if (operation === "image_to_video") {
        const frames = config.groupReferences?.image_to_video;
        return {
            ...config,
            operation,
            referenceResourceIds: [],
            referenceSlots: undefined,
            referenceNames: { ...config.referenceNames, ...frames?.referenceNames },
            referenceSubjects: { ...config.referenceSubjects, ...frames?.referenceSubjects },
            firstFrameResourceId: frameRole === "first" ? (frames?.firstFrameResourceId ?? effectiveFrames?.firstFrameResourceId ?? config.firstFrameResourceId) : undefined,
            lastFrameResourceId: frameRole === "last" ? (frames?.lastFrameResourceId ?? effectiveFrames?.lastFrameResourceId ?? config.lastFrameResourceId) : undefined,
        };
    }
    const alternate = separate ? config.groupReferences?.reference_to_video : undefined;
    return {
        ...config,
        ...(alternate ? { referenceResourceIds: [], referenceSlots: undefined, referenceNames: undefined, referenceSubjects: undefined, ...alternate } : {}),
        operation,
        firstFrameResourceId: undefined,
        lastFrameResourceId: undefined,
    };
}

function sharedPromptForGroup(config: DramaShotMediaConfig, group: DramaShotMediaConfig): string {
    const names = new Map(config.referenceResourceIds.map((id) => [id, config.referenceNames?.[id] || "相关素材"]));
    for (const { resourceId, previousResourceId, name } of config.referenceSlots ?? []) {
        for (const id of [resourceId, previousResourceId]) {
            if (id) names.set(id, name || names.get(id) || "相关素材");
        }
    }
    // Resolve inherited numbering against the single-shot list before exposing group references.
    return config.prompt.replace(/@\[shot-image:([^\]\s]+)\]|@?参考图[ \t]*(\d+)/g, (token, resourceId: string | undefined, ordinal: string | undefined) => {
        const id = resourceId ?? config.referenceResourceIds[Number(ordinal) - 1];
        if (!id) return token;
        if (group.firstFrameResourceId === id) return "首帧";
        if (group.lastFrameResourceId === id) return "尾帧";
        if (group.referenceResourceIds.includes(id)) return shotImageMentionToken(id);
        return names.get(id) ?? token;
    });
}

function ordinaryGroupReferences({ referenceResourceIds, referenceSlots, referenceNames, referenceSubjects }: DramaShotMediaConfig): DramaShotGroupReferences {
    return { referenceResourceIds, referenceSlots, referenceNames, referenceSubjects };
}

export function WorkflowShotGroupEditor({ projectId, episodeId, userId, shots, episodeShots, onClose, onChanged, onDirtyChange }: Props) {
    const client = useQueryClient();
    const operation = useDramaOperationScope(projectId);
    const { message } = App.useApp();
    const catalog = useDramaModelCatalog();
    const library = useGroupFilms(userId, projectId, episodeId);
    const [shotId, setShotId] = useState(shots[0].id);
    const shot = shots.find((item) => item.id === shotId) || shots[0];
    const shotIds = shots.map((item) => item.id);
    const groupKey = ["drama-shot-group-media", userId, projectId, episodeId, shotIds];
    const shotKey = ["drama-shot-media", userId, projectId, shot.id, "video"];
    const [shotDraft, setShotDraft] = useState<ShotDraft>();
    const [settingsChanges, setSettingsChanges] = useState<Partial<DramaShotGroupVideoSettings>>({});
    const [busy, setBusy] = useState<"save" | "submit" | "">("");
    const [referenceBusy, setReferenceBusy] = useState(false);
    const [error, setError] = useState("");
    const [uncertain, setUncertain] = useState<DramaShotGroupSubmission>();
    const [pendingRevision, setPendingRevision] = useState<number>();
    const [preview, setPreview] = useState<DramaShotMediaTake>();
    const lock = useRef(false);
    const group = useQuery({
        queryKey: groupKey,
        queryFn: ({ signal }) => getDramaShotGroupMedia(projectId, episodeId, shotIds, signal),
        refetchOnMount: "always",
        refetchOnWindowFocus: "always",
        refetchInterval: (query) => (pendingRevision !== undefined || activeTask(query.state.data?.status) ? 3000 : false),
    });
    const current = group.data;
    const history = useInfiniteQuery({
        queryKey: [...groupKey, "history"],
        queryFn: async ({ signal, pageParam }) => {
            if (pageParam) return getDramaShotGroupMedia(projectId, episodeId, shotIds, signal, pageParam);
            // On rebase, derive the first history cursor from the current page without re-fetching it.
            return { takes: [], nextBeforeTakeId: client.getQueryData<DramaShotGroupMedia>(groupKey)?.nextBeforeTakeId };
        },
        initialPageParam: undefined as string | undefined,
        getNextPageParam: (page) => page.nextBeforeTakeId,
        enabled: Boolean(current),
        refetchOnMount: "always",
        refetchOnWindowFocus: "always",
    });
    const historyAnchor = history.data?.pages[0]?.nextBeforeTakeId;
    const currentCursor = current?.nextBeforeTakeId;
    const historyAligned = historyAnchor === currentCursor;
    const needsHistoryRebase = Boolean(current && history.data && !historyAligned);
    useEffect(() => {
        if (needsHistoryRebase) void history.refetch();
    }, [needsHistoryRebase, currentCursor, historyAnchor, history.refetch]);
    const media = useQuery({
        queryKey: shotKey,
        queryFn: ({ signal }) => getDramaShotMedia(projectId, shot.id, "video", signal),
        refetchOnMount: "always",
        refetchInterval: (query) => (activeTask(query.state.data?.status) ? 3000 : false),
    });
    const refreshReferences = useCallback(() => {
        void media.refetch();
        void group.refetch();
    }, [media.refetch, group.refetch]);
    const groupFailed = group.isError;
    const olderTakes = historyAligned ? (history.data?.pages.flatMap((page) => page.takes) ?? []) : [];
    const allTakes = [...(current?.takes ?? []), ...olderTakes];
    const takes = [...new Map(allTakes.map((take) => [take.id, take])).values()].sort((left, right) => right.version - left.version);
    const settings = current ? { ...groupSettings(current.config), ...settingsChanges } : undefined;
    const active = activeTask(current?.status) || pendingRevision !== undefined;
    const options = catalog.data?.options.video || [];
    const model = settings && options.find((option) => dramaChoiceKey(option.choice) === dramaChoiceKey(settings.model));
    const modelReady = Boolean(model && settings && dramaVideoOptionFits(model, settings.aspectRatio) && model.videoOperations?.includes(settings.operation));
    const seconds = settings?.seconds ?? 0;
    const validSeconds = seconds > 0 && Number.isInteger(seconds);
    const duration = dramaVideoDurationLimits(model);
    const durationLabel = duration.values.length ? `${duration.values.join("、")} 秒` : model?.videoDuration?.max || model?.maxVideoSeconds ? `${duration.min}–${duration.max} 秒${duration.step > 1 ? `，每 ${duration.step} 秒一档` : ""}` : "";
    const durationMismatch = Boolean(modelReady && durationLabel && validSeconds && seconds !== snapDramaVideoSeconds(seconds, duration));
    const config = media.data ? { ...media.data.config, ...shotDraft?.patch } : undefined;
    const quoteInput = current && settings ? { expectedRevision: current.revision, shotIds, config: settings } : undefined;
    const quote = useQuery({
        queryKey: [...groupKey, "quote", group.dataUpdatedAt, quoteInput],
        queryFn: ({ signal }) => quoteDramaShotGroupMedia(projectId, episodeId, quoteInput!, signal),
        enabled: Boolean(quoteInput && modelReady && validSeconds && !durationMismatch && !shotDraft && !group.isFetching && !groupFailed && !active && !busy && !uncertain && !referenceBusy),
        retry: false,
        staleTime: 15_000,
    });
    const price = quote.isError || groupFailed || !modelReady || !validSeconds || durationMismatch ? undefined : quote.data;
    const controlsBusy = Boolean(busy || referenceBusy || uncertain);
    const dirty = Boolean(shotDraft);
    const frameMode = settings?.operation === "image_to_video";
    const frameRole = shot.id === shotIds[0] ? "first" : shot.id === shotIds.at(-1) ? "last" : undefined;
    const referenceMode = frameMode ? "image_to_video" : "reference_to_video";
    const savedGroupReferences = config?.groupReferences?.[referenceMode];
    const separateReferences = frameMode || (settings?.operation === "reference_to_video" && (config?.operation === "image_to_video" || savedGroupReferences !== undefined));
    const effectiveGroupFrames = price?.config.operation === "image_to_video" ? price.config : current?.config.operation === "image_to_video" ? current.config : undefined;
    const referenceConfig = config && settings ? { ...groupReferenceDisplay(config, settings.operation, separateReferences, frameRole, effectiveGroupFrames), ...shotDraft?.groupReferences?.references } : undefined;
    const groupPrompt = shotDraft?.groupReferences?.references.prompt ?? savedGroupReferences?.prompt;
    const groupPromptScoped = settings?.operation === "reference_to_video" && separateReferences;
    const promptConfig = config && referenceConfig && groupPromptScoped ? { ...referenceConfig, prompt: groupPrompt ?? sharedPromptForGroup(config, referenceConfig), promptSourceHash: "" } : config;

    useEffect(() => {
        if (!groupFailed && current && pendingRevision !== undefined && current.revision > pendingRevision) setPendingRevision(undefined);
    }, [current?.revision, groupFailed, pendingRevision]);
    useEffect(() => onDirtyChange?.(dirty, controlsBusy), [dirty, controlsBusy, onDirtyChange]);
    useEffect(() => () => onDirtyChange?.(false, false), [onDirtyChange]);

    const patchShot = (patch: Partial<DramaShotMediaConfig>) => {
        if (!media.data) return;
        setShotDraft((draft) => ({ ...draft, revision: draft?.revision ?? media.data.revision, patch: { ...draft?.patch, ...patch } }));
    };
    const patchGroup = (patch: DramaShotGroupReferences) => {
        if (!media.data) return;
        setShotDraft((draft) => ({
            revision: draft?.revision ?? media.data.revision,
            patch: draft?.patch ?? {},
            groupReferences: { mode: referenceMode, references: { ...draft?.groupReferences?.references, ...patch } },
        }));
    };
    const patchPrompt = (patch: Partial<DramaShotMediaConfig>) => {
        if (!groupPromptScoped || !referenceConfig || patch.prompt === undefined) {
            patchShot(patch);
            return;
        }
        patchGroup({ ...ordinaryGroupReferences(referenceConfig), prompt: patch.prompt });
    };
    const patchReferences = (patch: Partial<DramaShotMediaConfig>) => {
        if (!media.data || !referenceConfig || !config) return;
        if (!separateReferences) {
            patchShot(preserveShotImageMentions(config, patch, "video"));
            return;
        }
        const next = { ...referenceConfig, ...patch };
        if (frameMode) {
            const frames = frameRole === "first" ? { firstFrameResourceId: next.firstFrameResourceId || "" } : { lastFrameResourceId: next.lastFrameResourceId || "" };
            patchGroup({ ...frames, referenceNames: next.referenceNames, referenceSubjects: next.referenceSubjects });
            return;
        }
        const prompt = groupPrompt !== undefined && promptConfig ? (preserveShotImageMentions(promptConfig, patch, "video").prompt ?? groupPrompt) : undefined;
        patchGroup({ ...ordinaryGroupReferences(next), ...(prompt !== undefined ? { prompt } : {}) });
    };
    const patchSettings = (patch: Partial<DramaShotGroupVideoSettings>) => {
        setSettingsChanges((changes) => ({ ...changes, ...patch }));
    };
    const saveShot = (next?: () => void) => {
        if (lock.current || controlsBusy) return;
        if (!shotDraft) {
            next?.();
            return;
        }
        if (!config) return;
        const ticket = operation.capture();
        const onlyText = Object.keys(shotDraft.patch).every((key) => key === "prompt" || key === "promptSourceHash");
        const input = { expectedRevision: shotDraft.revision };
        lock.current = true;
        setBusy("save");
        setError("");
        const request = shotDraft.groupReferences
            ? saveDramaShotGroupReferences(projectId, shot.id, { ...input, ...shotDraft.groupReferences, prompt: shotDraft.patch.prompt })
            : onlyText
              ? saveDramaShotVideoPrompt(projectId, shot.id, { ...input, prompt: config.prompt })
              : saveDramaShotMedia(projectId, shot.id, "video", { ...input, config });
        void request
            .then(async (saved) => {
                if (!operation.isCurrent(ticket)) return;
                // A refresh started before the save can still return the previous revision.
                await client.cancelQueries({ queryKey: shotKey, exact: true });
                if (!operation.isCurrent(ticket)) return;
                client.setQueryData(shotKey, saved);
                setShotDraft(undefined);
                void group.refetch();
                next?.();
            })
            .catch((reason) => {
                if (operation.isCurrent(ticket)) setError(reason instanceof Error ? reason.message : "本镜修改保存失败");
            })
            .finally(() => {
                lock.current = false;
                if (operation.isCurrent(ticket)) setBusy("");
            });
    };
    const submit = async () => {
        if (lock.current || busy || referenceBusy) return;
        if (!uncertain && (!price?.ready || !price.confirmationToken || !price.scopeHash || !quoteInput || !price.priced || active || shotDraft)) return;
        const ticket = operation.capture();
        lock.current = true;
        setBusy("submit");
        setError("");
        let request = uncertain;
        try {
            if (!request && quoteInput && price) {
                const fresh = await quoteDramaShotGroupMedia(projectId, episodeId, quoteInput);
                if (!operation.isCurrent(ticket)) return;
                if (!fresh.ready || !fresh.confirmationToken || !sameGenerationCost(price, fresh) || price.scopeHash !== fresh.scopeHash) {
                    void group.refetch();
                    setError(fresh.reason || "费用或生成范围已更新，请核对后重新提交");
                    return;
                }
                request = { ...quoteInput, expectedRevision: fresh.revision, baseRevision: fresh.baseRevision, confirmationToken: fresh.confirmationToken, clientOperationId: `shot-group:${createClientUUID()}` };
            }
            if (!request) return;
            await executeDramaShotGroupMedia(projectId, episodeId, request);
            if (!operation.isCurrent(ticket)) return;
            setUncertain(undefined);
            setSettingsChanges({});
            setPendingRevision(request.expectedRevision);
            void group.refetch();
            onChanged?.();
            library.show();
            message.success("已提交多镜头视频生成");
        } catch (reason) {
            if (!operation.isCurrent(ticket)) return;
            const rejected = reason instanceof ApiError && [reason.status, reason.code].some((code) => code !== undefined && code >= 400 && code < 500 && code !== 408);
            setUncertain(request && !rejected ? request : undefined);
            if (!request || rejected) void group.refetch();
            setError(reason instanceof Error ? reason.message : "多镜头视频提交失败");
        } finally {
            lock.current = false;
            if (operation.isCurrent(ticket)) setBusy("");
        }
    };

    const originalMs = shots.reduce((sum, item) => sum + item.durationMs, 0);
    const resolutionOptions = model?.videoResolutions?.map((value) => ({ value, label: formatVideoResolutionLabel(value) })) || [];
    const ratios = model?.videoRatios || ["16:9", "9:16", "1:1"];
    const shownConfig = price?.config ?? (Object.keys(settingsChanges).length === 0 ? current?.config : undefined);
    const name = `第 ${shots[0].position + 1}–${shots.at(-1)!.position + 1} 镜`;
    const referenceWarning = shownConfig?.operation === "image_to_video" ? (shownConfig.firstFrameResourceId && !shownConfig.lastFrameResourceId ? "本次仅使用首帧。" : "首帧取自第一镜，尾帧取自最后一镜。") : undefined;
    return (
        <div className="drama-root drama-shot-media drama-shot-group-editor is-page">
            <header className="drama-shot-media-header">
                <Button disabled={controlsBusy} onClick={() => saveShot(onClose)}>
                    返回分镜
                </Button>
                <div>
                    <h3>
                        多镜头视频 <span>{name}</span>
                    </h3>
                    <p>
                        {shots.length} 镜 · 分镜时长 {secondsLabel(originalMs)}
                    </p>
                </div>
            </header>
            <div className="drama-shot-media-columns">
                <section className="drama-shot-media-config" aria-label="生成配置与本镜提示词">
                    <strong>多镜头生成配置</strong>
                    {settings ? (
                        <>
                            <div className="drama-shot-media-operation" aria-label="多镜头生成模式" role="group">
                                {MODES.map(({ value, label }) => (
                                    <button type="button" key={value} disabled={controlsBusy || active || Boolean(shotDraft)} aria-pressed={settings.operation === value} onClick={() => patchSettings({ operation: value })}>
                                        {label}
                                    </button>
                                ))}
                            </div>
                            <fieldset className="drama-shot-media-model" inert={controlsBusy || active} disabled={controlsBusy || active}>
                                <legend>视频模型</legend>
                                <DramaModelPicker
                                    capability="video"
                                    showPrice={false}
                                    aspectRatio={settings.aspectRatio}
                                    videoOperation={settings.operation}
                                    value={modelReady ? settings.model : undefined}
                                    onChange={(choice) => {
                                        const option = options.find(({ choice: candidate }) => dramaChoiceKey(candidate) === dramaChoiceKey(choice));
                                        patchSettings({
                                            model: choice,
                                            resolution: dramaVideoResolutionValue(option, settings.resolution) || option?.videoResolutions?.[0] || "",
                                            ...(option?.generateAudio === false ? { generateAudio: false } : {}),
                                        });
                                    }}
                                />
                            </fieldset>
                            {catalog.isError ? (
                                <p role="alert">
                                    视频模型读取失败 <Button onClick={() => void catalog.refetch()}>重试</Button>
                                </p>
                            ) : catalog.data && !modelReady ? (
                                <p role="status">请选择支持当前生成模式和画幅的视频模型。</p>
                            ) : null}
                            <div className="drama-shot-media-parameters is-video">
                                <label>
                                    <span>画幅</span>
                                    <Select
                                        size="small"
                                        aria-label="多镜头视频画幅"
                                        value={settings.aspectRatio || undefined}
                                        options={[...new Set([...ratios, settings.aspectRatio])].filter(Boolean).map((value) => ({ value, label: value }))}
                                        disabled={controlsBusy || active}
                                        onChange={(value) => patchSettings({ aspectRatio: value })}
                                    />
                                </label>
                                <label>
                                    <span>分辨率</span>
                                    <Select
                                        size="small"
                                        aria-label="多镜头视频分辨率"
                                        value={settings.resolution || undefined}
                                        placeholder="默认"
                                        options={resolutionOptions}
                                        disabled={controlsBusy || active || !resolutionOptions.length}
                                        onChange={(value) => patchSettings({ resolution: value })}
                                    />
                                </label>
                                <label>
                                    <span>秒数</span>
                                    {duration.values.length ? (
                                        <Select
                                            size="small"
                                            aria-label="多镜头视频秒数"
                                            value={settings.seconds}
                                            options={duration.values.map((value) => ({ value, label: value }))}
                                            disabled={controlsBusy || active}
                                            onChange={(value) => patchSettings({ seconds: value })}
                                        />
                                    ) : (
                                        <Input
                                            type="number"
                                            size="small"
                                            aria-label="多镜头视频秒数"
                                            value={settings.seconds ?? ""}
                                            min={duration.min}
                                            max={duration.max}
                                            step={duration.step}
                                            disabled={controlsBusy || active}
                                            onChange={(event) => patchSettings({ seconds: event.target.value ? Number(event.target.value) : undefined })}
                                        />
                                    )}
                                </label>
                                <label>
                                    <span>同步音频</span>
                                    <Switch size="small" aria-label="同步生成音频" checked={settings.generateAudio} disabled={controlsBusy || active || model?.generateAudio === false} onChange={(generateAudio) => patchSettings({ generateAudio })} />
                                </label>
                            </div>
                            {modelReady && durationLabel ? (
                                <p role={durationMismatch ? "alert" : undefined}>
                                    当前模型支持 {durationLabel}。
                                    {durationMismatch
                                        ? `所选 ${settings.seconds} 秒不在支持范围内，请调整秒数、更换模型或分组生成。`
                                        : validSeconds && seconds * 1000 < originalMs
                                          ? `将按比例把 ${secondsLabel(originalMs)} 的分镜压缩至 ${seconds} 秒。`
                                          : null}
                                </p>
                            ) : null}
                        </>
                    ) : null}
                    <h4 className="drama-shot-group-shot-heading">{shot.name || `分镜 ${shot.position + 1}`}</h4>
                    {media.isError ? (
                        <p role="alert">
                            本镜提示词和参考内容读取失败 <Button onClick={() => void media.refetch()}>重试</Button>
                        </p>
                    ) : config ? (
                        <Fragment key={shot.id}>
                            <WorkflowShotPromptEditor
                                projectId={projectId}
                                userId={userId}
                                shot={shot}
                                kind="video"
                                label={groupPromptScoped ? "多镜头提示词" : undefined}
                                config={promptConfig ?? config}
                                disabled={controlsBusy || activeTask(media.data?.status)}
                                onChange={patchPrompt}
                            />
                            {referenceConfig && (!frameMode || frameRole) ? (
                                <WorkflowShotReferences
                                    key={referenceConfig.operation}
                                    projectId={projectId}
                                    userId={userId}
                                    shot={shot}
                                    kind="video"
                                    config={referenceConfig}
                                    frameRole={frameMode ? frameRole : undefined}
                                    disabled={Boolean(busy || uncertain || activeTask(media.data?.status) || (settings?.operation === "text_to_video" && config.operation === "image_to_video"))}
                                    onChange={patchReferences}
                                    onBusyChange={setReferenceBusy}
                                    onRefreshReferences={refreshReferences}
                                />
                            ) : null}
                            {shotDraft ? (
                                <div className="drama-shot-group-save">
                                    <Button size="small" loading={busy === "save"} disabled={controlsBusy || activeTask(media.data?.status)} onClick={() => saveShot()}>
                                        保存本镜修改
                                    </Button>
                                    <Button
                                        size="small"
                                        type="text"
                                        disabled={controlsBusy}
                                        onClick={() => {
                                            setShotDraft(undefined);
                                            setError("");
                                        }}
                                    >
                                        放弃修改
                                    </Button>
                                </div>
                            ) : null}
                        </Fragment>
                    ) : (
                        <p role="status">正在读取本镜提示词…</p>
                    )}
                    <div className="drama-shot-media-actions">
                        <Button
                            className="drama-shot-media-generate"
                            type="primary"
                            loading={busy === "submit"}
                            disabled={Boolean(busy || referenceBusy || (!uncertain && (groupFailed || group.isFetching || quote.isFetching || shotDraft || active || !price?.ready || !price?.confirmationToken || !price.priced)))}
                            onClick={() => void submit()}
                        >
                            {uncertain ? "核对提交结果" : "生成多镜头视频"}
                        </Button>
                    </div>
                    {uncertain ? <p role="status">提交回执未确认，核对会复用本次提交。</p> : null}
                    {settings && !validSeconds ? <p role="status">请选择大于零的整秒时长。</p> : null}
                    {shotDraft ? <p role="status">保存本镜修改后会更新合成提示词与报价。</p> : null}
                    {!active && !shotDraft && !durationMismatch && !quote.isFetching && (price ? price.reason : current?.reason) ? <p role="status">{generationReason(price ? price.reason : current?.reason)}</p> : null}
                    {quote.isError ? (
                        <p role="alert">
                            {quote.error.message}{" "}
                            <Button size="small" onClick={() => void group.refetch()}>
                                重新报价
                            </Button>
                        </p>
                    ) : null}
                    {error ? <p role="alert">{error}</p> : null}
                </section>
                <section className="drama-shot-media-stage" aria-label="多镜头提示词">
                    <header>
                        <strong>合成提示词</strong>
                        <span>{name}</span>
                    </header>
                    {referenceWarning ? <p className="drama-shot-group-reference-note">{referenceWarning}</p> : null}
                    {groupFailed ? (
                        <div role="alert">
                            <p>{group.error?.message}</p>
                            <Button onClick={() => void group.refetch()}>重试读取多镜头视频</Button>
                        </div>
                    ) : group.isPending || (!shownConfig && (group.isFetching || quote.isFetching)) ? (
                        <p role="status">正在合成提示词…</p>
                    ) : shownConfig ? (
                        <GroupPromptPreview projectId={projectId} userId={userId} shots={shots} config={shownConfig} />
                    ) : (
                        <p>当前配置暂无可用的合成提示词</p>
                    )}
                    <footer className="drama-shot-media-strip">
                        <strong>本次选择 · {shots.length} 镜</strong>
                        <nav className="thin-scrollbar" aria-label="本次选择的镜头">
                            {shots.map((item) => (
                                <button type="button" key={item.id} aria-pressed={item.id === shot.id} aria-label={`切换分镜 ${item.position + 1}`} disabled={controlsBusy} onClick={() => item.id !== shot.id && saveShot(() => setShotId(item.id))}>
                                    <span>{item.name || item.scene || item.shotSize || `分镜 ${item.position + 1}`}</span>
                                    <strong>
                                        分镜 {item.position + 1} · {secondsLabel(item.durationMs)}
                                    </strong>
                                </button>
                            ))}
                        </nav>
                    </footer>
                </section>
                <aside className="drama-shot-media-output" aria-label="多镜头生成历史">
                    <header>
                        <strong>生成历史</strong>
                        {current && !groupFailed ? <span>{current.totalTakes ?? current.takes.length} 个版本</span> : null}
                    </header>
                    {active ? <p role="status">{current?.status === "running" ? "视频生成中" : "已提交，等待任务更新"}</p> : null}
                    {current?.error ? <p role="alert">{current.error}</p> : null}
                    {current && !groupFailed ? takes.length ? takes.map((take) => <GroupHistoryItem take={take} key={take.id} onPreview={() => setPreview(take)} />) : <p>暂无生成记录</p> : null}
                    {history.isError ? (
                        <p role="alert">
                            {history.error.message}{" "}
                            <Button size="small" loading={history.isFetching} onClick={() => void (historyAligned && history.isFetchNextPageError ? history.fetchNextPage() : history.refetch())}>
                                重试读取历史版本
                            </Button>
                        </p>
                    ) : history.hasNextPage && historyAligned && !groupFailed ? (
                        <Button size="small" loading={history.isFetchingNextPage} disabled={history.isFetching} onClick={() => void history.fetchNextPage({ cancelRefetch: false })}>
                            加载更早的版本
                        </Button>
                    ) : null}
                </aside>
            </div>
            {library.open && <GroupFilms key={library.scope} library={library} shots={episodeShots ?? shots} />}
            {preview?.resourceId ? <WorkflowVideoPreviewDialog key={preview.id} resourceId={preview.resourceId} title={`${name} · 版本 ${preview.version}`} onClose={() => setPreview(undefined)} /> : null}
        </div>
    );
}

function GroupPromptPreview({ projectId, userId, shots, config }: Pick<Props, "projectId" | "userId" | "shots"> & { config: DramaShotMediaConfig }) {
    const [preview, setPreview] = useState<{ resourceId: string; name: string }>();
    const casts = useDramaShotReferenceCasts(projectId, userId);
    const { images, unattachedAssets, bindings, parts } = useMemo(() => {
        const slots =
            config.operation === "image_to_video"
                ? [
                      { label: "首帧", resourceId: config.firstFrameResourceId },
                      { label: "尾帧", resourceId: config.lastFrameResourceId },
                  ]
                : config.operation === "reference_to_video"
                  ? config.referenceResourceIds.map((resourceId, index) => ({ label: `参考图${index + 1}`, resourceId }))
                  : [];
        const images = slots.flatMap(({ label, resourceId }) => (resourceId ? [{ label, resourceId, assetName: config.referenceNames?.[resourceId], subjectId: config.referenceSubjects?.[resourceId] }] : []));
        const bindings = new Map<string, (typeof images)[number]>();
        const imageReferences = images.map((image): CanvasResourceReference => {
            const { label, resourceId } = image;
            const id = `group-image:${label}`;
            bindings.set(id, image);
            return {
                id,
                nodeId: "",
                kind: "image",
                label,
                title: label,
                mentionToken: label,
                textAliases: config.operation === "image_to_video" ? [label] : undefined,
                storageKey: `resource:${resourceId}`,
                active: true,
            };
        });
        const unattachedAssets: Array<{ id: string; label: string; resourceId: string }> = [];
        const assets = buildShotAssetPromptReferences(
            shots,
            casts.data?.cast || [],
            images.map(({ resourceId, subjectId }) => ({ id: resourceId, subjectId })),
        ).map((asset) => {
            const matches = images.filter(({ resourceId, subjectId }) => (subjectId ? subjectId === asset.castId : asset.storageKey === `resource:${resourceId}`));
            if (matches.length === 1) bindings.set(asset.id, matches[0]);
            if (!matches.length) unattachedAssets.push({ id: asset.id, label: asset.label, resourceId: resourceIdFromStorageKey(asset.storageKey) });
            return matches.length > 1 ? { ...asset, storageKey: undefined, title: `${asset.label} · ${matches.map(({ label }) => label).join("、")}` } : asset;
        });
        const references = [...assets, ...imageReferences];
        // A missing local ordinal can coincide with another shot's valid group ordinal.
        const parts = config.prompt.split(/(〔缺少[^〕\n]*〕)/u).flatMap((text, index): MentionTextPart[] => (index % 2 ? [{ type: "text", text }] : splitMentionText(text, references)));
        return { images, unattachedAssets, bindings, parts };
    }, [casts.data, config, shots]);
    const previewName = ({ label, assetName }: (typeof images)[number]) => (assetName ? `${label} · ${assetName}` : label);
    const cards = [...images.map(({ label, resourceId, assetName }) => ({ id: label, label, resourceId, caption: assetName })), ...unattachedAssets.map((asset) => ({ ...asset, caption: asset.resourceId ? "未附图" : "未生成图片" }))];
    return (
        <>
            {casts.isError ? (
                <p role="alert">
                    关联资产读取失败{" "}
                    <Button size="small" loading={casts.isFetching} onClick={() => void casts.refetch()}>
                        重试读取关联资产
                    </Button>
                </p>
            ) : casts.isPending ? (
                <p role="status">正在读取关联资产…</p>
            ) : !cards.length ? (
                <p>未附带参考图片</p>
            ) : null}
            {cards.length ? (
                <ul className="drama-shot-group-references" role="list" aria-label="合成提示词的参考资产">
                    {cards.map(({ id, label, resourceId, caption }) => {
                        const name = caption ? `${label} · ${caption}` : label;
                        const placeholder = <ImageIcon className="size-4" />;
                        const content = (
                            <>
                                <span className="drama-shot-group-reference-thumb" aria-hidden="true">
                                    {resourceId ? <MediaThumb resourceId={resourceId} alt="" fallback={placeholder} /> : placeholder}
                                </span>
                                <span className="drama-shot-group-reference-label">
                                    <strong>{label}</strong>
                                    {caption ? <span>{caption}</span> : null}
                                </span>
                            </>
                        );
                        return (
                            <li key={id}>
                                {resourceId ? (
                                    <button className="drama-shot-group-reference-card" type="button" aria-label={`预览${name}`} title={name} onClick={() => setPreview({ resourceId, name })}>
                                        {content}
                                    </button>
                                ) : (
                                    <div className="drama-shot-group-reference-card" title={name}>
                                        {content}
                                    </div>
                                )}
                            </li>
                        );
                    })}
                </ul>
            ) : null}
            <pre className="drama-shot-group-prompt thin-scrollbar" tabIndex={0}>
                {config.prompt
                    ? parts.map((part, index) => {
                          if (part.type === "text") return <Fragment key={index}>{part.text}</Fragment>;
                          const image = bindings.get(part.reference.id);
                          const resourceId = image?.resourceId || resourceIdFromStorageKey(part.reference.storageKey);
                          const name = image ? previewName(image) : part.reference.title;
                          const label = <span className="canvas-resource-inline-label">{part.sourceText}</span>;
                          if (!resourceId) {
                              return (
                                  <span key={index} className="canvas-resource-inline-mention drama-shot-group-prompt-reference" title={name}>
                                      {label}
                                  </span>
                              );
                          }
                          return (
                              <button key={index} type="button" className="canvas-resource-inline-mention drama-shot-group-prompt-reference" title={name} aria-label={`${part.sourceText}，预览${name}`} onClick={() => setPreview({ resourceId, name })}>
                                  <span className="canvas-resource-inline-preview" aria-hidden="true">
                                      <MediaThumb
                                          resourceId={resourceId}
                                          alt=""
                                          className={`canvas-resource-inline-preview is-${part.reference.kind}`}
                                          fallback={
                                              <span className="canvas-resource-inline-preview is-fallback">
                                                  <ImageIcon className="size-3" />
                                              </span>
                                          }
                                      />
                                  </span>
                                  {label}
                              </button>
                          );
                      })
                    : "暂无可合成的提示词"}
            </pre>
            {preview ? <WorkflowShotImagePreview {...preview} onClose={() => setPreview(undefined)} /> : null}
        </>
    );
}

function GroupHistoryItem({ take, onPreview }: { take: DramaShotMediaTake; onPreview: () => void }) {
    const thumbnail = useResourceMediaUrl(take.resourceId, "playback");
    return (
        <div className="drama-shot-media-take" onDoubleClick={take.resourceId ? onPreview : undefined}>
            <span>
                版本 {take.version} · {TAKE_STATUS[take.status] || take.status}
                {take.durationMs ? ` · ${secondsLabel(take.durationMs)}` : ""}
            </span>
            {thumbnail ? <video muted playsInline preload="metadata" src={thumbnail} aria-hidden="true" /> : null}
            {take.error ? <p>{take.error}</p> : null}
            {take.resourceId ? (
                <Button size="small" icon={<Play className="size-3.5" />} onClick={onPreview}>
                    播放版本 {take.version}
                </Button>
            ) : null}
        </div>
    );
}
