import { expect, test } from "bun:test";
import { needsDramaTextThinkingCatalog, withDramaTextThinkingDefaults } from "@/lib/drama/text-thinking";
import type { DramaModelCatalog, DramaTextThinking } from "@/services/api/drama";

const base = { channelId: "channel", modelKey: "text" };
const script = { logicalModelId: "script" };
const noThinking = { logicalModelId: "no-thinking" };
const noCommonThinking = { logicalModelId: "no-common-thinking" };
const commonOff = { logicalModelId: "common-off" };
const catalog: DramaModelCatalog = {
    defaults: { text: base, image: {}, video: {} },
    options: {
        text: [
            { choice: base, capability: "text", label: "文本", priceLabel: "", thinkingLevels: ["high", "off", "medium"] },
            { choice: script, capability: "text", label: "分镜", priceLabel: "", thinkingLevels: ["low", "max"] },
            { choice: noThinking, capability: "text", label: "无思考档位", priceLabel: "" },
            { choice: noCommonThinking, capability: "text", label: "无共同档位", priceLabel: "", thinkingLevels: [] },
            { choice: commonOff, capability: "text", label: "共同支持关闭", priceLabel: "", thinkingLevels: ["off"] },
        ],
        image: [],
        video: [],
    },
};

test("未选档位按当前步骤模型补齐，保留显式选择", () => {
    const selected: DramaTextThinking = { bible: "auto" };
    const settings = { models: { text: base, promptText: noThinking }, textThinking: selected };
    expect(withDramaTextThinkingDefaults(settings, catalog).textThinking).toEqual({ plan: "high", bible: "auto", script: "high", prompt: "off" });
    const changed = { ...settings, models: { ...settings.models, scriptText: script } };
    expect(withDramaTextThinkingDefaults(changed, catalog).textThinking).toEqual({ plan: "high", bible: "auto", script: "max", prompt: "off" });
    expect(selected).toEqual({ bible: "auto" });
});

test("逻辑模型没有共同档位时使用线路模型默认值，保留共同支持的关闭档", () => {
    const settings = { models: { text: noCommonThinking, scriptText: commonOff, promptText: noThinking }, textThinking: { bible: "off" } as DramaTextThinking };
    expect(withDramaTextThinkingDefaults(settings, catalog).textThinking).toEqual({ plan: "auto", bible: "auto", script: "off", prompt: "off" });
});

test("目录不可用或当前模型不在目录时保留已存档位", () => {
    const settings = { models: { text: { logicalModelId: "unavailable" } }, textThinking: { prompt: "off" } as DramaTextThinking };
    expect(withDramaTextThinkingDefaults(settings)).toBe(settings);
    expect(withDramaTextThinkingDefaults(settings, catalog)).toBe(settings);
});

test("更换模型后重新选择不再支持的档位，保留仍有效的选择", () => {
    const textThinking: DramaTextThinking = { plan: "medium", bible: "auto", script: "max", prompt: "off" };
    const settings = { models: { text: base, promptText: script }, textThinking };
    expect(withDramaTextThinkingDefaults(settings, catalog).textThinking).toEqual({ plan: "medium", bible: "auto", script: "high", prompt: "low" });
});

test("缺少档位或有效文本模型变更时才等待目录", () => {
    const models = { text: base, scriptText: script };
    const textThinking: DramaTextThinking = { plan: "high", bible: "high", script: "max", prompt: "auto" };
    expect(needsDramaTextThinkingCatalog({ models, textThinking }, models)).toBe(false);
    expect(needsDramaTextThinkingCatalog({ models: { text: base }, textThinking }, models)).toBe(true);
    expect(needsDramaTextThinkingCatalog({ models, textThinking: { ...textThinking, plan: undefined } }, models)).toBe(true);
});
