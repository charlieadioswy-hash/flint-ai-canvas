import { App } from "antd";
import { ArrowUpRight, Check, Heart, SlidersHorizontal } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { DRAMA_STYLES, dramaStylePresetsForType, dramaStyleTagsForType, filterDramaStylePresets, type DramaStyle } from "@/lib/drama/drama-styles";
import { Select } from "@/components/ui/base/select";
import { useUserStore } from "@/stores/use-user-store";
import { DRAMA_TYPE_OPTIONS } from "./drama-style-selection";
import { DramaStyleDetailModal } from "./style-detail-modal";

export type DramaTemplate = { type: (typeof DRAMA_TYPE_OPTIONS)[number]["value"]; label: string; style: DramaStyle };
// 旧题材只从新建推荐下架，历史作品与已收藏的模板仍按原 ID 可用。
const archived = new Set(["live-warlord", "live-doctor", "live-heiress", "live-flash", "live-baby", "live-ceo"]);
const templates = DRAMA_TYPE_OPTIONS.flatMap(({ value, label }) => dramaStylePresetsForType(value).map((style) => ({ type: value, label, style })));
const ordered = templates.sort((a, b) => (b.style.addedOn ?? "").localeCompare(a.style.addedOn ?? "") || (a.style.addedOn ? DRAMA_STYLES.indexOf(a.style) - DRAMA_STYLES.indexOf(b.style) : 0));
const filters = [{ value: "all", label: "全部" }, ...DRAMA_TYPE_OPTIONS, { value: "favorites", label: "我的收藏" }] as const;
const genres = dramaStyleTagsForType("comic").map(({ key, label }) => ({ key, label, ids: new Set(DRAMA_TYPE_OPTIONS.flatMap(({ value }) => filterDramaStylePresets(value, key).map((style) => style.id))) }));
const batch = 12;

function TemplateCard({ item, favorite, onToggle, onView, onUse }: { item: DramaTemplate; favorite: boolean; onToggle: () => void; onView: () => void; onUse: () => void }) {
    const { style, label } = item;
    const [playing, setPlaying] = useState(false);
    const [frame, setFrame] = useState(0);
    const images = [...new Set([style.cover, ...(style.sampleImages ?? [])])].filter(Boolean);
    useEffect(() => {
        if (!playing || images.length < 2) return;
        const timer = window.setInterval(() => setFrame((i) => (i + 1) % images.length), 1500);
        return () => window.clearInterval(timer);
    }, [playing, images.length]);
    return (
        <div
            className="drama-template"
            onMouseEnter={() => {
                if (window.matchMedia("(hover: hover) and (prefers-reduced-motion: no-preference)").matches) setPlaying(true);
            }}
            onMouseLeave={() => {
                setPlaying(false);
                setFrame(0);
            }}
        >
            <button className="drama-template-preview" type="button" aria-label={`查看画风详情：${style.name}`} onClick={onView}>
                <img src={images[frame]} alt="" loading="lazy" decoding="async" />
                <span className="drama-template-type">
                    {label}
                    {style.addedOn && style.addedOn === ordered[0].style.addedOn && (
                        <time dateTime={style.addedOn} title={`${style.addedOn} 上架`}>
                            上新
                        </time>
                    )}
                </span>
                <span className="drama-template-caption">
                    <strong>{style.name}</strong>
                    <span>
                        查看详情 <ArrowUpRight size={14} aria-hidden />
                    </span>
                </span>
            </button>
            <button className="drama-template-heart" type="button" aria-pressed={favorite} aria-label={`${favorite ? "取消收藏" : "收藏"}：${style.name}`} onClick={onToggle}>
                <Heart size={17} fill={favorite ? "currentColor" : "none"} aria-hidden />
            </button>
            <button className="drama-template-use" type="button" aria-label={`做同款：${style.name}`} onClick={onUse}>
                做同款
            </button>
        </div>
    );
}

function readFavorites(key: string): string[] {
    try {
        const ids: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
        return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
    } catch {
        return [];
    }
}

