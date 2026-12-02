import { useMemo, useSyncExternalStore } from "react";
import { infiniteQueryOptions, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { getActiveUserScope } from "@/lib/user-scope";
import { listRemoteCanvasProjectsPage } from "@/services/api/user-data";
import { getRemoteUserDataSyncSessionSnapshot, subscribeRemoteUserDataSyncSession } from "@/services/user-data-sync";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { useUserStore } from "@/stores/use-user-store";

export function screenCreationScenesQueryOptions(userId?: string, search = "") {
    const term = search.trim();
    return infiniteQueryOptions({
        queryKey: ["canvas-library", userId, "irregular-screen", "pages", ...(term ? [term] : [])],
        initialPageParam: 1,
        queryFn: ({ pageParam, signal }) => listRemoteCanvasProjectsPage({ page: pageParam, pageSize: 40, sort: "updated", sceneKind: "irregular-screen", query: term || undefined, signal }),
        getNextPageParam: (page) => (page.hasMore ? page.page + 1 : undefined),
    });
}

export function useScreenCreationReadiness() {
    const userId = useUserStore((state) => state.user?.id);
    const userHydrated = useUserStore((state) => state.hydrated);
    const canvasHydrated = useCanvasStore((state) => state.hydrated);
    const remoteSession = useSyncExternalStore(subscribeRemoteUserDataSyncSession, getRemoteUserDataSyncSessionSnapshot, getRemoteUserDataSyncSessionSnapshot);
    const activeScope = getActiveUserScope();
    const remoteReady = remoteSession.userId === userId && remoteSession.phase === "ready";
    const ready = userHydrated && canvasHydrated && activeScope === (userId || "guest") && (!userId || remoteReady);
    return { userId, ready, syncFailed: Boolean(userId) && remoteSession.userId === userId && remoteSession.phase === "failed" };
}

export function useScreenCreationScenes() {
    const session = useScreenCreationReadiness();
    const projects = useCanvasStore((state) => state.projects);
    const query = useInfiniteQuery({
        ...screenCreationScenesQueryOptions(session.userId),
        enabled: session.ready && Boolean(session.userId),
    });
    const recentQuery = useQuery({
        queryKey: ["canvas-library", session.userId, "irregular-screen", "recent-generations"],
        // The newest three images must belong to the three projects with the newest successful images.
        queryFn: ({ signal }) => listRemoteCanvasProjectsPage({ page: 1, pageSize: 3, sort: "recent-generation", sceneKind: "irregular-screen", signal }),
        enabled: session.ready && Boolean(session.userId),
    });
    const remoteScenes = useMemo(() => query.data?.pages.flatMap((page) => page.projects), [query.data]);
    return {
        ...session,
        projects,
        query,
        recentQuery,
        remoteScenes,
    };
}
