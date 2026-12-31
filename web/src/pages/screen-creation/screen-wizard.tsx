import { Button } from "antd";
import { Check, ChevronDown, Sun, Images, Expand, Frame, Layers3, Palette, ScanLine, UserRound } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { screenSceneDescription, type ScreenWizardFields } from "@/lib/canvas/irregular-screen-fields";
import { Checkbox } from "@/components/ui/base/checkbox";
import { CanvasImagePreview } from "@/components/canvas/canvas-image-preview";
import { ImageUpload, WizardFieldHelp, WizardText } from "./screen-creation-inputs";
import { ScreenCreationPreviewImage } from "./screen-creation-preview-image";
import { ScreenCreationMaskGuide } from "./screen-creation-mask-guide";
import type { ScreenCreationImage, ScreenCreationWorkspaceProps, ScreenStudioProps } from "./screen-creation-types";
import { ScreenWizardGeneration, ScreenWizardGenerationPrompt } from "./screen-wizard-generation";
import { ScreenSingleFramePreview } from "./screen-version-review";
import { ScreenStyleFields } from "./screen-style-fields";
import "./screen-wizard.css";

export type ScreenWizardProps = {
    step: 1 | 2 | 3 | 4;
    fields: ScreenWizardFields;
    onChange: (patch: Partial<ScreenWizardFields>) => void;
    controls: ScreenCreationWorkspaceProps;
    originalUV?: ScreenCreationImage | null;
    subject?: ScreenCreationImage | null;
    styleReference?: ScreenCreationImage | null;
    onUploadStyleReference: (file: File) => void | Promise<void>;
    onClearStyleReference: () => void;
    maskSource?: string | null;
    onUploadUV: (file: File) => void | Promise<void>;
    onUploadDisplayMask: (file: File) => void | Promise<void>;
    onClearDisplayMask: () => void;
    onUploadSubject: (file: File) => void | Promise<void>;
    onClearSubject: () => void;
    deliveryWidth?: number;
    onDeliveryWidthChange: (width: number) => void;
    agentScene?: boolean;
    sceneRequiredInvalid?: boolean;
};

const stepContent = [
    { title: "确认屏幕结构", hint: "核对结构图的外框和折角。需要限定显示范围时可添加蒙版。", preview: "结构预览", icon: ScanLine },
    { title: "选择风格", hint: "风格用于生成画面和精修。再次点击选中的风格即可取消。", preview: "已选风格", icon: Palette },
    { title: "描述画面", hint: "填写画面主题，可补充场景与主体细节，或上传参考图供 AI 优化提示词时提取主体特征。", preview: "结构与参考图", icon: UserRound },
    { title: "生成单帧", hint: "选择本次使用的模型，核对提示词和生成参数。", preview: "生成输入预览", icon: Layers3 },
];
export const screenSceneHint = stepContent[2].hint;

export const lightingPresets = [
    { name: "暖金主光", file: "golden-hour", text: "暖金色主光从上方照下，在主体后方投下柔和的阴影。" },
    { name: "冷蓝轮廓", file: "blue-backlight", text: "冷蓝色光从后方勾勒主体轮廓，正面用柔光补亮。" },
    { name: "侧面柔光", file: "rembrandt", text: "柔光从侧面照入，以浅淡的阴影突出表面纹理和边框的纵深。" },
];

const subjectHelp = {
    position: {
        description: "按观众看到的方向写左、右或中央，再用折角、圆台或内框作为参照。模型会根据位置描述和结构图近似安排主体。",
        example: "舞者站在画面右侧的圆台中央，位于折角前方，双脚踩在台面上。",
    },
    scale: {
        description: "用屏幕有效显示高度或场景物体作为比例参照。希望保留全身时，可以同时说明头顶和脚底要留多少空间。比例由模型近似呈现。",
        example: "舞者全身约占有效显示高度的一半，头顶和脚底都留出空隙。",
    },
    foreground: {
        description: "前景是最靠近观众的一层。写明是什么物体、位于画面哪一侧，以及会遮住后方物体的哪一部分。",
        example: "低矮栏杆靠近画面下沿，只遮住圆台底座，舞者全身可见。",
    },
    midground: {
        description: "中景通常放主体和承托主体的物体。写清主体与地面、台面或道具的接触关系，可用接触阴影表现落点。",
        example: "舞者站在圆台中央，脚下有贴着台面的柔和阴影。",
    },
    background: {
        description: "远景是主体后方的空间。写清远处有什么，并用透视、相对大小或明暗描述空间向后延伸的效果。",
        example: "舞者身后是向内延伸的三道拱门，越远越小、越暗。",
    },
    pop: {
        description: "勾选后，提示词会要求主体遮住一部分画面内框，形成向观众探出的视觉效果。可以在主体描述里补充探出的部位和遮挡关系。主体仍应完整留在有效显示范围内。使用显示范围蒙版时，系统会遮黑屏外和开孔。",
        example: "舞者右手朝观众伸出，遮住右侧内框的一小段，手指全部留在有效显示区域内。",
    },
};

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

