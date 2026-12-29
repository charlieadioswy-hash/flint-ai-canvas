import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ModelLabel, ModelPicker } from "../src/components/model-picker";
import { canvasThemes } from "../src/lib/canvas-theme";
import { defaultModelCapabilityConfig } from "../src/lib/model-capabilities";
import { requestCreditCost } from "../src/lib/model-pricing";
import type { ModelRequirements } from "../src/lib/model-selection";
import { createModelChannel, defaultConfig, normalizeConfigSnapshot } from "../src/stores/use-config-store";

function fixture() {
    const channel = createModelChannel({
        id: "comfy",
        name: "Comfy",
        scope: "system",
        models: ["h3-multi"],
        modelCosts: [
            {
                model: "h3-multi",
                displayName: "MiniMax H3",
                channelLabel: "多图一致性",
                capability: "video",
                pricePolicy: "channel",
                billingMode: "per_second",
                unitPriceMicrocredits: 100_000,
                logicalPriceTiers: [480, 720].map((resolution, index) => ({
                    selector: { vquality: resolution + "p", videoSeconds: "6" },
                    resolution: resolution + "p",
                    videoSeconds: 6,
                    billingMode: "per_second",
                    unitPriceMicrocredits: (index + 1) * 100_000,
                    inputTokenPriceMicrocredits: 0,
                    outputTokenPriceMicrocredits: 0,
                    cachedTokenPriceMicrocredits: 0,
                })),
            },
        ],
    });
    return normalizeConfigSnapshot({ config: { ...defaultConfig, channels: [channel], model: "comfy::h3-multi", videoModel: "comfy::h3-multi" } }).config;
}

const requirements: ModelRequirements = { capability: "video", videoSeconds: "5", options: { vquality: "1080p" } };

test("candidate rows show their configured prices instead of applying the previous model's specifications", () => {
    const config = fixture();
    for (const theme of [canvasThemes.light, canvasThemes.dark]) {
        const markup = renderToStaticMarkup(<ModelLabel config={config} model={config.model} capability="video" theme={theme} creationVariant showConfiguredModelName={false} requirements={requirements} showPrice showDescription />);
        expect(markup).toContain("0.1-0.2 积分/秒");
        expect(markup).not.toContain("当前规格无报价");
    }
});

test("video Token badges use compact units while retaining exact rates and full pricing descriptions", () => {
    for (const [rates, expected] of [
        [[0], "0 /M Token"],
        [[1], "0.000001 /M Token"],
        [[21_980_000], "21.98 /M Token"],
        [[24_750_000, 48_510_000], "24.75-48.51 /M Token"],
    ] as const) {
        const config = fixture();
        const cost = config.channels[0].modelCosts![0];
        cost.billingMode = "token";
        cost.referenceVideoBilling = true;
        cost.capabilityConfig = defaultModelCapabilityConfig();
        cost.capabilityConfig.video!.references.maxVideos = 3;
        cost.logicalPriceTiers = rates.map((rate) => ({
            selector: {},
            resolution: "*",
            videoSeconds: 0,
            billingMode: "token",
            unitPriceMicrocredits: 0,
            inputTokenPriceMicrocredits: 0,
            outputTokenPriceMicrocredits: rate,
            cachedTokenPriceMicrocredits: 0,
            referenceVideoOutputTokenPriceMicrocredits: 50_000_000,
        }));
        for (const theme of [canvasThemes.light, canvasThemes.dark]) {
            const markup = renderToStaticMarkup(<ModelLabel config={config} model={config.model} capability="video" theme={theme} creationVariant showConfiguredModelName={false} showPrice showDescription />);
            const visibleText = markup.replace(/<[^>]*>/g, "");
            expect(visibleText).toContain(expected);
            expect(visibleText).not.toContain("百万视频 Token");
            expect(visibleText).not.toContain("参考视频另计费");
            expect(visibleText).not.toContain("参考视频不计费");
            expect(markup).toContain('title="系统规格价格：');
            expect(markup).toContain("积分/百万视频 Token");
            expect(markup).toContain("优先按有效上游用量结算");
        }
    }
});

test("model rows omit reference video billing labels for paid and free references", () => {
    for (const billed of [true, false]) {
        const config = fixture();
        const cost = config.channels[0].modelCosts![0];
        cost.referenceVideoBilling = billed;
        cost.capabilityConfig = defaultModelCapabilityConfig();
        cost.capabilityConfig.video!.references.maxVideos = 3;
        for (const tier of cost.logicalPriceTiers!) tier.referenceVideoUnitPriceMicrocredits = billed ? 2_000_000 : 0;
        const markup = renderToStaticMarkup(<ModelLabel config={config} model={config.model} capability="video" theme={canvasThemes.light} creationVariant showConfiguredModelName={false} showPrice showDescription />);
        expect(markup).not.toContain("参考视频另计费");
        expect(markup).not.toContain("参考视频不计费");
        expect(markup).toContain("0.1-0.2 积分/秒");
        expect(markup).not.toContain("参考视频支持");
    }
});

