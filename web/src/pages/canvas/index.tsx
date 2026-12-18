import { listProjects } from "@/services/api/projects";
import { workspacePath, workspaceTeamId } from "@/lib/workspace-routes";
import { migrateCanvasNodeModel } from "@/lib/canvas/migrate-canvas-node-model";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { nanoid } from "nanoid";
import { useNavigate, useSearchParams } from "react-router";
import { keepPreviousData, useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Dropdown, Input, Modal } from "antd";
import { Select } from "@/components/ui/base/select";
import { ArrowDownAZ, Clapperboard, Clock3, Download, FileUp, FolderPlus, Folder, History, ListFilter, LoaderCircle, Plus, SlidersHorizontal } from "lucide-react";
import { ListSearchInput } from "@/components/ui/base/list-search-input";

import { CollectionGrid, PageHeader, WorkspacePage } from "@/components/layout/workspace-page";
import { CollectionToolbar } from "@/components/layout/collection-toolbar";
import { WorkspaceErrorState, WorkspaceLoadingState, WorkspaceNoResultsState, WorkspaceState } from "@/components/layout/workspace-state";

import { readZip } from "@/lib/zip";
import { setMediaBlob } from "@/services/file-storage";
import { setImageBlob } from "@/services/image-storage";
import { CanvasFolderCard } from "@/components/canvas/canvas-folder-card";
import { CanvasHistoryDrawer } from "@/components/canvas/canvas-history-drawer";
import type { CanvasExportFile } from "@/types/canvas-export";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import { canvasDraftNavigationState, flushCanvasStorePersistence, useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { useCanvasUiStore } from "@/stores/canvas/use-canvas-ui-store";
import { useCanvasTransferStore } from "@/stores/canvas/use-canvas-transfer-store";
import { useCanvasExport } from "@/components/canvas/use-canvas-export";
import { remapImportedCanvasNode, remapImportedScreenScene } from "@/lib/canvas/canvas-import";
import { resolveMissingScreenArchiveFiles, remapScreenResourceBindings } from "@/lib/canvas/irregular-screen-archive";
import { bindCanvasNodeAsset, isCanvasMediaNodeType } from "@/lib/canvas/canvas-node-asset";
import { saveCanvasDrawing, type CanvasDrawingRenderDraft } from "@/lib/canvas/canvas-drawing-storage";
import { hasRemoteUserDataSyncSession, loadCanvasProjectForEditing, saveRemoteUserDataNow, scheduleRemoteUserDataSync } from "@/services/user-data-sync";
import { listRemoteCanvasProjectsPage, type CanvasLibrarySummary } from "@/services/api/user-data";
import { useUserStore } from "@/stores/use-user-store";
import { createGroup, createGroupBoard, refreshCanvasGroups, useCanvasGroups } from "./canvas-groups";
import "./canvas-group-library.css";
import { loadCanvasProjectPage } from "@/lib/workspace-route-modules";
import { resourceFileUrl, resourceStorageKey, uploadResourceFile } from "@/services/api/resources";
import { primeResourceBlobCache } from "@/services/resource-blob-cache";
import { useSyncProgressStore } from "@/stores/use-sync-progress-store";
import { ensureCanvasNodeAsset } from "@/services/project-asset-sync";
import { useAppearanceStore } from "@/stores/use-appearance-store";
import type { CanvasStarterMode } from "@/lib/canvas/canvas-starter";
import { getActiveUserScope } from "@/lib/user-scope";
import { trackSiteTrafficAction } from "@/services/site-traffic";

const CanvasDeleteProjectsDialog = lazy(() => import("@/components/canvas/canvas-delete-projects-dialog").then((module) => ({ default: module.CanvasDeleteProjectsDialog })));

export default function CanvasPage() {
    const { message } = App.useApp();
    const { exporting, exportProjects, canTransfer, transferHint } = useCanvasExport();
    const brandName = useAppearanceStore((state) => state.appearance.brandName);
    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    const inputRef = useRef<HTMLInputElement>(null);
    const autoOpenRef = useRef(false);
    const [keyword, setKeyword] = useState("");
    const [sort, setSort] = useState<"updated" | "name" | "nodes">("updated");
    const { available, projects: projectList, groups, query: projectQuery } = useCanvasGroups();
    const queryClient = useQueryClient();
    const projectFilter = available ? searchParams.get("projectId") || "all" : "all";
    const activeGroup = groups.find(({ project }) => project.id === projectFilter)?.project;
    const [creatingGroup, setCreatingGroup] = useState(false);
    const [groupName, setGroupName] = useState("");
    const [saving, setSaving] = useState(false);
    const [firstBoard, setFirstBoard] = useState(true);
    const lock = useRef(false);
    const loadMoreRef = useRef<HTMLDivElement>(null);
    const [loadedProjectCount, setLoadedProjectCount] = useState(50);
    const [openingProjectId, setOpeningProjectId] = useState("");
    const openingProjectIdRef = useRef("");
    const hydrated = useCanvasStore((state) => state.hydrated);
    const localProjects = useCanvasStore((state) => state.projects);
    const userId = useUserStore((state) => state.user?.id);
    const sessionHydrated = useUserStore((state) => state.hydrated);
    const shortDramaEnabled = useUserStore((state) => state.features.shortDramaEnabled);
    const [debouncedKeyword, setDebouncedKeyword] = useState("");
    useEffect(() => {
        const timer = window.setTimeout(() => setDebouncedKeyword(keyword.trim()), 250);
        return () => window.clearTimeout(timer);
    }, [keyword]);
    const libraryQuery = useInfiniteQuery({
        queryKey: ["canvas-library", userId, projectFilter, sort, debouncedKeyword],
        queryFn: ({ pageParam, signal }) => listRemoteCanvasProjectsPage({ page: pageParam, pageSize: 40, projectId: projectFilter, sort, query: debouncedKeyword, signal }),
        initialPageParam: 1,
        getNextPageParam: (last) => (last.hasMore ? last.page + 1 : undefined),
        placeholderData: (previousData, previousQuery) => (sessionHydrated && previousQuery?.queryKey[1] === userId ? keepPreviousData(previousData) : undefined),
        staleTime: 60_000,
        gcTime: 10 * 60 * 1000,
        refetchOnWindowFocus: false,
        enabled: Boolean(userId) && sessionHydrated,
    });
    const localSummaries = useMemo<CanvasLibrarySummary[]>(() => {
        const list = localProjects
            .filter((project) => project.creationScene?.kind !== "irregular-screen")
            .map((project) => ({
                ...project,
                nodeCount: project.nodes.length,
                previewNodes: project.nodes.filter((node) => node.type === CanvasNodeType.Image || node.type === CanvasNodeType.Video).slice(0, 4),
            }));
        list.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
        return list;
    }, [localProjects]);
    const projects = useMemo<CanvasLibrarySummary[]>(() => {
        // 登录后的列表由服务端筛选和分页，本机缓存不能冒充查询结果。
        if (userId) return sessionHydrated ? (libraryQuery.data?.pages.flatMap((page) => page.projects) ?? []) : [];
        return sessionHydrated && hydrated ? localSummaries : [];
    }, [libraryQuery.data, localSummaries, userId, sessionHydrated, hydrated]);
    const totalProjects = userId ? (libraryQuery.data?.pages[0]?.total ?? 0) : projects.length;
    const importProject = useCanvasStore((state) => state.importProject);
    const selectedIds = useCanvasUiStore((state) => state.selectedProjectIds);
    const deleteDialogOpen = useCanvasUiStore((state) => state.deleteProjectIds.length > 0);
    const setDeleteIds = useCanvasUiStore((state) => state.setDeleteProjectIds);
    const updateProject = useCanvasStore((state) => state.updateProject);
    const [historyOpen, setHistoryOpen] = useState(false);
    const [associationOpen, setAssociationOpen] = useState(false);
    const [associationProjectId, setAssociationProjectId] = useState("");
    const chooseGroup = (key: string) => {
        setKeyword("");
        useCanvasUiStore.getState().removeSelectedProjectIds(selectedIds);
        const next = new URLSearchParams(searchParams);
        next.delete("mode");
        if (key === "all") next.delete("projectId");
        else next.set("projectId", key);
        navigate({ search: next.toString() }, { replace: true });
    };

    const mode = searchParams.get("mode");
    const agentMode = mode === "new" || mode === "recent" || mode === "choose";
    const handoffMode = mode === "handoff";
    const forwardedQuery = agentMode || handoffMode || searchParams.get("agent") === "1" ? `?${searchParams.toString()}` : "";
    const preloadProject = useCallback(() => {
        void loadCanvasProjectPage().catch(() => undefined);
    }, []);
    const enterProject = useCallback(
        (id: string) => {
            if (openingProjectIdRef.current) return;
            openingProjectIdRef.current = id;
            setOpeningProjectId(id);
            preloadProject();
            window.requestAnimationFrame(() => navigate(workspacePath(`/canvas/${id}${forwardedQuery}`), { state: canvasDraftNavigationState(id) }));
        },
        [forwardedQuery, navigate, preloadProject],
    );
    const runGroupAction = async (action: (valid: () => boolean) => Promise<void>) => {
        if (lock.current) return;
        const scope = getActiveUserScope();
        const valid = () => getActiveUserScope() === scope;
        lock.current = true;
        setSaving(true);
        try {
            await action(valid);
        } catch (e) {
            if (valid()) message.error(e instanceof Error ? e.message : "操作失败");
        } finally {
            lock.current = false;
            setSaving(false);
            refreshCanvasGroups(queryClient);
        }
    };
    const newGroup = () =>
        runGroupAction(async (valid) => {
            if (!groupName.trim()) return;
            const { project } = await createGroup(groupName);
            if (!valid()) return;
            setCreatingGroup(false);
            setGroupName("");
            chooseGroup(project.id);
            if (firstBoard) {
                const id = await createGroupBoard("画布 1", project.id);
                if (valid()) enterProject(id);
            }
        });
    const createAndEnter = (starterMode: CanvasStarterMode = "freeform") => {
        if (lock.current) return;
        trackSiteTrafficAction("new_canvas");
        if (activeGroup && starterMode === "freeform") {
            void runGroupAction(async (valid) => {
                const count = groups.find((item) => item.project.id === activeGroup.id)?.canvasCount ?? projects.length;
                const id = await createGroupBoard(`画布 ${count + 1}`, activeGroup.id);
                if (valid()) enterProject(id);
            });
            return;
        }
        const title = starterMode === "guided" ? "短剧画布" : "自由画布";
        const store = useCanvasStore.getState();
        const id = store.createDraftProject(`${title} ${projects.length + 1}`);
        if (starterMode !== "freeform") store.updateProject(id, { starterMode });
        enterProject(id);
    };
    const filteredProjects = useMemo(() => {
        if (userId) return projects;
        const query = keyword.trim().toLowerCase();
        const scoped = projects.filter((project) => projectFilter === "all" || (projectFilter === "independent" ? !project.projectId : project.projectId === projectFilter));
        const values = query ? scoped.filter((project) => project.title.toLowerCase().includes(query)) : [...scoped];
        values.sort((a, b) => (sort === "name" ? a.title.localeCompare(b.title, "zh-CN") : sort === "nodes" ? b.nodeCount - a.nodeCount : new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()));
        return values;
    }, [keyword, projectFilter, projects, sort, userId]);
    const projectNames = new Map(projectList.map(({ project }) => [project.id, project.name]));
    const visibleProjects = userId ? filteredProjects : filteredProjects.slice(0, loadedProjectCount);
    const hasRenderableProjects = visibleProjects.length > 0;
    const hasMore = userId ? libraryQuery.hasNextPage : visibleProjects.length < filteredProjects.length;
    const selectedProjects = projects.filter((project) => selectedIds.includes(project.id));
    const projectFilterLabel = projectFilter === "all" ? "全部画布" : projectFilter === "independent" ? "未归档" : projectNames.get(projectFilter) || "项目画布";
    const sortLabel = sort === "name" ? "按名称" : sort === "nodes" ? "按节点" : "最近更新";
    const projectFilterItems = [{ key: "all", label: "全部画布" }, { key: "independent", label: "未归档" }, ...projectList.map(({ project }) => ({ key: project.id, label: project.name }))];
    const sortItems = [
        { key: "updated", label: "最近更新", icon: <Clock3 className="size-3.5" /> },
        { key: "name", label: "按名称", icon: <ArrowDownAZ className="size-3.5" /> },
        { key: "nodes", label: "按节点数量", icon: <ListFilter className="size-3.5" /> },
    ];
    useEffect(() => {
        setLoadedProjectCount(50);
    }, [keyword, projectFilter, sort]);
    useEffect(() => {
        const node = loadMoreRef.current;
        if (!node || !hasMore) return;
        const observer = new IntersectionObserver(
            ([entry]) => {
                if (!entry?.isIntersecting) return;
                if (userId) {
                    if (!libraryQuery.isFetchingNextPage && !libraryQuery.isFetchNextPageError) void libraryQuery.fetchNextPage();
                } else setLoadedProjectCount((count) => Math.min(count + 50, filteredProjects.length));
            },
            { rootMargin: "600px" },
        );
        observer.observe(node);
        return () => observer.disconnect();
    }, [filteredProjects.length, visibleProjects.length, hasMore, userId, libraryQuery.fetchNextPage, libraryQuery.isFetchingNextPage, libraryQuery.isFetchNextPageError]);
    const associateSelected = (nextProjectId = associationProjectId) =>
        runGroupAction(async (valid) => {
            const ids = selectedProjects.map((p) => p.id);
            if (!ids.length || ids.length !== selectedIds.length) throw new Error("画布列表已变化，请重新选择");
            for (const id of ids) {
                const board = await loadCanvasProjectForEditing(id);
                if (!valid()) return;
                if (!board) throw new Error("画布已不存在，请刷新列表");
            }
            ids.forEach((id) => updateProject(id, { projectId: nextProjectId || undefined }));
            await flushCanvasStorePersistence();
            if (!valid()) return;
            await saveRemoteUserDataNow(ids);
            if (!valid()) return;
            message.success(nextProjectId ? "已加入项目" : "已移出项目，画布仍保留");
            useCanvasUiStore.getState().removeSelectedProjectIds(ids);
            setAssociationOpen(false);
        });
    const exportSelected = async () => {
        await exportProjects(async () => {
            const selected = [];
            for (const id of selectedIds) {
                const project = await loadCanvasProjectForEditing(id);
                if (!project) throw new Error("画布不存在，无法导出");
                selected.push(project);
            }
            return selected;
        }, `${brandName}画布-${selectedIds.length}个画布`);
    };
    const importCanvas = async (file?: File) => {
        if (!file || workspaceTeamId) return;
        const hideLoading = message.loading({ content: "正在解压并准备导入画布...", duration: 0 });
        try {
            const zip = await readZip(file);
            const projectFile = zip.get("projects.json");
            if (!projectFile) throw new Error("请选择包含 projects.json 的本地备份。站内包和完整包请使用「导入画布」");
            const data = JSON.parse(await projectFile.text()) as CanvasExportFile;
            if (!Array.isArray(data.projects)) throw new Error("projects.json 中缺少画布列表");
            for (const item of data.projects) {
                item.project = migrateCanvasNodeModel(item.project);
                if (!Array.isArray(item.files)) throw new Error(`画布「${item.project?.title || "未命名画布"}」的媒体清单无效`);
                const missing = item.files.find((entry) => !zip.get(entry.path));
                if (missing) throw new Error(`压缩包缺少媒体文件：${missing.path}`);
            }
            const remoteSyncEnabled = hasRemoteUserDataSyncSession();
            // 源画布所属项目可能属于其他账号或已被删除，项目素材关联会直接拒绝；不属于当前账号时按自由画布导入。
            const ownedProjectIds = !workspaceTeamId && remoteSyncEnabled && data.projects.some((item) => item.project?.projectId) ? new Set((await listProjects()).projects.map(({ project }) => project.id)) : new Set<string>();
            hideLoading();
            let remoteSyncWarning: unknown;

            for (const item of data.projects) {
                const domainProjectId = item.project.projectId && ownedProjectIds.has(item.project.projectId) ? item.project.projectId : undefined;
                const mediaImportId = nanoid();
                let importedProjectId = "";
                let remappedNodes: CanvasNodeData[] = [];
                let remappedConnections = item.project.connections || [];
                let remappedTimeline = item.project.timeline;

                try {
                    const storageKeyMap = await resolveMissingScreenArchiveFiles(item.project, item.files);
                    const concurrency = 4;
                    let fileIndex = 0;
                    const workers = new Array(Math.min(item.files.length, concurrency)).fill(null).map(async () => {
                        while (fileIndex < item.files.length) {
                            const current = fileIndex++;
                            const fileItem = item.files[current];
                            const blob = zip.get(fileItem.path)!;
                            const mime = fileItem.mimeType || blob.type || "image/png";
                            const typedBlob = blob.type ? blob : blob.slice(0, blob.size, mime);
                            const kind: "image" | "video" | "audio" | "file" = mime.startsWith("image/") ? "image" : mime.startsWith("video/") ? "video" : mime.startsWith("audio/") ? "audio" : "file";

                            try {
                                const resource = await uploadResourceFile(typedBlob, kind, { fileName: fileItem.path.split("/").pop() });
                                const newStorageKey = resourceStorageKey(resource.id);
                                const newUrl = resourceFileUrl(resource.id);
                                await primeResourceBlobCache(newStorageKey, typedBlob).catch(() => "");
                                storageKeyMap.set(fileItem.storageKey, { storageKey: newStorageKey, url: newUrl });
                            } catch (uploadErr) {
                                console.warn("上传资源到后端失败，降级保存本地", uploadErr);
                                // 原 ZIP 的 key 可能仍被源画布使用，离线副本也必须拥有独立存储身份。
                                const localKey = `${kind}:${getActiveUserScope()}:canvas-import:${mediaImportId}:${current}`;
                                const localUrl = await (kind === "image" ? setImageBlob(localKey, typedBlob) : setMediaBlob(localKey, typedBlob));
                                if (!localUrl) throw new Error(`媒体文件保存失败：${fileItem.path}`);
                                storageKeyMap.set(fileItem.storageKey, { storageKey: localKey, url: localUrl });
                            }
                        }
                    });
                    const uploads = await Promise.allSettled(workers);
                    const failedUpload = uploads.find((result) => result.status === "rejected");
                    if (failedUpload?.status === "rejected") throw failedUpload.reason;

                    const drawingEngineById = new Map((item.drawingDocuments || []).map((document) => [document.drawingId, document.engine || "tldraw"]));
                    const remapNodeMedia = (node: CanvasNodeData): CanvasNodeData => {
                        const remapped = remapImportedCanvasNode(node, storageKeyMap, item.project.creationScene);
                        return {
                            ...remapped,
                            metadata: {
                                ...remapped.metadata,
                                drawingEngine: node.type === "drawing" && node.metadata?.drawingId ? drawingEngineById.get(node.metadata.drawingId) || node.metadata.drawingEngine || "tldraw" : node.metadata?.drawingEngine,
                            },
                        };
                    };

                    remappedNodes = (item.project.nodes || []).map(remapNodeMedia);
                    if (item.project.creationScene) {
                        const graph = remapScreenResourceBindings(remappedNodes, remappedConnections, storageKeyMap);
                        remappedNodes = graph.nodes;
                        remappedConnections = graph.connections;
                    }
                    remappedTimeline = item.project.timeline
                        ? {
                              ...item.project.timeline,
                              clips: item.project.timeline.clips.map((clip) => {
                                  const directMedia = clip.directMedia;
                                  if (!directMedia?.storageKey) return clip;
                                  const mapped = storageKeyMap.get(directMedia.storageKey);
                                  return mapped
                                      ? {
                                            ...clip,
                                            // 旧素材不引用新资源，保留会被后端判为素材与资源不匹配；清空后由下方重新登记。
                                            directMedia: {
                                                ...directMedia,
                                                assetId: undefined,
                                                storageKey: mapped.storageKey,
                                                url: mapped.url,
                                                dataUrl: directMedia.dataUrl ? mapped.url : directMedia.dataUrl,
                                                content: directMedia.content ? mapped.url : directMedia.content,
                                            },
                                        }
                                      : clip;
                              }),
                          }
                        : undefined;
                    // 媒体可恢复后才创建画布；登记素材会触发远端同步，因此先持久化完整草稿。
                    importedProjectId = importProject({
                        ...item.project,
                        creationScene: remapImportedScreenScene(item.project.creationScene, storageKeyMap),
                        projectId: domainProjectId,
                        title: item.project.title || "导入画布",
                        nodes: [...remappedNodes],
                        connections: remappedConnections,
                    });
                    updateProject(importedProjectId, { timeline: remappedTimeline });
                    await Promise.all(
                        (item.drawingDocuments || []).map((document) => {
                            const previewFile = document.previewPath ? zip.get(document.previewPath) : undefined;
                            const preview = previewFile && !previewFile.type ? previewFile.slice(0, previewFile.size, "image/png") : previewFile;
                            const renderFile = document.generationRender?.path ? zip.get(document.generationRender.path) : undefined;
                            const renderBlob = renderFile && !renderFile.type ? renderFile.slice(0, renderFile.size, document.generationRender?.mimeType || "image/png") : renderFile;
                            const render =
                                renderBlob && document.generationRender
                                    ? ({
                                          blob: renderBlob,
                                          pageId: document.generationRender.pageId,
                                          width: document.generationRender.width,
                                          height: document.generationRender.height,
                                          mimeType: document.generationRender.mimeType,
                                          background: document.generationRender.background,
                                      } satisfies CanvasDrawingRenderDraft)
                                    : undefined;
                            const engine = document.engine || "tldraw";
                            return saveCanvasDrawing(
                                importedProjectId,
                                document.drawingId,
                                engine,
                                document.snapshot,
                                {
                                    version: 2,
                                    engine,
                                    snapshot: document.snapshot,
                                    revision: Math.max(0, document.revision - 1),
                                    updatedAt: document.updatedAt,
                                    shapeCount: document.shapeCount,
                                    pageCount: document.pageCount,
                                },
                                preview,
                                render,
                            );
                        }),
                    );
                    await flushCanvasStorePersistence();
                    const assetIdByStorageKey = new Map<string, string>();
                    for (let index = 0; index < remappedNodes.length; index += 1) {
                        const node = remappedNodes[index];
                        if (!isCanvasMediaNodeType(node) || !(node.metadata?.content || node.metadata?.storageKey)) continue;
                        const storageKey = node.metadata.storageKey || "";
                        let assetId = storageKey ? assetIdByStorageKey.get(storageKey) : undefined;
                        if (!assetId) {
                            const result = await ensureCanvasNodeAsset({ canvasId: importedProjectId, domainProjectId, node, source: "canvas-upload" });
                            assetId = result.assetId;
                            if (storageKey) assetIdByStorageKey.set(storageKey, assetId);
                        }
                        remappedNodes[index] = bindCanvasNodeAsset(node, assetId);
                    }
                    if (remappedTimeline) {
                        const clips: typeof remappedTimeline.clips = [];
                        for (const clip of remappedTimeline.clips) {
                            const media = clip.directMedia;
                            const content = media?.url || media?.dataUrl || media?.content || "";
                            if (!media || media.assetId || !media.storageKey || !content || media.kind === "text") {
                                clips.push(clip);
                                continue;
                            }
                            let assetId = assetIdByStorageKey.get(media.storageKey);
                            if (!assetId) {
                                const type = media.kind === "audio" ? CanvasNodeType.Audio : media.kind === "video" ? CanvasNodeType.Video : CanvasNodeType.Image;
                                const node: CanvasNodeData = {
                                    id: media.id,
                                    type,
                                    title: media.title,
                                    position: { x: 0, y: 0 },
                                    width: media.width || 320,
                                    height: media.height || (type === CanvasNodeType.Audio ? 120 : 240),
                                    metadata: { content, storageKey: media.storageKey, naturalWidth: media.width, naturalHeight: media.height, durationMs: media.durationMs, bytes: media.bytes, mimeType: media.mimeType },
                                };
                                const result = await ensureCanvasNodeAsset({ canvasId: importedProjectId, domainProjectId, node, source: "canvas-upload" });
                                assetId = result.assetId;
                                assetIdByStorageKey.set(media.storageKey, assetId);
                            }
                            clips.push({ ...clip, directMedia: { ...media, assetId } });
                        }
                        remappedTimeline = { ...remappedTimeline, clips };
                    }
                    updateProject(importedProjectId, { nodes: remappedNodes, connections: remappedConnections, timeline: remappedTimeline });

                    useSyncProgressStore.getState().setProjectProgress(importedProjectId, {
                        phase: "saving",
                        message: remoteSyncEnabled ? "正在保存画布结构" : "正在保存本地画布",
                    });
                    await flushCanvasStorePersistence();
                    if (remoteSyncEnabled) {
                        try {
                            await saveRemoteUserDataNow(importedProjectId);
                        } catch (syncError) {
                            remoteSyncWarning ||= syncError;
                            scheduleRemoteUserDataSync();
                            console.warn("导入画布云端同步失败，等待自动重试", syncError);
                        }
                    }
                } catch (error) {
                    if (!importedProjectId) throw error;
                    updateProject(importedProjectId, { nodes: remappedNodes, connections: remappedConnections, timeline: remappedTimeline });
                    await flushCanvasStorePersistence();
                    useSyncProgressStore.getState().setProjectProgress(importedProjectId, {
                        phase: "error",
                        message: error instanceof Error ? error.message : "画布导入未完成",
                    });
                    scheduleRemoteUserDataSync();
                    hideLoading();
                    message.warning(error instanceof Error ? `已保留本地导入草稿，后续保存未完成：${error.message}` : "已保留本地导入草稿，后续保存未完成");
                    enterProject(importedProjectId);
                    return;
                } finally {
                    if (importedProjectId && !remoteSyncEnabled) useSyncProgressStore.getState().setProjectProgress(importedProjectId, null);
                }
            }

            await flushCanvasStorePersistence();
            if (remoteSyncWarning) {
                message.warning(`已导入 ${data.projects.length} 个画布，云端同步未完成，将自动重试`);
            } else {
                message.success(remoteSyncEnabled ? `已导入 ${data.projects.length} 个画布并完成云端同步` : `已导入 ${data.projects.length} 个画布并保存到本地`);
            }
        } catch (error) {
            hideLoading();
            console.error("导入画布失败", error);
            message.error(error instanceof Error ? `导入失败：${error.message}` : "导入失败，请选择有效的画布压缩包");
        } finally {
            hideLoading();
            if (inputRef.current) inputRef.current.value = "";
        }
    };

    useEffect(() => {
        if (!hydrated || !sessionHydrated || (userId && !libraryQuery.isSuccess) || autoOpenRef.current || (mode !== "new" && mode !== "recent" && mode !== "handoff")) return;
        autoOpenRef.current = true;
        if (mode === "recent" && projects[0]?.id) {
            enterProject(projects[0].id);
            return;
        }
        const id = useCanvasStore.getState().createDraftProject(`自由画布 ${projects.length + 1}`);
        enterProject(id);
    }, [hydrated, message, mode, projects, sessionHydrated, userId, libraryQuery.isSuccess]);

    if (hydrated && !libraryQuery.isError && (mode === "new" || mode === "recent" || mode === "handoff")) return <main className="flex h-full items-center justify-center bg-background text-sm text-stone-500">正在打开画布...</main>;

    return (
        <WorkspacePage className="studio-collection-page">
            <div className="studio-band">
                <PageHeader
                    title="自由画布"
                    description={activeGroup ? `正在浏览「${activeGroup.name}」，新建画布将自动加入该项目。` : "按项目整理画布，也可以直接从一张空白画布开始。"}
                    meta={<span className="app-projects-header-meta">{totalProjects} 个</span>}
                    actions={
                        <div className="collection-header-actions">
                            {available && (
                                <Button icon={<FolderPlus />} onClick={() => setCreatingGroup(true)} disabled={saving}>
                                    新建项目
                                </Button>
                            )}
                            <Button type="primary" disabled={!hydrated || saving || (projectFilter !== "all" && projectFilter !== "independent" && projectQuery.isPending)} icon={<Plus />} onClick={() => createAndEnter()}>
                                {activeGroup ? "项目内新建画布" : "新建画布"}
                            </Button>
                            {shortDramaEnabled && !activeGroup ? (
                                <Button disabled={!hydrated} icon={<Clapperboard />} onClick={() => createAndEnter("guided")}>
                                    新建短剧画布
                                </Button>
                            ) : null}
                            {workspaceTeamId ? (
                                <Button disabled={!hydrated || !canTransfer} title={transferHint} icon={<FileUp />} onClick={() => useCanvasTransferStore.getState().openImport({})}>
                                    导入
                                </Button>
                            ) : (
                                <Dropdown
                                    trigger={["click"]}
                                    menu={{
                                        items: [
                                            { key: "transfer", label: "导入画布", onClick: () => useCanvasTransferStore.getState().openImport({}) },
                                            { key: "backup", label: "恢复本地备份（含异形屏和 3D）", onClick: () => inputRef.current?.click() },
                                        ],
                                    }}
                                >
                                    <Button disabled={!hydrated} icon={<FileUp />}>
                                        导入
                                    </Button>
                                </Dropdown>
                            )}
                        </div>
                    }
                />

                {available && (
                    <nav className="canvas-groups" aria-label="画布项目">
                        <button type="button" aria-pressed={projectFilter === "all"} onClick={() => chooseGroup("all")}>
                            全部画布
                        </button>
                        <button type="button" aria-pressed={projectFilter === "independent"} onClick={() => chooseGroup("independent")}>
                            未归档
                        </button>
                        {groups.map(({ project, canvasCount }) => (
                            <button key={project.id} type="button" aria-pressed={projectFilter === project.id} onClick={() => chooseGroup(project.id)} title={project.name}>
                                <Folder size={16} />
                                <span>{project.name}</span>
                                <small>{canvasCount}</small>
                            </button>
                        ))}
                        {projectQuery.isError && (
                            <button type="button" onClick={() => void projectQuery.refetch()}>
                                重新加载项目
                            </button>
                        )}
                    </nav>
                )}
                <CollectionToolbar
                    label="画布浏览工具"
                    active={Boolean(keyword || projectFilter !== "all" || sort !== "updated")}
                    onReset={() => {
                        setKeyword("");
                        chooseGroup("all");
                        setSort("updated");
                    }}
                    trailing={
                        <Button type="text" icon={<History />} onClick={() => setHistoryOpen(true)}>
                            创作历史
                        </Button>
                    }
                >
                    <ListSearchInput value={keyword} placeholder="搜索画布" aria-label="搜索画布" onValueChange={setKeyword} />
                    {available && projectList.some(({ project }) => project.type !== "canvas") && (
                        <Dropdown trigger={["click"]} placement="bottomLeft" menu={{ items: projectFilterItems, selectedKeys: [projectFilter], onClick: ({ key }) => chooseGroup(String(key)) }}>
                            <Button icon={<SlidersHorizontal />} aria-label="按所属项目筛选">
                                {projectFilterLabel}
                            </Button>
                        </Dropdown>
                    )}
                    <Dropdown trigger={["click"]} placement="bottomLeft" menu={{ items: sortItems, selectedKeys: [sort], onClick: ({ key }) => setSort(key as typeof sort) }}>
                        <Button icon={sort === "updated" ? <Clock3 /> : sort === "name" ? <ArrowDownAZ /> : <ListFilter />} aria-label="画布排序">
                            {sortLabel}
                        </Button>
                    </Dropdown>
                </CollectionToolbar>
            </div>

            <div className="collection-content">
                {selectedIds.length ? (
                    <div className="collection-selection-bar">
                        <strong className="mr-auto font-medium">已选 {selectedIds.length} 个画布</strong>
                        {available && (
                            <Button
                                size="small"
                                disabled={!hydrated || projectQuery.isLoading || saving}
                                onClick={() => {
                                    setAssociationProjectId(selectedProjects[0]?.projectId || groups[0]?.project.id || "");
                                    setAssociationOpen(true);
                                }}
                            >
                                加入项目
                            </Button>
                        )}
                        {selectedProjects.some((project) => project.projectId) ? (
                            <Button
                                size="small"
                                disabled={!hydrated || saving}
                                onClick={() => {
                                    setAssociationProjectId("");
                                    void associateSelected("");
                                }}
                            >
                                移出项目
                            </Button>
                        ) : null}
                        <Button size="small" disabled={!hydrated || !canTransfer} title={transferHint} loading={exporting} icon={<Download className="size-3.5" />} onClick={() => void exportSelected()}>
                            导出
                        </Button>
                        <Button size="small" danger disabled={!hydrated} onClick={() => setDeleteIds(selectedIds)}>
                            删除
                        </Button>
                    </div>
                ) : null}

                {userId && libraryQuery.isError && !hasRenderableProjects ? (
                    <WorkspaceErrorState compact title="画布列表读取失败" description={libraryQuery.error instanceof Error ? libraryQuery.error.message : "请检查网络后重试。"} actionLabel="重试" onRetry={() => void libraryQuery.refetch()} />
                ) : !hydrated || (userId && libraryQuery.isPending && !hasRenderableProjects) ? (
                    <WorkspaceLoadingState label="正在恢复画布" detail="读取本地缓存与账号同步状态" />
                ) : visibleProjects.length ? (
                    <>
                        <CollectionGrid className={`canvas-collection-grid${libraryQuery.isFetching && !libraryQuery.isPlaceholderData ? " is-stale" : ""}`}>
                            {visibleProjects.map((project) => (
                                <CanvasFolderCard
                                    key={project.id}
                                    project={project}
                                    projectName={project.projectId ? projectNames.get(project.projectId) || "未同步项目" : undefined}
                                    onClick={() => enterProject(project.id)}
                                    onPrefetch={preloadProject}
                                    opening={openingProjectId === project.id}
                                />
                            ))}
                        </CollectionGrid>
                        {libraryQuery.isError ? (
                            <p role="status" className="mt-3 text-center text-xs text-foreground/55">
                                {libraryQuery.error instanceof Error ? libraryQuery.error.message : "正在显示上次缓存的画布列表"}
                            </p>
                        ) : null}
                    </>
                ) : activeGroup && !keyword ? (
                    <WorkspaceState
                        icon="canvas"
                        title="这个项目还没有画布"
                        description="在这里新建画布，或从全部画布中勾选已有画布加入项目。"
                        action={
                            <Button type="primary" disabled={saving} onClick={() => createAndEnter()}>
                                新建第一张画布
                            </Button>
                        }
                    />
                ) : keyword || projectFilter !== "all" ? (
                    <WorkspaceNoResultsState
                        icon="canvas"
                        query={keyword}
                        onClear={() => {
                            setKeyword("");
                            chooseGroup("all");
                        }}
                    />
                ) : (
                    <WorkspaceState
                        icon="canvas"
                        title="让第一个想法落在画布上"
                        description="图片、分镜和灵感，都可以在这里自由组织。"
                        action={
                            <Button type="primary" icon={<Plus />} disabled={!hydrated} title={hydrated ? undefined : "正在恢复本地画布，完成后可新建"} onClick={() => createAndEnter()}>
                                新建画布
                            </Button>
                        }
                    />
                )}
                {/* 无限滚动哨兵：只在加载中显示安静的 spinner、失败时给重试；全部加载后不再输出总数文案。 */}
                {hydrated && visibleProjects.length && (hasMore || libraryQuery.isFetchNextPageError) ? (
                    <div ref={loadMoreRef} className="library-load-more" aria-live="polite" aria-busy={libraryQuery.isFetchingNextPage}>
                        {libraryQuery.isFetchNextPageError ? (
                            <Button onClick={() => void libraryQuery.fetchNextPage()}>加载失败，重试</Button>
                        ) : libraryQuery.isFetchingNextPage ? (
                            <LoaderCircle className="size-4 animate-spin" role="img" aria-label="正在加载更多画布" />
                        ) : null}
                    </div>
                ) : null}
            </div>

            <input ref={inputRef} type="file" accept="application/zip,.zip" className="hidden" onChange={(event) => void importCanvas(event.target.files?.[0])} />
            <Modal
                title="新建画布项目"
                open={creatingGroup}
                okText="创建项目"
                cancelText="取消"
                confirmLoading={saving}
                okButtonProps={{ disabled: !groupName.trim() }}
                onOk={newGroup}
                onCancel={() => {
                    if (!saving) setCreatingGroup(false);
                }}
            >
                <Input
                    autoFocus
                    aria-label="项目名称"
                    placeholder="例如：春熙路大屏创意"
                    maxLength={80}
                    value={groupName}
                    onChange={(e) => setGroupName(e.target.value)}
                    onPressEnter={(e) => {
                        if (!e.nativeEvent.isComposing) void newGroup();
                    }}
                />
                <label className="mt-4 flex items-center gap-2">
                    <input type="checkbox" checked={firstBoard} onChange={(e) => setFirstBoard(e.target.checked)} />
                    同时创建并打开第一张画布
                </label>
            </Modal>
            <Modal
                title="加入项目"
                open={associationOpen}
                okText="保存关联"
                cancelText="取消"
                okButtonProps={{ disabled: !associationProjectId, loading: projectQuery.isFetching || saving }}
                onCancel={() => setAssociationOpen(false)}
                onOk={() => void associateSelected()}
            >
                <p className="mb-3 text-sm text-foreground/60">选中的画布会保留原有节点和本地媒体，只增加项目关联。</p>
                <Select className="w-full" value={associationProjectId || undefined} placeholder="选择项目" options={projectList.map((item) => ({ label: item.project.name, value: item.project.id }))} onChange={setAssociationProjectId} />
            </Modal>
            <CanvasHistoryDrawer open={historyOpen} onClose={() => setHistoryOpen(false)} />
            {deleteDialogOpen ? (
                <Suspense fallback={null}>
                    <CanvasDeleteProjectsDialog />
                </Suspense>
            ) : null}
        </WorkspacePage>
    );
}
