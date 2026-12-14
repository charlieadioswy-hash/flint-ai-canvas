import { Button, Input } from "antd";
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";

type Prompts = { positive: string; negative: string };

type Props = {
    restorePrompt?: string;
    prompt: string;
    negativePrompt: string;
    modelPicker?: (disabled: boolean) => ReactNode;
    onChange: (positive: string, negative: string, action: "edit" | "optimize" | "restore") => void;
    onOptimize?: (input: Prompts, signal: AbortSignal) => Promise<Prompts>;
    optimizationContext?: string;
    optimizationHint?: string;
    optimizationUnavailableReason?: string;
    showNegative?: boolean;
    draft?: boolean;
    disabled?: boolean;
};

export function ScreenWizardPromptEditor({ restorePrompt, prompt, negativePrompt, modelPicker, onChange, onOptimize, optimizationContext, optimizationHint, optimizationUnavailableReason, showNegative = true, draft, disabled }: Props) {
    const positivePromptId = useId();
    const positiveLabel = draft ? "正向提示词草稿" : "发送给模型的正向提示词";
    const negativeLabel = draft ? "负向提示词草稿" : "发送给模型的负向提示词";
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const request = useRef<AbortController | null>(null);
    useLayoutEffect(() => {
        setBusy(false);
        setError("");
        return () => {
            request.current?.abort();
            request.current = null;
        };
    }, [restorePrompt, prompt, negativePrompt, disabled, optimizationContext, optimizationUnavailableReason]);

    function edit(positive: string, negative: string, action: "edit" | "restore" = "edit") {
        request.current?.abort();
        setError("");
        onChange(positive, negative, action);
    }

    async function optimize() {
        if (request.current || !onOptimize || disabled || optimizationUnavailableReason) return;
        const controller = new AbortController();
        request.current = controller;
        setBusy(true);
        setError("");
        try {
            const result = await onOptimize({ positive: prompt, negative: negativePrompt }, controller.signal);
            if (!controller.signal.aborted) onChange(result.positive, result.negative, "optimize");
        } catch (failure) {
            if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "AI 优化失败，请重试或直接编辑发送文本");
        } finally {
            if (request.current === controller) {
                request.current = null;
                setBusy(false);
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
                        <Button loading={busy} disabled={disabled || Boolean(optimizationUnavailableReason) || !onOptimize} onClick={optimize}>
                            AI 优化并译为英文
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
            {restorePrompt !== undefined && (
                <Button className="screen-wizard-prompt-restore" size="small" disabled={disabled || busy} onClick={() => edit(restorePrompt, negativePrompt, "restore")}>
                    恢复分步描述
                </Button>
            )}
            <p className="screen-creation-hint">{optimizationUnavailableReason || optimizationHint || "AI 会优化当前正向和负向提示词，生成后仍可编辑。"}</p>
            {error && <p role="alert">{error}</p>}
        </>
    );
}
