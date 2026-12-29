import { useCreationAgentModels } from "@/hooks/use-creation-agent-models";
import { useEffectiveConfig } from "@/stores/use-config-store";
import { ModelPicker } from "@/components/model-picker";
import { workspacePath, workspaceTeamId } from "@/lib/workspace-routes";
import { useTranslation } from "react-i18next";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { App } from "antd";
import { ArrowUp, ChevronDown, FolderOpen, LoaderCircle, Palette, Plus, X, Zap } from "lucide-react";
import { useNavigate } from "react-router";
import { useAuthEntry } from "@/hooks/use-auth-entry";
import { canvasDraftNavigationState, useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { useUserStore } from "@/stores/use-user-store";
import { hasRemoteUserDataSyncSession } from "@/services/user-data-sync";
import { useSkillLibraryAccess } from "@/lib/skill-access";
import type { Skill } from "@/services/api/skills";
import type { CanvasStylePreset } from "@/components/canvas/canvas-style-picker-modal";
import { agentAttachmentFileKey, checkAgentAttachmentFiles } from "@/lib/canvas/agent-composer-attachments";
import { AGENT_PINNED_SKILL_LIMIT, AGENT_PROMPT_MAX_CHARS } from "@/lib/canvas/agent-outbox";
import { queueCanvasAgentEntry } from "@/services/canvas-agent-entry";
import type { InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import { guideBySkill, homeStyles, skillImage } from "./creation-agent-catalog";
import { ChoiceImage, CreationAgentChooser, type AgentPanel } from "./creation-agent-chooser";

const Picker = lazy(() => import("@/components/canvas/asset-picker-modal").then((m) => ({ default: m.AssetPickerModal })));
const StylePicker = lazy(() => import("@/components/canvas/canvas-style-picker-modal").then((m) => ({ default: m.CanvasStylePickerModal })));
const SkillPicker = lazy(() => import("./creation-agent-skills"));
type Picture = { id: string; file: File; url: string };
export function CreationAgentEntry({ active = true, showSources = false }: { active?: boolean; showSources?: boolean }) {
    const { t } = useTranslation();
    const navigate = useNavigate();
    const { openAuth } = useAuthEntry();
    const { message } = App.useApp();
    const hydrated = useCanvasStore((s) => s.hydrated);
    const userIdAtRender = useUserStore((s) => s.user?.id);
    const config = useEffectiveConfig();
    const {models,preferred,issue} = useCreationAgentModels(config,active,userIdAtRender);
    const [picked,setPicked]=useState("");
    const model = picked || preferred;
    const modelIssue = issue || (picked && !models.includes(picked) ? "原模型已不可用，请重新选择" : "");

    const canUseSkills = useSkillLibraryAccess();
    const showSkills = canUseSkills || (!userIdAtRender && !workspaceTeamId);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const lock = useRef(false);
    const created = useRef<{ id: string; userId: string } | null>(null);
    const [text, setText] = useState("");
    const input = useRef<HTMLTextAreaElement>(null);
    const upload = useRef<HTMLInputElement>(null);
    const [files, setFiles] = useState<Picture[]>([]);
    const pictures = useRef<Picture[]>([]);
    const [picker, setPicker] = useState(false);
    const [loadingAsset, setLoadingAsset] = useState(false);
    const [drag, setDrag] = useState(false);
    const [skills, setSkills] = useState<Skill[]>([]);
    const selected = skills.map((skill) => skill.skillId);
    const [skillsOpen, setSkillsOpen] = useState(false);
    const [styleOpen, setStyleOpen] = useState(false);
    const [style, setStyle] = useState<CanvasStylePreset>();
    const [panel, setPanel] = useState<AgentPanel | null>(null);
    const entry = useRef<HTMLElement>(null);
    const example = guideBySkill.get(skills.at(-1)?.skillId || "")?.example || homeStyles.find((s) => s.id === style?.id)?.example;
    const closePanel = () => {
        setPanel(null);
        input.current?.focus({ preventScroll: true });
    };
    const fillExample = (value: string) => {
        if (!text.trim()) setText(value);
        closePanel();
    };
    const selectSkill = (skill: Skill) => {
        if (!canUseSkills || !skill.isAdded) return;
        if (selected.includes(skill.skillId)) setSkills(skills.filter((s) => s.skillId !== skill.skillId));
        else if (skills.length >= AGENT_PINNED_SKILL_LIMIT) {
            void message.warning(`最多选用 ${AGENT_PINNED_SKILL_LIMIT} 个技能，请先移除一个`);
            return;
        } else setSkills([...skills, skill]);
        closePanel();
    };
    useEffect(() => {
        if (!panel) return;
        const outside = (event: PointerEvent) => {
            if (!entry.current?.contains(event.target as Node)) setPanel(null);
        };
        document.addEventListener("pointerdown", outside);
        return () => document.removeEventListener("pointerdown", outside);
    }, [panel]);
    const alive = useRef(true);
    useEffect(() => {
        alive.current = true;
        return () => {
            alive.current = false;
            pictures.current.forEach((f) => URL.revokeObjectURL(f.url));
        };
    }, []);
    useEffect(() => {
        if (active) input.current?.focus({ preventScroll: true });
        else {
            setPanel(null);
            setPicker(false);
            setSkillsOpen(false);
            setStyleOpen(false);
            setDrag(false);
        }
    }, [active]);
    useEffect(() => {
        if (!canUseSkills) {
            setSkillsOpen(false);
            setSkills([]);
        }
    }, [canUseSkills]);
    const login = () => {
        if (userIdAtRender && userIdAtRender === useUserStore.getState().user?.id) return true;
        openAuth({ preferDialog: true });
        return false;
    };
    const add = (items: File[]) => {
        if (!alive.current || lock.current || !items.length || !login()) return;
        const prev = pictures.current;
        const check = checkAgentAttachmentFiles(items, {
            existingCount: prev.length,
            existingKeys: new Set(prev.map((f) => agentAttachmentFileKey(f.file))),
            maxBytes: Math.max(1, useUserStore.getState().runtimeLimits.resourceUploadMB || 50) * 1024 * 1024,
        });
        if (check.problems.length) void message.warning(check.problems.join("；"));
        pictures.current = [...prev, ...check.accepted.map((file) => ({ id: crypto.randomUUID(), file, url: URL.createObjectURL(file) }))];
        setFiles(pictures.current);
        input.current?.focus();
    };
    const pick = async (items: InsertAssetPayload[]) => {
        setPicker(false);
        setLoadingAsset(true);
        try {
            const { getImageBlob } = await import("@/services/image-storage");
            const chosen = await Promise.all(
                items.map(async (item) => {
                    if (item.kind !== "image") throw Error("请选择图片素材");
                    const blob = item.storageKey ? await getImageBlob(item.storageKey) : item.dataUrl.startsWith("data:image/") ? await fetch(item.dataUrl).then((r) => r.blob()) : null;
                    if (!blob) throw Error("无法读取图片，请换一张或从本地上传");
                    return new File([blob], item.originalFileName || item.title, { type: blob.type || item.mimeType, lastModified: 0 });
                }),
            );
            if (alive.current) add(chosen);
        } catch (e) {
            if (alive.current) void message.error(e instanceof Error ? e.message : "素材读取失败");
        } finally {
            if (alive.current) setLoadingAsset(false);
        }
    };
    const start = async () => {
        if (lock.current) return;
        if (!useUserStore.getState().user) {
            openAuth({ preferDialog: true });
            return;
        }
        if (!active || !text.trim() || loadingAsset || userIdAtRender !== useUserStore.getState().user?.id) return;
        if(modelIssue || !model){message.warning(modelIssue || "请选择思考模型");return;}
        const prompt = style ? `${text.trim()}\n\n${style.title}\n${style.prompt}` : text.trim();
        if (prompt.length > AGENT_PROMPT_MAX_CHARS) {
            message.warning("加入所选画风后超出字数限制，请精简创作需求");
            return;
        }
        lock.current = true;
        setBusy(true);
        setError("");
        const userId = useUserStore.getState().user?.id;
        try {
            if (!userId || !hasRemoteUserDataSyncSession()) throw new Error(t("create.agentEntry.sessionNotReady"));
            if (!hydrated) throw new Error(t("create.agentEntry.canvasRestoring"));
            if (created.current?.userId !== userId) created.current = null;
            if (!created.current) {
                const id = useCanvasStore.getState().createDraftProject(t("create.agentEntry.canvasTitle"));
                created.current = { id, userId };
            }
            if (useUserStore.getState().user?.id !== userId) return;
            queueCanvasAgentEntry(created.current.id, { model,text: prompt, files: files.map(({ id, file }) => ({ id, file })), skillIds: canUseSkills ? selected : [], autoSubmit: true });
            navigate(workspacePath(`/canvas/${encodeURIComponent(created.current.id)}?agent=1`), { state: canvasDraftNavigationState(created.current.id) });
            return;
        } catch (cause) {
            if (useUserStore.getState().user?.id === userId) {
                const detail = cause instanceof Error ? cause.message : t("create.agentEntry.startFailed");
                setError(detail);
                message.error(detail);
            }

            lock.current = false;
            setBusy(false);
        }
    };
    if (!active) return null;
    return (
        <section
            ref={entry}
            className="creation-agent-entry"
            data-drag={drag}
            aria-label={t("create.agentEntry.region")}
            onKeyDown={(event) => {
                if (panel && event.key === "Escape" && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    event.stopPropagation();
                    if (panel.preview) setPanel({ kind: panel.kind });
                    else closePanel();
                }
            }}
            onDragOver={(event) => {
                if (event.dataTransfer.types.includes("Files")) {
                    event.preventDefault();
                    event.stopPropagation();
                    setDrag(true);
                }
            }}
            onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDrag(false);
            }}
            onDrop={(event) => {
                if (event.dataTransfer.files.length) {
                    event.preventDefault();
                    event.stopPropagation();
                    setDrag(false);
                    add(Array.from(event.dataTransfer.files));
                }
            }}
        >
            <div className="cae-pictures">
                <input
                    hidden
                    type="file"
                    ref={upload}
                    accept="image/png,image/jpeg,image/webp,image/gif"
                    multiple
                    onChange={(e) => {
                        add(Array.from(e.target.files || []));
                        e.target.value = "";
                    }}
                />
                {files.map((pic, index) => (
                    <span className="cae-thumb" key={pic.id} title={pic.file.name}>
                        <span className="cae-picture-number">图片{index + 1}</span>
                        <img src={pic.url} alt={pic.file.name} />
                        <button
                            type="button"
                            aria-label={`移除 ${pic.file.name}`}
                            onClick={() => {
                                URL.revokeObjectURL(pic.url);
                                pictures.current = pictures.current.filter((f) => f.id !== pic.id);
                                setFiles(pictures.current);
                            }}
                        >
                            <X size={13} />
                        </button>
                    </span>
                ))}
                {canUseSkills &&
                    skills.map((skill) => (
                        <span className="cae-choice" key={skill.skillId}>
                            <button type="button" title={skill.skillName} onClick={() => setPanel({ kind: "skill" })}>
                                <ChoiceImage src={skillImage(skill)} />
                                <span>{guideBySkill.get(skill.skillId)?.title || skill.skillName}</span>
                            </button>
                            <button type="button" aria-label={`移除技能 ${skill.skillName}`} onClick={() => selectSkill(skill)}>
                                <X size={14} />
                            </button>
                        </span>
                    ))}
                {style && (
                    <span className="cae-choice">
                        <button type="button" title="更换风格" onClick={() => setPanel({ kind: "style" })}>
                            <ChoiceImage src={style.imageUrl} />
                            <span>{style.title}</span>
                        </button>
                        <button
                            type="button"
                            aria-label={`移除风格 ${style.title}`}
                            onClick={() => {
                                setStyle(undefined);
                                closePanel();
                            }}
                        >
                            <X size={14} />
                        </button>
                    </span>
                )}
                {example && !text.trim() && (
                    <button type="button" className="cae-fill" onClick={() => fillExample(example)}>
                        填入示例
                    </button>
                )}
            </div>
            <textarea
                ref={input}
                aria-label="Agent 创作需求"
                placeholder={example ? `例如，${example}` : showSkills ? "写下创意，或输入 / 选择技能…" : "描述你的创意，或选择一种画面风格…"}
                onFocus={() => setPanel(null)}
                value={text}
                maxLength={AGENT_PROMPT_MAX_CHARS}
                disabled={busy}
                onChange={(e) => setText(e.target.value)}
                onPaste={(e) => {
                    if (e.clipboardData.files.length) {
                        e.preventDefault();
                        e.stopPropagation();
                        add(Array.from(e.clipboardData.files));
                    }
                }}
                onKeyDown={(e) => {
                    if (e.key === "/" && !text && !e.nativeEvent.isComposing && !e.ctrlKey && !e.metaKey && !e.altKey) {
                        e.preventDefault();
                        setPanel({ kind: showSkills ? "skill" : "style" });
                        return;
                    }
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                        e.preventDefault();
                        if (text.trim() && !e.repeat) void start();
                    }
                }}
            />
            <div className="cae-tools">
                <button
                    className="cae-add"
                    type="button"
                    title="上传参考图，可拖入或粘贴"
                    aria-label="上传参考图"
                    disabled={busy || loadingAsset}
                    onClick={() => {
                        setPanel(null);
                        if (login()) upload.current?.click();
                    }}
                >
                    {loadingAsset ? <LoaderCircle className="animate-spin" /> : <Plus />}
                </button>
                {showSkills && (
                    <button type="button" aria-expanded={panel?.kind === "skill"} onClick={() => (panel?.kind === "skill" ? closePanel() : setPanel({ kind: "skill" }))}>
                        <Zap />
                        技能
                        <ChevronDown />
                    </button>
                )}
                <button type="button" aria-expanded={panel?.kind === "style"} onClick={() => (panel?.kind === "style" ? closePanel() : setPanel({ kind: "style" }))}>
                    <Palette />
                    风格
                    <ChevronDown />
                </button>
                <button
                    type="button"
                    onClick={() => {
                        setPanel(null);
                        if (login()) setPicker(true);
                    }}
                    disabled={loadingAsset}
                >
                    <FolderOpen />
                    资产
                </button>
                {userIdAtRender && <div className="cae-thinking" role="group" aria-label="思考模型">
                    <ModelPicker showSelectedTags config={config} value={models.includes(model)?model:""} capability="text" modelFilter={m=>models.includes(m)} onChange={setPicked} disabled={busy||!models.length} placeholder={modelIssue||"选择思考模型"} variant="creation" fullWidth showSelectedPrice={false} showOptionPrices />
                </div>}
                <span className="cae-hint">Enter 发送 · Shift + Enter 换行</span>
                <button type="button" className="cae-send" title="发送到新画布" aria-label="发送给 Agent" disabled={!!modelIssue || !text.trim() || busy || loadingAsset || (!hydrated && !!userIdAtRender)} onClick={() => void start()}>
                    {busy ? <LoaderCircle className="animate-spin" /> : <ArrowUp />}
                </button>
            </div>
            <CreationAgentChooser
                key={panel?.kind || "quick"}
                panel={panel}
                onPanel={(next) => (next ? setPanel(next) : closePanel())}
                showSources={showSources}
                showSkills={showSkills}
                canUseSkills={canUseSkills}
                skills={skills}
                onSkill={selectSkill}
                styleId={style?.id}
                onStyle={(preset) => {
                    setStyle(preset);
                    closePanel();
                }}
                onExample={text.trim() ? undefined : fillExample}
                onLibrary={(kind) => {
                    setPanel(null);
                    if (kind === "skill" && !login()) return;
                    if (kind === "skill" && canUseSkills) setSkillsOpen(true);
                    if (kind === "style") setStyleOpen(true);
                }}
            />
            {error && (
                <p className="creation-agent-error" role="alert">
                    {error}
                </p>
            )}
            <Suspense fallback={null}>
                {canUseSkills && skillsOpen && (
                    <SkillPicker
                        selected={skills}
                        onChange={setSkills}
                        onClose={() => {
                            setSkillsOpen(false);
                            closePanel();
                        }}
                    />
                )}
                {styleOpen && (
                    <StylePicker
                        open
                        gallery={homeStyles}
                        requestLogin={
                            userIdAtRender
                                ? undefined
                                : () => {
                                      setStyleOpen(false);
                                      login();
                                  }
                        }
                        value={style?.id}
                        currentProfile={style?.profile}
                        onClose={() => setStyleOpen(false)}
                        onSelect={(preset) => {
                            setStyle(preset);
                            setStyleOpen(false);
                            closePanel();
                        }}
                    />
                )}
            </Suspense>
            {picker && (
                <Suspense fallback={null}>
                    <Picker open imagesOnly multiple onClose={() => setPicker(false)} onInsert={pick} />
                </Suspense>
            )}
        </section>
    );
}
