import { MotionResult } from "./motion-result";
import { MotionComposer, type MotionEdit } from "./motion-composer";
import { formatPlan } from "./motion-format";
import { MotionWorkflow, type MotionStep } from "./motion-workflow";
import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router";
import { App } from "antd";
import { Plus, ArrowLeft, Clapperboard, Download, RotateCcw, Trash2, X, LoaderCircle } from "lucide-react";
import { modelOptionName, useEffectiveConfig, selectableModelsByCapability } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import { recentProjects, loadProject, saveProject, removeProject, motionScope, takeMotion, type MotionProject } from "./motion-project";
import { motionLabels, editMotionPlan, validateMotionPlan, requestMotionPlan, type MotionPlan } from "./motion-plan";
import { splitSheet, failedShot, recoverShot, shootFrame, inspectFrames } from "./motion-production";
import { motionDefaults } from "./motion-defaults";
import { scoreStyle } from "./motion-render";
import { renderProject } from "./motion-export";
import "./motion.css";

export default function MotionStudio() {
    const { id } = useParams();
    const uid = useUserStore((s) => s.user?.id);
    return uid && id ? <Project key={uid + ":" + id} id={id} /> : null;
}
function Project({ id }: { id: string }) {
    const scope = motionScope();
    const nav = useNavigate();
    const { modal, message } = App.useApp();
    const config = useEffectiveConfig();
    const models = selectableModelsByCapability(config, "text");
    const [choice, setChoice] = useState(config.textModel);
    const model = models.includes(choice) ? choice : models[0];
    const [item, setItem] = useState<MotionProject | null>(null);
    const [recent, setRecent] = useState<Awaited<ReturnType<typeof recentProjects>>>([]);
    useEffect(() => {
        let active = true;
        void recentProjects(scope)
            .then((rows) => {
                if (active) setRecent(rows);
            })
            .catch(() => {
                if (active) setRecent([]);
            });
        return () => {
            active = false;
        };
    }, [scope]);
    const science = item?.plan.kind === "science";
    const home = science ? "/create?conversation=home#motion-science" : "/create?conversation=home#motion";
    const [images, setImages] = useState<HTMLImageElement[]>([]);
    const [shots, setShots] = useState<HTMLImageElement[]>([]);
    const [error, setError] = useState("");
    const [useAnimation, setUseAnimation] = useState(false);
    const [newModel, setNewModel] = useState("");
    const [failure, setFailure] = useState<{ index: number; reason: string } | null>(null);
    const [progress, setProgress] = useState<number | null>(null);
    const [status, setStatus] = useState("");
    const [step, setStep] = useState<MotionStep>(null);
    const [loading, setLoading] = useState(true);
    const log = useRef<HTMLDivElement>(null);
    const controller = useRef<AbortController | null>(null);
    const alive = useRef(false);
    const incomplete = !!item?.imageModel && shots.length < 3;
    const busy = !!status || progress !== null;
    const valid = () => alive.current && motionScope() === scope;
    const imageUrls = useRef<string[]>([]);
    async function readShot(file: File) {
        const img = new Image();
        img.src = URL.createObjectURL(file);
        imageUrls.current.push(img.src);
        await img.decode();
        return img;
    }
    const layers = useMemo(() => {
        if (!shots.length) return images;
        const result = images.slice();
        shots.forEach((pic, i) => (result[i + 2] = pic));
        return result;
    }, [images, shots]);
    useEffect(
        () => () => {
            for (const url of imageUrls.current) URL.revokeObjectURL(url);
            imageUrls.current = [];
        },
        [],
    );
    useEffect(() => {
        alive.current = true;
        let disposed = false;
        const urls: string[] = [];
        void (async () => {
            try {
                const data = await loadProject(scope, id);
                if (disposed || !valid()) return;
                if (!data) throw Error("此账号在当前浏览器没有这份工程，请返回创作页。");
                validateMotionPlan(data.plan);
                const pics = await Promise.all(
                    data.files.map(async (f) => {
                        const img = new Image();
                        img.src = URL.createObjectURL(f);
                        urls.push(img.src);
                        await img.decode();
                        return img;
                    }),
                );
                if (disposed || !valid()) return;
                const savedShots = await Promise.all((data.frames || []).map((f) => readShot(f.file)));
                if (disposed || !valid()) return;
                setShots(savedShots);
                setImages(pics);
                setItem(data);
                setLoading(false);
                const selected = takeMotion(scope, id);
                if (selected) {
                    setChoice(selected.model);
                    await revise(data, data.messages[0].text, selected.model, { imageModel: selected.imageModel });
                } else {
                    setChoice(motionDefaults(config, data.files.length, data.plan.ratio).model || config.textModel);
                }
            } catch (e) {
                if (!disposed) {
                    setLoading(false);
                    setError(e instanceof Error ? e.message : "工程读取失败");
                }
            }
        })();
        return () => {
            disposed = true;
            alive.current = false;
            controller.current?.abort();
            urls.forEach((url) => URL.revokeObjectURL(url));
        };
    }, [id, scope]);
    useEffect(() => {
        if (log.current) log.current.scrollTop = log.current.scrollHeight;
    }, [item, status, error]);
    async function commit(base: MotionProject, next: MotionPlan, question: string, answer: string, undo = false) {
        const changed = {
            ...base,
            plan: validateMotionPlan(next),
            updated: Date.now(),
            versions: undo ? base.versions.slice(0, -1) : [...base.versions.slice(-9), base.plan],
            messages: [...base.messages, ...(question ? [{ role: "user" as const, text: question }] : []), { role: "assistant" as const, text: answer }],
        };
        await saveProject(scope, changed);
        if (valid()) {
            setItem(changed);
            setError("");
        }
    }
    async function produce(start: MotionProject, selected: string, signal: AbortSignal, recoverOnly: boolean) {
        setStep("images");
        let project = start;
        const save = async () => {
            signal.throwIfAborted();
            await saveProject(scope, project);
            if (valid()) setItem(project);
        };
        await save();
        for (let i = project.frames?.length ?? 0; i < 3; i++) {
            if (!valid() || signal.aborted) return;
            setStatus(recoverOnly ? "正在找回素材" : "正在调用图像生成");
            const shot = recoverOnly ? await recoverShot(project, signal) : await shootFrame(project, config, signal);
            if (!shot) {
                setError("未查到这一幕的现有任务。请确认费用后再继续制作。");
                return;
            }
            if (!valid() || signal.aborted) return;
            const batch = project.paired && i === 1 ? await splitSheet(shot, signal) : [shot];
            const decoded = await Promise.all(batch.map((f) => readShot(f.file)));
            if (!valid() || signal.aborted) return;
            project = { ...project, frames: [...(project.frames || []), ...batch], updated: Date.now() };
            await save();
            if (!valid()) return;
            setShots((current) => [...current, ...decoded]);
            if (batch.length === 2) break;
        }
        if (recoverOnly) {
            setError("");
            return;
        }
        setStatus("正在检查画面");
        setStep("review");
        let checkedFrames = false;
        let review = "未完成视觉检查，请人工核对画面。";
        try {
            const checked = await inspectFrames(project, { ...config, textModel: selected! }, signal);
            if (typeof checked === "string") review = checked;
            else {
                review = checked.note;
                checkedFrames = true;
                const planned = structuredClone(project.plan);
                planned.scenes.forEach((s, i) => {
                    if (s.shot) s.shot.layout = checked.layouts[i];
                });
                project = { ...project, plan: planned };
            }
        } catch {
            signal.throwIfAborted();
        }
        if (!valid()) return;
        const tools = "已调用 AI 编排、图像生成" + (checkedFrames ? "、视觉检查" : "");
        project = { ...project, review, reviewed: checkedFrames, updated: Date.now(), messages: [...project.messages, { role: "assistant", text: tools }] };
        await save();
    }
    async function resumeFilm(recoverOnly: boolean, retry = false, paired = false) {
        if (!item || !item.imageModel || controller.current || !valid()) return;
        const abort = new AbortController();
        controller.current = abort;
        setError("");
        setStatus("正在查询任务");
        setStep("images");
        try {
            const failed = await failedShot(item, abort.signal);
            if (!valid() || abort.signal.aborted) return;
            if (failed && !retry) {
                setFailure(failed);
                setError(failed.reason);
                return;
            }
            if (retry) {
                if (!failed || failed.index !== failure?.index) throw Error("任务状态已变化，请先查回已有分镜。");
                const revisions = [...(item.shotAttempts || [])];
                revisions[failed.index] = (revisions[failed.index] || 0) + 1;
                setFailure(null);
                await produce({ ...item, paired, shotAttempts: revisions, imageModel: newModel || item.imageModel }, model, abort.signal, false);
            } else await produce(item, model, abort.signal, recoverOnly);
        } catch (err) {
            if (valid()) setError(err instanceof Error ? err.message : "未能取回分镜。");
        } finally {
            controller.current = null;
            if (valid()) {
                setStep(null);
                setStatus("");
            }
        }
    }
    async function revise(base: MotionProject, text: string, selected: string | undefined, options: { imageModel?: string; edit?: MotionEdit }) {
        const { imageModel, edit } = options;
        const initial = !edit;
        if (controller.current || (!text.trim() && !edit) || !valid()) return;
        const abort = new AbortController();
        controller.current = abort;
        setError("");
        setStatus("正在处理修改…");
        try {
            const previous = edit ? formatPlan(base.plan, edit.ratio, edit.auto ? (base.plan.duration ?? 15) : edit.seconds) : base.plan;
            const refs = edit?.files.length ? edit.files : undefined;
            const question = text || (refs ? "参考上传的图片调整文案和节奏" : `调整为 ${edit?.ratio} · ${edit?.auto ? "自动时长" : edit?.seconds + " 秒"}`);
            const fixed = initial || refs ? null : !text ? previous : editMotionPlan(previous, text);
            if (!fixed && selected) setStep("plan");
            if (!fixed && !selected) throw Error("暂无可用的编排模型，请直接指定要修改的文字、时长或颜色。");
            const next =
                fixed ??
                (await requestMotionPlan({
                    ratio: previous.ratio,
                    duration: (edit ? edit.auto : base.autoDuration) ? "auto" : previous.duration,
                    direct: !!imageModel,
                    kind: base.plan.kind,
                    prompt: question,
                    previous: initial ? undefined : previous,
                    images: refs ?? base.files,
                    config: { ...config, textModel: selected!, model: selected! },
                    signal: abort.signal,
                    onProgress: () => {
                        if (valid() && !abort.signal.aborted) setStatus("正在调用 AI 编排");
                    },
                }));
            if (!valid() || abort.signal.aborted) return;
            if (imageModel) {
                const signal = abort.signal;
                const project: MotionProject = { ...base, plan: next, frames: [], imageModel, updated: Date.now() };
                await produce(project, selected!, signal, false);
            } else await commit({ ...base, autoDuration: edit?.auto ?? base.autoDuration }, next, initial ? "" : question, fixed ? "已更新成片" : "已调用 AI 编排");
        } catch (e) {
            if (valid()) {
                setError(abort.signal.aborted ? "已停止等待，保留当前版本。" : (e instanceof Error ? e.message : "编排失败") + "。已保留当前版本。");
            }
        } finally {
            controller.current = null;
            if (valid()) {
                setStep(null);
                setStatus("");
            }
        }
    }
    async function undoChange(next: MotionPlan) {
        if (!item || controller.current) return;
        controller.current = new AbortController();
        setStatus("正在保存…");
        try {
            await commit(item, next, "", "已撤销修改", true);
        } catch (e) {
            setError(e instanceof Error ? e.message : "保存失败");
        } finally {
            controller.current = null;
            setStatus("");
        }
    }
    async function download() {
        if (!item || controller.current) return;
        setError("");
        const abort = new AbortController();
        controller.current = abort;
        setProgress(0);
        try {
            let hasAudio = false;
            const blob = await renderProject(
                item,
                layers,
                (v) => {
                    if (valid()) setProgress(v);
                },
                abort.signal,
                (enabled) => {
                    hasAudio = enabled;
                },
            );
            if (!valid() || abort.signal.aborted) return;
            const a = document.createElement("a");
            const url = URL.createObjectURL(blob);
            a.href = url;
            a.download = (item.plan.title.replace(/[\\/:*?"<>|]/g, "_") || "产品广告") + ".mp4";
            document.body.append(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 60000);
            if (!science && !hasAudio) void message.warning("当前浏览器不支持 AAC，已导出无声视频。");
            else void message.success("已生成 MP4，请查看浏览器下载。");
        } catch (e) {
            if (valid()) setError(abort.signal.aborted ? "已取消导出" : e instanceof Error ? e.message : "导出失败");
        } finally {
            controller.current = null;
            if (valid()) setProgress(null);
        }
    }
    if (!item)
        return (
            <div className="fm-studio">
                <button onClick={() => nav(home)}>
                    <ArrowLeft />
                    返回创作
                </button>
                <p role="status">{loading ? "正在打开工程…" : error}</p>
            </div>
        );
    const { plan } = item;
    const ratio = plan.ratio ?? "16:9";
    return (
        <div className="fm-studio">
            <header>
                <button title="返回创作" aria-label="返回创作" onClick={() => nav(home)}>
                    <ArrowLeft size={17} />
                </button>
                <strong>{plan.title}</strong>
                <small>本机已保存</small>
                <div className="fm-spacer" />
                <button disabled={busy || !item.versions.length} onClick={() => void undoChange(item.versions.at(-1)!)} title="撤销上次修改" aria-label="撤销上次修改">
                    <RotateCcw size={16} />
                </button>
                <button
                    title="删除本机工程"
                    aria-label="删除本机工程"
                    disabled={busy}
                    onClick={() =>
                        modal.confirm({
                            title: "删除本机工程？",
                            content: "本机的对话、分镜与原图将一起删除，已下载的视频不受影响。",
                            okText: "删除",
                            cancelText: "取消",
                            onOk: async () => {
                                await removeProject(scope, id);
                                nav(home, { replace: true });
                            },
                        })
                    }
                >
                    <Trash2 size={16} />
                </button>
                <button className="fm-primary" disabled={busy || (incomplete && !useAnimation)} onClick={() => void download()}>
                    <Download size={16} />
                    导出 MP4
                </button>
            </header>
            <div className="fm-workspace">
                <nav className="fm-recent" aria-label="代码成片最近对话">
                    <button disabled={busy} onClick={() => nav(home)}>
                        <Plus size={16} />
                        新建对话
                    </button>
                    <small>最近对话</small>
                    <button aria-current="page" title={plan.title}>
                        <span>{plan.title}</span>
                    </button>
                    {recent
                        .filter((row) => row.id !== id)
                        .map((row) => (
                            <button key={row.id} disabled={busy} title={row.title} onClick={() => nav("/motion/" + row.id)}>
                                <span>{row.title}</span>
                            </button>
                        ))}
                </nav>
                <section className="fm-dialog">
                    <h2>
                        <Clapperboard size={17} />
                        代码成片 · {motionLabels[science ? "science" : "ad"]}
                    </h2>
                    <div className="fm-log" ref={log}>
                        {item.messages
                            .filter((m) => m.role === "user")
                            .map((m, i) => (
                                <div key={i} className={"fm-" + m.role}>
                                    {i === 0 && images.length > 0 && (
                                        <div className="fm-pics">
                                            {images.map((pic, k) => (
                                                <img key={k} src={pic.src} alt={science ? `插图 ${k + 1}` : k ? "Logo" : "产品图"} />
                                            ))}
                                        </div>
                                    )}
                                    {m.text}
                                </div>
                            ))}
                        <MotionWorkflow item={item} step={step} shots={shots} fallback={useAnimation} progress={progress} />
                        {incomplete && !status && (
                            <details className="fm-proof">
                                <summary>制作未完成，查看恢复选项</summary>
                                <button type="button" onClick={() => void resumeFilm(true)}>
                                    查回已有分镜 · 不生图
                                </button>
                                <button
                                    type="button"
                                    onClick={() =>
                                        modal.confirm({
                                            title: "继续制作尚未完成的分镜？",
                                            content: `沿用已生成的 ${shots.length} 张图。最多提交 ${3 - shots.length} 张图和一次视觉检查，按所选渠道计费。已有任务复用原提交标识。`,
                                            okText: "继续制作",
                                            cancelText: "取消",
                                            onOk: () => resumeFilm(false),
                                        })
                                    }
                                >
                                    继续制作
                                </button>
                                {failure && failure.index === shots.length && (
                                    <div className="fm-production">
                                        <p>第 {failure.index + 1} 幕上次未完成。新任务可能再次收费，先核对上游记录。</p>
                                        <select aria-label="补拍图片模型" value={newModel || item.imageModel} onChange={(e) => setNewModel(e.target.value)}>
                                            {selectableModelsByCapability(config, "image").map((m) => (
                                                <option key={m} value={m}>
                                                    {modelOptionName(m)}
                                                </option>
                                            ))}
                                        </select>
                                        <button
                                            type="button"
                                            onClick={() =>
                                                modal.confirm({
                                                    title: "补拍缺失镜头并继续？",
                                                    content: `已有 ${shots.length} 张不变。${modelOptionName(newModel || item.imageModel || "")} 将新建最多 ${3 - shots.length} 张图并做一次视觉检查。上次提交结果可能不明确，新任务会独立计费。`,
                                                    okText: "确认补拍",
                                                    cancelText: "取消",
                                                    onOk: () => resumeFilm(false, true),
                                                })
                                            }
                                        >
                                            补拍缺失镜头
                                        </button>
                                        {!science && ratio === "16:9" && failure.index === 1 && (
                                            <button
                                                type="button"
                                                onClick={() =>
                                                    modal.confirm({
                                                        title: "用一张图补齐两镜？",
                                                        content: `${modelOptionName(newModel || item.imageModel || "")} 只提交 1 张上下分镜原图，裁出两个横屏画面，再做一次视觉检查。构图以模型实际返回为准，按渠道计费。`,
                                                        okText: "确认单图双镜",
                                                        cancelText: "取消",
                                                        onOk: () => resumeFilm(false, true, true),
                                                    })
                                                }
                                            >
                                                单图补两镜
                                            </button>
                                        )}
                                    </div>
                                )}
                                {!science && scoreStyle(plan) === "buds" && (
                                    <button
                                        type="button"
                                        aria-pressed={useAnimation}
                                        onClick={() => {
                                            setUseAnimation(!useAnimation);
                                        }}
                                    >
                                        {useAnimation ? "已启用动画补位" : "缺失镜头用耳机动画补位 · 免费"}
                                    </button>
                                )}
                            </details>
                        )}
                        {!busy && (!incomplete || useAnimation) && <MotionResult key={item.updated} plan={plan} images={layers} download={() => void download()} />}
                        {status && (
                            <div role="status" className="fm-assistant">
                                <LoaderCircle size={16} className="animate-spin" />
                                {status}
                                <button type="button" onClick={() => controller.current?.abort()}>
                                    停止
                                </button>
                            </div>
                        )}
                        {error && (
                            <p role="alert" className="fm-error">
                                {error}
                            </p>
                        )}
                    </div>
                    {progress !== null && (
                        <div className="fm-row fm-export" role="status">
                            本机渲染 {Math.round(progress * 100)}% · 请保持页面打开
                            <button onClick={() => controller.current?.abort()}>
                                <X size={14} />
                                取消
                            </button>
                        </div>
                    )}
                    <MotionComposer key={item.updated} item={item} config={config} choice={choice} setChoice={setChoice} busy={busy} onSend={(edit) => void revise(item, edit.text, edit.model, { edit })} />
                </section>
            </div>
        </div>
    );
}
