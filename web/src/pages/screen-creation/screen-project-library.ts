import { isIrregularScreenScene, isScreenGenerationNode, screenVersionId } from "@/lib/canvas/irregular-screen-domain";
import type { CanvasLibrarySummary, ScreenLibrarySummary } from "@/services/api/user-data";
import type { CanvasProject } from "@/stores/canvas/use-canvas-store";
import type { CanvasNodeData } from "@/types/canvas";

export type ScreenHomeProject = Pick<CanvasProject, "id" | "title" | "updatedAt" | "revision"> & { screen?: ScreenLibrarySummary; fromLocal?: true };

export function screenProjectVersionNodes(project: CanvasProject): CanvasNodeData[] {
    const scene = project.creationScene;
    if (!isIrregularScreenScene(scene)) return [];
    const seen = new Set<string>();
    const time = (node: CanvasNodeData) => Date.parse(node.metadata?.taskCompletedAt || node.updatedAt || "") || 0;
    return project.nodes
        .filter((node) => {
            const meta = node.metadata;
            const id = screenVersionId(node);
            if (node.type !== "image" || meta?.status !== "success" || !meta.storageKey || (!meta.assetId && !meta.screenVersionId) || !id || seen.has(id)) return false;
            if (!isScreenGenerationNode(node, scene)) return false;
            seen.add(id);
            return true;
        })
        .sort((a, b) => {
            const delta = time(b) - time(a);
            if (delta) return delta;
            const aId = screenVersionId(a)!,
                bId = screenVersionId(b)!;
            return Number(bId > aId) - Number(aId > bId);
        });
}

export function summarizeScreenProject(project: CanvasProject): ScreenLibrarySummary | undefined {
    const scene = project.creationScene;
    if (!isIrregularScreenScene(scene)) return undefined;
    const draft = scene.workflow?.drafts[scene.workflow.activeDraftId];
    const versions = screenProjectVersionNodes(project).map((node) => ({ taskId: screenVersionId(node)!, storageKey: node.metadata!.storageKey!, createdAt: node.metadata!.taskCompletedAt || node.updatedAt }));
    return {
        ...(scene.workflow?.agentMode ? { agentMode: true } : {}),
        step: draft?.step,
        versionCount: versions.length,
        recentVersions: versions.slice(0, 3).map((v, i) => ({ ...v, number: versions.length - i })),
        coverKey: versions[0]?.storageKey || draft?.uv?.storageKey || project.nodes.find((node) => node.id === scene.nodeIds.controlImage)?.metadata?.storageKey,
    };
}

function newerProject(left: ScreenHomeProject, right: ScreenHomeProject) {
    if (left.revision !== undefined && right.revision !== undefined && left.revision !== right.revision) return left.revision > right.revision;
    return Date.parse(left.updatedAt) > Date.parse(right.updatedAt);
}

export function screenHomeProjects(projects: CanvasProject[], remote: readonly CanvasLibrarySummary[]): ScreenHomeProject[] {
    const rows = new Map<string, ScreenHomeProject>();
    for (const row of remote) {
        const previous = rows.get(row.id);
        if (!previous || newerProject(row, previous)) rows.set(row.id, row);
    }
    for (const p of projects) {
        if (!isIrregularScreenScene(p.creationScene)) continue;
        const server = rows.get(p.id);
        if (server && newerProject(server, p)) continue;
        rows.set(p.id, { id: p.id, title: p.title, revision: p.revision, updatedAt: p.updatedAt, screen: summarizeScreenProject(p), fromLocal: true });
    }
    return [...rows.values()].sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) || a.id.localeCompare(b.id));
}
