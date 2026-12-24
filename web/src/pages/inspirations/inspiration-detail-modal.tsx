import { Button, Dropdown } from "antd";
import { Copy, ExternalLink, Heart, Pencil, Trash2, ArrowUpRight, Maximize2, Minimize2, ChevronLeft, ChevronRight, X, MoreHorizontal, Image as Picture, Film, Type, Lightbulb, Layers } from "lucide-react";
import { useRef, useState, useId } from "react";

import { Tooltip } from "@/components/ui/base/tooltip";
import { AppModal } from "@/components/ui/product/app-modal";
import { InspirationCover } from "./inspiration-cover";
import { InspirationVideo, videoOf } from "./inspiration-video";
export { InspirationCover } from "./inspiration-cover";
import { catalogIdOf, inspirationSourceOf, type CreationInspiration } from "@/lib/inspirations/catalog";
import { editorialPickOf } from "@/lib/inspirations/editorial-picks";
import { isCustomInspiration } from "@/lib/inspirations/resolve";
import { modeLabels } from "@/pages/create/creation-types";

type DetailProps = {
    item: CreationInspiration | null;
    categoryLabel: (item: CreationInspiration) => string;
    showSources: boolean;
    favorite: boolean;
    onClose: () => void;
    onUse: (item: CreationInspiration) => void;
    onEdit: (item: CreationInspiration) => void;
    onDelete: (item: CreationInspiration) => void;
    onToggleFavorite: (item: CreationInspiration) => void;
    onCopy: (text: string, label: string) => void;
    position: number;
    items: readonly CreationInspiration[];
    onStep: (delta: number) => void;
    hidden: boolean;
    onRestore: () => void;
};

export function InspirationDetailModal(props: DetailProps) {
    const { item, onClose } = props;
    const [usingPrompt, setUsingPrompt] = useState(false);
    const [expanded, setExpanded] = useState(false);
    const [menuOpen, setMenuOpen] = useState(false);
    const titleId = useId();
    const dialogBody = useRef<HTMLDivElement>(null);
    const close = () => {
        setExpanded(false);
        setMenuOpen(false);
        onClose();
    };
    const video = item && videoOf(item);
    const canStep = props.position >= 0 && props.items.length > 1;
    const start = Math.max(0, Math.min(props.position - 2, props.items.length - 5));
    function step(delta: number) {
        if (!canStep || props.position + delta < 0 || props.position + delta >= props.items.length) return;
        dialogBody.current?.focus({ preventScroll: true });
        props.onStep(delta);
    }
    const ExpandIcon = expanded ? Minimize2 : Maximize2;
    return (
        <AppModal
            open={!!item}
            centered
            width="min(1320px, calc(100vw - 32px))"
            title={null}
            aria-labelledby={titleId}
            footer={null}
            flush
            closable={false}
            keyboard={!expanded && !menuOpen}
            onCancel={close}
            focusable={{ focusTriggerAfterClose: !usingPrompt }}
            afterOpenChange={(visible) => {
                if (visible) {
                    setUsingPrompt(false);
                    dialogBody.current?.focus({ preventScroll: true });
                } else {
                    setExpanded(false);
                    setMenuOpen(false);
                }
            }}
        >
            {item && (
                <div
                    ref={dialogBody}
                    tabIndex={-1}
                    className="inspiration-detail-layout"
                    data-expanded={expanded}
                    data-strip={canStep && !expanded}
                    data-video={!!video}
                    onKeyDown={(e) => {
                        if (e.defaultPrevented || menuOpen || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.nativeEvent.isComposing) return;
                        if (e.key === "Escape" && expanded) {
                            e.stopPropagation();
                            setExpanded(false);
                            return;
                        }
                        if (!canStep || !(e.target instanceof HTMLElement) || e.target.closest("video,input,textarea,select,[contenteditable=true],[role=menu],[role=group]") || window.getSelection()?.toString()) return;
                        if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                            e.preventDefault();
                            step(e.key === "ArrowLeft" ? -1 : 1);
                        }
                    }}
                >
                    <div className="inspiration-detail-cover">
                        <div className="inspiration-detail-art" key={catalogIdOf(item) + item.image}>
                            {item.image && <img className="inspiration-detail-ambient" src={item.image} referrerPolicy="no-referrer" alt="" />}
                            {video ? <InspirationVideo key={video} item={item} src={video} /> : <InspirationCover image={item.image} alt={item.title} />}
                        </div>
                        <div className="inspiration-detail-viewbar">
                            <button className="inspiration-detail-glass" type="button" aria-label={expanded ? "还原预览" : "放大预览"} title={expanded ? "还原预览 (Esc)" : "放大预览"} aria-pressed={expanded} onClick={() => setExpanded(!expanded)}>
                                <ExpandIcon size={17} />
                            </button>
                            {canStep && !expanded && (
                                <nav className="inspiration-detail-strip" aria-label="相邻灵感">
                                    {props.items.slice(start, start + 5).map((entry, index) => (
                                        <button key={catalogIdOf(entry)} type="button" title={entry.title} aria-label={`查看灵感：${entry.title}`} aria-current={start + index === props.position} onClick={() => step(start + index - props.position)}>
                                            <InspirationCover image={entry.image} />
                                        </button>
                                    ))}
                                </nav>
                            )}
                            {canStep && (
                                <div className="inspiration-detail-pager">
                                    <button aria-label="上一条灵感" title="上一条（←）" type="button" disabled={props.position === 0} onClick={() => step(-1)}>
                                        <ChevronLeft size={18} />
                                    </button>
                                    <span aria-live="polite" aria-atomic="true">
                                        {props.position + 1} <i>/</i> {props.items.length}
                                    </span>
                                    <button aria-label="下一条灵感" title="下一条（→）" type="button" disabled={props.position === props.items.length - 1} onClick={() => step(1)}>
                                        <ChevronRight size={18} />
                                    </button>
                                </div>
                            )}
                        </div>
                        {expanded && (
                            <span className="inspiration-detail-zoom-title" id={titleId}>
                                {item.title}
                            </span>
                        )}
                    </div>
                    <DetailPanel
                        {...props}
                        item={item}
                        key={catalogIdOf(item)}
                        titleId={expanded ? undefined : titleId}
                        menuOpen={menuOpen}
                        setMenuOpen={setMenuOpen}
                        onUse={(choice) => {
                            setUsingPrompt(true);
                            props.onUse(choice);
                        }}
                    />
                    <button type="button" className="inspiration-detail-dismiss" aria-label="关闭灵感详情" onClick={close}>
                        <X size={18} />
                    </button>
                </div>
            )}
        </AppModal>
    );
}

