import { lazy, Suspense, useState, useEffect } from "react";
import { useEpisodeVideoTakes } from "./use-episode-video-takes";
import type { DramaShot } from "@/services/api/drama";
export function useGroupFilms(userId: string, projectId: string, episodeId: string, preload = false, jobsActive = false) {
    const scope = JSON.stringify([userId, projectId, episodeId]);
    const [active, setActive] = useState("");
    const open = active === scope;
    const enabled = !!episodeId && (preload || open);
    const { history, takes } = useEpisodeVideoTakes(userId, projectId, episodeId, { enabled, jobsActive });
    const { hasNextPage, isFetching, isError, fetchNextPage } = history;
    useEffect(() => {
        if (enabled && hasNextPage && !isFetching && !isError) void fetchNextPage({ cancelRefetch: false });
    }, [enabled, hasNextPage, isFetching, isError, fetchNextPage, history.data?.pages.length]);

    const films = takes.filter((t) => t.kind === "group");
    const counts = new Map<string, number>();
    for (const film of films.filter((t) => t.status === "ready")) for (const id of film.shotIds) counts.set(id, (counts.get(id) || 0) + 1);
    const running = films.filter((t) => t.status === "generating").length;
    const completed = films.filter((t) => t.status === "ready").length;
    return { running, completed, scope, open, show: () => setActive(scope), close: () => setActive(""), history, films, counts };
}

const Drawer = lazy(() => import("./workflow-group-films"));
export function GroupFilms(props: { library: ReturnType<typeof useGroupFilms>; shots: DramaShot[]; onEdit?: (shots: DramaShot[]) => void }) {
    return props.library.open ? (
        <Suspense fallback={null}>
            <Drawer {...props} />
        </Suspense>
    ) : null;
}