function WizardPreview({ step, fields, controls, subject, originalUV, styleReference, maskSource }: ScreenWizardProps) {
    const [view, setView] = useState<"uv" | "mask" | "overlay">("uv");
    const hasMask = Boolean(controls.effectiveMaskUrl || controls.effectiveMaskStorageKey);
    const standalone = maskSource === "standalone";
    const uv = controls.mask;
    const mask = hasMask ? { url: controls.effectiveMaskUrl || "", storageKey: controls.effectiveMaskStorageKey, name: "显示范围蒙版" } : null;
    const source = originalUV || uv;
    const { preview, icon: Icon } = stepContent[step - 1];
    const current = standalone ? "mask" : step === 1 && hasMask ? view : "uv";
    return (
        <section className={"screen-wizard-preview" + (step === 4 ? " is-generation" : "")} aria-label={preview}>
            <div className="screen-wizard-panel-head">
                <h2>
                    <Icon aria-hidden size={17} />
                    {preview}
                </h2>
            </div>
            {step === 1 && !standalone && (
                <div className="screen-wizard-tabs" role="group" aria-label="结构视图">
                    {(
                        [
                            ["uv", "结构图原图"],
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
            {step === 2 && (
                <dl className="screen-wizard-summary pb-4" aria-live="polite">
                    <div>
                        <dt>制作风格</dt>
                        <dd>{fields.productionStyle || "暂未选择"}</dd>
                    </div>
                    <div>
                        <dt>类型风格</dt>
                        <dd>{fields.styleTags?.join("、") || "暂未选择"}</dd>
                    </div>
                    {fields.visualStyle?.trim() && (
                        <div className="col-span-full">
                            <dt>自定义风格</dt>
                            <dd>{fields.visualStyle}</dd>
                        </div>
                    )}
                </dl>
            )}
            {step === 1 || (step === 2 && !styleReference) ? (
                <div className="screen-wizard-stage">
                    {source ? (
                        <div className="screen-wizard-fit">
                            <ScreenCreationPreviewImage
                                eager
                                storageKey={current === "mask" ? mask?.storageKey : source.storageKey}
                                src={current === "mask" ? mask?.url || "" : source.url}
                                alt={current === "mask" ? "显示范围蒙版" : "屏幕结构图"}
                                fallback={<span>图片暂时无法显示</span>}
                            />
                            {current === "overlay" && mask && <ScreenCreationPreviewImage eager className="screen-wizard-mask-overlay" storageKey={mask.storageKey} src={mask.url} alt="显示区域叠加" fallback={null} />}
                        </div>
                    ) : (
                        <div className="screen-wizard-empty">
                            <Frame aria-hidden size={32} />
                            <span>上传屏幕结构图后在此核对结构</span>
                        </div>
                    )}
                </div>
            ) : (
                <div className="screen-wizard-image-grid">
                    {(!standalone || step !== 4) && <ImageFigure image={source} title={standalone ? "显示范围蒙版" : "线稿图"} />}
                    {step === 4 ? (
                        <ImageFigure image={mask} title="显示范围蒙版">
                            本次未使用
                        </ImageFigure>
                    ) : (
                        <>
                            {(step === 2 || styleReference) && <ImageFigure image={styleReference} title="风格参考图" />}
                            {step === 3 && <ImageFigure image={subject} title="主体参考图" />}
                        </>
                    )}
                </div>
            )}
            {step === 1 && (
                <p>
                    {standalone
                        ? "白色区域显示画面，黑色区域与开孔留空。上传线稿后可检查折角和透视。"
                        : current === "overlay"
                          ? "浅色叠加区域将在屏内显示，可对照折角、内沿与屏幕边界。"
                          : current === "mask"
                            ? "白色为屏内，黑色为屏外。用「结构图原图」或「叠加检查」查看折角、内框等结构线。"
                            : source?.width && source.height
                              ? "原稿尺寸　" + source.width + " × " + source.height + " px"
                              : "支持黑底结构图和透明 PNG 蒙版。"}
                </p>
            )}
            {step === 3 && (
                <dl className="screen-wizard-summary">
                    {fields.scene.trim() && (
                        <div className="col-span-full">
                            <dt>画面主题</dt>
                            <dd>{fields.scene}</dd>
                        </div>
                    )}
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
        </section>
    );
}

export function WizardPanel(props: ScreenWizardProps) {
    const { step, fields, controls, subject, originalUV, onChange, sceneRequiredInvalid, agentScene } = props;
    const maskUploadTrigger = useRef<HTMLButtonElement>(null);
    const disabled = controls.loading || controls.uploading || controls.busy;
    const standalone = props.maskSource === "standalone";
    const source = standalone ? null : originalUV || controls.mask;
    const maskReady = Boolean(controls.effectiveMaskUrl || controls.effectiveMaskStorageKey);
    const maskImage = maskReady
        ? { name: props.maskSource === "uploaded" ? "已上传的显示范围" : "当前显示范围", url: controls.effectiveMaskUrl || "", storageKey: controls.effectiveMaskStorageKey, width: controls.mask?.width, height: controls.mask?.height }
        : null;
    const info = stepContent[step - 1];
    const StepIcon = info.icon;
    const subjectChange = (patch: Partial<ScreenWizardFields>) => onChange({ ...patch, useSubject: true });
    const composition = step === 3 && (
        <details className="screen-wizard-details">
            <summary>
                {agentScene ? (
                    <>
                        <Layers3 size={17} aria-hidden />
                        空间构图<small>主体位置、景深与探出效果</small>
                        <ChevronDown size={16} aria-hidden />
                    </>
                ) : (
                    "主体位置、前中远景与探出效果"
                )}
            </summary>
            <div className="screen-wizard-duo">
                <WizardText label="主体位置" value={fields.position} setValue={(position) => subjectChange({ position })} placeholder="例如，转角前方" help={subjectHelp.position} />
                <WizardText label="主体尺度" value={fields.scale} setValue={(scale) => subjectChange({ scale })} placeholder="例如，占屏高一半" help={subjectHelp.scale} />
            </div>
            <WizardText label="前景" value={fields.foreground} setValue={(foreground) => subjectChange({ foreground })} help={subjectHelp.foreground} />
            <WizardText label="中景" value={fields.midground} setValue={(midground) => subjectChange({ midground })} help={subjectHelp.midground} />
            <WizardText label="远景" value={fields.background} setValue={(background) => subjectChange({ background })} help={subjectHelp.background} />
            <div className="screen-creation-setting-label">
                <Checkbox checked={fields.pop} onChange={(event) => subjectChange({ pop: event.target.checked })}>
                    主体探出内框平面
                </Checkbox>
                <WizardFieldHelp label="主体探出内框平面" {...subjectHelp.pop} />
            </div>
        </details>
    );
    return (
        <div className="screen-wizard-side">
            <section className="screen-wizard-panel" aria-label={info.title}>
                <div className="screen-wizard-panel-head">
                    <h2>
                        <StepIcon size={17} aria-hidden />
                        {info.title}
                    </h2>
                    <p>{step === 4 && controls.optimizeBeforeGeneration ? (controls.translateBeforeGeneration ? "点击生成单帧时，将先把修改后的提示词译为英文，再生成图片。" : "点击生成单帧时，尚未优化的提示词将先由 AI 优化，再生成图片。") : info.hint}</p>
                </div>
                <fieldset disabled={disabled} className={"screen-wizard-fields" + (step === 3 ? " screen-wizard-fields--scene" : "")}>
                    {step === 1 && (
                        <>
                            <ImageUpload label="屏幕结构图" optional={standalone} hint="PNG 或 JPEG，支持黑底线稿图或透明 PNG" value={source || null} disabled={disabled} onUpload={props.onUploadUV} onClear={controls.clearMask} />
                            <ScreenCreationMaskGuide />
                            {(source || standalone) && (
                                <>
                                    <ImageUpload
                                        label="显示范围蒙版"
                                        optional={!standalone}
                                        hint={standalone ? "PNG，支持灰度蒙版、屏外透明或黑底彩色图" : "上传与线稿图同画幅的 PNG，支持灰度蒙版、屏外透明或黑底彩色图"}
                                        accept="image/png"
                                        value={maskImage}
                                        disabled={disabled}
                                        triggerRef={maskUploadTrigger}
                                        onUpload={props.onUploadDisplayMask}
                                    />
                                    <p className="screen-creation-hint">
                                        {standalone
                                            ? "当前只使用蒙版确定显示范围。可补充同比例线稿以指定折角和透视。"
                                            : !maskReady
                                              ? "当前仅使用线稿图，成图保留模型返回的画面。可在上方添加显示范围蒙版。"
                                              : props.maskSource === "black-background"
                                                ? "已从画布四周的黑色背景提取候选范围。请核对断线、镂空及屏内黑色区域。"
                                                : props.maskSource === "alpha"
                                                  ? "已从透明度提取显示范围。请在右侧检查有效区域。"
                                                  : "可切换有效区域与叠加检查，核对折角和外轮廓。"}
                                    </p>
                                    {maskReady && (
                                        <div className="screen-wizard-choices">
                                            <Button
                                                size="small"
                                                disabled={disabled}
                                                onClick={(event) => {
                                                    if (event.currentTarget.ownerDocument.activeElement === event.currentTarget) maskUploadTrigger.current?.focus();
                                                    props.onClearDisplayMask();
                                                }}
                                            >
                                                {standalone ? "移除蒙版" : "仅使用线稿图"}
                                            </Button>
                                        </div>
                                    )}
                                </>
                            )}
                        </>
                    )}
                    {step === 2 && <ScreenStyleFields fields={fields} onChange={onChange} />}
                    {step === 3 && (
                        <>
                            <div className="screen-wizard-column screen-wizard-column--primary">
                                <h3 className="screen-field-group">{agentScene && <Frame size={17} aria-hidden />}画面内容</h3>
                                <WizardText
                                    label="主题"
                                    multi={agentScene}
                                    required={!fields.legacyPrompt.trim()}
                                    invalid={!!sceneRequiredInvalid && !fields.legacyPrompt.trim()}
                                    value={fields.scene}
                                    setValue={(scene) => onChange({ scene })}
                                    placeholder="例如，八音盒里的芭蕾舞"
                                />
                                <div className="screen-wizard-duo">
                                    <WizardText label="边框材质" value={fields.frameMaterial} setValue={(frameMaterial) => onChange({ frameMaterial })} placeholder="例如，雕花胡桃木或拉丝金属" />
                                    <WizardText label="边框造型" value={fields.frameShape} setValue={(frameShape) => onChange({ frameShape })} placeholder="例如，双层边框沿转角连续衔接" />
                                </div>
                                {!fields.useSubject && (subject || fields.subject || fields.position || fields.scale || fields.foreground || fields.midground || fields.background || fields.pop) && (
                                    <div className="screen-wizard-choices">
                                        <span className="screen-creation-hint">这份草稿已跳过主体设置，当前不会使用主体描述和参考图。</span>
                                        <Button size="small" onClick={() => onChange({ useSubject: true })}>
                                            恢复主体设置
                                        </Button>
                                    </div>
                                )}
                                <WizardText label="主体" multi value={fields.subject} setValue={(subject) => subjectChange({ subject })} placeholder="例如，身穿白色纱裙的木雕舞者" />
                                <WizardText
                                    label="场景描述"
                                    multi
                                    value={screenSceneDescription(fields)}
                                    setValue={(space) => onChange({ space, finish: undefined })}
                                    placeholder="例如，圆台后方是逐层延伸的拱门，地面铺着哑光深灰石材"
                                    hint={agentScene ? undefined : "可在这里补充屏内墙面、地面或主体的质感和反光。外框用料填在「边框材质」。"}
                                />
                                <WizardText label="动作" value={fields.action || ""} setValue={(action) => subjectChange({ action })} placeholder="例如，舞者踮脚旋转，右手向观众伸出" />
                                {agentScene && composition}
                            </div>
                            <div className="screen-wizard-column screen-wizard-column--secondary">
                                <h3 className="screen-field-group">{agentScene && <Sun size={17} aria-hidden />}光影与氛围</h3>
                                <div className="screen-wizard-duo screen-wizard-duo--stack">
                                    <WizardText label="光影" value={fields.lighting} setValue={(lighting) => onChange({ lighting })} placeholder="例如，左侧暖光，柔和投影" />
                                    <WizardText label="氛围" value={fields.atmosphere || ""} setValue={(atmosphere) => onChange({ atmosphere })} placeholder="例如，温馨梦幻" />
                                </div>
                                <div className="screen-creation-field">
                                    <span>光照预设</span>
                                    <div className="screen-wizard-lights" role="group" aria-label="光照预设">
                                        {lightingPresets.map((light) => (
                                            <button
                                                key={light.file}
                                                type="button"
                                                aria-pressed={fields.lighting === light.text}
                                                onClick={() => {
                                                    if (fields.lighting !== light.text) onChange({ lighting: light.text });
                                                }}
                                            >
                                                <img src={"/lighting-presets/" + light.file + ".png"} alt="" loading="lazy" />
                                                <span>{light.name}</span>
                                                {agentScene && fields.lighting === light.text && <Check size={15} aria-hidden />}
                                            </button>
                                        ))}
                                    </div>
                                </div>
                                <h3 className="screen-field-group">{agentScene && <Images size={17} aria-hidden />}参考素材</h3>
                                <div className="screen-wizard-duo">
                                    <ImageUpload
                                        label="风格参考图"
                                        optional
                                        hint={agentScene ? "参考配色、质感和光影" : "AI 优化提示词时提取配色、质感和光影。屏幕结构仍由第 1 步控制。"}
                                        value={props.styleReference || null}
                                        disabled={disabled}
                                        onUpload={props.onUploadStyleReference}
                                        onClear={props.onClearStyleReference}
                                    />
                                    <ImageUpload
                                        label="主体参考图"
                                        optional
                                        hint={agentScene ? "PNG 或 JPEG" : "PNG 或 JPEG，可与线稿图使用不同画幅"}
                                        value={subject || null}
                                        disabled={disabled}
                                        onUpload={props.onUploadSubject}
                                        onClear={props.onClearSubject}
                                    />
                                </div>
                                {subject && (
                                    <div className="screen-creation-field">
                                        {agentScene ? (
                                            <span className="scene-trait-label">
                                                主体参考特征<small>{fields.traits.length ? "已选 " + fields.traits.length + " 项" : "可多选"}</small>
                                            </span>
                                        ) : (
                                            <span>希望参考哪些特征</span>
                                        )}
                                        <div className="screen-wizard-choices" role="group" aria-label="参考特征">
                                            {["造型", "姿态", "材质"].map((trait) => {
                                                const selected = fields.traits.includes(trait);
                                                const toggle = () => subjectChange({ traits: selected ? fields.traits.filter((t) => t !== trait) : [...fields.traits, trait] });
                                                return agentScene ? (
                                                    <button key={trait} type="button" className="scene-trait" aria-pressed={selected} onClick={toggle}>
                                                        <span className="scene-trait-check" aria-hidden>
                                                            {selected && <Check size={12} strokeWidth={3} />}
                                                        </span>
                                                        {trait}
                                                    </button>
                                                ) : (
                                                    <Button key={trait} size="small" aria-pressed={selected} onClick={toggle}>
                                                        {trait}
                                                    </Button>
                                                );
                                            })}
                                        </div>
                                    </div>
                                )}
                                {!agentScene && composition}
                                {fields.legacyPrompt && (
                                    <details>
                                        <summary>原场景画面描述</summary>
                                        <p>{fields.legacyPrompt}</p>
                                    </details>
                                )}
                            </div>
                        </>
                    )}
                    {step === 4 && <ScreenWizardGeneration {...props} />}
                </fieldset>
            </section>
            {step === 4 && <ScreenWizardGenerationPrompt fields={fields} onChange={onChange} controls={controls} />}
        </div>
    );
}

export function screenWizardProps(studio: ScreenStudioProps, step: ScreenWizardProps["step"]): ScreenWizardProps {
    return {
        step,
        fields: studio.fields,
        onChange: studio.onFieldsChange,
        controls: studio,
        subject: studio.subject,
        styleReference: studio.styleReference,
        originalUV: studio.originalUV,
        maskSource: studio.maskSource,
        onUploadStyleReference: studio.uploadStyleReference,
        onClearStyleReference: studio.clearStyleReference,
        onUploadUV: studio.uploadUV,
        onUploadDisplayMask: studio.uploadDisplayMask,
        onClearDisplayMask: studio.clearDisplayMask,
        onUploadSubject: studio.uploadSubject,
        onClearSubject: studio.clearSubject,
        deliveryWidth: studio.deliveryWidth,
        onDeliveryWidthChange: studio.setDeliveryWidth,
    };
}

export function ScreenWizard(props: ScreenWizardProps) {
    return (
        <div className="screen-wizard-layout">
            <WizardPanel {...props} />
            <div className="screen-wizard-side">
                {props.step === 4 && <ScreenSingleFramePreview controls={props.controls} />}
                <WizardPreview {...props} />
            </div>
        </div>
    );
}
