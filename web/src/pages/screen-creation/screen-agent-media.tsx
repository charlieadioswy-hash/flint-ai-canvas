import { Button } from "antd";
import { Check, Download, Expand, ImagePlus, LoaderCircle, Upload, Workflow, X } from "lucide-react";
import { useId, useEffect, useRef, useState } from "react";
import { CanvasImagePreview } from "@/components/canvas/canvas-image-preview";
import { pickerModelDisplayName } from "@/components/model-picker";
import { AppModal } from "@/components/ui/product/app-modal";
import { parseIrregularScreenOutputSize } from "@/lib/canvas/irregular-screen-domain";
import { ScreenCreationPreviewImage } from "./screen-creation-preview-image";
import type { ScreenAgentGeneration, ScreenCreationImage, ScreenCreationResult, ScreenStudioProps } from "./screen-creation-types";

export const attachmentLabels = { line: "线稿", mask: "显示蒙版", subject: "主体参考", style: "风格参考" };
type Role = keyof typeof attachmentLabels;
const roles = Object.keys(attachmentLabels) as Role[];
const referenceHint = "精修沿用底图的原始素材，请先取消引用再上传附件。";

export function useScreenAttachments(studio: ScreenStudioProps, blocked: boolean, setError: (message: string) => void, reference?: { image?: ScreenCreationResult; label: string; remove: () => void }) {
    const picker = useRef<HTMLInputElement>(null);
    const role = useRef<Role>("line");
    const [queue, setQueue] = useState<File[]>([]);
    if (reference && queue.length) setQueue([]);
    const [preview, setPreview] = useState<ScreenCreationImage>();
    const uploads = { line: studio.uploadUV, mask: studio.uploadDisplayMask, subject: studio.uploadSubject, style: studio.uploadStyleReference };
    const removes = { line: studio.clearMask, mask: studio.clearDisplayMask, subject: studio.clearSubject, style: studio.clearStyleReference };
    const standalone = studio.maskSource === "standalone";
    const images: Record<Role, ScreenCreationImage | null> = {
        line: standalone ? null : studio.originalUV || studio.mask,
        mask: studio.effectiveMaskStorageKey || studio.effectiveMaskUrl ? { storageKey: studio.effectiveMaskStorageKey, url: studio.effectiveMaskUrl || "", name: "显示蒙版" } : null,
        subject: studio.fields.useSubject ? studio.subject : null,
        style: studio.styleReference,
    };
    const pick = (key: Role) => {
        if (blocked || reference || !picker.current) return;
        role.current = key;
        picker.current.accept = key === "mask" ? "image/png" : "image/png,image/jpeg";
        picker.current.click();
    };
    const choose = (items: FileList | File[] | null) => {
        if (blocked || !items?.length) return;
        if (reference) return setError(referenceHint);
        // 某些浏览器同时在 files 和 items 中返回同一份剪贴板图像。
        const unique = new Map(Array.from(items, (file) => [JSON.stringify([file.name, file.size, file.lastModified]), file]));
        setQueue([...unique.values()]);
    };
    const addMenu = reference ? { disabledReason: referenceHint } : { items: roles.map((key) => ({ key, label: (images[key] ? "更换" : "上传") + attachmentLabels[key], onClick: () => pick(key) })) };
    const selected = reference ? [] : roles.filter((key) => images[key]);
    const tray =
        selected.length || reference ? (
            <div className="screen-dialog-attachments">
                {reference && (
                    <div className="screen-dialog-reference">
                        <button type="button" aria-label={"预览精修底图 " + reference.label} disabled={!reference.image} onClick={() => reference.image && setPreview({ ...reference.image, name: reference.label })}>
                            {reference.image && <ScreenCreationPreviewImage src={reference.image.url} storageKey={reference.image.storageKey} variant="thumbnail" alt={reference.label} fallback={<ImagePlus size={15} />} />}
                            精修底图 · {reference.label}
                        </button>
                        <button type="button" disabled={blocked} aria-label="取消引用" onClick={reference.remove}>
                            <X size={13} />
                        </button>
                    </div>
                )}
                {selected.map((key) => {
                    const image = images[key]!;
                    return (
                        <div key={key}>
                            <button type="button" onClick={() => setPreview(image)} aria-label={"预览" + attachmentLabels[key]}>
                                <ScreenCreationPreviewImage src={image.url} storageKey={image.storageKey} variant="thumbnail" alt={image.name} fallback={<ImagePlus size={15} />} />
                                {attachmentLabels[key]}
                            </button>
                            <button type="button" disabled={blocked} aria-label={"移除" + attachmentLabels[key]} onClick={removes[key]}>
                                <X size={13} />
                            </button>
                        </div>
                    );
                })}
            </div>
        ) : undefined;
    const dialogs = (
        <>
            <input
                ref={picker}
                hidden
                type="file"
                disabled={blocked || !!reference}
                onChange={(event) => {
                    const file = event.currentTarget.files?.[0];
                    event.currentTarget.value = "";
                    if (!file || blocked) return;
                    if (reference) return setError(referenceHint);
                    void uploads[role.current](file);
                }}
            />
            {!reference && !!queue.length && (
                <AppModal title="选择图片用途" wrapClassName="screen-agent-wrap" className="screen-agent-modal" centered open footer={null} onCancel={() => setQueue([])}>
                    <p className="break-all">
                        {queue[0].name} {queue.length > 1 && "（还有 " + (queue.length - 1) + " 张）"}
                    </p>
                    <p className="screen-creation-hint">同时使用线稿和蒙版时，请先指定线稿。每种用途保留一张图片。</p>
                    <div className="screen-review-actions mt-3">
                        {roles.map((key) => (
                            <Button
                                key={key}
                                disabled={blocked}
                                onClick={async () => {
                                    await uploads[key](queue[0]);
                                    setQueue((previous) => previous.slice(1));
                                }}
                            >
                                {images[key] ? "替换" : ""}
                                {attachmentLabels[key]}
                            </Button>
                        ))}
                    </div>
                </AppModal>
            )}
            {preview && <CanvasImagePreview src={preview.url} storageKey={preview.storageKey} alt={preview.name} onClose={() => setPreview(undefined)} />}
        </>
    );
    return { pick, choose, addMenu, tray, dialogs };
}

