import { App, Button, Dropdown, Masonry } from "antd";
import { Play, ChevronDown, Download, Heart, Import, MoreHorizontal, Pencil, Plus, RotateCcw, SlidersHorizontal, Trash2 } from "lucide-react";
import { ListSearchInput } from "@/components/ui/base/list-search-input";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";

import { WorkspacePage } from "@/components/layout/workspace-page";
import { WorkspaceErrorState, WorkspaceLoadingState, WorkspaceState } from "@/components/layout/workspace-state";
import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { Select } from "@/components/ui/base/select";
import { Tooltip } from "@/components/ui/base/tooltip";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { catalogIdOf, inspirationSourceOf, inspirationSources, type CreationInspiration, type InspirationSourceId } from "@/lib/inspirations/catalog";
import { isFreshInspiration, localDayKey, orderInspirationsByLatest, orderInspirationsForToday } from "@/lib/inspirations/daily-order";
import { editorialPickOf, recentOriginals } from "@/lib/inspirations/editorial-picks";
import { fillablePrompt, isCustomInspiration, resolveInspirations } from "@/lib/inspirations/resolve";
import { loadInspirationCatalog, type InspirationCatalog } from "@/services/inspiration-catalog";
import { useInspirationStore } from "@/stores/use-inspiration-store";
import { useUserStore } from "@/stores/use-user-store";
import { videoOf } from "./inspiration-video";
import { InspirationCover, InspirationDetailModal } from "./inspiration-detail-modal";
import { InspirationEditorModal, type InspirationCategoryChoice } from "./inspiration-editor-modal";
import "./inspirations.css";

type SourceFilter = "all" | InspirationSourceId;
type ViewFilter = "all" | "favorites" | "hidden";
type ModeFilter = "all" | "poster" | CreationInspiration["mode"];
function galleryMode(item: CreationInspiration): ModeFilter {
    return item.mode === "video" && !videoOf(item) ? "poster" : item.mode;
}
type SortKey = "daily" | "latest" | "title";
const collections = [
    { key: "all", label: "推荐", hash: "" },
    { key: "recent", label: "近 30 天", hash: "#inspiration-recent" },
    { key: "picks", label: "编辑精选", hash: "#inspiration-picks" },
] as const;
/** 分类标签比编辑器里的选项多一个条目数，用于在标签上显示数量。 */
type CategoryChoice = InspirationCategoryChoice & { count: number };

/** 来源筛选的顺序。必须覆盖 inspirationSources 里全部有内容的来源，漏掉就会有条目筛不到。 */
const SOURCE_ORDER: InspirationSourceId[] = ["original", "chatgpt-prompts", "seedance", "haohaoxue", "youmind"];
const BATCH_SIZE = 30;
const VIEW_OPTIONS: { label: string; value: ViewFilter }[] = [
    { label: "全部", value: "all" },
    { label: "收藏", value: "favorites" },
    { label: "已隐藏", value: "hidden" },
];
const SORT_OPTIONS = [
    { label: "每日推荐", value: "daily" },
    { label: "最新上架", value: "latest" },
    { label: "按标题", value: "title" },
];

/** 标签页隔夜后回到前台时换成新的一天，推荐顺序随之轮换，不必刷新页面。 */
function useLocalDayKey(): string {
    const [dayKey, setDayKey] = useState(() => localDayKey());
    useEffect(() => {
        const refresh = () => {
            if (document.visibilityState === "visible") setDayKey(localDayKey());
        };
        document.addEventListener("visibilitychange", refresh);
        return () => document.removeEventListener("visibilitychange", refresh);
    }, []);
    return dayKey;
}

/** 导出文件名带上日期，重复导出不会互相覆盖。 */
function exportFileName() {
    return `yingce-inspirations-${new Date().toISOString().slice(0, 10)}.json`;
}

function downloadText(text: string, fileName: string) {
    const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = fileName;
    anchor.click();
    URL.revokeObjectURL(url);
}

