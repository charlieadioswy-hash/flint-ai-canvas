import { useState, useEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router";
import { App, Popover } from "antd";
import { ArrowUp, Plus, X, LoaderCircle, Megaphone, BookOpen, Zap, Info } from "lucide-react";
import type { AiConfig } from "@/stores/use-config-store";
import { motionDefaults, motionThinkingConfig } from "./motion-defaults";
import { LockedThinkingControl } from "@/components/locked-thinking-control";
import { motionScope, saveProject, beginMotion } from "./motion-project";
import { motionLabels, type MotionKind } from "./motion-plan";
import { formatPlan, type FilmRatio } from "./motion-format";
import { MotionFormatPicker } from "./motion-format-picker";
import "./motion.css";
export function MotionEntry({ active, onLogin, config }: { active: boolean; onLogin: () => boolean; config: AiConfig }) {
    const location = useLocation();
    const [kind, setKind] = useState<MotionKind>(location.hash === "#motion-science" ? "science" : "ad");
    const science = kind === "science";
    const [drafts, setDrafts] = useState<Record<MotionKind, { brief: string; files: File[] }>>({ ad: { brief: "", files: [] }, science: { brief: "", files: [] } });
    const { brief, files } = drafts[kind];
    const setBrief = (brief: string) => setDrafts((prev) => ({ ...prev, [kind]: { ...prev[kind], brief } }));
    const setFiles = (files: File[]) => setDrafts((prev) => ({ ...prev, [kind]: { ...prev[kind], files } }));
    const [urls, setUrls] = useState<string[]>([]);
    const [busy, setBusy] = useState(false);
    const [panel, setPanel] = useState("");
    const open = panel === "effort";
    const setOpen = (v: boolean) => setPanel(v ? "effort" : "");
    const [ratio, setRatio] = useState<FilmRatio>("16:9");
    const [auto, setAuto] = useState(true);
    const [seconds, setSeconds] = useState(15);
    const { message } = App.useApp();
    const navigate = useNavigate();
    const scope = motionScope();
    const field = useRef<HTMLInputElement>(null);
    const area = useRef<HTMLTextAreaElement>(null);
    const lock = useRef(false);
    const live = useRef(false);
    const { model, imageModel, review } = active ? motionDefaults(config, files.length, ratio) : {};
    const cost = `素材将上传，按渠道计费：1 次策划、3 张独立分镜${review ? "、1 次视觉检查" : ""}。不调用视频模型。`;
    useEffect(() => {
        live.current = active;
        if (!active) setOpen(false);
        if (active) area.current?.focus({ preventScroll: true });
        return () => {
            live.current = false;
        };
    }, [active]);
    useEffect(() => {
        const u = files.map((f) => URL.createObjectURL(f));
        setUrls(u);
        return () => u.forEach((v) => URL.revokeObjectURL(v));
    }, [files]);
    function add(list: FileList | null) {
        if (!list?.length || busy || !onLogin()) return;
        const incoming = Array.from(list);
        if (incoming.length + files.length > 2) {
            void message.warning(science ? "最多上传两张科普插图" : "可使用一张产品图和一张可选 Logo");
            return;
        }
        if (incoming.some((f) => !["image/png", "image/jpeg", "image/webp"].includes(f.type) || f.size > 10 * 1024 * 1024)) {
            void message.warning("请选择 10 MB 以内的 JPG、PNG 或 WebP 图片");
            return;
        }
        setFiles([...files, ...incoming]);
    }
    async function start() {
        if (lock.current || (!brief.trim() && !files.length) || !onLogin()) return;
        if (!model || !imageModel) {
            void message.warning(files.length ? "暂无支持这些参考图的成片服务，请调整素材或联系管理员。" : "成片服务暂不可用，请稍后重试或联系管理员。");
            return;
        }
        lock.current = true;
        setBusy(true);
        setOpen(false);
        try {
            const { localMotionPlan, localSciencePlan } = await import("./motion-plan");
            const id = crypto.randomUUID();
            const prompt = brief.trim() || (science ? "请根据参考图中可确认的内容，编排一条知识科普视频。" : "根据上传的产品图，制作一条产品展示广告。");
            const title = brief.trim().split(/[，,。；;！!\n]/u)[0];
            const simple = title.length <= 12 && !/^(请|帮|为|制作|做|生成|我想)/.test(title);
            const name = simple && title ? title : files[0]?.name.replace(/\.[^.]+$/, "") || "";
            const plan = science
                ? localSciencePlan(brief)
                : localMotionPlan(
                      simple && title
                          ? brief
                                .trim()
                                .slice(title.length)
                                .replace(/^[，,。；;！!\n]/u, "")
                          : brief.trim(),
                      name,
                  );
            await saveProject(scope, { id, files, plan: formatPlan(plan, ratio, auto ? 15 : seconds), autoDuration: auto, versions: [], messages: [{ role: "user", text: prompt }], updated: Date.now() });
            if (!live.current || scope !== motionScope()) return;
            beginMotion(scope, id, model, imageModel);
            navigate("/motion/" + id);
        } catch (e) {
            void message.error(e instanceof Error ? e.message : "创建失败，请检查本地存储空间");
        } finally {
            lock.current = false;
            setBusy(false);
        }
    }
    if (!active) return null;
    return (
        <section
            className="fm-entry"
            onDragOver={(e) => {
                if (e.dataTransfer.types.includes("Files")) {
                    e.preventDefault();
                    e.stopPropagation();
                }
            }}
            onDrop={(e) => {
                e.preventDefault();
                e.stopPropagation();
                add(e.dataTransfer.files);
            }}
        >
            <div className="fm-type" role="group" aria-label="成片类型">
                {(["ad", "science"] as const).map((k) => (
                    <button
                        key={k}
                        type="button"
                        aria-pressed={k === kind}
                        disabled={busy}
                        onClick={() => {
                            setKind(k);
                            area.current?.focus({ preventScroll: true });
                        }}
                    >
                        {k === "ad" ? <Megaphone size={17} /> : <BookOpen size={17} />}
                        {motionLabels[k]}
                    </button>
                ))}
            </div>
            <input
                hidden
                type="file"
                multiple
                ref={field}
                accept="image/jpeg,image/png,image/webp"
                onChange={(e) => {
                    add(e.target.files);
                    e.target.value = "";
                }}
            />
            <div className="fm-assets">
                {urls.map((url, i) => (
                    <span key={url}>
                        <img src={url} alt={science ? `插图 ${i + 1}` : i ? "Logo" : "产品图"} />
                        <small>{science ? `插图 ${i + 1}` : i ? "Logo" : "产品图"}</small>
                        <button type="button" disabled={busy} aria-label="移除图片" onClick={() => setFiles(science ? files.filter((_, index) => index !== i) : i ? files.slice(0, 1) : [])}>
                            <X size={13} />
                        </button>
                    </span>
                ))}
                {files.length < 2 && (
                    <button
                        type="button"
                        disabled={busy}
                        aria-label={science ? "上传插图" : files.length ? "添加 Logo" : "上传产品图"}
                        title={science ? "上传科普插图（最多两张）" : "上传产品图，可再添加一张 Logo"}
                        onClick={() => {
                            if (onLogin()) field.current?.click();
                        }}
                    >
                        <Plus size={19} />
                        {files.length && !science ? "Logo" : "上传"}
                    </button>
                )}
            </div>
            <textarea
                ref={area}
                placeholder={science ? "上传插图或描述科普主题，例如：用动画讲清月亮为什么有阴晴圆缺" : "上传产品图或描述卖点，例如：为降噪耳机制作一支蓝色科技感广告"}
                disabled={busy}
                aria-label="代码成片需求"
                value={brief}
                maxLength={2000}
                onChange={(e) => setBrief(e.target.value)}
                onPaste={(e) => {
                    if (e.clipboardData.files.length) {
                        e.preventDefault();
                        add(e.clipboardData.files);
                    }
                }}
                onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                        e.preventDefault();
                        if (!e.repeat) void start();
                    }
                }}
            />
            <div className="fm-row">
                {model && <LockedThinkingControl thinking={motionThinkingConfig(config, model)} open={open} onOpenChange={setOpen} disabled={busy} />}
                <MotionFormatPicker open={panel} setOpen={setPanel} {...{ ratio, setRatio, auto, setAuto, seconds, setSeconds, busy }} />
                <Popover trigger={["click", "hover", "focus"]} content={<div className="fm-cost-copy">{cost}</div>}>
                    <button type="button" className="fm-cost" aria-label={cost}>
                        <Zap size={14} />
                        按量计费
                        <Info size={13} />
                    </button>
                </Popover>
                <button type="button" className="fm-submit" aria-label="开始代码成片" title={cost} disabled={busy || (!brief.trim() && !files.length)} onClick={() => void start()}>
                    {busy ? <LoaderCircle className="animate-spin" /> : <ArrowUp size={19} />}
                </button>
            </div>
        </section>
    );
}
