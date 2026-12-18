import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { App, Dropdown, Input, Modal } from "antd";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { trackSiteTrafficAction } from "@/services/site-traffic";
import { useNavigate } from "react-router";
import { ChevronDown, FolderOpen, Layers, LoaderCircle, Pencil, Plus, X } from "lucide-react";
import { useCanvasStore, canvasDraftNavigationState } from "@/stores/canvas/use-canvas-store";
import { useActiveTheme } from "@/stores/canvas/use-canvas-theme-store";
import { canvasThemes } from "@/lib/canvas-theme";
import { workspacePath } from "@/lib/workspace-routes";
import { getActiveUserScope } from "@/lib/user-scope";
import { listRemoteCanvasProjectsPage } from "@/services/api/user-data";
import { loadCanvasProjectForEditing, prepareCanvasForCloudAction } from "@/services/user-data-sync";
import { createGroupBoard, refreshCanvasGroups, useCanvasGroups } from "./canvas-groups";
import "./canvas-board-tabs.css";

type Board = { id: string; title: string };
type Props = { current: Board; groupId: string; groupName?: string; persist: () => Promise<void>; onNew: React.RefObject<(() => void) | null> };
async function listBoards(groupId: string, signal: AbortSignal) {
    const boards: Board[] = [];
    for (let page = 1; ; page++) {
        const result = await listRemoteCanvasProjectsPage({ projectId: groupId || "independent", page, pageSize: 40, signal });
        for (const { id, title } of result.projects) boards.push({ id, title });
        if (!result.hasMore || !result.projects.length) return boards;
    }
}
function readIds(key: string): string[] {
    try {
        const parsed: unknown = JSON.parse(window.sessionStorage.getItem(key) ?? "null");
        return Array.isArray(parsed) ? parsed.filter((id) => typeof id === "string") : [];
    } catch {
        return [];
    }
}
function remember(key: string, ids: string[]) {
    try {
        window.sessionStorage.setItem(key, JSON.stringify(ids));
    } catch {
        /* 会话存储受限时仍可使用当前画布 */
    }
}
export function CanvasBoardTabs({ current, groupId, groupName, persist, onNew }: Props) {
    const scope = getActiveUserScope();
    const { groups } = useCanvasGroups();
    const client = useQueryClient();
    const navigate = useNavigate();
    const { message } = App.useApp();
    const theme = canvasThemes[useActiveTheme()];
    const storageKey = `canvas-tabs:${scope}:${groupId || "independent"}`;
    const [openIds, setIds] = useState(() => readIds(storageKey));
    const [closed, setClosed] = useState(() => readIds(storageKey + ":closed").filter((id) => id !== current.id));
    const [rename, setRename] = useState<Board>();
    const [busy, setBusy] = useState(false);
    const lock = useRef(false);
    const active = useRef<HTMLButtonElement>(null);
    const mounted = useRef(false);
    const query = useQuery({ queryKey: ["canvas-siblings", scope, groupId], queryFn: ({ signal }) => listBoards(groupId, signal), staleTime: 15000 });
    const boards = new Map((query.data ?? []).map((b) => [b.id, b]));
    boards.set(current.id, current);
    const visible = new Set([...openIds, ...(groupId ? boards.keys() : []), current.id]);
    const tabs = [...visible].flatMap((id) => {
        const item = boards.get(id);
        return item && (id === current.id || !closed.includes(id)) ? [item] : [];
    });
    const currentIndex = tabs.findIndex((tab) => tab.id === current.id);
    const library = workspacePath("/canvas" + (groupId ? `?projectId=${encodeURIComponent(groupId)}` : ""));
    useLayoutEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);
    useEffect(() => {
        active.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }, [currentIndex]);
    useEffect(() => {
        if (!query.data || closed.includes(current.id)) return;
        remember(storageKey + ":last", [current.id]);
        remember(
            storageKey,
            tabs.map((t) => t.id),
        );
        remember(
            storageKey + ":closed",
            closed.filter((id) => boards.has(id)),
        );
    }, [query.data, current.id, storageKey, closed]);
    const valid = () => mounted.current && scope === getActiveUserScope();
    const run = async (fn: () => Promise<void>, save = true) => {
        if (lock.current) return;
        lock.current = true;
        setBusy(true);
        try {
            if (save) {
                await persist();
                if (!valid()) return;
                const store = useCanvasStore.getState();
                // 无内容的独立草稿不自动落库，除非用户已写下待发送的 Agent 指令。
                let hasPrompt = false;
                try {
                    hasPrompt = !!window.sessionStorage.getItem(`canvas-start:${scope}:${current.id}`)?.trim();
                } catch {
                    /* 无会话存储 */
                }
                if (!store.getDraftProject(current.id) || hasPrompt) {
                    await prepareCanvasForCloudAction(current.id);
                    if (!store.openProject(current.id)?.revision) throw Error("保存尚未确认，请检查同步状态后再切换");
                }
                if (!valid()) return;
            }
            await fn();
        } catch (err) {
            if (valid()) message.error(err instanceof Error ? err.message : "保存未完成，已留在当前画布");
        } finally {
            lock.current = false;
            if (valid()) setBusy(false);
        }
    };
    const go = (id: string) => {
        if (valid()) navigate(workspacePath(`/canvas/${encodeURIComponent(id)}`), { state: canvasDraftNavigationState(id) });
    };
    const create = () =>
        void run(async () => {
            trackSiteTrafficAction("new_canvas");
            let n = boards.size + 1;
            const used = new Set([...boards.values()].map((x) => x.title));
            while (used.has(`画布 ${n}`)) n++;
            const id = await createGroupBoard(`画布 ${n}`, groupId || undefined);
            refreshCanvasGroups(client);
            go(id);
        });
    useEffect(() => {
        onNew.current = create;
        return () => {
            onNew.current = null;
        };
    });
    const close = (id: string) => {
        const left = tabs.filter((tab) => tab.id !== id).map((tab) => tab.id);
        const markClosed = () => {
            const next = [...new Set([...closed, id])];
            remember(storageKey, left);
            remember(storageKey + ":closed", next);
            setIds(left);
            setClosed(next);
        };
        if (id !== current.id) {
            markClosed();
            return;
        }
        void run(async () => {
            markClosed();
            const next = left[Math.min(currentIndex, left.length - 1)];
            if (next) go(next);
            else navigate(library);
        });
    };
    const switchGroup = (id: string) =>
        void run(async () => {
            if (id === groupId) {
                navigate(library);
                return;
            }
            const list = await client.fetchQuery({ queryKey: ["canvas-siblings", scope, id], queryFn: ({ signal }) => listBoards(id, signal) });
            if (!valid()) return;
            if (list.length) {
                const last = readIds(`canvas-tabs:${scope}:${id || "independent"}:last`)[0];
                go(list.find((item) => item.id === last)?.id ?? list[0].id);
            } else navigate(workspacePath("/canvas?projectId=" + encodeURIComponent(id || "independent")));
        });
    const submitRename = () =>
        void run(async () => {
            if (!rename?.title.trim()) return;
            const id = rename.id;
            if (id !== current.id) {
                const board = await loadCanvasProjectForEditing(id);
                if (!board || (board.projectId || "") !== groupId) throw Error("画布所属项目已变化，请重新打开");
            }
            if (!valid()) return;
            const store = useCanvasStore.getState();
            store.renameProject(id, rename.title.trim());
            await prepareCanvasForCloudAction(id);
            if (!valid()) return;
            client.setQueryData<Board[]>(["canvas-siblings", scope, groupId], (prev) => prev?.map((b) => (b.id === id ? { id, title: rename.title.trim() } : b)));
            refreshCanvasGroups(client);
            setRename(undefined);
        }, false);
    return (
        <nav
            className="board-tabs"
            aria-label="项目与画布"
            data-canvas-no-zoom
            style={{ "--bt-bg": theme.node.panel, "--bt-text": theme.node.text, "--bt-muted": theme.node.muted, "--bt-hover": theme.toolbar.itemHover, "--bt-border": theme.toolbar.border } as CSSProperties}
        >
            <Dropdown
                disabled={busy}
                trigger={["click"]}
                menu={{
                    selectedKeys: [groupId || "independent"],
                    onClick: ({ key }) => switchGroup(key === "independent" ? "" : key),
                    style: { maxHeight: "60vh", overflowY: "auto" },
                    items: [{ key: "independent", label: "未归档画布" }, ...groups.map(({ project }) => ({ key: project.id, label: project.name }))],
                }}
            >
                <button className="bt-project" type="button" aria-label="切换项目">
                    <FolderOpen size={16} />
                    <span>{groupName || "未归档画布"}</span>
                    <ChevronDown size={14} />
                </button>
            </Dropdown>
            <div className="bt-list" aria-label="打开的画布">
                {tabs.map((tab) => (
                    <div key={tab.id} className="bt-item" data-active={tab.id === current.id}>
                        <button
                            ref={tab.id === current.id ? active : undefined}
                            type="button"
                            aria-current={tab.id === current.id ? "page" : undefined}
                            disabled={busy}
                            title={tab.title}
                            onClick={() => {
                                if (tab.id !== current.id) void run(async () => go(tab.id));
                            }}
                            onDoubleClick={() => setRename(tab)}
                        >
                            <span>{tab.title}</span>
                        </button>
                        <button type="button" className="bt-edit" aria-label={"重命名 " + tab.title} title="重命名画布" disabled={busy} onClick={() => setRename(tab)}>
                            <Pencil size={13} />
                        </button>
                        <button type="button" aria-label={"关闭 " + tab.title} title="关闭标签，不删除画布" disabled={busy} onClick={() => close(tab.id)}>
                            <X size={14} />
                        </button>
                    </div>
                ))}
            </div>
            <button type="button" className="bt-add" title="新建画布" aria-label="新建同项目画布" disabled={busy || query.isPending} onClick={create}>
                {busy ? <LoaderCircle className="animate-spin" size={16} /> : <Plus size={17} />}
            </button>
            <Dropdown
                disabled={busy}
                trigger={["click"]}
                placement="bottomRight"
                menu={{
                    style: { maxHeight: "60vh", overflowY: "auto" },
                    selectedKeys: [current.id],
                    items: [{ key: "library", label: "返回画布库" }, ...(query.isError ? [{ key: "retry", label: "重新加载画布列表" }] : []), { type: "divider" }, ...[...boards.values()].map((b) => ({ key: b.id, label: b.title }))],
                    onClick: ({ key }) => {
                        if (key === "retry") void query.refetch();
                        else if (key !== current.id)
                            void run(async () => {
                                if (key === "library") navigate(library);
                                else go(key);
                            });
                    },
                }}
            >
                <button type="button" title="项目内全部画布" aria-label="全部画布">
                    <Layers size={16} />
                    <ChevronDown size={13} />
                </button>
            </Dropdown>
            <Modal
                title="重命名画布"
                open={!!rename}
                cancelText="取消"
                okText="保存"
                confirmLoading={busy}
                okButtonProps={{ disabled: !rename?.title.trim() }}
                onCancel={() => {
                    if (!busy) setRename(undefined);
                }}
                onOk={submitRename}
            >
                <Input
                    aria-label="新的画布名称"
                    maxLength={120}
                    autoFocus
                    value={rename?.title ?? ""}
                    onChange={(e) => rename && setRename({ ...rename, title: e.target.value })}
                    onPressEnter={(e) => {
                        if (!e.nativeEvent.isComposing) submitRename();
                    }}
                />
            </Modal>
        </nav>
    );
}
