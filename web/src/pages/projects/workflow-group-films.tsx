import { Button, Empty, Segmented, message } from "antd";
import { Download, Film } from "lucide-react";
import { useState } from "react";
import { AppDrawer } from "@/components/ui/product/app-drawer";
import type { DramaEpisodeVideoTake, DramaShot } from "@/services/api/drama";
import { downloadResource, useResourceMediaUrl } from "./drama-shared";
import { secondsLabel } from "./studio/segment-parts";
import type { useGroupFilms } from "./use-group-films";

function Player({ id }: { id: string }) {
    const url = useResourceMediaUrl(id, "playback");
    return url ? <video className="w-full max-h-[44vh] rounded-xl bg-black" controls playsInline preload="metadata" src={url} /> : <p role="status">正在读取视频…</p>;
}

const labels = { ready: "已完成", generating: "生成中", failed: "生成失败", unavailable: "不可用" };
function title(t: DramaEpisodeVideoTake, shots: DramaShot[]) {
    const members = t.shotIds.map((id) => shots.find((s) => s.id === id));
    return members.map((s) => (s ? s.name || "分镜 " + (s.position + 1) : "已移除")).join(" → ");
}

export default function GroupFilms({ library, shots, onEdit }: { library: ReturnType<typeof useGroupFilms>; shots: DramaShot[]; onEdit?: (shots: DramaShot[]) => void }) {
    const { open, close, history, films, scope } = library;
    const key = "drama-hidden-films:" + scope;
    const [hidden, setHidden] = useState<string[]>(() => {
        try {
            const ids = JSON.parse(localStorage.getItem(key) || "[]");
            return Array.isArray(ids) ? ids : [];
        } catch {
            return [];
        }
    });
    const [filter, setFilter] = useState("全部");
    const [selected, select] = useState("");
    const list = films.filter((t) => (filter === "已隐藏" ? hidden.includes(t.id) : !hidden.includes(t.id) && (filter === "全部" || labels[t.status] === filter)));
    const current = list.find((t) => t.id === selected) || list[0];
    const start = shots.findIndex((s) => s.id === current?.shotIds[0]);
    const intact = start >= 0 && current.shotIds.every((id, i) => shots[start + i]?.id === id);
    const id = current?.resourceId;
    function toggle() {
        const next = hidden.includes(current.id) ? hidden.filter((x) => x !== current.id) : [...hidden, current.id];
        try {
            localStorage.setItem(key, JSON.stringify(next));
            setHidden(next);
        } catch {
            message.error("无法保存本机隐藏设置");
        }
    }
    return (
        <AppDrawer
            open={open}
            onClose={close}
            destroyOnHidden
            rootClassName="drama-root"
            size="min(560px, 100vw)"
            title={
                <span className="flex items-center gap-2">
                    <Film size={18} />
                    多镜头成片
                </span>
            }
        >
            <div className="grid gap-4">
                <Segmented
                    block
                    options={["全部", "生成中", "已完成", ...(hidden.length ? ["已隐藏"] : [])]}
                    value={filter}
                    onChange={(v) => {
                        setFilter(String(v));
                        select("");
                    }}
                />
                {history.isPending ? <p role="status">正在读取本集作品…</p> : null}
                {history.isError ? <Button onClick={() => void history.refetch()}>读取失败，点击重试</Button> : null}
                {current ? (
                    <section className="grid min-w-0 gap-3">
                        {id && current.status === "ready" ? (
                            <Player key={id} id={id} />
                        ) : (
                            <div className="grid aspect-video place-content-center rounded-xl bg-black/30" role="status">
                                {labels[current.status]}
                            </div>
                        )}
                        <strong className="break-words">{title(current, shots)}</strong>
                        <div className="text-xs opacity-70">{[current.model, current.durationMs ? secondsLabel(current.durationMs) : "", new Date(current.createdAt).toLocaleString()].filter(Boolean).join(" · ")}</div>
                        <div className="flex flex-wrap gap-2">
                            {id && current.status === "ready" && (
                                <Button icon={<Download size={15} />} onClick={() => void downloadResource(id, "多镜头-" + current.id + ".mp4").catch(() => message.error("下载失败"))}>
                                    下载
                                </Button>
                            )}
                            {onEdit && intact && (
                                <Button
                                    onClick={() => {
                                        close();
                                        onEdit(shots.slice(start, start + current.shotIds.length));
                                    }}
                                >
                                    打开组合编辑
                                </Button>
                            )}
                            <Button
                                type="text"
                                onClick={() => {
                                    if (filter === "已隐藏" && hidden.length === 1) setFilter("全部");
                                    toggle();
                                }}
                            >
                                {filter === "已隐藏" ? "恢复显示" : "在本机隐藏"}
                            </Button>
                        </div>
                    </section>
                ) : (
                    history.isSuccess && <Empty description={history.hasNextPage ? "当前页暂无匹配作品，请加载更早记录" : "暂无匹配的多镜头视频"} />
                )}
                {list.length > 0 && (
                    <div className="grid min-w-0 gap-2">
                        {list.map((t) => (
                            <button
                                type="button"
                                key={t.id}
                                aria-pressed={current.id === t.id}
                                onClick={() => select(t.id)}
                                className="flex min-w-0 items-center gap-3 rounded-xl border border-[var(--border)] p-3 text-left hover:bg-[var(--drama-sunken)] aria-pressed:border-current"
                            >
                                <span className="min-w-0 flex-1">
                                    <span className="block truncate">{title(t, shots)}</span>
                                    <span className="text-xs opacity-60">
                                        V{t.version} · {new Date(t.createdAt).toLocaleString()}
                                    </span>
                                </span>
                                <span className="text-xs">{labels[t.status]}</span>
                            </button>
                        ))}
                    </div>
                )}
                {history.hasNextPage && (
                    <Button loading={history.isFetching} onClick={() => void history.fetchNextPage()}>
                        加载更早记录
                    </Button>
                )}
            </div>
        </AppDrawer>
    );
}
