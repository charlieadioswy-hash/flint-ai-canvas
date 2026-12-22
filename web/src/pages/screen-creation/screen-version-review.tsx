import { Button } from "antd";
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Check, Download, Expand, History, Image as ImageIcon } from "lucide-react";
import { Select } from "@/components/ui/base/select";
import { Checkbox } from "@/components/ui/base/checkbox";
import { AppModal } from "@/components/ui/product/app-modal";
import { irregularScreenContentRect, parseIrregularScreenOutputSize } from "@/lib/canvas/irregular-screen-domain";
import type { ScreenReviewCheck } from "@/lib/canvas/irregular-screen-workflow";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import type { ScreenCreationResult, ScreenCreationWorkspaceProps } from "./screen-creation-types";
import { ScreenRefinementReview, type ScreenRefinementEditor } from "./screen-refinement-review";
import { ScreenCreationPreviewImage } from "./screen-creation-preview-image";
import { screenDeliverySize, screenMaskDifference, screenUVOutline } from "./screen-delivery";
import { setScreenVersionReviewCheck } from "./screen-project-storage";
import { screenVersionLabels } from "./screen-version-label";
import "./screen-frame-preview.css";

type ReviewMode = "合成图" | "结构底图" | "生图原图" | "遮挡区域" | "线稿图叠加" | "显示蒙版" | "并排对比" | "前后对比";
type Props = {
    projectId?: string;
    results: ScreenCreationResult[];
    selected: string;
    onSelect: (id: string) => void;
    onEdit: (id: string) => void;
    onDownload: (id: string) => void;
    delivered?: string;
    busy: boolean;
    refinement?: ScreenRefinementEditor;
    reviewNotice?: ReactNode;
};
function Picture({ item, label, thumbnail }: { item: ScreenCreationResult; label: string; thumbnail?: boolean }) {
    return <ScreenCreationPreviewImage src={item.url} storageKey={item.storageKey} variant={thumbnail ? "thumbnail" : "original"} alt={label} fallback={<span>图片暂时无法显示</span>} />;
}

type PreviewControls = Pick<ScreenCreationWorkspaceProps, "results" | "selectedResultId" | "setSelectedResultId" | "busy" | "statusText" | "loading" | "uploading" | "downloadResult">;

export function ScreenSingleFramePreview({ controls }: { controls: PreviewControls }) {
    const { results, selectedResultId, setSelectedResultId, busy, statusText, loading, uploading } = controls;
    const selected = results.find((entry) => entry.id === selectedResultId);
    const labels = screenVersionLabels(results);
    const disabled = busy || loading || uploading;
    return (
        <section className="screen-wizard-preview screen-frame-preview" aria-label="画面预览">
            <div className="screen-wizard-panel-head screen-proof-heading">
                <h2>
                    <ImageIcon aria-hidden size={17} />
                    画面预览
                </h2>
                {results.length > 0 && (
                    <Select
                        ariaLabel="预览版本"
                        className="screen-version-picker"
                        disabled={disabled}
                        value={selected?.id}
                        placeholder="选择已生成的版本"
                        onChange={setSelectedResultId}
                        options={results.map((entry) => ({ value: entry.id, label: labels.get(entry.id) }))}
                        popupMatchSelectWidth={210}
                    />
                )}
            </div>
            {selected ? (
                <>
                    <Projection key={selected.id} item={selected} label={labels.get(selected.id) + " 画面"} mode={selected.refinementRawOnly ? "生图原图" : "合成图"} opacity={0} />
                    <div className="screen-frame-caption">
                        <span>
                            {[selected.snapshot?.modelLabel, selected.width && selected.height && `${selected.width} × ${selected.height} px`, selected.refinementRawOnly ? "尚未对位" : selected.refinementOutcome === "rejected" && "未通过校对"]
                                .filter(Boolean)
                                .join(" · ")}
                        </span>
                        <Button size="small" disabled={disabled} icon={<Download size={14} />} onClick={() => controls.downloadResult(selected.id)}>
                            下载成图
                        </Button>
                    </div>
                </>
            ) : (
                <div className="screen-wizard-stage">
                    <div className="screen-wizard-empty">
                        <ImageIcon aria-hidden size={32} />
                        <span>{busy ? statusText || "正在生成画面…" : results.length ? "请选择要查看的版本" : "生成单帧后，画面会显示在这里"}</span>
                    </div>
                </div>
            )}
        </section>
    );
}

