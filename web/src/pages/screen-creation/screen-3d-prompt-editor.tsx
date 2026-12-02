import { Button, Input } from "antd";
import { useId, useLayoutEffect, useRef } from "react";

type Props = {
    value?: string;
    defaultPrompt?: string;
    loading?: boolean;
    error?: string;
    onRetry: () => void;
    onChange: (value?: string) => void;
    disabled?: boolean;
    reveal?: boolean;
};

export function Screen3DPromptEditor({ value, defaultPrompt, loading, error, onRetry, onChange, disabled, reveal }: Props) {
    const labelId = useId();
    const hintId = useId();
    const disclosure = useRef<HTMLDetailsElement>(null);
    useLayoutEffect(() => {
        if (reveal && disclosure.current) disclosure.current.open = true;
    }, [reveal]);
    const prompt = value ?? defaultPrompt;
    const canRetry = Boolean(error && !loading);
    return (
        <details className="screen-wizard-details" ref={disclosure}>
            <summary id={labelId}>3D 构图提示词</summary>
            {prompt !== undefined && (
                <div className="screen-creation-field">
                    <Input.TextArea aria-labelledby={labelId} aria-describedby={hintId} value={prompt} autoSize={{ minRows: 3, maxRows: 10 }} disabled={disabled} onChange={(event) => onChange(event.target.value)} />
                    <p className="screen-creation-hint" id={hintId}>
                        修改随当前草稿保存，清空后使用默认提示词。
                    </p>
                </div>
            )}
            {loading && (
                <p className="screen-creation-hint" role="status">
                    正在读取默认提示词…
                </p>
            )}
            {error && <p role="alert">{error}</p>}
            {(canRetry || value !== undefined) && (
                <div className="screen-wizard-choices">
                    {canRetry && (
                        <Button size="small" disabled={disabled} onClick={onRetry}>
                            重新读取默认提示词
                        </Button>
                    )}
                    {value !== undefined && (
                        <Button size="small" disabled={disabled} onClick={() => onChange(undefined)}>
                            恢复默认提示词
                        </Button>
                    )}
                </div>
            )}
        </details>
    );
}
