import { useEffect, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ArrowUpRight, Check, ChevronRight, Expand, Search, X, Zap } from "lucide-react";
import { getActiveUserScope } from "@/lib/user-scope";
import { AGENT_PINNED_SKILL_LIMIT } from "@/lib/canvas/agent-outbox";
import { addSkill, getSkill, listAddedSkills, type Skill } from "@/services/api/skills";
import { filterHomeStyles, guideBySkill, homeStyles, skillGuides, skillImage, type HomeStyle, type SkillGuide } from "./creation-agent-catalog";
import "./creation-agent-chooser.css";

export type AgentPanel = { kind: "skill"; preview?: SkillGuide } | { kind: "style"; preview?: HomeStyle };

type ChooserProps = {
    panel: AgentPanel | null;
    onPanel: (panel: AgentPanel | null) => void;
    onLibrary: (kind: AgentPanel["kind"]) => void;
    showSources: boolean;
    showSkills: boolean;
    canUseSkills: boolean;
    skills: Skill[];
    onSkill: (skill: Skill) => void;
    styleId?: string;
    onStyle: (style: HomeStyle) => void;
    onExample?: (example: string) => void;
};

export function ChoiceImage({ src }: { src?: string }) {
    const [failed, setFailed] = useState("");
    return src && src !== failed ? <img src={src} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(src)} /> : <Zap size={16} aria-hidden />;
}

function InstallSkill({ guide, onSkill, full }: { guide: SkillGuide; onSkill: (skill: Skill) => void; full: boolean }) {
    const client = useQueryClient();
    const scope = getActiveUserScope();
    const detail = useQuery({ queryKey: ["agent-entry", scope, "detail", guide.skillId], queryFn: () => getSkill(guide.skillId), retry: false });
    const install = useMutation({
        mutationFn: async () => {
            const { skill } = await addSkill(guide.skillId);
            if (!skill.isAdded || skill.skillId !== guide.skillId) throw new Error("未能确认技能已添加，请在技能库中核对");
            return skill;
        },
        onSuccess: () => client.invalidateQueries({ queryKey: ["agent-entry", scope] }),
    });
    const item = detail.data?.skill;
    if (detail.isError || (item && item.skillId !== guide.skillId))
        return (
            <button type="button" onClick={() => void detail.refetch()}>
                读取技能失败，重试
            </button>
        );
    return (
        <>
            {item && <small className="cae-source-skill">对应技能 · {item.skillName}</small>}
            {install.error && <span role="alert">{install.error.message}</span>}
            <button type="button" className="cae-apply" disabled={!item || full || install.isPending} onClick={() => (item?.isAdded ? onSkill(item) : install.mutate(undefined, { onSuccess: onSkill }))}>
                {full ? `最多选 ${AGENT_PINNED_SKILL_LIMIT} 个技能` : install.isPending ? "正在添加…" : !item ? "正在读取…" : item.isAdded ? "选用技能" : "添加并选用"}
            </button>
        </>
    );
}

function Preview({ item, showSources, onBack, children }: { item: SkillGuide | HomeStyle; showSources: boolean; onBack: () => void; children: ReactNode }) {
    return (
        <div className="cae-preview">
            <div className="cae-preview-image">
                <ChoiceImage src={item.imageUrl} />
            </div>
            <div className="cae-preview-info">
                <button className="cae-back" type="button" onClick={onBack}>
                    <ArrowLeft size={14} />
                    返回列表
                </button>
                <h3>{item.title}</h3>
                <p>{"prompt" in item ? item.prompt : item.description}</p>
                <p className="cae-example">例如，{item.example}</p>
                <div className="cae-preview-actions">{children}</div>
                <small>
                    示例图 ·{" "}
                    {showSources ? (
                        <a href={item.sourceUrl} target="_blank" rel="noreferrer">
                            {item.credit} ↗
                        </a>
                    ) : (
                        item.credit
                    )}{" "}
                    · CC BY 4.0
                </small>
            </div>
        </div>
    );
}

