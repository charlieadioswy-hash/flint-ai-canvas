import { Button, Popover } from "antd";
import { Select } from "@/components/ui/base/select";
import { ChevronDown } from "lucide-react";
import { useState } from "react";
import { ImageSizePicker } from "@/components/image-size-picker";
import { LiblibLoraFields } from "@/components/liblib-lora-fields";
import { ModelPicker } from "@/components/model-picker";
import { Callout } from "@/components/ui/product/callout";
import { parseIrregularScreenOutputSize } from "@/lib/canvas/irregular-screen-domain";
import { screenWizardPrompt, screenWizardStructuredPrompt } from "@/lib/canvas/irregular-screen-fields";
import { screenF1StructurePreset, screenModelDefaults, screenModelError, screenUsesStandardImageModel } from "@/lib/canvas/irregular-screen-model";
import { liblibLoraConfigurationError, liblibLoraModelId } from "@/lib/canvas/liblib-lora";
import { ScreenCreationAdvanced } from "./screen-creation-advanced";
import type { ScreenWizardProps } from "./screen-wizard";
import { ScreenWizardPromptEditor } from "./screen-wizard-prompt-editor";

export function ScreenWizardGeneration({ controls, originalUV, deliveryWidth, onDeliveryWidthChange }: ScreenWizardProps) {
    const [sizeOpen, setSizeOpen] = useState(false);
    const disabled = controls.busy || controls.uploading || controls.loading;
    const { protocol } = screenModelDefaults(controls.config, controls.model);
    const loras = controls.advanced.additionalNetwork;
    const loraProfile = controls.profile?.lora;
    const loraError = liblibLoraConfigurationError(loras, loraProfile, protocol);
    const loraSummary = !loraError && loras?.map((selection) => loraProfile?.models.find((entry) => liblibLoraModelId(entry.id) === liblibLoraModelId(selection.modelId))?.name).join("、");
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
                    disabled={disabled}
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
                            ? `完整屏幕结构图用于 Inpaint（强度 ${screenF1StructurePreset.inpaint.strength}）和 Canny（强度 ${screenF1StructurePreset.canny.strength}），蒙版限定显示范围。`
                            : `完整屏幕结构图用于 Canny（强度 ${screenF1StructurePreset.canny.strength}）引导结构，添加显示范围蒙版后会同时使用 Inpaint。`}
                    </p>
                )}
                {standard && <p className="screen-creation-hint">模型按提示词生成画面。{hasDisplayMask ? "生成后按显示范围蒙版遮黑屏外区域。" : "成图保留模型返回的画面。"}</p>}
            </div>
            {(protocol === "liblib-image" || Boolean(loras?.length)) && (
                <details className="screen-wizard-details" open={Boolean(loraError)}>
                    <summary>LoRA · {loraError ? "请检查配置" : loraSummary || (loraProfile?.supported ? "未选择" : "当前模型未启用")}</summary>
                    <LiblibLoraFields value={loras} profile={loraProfile} protocol={protocol} disabled={disabled} onChange={(additionalNetwork) => controls.setAdvanced({ additionalNetwork })} />
                </details>
            )}
            <div className="screen-wizard-duo">
                <div className="screen-creation-field">
                    <span>交付尺寸</span>
                    <Select ariaLabel="交付尺寸" appearance="field" disabled={disabled} value={deliveryWidth ?? 1280} onChange={onDeliveryWidthChange} options={[1280, 1920].map((value) => ({ value, label: deliveryLabel(value) }))} />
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
                    {needsPadding && <small>生成时等比补边，交付时按原结构图比例裁去补边。</small>}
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
    const restorePrompt = fields.manualPrompt || fields.promptOverride.trim() ? screenWizardStructuredPrompt(fields) : undefined;
    const picker = controls.promptOptimizationPicker;
    const cached = controls.cachedOptimization;
    const triggerWords = (controls.advanced.additionalNetwork || []).flatMap((selection) => controls.profile?.lora?.models.find((entry) => liblibLoraModelId(entry.id) === liblibLoraModelId(selection.modelId))?.triggerWords || []);
    const triggers = [...new Set(triggerWords)].filter((word) => !(cached?.positive ?? prompt).includes(word));
    return (
        <section className="screen-wizard-panel" aria-label="画面提示词">
            <details className="screen-wizard-prompt-disclosure" open>
                <summary>画面提示词</summary>
                <fieldset disabled={disabled} className="screen-wizard-fields">
                    {cached ? (
                        <details className="screen-wizard-details">
                            <summary>生成时将复用上次 AI 优化结果，点击查看</summary>
                            <p className="screen-wizard-prompt">{cached.positive}</p>
                            {cached.negative && <p className="screen-wizard-prompt">负向提示词　{cached.negative}</p>}
                        </details>
                    ) : (
                        restorePrompt !== undefined && !controls.optimizeBeforeGeneration && <p className="screen-creation-hint">生成时使用当前提示词。若修改过分步描述或参考图，可恢复分步描述后重新优化。</p>
                    )}
                    {controls.previousPrompts && (
                        <details className="screen-wizard-details">
                            <summary>查看本次优化前的原稿</summary>
                            <p className="screen-wizard-prompt">{controls.previousPrompts.positive}</p>
                            {controls.previousPrompts.negative && <p className="screen-wizard-prompt">负向提示词　{controls.previousPrompts.negative}</p>}
                        </details>
                    )}
                    {controls.promptIssue && <p role="alert">{controls.promptIssue}</p>}
                    <ScreenWizardPromptEditor
                        draft={Boolean(cached || controls.optimizeBeforeGeneration)}
                        restorePrompt={restorePrompt}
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
                        onChange={(positive, negative, action) => {
                            if (action === "restore") onChange({ promptOverride: "", manualPrompt: false });
                            else if (action === "optimize" || positive !== prompt) onChange({ promptOverride: positive, manualPrompt: true });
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
