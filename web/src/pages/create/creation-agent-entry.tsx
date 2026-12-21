import { workspacePath } from "@/lib/workspace-routes";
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
import { AGENT_PROMPT_MAX_CHARS } from "@/lib/canvas/agent-outbox";
import { queueCanvasAgentEntry } from "@/services/canvas-agent-entry";
import type { InsertAssetPayload } from "@/components/canvas/asset-picker-modal";

const Picker = lazy(() => import("@/components/canvas/asset-picker-modal").then((m) => ({ default: m.AssetPickerModal })));
const StylePicker = lazy(() => import("@/components/canvas/canvas-style-picker-modal").then((m) => ({ default: m.CanvasStylePickerModal })));
const SkillPicker = lazy(() => import("./creation-agent-skills"));
type Picture = { id: string; file: File; url: string };
export function CreationAgentEntry({ active = true }: { active?: boolean }) {
    const { t } = useTranslation();
    const navigate = useNavigate();
    const { openAuth } = useAuthEntry();
    const { message } = App.useApp();
    const hydrated = useCanvasStore((s) => s.hydrated);
    const userIdAtRender = useUserStore((s) => s.user?.id);
    const canUseSkills = useSkillLibraryAccess();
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
            queueCanvasAgentEntry(created.current.id, { text: prompt, files: files.map(({ id, file }) => ({ id, file })), skillIds: canUseSkills ? selected : [], autoSubmit: true });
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
            className="creation-agent-entry"
            data-drag={drag}
            aria-label={t("create.agentEntry.region")}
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
                <button
                    className="cae-add"
                    type="button"
                    title="上传参考图，可拖入或粘贴"
                    aria-label="上传参考图"
                    disabled={busy || loadingAsset}
                    onClick={() => {
                        if (login()) upload.current?.click();
                    }}
                >
                    {loadingAsset ? <LoaderCircle className="animate-spin" /> : <Plus />}
                </button>
                {files.map((pic) => (
                    <span className="cae-thumb" key={pic.id}>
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
                        <button key={skill.skillId} type="button" className="cae-skill" title="移除技能" onClick={() => setSkills((prev) => prev.filter((s) => s.skillId !== skill.skillId))}>
                            <Zap size={14} />
                            {skill.skillName}
                            <X size={14} />
                        </button>
                    ))}
                {style && (
                    <button className="cae-skill" type="button" title="移除风格" onClick={() => setStyle(undefined)}>
                        <Palette size={14} />
                        {style.title}
                        <X size={14} />
                    </button>
                )}
            </div>
            <textarea
                ref={input}
                aria-label="Agent 创作需求"
                placeholder="说说你的创意，或上传参考图，让 Agent 帮你完成创作…"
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
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                        e.preventDefault();
                        if (text.trim() && !e.repeat) void start();
                    }
                }}
            />
            <div className="cae-tools">
                {canUseSkills && (
                    <button
                        type="button"
                        onClick={() => {
                            if (login()) setSkillsOpen(true);
                        }}
                    >
                        <Zap />
                        技能
                        <ChevronDown />
                    </button>
                )}
                <button
                    type="button"
                    onClick={() => {
                        if (login()) setStyleOpen(true);
                    }}
                >
                    <Palette />
                    风格
                    <ChevronDown />
                </button>
                <button
                    type="button"
                    onClick={() => {
                        if (login()) setPicker(true);
                    }}
                    disabled={loadingAsset}
                >
                    <FolderOpen />
                    资产
                </button>
                <span className="cae-hint">Enter 发送 · Shift + Enter 换行</span>
                <button type="button" className="cae-send" title="发送到新画布" aria-label="发送给 Agent" disabled={!text.trim() || busy || loadingAsset || (!hydrated && !!userIdAtRender)} onClick={() => void start()}>
                    {busy ? <LoaderCircle className="animate-spin" /> : <ArrowUp />}
                </button>
            </div>
            {error && (
                <p className="creation-agent-error" role="alert">
                    {error}
                </p>
            )}
            <Suspense fallback={null}>
                {canUseSkills && skillsOpen && <SkillPicker selected={skills} onChange={setSkills} onClose={() => setSkillsOpen(false)} />}
                {styleOpen && (
                    <StylePicker
                        open
                        value={style?.id}
                        currentProfile={style?.profile}
                        onClose={() => setStyleOpen(false)}
                        onSelect={(preset) => {
                            setStyle(preset);
                            setStyleOpen(false);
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
