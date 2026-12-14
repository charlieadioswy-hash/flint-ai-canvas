import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { App, Button, Dropdown, Input, InputNumber, Popover, Select } from "antd";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { AntTooltip as Tooltip } from "@/components/ui/base/tooltip/ant-tooltip";
import { AlertTriangle, Box, Brush, ChevronDown, ChevronLeft, ChevronRight, Copy, Film, Loader2, MessageCircle, Pencil, Plus, RotateCcw, Trash2, X, PenLine } from "lucide-react";

import { AppModal } from "@/components/ui/product/app-modal";
import { TRANSITION_LABEL } from "@/lib/drama/storyboard";
import { CAMERA_PRESETS } from "@/lib/drama/director";
import type { DramaCast, DramaEpisodeDetail, DramaModelChoice, DramaSegment, DramaSegmentReferencePatch, DramaShot, DramaShotPatch, DramaTake, DramaTransition } from "@/services/api/drama";
import { ReferenceBoard } from "./segment-references";
import { displaySegmentPrompt, segmentSendPromptBody } from "@/lib/drama/segment-prompt";
import { SegmentPromptRewrite } from "./segment-prompt-rewrite";
import { formatVideoResolutionLabel } from "@/lib/video-generation-options";

import { formatCredits, MediaThumb } from "../drama-shared";
import { secondsLabel, segmentCutDurationLabel, promptReady, SegmentStatus, SegmentVideo } from "./segment-parts";
import { DramaTakeList, shortModelName } from "./take-list";
import { CanvasResourceMentionTextarea } from "@/components/canvas/canvas-resource-mention-textarea";
import { WorkflowShotMediaDialog } from "../workflow-shot-media-dialog";
import { WorkflowStoryboardDialog } from "../workflow-storyboard-dialog";
import { segmentPromptEditorReferences, segmentPromptMention } from "./segment-prompt-references";
import { DRAMA_ASSET_KIND_LABEL, DRAMA_IMAGE_REFERENCE_TOKEN } from "@/lib/drama/asset-references";
import "./asset-kind.css";

const SHOT_SIZES = ["特写", "近景", "中景", "全景", "远景"];
const CAMERAS = ["固定", "推", "拉", "摇", "横移", "跟", "环绕", "升降", "手持", ...CAMERA_PRESETS];

const PROMPT_NOTICE: Record<DramaSegment["promptStatus"], string> = {
    none: "还没有撰写本段视频提示词",
    skipped: "按原分镜使用提示词",
    queued: "排队撰写中…",
    running: "正在撰写本段视频提示词…",
    ready: "",
    stale: "本段内容已变化，请核对并保存提示词，也可选择 AI 重新撰写",
    conflict: "分镜与提示词需要核对",
    review: "AI 新稿待采用",
    failed: "撰写失败",
};

type Props = {
    detail?: DramaEpisodeDetail;
    segmentIndex?: number;
    focusPrompt?: boolean;
    shotId?: string;
    castById: Map<string, DramaCast>;
    aspectRatio: string;
    busy: boolean;
    writing: boolean;
    onClose: () => void;
    onNavigate: (segmentIndex: number, shotId?: string) => void;
    onPatchShot: (shot: DramaShot, patch: DramaShotPatch) => void;
    /** 在镜头前后插入空镜头；不传时不显示插入入口。 */
    onInsertShot?: (shot: DramaShot, position: "before" | "after") => void;
    /** 删除镜头；剧情段唯一的镜头不能删。 */
    onDeleteShot?: (shot: DramaShot) => void;
    onDiscussShot?: (shot: DramaShot) => void;
    onSavePrompt: (segment: DramaSegment, override: string) => Promise<unknown>;
    /** 指定本段参考图；null 恢复按镜头自动取。 */
    onSaveReferences: (segment: DramaSegment, patch: DramaSegmentReferencePatch) => Promise<unknown>;
    onWritePrompt: (segment: DramaSegment) => void;
    // 简易制作台仍传入这两个参数，弹窗仅提供镜头级视频入口。
    onGenerate?: (segment: DramaSegment, model?: DramaModelChoice) => void;
    defaultVideoModel?: DramaModelChoice;
    reprocessing: boolean;
    onReprocess: (segment: DramaSegment) => void;
    promptModel?: DramaModelChoice;
    /** 作品指定的视频分辨率；换模型时给不出的置灰。 */
    videoResolution?: string;
    onOpenCast: (castId: string) => void;
    onOpenAssets?: () => void;
    /** 把本段投送到精修画布（已投送则定位），在画布上换首尾帧、延长或重新生成后采用回来。 */
    onOpenCanvas: (segment: DramaSegment, target?: "canvas" | "previs" | "timeline") => void;
    onChanged?: () => void;
    canvasEditorMenu?: boolean;
    canvasOpening: boolean;
};