function ScreenDiagram({ mask = false }: { mask?: boolean }) {
    const id = useId();
    const outline = "M34 41 142 14 226 46 V111 L142 94 34 116Z";
    return (
        <svg className="screen-entry-diagram" viewBox="0 0 260 134" fill="none" aria-hidden="true">
            <defs>
                <linearGradient id={id} x1="0" x2="1" y1="0" y2=".6">
                    <stop stopColor="currentColor" stopOpacity={mask ? 1 : 0.26} />
                    <stop offset="1" stopColor="currentColor" stopOpacity={mask ? 0.65 : 0.04} />
                </linearGradient>
            </defs>
            <g stroke="currentColor" strokeLinejoin="round">
                <path d="M16 45L165 8 M16 120L165 89 M121 6L244 53 M121 90L244 115 M34 26V125 M226 32V124 M142 5V124" strokeDasharray="3 4" opacity=".36" />
                <path d={outline} fill={`url(#${id})`} strokeWidth="1.6" />
                {mask ? (
                    <path d="M26 43V34L36 31 M224 37L234 41V51 M26 115V125L36 123 M224 119L234 121V111" strokeWidth="1.6" />
                ) : (
                    <>
                        <path d="M142 14V94" strokeWidth="1.5" />
                        <g opacity=".58" strokeWidth=".9">
                            {[1, 2, 3, 4, 5].map((i) => {
                                const t = i / 6;
                                return <path key={i} d={`M${34 + 108 * t} ${41 - 27 * t}V${116 - 22 * t} M${142 + 84 * t} ${14 + 32 * t}V${94 + 17 * t} M34 ${41 + 75 * t} L142 ${14 + 80 * t} 226 ${46 + 65 * t}`} />;
                            })}
                        </g>
                        {[
                            [34, 41],
                            [142, 14],
                            [226, 46],
                            [226, 111],
                            [142, 94],
                            [34, 116],
                        ].map(([x, y]) => (
                            <circle key={x + "-" + y} cx={x} cy={y} r="2.6" fill="currentColor" />
                        ))}
                    </>
                )}
            </g>
        </svg>
    );
}

export function ScreenAgentWelcome({ pick, disabled }: { pick: (role: Role) => void; disabled: boolean }) {
    return (
        <div className="screen-dialog-welcome">
            <h2>从屏幕结构开始</h2>
            <p>上传线稿或蒙版，开始设计裸眼 3D 画面。</p>
            <div className="screen-dialog-entry">
                <button type="button" aria-label="上传线稿" disabled={disabled} onClick={() => pick("line")}>
                    <span className="screen-entry-art">
                        <ScreenDiagram />
                    </span>
                    <span>
                        上传线稿<small>控制转角和空间透视</small>
                    </span>
                    <Upload size={17} aria-hidden />
                </button>
                <button type="button" aria-label="上传蒙版" disabled={disabled} onClick={() => pick("mask")}>
                    <span className="screen-entry-art">
                        <ScreenDiagram mask />
                    </span>
                    <span>
                        上传蒙版<small>限定显示范围和开孔</small>
                    </span>
                    <Upload size={17} aria-hidden />
                </button>
            </div>
            <small>
                支持拖放或粘贴图片<span>线稿 JPG、PNG · 蒙版 PNG</span>
            </small>
        </div>
    );
}

const estimatedImageDuration = 45_000;
const progressInterval = estimatedImageDuration / 100;
const progressLabels = { prepare: "正在准备图片", generate: "正在生成图片", refine: "正在精修图片" };

function photoStyle(size?: string, image?: ScreenCreationResult) {
    const frame = image?.width && image.height ? { width: image.width, height: image.height } : parseIrregularScreenOutputSize(size || "");
    return frame ? { aspectRatio: frame.width + " / " + frame.height } : undefined;
}