function DetailPanel({
    item,
    categoryLabel,
    favorite,
    onToggleFavorite,
    onCopy,
    onEdit,
    onDelete,
    onUse,
    showSources,
    hidden,
    onRestore,
    titleId,
    menuOpen,
    setMenuOpen,
}: DetailProps & { item: CreationInspiration; titleId: string | undefined; menuOpen: boolean; setMenuOpen: (open: boolean) => void }) {
    const [original, setOriginal] = useState(false);
    const pick = editorialPickOf(item);
    const custom = isCustomInspiration(catalogIdOf(item));
    const source = showSources ? inspirationSourceOf(item) : null;
    const bilingual = Boolean(item.promptZh && item.prompt && item.prompt !== item.promptZh);
    const prompt = original ? item.prompt : item.promptZh || item.prompt;
    const label = original ? "提示词 · 原文" : pick ? "参考创作提示词" : item.promptZh ? "提示词 · 中文" : "提示词";
    const ModeIcon = item.mode === "video" ? Film : item.mode === "text" ? Type : Picture;
    const sourceName = source?.name ?? (item.sourceId && item.sourceId !== "original" ? (source?.label ?? "未标注来源") : "原创");
    const category = categoryLabel(item);
    const tags = [...new Set(item.tags ?? [])];
    return (
        <div className="inspiration-detail-panel">
            <div className="inspiration-detail-toolbar">
                <div className="inspiration-detail-meta">
                    <ModeIcon size={15} />
                    <span>{item.mode === "video" && !videoOf(item) ? "视频提示词 · 仅封面" : modeLabels[item.mode] + "灵感"}</span>
                    {item.ratio && <span>{item.ratio}</span>}
                </div>
                <Tooltip title={favorite ? "取消收藏" : "收藏"}>
                    <button type="button" className="inspiration-icon-button" data-icon-only aria-label={favorite ? "取消收藏灵感" : "收藏灵感"} aria-pressed={favorite} onClick={() => onToggleFavorite(item)}>
                        <span>
                            <Heart size={18} fill={favorite ? "currentColor" : "none"} />
                        </span>
                    </button>
                </Tooltip>
                <Dropdown
                    open={menuOpen}
                    onOpenChange={setMenuOpen}
                    trigger={["click"]}
                    placement="bottomRight"
                    menu={{
                        items: [{ key: "edit", icon: <Pencil size={15} />, label: "编辑灵感" }, hidden ? { key: "restore", label: "恢复显示" } : { key: "delete", icon: <Trash2 size={15} />, label: custom ? "删除灵感" : "从库中隐藏", danger: true }],
                        onClick: ({ key }) => {
                            setMenuOpen(false);
                            if (key === "edit") onEdit(item);
                            else if (key === "restore") onRestore();
                            else onDelete(item);
                        },
                    }}
                >
                    <button type="button" className="inspiration-icon-button" data-icon-only aria-label="更多灵感操作" aria-expanded={menuOpen}>
                        <span>
                            <MoreHorizontal size={19} />
                        </span>
                    </button>
                </Dropdown>
            </div>
            <div className="inspiration-detail-content thin-scrollbar">
                <header className="inspiration-detail-heading">
                    <h2 id={titleId}>{item.title}</h2>
                    {item.description && item.description !== prompt && !/(?:…|\.\.\.)$/.test(item.description.trim()) && <p>{item.description}</p>}
                    <div className="inspiration-detail-tags">
                        {category && category !== "未分类" && <span>{category}</span>}
                        {tags.map((tag) => (
                            <span key={tag}>#{tag}</span>
                        ))}
                    </div>
                </header>
                {pick && (
                    <div className="inspiration-detail-note">
                        <Layers size={15} />
                        <div>
                            <b>所需素材</b>
                            <p>{pick.input}</p>
                        </div>
                    </div>
                )}
                <section className="inspiration-detail-prompt">
                    <div className="inspiration-detail-prompt-head">
                        <h3>{pick ? "参考创作提示词" : "提示词"}</h3>
                        {bilingual && (
                            <div role="group" aria-label="提示词语言" className="inspiration-detail-languages">
                                <button type="button" aria-pressed={!original} onClick={() => setOriginal(false)}>
                                    中文
                                </button>
                                <button type="button" aria-pressed={original} onClick={() => setOriginal(true)}>
                                    原文
                                </button>
                            </div>
                        )}
                    </div>
                    <div className="inspiration-prompt-block" dir="auto">
                        {prompt}
                    </div>
                </section>
                {pick && (
                    <div className="inspiration-detail-note">
                        <Lightbulb size={16} />
                        <div>
                            <b>创作建议</b>
                            <p>{pick.tip}</p>
                        </div>
                    </div>
                )}
                {showSources && (
                    <div className="inspiration-detail-credit">
                        {pick ? (
                            <>
                                <strong>
                                    {pick.platform} · {pick.evidence} · {pick.referenceDate}
                                </strong>
                                <p>{pick.credit}</p>
                                {pick.links.map((link) => (
                                    <a key={link.url} href={link.url} target="_blank" rel="noopener noreferrer">
                                        {link.label}
                                        <ExternalLink size={12} />
                                    </a>
                                ))}
                            </>
                        ) : (
                            <span>
                                来源：{sourceName}
                                {item.credit ? ` · ${item.credit}` : ""}
                            </span>
                        )}
                        {item.sourceUrl && (
                            <a href={item.sourceUrl} target="_blank" rel="noopener noreferrer">
                                查看原页
                                <ExternalLink size={12} />
                            </a>
                        )}
                    </div>
                )}
            </div>
            <div className="inspiration-detail-footer">
                <Button icon={<Copy size={16} />} onClick={() => onCopy(prompt, label)}>
                    复制提示词
                </Button>
                <button type="button" className="inspiration-remix" onClick={() => onUse(original ? { ...item, promptZh: undefined } : item)}>
                    <ArrowUpRight size={17} /> 做同款
                </button>
            </div>
        </div>
    );
}
