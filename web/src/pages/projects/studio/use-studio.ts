import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { App } from "antd";
import { useNavigate } from "react-router";

import { dramaKeys } from "@/lib/drama/drama-query-keys";
import { dramaSummaryQuery } from "@/lib/drama/drama-summary-query";
import { getDramaEpisode, listDramaCast, type DramaCast, type DramaEpisodeDetail, type DramaEpisodeRow, type DramaSummary } from "@/services/api/drama";
import { encodeDramaCanvasFocus, openDramaCanvasPath, type DramaCanvasEditor, type DramaCanvasFocus } from "@/services/drama-canvas";

export { dramaKeys };

function summaryActive(summary?: DramaSummary) {
    if (!summary) return false;
    return summary.production.status === "running" || (summary.jobCounts.running || 0) + (summary.jobCounts.queued || 0) > 0;
}

export function useDramaSummary(projectId: string) {
    return useQuery({
        ...dramaSummaryQuery(projectId),
        enabled: Boolean(projectId),
        refetchInterval: (query) => (summaryActive(query.state.data) ? 3_000 : 20_000),
        refetchOnWindowFocus: true,
    });
}

function episodePollInterval(detail: DramaEpisodeDetail | undefined, active: boolean) {
    if (!detail) return false;
    if (detail.shots.some((shot) => shot.deleteAfter)) return 1_000;
    if (detail.composeJob?.status === "queued" || detail.composeJob?.status === "running" || detail.jobs.some((job) => job.status === "running")) return 2_500;
    if (!active && !detail.episode.rewriteReviewRequired) return false;
    return detail.jobs.length || detail.segments.some((segment) => segment.promptStatus === "queued" || segment.promptStatus === "running" || segment.videoStatus === "queued" || segment.videoStatus === "running") ? 2_500 : false;
}

export function useDramaEpisode(projectId: string, episode: DramaEpisodeRow | undefined, active: boolean) {
    const episodeId = episode?.id || "";
    const query = useQuery({
        queryKey: dramaKeys.episode(projectId, episodeId),
        queryFn: ({ signal }) => getDramaEpisode(projectId, episodeId, signal),
        enabled: Boolean(projectId && episodeId),
        placeholderData: (previous) => (previous?.episode.id === episodeId ? previous : undefined),
        refetchInterval: ({ state: { data } }) => episodePollInterval(data, active),
    });
    const progressKey = episode && JSON.stringify([episode.revision, episode.updatedAt, episode.stage, episode.mediaReleased, episode.stats]);
    const polling = episodePollInterval(query.data, active) !== false;
    const previous = useRef<{ projectId: string; episodeId: string; progressKey?: string }>(undefined);
    const { refetch } = query;
    useEffect(() => {
        const prior = previous.current;
        previous.current = { projectId, episodeId, progressKey };
        if (episodeId && prior?.projectId === projectId && prior.episodeId === episodeId && prior.progressKey !== progressKey && !polling) void refetch({ cancelRefetch: false });
    }, [episodeId, polling, progressKey, projectId, refetch]);
    return query;
}

export function useDramaCast(projectId: string, active: boolean, contentRevision?: number) {
    const queryClient = useQueryClient();
    useEffect(() => {
        if (projectId && contentRevision !== undefined) void queryClient.invalidateQueries({ queryKey: dramaKeys.cast(projectId), exact: true });
    }, [queryClient, projectId, contentRevision]);
    const query = useQuery({
        queryKey: dramaKeys.cast(projectId),
        queryFn: ({ signal }) => listDramaCast(projectId, signal),
        enabled: Boolean(projectId),
        refetchOnMount: "always",
        refetchInterval: (state) => {
            const cast = state.state.data?.cast || [];
            const pending = cast.some((item) => item.imageStatus === "queued" || item.imageStatus === "running");
            const waiting = active && cast.some((item) => item.imageStatus !== "ready" && item.imageStatus !== "failed" && !item.locked);
            return pending || waiting ? 4_000 : false;
        },
    });
    const casts = query.data?.cast;
    const previous = useRef<{ projectId: string; active: boolean; casts?: DramaCast[] } | null>(null);
    useEffect(() => {
        const prior = previous.current;
        previous.current = { projectId, active, casts };
        if (!projectId || prior?.projectId !== projectId) return;
        const settled = prior.active && !active;
        if (settled) void queryClient.invalidateQueries({ queryKey: dramaKeys.cast(projectId), exact: true });
        if (prior.casts === casts && !settled) return;
        void queryClient.invalidateQueries({ queryKey: dramaKeys.episodes(projectId) });
        void queryClient.invalidateQueries({ queryKey: ["drama", projectId, "cast-impact"] });
        void queryClient.invalidateQueries({ queryKey: ["drama", projectId, "takes", "cast"] });
        void queryClient.invalidateQueries({ queryKey: ["project-asset-picker", projectId] });
    }, [active, casts, projectId, queryClient]);
    const byId = useMemo(() => new Map((casts || []).map((cast) => [cast.id, cast] as const)), [casts]);
    return { ...query, cast: query.data?.cast || [], byId };
}