test("unified video Token pricing uses the same compact label and full unit explanation", () => {
    const config = fixture();
    const cost = config.channels[0].modelCosts![0];
    cost.pricePolicy = "unified";
    cost.billingMode = "token";
    cost.outputTokenPriceMicrocredits = 35_240_000;
    const markup = renderToStaticMarkup(<ModelLabel config={config} model={config.model} capability="video" theme={canvasThemes.dark} creationVariant showConfiguredModelName={false} showPrice showDescription />);
    expect(markup.replace(/<[^>]*>/g, "")).toContain("35.24 /M Token");
    expect(markup).toContain('title="35.24 积分/百万视频 Token；');
});

test("candidate rows do not disguise missing prices as zero", () => {
    const config = fixture();
    config.channels[0].modelCosts![0].logicalPriceTiers = [];
    const markup = renderToStaticMarkup(<ModelLabel config={config} model={config.model} capability="video" theme={canvasThemes.dark} creationVariant showConfiguredModelName={false} requirements={requirements} showPrice showDescription />);
    expect(markup).toContain("未配置");
    expect(markup).not.toContain("0 积分");
});

test("model rows preserve multiple promotional labels and colors without altering prices", () => {
    const config = fixture();
    config.channels[0].modelCosts![0].tags = [
        { text: "限时特价", color: "purple" },
        { text: "官方1折", color: "gold" },
    ];
    for (const theme of [canvasThemes.light, canvasThemes.dark]) {
        const markup = renderToStaticMarkup(<ModelLabel config={config} model={config.model} capability="video" theme={theme} creationVariant showConfiguredModelName={false} showPrice showDescription />);
        expect(markup).toContain('data-color="purple">限时特价');
        expect(markup).toContain('data-color="gold">官方1折');
        expect(markup).toContain("0.1-0.2 积分/秒");
    }
    config.channels[0].modelCosts![0].tags = [];
    const markup = renderToStaticMarkup(<ModelLabel config={config} model={config.model} capability="video" theme={canvasThemes.light} showDescription />);
    expect(markup).not.toContain("限时特价");
    expect(markup).not.toContain("官方1折");
});

test("video models show only configured tags in order, regardless of reference limits", () => {
    const config = fixture();
    const cost = config.channels[0].modelCosts![0];
    cost.capabilityConfig = defaultModelCapabilityConfig();
    Object.assign(cost.capabilityConfig.video!.references, { maxImages: 30, maxVideos: 10, maxAudios: 10 });
    cost.tags = [
        { text: "限时特价", color: "purple" },
        { text: "按次收费", color: "blue" },
    ];

    const markup = renderToStaticMarkup(<ModelLabel config={config} model={config.model} capability="video" theme={canvasThemes.light} creationVariant showConfiguredModelName={false} showPrice showDescription />);

    expect(markup.match(/data-color=/g)).toHaveLength(2);
    expect(markup).not.toMatch(/参考(图|视频|音频)支持/);
    expect(markup).toContain('data-color="purple">限时特价');
    expect(markup).toContain('data-color="blue">按次收费');
    expect(markup.indexOf("限时特价")).toBeLessThan(markup.indexOf("按次收费"));
});

test("model rows show only the name and tags, without model ids, durations or resolutions", () => {
    const config = fixture();
    const cost = config.channels[0].modelCosts![0];
    cost.capabilityConfig = defaultModelCapabilityConfig();
    cost.capabilityConfig.video!.duration = { selection: "enum", values: [4, 6], default: 6 };
    cost.capabilityConfig.video!.resolutions = ["720p", "1080p"];
    cost.tags = [{ text: "最新视频模型", color: "purple" }];
    for (const theme of [canvasThemes.light, canvasThemes.dark]) {
        const markup = renderToStaticMarkup(<ModelLabel config={config} model={config.model} capability="video" theme={theme} creationVariant showConfiguredModelName={false} showPrice={false} showDescription />);
        const visibleText = markup.replace(/<[^>]*>/g, "");
        expect(visibleText).toContain("MiniMax H3");
        expect(visibleText).toContain("最新视频模型");
        expect(visibleText).not.toContain("多图一致性");
        expect(visibleText).not.toContain("4s/6s");
        expect(visibleText).not.toContain("720P/1080P");
    }
});

