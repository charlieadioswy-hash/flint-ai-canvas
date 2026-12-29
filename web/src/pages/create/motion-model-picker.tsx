import { ModelPicker } from "@/components/model-picker";
import type { AiConfig } from "@/stores/use-config-store";

type Props = {
    config: AiConfig;
    model: string;
    referenceCount: number;
    busy: boolean;
    onChange: (value: string) => void;
};

export function MotionModelPicker({ config, model, referenceCount, busy, onChange }: Props) {
    return (
        <div className="fm-model">
            <ModelPicker
                config={config}
                value={model}
                capability="text"
                requirements={{ capability: "text", input: { imageCount: referenceCount, textCount: 1, characterCount: 0, audioCount: 0, videoCount: 0 } }}
                onChange={onChange}
                disabled={busy}
                placeholder={!model && referenceCount ? "无匹配的看图模型" : "选择编排模型"}
                variant="creation"
                fullWidth
                showSelectedTags
                showSelectedPrice={false}
                showOptionPrices
            />
        </div>
    );
}
