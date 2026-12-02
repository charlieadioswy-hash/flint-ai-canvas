import { Button, Popover } from "antd";
import { ChevronDown } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { ImageSizePicker } from "@/components/image-size-picker";
import { LiblibLoraFields } from "@/components/liblib-lora-fields";
import { ModelPicker } from "@/components/model-picker";
import { Callout } from "@/components/ui/product/callout";
import { parseIrregularScreenOutputSize } from "@/lib/canvas/irregular-screen-domain";
import { screenWizardPrompt, screenWizardStructuredPrompt } from "@/lib/canvas/irregular-screen-fields";
import { screenModelDefaults, screenModelError, screenUsesImageReferences } from "@/lib/canvas/irregular-screen-model";
import { ImageUpload, ScreenCreationGenerationMode, WizardText } from "./screen-creation-inputs";
import { ScreenCreationAdvanced } from "./screen-creation-advanced";
import type { ScreenWizardProps } from "./screen-wizard";
import { ScreenWizardPromptEditor } from "./screen-wizard-prompt-editor";

const lights = [
    { name: "暖金主光", file: "golden-hour", text: "Warm golden key light from above with a soft shadow behind the subject." },
    { name: "冷蓝轮廓", file: "blue-backlight", text: "Cool blue rim light from the rear with a soft frontal fill." },
    { name: "侧面柔光", file: "rembrandt", text: "Soft side lighting with gentle shadows that reveal surface texture and frame depth." },
];

export function ScreenWizardGeneration({ fields, onChange, controls, subject, originalUV, deliveryWidth, onDeliveryWidthChange }: ScreenWizardProps) {
    const [sizeOpen, setSizeOpen] = useState(false);
    const referenceHintId = useId();
    const disabled = controls.busy || controls.uploading || controls.loading;
    const joint = Boolean(subject && fields.useSubject && fields.referenceMode === "joint");
    const { protocol } = screenModelDefaults(controls.config, controls.model);
    const standard = Boolean(controls.model && screenUsesImageReferences(controls.config, controls.model));
    const hasDisplayMask = Boolean(controls.effectiveMaskStorageKey || controls.effectiveMaskUrl);
    const modelSize = controls.modelSize || controls.size;
    const source = originalUV || controls.mask;
    const frame = parseIrregularScreenOutputSize(controls.size);
    const workingUV = controls.mask;
    const needsPadding = frame && workingUV?.width && workingUV.height && frame.width * workingUV.height !== frame.height * workingUV.width;
    const deliveryLabel = (value: number) => {
        if (!source?.width || !source.height) return "长边 " + value + " px";
        const scale = value / Math.max(source.width, source.height);
        return Math.max(1, Math.round(source.width * scale)) + " × " + Math.max(1, Math.round(source.height * scale));
    };
    return (
        <>
            <div className="screen-creation-field">
                <span>生图模型</span>
                <ModelPicker
                    config={controls.config}
                    value={controls.model}
                    onChange={controls.setModel}
                    capability="image"
                    modelDisabledReason={(model) => screenModelError(controls.config, model, { subject: joint, content: controls.generationMode === "img2img" })}
                    fullWidth
                    showSelectedPrice={false}
                    showOptionPrices
                    variant="creation"
                />
                {!controls.config.models.length && (
                    <Callout tone="warning" title="暂无可用的异形屏模型">
                        请联系管理员启用异形屏生图模型，再开始创作。
                    </Callout>
                )}
            </div>
            {(protocol === "liblib-image" || Boolean(controls.advanced.additionalNetwork?.length)) && (
                <LiblibLoraFields value={controls.advanced.additionalNetwork} profile={controls.profile?.lora} protocol={protocol} disabled={disabled} onChange={(additionalNetwork) => controls.setAdvanced({ additionalNetwork })} />
            )}
            <div className="screen-creation-field">
                <span>光照预设</span>
                <div className="screen-wizard-lights" role="group" aria-label="光照预设">
                    {lights.map((light) => (
                        <button key={light.file} type="button" aria-pressed={fields.lighting === light.text} onClick={() => onChange({ lighting: light.text })}>
                            <img src={"/lighting-presets/" + light.file + ".png"} alt="" loading="lazy" />
                            <span>{light.name}</span>
                        </button>
                    ))}
                </div>
            </div>
            <WizardText label="光照方向与氛围" required value={fields.lighting} setValue={(lighting) => onChange({ lighting })} placeholder="选择预设或自行填写" />
            <WizardText label="表面材质" required value={fields.finish} setValue={(finish) => onChange({ finish })} placeholder="例如，木纹清晰，金属装饰保留柔和反射" />
            <div className="screen-wizard-duo screen-wizard-generation-options">
                <label className="screen-creation-field">
                    <span>参考方式</span>
                    <select
                        aria-label="参考方式"
                        aria-describedby={standard ? referenceHintId : undefined}
                        value={joint ? "joint" : "structure"}
                        onChange={(e) => onChange(e.target.value === "joint" ? { referenceMode: "joint", useSubject: true } : { referenceMode: "structure" })}
                    >
                        <option value="joint" disabled={!subject}>
                            结构＋主体参考
                        </option>
                        <option value="structure">{standard ? "仅 UV 参考" : "仅结构控制"}</option>
                    </select>
                </label>
                <label className="screen-creation-field">
                    <span>交付尺寸</span>
                    <select value={deliveryWidth ?? 1280} onChange={(e) => onDeliveryWidthChange(Number(e.target.value))}>
                        {[1280, 1920].map((value) => (
                            <option key={value} value={value}>
                                {deliveryLabel(value)}
                            </option>
                        ))}
                    </select>
                </label>
                {standard && (
                    <p id={referenceHintId} className="screen-creation-hint">
                        {joint ? "UV 和主体作为两张参考图传入模型。" : "UV 作为参考图传入模型。"}
                        {hasDisplayMask ? "成图按显示范围蒙版遮黑屏外区域。" : "成图保留模型返回的画面。"}
                    </p>
                )}
            </div>
            <div className="screen-creation-field">
                <span>模型生成尺寸</span>
                {controls.profile ? (
                    <Popover
                        open={sizeOpen && !disabled}
                        onOpenChange={setSizeOpen}
                        trigger="click"
                        placement="bottomLeft"
                        content={
                            <div className="screen-creation-size-popover">
                                <ImageSizePicker
                                    profile={controls.profile}
                                    size={modelSize}
                                    quality={controls.quality}
                                    imageResolution={controls.imageResolution}
                                    onChange={(size, quality, resolution) => {
                                        controls.setSize(size, quality, resolution);
                                        setSizeOpen(false);
                                    }}
                                />
                            </div>
                        }
                    >
                        <Button aria-label="模型生成尺寸" aria-expanded={sizeOpen} disabled={disabled}>
                            {modelSize || "选择尺寸"} <ChevronDown size={13} />
                        </Button>
                    </Popover>
                ) : (
                    <small>请先选择可用的生图模型。</small>
                )}
                {needsPadding && <small>生成时等比补边，交付时按原 UV 比例裁去补边。</small>}
            </div>
            <details className="screen-wizard-details" open={controls.generationMode === "img2img" ? true : undefined}>
                <summary>{standard ? "整图改绘" : "整图改绘与局部重绘"}</summary>
                <ScreenCreationGenerationMode
                    generationMode={controls.generationMode}
                    setGenerationMode={controls.setGenerationMode}
                    imageToImageUnavailableReason={controls.imageToImageUnavailableReason}
                    disabled={disabled}
                    standardReferences={standard}
                />
                {controls.generationMode === "img2img" && (
                    <ImageUpload
                        label="内容原图"
                        value={controls.reference}
                        onUpload={controls.uploadReference}
                        onClear={controls.clearReference}
                        disabled={disabled}
                        hint={standard ? "作为额外参考图提供给模型" : "整图改绘使用的底图，局部重绘可直接上传与屏幕 UV 原稿同尺寸的图片"}
                    />
                )}
                {controls.generationMode === "img2img" && controls.inpaint && source?.width && source.height && (
                    <p className="screen-creation-hint">
                        内容原图必填，请上传与屏幕 UV 原稿同尺寸的图片（{source.width} × {source.height} 像素）。
                    </p>
                )}
            </details>
            {!standard && <ScreenCreationAdvanced {...controls} disabled={disabled} subjectControls={joint} />}
        </>
    );
}