function VersionRail({ results, labels, selected, onSelect, delivered, busy }: Pick<Props, "results" | "selected" | "onSelect" | "delivered" | "busy"> & { labels: ReadonlyMap<string, string> }) {
    const rail = useRef<HTMLDivElement>(null);
    const activeButton = useRef<HTMLButtonElement>(null);

    useEffect(() => {
        if (!rail.current || !activeButton.current) return;
        const visible = rail.current.getBoundingClientRect();
        const active = activeButton.current.getBoundingClientRect();
        const shift = Math.min(0, active.left - visible.left) + Math.max(0, active.right - visible.right);
        rail.current.scrollLeft += shift;
    }, [selected]);

    return (
        <div className="screen-version-rail" ref={rail}>
            {results.map((item) => (
                <button key={item.id} ref={item.id === selected ? activeButton : undefined} type="button" aria-label={"查看 " + labels.get(item.id)} aria-pressed={item.id === selected} onClick={() => onSelect(item.id)} disabled={busy}>
                    <Picture item={item} label="" thumbnail />
                    <span>
                        {labels.get(item.id)} {item.id === delivered && " · 已选交付"}
                        {item.id === selected && <Check size={14} />}
                    </span>
                </button>
            ))}
        </div>
    );
}

const checkLabels: Record<ScreenReviewCheck, string> = {
    outline: "外轮廓与折角贴合",
    overlap: "主体和边框的前后遮挡自然",
    seam: "接缝干净",
};

function ReviewChecks({ projectId, versionId, busy, usesMask }: { projectId?: string; versionId: string; busy: boolean; usesMask: boolean }) {
    const checks = useCanvasStore((state) => state.projects.find((project) => project.id === projectId)?.creationScene?.workflow?.reviewChecks?.[versionId]);
    const [error, setError] = useState("");
    return (
        <fieldset className="screen-review-checks" disabled={busy}>
            <legend>校对要点 · 人工自查（选填）</legend>
            <p className="screen-creation-hint">勾选结果只记录在当前版本，不影响下载或交付，也不会改变 AI 自动校对结果。</p>
            {(Object.entries(checkLabels) as [ScreenReviewCheck, string][]).map(([key, label]) => (
                <Checkbox
                    key={key}
                    checked={!!checks?.includes(key)}
                    disabled={busy || !projectId}
                    onChange={(e) => {
                        if (!projectId) return;
                        try {
                            setScreenVersionReviewCheck(projectId, versionId, key, e.target.checked);
                            setError("");
                        } catch (cause) {
                            setError(cause instanceof Error ? cause.message : "保存校对记录失败");
                        }
                    }}
                >
                    {key === "seam" && usesMask ? "屏外纯黑，" + label : label}
                </Checkbox>
            ))}
            {error && <p role="alert">{error}</p>}
        </fieldset>
    );
}

