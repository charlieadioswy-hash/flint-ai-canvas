import assert from "node:assert/strict";
import { test } from "node:test";

import { createModelChannel, defaultConfig } from "@/stores/use-config-store";
import { selectableDramaTextChoices, resolveDramaTextModels, dramaResolutionAfterModelChange, dramaTextModelFor, dramaVideoResolutionTiers, dramaVideoResolutionValue } from "./model-choice";
import type { DramaModelOption } from "@/services/api/drama";

function videoOption(resolutions: string[], defaultVideoResolution?: string) {
    return { capability: "video", choice: {}, label: "", videoResolutions: resolutions, defaultVideoResolution, maxAudios: 0 } as DramaModelOption;
}

test("文字步骤只接受逻辑模型或完整的渠道与型号，未指定时继承作品默认值", () => {
    const models = { text: { channelId: "default", modelKey: "text" }, image: {}, video: {} };
    for (const promptText of [undefined, {}, { label: "沿用默认" }, { channelId: "channel" }, { logicalModelId: " ", modelKey: "model" }]) {
        assert.equal(dramaTextModelFor({ ...models, promptText }, "promptText"), models.text);
    }
    for (const promptText of [{ logicalModelId: "logical" }, { channelId: "channel", modelKey: "model" }]) {
        assert.equal(dramaTextModelFor({ ...models, promptText }, "promptText"), promptText);
    }
});

test("resolution tiers are the sorted union of every loaded video model", () => {
    const tiers = dramaVideoResolutionTiers([videoOption(["720P", "1080p"]), videoOption(["480p", "540p", "768p", "2k", "4k"])], "720p");
    assert.deepEqual(tiers, ["480p", "540p", "720P", "768p", "1080p", "2k", "4k"]);
});

test("resolution tiers keep 720p and 768p apart and dedupe case aliases", () => {
    const tiers = dramaVideoResolutionTiers([videoOption(["720P", "720p", "768p"])]);
    assert.deepEqual(tiers, ["720P", "768p"]);
});

test("a model value is matched by tier, not by original casing", () => {
    assert.equal(dramaVideoResolutionValue(videoOption(["480P", "720P"]), "720p"), "720P");
    assert.equal(dramaVideoResolutionValue(videoOption(["480P", "720P"]), "768p"), "");
    assert.equal(dramaVideoResolutionValue(undefined, "720p"), "");
});

test("switching models keeps a supported resolution and otherwise falls back to the model default", () => {
    assert.equal(dramaResolutionAfterModelChange(videoOption(["480P", "720P"]), "720p"), "720P");
    assert.equal(dramaResolutionAfterModelChange(videoOption(["480P", "720P"]), "768p"), undefined);
    assert.equal(dramaResolutionAfterModelChange(videoOption(["480P", "720P"]), undefined), undefined);
});

test("文本模型保留有效选择，下架时依次使用可用默认项和首项，失效覆盖改为继承", () => {
    const a = { logicalModelId: "a" },
        b = { channelId: "platform", modelKey: "b" },
        old = { logicalModelId: "removed", label: "deepseek-v4.1-flash" };
    const models = { text: old, image: {}, video: {}, scriptText: old, promptText: a };
    const next = resolveDramaTextModels(models, [a, b], b);
    assert.equal(next?.text, b);
    assert.equal(next?.scriptText, undefined);
    assert.equal(next?.promptText, a);
    assert.equal(models.scriptText, old);
    assert.equal(resolveDramaTextModels(models, [a, b], old)?.text, a);
    assert.equal(resolveDramaTextModels(models, [], b), undefined);
    assert.equal(resolveDramaTextModels({ ...models, text: a }, [a, b], b)?.text, a);
});

test("短剧文本模型仅使用作品可选且平台启用的渠道，排除个人渠道与下架项", () => {
    const channel = createModelChannel({
        id: "studio",
        scope: "system",
        models: ["active", "retired", "not-for-drama"],
        modelCosts: ["active", "retired", "not-for-drama"].map((model) => ({ model, logicalModelId: model, capability: "text", billingMode: "fixed_request", unitPriceMicrocredits: 0, available: model !== "retired" })),
    });
    const personal = createModelChannel({ id: "mine", scope: "user", models: ["private"], modelCosts: [{ model: "private", logicalModelId: "private", capability: "text", billingMode: "fixed_request", unitPriceMicrocredits: 0 }] });
    const options = ["active", "retired", "private", "gone"].map((id) => ({ choice: { logicalModelId: id }, capability: "text", label: id, priceLabel: "" }) as DramaModelOption);
    assert.deepEqual(selectableDramaTextChoices({ ...defaultConfig, channels: [channel, personal] }, options), [options[0].choice]);
});