const categories = ["全部", ...new Set(homeStyles.map((s) => s.category))];

export function CreationAgentChooser({ panel, onPanel, onLibrary, onSkill, onStyle, onExample, styleId, skills, showSkills, canUseSkills, showSources }: ChooserProps) {
    const scope = getActiveUserScope();
    const mine = useQuery({ queryKey: ["agent-entry", scope, "installed"], queryFn: () => listAddedSkills(), enabled: canUseSkills, staleTime: 15_000 });
    const [search, setSearch] = useState("");
    const [filter, setFilter] = useState("全部");
    const root = useRef<HTMLDivElement>(null);
    const searchField = useRef<HTMLInputElement>(null);
    const kind = panel?.kind;
    const preview = panel?.preview;
    useEffect(() => {
        if (!kind) return;
        if (!preview && window.matchMedia("(pointer: fine)").matches) searchField.current?.focus({ preventScroll: true });
        else root.current?.focus({ preventScroll: true });
        root.current?.scrollIntoView({ block: "nearest" });
    }, [kind, preview]);

    const installed = canUseSkills ? (mine.data?.skills ?? []).filter((skill) => skill.isAdded) : [];
    const byId = new Map([...installed, ...skills].map((skill) => [skill.skillId, skill]));
    const selected = new Set(skills.map((skill) => skill.skillId));
    const full = skills.length >= AGENT_PINNED_SKILL_LIMIT;
    const term = search.trim().toLowerCase();
    const compact = !panel;
    const styles = compact ? homeStyles.slice(0, 5) : filterHomeStyles(filter, term);
    const options = compact
        ? skillGuides.slice(0, 5)
        : (filter === "我的" ? installed : filter === "已选" ? skills : [...skillGuides, ...installed.filter((s) => !guideBySkill.has(s.skillId))]).filter((item) =>
              [guideBySkill.get(item.skillId)?.title, byId.get(item.skillId)?.skillName, item.description, byId.get(item.skillId)?.description].join(" ").toLowerCase().includes(term),
          );
    const skillPanel = kind === "skill";
    const filters = skillPanel ? (canUseSkills ? ["全部", "我的", "已选"] : ["全部"]) : categories;
    const empty = skillPanel ? !options.length : !styles.length;

    return (
        <div className="cae-chooser" data-compact={compact} ref={root} tabIndex={-1} role="group" aria-label={compact ? "快捷选择" : skillPanel ? "选择技能" : "选择风格"}>
            {panel && (
                <div className="cae-filters">
                    <div className="cae-filter-list">
                        {filters.map((name) => (
                            <button
                                key={name}
                                type="button"
                                aria-pressed={!preview && filter === name}
                                onClick={() => {
                                    setFilter(name);
                                    if (preview) onPanel({ kind: panel.kind });
                                }}
                            >
                                {name === "全部" && skillPanel ? "推荐技能" : name === "已选" ? `已选 ${selected.size}/${AGENT_PINNED_SKILL_LIMIT}` : name}
                            </button>
                        ))}
                    </div>
                    <label className="cae-search">
                        <Search size={15} />
                        <input
                            ref={searchField}
                            type="search"
                            aria-label={skillPanel ? "搜索技能" : "搜索风格"}
                            placeholder={skillPanel ? "搜索技能" : "搜索风格、质感"}
                            value={search}
                            onKeyDown={(event) => {
                                if (event.nativeEvent.isComposing || event.keyCode === 229 || preview) return;
                                if (event.key === "ArrowDown" || (term && event.key === "Enter")) {
                                    event.preventDefault();
                                    const first = root.current?.querySelector<HTMLButtonElement>(".cae-style-card button, .cae-skill-list button");
                                    if (event.key === "ArrowDown") first?.focus();
                                    else if (!event.repeat) first?.click();
                                }
                            }}
                            onChange={(e) => {
                                setSearch(e.target.value);
                                if (preview) onPanel({ kind: panel.kind });
                            }}
                        />
                    </label>
                    <button className="cae-library" type="button" onClick={() => onLibrary(panel.kind)}>
                        {skillPanel ? (
                            "完整技能库"
                        ) : (
                            <span>
                                风格库<span className="cae-library-extra">与自定义</span>
                            </span>
                        )}
                        <ArrowUpRight size={14} />
                    </button>
                    <button type="button" className="cae-close" aria-label="收起选择面板" onClick={() => onPanel(null)}>
                        <X size={17} />
                    </button>
                </div>
            )}
            {panel && preview ? (
                <Preview item={preview} showSources={showSources} onBack={() => onPanel({ kind: panel.kind })}>
                    {onExample && (
                        <button
                            type="button"
                            onClick={() => {
                                if ("prompt" in preview) onStyle(preview);
                                onExample(preview.example);
                            }}
                        >
                            填入示例
                        </button>
                    )}
                    {"prompt" in preview && (
                        <button type="button" className="cae-apply" onClick={() => onStyle(preview)}>
                            选用风格
                        </button>
                    )}
                    {panel.kind === "skill" &&
                        panel.preview &&
                        (canUseSkills ? (
                            <InstallSkill key={panel.preview.skillId} guide={panel.preview} full={full} onSkill={onSkill} />
                        ) : (
                            <button type="button" className="cae-apply" onClick={() => onLibrary("skill")}>
                                登录使用技能
                            </button>
                        ))}
                </Preview>
            ) : (
                <>
                    {skillPanel && mine.isError && canUseSkills && (
                        <button type="button" onClick={() => void mine.refetch()}>
                            我的技能读取失败，点击重试
                        </button>
                    )}
                    {showSkills && (compact || skillPanel) && (
                        <div key={filter + term} className="cae-skill-list">
                            {options.map((item) => {
                                const id = item.skillId;
                                const guide = guideBySkill.get(id);
                                const skill = byId.get(id);
                                const title = guide?.title || skill?.skillName;
                                const description = guide?.description || skill?.description;
                                const active = selected.has(id);
                                return (
                                    <button key={id} type="button" aria-pressed={active} title={skill?.skillName || description} onClick={() => (skill ? onSkill(skill) : guide && onPanel({ kind: "skill", preview: guide }))}>
                                        <span className="cae-avatar">
                                            <ChoiceImage src={guide?.imageUrl || (skill && skillImage(skill))} />
                                        </span>
                                        <span className="cae-skill-copy">
                                            <strong>{title}</strong>
                                            {!compact && <small>{description}</small>}
                                        </span>
                                        {active ? <Check size={15} /> : !compact && <ChevronRight size={15} />}
                                    </button>
                                );
                            })}
                        </div>
                    )}
                    {(compact || kind === "style") && (
                        <div key={"styles" + filter + term} className="cae-style-list">
                            {styles.map((style) => (
                                <div key={style.id} className="cae-style-card" data-style={style.id}>
                                    <button type="button" aria-pressed={styleId === style.id} onClick={() => onStyle(style)}>
                                        <ChoiceImage src={style.imageUrl} />
                                        {styleId === style.id && <Check size={16} />}
                                        <span>
                                            {style.title}
                                            {!compact && <small>{style.description}</small>}
                                        </span>
                                    </button>
                                    <button type="button" className="cae-expand" aria-label={`预览${style.title}`} onClick={() => onPanel({ kind: "style", preview: style })}>
                                        <Expand size={14} />
                                    </button>
                                </div>
                            ))}
                        </div>
                    )}
                    {panel && empty && (
                        <div role="status" className="cae-no-results">
                            {filter === "我的" && mine.isLoading ? "正在加载技能…" : term ? "没找到匹配项，换个关键词试试" : filter === "我的" ? "暂无已添加的技能" : "还没有选用技能"}
                            <button
                                type="button"
                                onClick={() => {
                                    setFilter("全部");
                                    setSearch("");
                                }}
                            >
                                查看全部
                            </button>
                        </div>
                    )}
                </>
            )}
        </div>
    );
}