/** 编辑剧情段的参考资产、提示词和镜头，右侧保留已有段视频及版本记录。 */
export function SegmentDialog({
    detail,
    segmentIndex,
    focusPrompt,
    shotId,
    castById,
    aspectRatio,
    busy,
    writing,
    reprocessing,
    promptModel,
    videoResolution,
    onClose,
    onNavigate,
    onPatchShot,
    onInsertShot,
    onDeleteShot,
    onDiscussShot,
    onSavePrompt,
    onSaveReferences,
    onWritePrompt,
    onReprocess,
    onOpenCast,
    onOpenAssets,
    onOpenCanvas,
    onChanged,
    canvasEditorMenu,
    canvasOpening,
}: Props) {
    const segments = detail?.segments || [];
    const position = segments.findIndex((item) => item.index === segmentIndex);
    const segment = position >= 0 ? segments[position] : undefined;
    const shots = segment ? (detail?.shots || []).filter((shot) => shot.segmentIndex === segment.index) : [];
    const contentRef = useRef<HTMLElement>(null);
    const [storyboardOpen, setStoryboardOpen] = useState(false);
    useEffect(() => setStoryboardOpen(false), [segment?.id]);
    const [takePreview, setTakePreview] = useState<{ segmentId: string; take: DramaTake }>();
    useEffect(() => setTakePreview(undefined), [segment?.id]);
    const previewTake = takePreview?.segmentId === segment?.id ? takePreview?.take : undefined;
    const previewResourceId = previewTake && !previewTake.current ? previewTake.resourceId : undefined;
    return (
        <AppModal
            open={Boolean(segment)}
            afterOpenChange={(open) => {
                if (!open || !focusPrompt) return;
                const target = contentRef.current?.querySelector<HTMLElement>('.drama-sdx-editor [role="textbox"], .drama-sdx-editor textarea') ?? contentRef.current?.querySelector<HTMLElement>(".drama-sdx-prompt");
                target?.scrollIntoView({ block: "center" });
                target?.focus({ preventScroll: true });
            }}
            onCancel={onClose}
            footer={null}
            title={null}
            closable={false}
            flush
            centered
            width="min(1360px, calc(100vw - 48px))"
            rootClassName="drama-root drama-sd-root"
            aria-label={segment ? `第 ${segment.index + 1} 段` : "剧情段"}
        >
            {segment && detail ? (
                // 整棵内容树用本段 id 做 key：左右切换时一次卸掉旧段。不要给同级子组件复用同一个 segment.id，React 会把旧卡片留在树上。
                <div className="drama-sd" key={segment.id}>
                    <header className="drama-sd-head">
                        <div className="min-w-0">
                            <div className="drama-eyebrow">
                                第 {detail.episode.number} 集 · 第 {segment.index + 1} / {segments.length} 段 · 镜头 {shots.length ? `${shots[0].position + 1}–${shots[shots.length - 1].position + 1}` : "—"}
                            </div>
                            <div className="drama-sd-title">
                                <h2>{segment.title}</h2>
                                <span className="drama-sdx-total">总时长 {secondsLabel(segment.durationMs)}</span>
                                <SegmentStatus segment={segment} />
                            </div>
                        </div>
                        <div className="drama-sd-nav">
                            <Button disabled={busy || !shots.length} onClick={() => setStoryboardOpen(true)}>
                                宫格故事板
                            </Button>
                            {canvasEditorMenu ? (
                                <Dropdown
                                    trigger={["click"]}
                                    menu={{
                                        items: [
                                            { key: "previs", label: "3D 导演台", icon: <Box className="size-4" />, onClick: () => onOpenCanvas(segment, "previs") },
                                            { key: "timeline", label: "动画时间轴", icon: <Film className="size-4" />, onClick: () => onOpenCanvas(segment, "timeline") },
                                            { key: "canvas", label: "自由画布", icon: <Brush className="size-4" />, onClick: () => onOpenCanvas(segment, "canvas") },
                                        ],
                                    }}
                                >
                                    <Button icon={<Brush className="size-4" />} loading={canvasOpening}>
                                        精修镜头 <ChevronDown className="size-3.5" />
                                    </Button>
                                </Dropdown>
                            ) : (
                                <Button icon={<Brush className="size-4" />} loading={canvasOpening} onClick={() => onOpenCanvas(segment)}>
                                    在画布中精修
                                </Button>
                            )}
                            <Tooltip title="上一段">
                                <Button icon={<ChevronLeft className="size-4" />} aria-label="上一段" disabled={position <= 0} onClick={() => onNavigate(segments[position - 1].index)} />
                            </Tooltip>
                            <Tooltip title="下一段">
                                <Button icon={<ChevronRight className="size-4" />} aria-label="下一段" disabled={position >= segments.length - 1} onClick={() => onNavigate(segments[position + 1].index)} />
                            </Tooltip>
                            <Button type="text" icon={<X className="size-4" />} aria-label="关闭" onClick={onClose} />
                        </div>
                    </header>
                    <div className="drama-sdx-body">
                        <main ref={contentRef} className="drama-sdx-main thin-scrollbar">
                            <SegmentToolbar segment={segment} aspectRatio={aspectRatio} busy={busy} writing={writing} videoResolution={videoResolution} onWritePrompt={() => onWritePrompt(segment)} />
                            <ReferenceBoard
                                key={"references:" + segment.id}
                                projectId={detail.episode.projectId}
                                segment={segment}
                                shots={shots}
                                castById={castById}
                                busy={busy}
                                onSave={(patch) => onSaveReferences(segment, patch)}
                                onOpenCast={onOpenCast}
                                onOpenAssets={onOpenAssets}
                            />
                            <SegmentPrompt
                                key={"prompt:" + segment.id}
                                segment={segment}
                                projectId={detail.episode.projectId}
                                episodeId={detail.episode.id}
                                promptModel={promptModel}
                                castById={castById}
                                disabled={busy}
                                writing={writing}
                                onSave={(override) => onSavePrompt(segment, override)}
                                onWrite={() => onWritePrompt(segment)}
                            />
                            {segment.request.warning ? <SegmentReferenceWarning warning={segment.request.warning} /> : null}
                            <section className="drama-sdx-section" aria-label="本段镜头">
                                <div className="drama-sdx-section-head">
                                    <strong>本段镜头</strong>
                                    <small>对白小改自动同步；有冲突时保留提示词并提示核对</small>
                                </div>
                                <ol className="drama-sdx-shots">
                                    {shots.map((item, index) => (
                                        <ShotCard
                                            key={item.id}
                                            shot={item}
                                            number={index + 1}
                                            startMs={shots.slice(0, index).reduce((sum, previous) => sum + previous.durationMs, 0)}
                                            castById={castById}
                                            editing={item.id === shotId}
                                            busy={busy}
                                            deletable={shots.length > 1}
                                            onEdit={() => onNavigate(segment.index, item.id === shotId ? undefined : item.id)}
                                            onPatch={(patch) => onPatchShot(item, patch)}
                                            onInsert={onInsertShot ? (where) => onInsertShot(item, where) : undefined}
                                            onDelete={onDeleteShot ? () => onDeleteShot(item) : undefined}
                                            onDiscuss={onDiscussShot ? () => onDiscussShot(item) : undefined}
                                            onChanged={onChanged}
                                        />
                                    ))}
                                </ol>
                            </section>
                        </main>
                        <aside className="drama-sdx-side thin-scrollbar" aria-label="本段视频">
                            <div className="drama-sdx-side-head">
                                <strong>第 {segment.index + 1} 段视频</strong>
                                <SegmentStatus segment={segment} />
                            </div>
                            <SegmentVideo segment={segment} aspectRatio={aspectRatio} previewResourceId={previewResourceId} />
                            {previewResourceId && previewTake ? (
                                <div className="drama-sdx-preview-banner" role="status">
                                    <span>
                                        正在预览 V{previewTake.version}
                                        {previewTake.contentDurationMs ? ` · 正片标记 ${previewTake.contentDurationMs / 1000} 秒` : " · 全段素材"}
                                        {previewTake.model ? ` · ${shortModelName(previewTake.model)}` : ""}
                                        ，当前版本未改
                                    </span>
                                    <Button size="small" onClick={() => setTakePreview(undefined)}>
                                        回到当前版本
                                    </Button>
                                </div>
                            ) : null}
                            {segment.videoStatus === "failed" && segment.videoError ? (
                                <div className="drama-sd-error">
                                    <strong>{segment.videoReprocessable ? "视频已生成，后处理失败" : "视频生成失败"}</strong>
                                    <span>{segment.videoError}</span>
                                    {segment.videoReprocessable ? (
                                        <>
                                            <span>重新处理只针对这条已生成的视频，不会重新生成或扣费。</span>
                                            <div className="drama-sd-error-actions">
                                                <Button size="small" icon={<RotateCcw className="size-3.5" />} loading={reprocessing} disabled={busy} onClick={() => onReprocess(segment)}>
                                                    重新处理视频 - 0积分
                                                </Button>
                                            </div>
                                        </>
                                    ) : null}
                                </div>
                            ) : null}
                            {segment.videoStatus === "queued" && segment.videoWait ? (
                                <div className="drama-sd-error is-wait" role="status">
                                    <strong>视频尚未提交</strong>
                                    <span>{segment.videoWait}</span>
                                </div>
                            ) : null}
                            <dl className="drama-sdx-facts">
                                <div>
                                    <dt>进入成片</dt>
                                    <dd>{segmentCutDurationLabel(segment)}</dd>
                                </div>
                                <div>
                                    <dt>上次花费</dt>
                                    <dd>{segment.videoJob ? `${formatCredits(segment.videoJob.costMicrocredits)} 积分` : "—"}</dd>
                                </div>
                            </dl>
                            <DramaTakeList
                                key={segment.id}
                                projectId={detail.episode.projectId}
                                ownerId={segment.id}
                                kind="video"
                                previewTakeId={previewTake?.id}
                                onPreview={(take) => setTakePreview({ segmentId: segment.id, take })}
                                switchCurrent={{ episodeId: detail.episode.id, segmentIndex: segment.index, expectedRevision: segment.revision }}
                            />
                        </aside>
                    </div>
                    <WorkflowStoryboardDialog
                        open={storyboardOpen}
                        projectId={detail.episode.projectId}
                        shots={shots}
                        referenceResourceIds={segment.request.references.flatMap((reference) => (reference.resourceId ? [reference.resourceId] : []))}
                        onClose={() => setStoryboardOpen(false)}
                    />
                </div>
            ) : null}
        </AppModal>
    );
}

