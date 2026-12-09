import { Button, Popover } from "antd";
import { ChevronDown } from "lucide-react";
import { useState } from "react";
import { ImageSizePicker } from "@/components/image-size-picker";
import { LiblibLoraFields } from "@/components/liblib-lora-fields";
import { ModelPicker } from "@/components/model-picker";
import { Callout } from "@/components/ui/product/callout";
import { parseIrregularScreenOutputSize } from "@/lib/canvas/irregular-screen-domain";
import { screenWizardPrompt, screenWizardStructuredPrompt } from "@/lib/canvas/irregular-screen-fields";
import { screenF1StructurePreset, screenModelDefaults, screenModelError, screenUsesStandardImageModel } from "@/lib/canvas/irregular-screen-model";
import { WizardText } from "./screen-creation-inputs";
import { ScreenCreationAdvanced } from "./screen-creation-advanced";
import type { ScreenWizardProps } from "./screen-wizard";
import { ScreenWizardPromptEditor } from "./screen-wizard-prompt-editor";

const lights = [
    { name: "暖金主光", file: "golden-hour", text: "Warm golden key light from above with a soft shadow behind the subject." },
    { name: "冷蓝轮廓", file: "blue-backlight", text: "Cool blue rim light from the rear with a soft frontal fill." },
    { name: "侧面柔光", file: "rembrandt", text: "Soft side lighting with gentle shadows that reveal surface texture and frame depth." },
];

export function ScreenWizardGeneration({ fields, onChange, controls, originalUV, deliveryWidth, onDeliveryWidthChange }: ScreenWizardProps) {
    const [sizeOpen, setSizeOpen] = useState(false);
    const disabled = controls.busy || controls.uploading || controls.loading;
    const { protocol } = screenModelDefaults(controls.config, controls.model);
    const standard = Boolean(controls.model && screenUsesStandardImageModel(controls.config, controls.model));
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
                    modelDisabledReason={(model) => screenModelError(controls.config, model, hasDisplayMask)}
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
                {controls.fixedStructureControls && (
                    <p className="screen-creation-hint">
                        {hasDisplayMask
                            ? `完整 UV 用于 Inpaint（强度 ${screenF1StructurePreset.inpaint.strength}）和 Canny（强度 ${screenF1StructurePreset.canny.strength}），蒙版限定显示范围。`
                            : `完整 UV 用于 Canny（强度 ${screenF1StructurePreset.canny.strength}）引导结构，添加显示范围蒙版后会同时使用 Inpaint。`}
                    </p>
                )}
                {standard && <p className="screen-creation-hint">模型按提示词生成画面。{hasDisplayMask ? "生成后按显示范围蒙版遮黑屏外区域。" : "成图保留模型返回的画面。"}</p>}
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
            <WizardText
                label="表面材质"
                required
                value={fields.finish}
                setValue={(finish) => onChange({ finish })}
                hint="写明屏内画面中墙面、地面或主体的材质，可补充纹理和反光效果。边框材质与造型在第 2 步填写。例如，地面为哑光深灰石材，墙面为细纹磨砂混凝土。"
            />
            <div className="screen-wizard-duo">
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
            </div>
            {!standard && <ScreenCreationAdvanced {...controls} disabled={disabled} />}
        </>
    );
}

export function ScreenWizardGenerationPrompt({ fields, onChange, controls }: Pick<ScreenWizardProps, "fields" | "onChange" | "controls">) {
    const disabled = controls.busy || controls.uploading || controls.loading;
    const { protocol } = screenModelDefaults(controls.config, controls.model);
    const prompt = screenWizardPrompt(fields);
    const sourcePrompt = screenWizardStructuredPrompt(fields);
    const picker = controls.promptOptimizationPicker;
    const triggerWords = (controls.advanced.additionalNetwork || []).flatMap((selection) => controls.profile?.lora?.models.find((entry) => entry.id.toLowerCase() === selection.modelId.toLowerCase())?.triggerWords || []);
    const triggers = [...new Set(triggerWords)].filter((word) => !prompt.includes(word));
    const editPrompt = (value: string) => {
        if (value === prompt) return;
        const manualPrompt = value !== sourcePrompt;
        onChange({ promptOverride: manualPrompt ? value : "", manualPrompt });
    };
    return (
        <section className="screen-wizard-panel" aria-label="画面提示词">
            <details className="screen-wizard-prompt-disclosure" open>
                <summary>画面提示词</summary>
                <fieldset disabled={disabled} className="screen-wizard-fields">
                    <ScreenWizardPromptEditor
                        sourcePrompt={sourcePrompt}
                        prompt={prompt}
                        negativePrompt={protocol === "liblib-image" ? controls.advanced.negativePrompt : ""}
                        disabled={disabled}
                        modelPicker={
                            picker &&
                            ((pickerDisabled) => (
                                <ModelPicker
                                    config={picker.config}
                                    value={picker.value}
                                    onChange={picker.onChange}
                                    disabled={pickerDisabled}
                                    capability="text"
                                    modelFilter={(model) => picker.choices.includes(model)}
                                    requirements={picker.requirements}
                                    placeholder="选择文本模型"
                                    fullWidth
                                    showSelectedPrice={false}
                                    variant="creation"
                                />
                            ))
                        }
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
