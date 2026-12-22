import { Button, Input } from "antd";
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { ScreenCreationWorkspaceProps } from "./screen-creation-types";

type Prompts = { positive: string; negative: string };

type Props = {
    restorePrompt?: string;
    prompt: string;
    negativePrompt: string;
    modelPicker?: (disabled: boolean) => ReactNode;
    onChange: (positive: string, negative: string, action: "edit" | "optimize" | "translate" | "restore") => void;
    onOptimize?: NonNullable<ScreenCreationWorkspaceProps["promptOptimization"]>["run"];
    optimizationContext?: string;
    optimizationHint?: string;
    optimizationUnavailableReason?: string;
    showNegative?: boolean;
    translateBeforeGeneration?: boolean;
    englishCorrection?: ScreenCreationWorkspaceProps["englishCorrection"];
    disabled?: boolean;
};

export function ScreenWizardPromptEditor({
    restorePrompt,
    prompt,
    negativePrompt,
    modelPicker,
    onChange,
    onOptimize,
    optimizationContext,
    optimizationHint,
    optimizationUnavailableReason,
    showNegative = true,
    translateBeforeGeneration,
    englishCorrection,
    disabled,
}: Props) {
    const positivePromptId = useId();
    const positiveLabel = "正向提示词";
    const negativeLabel = "负向提示词";
    const [pending, setPending] = useState<"optimize" | "translate">();
    const busy = Boolean(pending);
    const [error, setError] = useState("");
    const request = useRef<AbortController | null>(null);
    useLayoutEffect(() => {
        setPending(undefined);
        setError("");
        return () => {
            request.current?.abort();
            request.current = null;
        };
    }, [restorePrompt, prompt, negativePrompt, disabled, optimizationContext, optimizationUnavailableReason]);

    function cancelOptimization() {
        request.current?.abort();
        setError("");
    }

    function edit(positive: string, negative: string, action: "edit" | "restore" = "edit") {
        cancelOptimization();
        onChange(positive, negative, action);
    }

    function editEnglish(patch: Partial<Prompts>) {
        cancelOptimization();
        englishCorrection?.change(patch);
    }

    async function optimize(translateOnly = false) {
        if (request.current || !onOptimize || disabled || (translateOnly ? !translateBeforeGeneration : optimizationUnavailableReason)) return;
        const controller = new AbortController();
        request.current = controller;
        setPending(translateOnly ? "translate" : "optimize");
        setError("");
        try {
            const result = await onOptimize({ positive: prompt, negative: negativePrompt }, controller.signal, translateOnly);
            if (result && !controller.signal.aborted) onChange(result.positive, result.negative, translateOnly ? "translate" : "optimize");
        } catch (failure) {
            if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "AI 优化失败，请重试或直接编辑发送文本");
        } finally {
            if (request.current === controller) {
                request.current = null;
                setPending(undefined);
            }
        }
    }

    return (
        <>
            <div className="screen-creation-field">
                <div className="screen-wizard-prompt-field-header">
                    <label className="screen-creation-field-label" htmlFor={positivePromptId}>
                        {positiveLabel}
                    </label>
                    <div className="screen-wizard-prompt-actions">
                        {modelPicker && <div className="screen-wizard-prompt-model">{modelPicker(Boolean(disabled || busy))}</div>}
                        <Button loading={pending === "optimize"} disabled={disabled || busy || Boolean(optimizationUnavailableReason) || !onOptimize} onClick={() => optimize()}>
                            AI 优化提示词
                        </Button>
                    </div>
                </div>
                <Input.TextArea id={positivePromptId} value={prompt} aria-label={positiveLabel} disabled={disabled} onChange={(event) => edit(event.target.value, negativePrompt)} autoSize={{ minRows: 3, maxRows: 10 }} />
            </div>
            {showNegative && (
                <label className="screen-creation-field">
                    <span>{negativeLabel}</span>
                    <Input.TextArea value={negativePrompt} aria-label={negativeLabel} disabled={disabled} onChange={(event) => edit(prompt, event.target.value)} autoSize={{ minRows: 2, maxRows: 6 }} />
                </label>
            )}
            {translateBeforeGeneration && (
                <Button className="screen-wizard-prompt-restore" size="small" loading={pending === "translate"} disabled={disabled || busy || !onOptimize} onClick={() => optimize(true)}>
                    翻译并预览
                </Button>
            )}
            {restorePrompt !== undefined && (
                <Button className="screen-wizard-prompt-restore" size="small" disabled={disabled || busy} onClick={() => edit(restorePrompt, negativePrompt, "restore")}>
                    恢复分步描述
                </Button>
            )}
            <p className="screen-creation-hint">{optimizationUnavailableReason || optimizationHint || "AI 会优化当前正向和负向提示词，生成后仍可编辑。"}</p>
            {error && <p role="alert">{error}</p>}
            {englishCorrection && (
                <>
                    <p className="screen-creation-hint">可直接精简下方英文发送稿，符合限制后即可生成。修改上方原稿会使这份英文稿失效。</p>
                    <label className="screen-creation-field">
                        <span>英文正向发送稿</span>
                        <Input.TextArea aria-label="英文正向发送稿" value={englishCorrection.positive} disabled={disabled} onChange={(event) => editEnglish({ positive: event.target.value })} autoSize={{ minRows: 3, maxRows: 10 }} />
                    </label>
                    <label className="screen-creation-field">
                        <span>英文负向发送稿</span>
                        <Input.TextArea aria-label="英文负向发送稿" value={englishCorrection.negative} disabled={disabled} onChange={(event) => editEnglish({ negative: event.target.value })} autoSize={{ minRows: 2, maxRows: 6 }} />
                    </label>
                </>
            )}
        </>
    );
}
