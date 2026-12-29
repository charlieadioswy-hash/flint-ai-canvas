import { Select } from "antd";

const labels: Record<string, string> = { off: "关闭", minimal: "最低", low: "低", medium: "中等", high: "高", max: "最高" };
export function WorkflowThinking({ label, levels, value, disabled, onChange }: { label: string; levels?: string[] | null; value?: string; disabled: boolean; onChange: (level: string) => void }) {
    const options = [{ value: "", label: "沿用原设置" }, { value: "auto", label: "模型默认" }, ...(levels ?? []).map((key) => ({ value: key, label: labels[key] ?? key }))];
    const missing = !!value && !options.some((o) => o.value === value);
    return (
        <Select
            aria-label={label + "思考强度"}
            className="w-full"
            disabled={disabled}
            options={missing ? [...options, { value, label: "原档位不可用", disabled: true }] : options}
            status={missing && !disabled ? "error" : undefined}
            value={value ?? ""}
            onChange={onChange}
        />
    );
}
