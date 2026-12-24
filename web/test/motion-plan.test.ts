import { expect, test } from "bun:test";
import { localSciencePlan, editMotionPlan, localMotionPlan, requestMotionPlan, validateMotionPlan } from "@/pages/create/motion-plan";
import type { AiConfig } from "@/stores/use-config-store";
const plan = localMotionPlan("轻巧入耳，陪你穿过城市，黑金色", "耳机.png");
test("三幕总长固定 15 秒，中文指令只改目标字段", () => {
    expect(plan.scenes.map((s) => s.seconds)).toEqual([4, 7, 4]);
    expect(plan.scenes[0].title).toBe("耳机");
    expect(editMotionPlan(plan, "请把第二幕标题改成「静听」")?.scenes[1].title).toBe("静听");
    expect(editMotionPlan(plan, "第3幕的副标题改为：现在出发")?.scenes[2].subtitle).toBe("现在出发");
    expect(editMotionPlan(plan, "把主题色改为 #ABC012")?.accent).toBe("#ABC012");
    expect(editMotionPlan(plan, "结尾多停留两秒")?.scenes.map((s) => s.seconds)).toEqual([4, 5, 6]);
    expect(editMotionPlan(plan, "第一幕时长改为13秒")?.scenes.map((s) => s.seconds)).toEqual([13, 1, 1]);
    expect(editMotionPlan(plan, "第二幕14秒")).toBeNull();
    expect(editMotionPlan(plan, "重新设计场景")).toBeNull();
    expect(plan.scenes.map((s) => s.seconds)).toEqual([4, 7, 4]);
});
test("拒绝非法颜色、额外字段、重复编号、非文本、异常时长和代码", () => {
    for (const bad of [{ accent: "red" }, { html: "run()" }, { title: "<script>" }, { scenes: [] }, { title: " " }, { scenes: plan.scenes.map((s) => ({ ...s, id: "repeat" })) }]) expect(() => validateMotionPlan({ ...plan, ...bad })).toThrow();
    for (const bad of [{ seconds: 5 }, { seconds: NaN }, { seconds: "4" }, { id: "x y" }, { title: [] }, { title: "x".repeat(25) }, { code: "alert()" }])
        expect(() => validateMotionPlan({ ...plan, scenes: [{ ...plan.scenes[0], ...bad }, ...plan.scenes.slice(1)] })).toThrow();
});
function input(maxImages: number) {
    return {
        prompt: "制作广告",
        signal: new AbortController().signal,
        images: [new File(["demo"], "x.png", { type: "image/png" })],
        config: {
            textModel: "test::motion",
            model: "unused",
            channels: [{ id: "test", models: ["motion"], interfaceType: "chat-completion", modelCosts: [{ model: "motion", capabilityConfig: { version: 1, text: { references: { maxImages } } } }] }],
        } as unknown as AiConfig,
        onProgress: () => {},
    };
}
test("视觉模型使用图片，纯文本保留本地渲染，任务只发一次", async () => {
    for (const max of [0, 1]) {
        let calls = 0;
        const req = input(max);
        const result = await requestMotionPlan(req, async (args) => {
            calls++;
            expect(args.mode).toBe("text");
            expect(args.config.model).toBe(req.config.textModel);
            expect(args.referenceImages).toHaveLength(max);
            expect(args.signal).toBe(req.signal);
            return { text: JSON.stringify(plan) };
        });
        expect(calls).toBe(1);
        expect(result).toEqual(plan);
        expect(req.images).toHaveLength(1);
    }
});
test("续聊可将旧工程的固定时长切换为自动或指定新秒数", async () => {
    const previous = { ...plan, ratio: "16:9" as const, duration: 15 };
    const response = { ...plan, scenes: plan.scenes.map((scene) => ({ ...scene, seconds: 6 })) };
    for (const duration of ["auto", 12] as const) {
        const next = await requestMotionPlan({ ...input(1), previous, duration }, async () => ({ text: JSON.stringify(response) }));
        expect(next.duration).toBe(duration === "auto" ? 18 : 12);
        expect(previous.duration).toBe(15);
    }
});
test("拒绝非法模型回执，不重试，取消时不投递", async () => {
    let calls = 0;
    const req = input(0);
    const run = async () => {
        calls++;
        return { text: "```json\n{}\n```" };
    };
    await expect(requestMotionPlan(req, run)).rejects.toThrow();
    expect(calls).toBe(1);
    await expect(requestMotionPlan({ ...req, signal: AbortSignal.abort() }, run)).rejects.toThrow();
    expect(calls).toBe(1);
});

test("科普工程保留类型、原理和结论，旧广告不被改为科普", async () => {
    const sky = localSciencePlan("为什么天空是蓝色的？");
    expect(sky.scenes[1].subtitle).toContain("散射");
    expect(editMotionPlan(sky, "结尾多停留两秒")?.kind).toBe("science");
    expect(localSciencePlan("光合作用\n植物吸收光能\n合成有机物").scenes[2].subtitle).toBe("合成有机物");
    expect(localSciencePlan("陌生主题").scenes[1].subtitle).toBe("");
    expect(() => validateMotionPlan({ ...sky, kind: "other" })).toThrow();
    const result = await requestMotionPlan({ ...input(0), kind: "science", prompt: "天空为什么蓝" }, async (args) => {
        expect(args.prompt).toContain("问题、原理、结论");
        expect(args.metadata?.motionKind).toBe("science");
        return { text: JSON.stringify({ title: sky.title, accent: sky.accent, scenes: sky.scenes }) };
    });
    expect(result.kind).toBe("science");
    await expect(requestMotionPlan({ ...input(0), previous: plan }, async () => ({ text: JSON.stringify(sky) }))).rejects.toThrow();
});

test("六种比例与 5–60 秒手动时长，自动采用三幕总时长", async () => {
    const { formatPlan, formats, ratios } = await import("@/pages/create/motion-format");
    for (const ratio of ratios) {
        const [w, h] = formats[ratio];
        const [x, y] = ratio.split(":").map(Number);
        expect(w * y).toBe(h * x);
        for (const duration of [5, 7, 25, 60]) {
            const v = validateMotionPlan(formatPlan(plan, ratio, duration));
            expect(v.scenes.reduce((n, s) => n + s.seconds, 0)).toBe(duration);
            expect(v.ratio).toBe(ratio);
        }
    }
    const reply = { ...plan, scenes: plan.scenes.map((s, i) => ({ ...s, seconds: [6, 12, 7][i] })) };
    for (const duration of ["auto", 7] as const) {
        const v = await requestMotionPlan({ ...input(0), ratio: "9:16", duration }, async () => ({ text: JSON.stringify(reply) }));
        expect(v.duration).toBe(duration === "auto" ? 25 : 7);
        expect(v.ratio).toBe("9:16");
    }
});