/**
 * renumbered=true 用于插入或删除集：后续各集集号都变了，全部单集详情一起失效。
 * removedEpisodeId 是刚删除的集，先移出缓存，避免仍挂着的旧查询被重新请求成 404。
 */
export function useDramaInvalidate(projectId: string) {
    const queryClient = useQueryClient();
    return useCallback(
        (episodeId?: string, options: { renumbered?: boolean; removedEpisodeId?: string; assetsChanged?: boolean } = {}) => {
            if (options.removedEpisodeId) queryClient.removeQueries({ queryKey: dramaKeys.episode(projectId, options.removedEpisodeId) });
            void queryClient.invalidateQueries({ queryKey: dramaKeys.cast(projectId) });
            void queryClient.invalidateQueries({ queryKey: ["drama", projectId, "cast-impact"] });
            void queryClient.invalidateQueries({ queryKey: dramaKeys.jobs(projectId) });
            void queryClient.invalidateQueries({ queryKey: ["drama", projectId, "takes"] });
            const refresh = [queryClient.invalidateQueries({ queryKey: dramaKeys.summary(projectId), exact: true }), queryClient.invalidateQueries({ queryKey: dramaKeys.chapters(projectId) })];
            if (options.renumbered || options.assetsChanged) refresh.push(queryClient.invalidateQueries({ queryKey: dramaKeys.episodes(projectId) }));
            else if (episodeId) refresh.push(queryClient.invalidateQueries({ queryKey: dramaKeys.episode(projectId, episodeId) }));
            return Promise.all(refresh);
        },
        [projectId, queryClient],
    );
}

/**
 * 打开作品的精修画布（没有时新建并关联），可带上要投送或定位的对象。
 * opening 是正在打开的对象键（无对象时为 canvas），用于按钮的加载态。
 */
export function useOpenDramaCanvas(summary: DramaSummary | undefined) {
    const navigate = useNavigate();
    const { message } = App.useApp();
    const [opening, setOpening] = useState<string | null>(null);
    const openingRef = useRef(false);
    const id = summary?.project.id || "";
    const name = summary?.project.name || "";
    const open = useCallback(
        async (focus?: DramaCanvasFocus, editor: DramaCanvasEditor = "canvas") => {
            if (!id || openingRef.current) return;
            openingRef.current = true;
            setOpening(focus ? encodeDramaCanvasFocus(focus) : "canvas");
            try {
                navigate(await openDramaCanvasPath({ id, name }, focus, editor));
            } catch (error) {
                message.error(error instanceof Error && error.message ? error.message : "打开精修画布失败");
            } finally {
                openingRef.current = false;
                setOpening(null);
            }
        },
        [id, message, name, navigate],
    );
    return { open, opening };
}

export type StudioContext = {
    projectId: string;
    summary: DramaSummary;
    detail?: DramaEpisodeDetail;
    castById: Map<string, DramaCast>;
};

export function isTypingTarget(target: EventTarget | null) {
    const element = target as HTMLElement | null;
    if (!element) return false;
    return element.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(element.tagName) || Boolean(element.closest(".ant-select, .ant-modal, .ant-drawer, .ant-popover, .ant-dropdown, [role='dialog'], [role='listbox'], [aria-haspopup]"));
}
