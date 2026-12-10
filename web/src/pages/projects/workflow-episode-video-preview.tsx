import { useEffect, useMemo, useRef, useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Button } from "antd";
import { ArrowDown, ArrowUp, Download, FileArchive, Play, X } from "lucide-react";

import { getRecentDramaEpisodeVideoExport, listDramaEpisodeVideoExports, listDramaEpisodeVideoTakes, renderDramaEpisode, type DramaEpisodeDetail, type DramaEpisodeVideoExport, type DramaEpisodeVideoTake } from "@/services/api/drama";
import { ApiError } from "@/services/api/request";
import { useUserStore } from "@/stores/use-user-store";

import { downloadResource } from "./drama-shared";
import { JianyingDraftModal } from "./studio/asset-transfer";
import { secondsLabel } from "./studio/segment-parts";
import { useDramaOperationScope } from "./studio/use-drama-operation-scope";
import { WorkflowVideoPreviewDialog } from "./workflow-video-preview-dialog";
import "./workflow-episode-video-preview.css";

type VideoRow = { key: string; title: string; description: string; position: number; versions: DramaEpisodeVideoTake[] };
type SelectedVideo = { rowKey: string; title: string; position: number; takeId: string; version: number };
type Selection = { clips: SelectedVideo[]; manualOrder: boolean };

const MAX_SELECTED_VIDEOS = 200;
const TAKE_STATUS = { ready: "", generating: "生成中", failed: "生成失败", unavailable: "视频不可用" };

function episodeVideoRows(detail: DramaEpisodeDetail, takes: DramaEpisodeVideoTake[]) {
    const shots = new Map(detail.shots.map((shot) => [shot.id, shot]));
    const segments = new Map(detail.segments.map((segment) => [segment.index, segment]));
    const shotTitle = (shot: DramaEpisodeDetail["shots"][number]) => shot.name || `分镜 ${shot.position + 1}`;
    const rows = new Map<string, VideoRow>();
    for (const shot of shots.values()) {
        const key = `shot:${shot.id}`;
        rows.set(key, { key, title: shotTitle(shot), description: shot.name ? `第 ${shot.position + 1} 镜` : "", position: shot.position, versions: [] });
    }
    for (const take of takes) {
        const segment = take.segmentIndex === undefined ? undefined : segments.get(take.segmentIndex);
        const shotIds = take.shotIds?.length ? take.shotIds : segment?.shotIds || [];
        const members = shotIds.flatMap((id) => {
            const shot = shots.get(id);
            return shot ? [shot] : [];
        });
        const key = `${take.kind}:${take.ownerId}`;
        let row = rows.get(key);
        if (!row) {
            const position = Math.min(...members.map((shot) => shot.position), Number.MAX_SAFE_INTEGER);
            const memberNumbers = members.map((shot) => shot.position + 1).join("、");
            const segmentName = segment?.title || (take.segmentIndex === undefined ? "" : `第 ${take.segmentIndex + 1} 段`);
            const groupName = take.kind === "segment" ? segmentName || "历史剧情段" : memberNumbers ? `第 ${memberNumbers} 镜` : "历史片段";
            row = {
                key,
                title: take.kind === "shot" ? "历史分镜" : `多镜头${groupName ? ` · ${groupName}` : ""}`,
                description: members.map(shotTitle).join("、"),
                position,
                versions: [],
            };
            rows.set(key, row);
        }
        row.versions.push(take);
    }
    return [...rows.values()].sort((left, right) => left.position - right.position);
}

function selectedVersionLabel(title: string, version: number) {
    return `${title} · 版本 ${version}`;
}

function videoExportActive(job: DramaEpisodeVideoExport) {
    return job.status === "queued" || job.status === "running";
}