/** 剧情段控制条：展示段时长、画幅与分辨率，并提供提示词撰写与复制；视频改为逐镜生成。 */
function SegmentToolbar({ segment, aspectRatio, busy, writing, videoResolution, onWritePrompt }: { segment: DramaSegment; aspectRatio: string; busy: boolean; writing: boolean; videoResolution?: string; onWritePrompt: () => void }) {
    const { message } = App.useApp();
    const effectiveResolution = segment.request.resolution || videoResolution || "";
    const writingNow = segment.promptStatus === "queued" || segment.promptStatus === "running";
    const sent = [segment.request.header, segmentSendPromptBody(segment)].filter(Boolean).join("\n\n");
    return (
        <section className="drama-sdx-toolbar" aria-label="生成设置">
            <div className="drama-sdx-toolbar-row drama-sdx-settings-row">
                <Tooltip title="本剧情段全部镜头的合计总时长">
                    <span className="drama-sdx-chip">{secondsLabel(segment.durationMs)}</span>
                </Tooltip>
                <Tooltip title="画幅随作品设置，开工后不能修改">
                    <span className="drama-sdx-chip">{aspectRatio}</span>
                </Tooltip>
                <Tooltip title="作品出片分辨率">
                    <span className="drama-sdx-chip">{effectiveResolution ? formatVideoResolutionLabel(effectiveResolution) : "模型默认"}</span>
                </Tooltip>
            </div>
            <div className="drama-sdx-toolbar-row">
                <Button size="small" icon={<PenLine className="size-3.5" />} loading={writing} disabled={busy || writingNow} onClick={onWritePrompt}>
                    {segment.promptStatus === "none" ? "AI 撰写提示词" : "AI 重新撰写（可选）"}
                </Button>
                <Button
                    size="small"
                    icon={<Copy className="size-3.5" />}
                    disabled={!segment.videoPrompt}
                    onClick={() =>
                        void navigator.clipboard.writeText(sent).then(
                            () => message.success("已复制提示词"),
                            () => message.error("复制失败"),
                        )
                    }
                >
                    复制提示词
                </Button>
            </div>
            <p className="drama-sdx-hint">可在下方逐镜生成视频，或到分镜管理选择多个连续镜头生成一条视频。可用时长取决于所选模型。</p>
        </section>
    );
}