export function InspirationHall({ onUse, showSources: inspirationSourcesVisible }: { onUse: (item: CreationInspiration) => void; showSources: boolean }) {
    const { message, modal } = App.useApp();

    const custom = useInspirationStore((state) => state.custom);
    const overrides = useInspirationStore((state) => state.overrides);
    const hidden = useInspirationStore((state) => state.hidden);
    const favorites = useInspirationStore((state) => state.favorites);
    const hydrated = useInspirationStore((state) => state.hydrated);
    const createEntry = useInspirationStore((state) => state.createEntry);
    const updateEntry = useInspirationStore((state) => state.updateEntry);
    const removeEntry = useInspirationStore((state) => state.removeEntry);
    const restoreEntry = useInspirationStore((state) => state.restoreEntry);
    const toggleFavorite = useInspirationStore((state) => state.toggleFavorite);
    const exportPayload = useInspirationStore((state) => state.exportPayload);
    const importPayload = useInspirationStore((state) => state.importPayload);

    const [catalog, setCatalog] = useState<InspirationCatalog | null>(null);
    const [shouldLoadCatalog, setShouldLoadCatalog] = useState(false);
    const [loadError, setLoadError] = useState("");
    const [reloadKey, setReloadKey] = useState(0);
    const [filtersOpen, setFiltersOpen] = useState(false);
    const sectionRef = useRef<HTMLElement>(null);

    const { hash } = useLocation();
    const target = collections.find((option) => option.hash === hash && option.key !== "all")?.key;
    const [collection, setCollection] = useState<(typeof collections)[number]["key"]>(target ?? "all");
    const picksOnly = collection === "picks";
    const recent = collection === "recent";
    useEffect(() => {
        if (!target) return;
        setCollection(target);
        setShouldLoadCatalog(true);
    }, [target]);

    const [source, setSource] = useState<SourceFilter>("all");
    const [modeFilter, setModeFilter] = useState<ModeFilter>("all");
    const [category, setCategory] = useState("all");
    const [view, setView] = useState<ViewFilter>("all");
    const [sort, setSort] = useState<SortKey>("daily");
    const dayKey = useLocalDayKey();
    const [search, setSearch] = useState("");
    const debouncedSearch = useDebouncedValue(search, 250);
    const [limit, setLimit] = useState(BATCH_SIZE);
    const loadMoreRef = useRef<HTMLDivElement>(null);
    const [laidOutCount, setLaidOutCount] = useState(0);
    const galleryReady = laidOutCount > 0 || Boolean(loadError);
    useEffect(() => {
        if (!target || !galleryReady) return;
        const frame = requestAnimationFrame(() => sectionRef.current?.scrollIntoView({ block: "start" }));
        return () => cancelAnimationFrame(frame);
    }, [target, galleryReady]);

    const [detail, setDetail] = useState<CreationInspiration | null>(null);
    const [editorOpen, setEditorOpen] = useState(false);
    const [editing, setEditing] = useState<CreationInspiration | null>(null);
    const importRef = useRef<HTMLInputElement>(null);

    useEffect(() => {
        const section = sectionRef.current;
        if (!section) return;
        if (typeof IntersectionObserver === "undefined") {
            setShouldLoadCatalog(true);
            return;
        }
        const observer = new IntersectionObserver(
            ([entry]) => {
                if (!entry?.isIntersecting) return;
                setShouldLoadCatalog(true);
                observer.disconnect();
            },
            { rootMargin: "240px" },
        );
        observer.observe(section);
        return () => observer.disconnect();
    }, []);

    useEffect(() => {
        if (!shouldLoadCatalog) return;
        let cancelled = false;
        setLoadError("");
        loadInspirationCatalog()
            .then((loaded) => {
                if (!cancelled) setCatalog(loaded);
            })
            .catch((error) => {
                if (!cancelled) setLoadError(error instanceof Error ? error.message : "灵感目录加载失败");
            });
        return () => {
            cancelled = true;
        };
    }, [shouldLoadCatalog, reloadKey]);

    useEffect(() => {
        if (!recent || !shouldLoadCatalog) return;
        let cancelled = false;
        const refresh = () => {
            if (document.visibilityState !== "visible") return;
            void loadInspirationCatalog()
                .then((loaded) => {
                    if (!cancelled) setCatalog(loaded);
                })
                .catch(() => {
                    /* 后台刷新失败保留当前目录。 */
                });
        };
        refresh();
        const timer = window.setInterval(refresh, 60 * 60 * 1000);
        document.addEventListener("visibilitychange", refresh);
        return () => {
            cancelled = true;
            window.clearInterval(timer);
            document.removeEventListener("visibilitychange", refresh);
        };
    }, [recent, shouldLoadCatalog]);

    useEffect(() => {
        if (!inspirationSourcesVisible) setSource("all");
    }, [inspirationSourcesVisible]);

    // 换筛选条件时只渲染首批，避免直接挂载上一次滚动积累的大量卡片。
    useEffect(() => {
        setLimit(BATCH_SIZE);
    }, [source, modeFilter, category, view, sort, debouncedSearch, dayKey, collection]);

    const overlay = useMemo(() => ({ custom, overrides, hidden }), [custom, hidden, overrides]);
    const library = useMemo(() => {
        const entries = catalog?.entries ?? [];
        if (recent) return recentOriginals(entries, dayKey);
        return picksOnly ? entries.filter(editorialPickOf) : entries;
    }, [catalog, dayKey, picksOnly, recent]);
    const resolved = useMemo(() => resolveInspirations(library, collection === "all" ? overlay : { ...overlay, custom: [] }), [library, collection, overlay]);

    /** 隐藏态在合成结果里已经滤掉了，单独还原一份给「已隐藏」视图。 */
    const hiddenItems = useMemo(() => {
        const hiddenSet = new Set(hidden);
        return library.filter((item) => hiddenSet.has(catalogIdOf(item)));
    }, [library, hidden]);

    const categoryLabels = useMemo(() => {
        const map = new Map<string, Map<string, string>>();
        for (const [sourceId, options] of Object.entries(catalog?.categoriesBySource ?? {})) {
            map.set(sourceId, new Map(options.map((option) => [option.id, option.label])));
        }
        return map;
    }, [catalog]);

    const categoryLabel = useCallback(
        (item: CreationInspiration) => {
            const code = item.category?.trim();
            if (!code) return "未分类";
            return categoryLabels.get(item.sourceId ?? "original")?.get(code) ?? code;
        },
        [categoryLabels],
    );

    /** 分类跟随当前来源，并纳入自建和改写后的条目。 */
    const categoryChoices = useMemo<CategoryChoice[]>(() => {
        const merged = new Map<string, { label: string; count: number }>();
        for (const item of [...resolved, ...hiddenItems]) {
            if (source !== "all" && (item.sourceId ?? "original") !== source) continue;
            const value = item.category?.trim();
            if (!value) continue;
            const current = merged.get(value);
            merged.set(value, { label: current?.label ?? categoryLabel(item), count: (current?.count ?? 0) + 1 });
        }
        return [...merged.entries()].sort((left, right) => right[1].count - left[1].count || left[1].label.localeCompare(right[1].label, "zh-Hans-CN")).map(([value, { label, count }]) => ({ value, label, count }));
    }, [categoryLabel, hiddenItems, resolved, source]);

    const sourceCounts = useMemo(() => {
        const counts = new Map<SourceFilter, number>();
        counts.set("all", resolved.length + hiddenItems.length);
        for (const item of [...resolved, ...hiddenItems]) {
            const key = item.sourceId ?? "original";
            counts.set(key, (counts.get(key) ?? 0) + 1);
        }
        return counts;
    }, [resolved, hiddenItems]);

    /** 统计与列表共用媒体分类，只有实际有原片地址的条目计入视频。 */
    const modeCounts = useMemo(() => {
        const counts: Record<ModeFilter, number> = { all: 0, image: 0, video: 0, poster: 0, text: 0 };
        const pool = view === "hidden" ? hiddenItems : resolved;
        const favoriteSet = new Set(favorites);
        for (const item of pool) {
            if (view === "favorites" && !favoriteSet.has(catalogIdOf(item))) continue;
            if (source !== "all" && (item.sourceId ?? "original") !== source) continue;
            counts.all += 1;
            counts[galleryMode(item)] += 1;
        }
        return counts;
    }, [view, resolved, hiddenItems, favorites, source]);

    const modeOptions = useMemo(
        () =>
            (
                [
                    { label: "全部", value: "all" },
                    { label: "视频", value: "video" },
                    { label: "图片", value: "image" },
                    { label: "视频提示词", value: "poster" },
                    { label: "文本", value: "text" },
                ] as const
            ).map((option) => ({
                value: option.value,
                label: (
                    <>
                        <span>{option.label}</span>
                        {catalog ? <span className="inspiration-mode-count app-segmented-count">{modeCounts[option.value].toLocaleString("zh-CN")}</span> : null}
                    </>
                ),
                title: catalog ? `${option.label} ${modeCounts[option.value]} 条` : option.label,
            })),
        [catalog, modeCounts],
    );

    const visible = useMemo(() => {
        const pool = view === "hidden" ? hiddenItems : resolved;
        const keyword = debouncedSearch.trim().toLowerCase();
        const favoriteSet = new Set(favorites);
        const filtered = pool.filter((item) => {
            if (view === "favorites" && !favoriteSet.has(catalogIdOf(item))) return false;
            if (source !== "all" && (item.sourceId ?? "original") !== source) return false;
            if (modeFilter !== "all" && galleryMode(item) !== modeFilter) return false;
            if (category !== "all" && (item.category?.trim() ?? "") !== category) return false;
            if (!keyword) return true;
            const pick = editorialPickOf(item);
            const haystack = [item.title, item.description, item.prompt, item.promptZh, item.category, categoryLabel(item), ...(item.tags ?? []), inspirationSourcesVisible && pick ? [pick.platform, pick.credit].join(" ") : ""].join(" ").toLowerCase();
            return haystack.includes(keyword);
        });
        if (sort === "title") return [...filtered].sort((left, right) => left.title.localeCompare(right.title, "zh-Hans-CN"));
        if (collection !== "all" && sort === "daily") return filtered;
        // 自建条目固定在最前；内置条目按当天顺序轮换，上新排在前面。
        const own = filtered.filter((item) => isCustomInspiration(catalogIdOf(item)));
        const builtIn = filtered.filter((item) => !isCustomInspiration(catalogIdOf(item)));
        return [...own, ...(sort === "latest" ? orderInspirationsByLatest(builtIn, dayKey) : orderInspirationsForToday(builtIn, dayKey, Date.now()))];
    }, [view, resolved, hiddenItems, debouncedSearch, favorites, source, modeFilter, category, sort, categoryLabel, dayKey, collection, inspirationSourcesVisible]);
    const freshCount = useMemo(() => {
        const now = Date.now();
        return visible.filter((item) => isFreshInspiration(item, now)).length;
    }, [visible]);

    const detailIndex = detail ? visible.findIndex((candidate) => catalogIdOf(candidate) === catalogIdOf(detail)) : -1;
    const galleryItems = useMemo(() => visible.slice(0, limit).map((item) => ({ key: catalogIdOf(item), data: item })), [visible, limit]);
    const hasMore = limit < visible.length;
    useEffect(() => {
        const marker = loadMoreRef.current;
        if (!marker || !hasMore || laidOutCount !== limit || typeof IntersectionObserver === "undefined") return;
        const observer = new IntersectionObserver(([entry]) => {
            if (!entry?.isIntersecting) return;
            observer.disconnect();
            setLimit(limit + BATCH_SIZE);
        });
        observer.observe(marker);
        return () => observer.disconnect();
    }, [hasMore, limit, laidOutCount]);

    const handleUse = useCallback(
        (item: CreationInspiration) => {
            setDetail(null);
            onUse(item);
        },
        [onUse],
    );

    const handleCopy = useCallback(
        (text: string, label: string) => {
            void navigator.clipboard.writeText(text).then(
                () => message.success(`${label}已复制`),
                () => message.error("复制失败，请手动选中文本"),
            );
        },
        [message],
    );

    const handleDelete = useCallback(
        (item: CreationInspiration) => {
            const id = catalogIdOf(item);
            const isCustom = isCustomInspiration(id);
            modal.confirm({
                className: "workspace-modal workspace-modal-compact",
                title: isCustom ? "删除这条灵感？" : "从库中隐藏这条灵感？",
                content: isCustom ? `「${item.title}」会从本地灵感库移除，此操作不可撤销。` : `「${item.title}」来自外部目录，不能真正删除；隐藏后可用「已隐藏」视图恢复，重新导入外部目录也不会让它复现。`,
                okText: isCustom ? "删除" : "隐藏",
                okButtonProps: { danger: true },
                cancelText: "保留",
                onOk: () => {
                    removeEntry(id);
                    if (detail && catalogIdOf(detail) === id) setDetail(null);
                    message.success(isCustom ? "已删除" : "已隐藏");
                },
            });
        },
        [detail, message, modal, removeEntry],
    );

    const handleSubmit = useCallback(
        (draft: Parameters<typeof createEntry>[0]) => {
            if (editing) {
                updateEntry(catalogIdOf(editing), draft);
                message.success("已保存修改");
                setDetail((current) => (current && catalogIdOf(current) === catalogIdOf(editing) ? { ...current, ...draft } : current));
                setEditing(null);
                return;
            }
            createEntry(draft);
            // 新建后把筛选整体清掉：自建条目的来源固定是「原创」、分类也常和当前筛选不符，
            // 不清的话用户刚点完"创建"却看不到自己建的东西。
            setSource("all");
            setModeFilter("all");
            setCategory("all");
            setView("all");
            setSort("daily");
            setSearch("");
            setLimit(BATCH_SIZE);
            message.success("灵感已创建");
        },
        [createEntry, editing, message, updateEntry],
    );

    const handleExport = useCallback(() => {
        downloadText(exportPayload(), exportFileName());
        message.success("已导出本地改动（自建条目 / 改写 / 隐藏 / 收藏）");
    }, [exportPayload, message]);

    const handleImportFile = useCallback(
        async (file: File) => {
            try {
                const result = importPayload(await file.text());
                message.success(`导入完成：新增 ${result.created}，覆盖 ${result.updated}${result.skipped ? `，跳过 ${result.skipped} 条无效数据` : ""}`);
            } catch (error) {
                message.error(error instanceof Error ? error.message : "导入失败");
            }
        },
        [importPayload, message],
    );

    const advancedFilterCount = Number(source !== "all") + Number(category !== "all") + Number(view !== "all") + Number(sort !== "daily");
    const hasFilters = Boolean(advancedFilterCount || modeFilter !== "all" || search.trim());
    const resetFilters = () => {
        setSource("all");
        setModeFilter("all");
        setCategory("all");
        setView("all");
        setSort("daily");
        setSearch("");
    };

    return (
        <section ref={sectionRef} id="creation-inspirations" className="inspiration-hall" aria-labelledby="inspiration-hall-title">
            <header className="inspiration-hall-header inspiration-hall-toolbar">
                <div className="inspiration-hall-lead">
                    <h2 id="inspiration-hall-title">灵感大厅</h2>
                    <SegmentedControl options={modeOptions} value={modeFilter} onChange={(value) => setModeFilter(value as ModeFilter)} ariaLabel="按创作类型筛选灵感" className="inspiration-hall-modes" />
                </div>
                <div className="inspiration-hall-actions">
                    <ListSearchInput placeholder="搜索标题或提示词…" aria-label="搜索灵感" value={search} onValueChange={setSearch} className="inspiration-hall-search" />
                    <Button type="text" icon={<SlidersHorizontal className="size-4" />} aria-expanded={filtersOpen} aria-controls="inspiration-hall-filters" onClick={() => setFiltersOpen((open) => !open)} className="inspiration-hall-filter-toggle">
                        更多筛选{advancedFilterCount ? ` · ${advancedFilterCount}` : ""}
                        <ChevronDown className={filtersOpen ? "is-open" : undefined} aria-hidden="true" />
                    </Button>
                    <Button
                        disabled={!hydrated}
                        icon={<Plus className="size-4" />}
                        onClick={() => {
                            setEditing(null);
                            setEditorOpen(true);
                        }}
                    >
                        新建灵感
                    </Button>
                    <Dropdown
                        trigger={["click"]}
                        placement="bottomRight"
                        menu={{
                            items: [
                                { key: "import", label: "导入灵感", icon: <Import className="size-4" />, disabled: !hydrated },
                                { key: "export", label: "导出本地灵感", icon: <Download className="size-4" />, disabled: !hydrated },
                            ],
                            onClick: ({ key }) => {
                                if (key === "import") importRef.current?.click();
                                if (key === "export") handleExport();
                            },
                        }}
                    >
                        <Button type="text" icon={<MoreHorizontal className="size-4" />} aria-label="更多灵感管理操作" title="更多操作" />
                    </Dropdown>
                </div>
            </header>
            {catalog && hydrated ? (
                <div className="inspiration-hall-subline">
                    <div className="inspiration-collections" role="group" aria-label="灵感合集">
                        {collections.map(({ key, label }) => (
                            <button
                                key={key}
                                type="button"
                                aria-pressed={collection === key}
                                data-active={collection === key}
                                onClick={() => {
                                    if (key === collection) return;
                                    resetFilters();
                                    setCollection(key);
                                }}
                            >
                                {label}
                            </button>
                        ))}
                        <button type="button" aria-pressed={view === "favorites"} onClick={() => setView(view === "favorites" ? "all" : "favorites")}>
                            <Heart size={13} fill={view === "favorites" ? "currentColor" : "none"} /> 我的收藏
                        </button>
                        {picksOnly
                            ? categoryChoices.map(({ value, label }) => (
                                  <button type="button" key={value} aria-pressed={category === value} data-active={category === value} onClick={() => setCategory(category === value ? "all" : value)}>
                                      {label}
                                  </button>
                              ))
                            : null}
                    </div>
                    <span className="inspiration-hall-count" role="status">
                        共 {visible.length.toLocaleString("zh-CN")} 条{recent ? " · 近 30 天发布" : !picksOnly && freshCount ? ` · 本周收录 ${freshCount.toLocaleString("zh-CN")} 条` : ""}
                    </span>
                </div>
            ) : null}

            {filtersOpen ? (
                <div id="inspiration-hall-filters" className="inspiration-hall-filters" role="group" aria-label="灵感进阶筛选">
                    <div className="inspiration-hall-field">
                        <span>浏览范围</span>
                        <Select options={VIEW_OPTIONS} value={view} onChange={(value) => setView(value as ViewFilter)} ariaLabel="按全部、收藏或隐藏状态筛选灵感" />
                    </div>
                    {inspirationSourcesVisible ? (
                        <div className="inspiration-hall-field">
                            <span>来源</span>
                            <Select
                                options={[
                                    { label: "全部来源", value: "all" },
                                    ...SOURCE_ORDER.filter((key) => (sourceCounts.get(key) ?? 0) > 0).map((key) => ({
                                        label: `${inspirationSources[key].name ?? inspirationSources[key].label} (${sourceCounts.get(key) ?? 0})`,
                                        value: key,
                                    })),
                                ]}
                                value={source}
                                onChange={(value) => {
                                    setSource(value as SourceFilter);
                                    setCategory("all");
                                }}
                                ariaLabel="按来源筛选灵感"
                            />
                        </div>
                    ) : null}
                    <div className="inspiration-hall-field">
                        <span>分类</span>
                        <Select
                            showSearch
                            optionFilterProp="label"
                            options={[{ label: "全部分类", value: "all" }, ...categoryChoices.map((choice) => ({ value: choice.value, label: `${choice.label} (${choice.count})` }))]}
                            value={category}
                            onChange={setCategory}
                            ariaLabel="按分类筛选灵感"
                        />
                    </div>
                    <div className="inspiration-hall-field">
                        <span>排序</span>
                        <Select options={collection !== "all" ? [{ label: recent ? "最新发布" : "编辑推荐", value: "daily" }, ...SORT_OPTIONS.slice(1)] : SORT_OPTIONS} value={sort} onChange={(value) => setSort(value as SortKey)} ariaLabel="灵感排序" />
                    </div>
                    {hasFilters ? (
                        <Button type="text" icon={<RotateCcw className="size-4" />} onClick={resetFilters} className="inspiration-hall-reset">
                            重置筛选
                        </Button>
                    ) : null}
                </div>
            ) : null}

            <div className="inspiration-hall-results">
                {!shouldLoadCatalog ? (
                    <div className="inspiration-hall-deferred" aria-hidden="true" />
                ) : loadError ? (
                    <WorkspaceErrorState title="灵感目录加载失败" description={loadError} onRetry={() => setReloadKey((key) => key + 1)} />
                ) : !catalog || !hydrated ? (
                    <WorkspaceLoadingState label="正在准备灵感" rows={3} />
                ) : galleryItems.length ? (
                    <>
                        <Masonry
                            className="inspiration-gallery"
                            fresh
                            styles={{ item: { transitionProperty: "opacity" } }}
                            columns={{ xs: 2, sm: 2, md: 3, lg: 4, xl: 5, xxl: 6 }}
                            gutter={{ xs: 8, md: 12, xl: 16 }}
                            items={galleryItems}
                            onLayoutChange={(items) => setLaidOutCount(items.length)}
                            itemRender={({ data: item, index }) => {
                                const id = catalogIdOf(item);
                                return (
                                    <InspirationCard
                                        allowPreview={!detail && !editorOpen}
                                        onUse={() => handleUse(item)}
                                        item={item}
                                        index={index}
                                        favorite={favorites.includes(id)}
                                        hidden={view === "hidden"}
                                        showSources={inspirationSourcesVisible}
                                        categoryLabel={categoryLabel(item)}
                                        onOpen={() => setDetail(item)}
                                        onToggleFavorite={() => toggleFavorite(id)}
                                        onRestore={() => {
                                            restoreEntry(id);
                                            message.success("灵感已恢复显示");
                                        }}
                                        onEdit={() => {
                                            setEditing(item);
                                            setEditorOpen(true);
                                        }}
                                        onDelete={() => handleDelete(item)}
                                    />
                                );
                            }}
                        />
                        <div className="inspiration-gallery-footer">
                            {hasMore ? (
                                <>
                                    <div ref={loadMoreRef} className="inspiration-gallery-trigger" aria-hidden="true" />
                                    {typeof IntersectionObserver === "undefined" ? (
                                        <Button type="text" onClick={() => setLimit(limit + BATCH_SIZE)}>
                                            加载更多灵感
                                        </Button>
                                    ) : (
                                        <span>正在加载更多灵感…</span>
                                    )}
                                </>
                            ) : (
                                <span>已展示全部 {visible.length.toLocaleString("zh-CN")} 条灵感</span>
                            )}
                        </div>
                    </>
                ) : (
                    <WorkspaceState
                        icon="empty"
                        kind={hasFilters ? "no-results" : "first-use"}
                        title={hasFilters && search.trim() ? `没有找到与“${search.trim()}”相关的灵感` : view === "favorites" ? "还没有收藏" : view === "hidden" ? "没有隐藏的条目" : "没有符合条件的灵感"}
                        description={view === "favorites" ? "点卡片右上角的爱心，把喜欢的创意留在这里。" : "试试其他类型、分类或关键词。"}
                        action={hasFilters ? <Button onClick={resetFilters}>清除筛选</Button> : undefined}
                    />
                )}
            </div>

            <input
                ref={importRef}
                type="file"
                accept="application/json,.json"
                className="hidden"
                onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.target.value = "";
                    if (file) void handleImportFile(file);
                }}
            />
            <InspirationDetailModal
                item={detail}
                position={detailIndex}
                items={visible}
                onStep={(delta) => {
                    const next = visible[detailIndex + delta];
                    if (detailIndex >= 0 && next) setDetail(next);
                }}
                hidden={view === "hidden"}
                onRestore={() => {
                    if (detail) {
                        restoreEntry(catalogIdOf(detail));
                        setDetail(null);
                        message.success("灵感已恢复显示");
                    }
                }}
                showSources={inspirationSourcesVisible}
                favorite={detail ? favorites.includes(catalogIdOf(detail)) : false}
                categoryLabel={categoryLabel}
                onClose={() => setDetail(null)}
                onUse={handleUse}
                onCopy={handleCopy}
                onToggleFavorite={(item) => toggleFavorite(catalogIdOf(item))}
                onEdit={(item) => {
                    setDetail(null);
                    setEditing(item);
                    setEditorOpen(true);
                }}
                onDelete={handleDelete}
            />
            <InspirationEditorModal
                open={editorOpen}
                item={editing}
                categoryOptions={categoryChoices}
                onClose={() => {
                    setEditorOpen(false);
                    setEditing(null);
                }}
                onSubmit={handleSubmit}
            />
        </section>
    );
}

