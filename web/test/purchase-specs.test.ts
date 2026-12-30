import { test, expect } from "bun:test";
import { selectorsFor, makeTiers, uncovered } from "../src/pages/admin/components/purchase-specs";
import type { AdminChannelModelListItem as Item } from "../src/services/api/wallet";
test("video uses sound and resolution without duration", () => {
    const m = { capability: "video", capabilityConfig: { video: { operations: [], resolutions: ["720p", "1080p"], generateAudio: { supported: true } } }, priceTiers: [] } as unknown as Item;
    const selectors = selectorsFor(m);
    expect(selectors).toHaveLength(4);
    expect(selectors[0]).toEqual({ vquality: "720p", videoGenerateAudio: "false" });
    m.priceTiers = makeTiers(m, selectors, "per_second");
    expect(uncovered(m)).toBe(false);
    m.priceTiers.pop();
    expect(uncovered(m)).toBe(true);
});
test("image pricing parameters", () => {
    const m = { capability: "image", capabilityConfig: { image: { references: { maxImages: 0 }, parameters: [{ name: "imageResolution", pricing: true, values: ["1k", "2k", "4k"] }] } } } as unknown as Item;
    expect(selectorsFor(m)).toHaveLength(3);
});