function SegmentReferenceWarning({ warning }: { warning: string }) {
    return (
        <section className="drama-sdx-receipt" aria-label="参考资产提示">
            <ul>
                <li className="is-warn">
                    <AlertTriangle className="size-3.5" aria-hidden />
                    <b>{warning}</b>
                </li>
            </ul>
        </section>
    );
}

/** 文本里出现的设定名高亮显示，方便核对镜头里的人物、道具与场景。 */
function HighlightCast({ text, names }: { text: string; names: string[] }) {
    if (!text || !names.length) return <>{text}</>;
    const pattern = new RegExp(`(${names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "g");
    return (
        <>
            {text.split(pattern).map((part, index) =>
                names.includes(part) ? (
                    <mark key={index} className="drama-sdx-mention">
                        {part}
                    </mark>
                ) : (
                    part
                ),
            )}
        </>
    );
}

/** 一个镜头：类型、时间段与操作，下面直接列出景别、运镜、画面、动作与台词；编辑时展开表单。 */
function ShotCard({
    shot,
    number,
    startMs,
    castById,
    editing,
    busy,
    deletable,
    onEdit,
    onPatch,
    onInsert,
    onDelete,
    onDiscuss,
    onChanged,
}: {
    shot: DramaShot;
    number: number;
    startMs: number;
    castById: Map<string, DramaCast>;
    editing: boolean;
    busy: boolean;
    deletable: boolean;
    onEdit: () => void;
    onPatch: (patch: DramaShotPatch) => void;
    onInsert?: (where: "before" | "after") => void;
    onDelete?: () => void;
    onDiscuss?: () => void;
    onChanged?: () => void;
}) {
    const { modal } = App.useApp();
    const [mediaOpen, setMediaOpen] = useState(false);
    const names = useMemo(
        () =>
            [...castById.values()]
                .map((cast) => cast.name)
                .filter((name) => name.length >= 2)
                .sort((left, right) => right.length - left.length),
        [castById],
    );
    const rows: Array<[string, string]> = [
        ["景别", [shot.shotSize, shot.camera ? `运镜 ${shot.camera}` : "", shot.transition && shot.transition !== "cut" && shot.position > 0 ? `转场 ${TRANSITION_LABEL[shot.transition]}` : ""].filter(Boolean).join(" · ")],
        ["场景", shot.scene],
        ["画面", shot.imagePrompt],
        ["动作", shot.action],
        ["运动", shot.videoPrompt],
        ["对白", shot.dialogue ? `${shot.speaker || "旁白"}：${shot.dialogue}` : "无"],
    ];
    return (
        <li className={`drama-sdx-shot ${editing ? "is-editing" : ""}`}>
            <div className="drama-sdx-shot-head">
                <b className="drama-sdx-shot-index">{number}</b>
                <span className="drama-sdx-chip">{shot.dialogue ? "对话镜头" : "动作镜头"}</span>
                <span className="drama-sdx-shot-time">
                    {secondsLabel(startMs)}–{secondsLabel(startMs + shot.durationMs)}
                </span>
                <span className="drama-sdx-shot-duration">{secondsLabel(shot.durationMs)}</span>
                <span className="drama-sdx-spacer" />
                {onDiscuss ? (
                    <Button size="small" type="text" icon={<MessageCircle className="size-3.5" />} disabled={busy} onClick={onDiscuss}>
                        与小影讨论
                    </Button>
                ) : null}
                {onInsert ? (
                    <Tooltip title="在后面插入空镜头">
                        <Button size="small" icon={<Plus className="size-3.5" />} disabled={busy} onClick={() => onInsert("after")}>
                            镜
                        </Button>
                    </Tooltip>
                ) : null}
                {onDelete ? (
                    <Tooltip title={deletable ? "删除镜头" : "剧情段唯一的镜头不能删"}>
                        <Button
                            size="small"
                            icon={<Trash2 className="size-3.5" />}
                            aria-label="删除镜头"
                            disabled={busy || !deletable}
                            onClick={() =>
                                modal.confirm({
                                    title: `删除镜头 ${number}？`,
                                    content: "删除后本段提示词与视频需要重新生成。",
                                    okText: "删除",
                                    okButtonProps: { danger: true },
                                    cancelText: "取消",
                                    centered: true,
                                    onOk: onDelete,
                                })
                            }
                        />
                    </Tooltip>
                ) : null}
                <Button size="small" disabled={busy} onClick={() => setMediaOpen(true)}>
                    图片与视频
                </Button>
                <Button size="small" type={editing ? "primary" : "default"} icon={<Pencil className="size-3.5" />} aria-pressed={editing} onClick={onEdit}>
                    {editing ? "完成" : "编辑"}
                </Button>
            </div>
            {editing ? (
                <ShotEditor key={shot.id} shot={shot} onPatch={onPatch} />
            ) : (
                <dl className="drama-sdx-shot-body">
                    {rows
                        .filter(([, value]) => value)
                        .map(([label, value]) => (
                            <div key={label}>
                                <dt>{label}</dt>
                                <dd>
                                    <HighlightCast text={value} names={names} />
                                </dd>
                            </div>
                        ))}
                </dl>
            )}
            <WorkflowShotMediaDialog open={mediaOpen} projectId={shot.projectId} shot={shot} onClose={() => setMediaOpen(false)} onChanged={onChanged} />
        </li>
    );
}

const PROMPT_EDITOR_MIN = 260;
const PROMPT_EDITOR_MAX = 560;

/**
 * 完整视频提示词：与画布视频节点的提示词面板一致，正文里的“参考图N”显示为带缩略图的引用，输入 @ 可插入本段参考图。
 * 提交时按所选模型的实际图片顺序编译引用编号；编辑内容保留本段的资产编号。
 */
export function SegmentPrompt({
    segment,
    projectId,
    episodeId,
    promptModel,
    castById,
    disabled,
    writing,
    onSave,
    onWrite,
    inline = false,
    onOpenModal,
    showPreviews = true,
    onDraftChange,
}: {
    segment: DramaSegment;
    projectId: string;
    episodeId: string;
    promptModel?: DramaModelChoice;
    castById: Map<string, DramaCast>;
    disabled: boolean;
    writing: boolean;
    onSave: (override: string) => Promise<unknown>;
    onWrite: () => void;
    inline?: boolean;
    onOpenModal?: () => void;
    showPreviews?: boolean;
    onDraftChange?: (text: string) => void;
}) {
    const [edited, setEdited] = useState<string | null>(null);
    const draft = edited ?? segment.videoPrompt;
    useEffect(() => {
        onDraftChange?.(draft);
    }, [draft, onDraftChange]);
    const dirty = draft.trim() !== segment.videoPrompt.trim();
    const [editorHeight, setEditorHeight] = useState(PROMPT_EDITOR_MIN);
    const [showHeader, setShowHeader] = useState(false);
    const [saving, setSaving] = useState(false);
    const [saveError, setSaveError] = useState("");
    const inFlight = useRef(false);
    const { request } = segment;
    useEffect(() => {
        if (edited !== null && !dirty) setEdited(null);
    }, [edited, dirty]);
    const busy = segment.promptStatus === "queued" || segment.promptStatus === "running";
    const editingDisabled = disabled || busy || writing || saving;
    const notice = segment.custom && segment.promptStatus === "stale" ? "" : PROMPT_NOTICE[segment.promptStatus];
    const references = useMemo(() => segmentPromptEditorReferences(segment, castById, showPreviews), [castById, segment, showPreviews]);
    const used = new Set(Array.from(draft.matchAll(/@\[segment-cast:[^\]\s]+\]|参考图[0-9]+/g), (match) => match[0]));
    const attachmentsOnly = request.referenceAttachmentsOnly;
    const unknown = attachmentsOnly ? [...new Set(Array.from(draft.matchAll(DRAMA_IMAGE_REFERENCE_TOKEN), (match) => `参考图${match[1]}`))] : dirty ? [] : (request.unknownReferences ?? []);
    const sentChars = Array.from([request.header, segmentSendPromptBody(segment)].filter(Boolean).join("\n\n")).length;
    const overLimit = Boolean(!dirty && request.promptMaxChars && sentChars > request.promptMaxChars);
    const unmentioned = request.references.filter((ref) => ref.sent && !used.has(segmentPromptMention(ref)));
    const saveOverride = async (override: string) => {
        if (inFlight.current) throw new Error("提示词正在保存，请稍后再试");
        inFlight.current = true;
        setSaving(true);
        setSaveError("");
        try {
            await onSave(override);
            setEdited((current) => (current === edited ? null : current));
        } finally {
            inFlight.current = false;
            setSaving(false);
        }
    };
    const savePrompt = (next: string) => saveOverride(next.trim() === segment.generated.trim() ? "" : next.trim());
    const reportSaveError = (reason: unknown) => setSaveError(reason instanceof Error ? reason.message : "保存失败，请重试");
    const commit = () => {
        if (!dirty || editingDisabled || inFlight.current) return;
        const next = draft.trim();
        if (!next) setEdited(null);
        else void savePrompt(next).catch(reportSaveError);
    };
    const editor = (
        <CanvasResourceMentionTextarea
            value={draft}
            references={references}
            readOnly={editingDisabled}
            onChange={setEdited}
            onSubmit={commit}
            sendOnEnter={false}
            onContentSizeChange={inline ? undefined : setEditorHeight}
            mentionMenuLabels={{ connected: "本段资产与附件" }}
            className={`${inline ? "drama-sheet-editor-input" : "drama-sdx-editor-input"} thin-scrollbar`}
            style={{ color: "var(--text-primary)" }}
            aria-label="完整视频提示词"
            placeholder={attachmentsOnly ? "用资产名称或造型描述画面" : "本段视频提示词"}
            onBlur={commit}
            onKeyDown={(event) => {
                if (event.key === "Escape" && dirty && !editingDisabled) {
                    event.stopPropagation();
                    setEdited(null);
                }
            }}
        />
    );
    if (inline)
        return (
            <section className="drama-sheet-prompt" aria-label="视频提示词">
                <div className="drama-sheet-editor">{editor}</div>
                <div className="drama-sheet-prompt-foot">
                    {promptModel && <SegmentPromptRewrite projectId={projectId} episodeId={episodeId} segment={segment} prompt={draft} model={promptModel} disabled={editingDisabled} onApply={savePrompt} inlineReferences={references} />}
                    {onOpenModal && (
                        <button type="button" className="drama-sheet-link" onMouseDown={(e) => e.preventDefault()} onClick={onOpenModal}>
                            <Pencil size={11} />
                            弹窗编辑
                        </button>
                    )}
                    {(saving || dirty) && <small role="status">{saving ? "保存中…" : "编辑中 · 移开保存"}</small>}
                    {notice && !promptReady(segment) && <small title={segment.promptError}>{notice}</small>}
                </div>
                {(saveError || overLimit || unknown.length > 0) && (
                    <small className="drama-sheet-error" role="alert">
                        {saveError || (overLimit ? `超过提示词上限 ${request.promptMaxChars} 字` : `请核对 ${unknown.join("、")}`)}
                    </small>
                )}
            </section>
        );
    return (
        <section className="drama-sdx-section drama-sdx-prompt" aria-label="完整视频提示词" tabIndex={-1}>
            <div className="drama-sdx-section-head">
                <strong>完整视频提示词</strong>
                {segment.custom ? <span className="drama-sdx-chip is-accent">已手动改写</span> : null}
                <small>{attachmentsOnly ? "用人物、造型或道具名称描述画面，所选图片随段发送。" : "输入 @ 按名称引用资产，双击引用查看原图；资产名称对应当前参考图编号"}</small>
                {segment.custom ? (
                    <Button size="small" type="text" icon={<RotateCcw className="size-3.5" />} disabled={editingDisabled} onMouseDown={(event) => event.preventDefault()} onClick={() => void saveOverride("").catch(reportSaveError)}>
                        {segment.promptStatus === "review" ? "采用 AI 版本" : "恢复模型版本"}
                    </Button>
                ) : null}
            </div>
            <div className="drama-asset-legend" aria-label="资产类型颜色">
                {Object.entries(DRAMA_ASSET_KIND_LABEL).map(([kind, label]) => (
                    <span key={kind} className="drama-asset-kind" data-asset-kind={kind}>
                        {label}
                    </span>
                ))}
                <small>正文可直接修改</small>
            </div>
            {promptModel ? <SegmentPromptRewrite projectId={projectId} episodeId={episodeId} segment={segment} prompt={draft} model={promptModel} disabled={editingDisabled} onApply={savePrompt} /> : null}
            {notice && segment.videoPrompt ? <PromptNotice segment={segment} text={notice} /> : null}
            {segment.promptStatus === "review" ? (
                <details className="drama-sdx-prefix">
                    <summary>查看 AI 新稿</summary>
                    <pre>{displaySegmentPrompt(segment, segment.generated)}</pre>
                </details>
            ) : null}
            {segment.promptStatus === "conflict" || segment.promptStatus === "review" || (segment.promptStatus === "stale" && !segment.custom) ? (
                <Button size="small" disabled={!draft.trim() || overLimit || unknown.length > 0 || editingDisabled} onMouseDown={(event) => event.preventDefault()} onClick={() => void saveOverride(draft.trim()).catch(reportSaveError)}>
                    确认使用当前提示词
                </Button>
            ) : null}
            {request.header ? (
                <div className="drama-sdx-prefix" aria-label="提示词参考图说明">
                    <div className="drama-sdx-prefix-head">
                        <span>复制提示词时附带参考图说明</span>
                        <button type="button" className="drama-sdx-link" aria-expanded={showHeader} onClick={() => setShowHeader((value) => !value)}>
                            {showHeader ? "收起原文" : "查看原文"}
                        </button>
                    </div>
                    <div className="drama-sdx-prefix-refs">
                        {request.references.map((ref) => {
                            const resourceId = ref.resourceId || castById.get(ref.castId)?.imageResourceId;
                            const label = attachmentsOnly || ref.castId ? ref.name : `${ref.label}：${ref.name}`;
                            const caption = ref.sent ? label : `${label}（未附图）`;
                            const chip = (
                                <span
                                    key={ref.castId || ref.resourceId}
                                    className={`drama-sdx-prefix-ref drama-asset-reference ${ref.sent ? "" : "is-missing"} ${attachmentsOnly || used.has(segmentPromptMention(ref)) ? "" : "is-unused"}`}
                                    data-asset-kind={ref.kind}
                                    title={resourceId ? undefined : caption}
                                    tabIndex={resourceId ? 0 : undefined}
                                    aria-label={caption}
                                >
                                    <span className="drama-sdx-prefix-thumb">{resourceId ? <MediaThumb resourceId={resourceId} alt="" /> : null}</span>
                                    <b>{DRAMA_ASSET_KIND_LABEL[ref.kind]}</b>
                                    {ref.name}
                                    {!attachmentsOnly && !ref.castId ? <small>{ref.label}</small> : null}
                                </span>
                            );
                            if (!resourceId) return chip;
                            return (
                                <Popover
                                    key={ref.castId || ref.resourceId}
                                    trigger={["hover", "focus"]}
                                    mouseEnterDelay={0.2}
                                    placement="bottom"
                                    content={
                                        <figure className="drama-sdx-prefix-preview">
                                            <CachedResourceImage storageKey={`resource:${resourceId}`} alt={caption} eager draggable={false} />
                                            <figcaption>{caption}</figcaption>
                                        </figure>
                                    }
                                >
                                    {chip}
                                </Popover>
                            );
                        })}
                    </div>
                    {showHeader ? <pre>{request.header}</pre> : null}
                </div>
            ) : null}
            {!segment.videoPrompt && !draft && !busy ? (
                <div className="drama-sd-write">
                    <span>
                        {notice}
                        {segment.promptStatus === "failed" && segment.promptError ? `：${segment.promptError}` : ""}
                    </span>
                    <Button size="small" type="primary" icon={<PenLine className="size-3.5" />} loading={writing} onClick={onWrite}>
                        {segment.promptStatus === "none" ? "让模型撰写" : "重新撰写"}
                    </Button>
                </div>
            ) : null}
            {segment.videoPrompt || draft || !busy ? (
                <div className="drama-sdx-editor" style={{ height: Math.min(PROMPT_EDITOR_MAX, Math.max(PROMPT_EDITOR_MIN, editorHeight + 4)) }}>
                    {editor}
                </div>
            ) : (
                <div className="drama-sd-empty">
                    <Loader2 className="size-5 animate-spin" aria-hidden />
                    <span>{notice}</span>
                    <small>写好后自动显示</small>
                </div>
            )}
            {unknown.length ? (
                <p className="drama-sg-note is-error" role="alert">
                    {attachmentsOnly ? `当前协议按附件发送图片，请将正文里的 ${unknown.join("、")} 改为对应的人物、造型或素材名称。` : `正文里的 ${unknown.join("、")} 未关联本段资产或附件。`}
                </p>
            ) : !attachmentsOnly && draft && unmentioned.length ? (
                <p className="drama-sg-note">正文未引用：{unmentioned.map((ref) => (ref.castId ? ref.name : `${ref.label}：${ref.name}`)).join("、")}</p>
            ) : null}
            {overLimit ? (
                <p className="drama-sg-note is-error" role="alert">
                    连同开头的参考图说明共 {sentChars} 个字符，超过视频模型上限 {request.promptMaxChars} 个字符。
                    {segment.custom ? "手动改写的版本需要精简后才能生成视频。" : "生成视频时会按上限自动重新撰写，不会截断。"}
                </p>
            ) : null}
            {saveError ? (
                <p className="drama-sg-note is-error" role="alert">
                    {saveError}
                </p>
            ) : null}
            <div className="drama-sd-pane-foot">
                {saving ? (
                    <span role="status">正在保存提示词…</span>
                ) : dirty ? (
                    <span className="is-dirty">未保存</span>
                ) : (
                    <span className={overLimit ? "is-over" : undefined} title="包含开头的附件说明与正文">
                        发送全文 {sentChars}
                        {request.promptMaxChars ? ` / ${request.promptMaxChars}` : ""} 字
                    </span>
                )}
            </div>
        </section>
    );
}

function PromptNotice({ segment, text }: { segment: DramaSegment; text: ReactNode }) {
    const busy = segment.promptStatus === "queued" || segment.promptStatus === "running";
    return (
        <div className={`drama-sd-notice is-${segment.promptStatus === "conflict" || segment.promptStatus === "review" ? "stale" : segment.promptStatus}`}>
            {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : null}
            <span>
                {text}
                {(segment.promptStatus === "failed" || segment.promptStatus === "conflict" || segment.promptStatus === "review") && segment.promptError ? `：${segment.promptError}` : ""}
            </span>
        </div>
    );
}

/** 单个镜头的剧本内容；镜头是撰写段提示词的素材，不再单独生成媒体。 */
export function ShotEditor({ shot, onPatch }: { shot: DramaShot; onPatch: (patch: DramaShotPatch) => void }) {
    return (
        <div className="drama-sd-form">
            <FieldText label="台词" value={shot.dialogue} placeholder="无台词" onSave={(value) => onPatch({ dialogue: value })} />
            <div className="drama-sd-row">
                <label className="drama-sd-field">
                    <span className="drama-sd-label">
                        <span>说话人</span>
                    </span>
                    <Input
                        defaultValue={shot.speaker}
                        key={`${shot.id}-speaker-${shot.speaker}`}
                        placeholder="旁白"
                        aria-label="说话人"
                        onBlur={(event) => {
                            if (event.target.value.trim() !== shot.speaker) onPatch({ speaker: event.target.value });
                        }}
                    />
                </label>
                <label className="drama-sd-field">
                    <span className="drama-sd-label">
                        <span>时长</span>
                    </span>
                    <InputNumber
                        key={`${shot.id}-${shot.durationMs}`}
                        className="!w-full"
                        min={1}
                        max={60}
                        step={0.5}
                        precision={1}
                        defaultValue={shot.durationMs / 1000}
                        suffix="秒"
                        aria-label="镜头时长"
                        onBlur={(event) => {
                            const seconds = Number(event.target.value);
                            if (Number.isFinite(seconds) && Math.abs(seconds * 1000 - shot.durationMs) >= 50) onPatch({ durationSeconds: seconds });
                        }}
                        onPressEnter={(event) => (event.target as HTMLInputElement).blur()}
                    />
                </label>
            </div>
            <div className="drama-sd-row is-three">
                <label className="drama-sd-field">
                    <span className="drama-sd-label">
                        <span>景别</span>
                    </span>
                    <Select className="w-full" value={shot.shotSize || undefined} placeholder="自动" aria-label="景别" options={SHOT_SIZES.map((value) => ({ value, label: value }))} onChange={(value) => onPatch({ shotSize: value })} />
                </label>
                <label className="drama-sd-field">
                    <span className="drama-sd-label">
                        <span>运镜</span>
                    </span>
                    <Select className="w-full" value={shot.camera || undefined} placeholder="自动" aria-label="运镜" options={CAMERAS.map((value) => ({ value, label: value }))} onChange={(value) => onPatch({ camera: value })} />
                </label>
                <label className="drama-sd-field">
                    <span className="drama-sd-label">
                        <span>转场</span>
                    </span>
                    <Select
                        className="w-full"
                        value={(shot.transition || "cut") as DramaTransition}
                        aria-label="转场"
                        options={(Object.keys(TRANSITION_LABEL) as DramaTransition[]).map((value) => ({ value, label: TRANSITION_LABEL[value] }))}
                        disabled={shot.position === 0}
                        onChange={(value) => onPatch({ transition: value })}
                    />
                </label>
            </div>
            <FieldText label="动作" value={shot.action} rows={2} onSave={(value) => onPatch({ action: value })} />
            <FieldText label="运动" value={shot.videoPrompt} rows={2} placeholder="镜头内的运动与运镜描述，可留空" onSave={(value) => onPatch({ videoPrompt: value })} />
            <FieldText label="起幅画面" value={shot.imagePrompt} rows={2} onSave={(value) => onPatch({ imagePrompt: value })} />
            {shot.sourceQuote ? (
                <div className="drama-sd-quote">
                    <span className="drama-sd-label">
                        <span>原文</span>
                    </span>
                    <p>「{shot.sourceQuote}」</p>
                </div>
            ) : null}
        </div>
    );
}

function FieldText({ label, value, placeholder, rows = 1, onSave }: { label: string; value: string; placeholder?: string; rows?: number; onSave: (value: string) => void }) {
    const [draft, setDraft] = useState(value);
    useEffect(() => setDraft(value), [value]);
    return (
        <label className="drama-sd-field">
            <span className="drama-sd-label">
                <span>{label}</span>
                {draft !== value ? <small className="is-dirty">未保存</small> : null}
            </span>
            <Input.TextArea
                value={draft}
                placeholder={placeholder}
                autoSize={{ minRows: rows, maxRows: 5 }}
                onChange={(event) => setDraft(event.target.value)}
                onBlur={() => {
                    if (draft.trim() !== value.trim()) onSave(draft);
                }}
            />
        </label>
    );
}
