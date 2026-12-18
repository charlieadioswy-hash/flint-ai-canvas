import { useQuery, type QueryClient } from "@tanstack/react-query";
import { createProject, listProjects } from "@/services/api/projects";
import { createCanvasProjectWithRemoteSync, hasRemoteUserDataSyncSession } from "@/services/user-data-sync";
import { getActiveUserScope } from "@/lib/user-scope";
import { useCanvasStore, flushCanvasStorePersistence } from "@/stores/canvas/use-canvas-store";
import { useUserStore } from "@/stores/use-user-store";
import { workspaceTeamId } from "@/lib/workspace-routes";

export const canvasGroupType = "canvas";
export function useCanvasGroups() {
    const userId = useUserStore((s) => s.user?.id);
    const available = useUserStore((s) => s.features.shortDramaEnabled) && !!userId && !workspaceTeamId;
    const query = useQuery({ queryKey: ["projects", userId], queryFn: () => listProjects(), enabled: available, staleTime: 30000 });
    const projects = available ? (query.data?.projects ?? []) : [];
    return { available, projects, groups: projects.filter(({ project }) => project.type === canvasGroupType && project.status !== "archived"), query };
}
export function refreshCanvasGroups(client: QueryClient) {
    for (const key of ["projects", "canvas-library", "canvas-siblings", "project"]) void client.invalidateQueries({ queryKey: [key] });
}
export function createGroup(name: string) {
    return createProject({ name: name.trim(), type: canvasGroupType, sourceType: "blank", aspectRatio: "16:9" });
}
export async function createGroupBoard(title: string, groupId?: string) {
    const scope = getActiveUserScope();
    if (!hasRemoteUserDataSyncSession()) throw new Error("请等待账号同步完成后再新建画布");
    const { id, syncError } = await createCanvasProjectWithRemoteSync(title, groupId);
    if (scope !== getActiveUserScope()) throw new Error("账号已切换");
    await flushCanvasStorePersistence();
    if (syncError || !useCanvasStore.getState().openProject(id)?.revision) throw new Error("画布已保留在本地，云端同步尚未完成，请检查网络后刷新列表。");
    return id;
}
