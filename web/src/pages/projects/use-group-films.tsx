import { lazy, Suspense, useState } from "react";
import { useEpisodeVideoTakes } from "./use-episode-video-takes";
import type { DramaShot } from "@/services/api/drama";
export function useGroupFilms(userId: string, projectId: string, episodeId: string) {
    const scope = JSON.stringify([userId, projectId, episodeId]);
    const [active, setActive] = useState("");
    const open = active === scope;
    const { history, takes } = useEpisodeVideoTakes(userId, projectId, episodeId, { enabled: open });
    const films = takes.filter((t) => t.kind === "group");
    const counts = new Map<string, number>();
    for (const film of films) for (const id of film.shotIds) counts.set(id, (counts.get(id) || 0) + 1);
    return { scope, open, show: () => setActive(scope), close: () => setActive(""), history, films, counts };
}

const Drawer = lazy(() => import("./workflow-group-films"));
export function GroupFilms(props: { library: ReturnType<typeof useGroupFilms>; shots: DramaShot[]; onEdit?: (shots: DramaShot[]) => void }) {
    return props.library.open ? (
        <Suspense fallback={null}>
            <Drawer {...props} />
        </Suspense>
    ) : null;
}
