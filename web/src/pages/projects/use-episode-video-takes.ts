import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { listDramaEpisodeVideoTakes, type DramaEpisodeVideoTake } from "@/services/api/drama";

export function useEpisodeVideoTakes(userId: string, projectId: string, episodeId: string, { jobsActive, groupMemberShotId, enabled = true }: { enabled?: boolean; jobsActive?: boolean; groupMemberShotId?: string }) {
    const history = useInfiniteQuery({
        queryKey: ["drama-shot-media", userId, projectId, "episode-video-takes", episodeId, groupMemberShotId],
        queryFn: ({ pageParam, signal }) => listDramaEpisodeVideoTakes(projectId, episodeId, { beforeTakeId: pageParam, groupMemberShotId }, signal),
        enabled,
        initialPageParam: undefined as string | undefined,
        getNextPageParam: (page) => page.nextBeforeTakeId,
        refetchOnMount: "always",
        refetchOnWindowFocus: true,
        refetchInterval: (query) => (jobsActive || query.state.data?.pages.some((page) => page.takes.some((take) => take.status === "generating")) ? 3_000 : false),
    });
    const takes = useMemo(() => {
        const unique = new Map<string, DramaEpisodeVideoTake>();
        for (const page of history.data?.pages ?? []) {
            for (const take of page.takes) unique.set(take.id, take);
        }
        return [...unique.values()];
    }, [history.data]);
    return { history, takes };
}