export function ScreenWizardGenerationPrompt({ fields, onChange, controls }: Pick<ScreenWizardProps, "fields" | "onChange" | "controls">) {
    const promptDisclosure = useRef<HTMLDetailsElement>(null);
    const { promptTranslated } = controls;
    useLayoutEffect(() => {
        if (promptTranslated && promptDisclosure.current) promptDisclosure.current.open = true;
    }, [promptTranslated]);
    const disabled = controls.busy || controls.uploading || controls.loading;
    const { protocol } = screenModelDefaults(controls.config, controls.model);
    const prompt = screenWizardPrompt(fields);
    const sourcePrompt = screenWizardStructuredPrompt(fields);
    const triggerWords = (controls.advanced.additionalNetwork || []).flatMap((selection) => controls.profile?.lora?.models.find((entry) => entry.id.toLowerCase() === selection.modelId.toLowerCase())?.triggerWords || []);
    const triggers = [...new Set(triggerWords)].filter((word) => !prompt.includes(word));
    const editPrompt = (value: string) => {
        if (value === prompt) return;
        const manualPrompt = value !== sourcePrompt;
        onChange({ promptOverride: manualPrompt ? value : "", manualPrompt });
    };
    return (
        <section className="screen-wizard-panel" aria-label="画面提示词">
            <details className="screen-wizard-prompt-disclosure" ref={promptDisclosure} open>
                <summary>画面提示词</summary>
                <fieldset disabled={disabled} className="screen-wizard-fields">
                    {promptTranslated && (
                        <p className="screen-creation-hint" role="status">
                            中文提示词已译为英文并回填。
                        </p>
                    )}
                    <ScreenWizardPromptEditor
                        sourcePrompt={sourcePrompt}
                        prompt={prompt}
                        negativePrompt={protocol === "liblib-image" ? controls.advanced.negativePrompt : ""}
                        disabled={disabled}
                        onOptimize={controls.promptOptimization?.run}
                        optimizationContext={controls.promptOptimization?.context}
                        optimizationHint={controls.promptOptimization?.hint}
                        optimizationUnavailableReason={controls.promptOptimization ? undefined : controls.promptOptimizationUnavailableReason || "暂无可用的文本模型，可直接编辑提示词。"}
                        showNegative={protocol === "liblib-image"}
                        onChange={(positive, negative) => {
                            editPrompt(positive);
                            if (protocol === "liblib-image" && negative !== controls.advanced.negativePrompt) controls.setAdvanced({ negativePrompt: negative });
                        }}
                    />
                    {triggers.length > 0 && <p className="screen-wizard-prompt">LoRA 触发词　{triggers.join("、")}</p>}
                    {controls.automaticPrompt && (
                        <div className="screen-creation-field">
                            <span>自动加入的结构约束</span>
                            <div className="screen-wizard-prompt" lang="en">
                                {controls.automaticPrompt}
                            </div>
                        </div>
                    )}
                </fieldset>
            </details>
        </section>
    );
}