// 为缺少比例的懒加载封面预留空间，避免首屏堆叠在一起。
const coverRatios = [4 / 5, 3 / 2, 1, 3 / 4, 4 / 3, 1] as const;

function InspirationCard({
    allowPreview,
    onUse,
    item,
    index,
    favorite,
    hidden,
    showSources,
    categoryLabel,
    onOpen,
    onToggleFavorite,
    onRestore,
    onEdit,
    onDelete,
}: {
    item: CreationInspiration;
    index: number;
    allowPreview: boolean;
    onUse: () => void;
    favorite: boolean;
    hidden: boolean;
    showSources: boolean;
    categoryLabel: string;
    onOpen: () => void;
    onToggleFavorite: () => void;
    onRestore: () => void;
    onEdit: () => void;
    onDelete: () => void;
}) {
    const [menuOpen, setMenuOpen] = useState(false);
    const favoriteLabel = favorite ? "取消收藏" : "收藏";
    const pick = editorialPickOf(item);
    const video = videoOf(item);
    const [preview, setPreview] = useState(false);
    const timer = useRef<number | undefined>(undefined);
    function stopPreview() {
        window.clearTimeout(timer.current);
        setPreview(false);
    }
    useEffect(() => {
        if (!allowPreview) stopPreview();
        return () => window.clearTimeout(timer.current);
    }, [allowPreview, video]);
    const date = item.publishedAt?.slice(0, 10);
    const [width, height] = (item.ratio ?? "").split(":").map(Number);
    const [cover, setCover] = useState<{ src: string; ratio: number }>();
    const fallback = width > 0 && height > 0 ? width / height : coverRatios[index % coverRatios.length];
    const ratio = cover?.src === item.image ? cover.ratio : fallback;
    return (
        <article
            className="inspiration-card"
            onPointerEnter={(event) => {
                if (allowPreview && video && event.pointerType === "mouse" && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
                    timer.current = window.setTimeout(() => setPreview(true), 280);
                }
            }}
            onPointerLeave={stopPreview}
            onPointerCancel={stopPreview}
        >
            <button type="button" className="inspiration-card-open" aria-label={`查看灵感：${item.title}`} aria-haspopup="dialog" onClick={onOpen}>
                <span
                    className="inspiration-card-cover"
                    style={{ aspectRatio: Math.max(0.65, Math.min(1.78, ratio)) }}
                    onLoadCapture={({ target }) => {
                        if (target instanceof HTMLImageElement && target.naturalHeight) {
                            setCover({ src: item.image, ratio: target.naturalWidth / target.naturalHeight });
                        }
                    }}
                >
                    <InspirationCover key={item.image} image={item.image} defer />
                    {allowPreview && preview && video && <video src={video} muted playsInline autoPlay loop aria-hidden="true" onError={stopPreview} />}
                    {video ? (
                        <span className="inspiration-kind">
                            <Play size={11} fill="currentColor" /> 视频
                        </span>
                    ) : item.mode !== "image" ? (
                        <span className="inspiration-kind">{item.mode === "video" ? "仅提示词" : "文本"}</span>
                    ) : null}
                </span>
                <span className="inspiration-card-body">
                    <strong className="inspiration-card-title">{item.title}</strong>
                    <span className="inspiration-card-byline">
                        {showSources ? pick?.platform || item.credit || inspirationSourceOf(item)?.name : categoryLabel === "未分类" ? "" : categoryLabel}
                        {date && <time dateTime={date}>{date.slice(5).replace("-", "/")}</time>}
                    </span>
                </span>
            </button>
            {!hidden && (
                <button type="button" className="inspiration-quick-use" onClick={onUse} aria-label={`做同款：${item.title}`}>
                    做同款
                </button>
            )}
            <div className={`inspiration-card-actions${favorite || menuOpen ? " is-visible" : ""}`}>
                <Tooltip title={favoriteLabel}>
                    <button type="button" data-icon-only className="inspiration-card-action" aria-label={`${favoriteLabel}：${item.title}`} aria-pressed={favorite} onClick={onToggleFavorite}>
                        <span aria-hidden="true">
                            <Heart className="size-3.5" fill={favorite ? "currentColor" : "none"} />
                        </span>
                    </button>
                </Tooltip>
                {hidden ? (
                    <Tooltip title="恢复显示">
                        <button type="button" data-icon-only className="inspiration-card-action" aria-label={`恢复显示：${item.title}`} onClick={onRestore}>
                            <span aria-hidden="true">
                                <RotateCcw className="size-3.5" />
                            </span>
                        </button>
                    </Tooltip>
                ) : (
                    <Dropdown
                        trigger={["click"]}
                        placement="bottomRight"
                        open={menuOpen}
                        onOpenChange={setMenuOpen}
                        menu={{
                            items: [
                                { key: "edit", icon: <Pencil className="size-3.5" />, label: "编辑", onClick: onEdit },
                                { key: "delete", icon: <Trash2 className="size-3.5" />, label: isCustomInspiration(catalogIdOf(item)) ? "删除" : "隐藏", danger: true, onClick: onDelete },
                            ],
                        }}
                    >
                        <button type="button" data-icon-only className="inspiration-card-action" aria-label={`更多灵感操作：${item.title}`} aria-haspopup="menu" aria-expanded={menuOpen}>
                            <span aria-hidden="true">
                                <MoreHorizontal className="size-3.5" />
                            </span>
                        </button>
                    </Dropdown>
                )}
            </div>
        </article>
    );
}

export default function InspirationsPage() {
    const navigate = useNavigate();
    const showSources = useUserStore((state) => state.features.inspirationSourcesVisible);
    const handleUse = useCallback(
        (item: CreationInspiration) => {
            navigate("/create", { state: { inspirationPrompt: fillablePrompt(item), inspirationMode: item.mode } });
        },
        [navigate],
    );
    return (
        <WorkspacePage>
            <InspirationHall showSources={showSources} onUse={handleUse} />
        </WorkspacePage>
    );
}