export function WorkflowEpisodeVideoPreview({
    projectId,
    title,
    detail,
    jobsActive,
    unavailable = false,
    onChanged,
}: {
    projectId: string;
    title: string;
    detail: DramaEpisodeDetail;
    jobsActive: boolean;
    unavailable?: boolean;
    onChanged: () => void | Promise<unknown>;
}) {
    const userId = useUserStore((state) => state.user?.id || "");
    const { capture, isCurrent } = useDramaOperationScope(projectId);
    const episode = detail.episode;
    const [selection, setSelection] = useState<Selection>({ clips: [], manualOrder: false });
    const [playing, setPlaying] = useState<{ resourceId: string; title: string }>();
    const [exporting, setExporting] = useState<string[]>();
    const [submittedExport, setSubmittedExport] = useState<DramaEpisodeVideoExport>();
    const [working, setWorking] = useState<"selected" | "existing" | "recent">();
    const [error, setError] = useState("");
    const actionLock = useRef(false);
    const deliveredJob = useRef<string | undefined>(undefined);
    const requestedJobId = submittedExport?.jobId;
    const history = useInfiniteQuery({
        queryKey: ["drama-shot-media", userId, projectId, "episode-video-takes", episode.id],
        queryFn: ({ pageParam, signal }) => listDramaEpisodeVideoTakes(projectId, episode.id, pageParam, signal),
        initialPageParam: undefined as string | undefined,
        getNextPageParam: (page) => page.nextBeforeTakeId,
        refetchOnMount: "always",
        refetchOnWindowFocus: true,
        refetchInterval: (query) => (jobsActive || query.state.data?.pages.some((page) => page.takes.some((take) => take.status === "generating")) ? 3_000 : false),
    });
    const rows = useMemo(() => {
        const takes = new Map<string, DramaEpisodeVideoTake>();
        for (const page of history.data?.pages ?? []) {
            for (const take of page.takes) takes.set(take.id, take);
        }
        return episodeVideoRows(detail, [...takes.values()]);
    }, [detail, history.data]);
    const exports = useQuery({
        queryKey: ["drama", projectId, "episode-video-exports", userId, episode.id, requestedJobId],
        queryFn: ({ signal }) => listDramaEpisodeVideoExports(projectId, episode.id, requestedJobId, signal),
        refetchOnMount: "always",
        refetchOnWindowFocus: "always",
        refetchInterval: ({ state }) => {
            const jobs = state.data?.exports ?? [];
            const waitForNewJob = !state.data && submittedExport && videoExportActive(submittedExport);
            return jobs.some(videoExportActive) || waitForNewJob ? 2_500 : false;
        },
    });
    const takeIds = selection.clips.map((clip) => clip.takeId);
    const jobs = exports.data?.exports ?? (submittedExport ? [submittedExport] : []);
    const requestedJob = jobs.find((job) => job.jobId === requestedJobId);
    const activeExport = jobs.some(videoExportActive);
    const assembling = !exports.isError && activeExport;
    const requestedResourceId = requestedJob?.resourceId;
    const selectedExport = jobs.find((job) => job.resourceId && job.matchesCurrentAspect && job.takeIds.length === takeIds.length && job.takeIds.every((id, index) => id === takeIds[index]));
    const recentExport = jobs.find((job) => job.resourceId);
    const canDownloadSelection = Boolean(takeIds.length && !activeExport && (selectedExport || !unavailable));
    const reportJob = requestedJob ?? jobs[0];
    const assemblyError =
        reportJob?.status === "failed" || reportJob?.status === "canceled" ? reportJob.error || "所选片段合成失败" : reportJob?.status === "succeeded" && !reportJob.resourceId ? reportJob.error || "合成任务没有可下载的视频，请重新合成" : "";
    const existingFileName = `${title}-第${episode.number}集.mp4`;
    const selectionFileName = `${title}-第${episode.number}集-所选片段.mp4`;
    useEffect(() => {
        if (!requestedJobId || !requestedResourceId || working || deliveredJob.current === requestedJobId || actionLock.current) return;
        deliveredJob.current = requestedJobId;
        actionLock.current = true;
        const ticket = capture();
        setWorking("selected");
        void downloadResource(requestedResourceId, selectionFileName)
            .catch((cause) => {
                if (isCurrent(ticket)) setError(cause instanceof Error ? cause.message : "下载成片失败，请重试");
            })
            .finally(() => {
                actionLock.current = false;
                if (isCurrent(ticket)) setWorking(undefined);
            });
    }, [requestedJobId, requestedResourceId, working, selectionFileName, capture, isCurrent]);

    const toggle = (row: VideoRow, take: DramaEpisodeVideoTake) => {
        setSelection((previous) => {
            const clips = previous.clips.slice();
            const existing = clips.findIndex((clip) => clip.rowKey === row.key);
            if (existing >= 0 && clips[existing].takeId === take.id) clips.splice(existing, 1);
            else {
                const clip = { rowKey: row.key, title: row.title, position: row.position, takeId: take.id, version: take.version };
                if (existing >= 0) clips[existing] = clip;
                else if (clips.length < MAX_SELECTED_VIDEOS) {
                    clips.push(clip);
                    if (!previous.manualOrder) clips.sort((left, right) => left.position - right.position);
                }
            }
            return { clips, manualOrder: clips.length > 0 && previous.manualOrder };
        });
    };
    const move = (index: number, offset: number) => {
        setSelection(({ clips }) => {
            const next = clips.slice();
            const [clip] = next.splice(index, 1);
            next.splice(index + offset, 0, clip);
            return { clips: next, manualOrder: true };
        });
    };
    const openVideo = (resourceId: string | undefined, title: string) => {
        if (resourceId) setPlaying({ resourceId, title });
    };
    const download = async (kind: "selected" | "existing" | "recent") => {
        if (actionLock.current) return;
        if (kind === "selected" && !canDownloadSelection) return;
        const ticket = capture();
        actionLock.current = true;
        setWorking(kind);
        setError("");
        try {
            if (kind === "existing") {
                if (episode.finalResourceId) await downloadResource(episode.finalResourceId, existingFileName);
            } else if (kind === "recent") {
                const recent = await getRecentDramaEpisodeVideoExport(projectId, episode.id);
                if (!isCurrent(ticket)) return;
                await downloadResource(recent.resourceId, selectionFileName);
            } else {
                if (selectedExport) {
                    const existing = await getRecentDramaEpisodeVideoExport(projectId, episode.id, selectedExport.jobId).catch((cause) => {
                        if (!(cause instanceof ApiError) || cause.status !== 404) throw cause;
                    });
                    if (!isCurrent(ticket)) return;
                    if (existing?.matchesCurrentAspect) {
                        await downloadResource(existing.resourceId, selectionFileName);
                        return;
                    }
                }
                if (unavailable) throw new Error("本集内容读取失败，请刷新后重新合成");
                const result = await renderDramaEpisode(projectId, episode.id, { expectedRevision: episode.revision, takeIds });
                if (!result.export) throw new Error("合成请求没有返回任务，请刷新后重试");
                if (!isCurrent(ticket)) return;
                deliveredJob.current = undefined;
                setSubmittedExport(result.export);
                if (result.export.jobId === requestedJobId) void exports.refetch();
                if (result.jobs) await onChanged();
            }
        } catch (cause) {
            if (isCurrent(ticket)) {
                if (kind !== "existing") void exports.refetch();
                setError(cause instanceof Error ? cause.message : "下载成片失败，请重试");
            }
        } finally {
            actionLock.current = false;
            if (isCurrent(ticket)) setWorking(undefined);
        }
    };

    return (
        <div className="drama-episode-video-preview">
            <section className="drama-episode-video-library" aria-label="视频版本">
                {episode.finalResourceId ? (
                    <div className="drama-episode-video-existing">
                        <span>{episode.finalStale ? "已有成片 · 旧版" : "已有成片"}</span>
                        <Button size="small" icon={<Play className="size-3.5" />} onClick={() => openVideo(episode.finalResourceId, `第 ${episode.number} 集成片`)}>
                            播放成片
                        </Button>
                        <Button size="small" disabled={Boolean(working)} loading={working === "existing"} onClick={() => void download("existing")}>
                            下载已有成片
                        </Button>
                    </div>
                ) : null}
                {history.isPending ? <p role="status">正在读取视频版本…</p> : null}
                {history.isError ? (
                    <p role="alert">
                        <span>{history.error instanceof Error ? history.error.message : "视频版本读取失败"}</span>{" "}
                        <Button size="small" onClick={() => void (history.isFetchNextPageError ? history.fetchNextPage() : history.refetch())}>
                            重试读取版本
                        </Button>
                    </p>
                ) : null}
                {!history.isPending && !history.isError && !rows.length ? <p>本集暂无镜头视频</p> : null}
                {rows.map((row) => {
                    const chosen = selection.clips.find((clip) => clip.rowKey === row.key);
                    return (
                        <section className="drama-episode-video-row" key={row.key} aria-label={row.title}>
                            <div className="drama-episode-video-label">
                                <h4>{row.title}</h4>
                                {row.description ? <p>{row.description}</p> : null}
                            </div>
                            {row.versions.length ? (
                                <ul className="drama-episode-video-strip thin-scrollbar" aria-label={`${row.title}的视频版本`}>
                                    {row.versions.map((take) => {
                                        const label = selectedVersionLabel(row.title, take.version);
                                        const ready = take.status === "ready" && Boolean(take.resourceId);
                                        const versionStatus = TAKE_STATUS[take.status] || (!ready ? TAKE_STATUS.unavailable : take.current ? "当前采用" : "");
                                        return (
                                            <li key={take.id} className="drama-episode-video-take" data-selected={chosen?.takeId === take.id} onDoubleClick={() => ready && openVideo(take.resourceId, label)}>
                                                <button type="button" className="drama-episode-video-take-main" aria-label={`播放 ${label}`} disabled={!ready} onClick={() => openVideo(take.resourceId, label)}>
                                                    <Play className="size-4" aria-hidden />
                                                    <strong>版本 {take.version}</strong>
                                                    {take.durationMs ? <small>{secondsLabel(take.durationMs)}</small> : null}
                                                    {versionStatus || take.model ? <small title={take.model}>{[versionStatus, take.model].filter(Boolean).join(" · ")}</small> : null}
                                                </button>
                                                {ready ? (
                                                    <label className="drama-episode-video-pick" onDoubleClick={(event) => event.stopPropagation()}>
                                                        <input type="checkbox" aria-label={`选择 ${label}`} checked={chosen?.takeId === take.id} disabled={!chosen && takeIds.length >= MAX_SELECTED_VIDEOS} onChange={() => toggle(row, take)} />
                                                    </label>
                                                ) : null}
                                            </li>
                                        );
                                    })}
                                </ul>
                            ) : !history.isPending && (!history.isError || history.data) ? (
                                <p className="drama-episode-video-empty">暂无视频版本</p>
                            ) : null}
                        </section>
                    );
                })}
                {history.hasNextPage ? (
                    <Button size="small" loading={history.isFetchingNextPage} onClick={() => void history.fetchNextPage()}>
                        加载更早版本
                    </Button>
                ) : null}
            </section>
            <aside className="drama-episode-video-selection" aria-label="已选片段">
                <header>
                    <h4>已选片段</h4>
                    <span>{takeIds.length} 个</span>
                </header>
                {selection.clips.length ? (
                    <ol aria-label="成片顺序">
                        {selection.clips.map((clip, index) => {
                            const label = selectedVersionLabel(clip.title, clip.version);
                            return (
                                <li key={clip.rowKey}>
                                    <div>
                                        <strong>{clip.title}</strong>
                                        <small>版本 {clip.version}</small>
                                    </div>
                                    <div className="drama-episode-video-order">
                                        <Button type="text" size="small" icon={<ArrowUp className="size-3.5" />} disabled={index === 0} aria-label={`上移 ${label}`} onClick={() => move(index, -1)} />
                                        <Button type="text" size="small" icon={<ArrowDown className="size-3.5" />} disabled={index === takeIds.length - 1} aria-label={`下移 ${label}`} onClick={() => move(index, 1)} />
                                        <Button
                                            type="text"
                                            size="small"
                                            icon={<X className="size-3.5" />}
                                            aria-label={`移除 ${label}`}
                                            onClick={() => setSelection((previous) => ({ ...previous, clips: previous.clips.filter((item) => item.rowKey !== clip.rowKey) }))}
                                        />
                                    </div>
                                </li>
                            );
                        })}
                    </ol>
                ) : (
                    <p>勾选要导出的片段版本</p>
                )}
                <footer>
                    <Button type="primary" icon={<Download className="size-3.5" />} disabled={!canDownloadSelection || Boolean(working)} loading={working === "selected" || assembling} onClick={() => void download("selected")}>
                        下载成片
                    </Button>
                    <Button icon={<FileArchive className="size-3.5" />} disabled={!takeIds.length} onClick={() => setExporting(takeIds)}>
                        导出剪映草稿
                    </Button>
                    {recentExport && recentExport.resourceId !== selectedExport?.resourceId ? (
                        <Button icon={<Download className="size-3.5" />} disabled={Boolean(working)} loading={working === "recent"} onClick={() => void download("recent")}>
                            下载上次合成
                        </Button>
                    ) : null}
                </footer>
                {assembling ? <p role="status">正在合成所选片段…</p> : null}
                {selectedExport ? <p role="status">合成完成，可下载成片</p> : null}
                {error || assemblyError ? <p role="alert">{error || assemblyError}</p> : null}
                {exports.isError ? (
                    <p role="alert">
                        合成状态读取失败{" "}
                        <Button size="small" onClick={() => void exports.refetch()}>
                            重试读取合成状态
                        </Button>
                    </p>
                ) : null}
            </aside>
            {playing ? <WorkflowVideoPreviewDialog key={playing.resourceId} {...playing} onClose={() => setPlaying(undefined)} /> : null}
            {exporting ? <JianyingDraftModal open projectId={projectId} episodeId={episode.id} episodeLabel={`第 ${episode.number} 集`} takeIds={exporting} onClose={() => setExporting(undefined)} /> : null}
        </div>
    );
}