export function ScreenAgentImageProgress({ generation }: { generation: ScreenAgentGeneration }) {
    const start = Date.parse(generation.startedAt);
    const [now, setNow] = useState(Date.now);
    const elapsed = Number.isFinite(start) ? Math.max(0, now - start) : 0;
    const overdue = elapsed >= estimatedImageDuration;
    // 从准备图片起计时，收到成图后才显示 100%。
    const progress = Math.min(99, Math.floor(elapsed / progressInterval));
    useEffect(() => {
        if (!Number.isFinite(start) || overdue) return;
        const timer = window.setInterval(() => setNow(Date.now()), progressInterval);
        return () => window.clearInterval(timer);
    }, [start, overdue]);
    return (
        <section className="screen-dialog-result screen-dialog-pending" aria-label="图片生成中">
            <div className="screen-dialog-photo screen-dialog-progress" style={photoStyle(generation.size)}>
                <LoaderCircle aria-hidden size={26} strokeWidth={1.7} className="motion-safe:animate-spin" />
                <div className="screen-dialog-progress-label">
                    <span>{overdue && generation.phase !== "prepare" ? "仍在生成，请稍候" : progressLabels[generation.phase]}</span>
                    <span>预估 {progress}%</span>
                </div>
                <div role="progressbar" aria-label="图片生成预估进度" aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100}>
                    <span style={{ width: progress + "%" }} />
                </div>
            </div>
        </section>
    );
}

export function ScreenAgentResult({
    item,
    label,
    studio,
    disabled,
    original,
    fresh,
    onReference,
}: {
    item: ScreenCreationResult;
    label: string;
    studio: ScreenStudioProps;
    disabled: boolean;
    original?: boolean;
    fresh?: boolean;
    onReference: (id: string) => void;
}) {
    const [zoom, setZoom] = useState(false);
    const [completed, setCompleted] = useState(fresh);
    useEffect(() => {
        if (!completed) return;
        const timer = window.setTimeout(() => setCompleted(false), 1300);
        return () => window.clearTimeout(timer);
    }, [completed]);
    const draft = item.snapshot?.draft;
    const usable = !item.refinementBaseId || item.refinementOutcome === "accepted";
    const model = item.snapshot?.modelLabel;
    const displayName = item.refinementBaseId && model ? pickerModelDisplayName(studio.agent?.config ?? studio.config, model) : model;
    return (
        <section className="screen-dialog-result" aria-label={label}>
            <button
                type="button"
                className="screen-dialog-photo"
                style={photoStyle(draft?.size, item)}
                title="双击放大"
                aria-label={"放大" + label}
                onDoubleClick={() => setZoom(true)}
                onClick={(e) => {
                    if (!e.detail || (e.target instanceof Element && e.target.closest(".screen-dialog-expand"))) setZoom(true);
                }}
            >
                <ScreenCreationPreviewImage
                    src={item.url}
                    storageKey={item.storageKey}
                    alt={label}
                    loadingFallback={
                        <span className="screen-dialog-caption">
                            <LoaderCircle aria-hidden className="motion-safe:animate-spin" size={16} />
                            正在加载图片
                        </span>
                    }
                    fallback={<span>预览暂时无法加载，双击重试</span>}
                />
                {completed && (
                    <span className="screen-dialog-complete" role="status">
                        <Check size={14} aria-hidden />
                        100%
                    </span>
                )}
                <span className="screen-dialog-expand">
                    <Expand size={16} />
                </span>
            </button>
            <details>
                <summary>{[label, displayName, draft?.maskSource === "standalone" ? "仅用蒙版" : draft?.mask ? "已应用蒙版" : "仅用线稿", draft?.size].filter(Boolean).join(" · ")}　查看参数</summary>
                <p>{item.snapshot?.prompt}</p>
                {item.snapshot?.negativePrompt && <p>负向提示词　{item.snapshot.negativePrompt}</p>}
            </details>
            {!usable && (
                <small>
                    {item.refinementOutcome === "rejected" ? "精修未通过校对" : "精修待完成校对"}
                    {item.refinementSummary && " · " + item.refinementSummary}
                </small>
            )}
            <div className="screen-review-actions">
                {usable && (
                    <>
                        {studio.openDelivery && (
                            <Button type="primary" disabled={disabled} onClick={() => studio.openDelivery?.(item.id)}>
                                前往交付
                            </Button>
                        )}
                        <Button disabled={disabled} icon={<Workflow size={15} />} onClick={() => void studio.openVersionInCanvas(item.id)}>
                            进入画布
                        </Button>
                        <Button disabled={disabled} onClick={() => onReference(item.id)}>
                            引用精修
                        </Button>
                    </>
                )}
                {!original && !item.refinementBaseId && (
                    <Button disabled={disabled} onClick={() => studio.editVersion(item.id)}>
                        基于此版修改
                    </Button>
                )}
                <Button type="text" aria-label={"下载" + label} icon={<Download size={16} />} onClick={() => void studio.downloadResult(item.id)} />
            </div>
            {zoom && <CanvasImagePreview src={item.url} storageKey={item.storageKey} alt={label} onClose={() => setZoom(false)} />}
        </section>
    );
}
