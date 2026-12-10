import { useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { App } from "antd";
import { useLocation, useNavigate, useParams } from "react-router";

import { dramaKeys } from "@/lib/drama/drama-query-keys";
import { getDramaEpisode, type DramaJob } from "@/services/api/drama";

import { useDramaOperationScope } from "./studio/use-drama-operation-scope";

export function keepWorkflowQuery(search: URLSearchParams, step: "story" | "preview") {
    const next = new URLSearchParams(search);
    next.set("step", step);
    next.set("mode", "simple");
    next.delete("view");
    next.delete("tab");
    next.delete("cast");
    return next;
}

export function workflowPath(projectId: string, episodeId: string | undefined, search: URLSearchParams, step: "story" | "preview") {
    const selectedStep = search.get("step");
    const next = keepWorkflowQuery(search, selectedStep === "preview" || selectedStep === "story" ? selectedStep : step);
    const path = `/projects/${encodeURIComponent(projectId)}${episodeId ? `/e/${encodeURIComponent(episodeId)}` : ""}`;
    return `${path}?${next}`;
}

export function workflowJobShotMedia(kind: DramaJob["kind"]) {
    return kind === "shot_video" ? "video" : kind === "shot_image" ? "image" : kind === "shot_audio" ? "audio" : undefined;
}

export function useWorkflowJobNavigation(projectId: string) {
    const { episodeId: routeEpisodeId } = useParams();
    const navigate = useNavigate();
    const location = useLocation();
    const queryClient = useQueryClient();
    const operation = useDramaOperationScope(projectId);
    const { message } = App.useApp();
    const jumpRequest = useRef(0);
    const latestLocation = useRef(location);
    latestLocation.current = location;
    return async (job: DramaJob) => {
        const episodeId = job.episodeId;
        if (!episodeId) return;
        const request = ++jumpRequest.current;
        const ticket = operation.capture();
        const current = () => operation.isCurrent(ticket) && request === jumpRequest.current && latestLocation.current.key === location.key;
        const next = new URLSearchParams(location.search);
        for (const key of ["manage", "scope", "segment", "shot", "editor", "media", "status"]) next.delete(key);
        const step = job.kind === "video_export" ? "preview" : "story";
        next.set("step", step);
        if (!routeEpisodeId) next.set("episode", episodeId);
        else next.delete("episode");
        const shotMedia = workflowJobShotMedia(job.kind);
        const targetId = job.shotId;
        const groupShotIds = job.shotIds;
        if (groupShotIds?.length || (targetId && (shotMedia || job.kind === "segment_video" || job.kind === "segment_prompt"))) {
            try {
                const detail = await queryClient.fetchQuery({ queryKey: dramaKeys.episode(projectId, episodeId), queryFn: ({ signal }) => getDramaEpisode(projectId, episodeId, signal), staleTime: 0 });
                if (!current()) return;
                if (groupShotIds?.length) {
                    const shots = detail.shots.slice().sort((left, right) => left.position - right.position);
                    const first = shots.findIndex((shot) => shot.id === groupShotIds[0]);
                    if (first >= 0 && groupShotIds.every((id, index) => shots[first + index]?.id === id)) {
                        next.set("segment", String(shots[first].segmentIndex));
                        next.set("editor", "multi-shot");
                        next.set("shot", groupShotIds.join(","));
                    } else message.info("多镜头任务对应的分镜已变更，已打开本集分镜");
                } else if (shotMedia) {
                    const shot = detail.shots.find((item) => item.id === targetId);
                    if (shot) {
                        next.set("segment", String(shot.segmentIndex));
                        next.set("editor", "media");
                        next.set("shot", shot.id);
                        next.set("media", shotMedia);
                    } else message.info("任务对应的镜头已变更，已打开本集分镜");
                } else {
                    const segment = detail.segments.find((item) => item.id === targetId);
                    if (segment) next.set("segment", String(segment.index));
                    else message.info("任务对应的剧情段已变更，已打开本集分镜");
                }
            } catch (error) {
                if (current()) message.error(error instanceof Error ? error.message : "读取目标分镜失败，请重试");
                return;
            }
        }
        if (current()) navigate(workflowPath(projectId, routeEpisodeId ? episodeId : undefined, next, step));
    };
}