export function ScreenVersionReview({ projectId, results, selected, onSelect, onEdit, onDownload, delivered, busy, refinement, reviewNotice }: Props) {
    const [view, setView] = useState<{ id: string; mode: ReviewMode }>();
    const [opacity, setOpacity] = useState(65);
    const [compareId, setCompareId] = useState("");
    const item = results.find((r) => r.id === selected);
    const other = results.find((r) => r.id === compareId && r.id !== item?.id) || results.find((r) => r.id === item?.refinementBaseId) || results.find((r) => r.id !== item?.id);
    if (!item)
        return (
            <section className="screen-step-empty">
                {reviewNotice}
                <ImageIcon aria-hidden="true" />
                {selected || results.length ? (
                    <>
                        <h2>未找到指定的生成版本</h2>
                        <p>该版本已移除，或此链接指向其他项目。</p>
                        {results[0] && (
                            <Button disabled={busy} onClick={() => onSelect(results[0].id)}>
                                查看最新版本
                            </Button>
                        )}
                    </>
                ) : (
                    <>
                        <h2>还没有生成版本</h2>
                        <p>在第 4 步生成单帧后，可以选择精修或直接交付。</p>
                    </>
                )}
            </section>
        );
    const versionLabels = screenVersionLabels(results);
    const version = (r: ScreenCreationResult) => versionLabels.get(r.id);
    const baseId = item.refinementBaseId || item.id;
    const baseVersions = results.filter((result) => !result.refinementBaseId);
    const refinementVersions = results.filter((result) => result.refinementBaseId === baseId).reverse();
    const snapshot = item.snapshot;
    const standardImageModel = snapshot?.standardImageModel || snapshot?.standardReferences;
    const draft = snapshot?.draft;
    const negativePrompt = snapshot?.negativePrompt ?? draft?.advanced?.negativePrompt;
    const structureBase = snapshot?.structureBase;
    const multiReferenceRefinement = item.refinementReferenceMode === "multi";
    const subject = draft?.fields.useSubject && (multiReferenceRefinement || draft.fields.referenceMode !== "structure") ? draft.subject || draft.subjectOriginal : undefined;
    const rawKey = snapshot?.rawImage?.storageKey;
    const parent = results.find((r) => r.id === draft?.sourceVersionId) || results.find((r) => r.id === item.refinementBaseId);
    const compareInput = refinement && item.refinementBaseId ? parent : undefined;
    const canReviewForDelivery = item.refinementRound === undefined || item.refinementOutcome === "accepted";
    const selectedRound = item.refinementRunId === refinement?.run?.id ? item.refinementRound : undefined;
    const rawOnly = item.refinementRawOnly;
    const modes: Partial<Record<ReviewMode, boolean>> = {
        ...(compareInput && { 前后对比: true }),
        ...(!rawOnly && { 合成图: true }),
        ...(structureBase ? { 结构底图: true } : {}),
        生图原图: Boolean(rawKey || rawOnly),
        遮挡区域: Boolean(rawKey && item.storageKey),
        线稿图叠加: Boolean(draft?.uv),
        显示蒙版: Boolean(draft?.mask),
        并排对比: Boolean(other),
    };
    const defaultMode = rawOnly ? "生图原图" : "合成图";
    const actualView = view?.id === selected && modes[view.mode] ? view.mode : compareInput ? "前后对比" : defaultMode;
    const paired = actualView === "前后对比";
    const imageMode = paired || actualView === "并排对比" ? defaultMode : actualView;
    const imageLabel = imageMode === "线稿图叠加" || imageMode === "显示蒙版" ? "合成图" : imageMode;
    const frame = parseIrregularScreenOutputSize(draft?.size || "");
    const original = draft?.originalUV || draft?.uv;
    const size = original && frame ? screenDeliverySize(original, draft?.deliveryWidth || Math.max(frame.width, frame.height)) : undefined;
    return (
        <>
            <div className="screen-proof-grid">
                <section className="screen-proof-card screen-proof-info">
                    {refinement && <ScreenRefinementReview key={`refinement:${baseId}`} {...refinement} busy={busy} selectedRound={selectedRound} baseLabel={versionLabels.get(baseId)} />}
                    <h2>
                        {canReviewForDelivery ? "此版交付素材" : "此轮精修素材"} <small>{version(item)}</small>
                    </h2>
                    {canReviewForDelivery && draft?.uv ? (
                        <>
                            <p className="screen-creation-hint">点击「选定此版并导出」，以下文件会打包为一个 ZIP。</p>
                            <ul>
                                <li>合成图.png{size ? " · " + size.width + " × " + size.height : ""}</li>
                                <li>线稿对位图.png</li>
                                {draft.mask && <li>显示范围蒙版.png</li>}
                            </ul>
                        </>
                    ) : (
                        <p>{canReviewForDelivery ? "此历史版本仅支持单图下载。" : "此轮尚未通过自动校对，仅支持单图下载。"}</p>
                    )}
                    {snapshot && canReviewForDelivery ? (
                        <ReviewChecks key={`checks:${item.id}`} projectId={projectId} versionId={item.id} busy={busy} usesMask={Boolean(draft?.mask)} />
                    ) : (
                        <>
                            <h3>人工自查参考（选填）</h3>
                            <ul>
                                {Object.values(checkLabels).map((label) => (
                                    <li key={label}>{label}</li>
                                ))}
                            </ul>
                        </>
                    )}
                    {actualView === "线稿图叠加" && (
                        <label className="screen-proof-opacity">
                            叠加强度 <input type="range" min="0" max="100" value={opacity} onChange={(e) => setOpacity(Number(e.target.value))} /> {opacity}%
                        </label>
                    )}
                    {reviewNotice}
                    <details>
                        <summary>生成时的图片与参数</summary>
                        {snapshot && draft ? (
                            <div className="screen-version-facts">
                                <div className="screen-version-images">
                                    {[draft.uv, draft.mask, subject, !multiReferenceRefinement && !structureBase && draft.generationMode === "img2img" ? draft.contentReference : undefined, !multiReferenceRefinement && draft.styleReference].map(
                                        (file, i) =>
                                            file && (
                                                <figure key={i}>
                                                    <ScreenCreationPreviewImage src="" storageKey={file.storageKey} alt={file.name || "输入素材"} fallback={<span>素材暂时无法读取</span>} />
                                                    <figcaption>{["线稿图", "显示范围", multiReferenceRefinement || draft.fields.referenceMode === "joint" ? "主体参考" : "主体参考（提示词）", "内容原图", "风格参考（提示词）"][i]}</figcaption>
                                                </figure>
                                            ),
                                    )}
                                </div>
                                {structureBase && (
                                    <p>
                                        <b>结构底图模型</b> {structureBase.modelLabel}
                                    </p>
                                )}
                                <p>
                                    <b>{structureBase ? "最终生图模型" : "生图模型"}</b> {snapshot.modelLabel}
                                </p>
                                {!standardImageModel && (
                                    <p>
                                        <b>{snapshot.executionConfirmed ? "LoRA" : "提交时选择的 LoRA"}</b> {snapshot.loras?.map((l) => l.name + "（权重 " + l.weight + "）").join("、") || (snapshot.executionConfirmed ? "未使用" : "未记录生效的 LoRA")}
                                    </p>
                                )}
                                <p>
                                    <b>{multiReferenceRefinement ? "工作画幅" : "生成尺寸"}</b> {multiReferenceRefinement ? draft.size : draft.modelSize || draft.size}
                                </p>
                                {snapshot.controls?.map(({ id, imageBindingId, parameters }) => (
                                    <p key={id}>
                                        <b>{imageBindingId === "screen-subject" ? "主体参考控制" : "屏幕结构控制"}</b> {parameters.preprocessor} · 强度 {parameters.strength} · 生效区间 {parameters.start}–{parameters.end}
                                    </p>
                                ))}
                                {!standardImageModel && (
                                    <p>
                                        <b>随机种子</b> {draft.advanced?.seed === -1 ? "随机" : (draft.advanced?.seed ?? "未记录")}
                                    </p>
                                )}
                                <p>
                                    <b>{multiReferenceRefinement ? "编辑指令" : snapshot.executionConfirmed ? "实际提示词" : "提交提示词"}</b> {snapshot.prompt}
                                </p>
                                {!standardImageModel && negativePrompt && (
                                    <p>
                                        <b>负面提示词</b> {negativePrompt}
                                    </p>
                                )}
                                {parent && (
                                    <p>
                                        <b>{item.refinementBaseId ? "精修输入" : "版本来源"}</b> {version(parent)}
                                    </p>
                                )}
                            </div>
                        ) : (
                            <p>此历史版本未记录生成时的输入与参数。可以下载原图，或从当前项目草稿继续制作。</p>
                        )}
                    </details>
                    <div className="screen-review-actions">
                        <Button icon={<Download size={15} />} disabled={busy} onClick={() => onDownload(item.id)}>
                            下载成图
                        </Button>
                        {snapshot && item.refinementRound === undefined && (
                            <Button disabled={busy} onClick={() => onEdit(item.id)}>
                                基于 {version(item)} 修改
                            </Button>
                        )}
                    </div>
                </section>
                <section className="screen-proof-card screen-proof-preview">
                    <div className="screen-proof-heading">
                        <h2>{refinement ? "精修预览" : "版本校对"}</h2>
                        <div role="group" aria-label="预览模式">
                            {(Object.keys(modes) as ReviewMode[]).map((mode) => (
                                <button key={mode} type="button" aria-pressed={actualView === mode} disabled={!modes[mode]} onClick={() => setView({ id: selected, mode })}>
                                    {mode}
                                </button>
                            ))}
                        </div>
                    </div>
                    <div className={paired || actualView === "并排对比" ? "screen-review-pair" : ""}>
                        {paired && compareInput && (
                            <figure>
                                <Projection key={compareInput.id} item={compareInput} label={version(compareInput) + " 精修前"} mode="合成图" opacity={0} />
                                <figcaption>
                                    <strong>精修前</strong> · {version(compareInput)}
                                </figcaption>
                            </figure>
                        )}
                        <figure>
                            <Projection key={item.id} item={item} label={version(item) + " " + imageLabel} mode={imageMode} opacity={opacity} />
                            <figcaption>
                                {paired && (
                                    <>
                                        <strong>精修后</strong> ·{" "}
                                    </>
                                )}
                                {version(item)} {!paired && item.createdAt && new Date(item.createdAt).toLocaleString("zh-CN")}
                                {paired && rawOnly && " · 尚未对位的原图"}
                                {actualView === "遮挡区域" && " · 粉色标出套蒙版后明显变暗的内容"}
                                {draft?.mask && !rawKey && !rawOnly && " · 此版本未保存套蒙版前的原图"}
                            </figcaption>
                        </figure>
                        {actualView === "并排对比" && other && (
                            <figure>
                                <Projection item={other} label={version(other) + " 对比图"} mode="合成图" opacity={0} />
                                <figcaption>
                                    <div className="screen-compare-picker">
                                        对比版本
                                        <Select
                                            ariaLabel="对比版本"
                                            className="screen-version-picker"
                                            value={other.id}
                                            onChange={setCompareId}
                                            options={results.filter((r) => r.id !== item.id).map((r) => ({ value: r.id, label: version(r) }))}
                                            popupMatchSelectWidth={210}
                                        />
                                    </div>
                                </figcaption>
                            </figure>
                        )}
                    </div>
                    {refinementVersions.length > 0 && (
                        <section className="screen-refinement-versions" aria-label="精修版本">
                            <h3>精修版本</h3>
                            <VersionRail key={baseId} results={refinementVersions} labels={versionLabels} selected={item.id} onSelect={onSelect} delivered={delivered} busy={busy} />
                        </section>
                    )}
                </section>
            </div>
            <section className="screen-version-strip" aria-label="历史版本">
                <h2>
                    <History size={17} />
                    历史版本 <small>{baseVersions.length}</small>
                </h2>
                <VersionRail results={baseVersions} labels={versionLabels} selected={baseId} onSelect={onSelect} delivered={delivered} busy={busy} />
            </section>
        </>
    );
}

