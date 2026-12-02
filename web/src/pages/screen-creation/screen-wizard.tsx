import { Button } from "antd";
import { Box, Expand, Frame, Layers3, ScanLine, UserRound } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { ScreenWizardFields } from "@/lib/canvas/irregular-screen-fields";
import { Checkbox } from "@/components/ui/base/checkbox";
import { CanvasImagePreview } from "@/components/canvas/canvas-image-preview";
import { ImageUpload, WizardText } from "./screen-creation-inputs";
import { ScreenCreationPreviewImage } from "./screen-creation-preview-image";
import { ScreenCreationMaskGuide } from "./screen-creation-mask-guide";
import type { ScreenCreationImage, ScreenCreationWorkspaceProps } from "./screen-creation-types";
import { ScreenWizardGeneration, ScreenWizardGenerationPrompt } from "./screen-wizard-generation";
import "./screen-wizard.css";

export type ScreenWizardProps = {
    step: 1 | 2 | 3 | 4;
    fields: ScreenWizardFields;
    onChange: (patch: Partial<ScreenWizardFields>) => void;
    controls: ScreenCreationWorkspaceProps;
    originalUV?: ScreenCreationImage | null;
    subject?: ScreenCreationImage | null;
    maskSource?: string | null;
    onUploadUV: (file: File) => void | Promise<void>;
    onUploadDisplayMask: (file: File) => void | Promise<void>;
    onClearDisplayMask: () => void;
    onUploadSubject: (file: File) => void | Promise<void>;
    onClearSubject: () => void;
    deliveryWidth?: number;
    onDeliveryWidthChange: (width: number) => void;
};

const stepContent = [
    { title: "确认屏幕结构", hint: "核对 UV 的外框和折角。需要限定显示范围时可添加蒙版。", preview: "结构预览", icon: ScanLine },
    { title: "搭建屏内空间", hint: "描述折角两侧如何连接，再确定边框的材质与造型。", preview: "空间与边框预览", icon: Box },
    { title: "设定画面主体", hint: "上传一张参考照片，或用文字描述主体。", preview: "结构与主体对照", icon: UserRound },
    { title: "设置光影并生成", hint: "选择本次使用的模型，核对光照、材质与生成输入。", preview: "生成输入预览", icon: Layers3 },
];

function ImageFigure({ image, title, children }: { image?: ScreenCreationImage | null; title: string; children?: ReactNode }) {
    const [previewOpen, setPreviewOpen] = useState(false);
    return (
        <figure className="screen-wizard-figure">
            {image ? (
                <button type="button" className="screen-wizard-image" aria-label={`放大${title}`} onClick={() => setPreviewOpen(true)}>
                    <ScreenCreationPreviewImage src={image.url} storageKey={image.storageKey} alt={title} eager fallback={<span>图片暂时无法显示</span>} />
                    <span className="screen-wizard-expand">
                        <Expand size={15} aria-hidden />
                    </span>
                </button>
            ) : (
                <div className="screen-wizard-image">
                    <span>{children || "尚未上传"}</span>
                </div>
            )}
            <figcaption>{title}</figcaption>
            {previewOpen && image && <CanvasImagePreview src={image.url} storageKey={image.storageKey} alt={title} onClose={() => setPreviewOpen(false)} />}
        </figure>
    );
}