test("disabled model rows still explain why the model is unavailable", () => {
    const config = fixture();
    const reason = "当前输入不符合该模型能力";
    const markup = renderToStaticMarkup(<ModelLabel config={config} model={config.model} capability="video" theme={canvasThemes.light} creationVariant showConfiguredModelName={false} disabledReason={reason} showPrice={false} showDescription />);
    const visibleText = markup.replace(/<[^>]*>/g, "");
    expect(visibleText).toContain(reason);
    expect(visibleText).not.toContain("多图一致性");
});

test("zero reference limits leave editable model tags unchanged", () => {
    const config = fixture();
    const cost = config.channels[0].modelCosts![0];
    cost.capabilityConfig = defaultModelCapabilityConfig();
    Object.assign(cost.capabilityConfig.video!.references, { maxImages: 0, maxVideos: 0, maxAudios: 0 });
    cost.tags = [{ text: "按次收费", color: "blue" }];

    const markup = renderToStaticMarkup(<ModelLabel config={config} model={config.model} capability="video" theme={canvasThemes.light} creationVariant showConfiguredModelName={false} showPrice showDescription />);

    expect(markup).not.toContain("参考图支持 × ");
    expect(markup).not.toContain("参考视频支持 × ");
    expect(markup).not.toContain("参考音频支持 × ");
    expect(markup).toContain('data-color="blue">按次收费');
});

test("the selected model and request estimate still require an exact specification match", () => {
    const config = fixture();
    const render = (value: ModelRequirements) => renderToStaticMarkup(<ModelPicker config={config} value={config.model} capability="video" requirements={value} onChange={() => {}} />);
    expect(render(requirements)).toContain("当前规格无报价");
    const cost = (value: ModelRequirements) => requestCreditCost({ channelMode: "remote", modelCosts: config.channels[0].modelCosts, model: "h3-multi", capability: "video", config, requirements: value, seconds: "6" });
    expect(cost(requirements)).toBeNull();
    const matching = { ...requirements, videoSeconds: "6", options: { vquality: "720p" } };
    expect(render(matching)).toContain("0.2 积分/秒");
    expect(render(matching)).not.toContain("当前规格无报价");
    expect(cost(matching)).toBeCloseTo(1.2);
});

function textFixture() {
    const channel = createModelChannel({
        id: "qwen",
        name: "Qwen",
        scope: "system",
        models: ["qwen3.8-max"],
        modelCosts: [{ model: "qwen3.8-max", displayName: "Qwen3.8-Max-0902", capability: "text", billingMode: "per_request", unitPriceMicrocredits: 10_000 }],
    });
    return normalizeConfigSnapshot({ config: { ...defaultConfig, channels: [channel], model: "qwen::qwen3.8-max", textModel: "qwen::qwen3.8-max" } }).config;
}

test("text models retain configured tags without displaying reference limits", () => {
    const config = textFixture();
    const cost = config.channels[0].modelCosts![0];
    cost.capabilityConfig = defaultModelCapabilityConfig();
    Object.assign(cost.capabilityConfig.text!.references, { maxImages: 9, maxVideos: 3 });
    cost.tags = [{ text: "按次收费", color: "blue" }];
    const markup = renderToStaticMarkup(<ModelLabel config={config} model={config.model} capability="text" theme={canvasThemes.light} creationVariant showConfiguredModelName={false} showPrice showDescription />);
    expect(markup.match(/data-color=/g)).toHaveLength(1);
    expect(markup).toContain('data-color="blue">按次收费');
});

test("text models with no configured tags render no badge even when vision is enabled", () => {
    const config = textFixture();
    const cost = config.channels[0].modelCosts![0];
    cost.capabilityConfig = defaultModelCapabilityConfig();
    Object.assign(cost.capabilityConfig.text!.references, { maxImages: 9, maxVideos: 0 });
    const render = () => renderToStaticMarkup(<ModelLabel config={config} model={config.model} capability="text" theme={canvasThemes.dark} creationVariant showConfiguredModelName={false} showPrice={false} showDescription />);
    expect(render()).not.toContain("model-tags");
    Object.assign(cost.capabilityConfig.text!.references, { maxImages: 0, maxVideos: 0 });
    expect(render()).not.toContain("model-tags");
});

test("选中模型只显示首个标签与剩余数量，完整标签保留在提示中", () => {
    const config = textFixture();
    const render = () => renderToStaticMarkup(<ModelPicker config={config} value={config.model} capability="text" onChange={() => {}} showSelectedTags />);
    expect(render()).not.toContain("picker-selected-tags");
    config.channels[0].modelCosts![0].tags = [{ text: "旗舰模型", color: "purple" }, { text: "高性价比", color: "blue" }];
    const markup = render();
    expect(markup).toContain('data-color="purple">旗舰模型');
    expect(markup).toContain("旗舰模型 · 高性价比");
    expect(markup).toContain("+1");
    expect(markup.match(/data-color=/g)).toHaveLength(1);
});
