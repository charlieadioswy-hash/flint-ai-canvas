import { Button, Input } from "antd";
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";

type Prompts = { positive: string; negative: string };

type Props = {
    sourcePrompt: string;
    prompt: string;
    negativePrompt: string;
    modelPicker?: (disabled: boolean) => ReactNode;
    onChange: (positive: string, negative: string) => void;
    onOptimize?: (input: Prompts, signal: AbortSignal) => Promise<Prompts>;
    optimizationContext?: string;
    optimizationHint?: string;
    optimizationUnavailableReason?: string;
    showNegative?: boolean;
    disabled?: boolean;
};

export function ScreenWizardPromptEditor({ sourcePrompt, prompt, negativePrompt, modelPicker, onChange, onOptimize, optimizationContext, optimizationHint, optimizationUnavailableReason, showNegative = true, disabled }: Props) {
    const positivePromptId = useId();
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
    }, [sourcePrompt, prompt, negativePrompt, disabled, optimizationContext, optimizationUnavailableReason]);

    function edit(positive: string, negative: string) {
        request.current?.abort();
        setError("");
        onChange(positive, negative);
    }

    async function optimize() {
        if (request.current || !onOptimize || disabled || optimizationUnavailableReason) return;
        const controller = new AbortController();
        request.current = controller;
        setBusy(true);
        setError("");
        try {
            const result = await onOptimize({ positive: prompt, negative: negativePrompt }, controller.signal);
            if (!controller.signal.aborted) onChange(result.positive, result.negative);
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
                        发送给模型的正向提示词
                    </label>
                    <div className="screen-wizard-prompt-actions">
                        {modelPicker && <div className="screen-wizard-prompt-model">{modelPicker(Boolean(disabled || busy))}</div>}
                        <Button loading={busy} disabled={disabled || Boolean(optimizationUnavailableReason) || !onOptimize} onClick={optimize}>
                            AI 优化并译为英文
                        </Button>
                    </div>
                </div>
                <Input.TextArea id={positivePromptId} value={prompt} aria-label="发送给模型的正向提示词" disabled={disabled} onChange={(event) => edit(event.target.value, negativePrompt)} autoSize={{ minRows: 3, maxRows: 10 }} />
            </div>
            {showNegative && (
                <label className="screen-creation-field">
                    <span>发送给模型的负向提示词</span>
                    <Input.TextArea value={negativePrompt} aria-label="发送给模型的负向提示词" disabled={disabled} onChange={(event) => edit(prompt, event.target.value)} autoSize={{ minRows: 2, maxRows: 6 }} />
                </label>
            )}
            {prompt !== sourcePrompt && (
                <Button className="screen-wizard-prompt-restore" size="small" disabled={disabled || busy} onClick={() => edit(sourcePrompt, negativePrompt)}>
                    恢复分步描述
                </Button>
            )}
            <p className="screen-creation-hint">{optimizationUnavailableReason || optimizationHint || "AI 会优化当前正向和负向提示词，生成后仍可编辑。"}</p>
            {error && <p role="alert">{error}</p>}
        </>
    );
}