function WizardPreview({ step, fields, controls, subject, originalUV }: ScreenWizardProps) {
    const [view, setView] = useState<"uv" | "mask" | "overlay">("uv");
    const hasMask = Boolean(controls.effectiveMaskUrl || controls.effectiveMaskStorageKey);
    const uv = controls.mask;
    const mask = hasMask ? { url: controls.effectiveMaskUrl || "", storageKey: controls.effectiveMaskStorageKey, name: "显示范围蒙版" } : null;
    const source = originalUV || uv;
    const { preview, icon: Icon } = stepContent[step - 1];
    const current = step === 1 && hasMask ? view : "uv";
    return (
        <section className={"screen-wizard-preview" + (step === 4 ? " is-generation" : "")} aria-label={preview}>
            <div className="screen-wizard-panel-head">
                <h2>
                    <Icon aria-hidden size={17} />
                    {preview}
                </h2>
            </div>
            {step === 1 && (
                <div className="screen-wizard-tabs" role="group" aria-label="结构视图">
                    {(
                        [
                            ["uv", "UV 原图"],
                            ["mask", "有效区域"],
                            ["overlay", "叠加检查"],
                        ] as const
                    ).map(([id, label]) => (
                        <button type="button" aria-pressed={current === id} key={id} disabled={id !== "uv" && !hasMask} onClick={() => setView(id)}>
                            {label}
                        </button>
                    ))}
                </div>
            )}
            {step <= 2 ? (
                <div className="screen-wizard-stage">
                    {source ? (
                        <div className="screen-wizard-fit">
                            <ScreenCreationPreviewImage
                                eager
                                storageKey={current === "mask" ? mask?.storageKey : source.storageKey}
                                src={current === "mask" ? mask?.url || "" : source.url}
                                alt={current === "mask" ? "显示范围蒙版" : "屏幕 UV 结构图"}
                                fallback={<span>图片暂时无法显示</span>}
                            />
                            {current === "overlay" && mask && <ScreenCreationPreviewImage eager className="screen-wizard-mask-overlay" storageKey={mask.storageKey} src={mask.url} alt="显示区域叠加" fallback={null} />}
                        </div>
                    ) : (
                        <div className="screen-wizard-empty">
                            <Frame aria-hidden size={32} />
                            <span>上传屏幕 UV 后在此核对结构</span>
                        </div>
                    )}
                </div>
            ) : (
                <div className={"screen-wizard-image-grid" + (step === 4 ? " is-inputs" : "")}>
                    <ImageFigure image={source} title="UV 结构图" />
                    {step === 4 && (
                        <ImageFigure image={mask} title="显示范围蒙版">
                            本次未使用
                        </ImageFigure>
                    )}
                    <ImageFigure image={step === 3 || (fields.useSubject && fields.referenceMode === "joint") ? subject : null} title="主体参考图">
                        {step === 4 && !(fields.useSubject && fields.referenceMode === "joint") ? "本次未使用" : "尚未上传"}
                    </ImageFigure>
                </div>
            )}
            {step === 1 && (
                <p>
                    {current === "overlay"
                        ? "浅色叠加区域将在屏内显示，可对照折角、内沿与屏幕边界。"
                        : current === "mask"
                          ? "白色为屏内，黑色为屏外。"
                          : source?.width && source.height
                            ? "原稿尺寸　" + source.width + " × " + source.height + " px"
                            : "支持黑底结构图和透明 PNG 蒙版。"}
                </p>
            )}
            {step === 2 && (
                <dl className="screen-wizard-summary">
                    <div>
                        <dt>场景主题</dt>
                        <dd>{fields.scene || "待填写"}</dd>
                    </div>
                    <div>
                        <dt>边框材质</dt>
                        <dd>{fields.frameMaterial || "待填写"}</dd>
                    </div>
                </dl>
            )}
            {step === 3 && (
                <dl className="screen-wizard-summary">
                    <div>
                        <dt>主体位置</dt>
                        <dd>{fields.position || "待填写"}</dd>
                    </div>
                    <div>
                        <dt>参考特征</dt>
                        <dd>{subject ? fields.traits.join("、") || "整体造型" : "文字描述"}</dd>
                    </div>
                </dl>
            )}
            {step === 4 && controls.generationMode === "img2img" && <ImageFigure image={controls.reference} title="整图改绘底图" />}
        </section>
    );
}

