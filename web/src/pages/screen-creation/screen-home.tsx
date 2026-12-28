import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { onlineManager, useInfiniteQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { App, Button, Input, Modal, Radio } from "antd";
import { ArrowRight, Clock3, Download, Images, Layers3, FilePlus2, Plus, ScanLine, Trash2 } from "lucide-react";
import { useNavigate, useSearchParams } from "react-router";
import { nanoid } from "nanoid";
import { PageHeader, WorkspacePage } from "@/components/layout/workspace-page";
import { WorkspaceErrorState, WorkspaceLoadingState, WorkspaceNoResultsState } from "@/components/layout/workspace-state";
import { ListSearchInput } from "@/components/ui/base/list-search-input";
import { captureUserSession, getActiveUserScope } from "@/lib/user-scope";
import { exportCanvasProjects } from "@/lib/canvas/canvas-export";
import { screenProjectSteps } from "@/lib/canvas/irregular-screen-workflow";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { deleteCanvasProjectsWithRemoteSync, hasUnsyncedCanvasChanges, loadCanvasProjectForEditing, saveRemoteUserDataNow } from "@/services/user-data-sync";
import type { CanvasLibrarySummary, listRemoteCanvasProjectsPage } from "@/services/api/user-data";
import { isIrregularScreenScene } from "@/lib/canvas/irregular-screen-domain";
import { createScreenProject } from "./screen-project-storage";
import { screenHomeProjects, type ScreenHomeProject } from "./screen-project-library";
import { screenCreationScenesQueryOptions, useScreenCreationScenes } from "./use-screen-creation-scenes";
import { ScreenCreationPreviewImage } from "./screen-creation-preview-image";
import { prepareScreenProjectExample } from "./screen-project-example";
import "./screen-home.css";

type CanvasLibraryPage = Awaited<ReturnType<typeof listRemoteCanvasProjectsPage>>;

const stepLabel = (project: ScreenHomeProject) => (project.screen?.agentMode ? "Agent 对话" : project.screen?.step ? `第 ${project.screen.step} 步 · ${screenProjectSteps[project.screen.step - 1]}` : "历史项目");
function compareRecentProjectIds(left: string, right: string) {
    // UTF-8 的字节顺序与 Unicode 码点顺序一致，保持与服务端分页顺序相同。
    for (let i = 0; i < Math.min(left.length, right.length); i++) {
        const difference = left.codePointAt(i)! - right.codePointAt(i)!;
        if (difference !== 0) return difference;
    }
    return left.length - right.length;
}

function dateLabel(value?: string) {
    if (!value || !Number.isFinite(Date.parse(value))) return "";
    return new Date(value).toLocaleString("zh-CN", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
function Cover({ storageKey }: { storageKey?: string }) {
    const empty = <ScanLine size={26} aria-hidden />;
    return <span className="screen-home-cover">{storageKey ? <ScreenCreationPreviewImage src="" storageKey={storageKey} variant="thumbnail" alt="" fallback={empty} /> : empty}</span>;
}

function ProjectExportButton({ id, local }: { id: string; local: boolean }) {
    const { message } = App.useApp();
    const inFlight = useRef(false);
    const [exporting, setExporting] = useState(false);
    async function download() {
        if (inFlight.current) return;
        inFlight.current = true;
        setExporting(true);
        try {
            const { signal } = captureUserSession();
            const project = local ? useCanvasStore.getState().openProject(id) : await loadCanvasProjectForEditing(id);
            signal.throwIfAborted();
            if (!project) throw new Error("找不到要导出的异形屏项目");
            await exportCanvasProjects([project], project.title + "-项目", { signal });
        } catch (error) {
            message.error(error instanceof Error ? error.message : "项目导出失败");
        } finally {
            inFlight.current = false;
            setExporting(false);
        }
    }
    return (
        <Button type="text" icon={<Download size={14} />} disabled={exporting} loading={exporting} onClick={download}>
            导出项目 ZIP
        </Button>
    );
}

function NewScreenProject({ close, openProject }: { close: () => void; openProject: (id: string) => void }) {
    const [agent, setAgent] = useState(false);
    const [name, setName] = useState(""),
        [example, setExample] = useState(false),
        [busy, setBusy] = useState(false),
        [error, setError] = useState("");
    const operation = useRef(nanoid()),
        created = useRef(""),
        submitting = useRef(false),
        alive = useRef(false);
    useEffect(() => {
        alive.current = true;
        return () => {
            alive.current = false;
        };
    }, []);
    async function create() {
        if (submitting.current || !name.trim()) return;
        submitting.current = true;
        setBusy(true);
        setError("");
        const scope = getActiveUserScope();
        try {
            if (!created.current) {
                const draft = example ? await prepareScreenProjectExample(operation.current) : undefined;
                if (!alive.current || getActiveUserScope() !== scope) return;
                created.current = createScreenProject(name, draft, agent);
            }
            await saveRemoteUserDataNow(created.current);
            if (alive.current && getActiveUserScope() === scope) openProject(created.current);
        } catch (failure) {
            if (alive.current && getActiveUserScope() === scope) setError(failure instanceof Error ? failure.message : "保存项目失败，请重试");
        } finally {
            submitting.current = false;
            if (alive.current) setBusy(false);
        }
    }
    const locked = busy || Boolean(created.current);
    return (
        <Modal
            open
            centered
            title="新建异形屏创作"
            width={600}
            className="screen-project-dialog"
            okText={created.current ? "重试保存" : "创建并开始"}
            cancelText="取消"
            onOk={() => void create()}
            onCancel={close}
            closable={!busy}
            keyboard={!busy}
            mask={{ closable: !busy }}
            confirmLoading={busy}
            cancelButtonProps={{ disabled: busy }}
            okButtonProps={{ disabled: !name.trim() }}
        >
            <div className="screen-home-new">
                <div>
                    <label htmlFor="screen-project-name">项目名称</label>
                    <Input
                        id="screen-project-name"
                        autoFocus
                        size="large"
                        maxLength={80}
                        value={name}
                        disabled={locked}
                        onChange={(e) => setName(e.target.value)}
                        onPressEnter={(e) => {
                            if (!e.nativeEvent.isComposing) void create();
                        }}
                        placeholder="例如，商场中庭转角屏"
                    />
                </div>
                <fieldset>
                    <legend>创作方式</legend>
                    <Radio.Group aria-label="创作方式" className="screen-mode-options" value={agent} onChange={(e) => setAgent(e.target.value)} disabled={locked}>
                        <Radio value={false}>
                            <svg className="screen-mode-art" viewBox="0 0 260 116" aria-hidden="true">
                                <g stroke="currentColor" fill="none" strokeLinejoin="round">
                                    <path d="M23 36 130 8 237 36V99L130 83 23 99Z M130 8V83" strokeWidth="1.6" />
                                    <path opacity=".5" d="M23 52 130 27 237 52M23 68 130 46 237 68M23 84 130 65 237 84 M50 29V95M77 22V91M104 15V87M156 15V87M183 22V91M210 29V95" />
                                    <path strokeDasharray="3 3" d="M9 40 23 36V24M251 40 237 36V24M9 101 23 99V110M251 101 237 99V110" />
                                </g>
                            </svg>
                            <strong>分步创作</strong>
                            <small>逐步设置屏幕结构、风格和画面</small>
                        </Radio>
                        <Radio value={true}>
                            <img className="screen-mode-art" src={new URL("./screen-example/whale.webp", import.meta.url).href} alt="" />
                            <strong>Agent 对话</strong>
                            <small>上传线稿或蒙版，和 AI 对话生成</small>
                        </Radio>
                    </Radio.Group>
                </fieldset>
                <fieldset>
                    <legend>起始素材</legend>
                    <Radio.Group aria-label="起始素材" className="screen-start-options" value={example} onChange={(e) => setExample(e.target.value)} disabled={locked}>
                        <Radio value={false}>
                            <FilePlus2 size={18} aria-hidden />
                            空白项目
                        </Radio>
                        <Radio value={true}>
                            <img src={new URL("./screen-example/music-box-subject.jpg", import.meta.url).href} alt="" />
                            八音盒示例
                        </Radio>
                    </Radio.Group>
                    <p aria-live="polite">{example ? "已包含结构图、显示范围、双人木雕参考图和场景设定。" : "进入项目后上传自己的屏幕结构图和参考素材。"}</p>
                </fieldset>
                {error && (
                    <p role="alert" className="screen-home-error">
                        {error}
                    </p>
                )}
            </div>
        </Modal>
    );
}

export function ScreenHome() {
    const navigate = useNavigate(),
        [params, setParams] = useSearchParams();
    const [search, setSearch] = useState(""),
        [term, setTerm] = useState("");
    const { message } = App.useApp();
    const queryClient = useQueryClient();
    const [projectToDelete, setProjectToDelete] = useState<ScreenHomeProject | null>(null);
    const [deleting, setDeleting] = useState(false);
    const deleteInFlight = useRef(false);
    const library = useScreenCreationScenes();
    const online = useSyncExternalStore(onlineManager.subscribe, () => onlineManager.isOnline());
    useEffect(() => {
        const timer = window.setTimeout(() => setTerm(search.trim()), 220);
        return () => window.clearTimeout(timer);
    }, [search]);
    const filtered = useInfiniteQuery({ ...screenCreationScenesQueryOptions(library.userId, term), enabled: Boolean(term && library.userId && library.ready) });
    const query = term ? filtered : library.query;
    const searchPages = term ? filtered.data?.pages : undefined;
    const { listed, searched, recentProjects } = useMemo(() => {
        const recent = library.recentQuery.data?.projects;
        const matches = searchPages?.flatMap((p) => p.projects);
        const local = library.projects.filter((p) => isIrregularScreenScene(p.creationScene));
        const unsynced = local.filter(hasUnsyncedCanvasChanges);
        const localIds = new Set(local.map((p) => p.id));
        const dirtyIds = new Set(unsynced.map((p) => p.id));
        const offline = !library.userId || !online;
        const useCache = offline || library.query.isError || library.recentQuery.isError || filtered.isError;
        const catalog = screenHomeProjects(useCache ? local : unsynced, [...(library.remoteScenes ?? []), ...(recent ?? []), ...(matches ?? [])]);
        // A successful query owns its membership. Other queries may supply a newer summary for the same project.
        function forQuery(source: CanvasLibrarySummary[] | undefined, failed: boolean) {
            const ids = new Set(source?.map((p) => p.id));
            const useCachedDocuments = offline || failed;
            return catalog.filter((p) => ids.has(p.id) || (useCachedDocuments && localIds.has(p.id)) || (p.fromLocal && dirtyIds.has(p.id)));
        }
        return { listed: forQuery(library.remoteScenes, library.query.isError), searched: forQuery(matches, filtered.isError), recentProjects: forQuery(recent, library.recentQuery.isError) };
    }, [library.userId, library.projects, library.remoteScenes, library.query.isError, library.recentQuery.data, library.recentQuery.isError, searchPages, filtered.isError, online]);
    const needle = term.toLocaleLowerCase();
    const rows = term ? searched.filter((p) => p.title.toLocaleLowerCase().includes(needle)) : listed;
    const recent = useMemo(() => {
        return recentProjects
            .flatMap((project) => (project.screen?.recentVersions ?? []).map((version) => ({ project, version })))
            .sort((a, b) => (Date.parse(b.version.createdAt ?? "") || 0) - (Date.parse(a.version.createdAt ?? "") || 0) || compareRecentProjectIds(a.project.id, b.project.id) || b.version.number - a.version.number)
            .slice(0, 3);
    }, [recentProjects]);
    const last = listed[0],
        newProject = () => setParams({ new: "1" });
    const openProject = (id: string) => navigate(`/screen-creation/${encodeURIComponent(id)}`);
    const review = (id: string, taskId?: string) => navigate(`/screen-creation/${encodeURIComponent(id)}?review=1${taskId ? "&version=" + encodeURIComponent(taskId) : ""}`);
    const waiting = !library.ready || (Boolean(library.userId) && library.query.isPending && !listed.length);

    async function deleteProject() {
        if (!projectToDelete || deleteInFlight.current) return;
        const { id } = projectToDelete;
        deleteInFlight.current = true;
        setDeleting(true);
        try {
            const { signal } = captureUserSession();
            await deleteCanvasProjectsWithRemoteSync([id]);
            if (signal.aborted) return;

            const queries = { queryKey: ["canvas-library", library.userId, "irregular-screen"] };
            // A list response started before deletion can still carry the old project.
            await queryClient.cancelQueries(queries);
            const withoutProject = (page: CanvasLibraryPage) => {
                const projects = page.projects.filter((p) => p.id !== id);
                return projects.length === page.projects.length ? page : { ...page, projects };
            };
            queryClient.setQueriesData<CanvasLibraryPage | InfiniteData<CanvasLibraryPage>>(queries, (data) => {
                if (!data) return data;
                return "pages" in data ? { ...data, pages: data.pages.map(withoutProject) } : withoutProject(data);
            });
            void queryClient.invalidateQueries(queries);
            setProjectToDelete(null);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "删除异形屏作品失败，请重试");
        } finally {
            deleteInFlight.current = false;
            setDeleting(false);
        }
    }

    return (
        <WorkspacePage>
            <div className="screen-home">
                <PageHeader
                    title="异形屏创作"
                    actions={
                        <Button type="primary" icon={<Plus size={16} />} onClick={newProject} disabled={!library.ready}>
                            新建创作
                        </Button>
                    }
                />
                {library.syncFailed ? (
                    <WorkspaceErrorState title="账号同步尚未就绪" onRetry={() => window.location.reload()} />
                ) : waiting ? (
                    <WorkspaceLoadingState label="正在读取异形屏项目" />
                ) : (
                    <>
                        {last && (
                            <div className="screen-home-highlights">
                                <section className="screen-home-last">
                                    <Cover storageKey={last.screen?.coverKey} />
                                    <div>
                                        <p className="screen-home-kicker">
                                            <Clock3 size={15} />
                                            上次编辑
                                        </p>
                                        <h2>{last.title}</h2>
                                        <p>{stepLabel(last)}</p>
                                        <Button type="primary" onClick={() => openProject(last.id)}>
                                            继续制作
                                            <ArrowRight size={14} />
                                        </Button>
                                    </div>
                                </section>
                                <section className="screen-home-recent">
                                    <h2>
                                        <Images size={16} />
                                        最近出图
                                    </h2>
                                    {library.recentQuery.isError && <WorkspaceErrorState compact title="最近出图读取失败" onRetry={() => void library.recentQuery.refetch()} />}
                                    {recent.length ? (
                                        <div className="screen-home-film">
                                            {recent.map(({ project, version }) => (
                                                <button key={project.id + ":" + version.taskId} onClick={() => review(project.id, version.taskId)} aria-label={`查看 ${project.title} V${String(version.number).padStart(2, "0")}`}>
                                                    <Cover storageKey={version.storageKey} />
                                                    <b>V{String(version.number).padStart(2, "0")}</b>
                                                    <span>{project.title}</span>
                                                </button>
                                            ))}
                                        </div>
                                    ) : library.userId && library.recentQuery.isPending ? (
                                        <WorkspaceLoadingState label="正在读取最近出图" />
                                    ) : (
                                        !library.recentQuery.isError && <p>完成首次生成后，可在这里回看成图。</p>
                                    )}
                                </section>
                            </div>
                        )}
                        <section className="screen-home-library" aria-labelledby="screen-home-library-title">
                            <div className="screen-home-toolbar">
                                <h2 id="screen-home-library-title">我的创作</h2>
                                <ListSearchInput aria-label="搜索异形屏项目" value={search} onValueChange={setSearch} placeholder="搜索项目名称" />
                            </div>
                            {query.isError && <WorkspaceErrorState compact title="项目列表读取失败" description={query.error instanceof Error ? query.error.message : undefined} onRetry={() => void query.refetch()} />}
                            {rows.map((project) => (
                                <article key={project.id} aria-label={project.title} className="screen-home-row">
                                    <button className="screen-home-project" onClick={() => openProject(project.id)}>
                                        <Cover storageKey={project.screen?.coverKey} />
                                        <span>
                                            <strong>{project.title}</strong>
                                            <small>{stepLabel(project)}</small>
                                        </span>
                                    </button>
                                    <span className="screen-home-updated">{dateLabel(project.updatedAt)}</span>
                                    <div className="screen-home-actions">
                                        <ProjectExportButton id={project.id} local={!library.userId} />
                                        <Button type="text" icon={<Layers3 size={14} />} onClick={() => review(project.id)} disabled={project.screen?.versionCount === 0}>
                                            {project.screen ? `${project.screen.versionCount} 个版本` : "生成历史"}
                                        </Button>
                                        <Button onClick={() => openProject(project.id)}>
                                            继续制作
                                            <ArrowRight size={13} />
                                        </Button>
                                        <Button danger type="text" icon={<Trash2 size={14} />} onClick={() => setProjectToDelete(project)}>
                                            删除
                                        </Button>
                                    </div>
                                </article>
                            ))}
                            {!rows.length &&
                                !query.isError &&
                                (query.isFetching ? (
                                    <WorkspaceLoadingState label="正在加载项目" />
                                ) : term ? (
                                    <WorkspaceNoResultsState compact query={term} onClear={() => setSearch("")} />
                                ) : (
                                    <div className="screen-home-empty">
                                        <ScanLine size={30} />
                                        <h3>还没有异形屏项目</h3>
                                        <p>新建创作后，可以从这里继续制作或查看生成版本。</p>
                                        <Button onClick={newProject}>新建创作</Button>
                                    </div>
                                ))}
                            {query.hasNextPage && (
                                <Button block onClick={() => void query.fetchNextPage()} loading={query.isFetchingNextPage}>
                                    加载更多项目
                                </Button>
                            )}
                        </section>
                    </>
                )}
                {params.get("new") === "1" && library.ready && <NewScreenProject close={() => setParams({}, { replace: true })} openProject={openProject} />}
                <Modal
                    title="删除异形屏作品"
                    open={Boolean(projectToDelete)}
                    centered
                    okText="删除"
                    cancelText="取消"
                    okButtonProps={{ danger: true, loading: deleting, disabled: deleting }}
                    cancelButtonProps={{ disabled: deleting }}
                    closable={!deleting}
                    keyboard={!deleting}
                    mask={{ closable: !deleting }}
                    onCancel={() => {
                        if (!deleteInFlight.current) setProjectToDelete(null);
                    }}
                    onOk={() => void deleteProject()}
                >
                    <p>确定删除「{projectToDelete?.title}」？此作品的草稿和生成版本将从异形屏创作中移除。</p>
                </Modal>
            </div>
        </WorkspacePage>
    );
}