function Projection({ item, mode, opacity, label }: { item: ScreenCreationResult; mode: ReviewMode; opacity: number; label: string }) {
    const draft = item.snapshot?.draft;
    const structureBase = mode === "结构底图" ? item.snapshot?.structureBase : undefined;
    const showRaw = mode === "生图原图" || mode === "遮挡区域";
    const rawKey = showRaw ? item.snapshot?.rawImage?.storageKey : undefined;
    const uvKey = mode === "线稿图叠加" ? draft?.uv?.storageKey : undefined;
    const resultKey = mode === "遮挡区域" ? item.storageKey : undefined;
    const registeredRefinement = item.refinementRound !== undefined && !item.refinementRawOnly;
    const key = uvKey || (resultKey && rawKey);
    const [overlay, setOverlay] = useState<{ key: string; resultKey?: string; url?: string; message?: string }>();
    const [enlarged, setEnlarged] = useState(false);
    const [zoom, setZoom] = useState(1);
    useEffect(() => {
        if (!key) return;
        const controller = new AbortController();
        let url = "";
        setOverlay(undefined);
        const preview = resultKey ? screenMaskDifference(key, resultKey, controller.signal, registeredRefinement ? "registered-refinement" : "generation") : screenUVOutline(key, controller.signal);
        void preview.then(
            (blob) => {
                if (!controller.signal.aborted) {
                    if (blob) url = URL.createObjectURL(blob);
                    setOverlay({ key, resultKey, url, message: blob ? undefined : "未检测到明显的遮挡区域" });
                }
            },
            (error) => {
                if (!controller.signal.aborted) setOverlay({ key, resultKey, message: error instanceof Error ? error.message : resultKey ? "无法对比蒙版前后的图像" : "线稿对位线读取失败" });
            },
        );
        return () => {
            controller.abort();
            if (url) URL.revokeObjectURL(url);
        };
    }, [key, resultKey, registeredRefinement]);
    const activeOverlay = overlay?.key === key && overlay?.resultKey === resultKey ? overlay : undefined;
    const actualSize = item.width && item.height ? { width: item.width, height: item.height } : undefined;
    const workingSize = parseIrregularScreenOutputSize(draft?.size || "");
    const frame = structureBase || (mode === "线稿图叠加" || mode === "显示蒙版" ? workingSize || actualSize : actualSize || workingSize);
    const rect = frame && draft?.uv ? irregularScreenContentRect(draft.uv, frame) : undefined;
    const elementStyle: CSSProperties | undefined =
        rect && frame ? { left: (100 * rect.x) / frame.width + "%", top: (100 * rect.y) / frame.height + "%", width: (100 * rect.width) / frame.width + "%", height: (100 * rect.height) / frame.height + "%" } : undefined;
    const composition = (
        <div className="screen-review-frame" style={{ "--screen-review-ratio": frame ? frame.width / frame.height : 16 / 9 } as CSSProperties}>
            {mode === "显示蒙版" && draft?.mask ? (
                <div className="screen-review-layer" style={elementStyle}>
                    <ScreenCreationPreviewImage eager src="" storageKey={draft.mask.storageKey} alt="生成时的显示范围蒙版" fallback={<span>蒙版暂时无法显示</span>} />
                </div>
            ) : structureBase ? (
                <ScreenCreationPreviewImage eager src="" storageKey={structureBase.storageKey} alt={label} fallback={<span>底图暂时无法显示</span>} />
            ) : rawKey ? (
                <ScreenCreationPreviewImage eager src="" storageKey={rawKey} style={resultKey && registeredRefinement ? { objectFit: "fill" } : undefined} alt="套蒙版前的生图原图" fallback={<span>原图暂时无法显示</span>} />
            ) : (
                <Picture item={item} label={label} />
            )}
            {activeOverlay?.url && <img className="screen-review-layer" style={resultKey ? { inset: 0 } : { ...elementStyle, opacity: opacity / 100 }} alt={resultKey ? "套蒙版后内容变暗的区域" : "生成时的线稿对位线"} src={activeOverlay.url} />}
            {key && !activeOverlay?.url && (
                <span className="screen-review-status" role="status">
                    {activeOverlay?.message || (resultKey ? "正在对比蒙版前后的图像…" : "正在读取线稿对位线…")}
                </span>
            )}
        </div>
    );
    const title = mode === "线稿图叠加" || mode === "显示蒙版" ? label + " · " + mode : label;
    return (
        <>
            <div className="screen-review-stage">
                {composition}
                <Button
                    className="screen-review-expand"
                    size="small"
                    icon={<Expand size={15} />}
                    aria-label={"放大" + title}
                    onClick={() => {
                        setZoom(1);
                        setEnlarged(true);
                    }}
                >
                    放大
                </Button>
            </div>
            {enlarged && (
                <AppModal open centered width="min(1200px, 96vw)" title={title} onCancel={() => setEnlarged(false)} footer={null}>
                    <div className="screen-review-enlarged" style={{ "--screen-review-zoom": zoom } as CSSProperties}>
                        {composition}
                    </div>
                    <label className="screen-proof-opacity">
                        缩放 <input aria-label="校对图缩放" type="range" min="1" max="4" step=".25" value={zoom} onChange={(e) => setZoom(Number(e.target.value))} />
                        {Math.round(zoom * 100)}%
                    </label>
                </AppModal>
            )}
        </>
    );
}