export function ScreenWizard(props: ScreenWizardProps) {
    const { step, fields, controls, subject, originalUV, onChange } = props;
    const disabled = controls.loading || controls.uploading || controls.busy;
    const source = originalUV || controls.mask;
    const maskReady = Boolean(controls.effectiveMaskUrl || controls.effectiveMaskStorageKey);
    const maskImage = maskReady
        ? { name: props.maskSource === "uploaded" ? "已上传的显示范围" : "当前显示范围", url: controls.effectiveMaskUrl || "", storageKey: controls.effectiveMaskStorageKey, width: controls.mask?.width, height: controls.mask?.height }
        : null;
    const info = stepContent[step - 1];
    const subjectChange = (patch: Partial<ScreenWizardFields>) => onChange({ ...patch, useSubject: true });
    return (
        <div className="screen-wizard-layout">
            <section className="screen-wizard-panel" aria-label={info.title}>
                <div className="screen-wizard-panel-head">
                    <h2>{info.title}</h2>
                    <p>{info.hint}</p>
                </div>
                <fieldset disabled={disabled} className="screen-wizard-fields">
                    {step === 1 && (
                        <>
                            <ImageUpload label="屏幕 UV 结构图" hint="PNG 或 JPEG，可使用黑底 UV 或透明蒙版" value={source || null} disabled={disabled} onUpload={props.onUploadUV} onClear={controls.clearMask} />
                            <ScreenCreationMaskGuide />
                            {source && (
                                <>
                                    <ImageUpload label="显示范围蒙版" optional hint="上传同画幅灰度 PNG 或屏外透明 PNG" accept="image/png" value={maskImage} disabled={disabled} onUpload={props.onUploadDisplayMask} />
                                    <p className="screen-creation-hint">
                                        {!maskReady
                                            ? "当前仅使用 UV，成图保留模型返回的画面。"
                                            : props.maskSource === "black-background"
                                              ? "已从画布四周的黑色背景提取候选范围。请核对断线、镂空及屏内黑色区域。"
                                              : props.maskSource === "alpha"
                                                ? "已从透明度提取显示范围。请在右侧检查有效区域。"
                                                : "可切换有效区域与叠加检查，核对折角和外轮廓。"}
                                    </p>
                                    {maskReady && (
                                        <div className="screen-wizard-choices">
                                            <Button size="small" disabled={disabled} onClick={props.onClearDisplayMask}>
                                                仅使用 UV
                                            </Button>
                                        </div>
                                    )}
                                </>
                            )}
                        </>
                    )}
                    {step === 2 && (
                        <>
                            <WizardText label="场景主题" required value={fields.scene} setValue={(scene) => onChange({ scene })} placeholder="例如，八音盒内厅" />
                            <WizardText label="边框材质" required value={fields.frameMaterial} setValue={(frameMaterial) => onChange({ frameMaterial })} placeholder="例如，雕花胡桃木或拉丝金属" />
                            <WizardText label="边框造型" required value={fields.frameShape} setValue={(frameShape) => onChange({ frameShape })} placeholder="例如，双层边框沿转角连续衔接" />
                            <WizardText label="屏内空间" multi value={fields.space} setValue={(space) => onChange({ space })} placeholder="顶面、侧壁与后墙怎样衔接" />
                            {fields.legacyPrompt && (
                                <details>
                                    <summary>原场景画面描述</summary>
                                    <p>{fields.legacyPrompt}</p>
                                </details>
                            )}
                        </>
                    )}
                    {step === 3 && (
                        <>
                            <ImageUpload label="主体参考图" optional hint="PNG 或 JPEG，可与屏幕 UV 使用不同画幅" value={subject || null} disabled={disabled} onUpload={props.onUploadSubject} onClear={props.onClearSubject} />
                            {subject && (
                                <div className="screen-creation-field">
                                    <span>希望参考哪些特征</span>
                                    <div className="screen-wizard-choices" role="group" aria-label="参考特征">
                                        {["造型", "姿态", "材质"].map((trait) => (
                                            <Button
                                                key={trait}
                                                size="small"
                                                aria-pressed={fields.traits.includes(trait)}
                                                onClick={() => subjectChange({ traits: fields.traits.includes(trait) ? fields.traits.filter((t) => t !== trait) : [...fields.traits, trait] })}
                                            >
                                                {trait}
                                            </Button>
                                        ))}
                                    </div>
                                </div>
                            )}
                            <WizardText label="主体描述" multi value={fields.subject} setValue={(subject) => subjectChange({ subject })} placeholder="主体是什么，需要保留哪些外形特征" />
                            <div className="screen-wizard-duo">
                                <WizardText label="主体位置" value={fields.position} setValue={(position) => subjectChange({ position })} placeholder="例如，转角前方" />
                                <WizardText label="主体尺度" value={fields.scale} setValue={(scale) => subjectChange({ scale })} placeholder="例如，占屏高一半" />
                            </div>
                            <details className="screen-wizard-details">
                                <summary>前中远景与探出效果</summary>
                                <WizardText label="前景" value={fields.foreground} setValue={(foreground) => subjectChange({ foreground })} />
                                <WizardText label="中景" value={fields.midground} setValue={(midground) => subjectChange({ midground })} />
                                <WizardText label="远景" value={fields.background} setValue={(background) => subjectChange({ background })} />
                                <Checkbox checked={fields.pop} onChange={(event) => subjectChange({ pop: event.target.checked })}>
                                    主体探出内框平面
                                </Checkbox>
                            </details>
                        </>
                    )}
                    {step === 4 && <ScreenWizardGeneration {...props} />}
                </fieldset>
            </section>
            <div className="screen-wizard-side">
                <WizardPreview {...props} />
                {step === 4 && <ScreenWizardGenerationPrompt fields={fields} onChange={onChange} controls={controls} />}
            </div>
        </div>
    );
}
