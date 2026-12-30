import type { AdminChannelModelListItem as Item, ChannelModelPriceTier } from "@/services/api/wallet";
import { pricingDimensions } from "./channel-model-templates";
export function supportsSpecs(m: Item) {
    return (
        !!(m.capability === "image" ? m.capabilityConfig?.image : m.capability === "video" ? m.capabilityConfig?.video : false) &&
        m.priceTiers.every((t) => !t.tokenPriceRulesEnabled && ["fixed_request", "per_second"].includes(t.billingMode) && (!t.providerModelKey || [m.modelKey, m.providerModelKey].includes(t.providerModelKey)))
    );
}
export function selectorsFor(m: Item) {
    if (!m.capability) return [];
    const dimensions = pricingDimensions({ ...m, capability: m.capability });
    const axes = dimensions.filter((d) => ["imageResolution", "quality", "resolution", "fpsBand"].includes(d.field)).map((d) => ({ field: m.capability === "video" && d.field === "resolution" ? "vquality" : d.field, values: d.values }));
    if (m.capability === "video" && m.capabilityConfig?.video?.generateAudio?.supported) axes.push({ field: "videoGenerateAudio", values: ["false", "true"] });
    if (!axes.length && m.capability === "image") {
        const sizes = dimensions.find((d) => d.field === "size");
        if (sizes) axes.push(sizes);
    }
    let rows: Record<string, string>[] = [{}];
    for (const a of axes) {
        if (rows.length * a.values.length > 256) return [];
        rows = rows.flatMap((r) => a.values.map((v) => ({ ...r, [a.field]: v })));
    }
    return rows;
}
export function makeTiers(m: Item, selectors: Record<string, string>[], billingMode: "fixed_request" | "per_second"): ChannelModelPriceTier[] {
    return selectors.map((selector, i) => {
        const old = m.priceTiers.find((t) => t.enabled && t.billingMode === billingMode && Object.keys(t.selector || {}).length === Object.keys(selector).length && Object.entries(selector).every(([k, v]) => t.selector?.[k] === v));
        return {
            id: "spec-" + i,
            selector,
            channelModelId: m.id,
            selectorKey: "",
            resolution: selector.vquality || "*",
            videoSeconds: 0,
            providerModelKey: m.providerModelKey || m.modelKey,
            billingMode,
            unitPriceMicrocredits: 0,
            inputTokenPriceMicrocredits: 0,
            outputTokenPriceMicrocredits: 0,
            cachedTokenPriceMicrocredits: 0,
            cacheWriteTokenPriceMicrocredits: 0,
            enabled: true,
            priceConfigured: true,
            priceVersion: 1,
            createdAt: "",
            updatedAt: "",
            costPricing: old?.costPricing,
        };
    });
}
export function uncovered(m: Item) {
    return supportsSpecs(m) && selectorsFor(m).some((sel) => !m.priceTiers.some((t) => t.enabled && t.priceConfigured && Object.entries(t.selector || {}).every(([k, v]) => sel[k] === v)));
}
