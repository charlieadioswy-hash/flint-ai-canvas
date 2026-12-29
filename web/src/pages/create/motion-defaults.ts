import { modelCapabilityConfigFor, type ImageCapabilityConfig } from "@/lib/model-capabilities";
import { modelCompatibilityError } from "@/lib/model-selection";
import { LEGACY_TEXT_THINKING_CONFIG, thinkingLevelsFor } from "@/lib/text-thinking";
import { modelOptionName, selectableModelsByCapability, type AiConfig } from "@/stores/use-config-store";

export function motionThinkingConfig(config: AiConfig, model: string) {
    return modelCapabilityConfigFor(config, model).text?.thinking ?? LEGACY_TEXT_THINKING_CONFIG;
}

export function motionThinkingLevel(config: AiConfig, model: string) {
    return thinkingLevelsFor(motionThinkingConfig(config, model))[0] ?? "off";
}

export function motionFrameSize(profile: ImageCapabilityConfig, ratio = "16:9"): string | undefined {
    if (ratio !== "16:9") {
        const [x, y] = ratio.split(":").map(Number);
        const { values, presets } = profile.size;
        const exact =
            values.find((v) => {
                const [w, h] = v.split("x").map(Number);
                return v === ratio || (w > 0 && h > 0 && w * y === h * x);
            }) || presets?.find((p) => p.ratio === ratio)?.size;
        if (exact) return exact;
        const fallback = x < y ? "9:16" : "16:9";
        if (values.includes(fallback)) return fallback;
        return (
            values.find((v) => {
                const [w, h] = v.split("x").map(Number);
                return w > 0 && h > 0 && Math.sign(w - h) === Math.sign(x - y);
            }) || motionFrameSize(profile)
        );
    }
    const { values, presets } = profile.size;
    return values.includes("16:9")
        ? "16:9"
        : presets?.find((p) => p.ratio === "16:9" && p.tier === "2k")?.size ||
              presets?.find((p) => p.ratio === "16:9")?.size ||
              values.find((value) => {
                  const [w, h] = value.split("x").map(Number);
                  return w > 0 && h > 0 && w * 9 === h * 16;
              });
}

export function motionDefaults(config: AiConfig, referenceCount: number, ratio = "16:9", choice = "") {
    const input = { imageCount: referenceCount, textCount: 1, characterCount: 0, audioCount: 0, videoCount: 0 };
    const texts = selectableModelsByCapability(config, "text").filter((m) => !modelCompatibilityError(config, m, { capability: "text", input }));
    const model = texts.includes(choice) ? choice : texts.includes(config.textModel) ? config.textModel : texts[0];
    const images = selectableModelsByCapability(config, "image").filter((m) => {
        const profile = modelCapabilityConfigFor(config, m).image;
        const size = profile && motionFrameSize(profile, ratio);
        return size && !modelCompatibilityError(config, m, { capability: "image", imageSize: size, input: { ...input, imageCount: Math.min(1, referenceCount) } });
    });
    const imageModel = images.find((m) => modelOptionName(m) === "gemini-nano-banana-2.1") || (images.includes(config.imageModel) ? config.imageModel : images[0]);
    return { model, imageModel, review: !!model && (modelCapabilityConfigFor(config, model).text?.references.maxImages ?? 0) >= 3 };
}
