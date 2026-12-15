import { Button, Input } from "antd";
import { Check, Plus, X } from "lucide-react";
import { useId, useState } from "react";
import { screenProductionStyles, screenStyleTags, type ScreenWizardFields } from "@/lib/canvas/irregular-screen-fields";
import { WizardText } from "./screen-creation-inputs";

export function ScreenStyleFields({ fields, onChange }: { fields: ScreenWizardFields; onChange: (patch: Partial<ScreenWizardFields>) => void }) {
    const inputId = useId();
    const [custom, setCustom] = useState("");
    const tags = fields.styleTags ?? [];
    const value = custom.trim();
    const problem = screenProductionStyles.includes(value) ? "请在制作风格中选择这一项" : tags.includes(value) ? "已添加这个标签" : "";
    const add = () => {
        if (!value || problem) return;
        onChange({ styleTags: [...tags, value] });
        setCustom("");
    };
    const remove = (tag: string) => onChange({ styleTags: tags.filter((item) => item !== tag) });
    return (
        <>
            <div className="screen-creation-field">
                <span>
                    制作风格 <small>单选</small>
                </span>
                <div className="screen-wizard-choices" role="group" aria-label="制作风格">
                    {screenProductionStyles.map((style) => {
                        const selected = fields.productionStyle === style;
                        return (
                            <Button key={style} aria-pressed={selected} icon={<Check aria-hidden className={selected ? "" : "invisible"} size={14} />} onClick={() => onChange({ productionStyle: selected ? "" : style })}>
                                {style}
                            </Button>
                        );
                    })}
                </div>
            </div>
            <div className="screen-creation-field">
                <span>
                    类型风格 <small>多选</small>
                </span>
                <div className="screen-wizard-choices" role="group" aria-label="类型风格">
                    {screenStyleTags.map((tag) => {
                        const selected = tags.includes(tag);
                        return (
                            <Button key={tag} autoInsertSpace={false} aria-pressed={selected} onClick={() => (selected ? remove(tag) : onChange({ styleTags: [...tags, tag] }))}>
                                {tag}
                            </Button>
                        );
                    })}
                    {tags
                        .filter((tag) => !screenStyleTags.includes(tag))
                        .map((tag) => (
                            <Button key={tag} className="max-w-full" aria-label={`移除标签${tag}`} aria-pressed onClick={() => remove(tag)}>
                                <span className="truncate">{tag}</span>
                                <X size={14} aria-hidden className="shrink-0" />
                            </Button>
                        ))}
                </div>
            </div>
            <div className="screen-creation-field">
                <label htmlFor={inputId}>自定义类型风格</label>
                <div className="flex min-w-0 gap-2">
                    <Input
                        id={inputId}
                        value={custom}
                        placeholder="输入标签，按回车添加"
                        onChange={(event) => setCustom(event.target.value)}
                        onPressEnter={(event) => {
                            if (event.nativeEvent.isComposing) return;
                            event.preventDefault();
                            add();
                        }}
                    />
                    <Button disabled={!value || Boolean(problem)} icon={<Plus aria-hidden size={14} />} onClick={add}>
                        添加
                    </Button>
                </div>
                {problem && <small role="status">{problem}</small>}
            </div>
            <WizardText label="自定义风格" multi value={fields.visualStyle || ""} setValue={(visualStyle) => onChange({ visualStyle })} placeholder="补充画风细节，例如手绘水彩，低饱和蓝绿色，保留纸张纹理" />
        </>
    );
}
