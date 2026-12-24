import { Button, Input } from "antd";
import { Box, CarFront, Check, Drama, Expand, Orbit, PartyPopper, PawPrint, Plus, Rabbit, Zap, X, type LucideIcon } from "lucide-react";
import { useId, useState } from "react";
import { screenProductionStyles, screenStyleTags, type ScreenWizardFields } from "@/lib/canvas/irregular-screen-fields";
import { WizardText } from "./screen-creation-inputs";

const stylePreviews: Record<string, string> = {
    "3D卡通": "three-d-cartoon.jpg",
    次世代写实: "cg-realistic.jpg",
    真人写实: "references/27/cover.jpg",
    动画三渲二: "3d-toon-1.jpg",
};

const motifs: Record<string, { icon: LucideIcon; tone: string }> = {
    可爱: { icon: Rabbit, tone: "rose" },
    酷炫: { icon: Zap, tone: "violet" },
    动物: { icon: PawPrint, tone: "sage" },
    未来: { icon: Orbit, tone: "cyan" },
    神话: { icon: Drama, tone: "gold" },
    产品: { icon: Box, tone: "blue" },
    节日: { icon: PartyPopper, tone: "coral" },
    巨物化: { icon: Expand, tone: "teal" },
    汽车: { icon: CarFront, tone: "steel" },
};

export function ScreenProductionStyles({ value, onChange }: { value?: string; onChange: (patch: Partial<ScreenWizardFields>) => void }) {
    return (
        <div className="screen-wizard-choices" role="group" aria-label="制作风格">
            {screenProductionStyles.map((style) => {
                const selected = value === style;
                return (
                    <button key={style} type="button" className="screen-style-swatch" aria-pressed={selected} onClick={() => onChange({ productionStyle: selected ? "" : style })}>
                        {stylePreviews[style] && <img src={`/short-drama-styles/${stylePreviews[style]}`} alt="" loading="lazy" />}
                        <span>{style}</span>
                        {selected && <Check aria-hidden size={18} />}
                    </button>
                );
            })}
        </div>
    );
}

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
                <ScreenProductionStyles value={fields.productionStyle} onChange={onChange} />
            </div>
            <div className="screen-creation-field screen-motifs">
                <div className="screen-motif-heading">
                    <strong>类型风格</strong>
                    <small aria-live="polite">{tags.length ? `已选 ${tags.length} 项` : "可多选"}</small>
                    {tags.length > 0 && (
                        <button type="button" onClick={() => onChange({ styleTags: [] })} aria-label="清空类型风格">
                            清空
                        </button>
                    )}
                </div>
                <div role="group" aria-label="类型风格">
                    <div className="screen-motif-grid">
                        {screenStyleTags.map((tag) => {
                            const selected = tags.includes(tag);
                            const { icon: Icon, tone } = motifs[tag] ?? { icon: Box, tone: "blue" };
                            return (
                                <button key={tag} type="button" data-tone={tone} aria-pressed={selected} onClick={() => (selected ? remove(tag) : onChange({ styleTags: [...tags, tag] }))}>
                                    <Icon className="screen-motif-art" aria-hidden strokeWidth={1.45} />
                                    <span>{tag}</span>
                                    {selected && <Check className="screen-motif-check" aria-hidden strokeWidth={3} />}
                                </button>
                            );
                        })}
                    </div>
                    <div className="screen-motif-custom">
                        {tags
                            .filter((tag) => !screenStyleTags.includes(tag))
                            .map((tag) => (
                                <button type="button" key={tag} aria-label={`移除标签${tag}`} aria-pressed onClick={() => remove(tag)}>
                                    <span className="truncate">{tag}</span>
                                    <X size={13} aria-hidden />
                                </button>
                            ))}
                    </div>
                </div>
                <label className="sr-only" htmlFor={inputId}>
                    自定义类型风格
                </label>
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