export function DramaTemplates({ onUse }: { onUse: (item: DramaTemplate) => void }) {
    const userId = useUserStore((state) => state.user?.id || "guest");
    return <TemplateLibrary key={userId} storageKey={`flint:drama-style-favorites:${userId}`} onUse={onUse} />;
}
function TemplateLibrary({ storageKey, onUse }: { storageKey: string; onUse: (item: DramaTemplate) => void }) {
    const { message } = App.useApp();
    const [favorites, setFavorites] = useState(() => readFavorites(storageKey));
    const [filter, setFilter] = useState<string>("all");
    const [genre, setGenre] = useState(genres[0]);
    const [limit, setLimit] = useState(batch);
    const [detail, setDetail] = useState<string | null>(null);
    const list = ordered.filter(({ style, type }) => genre.ids.has(style.id) && (filter === "favorites" ? favorites.includes(style.id) : !archived.has(style.id) && (filter === "all" || filter === type)));
    const markerRef = useRef<HTMLDivElement>(null);
    const hasMore = limit < list.length;
    useEffect(() => {
        const marker = markerRef.current;
        if (!marker || !hasMore) return;
        if (typeof IntersectionObserver === "undefined") {
            setLimit(list.length);
            return;
        }
        const observer = new IntersectionObserver(([entry]) => {
            if (!entry?.isIntersecting) return;
            observer.disconnect();
            setLimit(limit + batch);
        });
        observer.observe(marker);
        return () => observer.disconnect();
    }, [hasMore, limit, list.length, filter, genre]);
    const toggle = (id: string) => {
        const next = favorites.includes(id) ? favorites.filter((x) => x !== id) : [...favorites, id];
        setFavorites(next);
        try {
            localStorage.setItem(storageKey, JSON.stringify(next));
        } catch {
            message.warning("浏览器存储不可用，收藏只在当前页面有效");
        }
    };
    return (
        <section className="drama-samples" aria-label="画风模板">
            <div className="drama-template-bar">
                <h2>画风模板</h2>
                <div className="drama-template-filters" role="group" aria-label="筛选画风">
                    {filters.map(({ value, label }) => (
                        <button
                            type="button"
                            key={value}
                            aria-pressed={value === filter}
                            onClick={() => {
                                setFilter(value);
                                setGenre(genres[0]);
                                setLimit(batch);
                            }}
                        >
                            {label}
                        </button>
                    ))}
                </div>
                <div className="drama-genre-control">
                    <Select
                        ariaLabel="按题材筛选画风"
                        appearance="pill"
                        prefix={<SlidersHorizontal size={14} aria-hidden />}
                        value={genre.key}
                        options={genres.map(({ key, label }) => ({ value: key, label: key === "all" ? "全部题材" : label }))}
                        popupMatchSelectWidth={168}
                        listHeight={390}
                        virtual={false}
                        optionRender={({ label, value }) => (
                            <span className="flex items-center justify-between gap-3">
                                {label}
                                {value === genre.key && <Check size={15} aria-hidden />}
                            </span>
                        )}
                        placement="bottomRight"
                        onChange={(key) => {
                            setGenre(genres.find((g) => g.key === key) ?? genres[0]);
                            setLimit(batch);
                        }}
                    />
                    <span aria-live="polite">{list.length} 款</span>
                </div>
            </div>
            <div className="drama-sample-grid">
                {list.slice(0, limit).map((item) => (
                    <TemplateCard key={item.style.id} item={item} favorite={favorites.includes(item.style.id)} onToggle={() => toggle(item.style.id)} onView={() => setDetail(item.style.id)} onUse={() => onUse(item)} />
                ))}
            </div>
            {!list.length && <p>{genre.key === "all" ? "还没有收藏的画风。点击模板右上角的爱心，收藏到当前浏览器。" : "当前分类下暂无匹配画风，请切换题材。"}</p>}
            {hasMore && <div ref={markerRef} className="drama-template-trigger" aria-hidden="true" />}
            {detail && (
                <DramaStyleDetailModal
                    styleId={detail}
                    selectedId=""
                    navigationIds={list.map((x) => x.style.id)}
                    onNavigate={setDetail}
                    onClose={() => setDetail(null)}
                    onUse={(id) => {
                        const item = list.find((x) => x.style.id === id);
                        if (item) {
                            setDetail(null);
                            onUse(item);
                        }
                    }}
                />
            )}
        </section>
    );
}
