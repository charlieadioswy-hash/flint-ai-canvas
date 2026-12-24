import { saveAs } from "file-saver";
import { MediaPackage, downloadName, packageSegment } from "@/lib/media-package";
import { canvasArchiveMediaKeys, requireScreenArchiveFiles } from "./irregular-screen-archive";
import { loadCanvasDrawing, loadCanvasDrawingPreview, loadCanvasDrawingRender } from "@/lib/canvas/canvas-drawing-storage";
import type { CanvasDrawingExport, CanvasExportFile, CanvasProjectExportItem } from "@/types/canvas-export";
import type { CanvasProject } from "@/stores/canvas/use-canvas-store";

async function addDrawing(archive: MediaPackage, project: CanvasProject, drawingId: string, directory: string): Promise<CanvasDrawingExport | null> {
    const document = await loadCanvasDrawing(project.id, drawingId);
    if (!document) return null;
    const stem = `${directory}/drawings/${packageSegment(drawingId)}`;
    const [preview, generation] = await Promise.all([loadCanvasDrawingPreview(project.id, drawingId), loadCanvasDrawingRender(project.id, drawingId)]);
    const saved: CanvasDrawingExport = { ...document, drawingId };
    if (preview) {
        saved.previewPath = `${stem}.png`;
        archive.put(saved.previewPath, preview);
    }
    if (generation) {
        const { pageId, width, height, mimeType, background } = generation;
        saved.generationRender = { path: `${stem}.generation.png`, pageId, width, height, mimeType, background };
        archive.put(saved.generationRender.path, generation.blob);
    }
    archive.put(`${stem}.json`, JSON.stringify(saved));
    return saved;
}

export async function exportCanvasProjects(projects: CanvasProject[], fileName = "画布", options: { includeLocalDrawings?: boolean; allowProjectVersions?: boolean; signal?: AbortSignal; onProgress?: (label: string) => void } = {}): Promise<void> {
    const archive = new MediaPackage();
    const items: CanvasProjectExportItem[] = [];
    // 固定快照，避免读取素材期间的编辑改变导出清单。
    const snapshot = structuredClone(projects);
    const projectIds = new Set<string>();
    for (const [index, project] of snapshot.entries()) {
        // 项目交接保留成图与草稿，不导出个人对话及续查任务信息。
        if (project.creationScene?.workflow) delete project.creationScene.workflow.agentThreads;
        if (projectIds.has(project.id) && !options.allowProjectVersions) throw new Error("不能重复导出同一个画布项目");
        projectIds.add(project.id);
        const directory = `projects/${options.allowProjectVersions ? `${index + 1}-` : ""}${packageSegment(project.id)}`;
        const keys = canvasArchiveMediaKeys(project);
        const label = `画布 ${items.length + 1}/${snapshot.length}`;
        const files = await archive.collect(keys, `${directory}/files`, undefined, (completed, total) => options.onProgress?.(`${label}：正在读取素材 ${completed}/${total}…`));
        requireScreenArchiveFiles(project, keys, files);
        const drawingDocuments: CanvasDrawingExport[] = [];
        if (options.includeLocalDrawings !== false) {
            const ids = new Set(project.nodes.flatMap((node) => (node.type === "drawing" && node.metadata?.drawingId ? [node.metadata.drawingId] : [])));
            for (const drawingId of ids) {
                options.onProgress?.(`${label}：正在读取绘图…`);
                const document = await addDrawing(archive, project, drawingId, directory);
                if (document) drawingDocuments.push(document);
            }
        }
        items.push({ project, files, drawingDocuments });
    }
    const manifest: CanvasExportFile = { app: "yingce", version: 4, exportedAt: new Date().toISOString(), projects: items };
    options.onProgress?.("正在打包 ZIP，完成后将开始下载…");
    const blob = await archive.finish("projects.json", manifest);
    options.signal?.throwIfAborted();
    saveAs(blob, `${downloadName(fileName)}.zip`);
}
