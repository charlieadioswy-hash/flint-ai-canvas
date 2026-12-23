import { test, expect } from "bun:test";
import { localMotionPlan, editMotionPlan, requestMotionPlan, validateMotionPlan, type MotionShot } from "@/pages/create/motion-plan";
import { soundtrack } from "@/pages/create/motion-sound";
import { MotionMp4 } from "@/pages/create/motion-mp4";
import type { AiConfig } from "@/stores/use-config-store";

const source = localMotionPlan("轻盈，清澈", "耳机");
const shot: MotionShot = { layout: "left", camera: "push", effect: "glow", prompt: "Headphones in a dark studio with cyan rim light." };
const directed = { ...source, scenes: source.scenes.map((s) => ({ ...s, shot })) };
const config = {
    textModel: "mock::director",
    model: "mock::director",
    channels: [{ id: "mock", models: ["director"], interfaceType: "chat-completion", modelCosts: [{ model: "director", capabilityConfig: { version: 1, text: { references: { maxImages: 0 } } } }] }],
} as unknown as AiConfig;
const options = { config, images: [], prompt: "耳机广告", signal: new AbortController().signal, onProgress: () => {}, direct: true };
test("代码成片：忽略旧工程的档位，最低档策划仍须返回三个独立科普镜头", async () => {
    const { framePrompt } = await import("@/pages/create/motion-production");
    const configured = structuredClone(config);
    configured.channels[0].modelCosts![0].capabilityConfig!.text!.thinking = {
        mode: "always",
        levels: ["low", "medium", "high"],
        default: "medium",
        switch: { kind: "none" },
        intensity: { kind: "effort" },
    };
    const request = { ...options, config: configured, kind: "science" as const, prompt: "月相变化" };
    for (const level of ["low", "medium", "high"] as const) {
        const legacy = { ...request, thinkingLevel: level };
        const result = await requestMotionPlan(legacy, async (args) => {
            expect(args.thinkingLevel).toBe("low");
            expect(args.prompt).toContain("独立科普插图");
            return { text: JSON.stringify(directed) };
        });
        expect(result.kind).toBe("science");
        expect(framePrompt(result, 1)).toContain("educational illustration");
    }
    await expect(requestMotionPlan(request, async () => ({ text: JSON.stringify(source) }))).rejects.toThrow("未返回完整镜头设计");
});
test("广告导演要求完整三镜，缺失时不会继续生图", async () => {
    let requests = 0;
    await expect(
        requestMotionPlan(options, async () => {
            requests++;
            return { text: JSON.stringify(source) };
        }),
    ).rejects.toThrow("未返回完整镜头设计");
    expect(requests).toBe(1);
    const accepted = await requestMotionPlan(options, async (args) => {
        expect(args.prompt).toContain("camera");
        return { text: JSON.stringify(directed) };
    });
    expect(accepted.scenes[2].shot).toEqual(shot);
    expect(editMotionPlan(accepted, "结尾多停留两秒")?.scenes[2].shot).toEqual(shot);
    const revision = await requestMotionPlan({ ...options, direct: false, previous: accepted }, async () => ({ text: JSON.stringify(source) }));
    expect(revision.scenes[1].shot).toEqual(shot);
});
test("不接受未知的镜头参数、动作、布局和外加代码字段", () => {
    for (const change of [{ camera: "evaluate" }, { layout: "outside" }, { effect: "script" }, { prompt: "" }, { code: "alert(0)" }]) {
        expect(() => validateMotionPlan({ ...directed, scenes: directed.scenes.map((scene) => ({ ...scene, shot: { ...shot, ...change } })) })).toThrow();
    }
});
test("广告电子配乐是可复用的十五秒非静音轨", () => {
    for (const kind of ["brand", "watch", "buds"] as const) {
        const track = soundtrack(kind);
        expect(track.length).toBe(720000);
        let peak = 0;
        for (const v of track) peak = Math.max(peak, Math.abs(v));
        expect(peak).toBeGreaterThan(0.1);
        expect(peak).toBeLessThanOrEqual(1);
        expect(soundtrack(kind)).toBe(track);
    }
});
test("AAC 轨必须完整；保留静音导出兼容性", async () => {
    const movie = new MotionMp4(1920, 1080, 30);
    movie.add({ type: "key", timestamp: 0, byteLength: 1, copyTo: (a: Uint8Array) => a.set([1]) } as unknown as EncodedVideoChunk, { decoderConfig: { codec: "avc1.42E028", description: new Uint8Array([1, 66, 0, 40]) } });
    expect(() => movie.finish(1, { packets: [], config: new Uint8Array([17, 136]), priming: 0 })).toThrow();
    expect(await movie.finish(1).text()).not.toContain("mp4a");
    const withSound = await movie.finish(1, { packets: [new Uint8Array([1]), new Uint8Array([2])], config: new Uint8Array([17, 136]), priming: 0 }).text();
    expect(withSound).toContain("mp4a");
    expect(withSound).toContain("avc1");
    expect(withSound).toContain("elst");
});

test("补拍沿用成功镜头；每次确认的新镜头都有独立且稳定的提交标识", async () => {
    const { shotOperation, splitSheetPrompt, framePrompt, panelCrop } = await import("@/pages/create/motion-production");
    expect(shotOperation("project", 0)).toBe("film-project-1");
    expect(shotOperation("project", 1, 0)).toBe(shotOperation("project", 1));
    expect(shotOperation("project", 1, 1)).not.toBe(shotOperation("project", 1));
    expect(shotOperation("project", 1, 2)).not.toBe(shotOperation("project", 2, 2));
    const layout = { ...directed, scenes: directed.scenes.map((s, i) => ({ ...s, shot: { ...shot, prompt: ["macroHero", "explosion", "packshot"][i] } })) };
    const prompt = splitSheetPrompt(layout);
    expect(prompt).toContain("explosion");
    expect(prompt).toContain("packshot");
    expect(prompt).not.toContain("macroHero");
    expect(framePrompt(layout, 0)).toContain("macroHero");
    expect(framePrompt(layout, 0)).not.toContain("explosion");
    for (const size of [1024, 2000, 2048]) {
        const a = panelCrop(size, size, 0),
            b = panelCrop(size, size, 1);
        expect(a.y + a.h).toBeLessThan(size / 2);
        expect(b.y).toBeGreaterThan(size / 2);
        expect(b.y + b.h).toBeLessThanOrEqual(size);
        expect(Math.abs(a.w / a.h - 16 / 9)).toBeLessThan(0.003);
    }
});
