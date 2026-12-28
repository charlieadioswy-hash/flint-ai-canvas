import { expect, spyOn, test } from "bun:test";
import { defaultImageCapabilityConfig, modelCapabilityConfigFor } from "../src/lib/model-capabilities";
import { systemChannelModelChannels } from "../src/lib/user-session";
import { GenerationPromptLimitError, runBackendGenerationTask } from "../src/services/api/generation-task";
import { apiClient, ApiError } from "../src/services/api/request";
import * as taskCenter from "../src/services/api/task-center";
import type { CreateTaskInput, GenerationTask } from "../src/services/api/task-center";
import {
    assessScreenRefinement,
    editScreenRefinement,
    pickScreenRefinementModels,
    recoverScreenRefinementEdit,
    ScreenRefinementAssessmentError,
    ScreenRefinementEditError,
    ScreenRefinementModelUnavailableError,
} from "../src/services/irregular-screen-refinement-task";
import { createModelChannel, defaultConfig, encodeChannelModel } from "../src/stores/use-config-store";

const textModels = [
    { model: "text-only", maxImages: 0 },
    { model: "two-images", maxImages: 2 },
    { model: "three-images", maxImages: 3 },
    { model: "four-images", maxImages: 4 },
    { model: "six-images", maxImages: 6 },
    { model: "five-images", maxImages: 5 },
    { model: "six-images-second", maxImages: 6 },
    { model: "six-images-third", maxImages: 6 },
];
const text = createModelChannel({
    id: "screen-text",
    scope: "system",
    baseUrl: "https://text.example",
    apiKey: "system",
    interfaceType: "chat-completion",
    models: textModels.map(({ model }) => model),
    modelCosts: textModels.map(({ model, maxImages }) => ({
        model,
        capability: "text",
        protocol: "chat-completion",
        billingMode: "token",
        inputTokenPriceMicrocredits: 0,
        outputTokenPriceMicrocredits: 0,
        cachedTokenPriceMicrocredits: 0,
        capabilityConfig: {
            version: 1,
            text: {
                contextWindowTokens: 32768,
                maxOutputTokens: 4096,
                references: { promptMaxChars: 32768, maxImages, maxImageBytes: 1024 * 1024, maxVideos: 0, maxVideoBytes: 0 },
            },
        },
    })),
});
const imageProfile = defaultImageCapabilityConfig("wangsu-images", "gpt-image-2.5-flare");
const images = createModelChannel({
    id: "screen-image",
    scope: "system",
    baseUrl: "https://image.example",
    apiKey: "system",
    interfaceType: "wangsu-images",
    models: ["ratio-match", "ratio-mismatch", "gpt-image-2.5-flare", "text-to-image-only"],
    modelCosts: [
        { model: "ratio-match", width: 1280, height: 720, maxImages: 1 },
        { model: "ratio-mismatch", width: 1536, height: 1024, maxImages: 1 },
        { model: "gpt-image-2.5-flare", width: 1024, height: 1024, maxImages: 1 },
        { model: "text-to-image-only", width: 1280, height: 720, maxImages: 0 },
    ].map(({ model, width, height, maxImages }) => ({
        model,
        displayName: model,
        capability: "image",
        protocol: "wangsu-images",
        billingMode: "fixed_request",
        unitPriceMicrocredits: 1,
        capabilityConfig: {
            version: 1,
            image: {
                ...imageProfile,
                size: { parameter: "size", values: [`${width}x${height}`], default: `${width}x${height}`, allowCustom: model.startsWith("gpt-image-") },
                references: { ...imageProfile.references, maxImages },
            },
        },
    })),
});
const one = encodeChannelModel(text.id, "text-only");
const three = encodeChannelModel(text.id, "three-images");
const six = encodeChannelModel(text.id, "six-images");
const gpt = encodeChannelModel(images.id, "gpt-image-2.5-flare");
const matching = encodeChannelModel(images.id, "ratio-match");
const config = { ...defaultConfig, channels: [text, images], textModel: one };
const frame = { width: 1280, height: 720 };
const image = (name: string) => ({ storageKey: `resource:${name}`, ...frame, mimeType: "image/png" });
const review = {
    projectId: "screen-canvas",
    operationId: "review-operation",
    current: image("candidate"),
    base: image("base"),
    uv: image("uv"),
    frame,
    previous: image("previous"),
    mask: image("display-mask"),
    subject: image("figure"),
    brief: "两座木雕，突出八音盒",
    previousPrompt: "Refine the material",
    round: 2,
};
const assessment = { structure: "match", content: "improve", summary: "木雕背景偏暗", editPrompt: "Brighten the carved walnut panels." };

function gptImageChannelWithReferenceLimit(maxImages: number) {
    return {
        ...images,
        modelCosts: images.modelCosts?.map((cost) =>
            cost.model === "gpt-image-2.5-flare" && cost.capabilityConfig?.image
                ? { ...cost, capabilityConfig: { ...cost.capabilityConfig, image: { ...cost.capabilityConfig.image, references: { ...cost.capabilityConfig.image.references, maxImages } } } }
                : cost,
        ),
    };
}

function backendFixture(result: Record<string, unknown>) {
    const requests: CreateTaskInput[] = [];
    const run: typeof runBackendGenerationTask = (input) =>
        runBackendGenerationTask(input, {
            createId: () => {
                throw new Error("Refinement operations reuse an existing ID");
            },
            createTask: async (data) => {
                requests.push(data);
                return { id: "server-task", type: data.type, status: "queued" } as GenerationTask;
            },
            waitTask: async (taskId, options) => ({ ...options?.initialTask, id: taskId, status: "succeeded", resultJson: JSON.stringify(result) }) as GenerationTask,
        });
    return { requests, run };
}

test("orders eligible vision models by capacity, configured preference, then catalog order", () => {
    const four = encodeChannelModel(text.id, "four-images");
    const five = encodeChannelModel(text.id, "five-images");
    const sixSecond = encodeChannelModel(text.id, "six-images-second");
    const sixThird = encodeChannelModel(text.id, "six-images-third");
    expect(pickScreenRefinementModels({ ...config, textModel: four }, frame).textModels).toEqual([six, sixSecond, sixThird, five, four]);
    expect(pickScreenRefinementModels({ ...config, textModel: sixThird }, frame).textModels).toEqual([sixThird, six, sixSecond, five, four]);
    const limited = { ...config, channels: [{ ...text, models: text.models.slice(0, 3) }, images] };
    expect(pickScreenRefinementModels(limited, frame).textModels).toEqual([]);
});

test("prefers Wangsu GPT Image among models with matching reference-edit geometry", () => {
    expect(pickScreenRefinementModels(config, frame).imageModels).toEqual([gpt, matching]);
    expect(pickScreenRefinementModels(config, { width: 4000, height: 1000 }).imageModels).toEqual([]);
});

test("requires the actual edit reference count and room for two more review images", () => {
    const liblibModel = "liblib-edit";
    const liblibProfile = defaultImageCapabilityConfig("liblib-image", liblibModel);
    const liblib = createModelChannel({
        id: "screen-liblib",
        scope: "system",
        baseUrl: "https://liblib.example",
        apiKey: "system",
        secretKey: "system",
        interfaceType: "liblib-image",
        models: [liblibModel],
        modelCosts: [
            {
                model: liblibModel,
                capability: "image",
                protocol: "liblib-image",
                billingMode: "fixed_request",
                unitPriceMicrocredits: 1,
                defaultOptions: { family: "f1", imageToImageTemplateUuid: "0123456789abcdef0123456789abcdef", denoisingStrength: 0.75 },
                capabilityConfig: {
                    version: 1,
                    image: { ...liblibProfile, size: { parameter: "size", default: "1280x720", values: ["1280x720"] }, references: { ...liblibProfile.references, maxImages: 3 } },
                },
            },
        ],
    });
    const modelConfig = { ...config, channels: [text, gptImageChannelWithReferenceLimit(3), liblib] };
    const four = encodeChannelModel(text.id, "four-images");
    const five = encodeChannelModel(text.id, "five-images");
    const single = pickScreenRefinementModels(modelConfig, frame);
    expect(single.imageModels).toEqual([gpt, matching, encodeChannelModel(liblib.id, liblibModel)]);
    expect(single.textModels).toContain(four);
    expect(pickScreenRefinementModels(modelConfig, frame, 2)).toEqual({ textModels: single.textModels, imageModels: [gpt] });
    expect(pickScreenRefinementModels(modelConfig, frame, 3)).toEqual({ textModels: single.textModels.filter((model) => model !== four), imageModels: [gpt] });
    expect(pickScreenRefinementModels(modelConfig, frame, 4)).toEqual({ textModels: single.textModels.filter((model) => model !== four && model !== five), imageModels: [] });
    expect(pickScreenRefinementModels(modelConfig, frame, 5)).toEqual({ textModels: [], imageModels: [] });
});

test("sends ordered, durable evidence and the same operation ID when resumed", async () => {
    const { requests, run } = backendFixture({ text: "```json\n" + JSON.stringify(assessment) + "\n```" });
    const signal = new AbortController().signal;
    expect(await assessScreenRefinement(config, six, review, signal, run)).toEqual(assessment);
    await assessScreenRefinement(config, six, review, signal, run);
    expect(requests[0]).toEqual(requests[1]);
    expect(requests[0]).toMatchObject({ type: "canvas_text", operation: "text", projectId: "screen-canvas", clientOperationId: "review-operation", model: six, input: { textOptions: { stream: false } } });
    expect((requests[0].input?.referenceImages as { storageKey: string }[]).map((item) => item.storageKey)).toEqual(["resource:candidate", "resource:base", "resource:uv", "resource:previous", "resource:display-mask", "resource:figure"]);
    expect(requests[0].prompt).toContain("previous accepted target");
    expect(requests[0].prompt).toContain("两座木雕，突出八音盒");
    expect(requests[0].prompt).toContain("foreground geometry");
});

test("merges identical current and base evidence and spends available slots on the display mask", async () => {
    const { requests, run } = backendFixture({ text: JSON.stringify(assessment) });
    await assessScreenRefinement(config, three, { ...review, current: review.base, previous: undefined, round: 0 }, new AbortController().signal, run);
    expect(requests[0].input?.referenceImages).toMatchObject([{ storageKey: "resource:base" }, { storageKey: "resource:uv" }, { storageKey: "resource:display-mask" }]);
    expect(requests[0].prompt).toContain("Image 1: Current candidate and Original composition.");
});

test("never drops the distinct last accepted version to fit the evaluation model", async () => {
    const { requests, run } = backendFixture({ text: JSON.stringify(assessment) });
    const signal = new AbortController().signal;
    await expect(assessScreenRefinement(config, three, review, signal, run, async () => undefined)).rejects.toThrow("上一张通过版");
    expect(requests).toEqual([]);
    await assessScreenRefinement(config, three, { ...review, previous: review.base, round: 1 }, signal, run);
    expect(requests[0].input?.referenceImages).toHaveLength(3);
    expect(requests[0].prompt).toContain("Original composition and Previous accepted edit target");
});

test("rejects invalid assessments and refuses to run without visual evidence capacity", async () => {
    const signal = new AbortController().signal;
    const noEdit = backendFixture({ text: JSON.stringify({ structure: "match", content: "improve", summary: "缺少编辑提示词" }) });
    await expect(assessScreenRefinement(config, six, review, signal, noEdit.run)).rejects.toBeInstanceOf(ScreenRefinementAssessmentError);
    await expect(assessScreenRefinement(config, one, review, signal, noEdit.run, async () => undefined)).rejects.toEqual(new ScreenRefinementModelUnavailableError("text", "评估模型需要同时读取当前图、原图和线稿图，以及有别于原图的上一张通过版"));
    expect(noEdit.requests).toHaveLength(1);
});

test("edits the accepted raster directly and returns the persisted raw provider result", async () => {
    const output = image("refined");
    const { requests, run } = backendFixture({ images: [output] });
    const signal = new AbortController().signal;
    const input = { ...review, operationId: "edit-operation", current: review.previous, editPrompt: "Brighten walnut grain and brass details.", frame: { width: 1920, height: 1080 } };
    expect(await editScreenRefinement(config, gpt, input, signal, run)).toEqual(output);
    await editScreenRefinement(config, gpt, input, signal, run);
    expect(requests[0]).toEqual(requests[1]);
    expect(requests[0]).toMatchObject({
        model: gpt,
        projectId: "screen-canvas",
        clientOperationId: "edit-operation",
        type: "canvas_image",
        input: { config: { size: "2048x1152", count: "1" }, referenceImages: [{ storageKey: "resource:previous" }] },
    });
    expect(requests[0].prompt).toContain("pixel-aligned to the input");
    expect(requests[0].prompt).toContain(input.editPrompt);
    expect(requests[0].input?.outputMask).toBeUndefined();
    expect(requests[0].input?.controlNet).toBeUndefined();
});

test("精修优先使用等比画幅，无等比选项时使用模型声明的近似预设", async () => {
    const channel = structuredClone(images);
    const profile = channel.modelCosts!.find((cost) => cost.model === "ratio-match")!.capabilityConfig!.image!;
    const preset = { tier: "1k", ratio: "16:9", width: 1824, height: 1024, size: "1824x1024" };
    profile.size = { parameter: "size", values: [preset.size], default: preset.size, allowCustom: false, presets: [preset] };
    profile.parameters = [{ name: "size", label: "尺寸", type: "string", values: profile.size.values, default: preset.size, encoding: "pixels" }];
    const modelConfig = { ...config, channels: [text, channel] };
    const input = { ...review, editPrompt: "Brighten the scene." };
    const { requests, run } = backendFixture({ images: [image("refined")] });
    const signal = new AbortController().signal;
    expect(pickScreenRefinementModels(modelConfig, frame).imageModels).toContain(matching);
    await editScreenRefinement(modelConfig, matching, input, signal, run);
    expect(requests[0].input?.config).toMatchObject({ size: preset.size });
    profile.size.values.push("1920x1080");
    await editScreenRefinement(modelConfig, matching, { ...input, operationId: "next" }, signal, run);
    expect(requests[1].input?.config).toMatchObject({ size: "1920x1080" });
});

test.each(["doubao-seedream-5-5-261028", "seedream55-product"])("Seedream 精修 %s 按底图选择尺寸和档位，最终请求不被模型默认分辨率改写", async (model) => {
    const protocol = "volcengine-ark-image";
    const profile = defaultImageCapabilityConfig(protocol, "doubao-seedream-5-5-261028");
    // 已有的渠道保留 1K 超宽预设，开放尺寸参数没有单独的像素枚举。
    profile.size.presets = profile.size.presets!.map((preset) => (preset.size === "1568x672" ? { ...preset, width: 2048, height: 878, size: "2048x878" } : preset));
    profile.parameters = [
        { name: "size", label: "尺寸", type: "string", default: "1024x1024", encoding: "pixels" },
        { name: "imageResolution", label: "分辨率", type: "string", values: ["1k", "1.5k", "2k"], default: "1k" },
        { name: "count", label: "数量", type: "integer", min: 1, max: 1 },
    ];
    const channel = createModelChannel({
        id: "ark",
        scope: "system",
        baseUrl: "https://ark.example",
        apiKey: "system",
        interfaceType: protocol,
        models: [model],
        modelCosts: [{ model, capability: "image", protocol, billingMode: "fixed_request", unitPriceMicrocredits: 1, capabilityConfig: { version: 1, image: profile } }],
    });
    const selected = encodeChannelModel(channel.id, model);
    const modelConfig = { ...config, channels: [text, channel], imageModel: selected };
    const signal = new AbortController().signal;
    const cases = [
        [2048, 2048, "2048x2048", "2k"],
        [2048, 1152, "2048x1152", "1.5k"],
        [2816, 1584, "2816x1584", "2k"],
        [1920, 1080, "2048x1152", "1.5k"],
        [2160, 3840, "1584x2816", "2k"],
        [2048, 878, "2048x878", "1k"],
        [2752, 1536, "2752x1536", "2k"],
        [1024, 1024, "1024x1024", "1k"],
        [1280, 640, "1376x688", "1k"],
        [1280, 720, "1424x800", "1k"],
        [720, 1280, "800x1424", "1k"],
        [1024, 720, "2048x1440", "2k"],
        [3840, 1600, "3264x1360", "2k"],
        [1600, 3840, "1360x3264", "2k"],
        [1440, 640, "1440x640", "1k"],
        [2048, 512, "2048x512", "1k"],
        [512, 2048, "512x2048", "1k"],
        [4096, 1024, "4096x1024", "2k"],
        [4096, 256, "4096x256", "1k"],
        [256, 4096, "256x4096", "1k"],
    ] as const;
    for (const [width, height, size, imageResolution] of cases) {
        const frame = { width, height };
        const input = { ...review, frame, current: { ...review.current, ...frame }, referenceMode: "multi" as const, manual: true, editPrompt: "Brighten the scene." };
        const { requests, run } = backendFixture({ images: [image("refined")] });
        expect(pickScreenRefinementModels(modelConfig, frame, 4).imageModels).toContain(selected);
        await editScreenRefinement(modelConfig, selected, input, signal, run);
        expect(requests[0].input?.config).toMatchObject({ size, imageResolution, count: "1", imageParameters: { size, imageResolution, count: 1 } });
        expect(requests[0].input?.referenceImages).toHaveLength(4);
    }
    for (const [width, height] of [
        [4096, 240],
        [240, 4096],
    ]) {
        expect(pickScreenRefinementModels(modelConfig, { width, height }, 4).imageModels).not.toContain(selected);
    }
    // This ratio has no 16-pixel grid multiple within the permitted pixel count.
    const unsupported = { width: 1001, height: 720 };
    expect(pickScreenRefinementModels(modelConfig, unsupported, 4).imageModels).not.toContain(selected);
    const { requests, run } = backendFixture({ images: [image("refined")] });
    await expect(editScreenRefinement(modelConfig, selected, { ...review, frame: unsupported, editPrompt: "Brighten the scene." }, signal, run, async () => undefined)).rejects.toBeInstanceOf(ScreenRefinementModelUnavailableError);
    expect(requests).toHaveLength(0);
});

test("方舟精修按实际图生图价格档校验像素，不依赖产品名或其他档位的上游", async () => {
    const protocol = "volcengine-ark-image";
    const canonical = "doubao-seedream-5-5-261028";
    const profile = defaultImageCapabilityConfig(protocol, canonical);
    // The catalog publishes these on each price tier, outside the editable capability settings.
    delete profile.size.pixelLimits;
    profile.parameters = [
        { name: "size", label: "尺寸", type: "string", default: "1024x1024", encoding: "pixels", pricing: true },
        { name: "imageResolution", label: "分辨率", type: "string", values: ["1k", "1.5k", "2k"], default: "1k", pricing: true },
    ];
    const tier = { resolution: "*", videoSeconds: 0, billingMode: "fixed_request", unitPriceMicrocredits: 1, inputTokenPriceMicrocredits: 0, outputTokenPriceMicrocredits: 0, cachedTokenPriceMicrocredits: 0 };
    const limits = { min: 921600, max: 4624220, maxAspectRatio: 16 };
    const models = ["seedream55-product", canonical].map((modelKey) => ({
        id: modelKey,
        modelKey,
        protocol,
        capability: "image",
        displayName: "图像精修",
        icon: "",
        available: true,
        pricingMode: "fixed_request",
        priceLabel: "",
        capabilityConfig: { version: 1, image: profile },
        priceTiers: [
            { ...tier, id: "default", imagePixelLimits: modelKey === canonical ? limits : undefined },
            { ...tier, id: "edit", selector: { operation: "image_to_image" }, imagePixelLimits: modelKey === canonical ? undefined : limits },
        ],
    }));
    const [channel] = systemChannelModelChannels([{ id: "ark", name: "Ark", displayName: "Ark", models }]);
    const modelConfig = { ...config, channels: [text, channel] };
    const wide = pickScreenRefinementModels(modelConfig, { width: 2048, height: 512 }, 4);
    expect(wide.imageModels).toContain(encodeChannelModel(channel.id, "seedream55-product"));
    expect(wide.imageModels).not.toContain(encodeChannelModel(channel.id, canonical));
    const frame = { width: 1280, height: 640 };
    for (const [key, size] of [
        ["seedream55-product", "1376x688"],
        [canonical, "1280x640"],
    ]) {
        const selected = encodeChannelModel(channel.id, key);
        expect(modelCapabilityConfigFor(modelConfig, selected).image?.size.pixelLimits).toBeUndefined();
        const { requests, run } = backendFixture({ images: [image("refined")] });
        expect(pickScreenRefinementModels(modelConfig, frame).imageModels).toContain(selected);
        await editScreenRefinement(modelConfig, selected, { ...review, frame, current: { ...review.current, ...frame }, editPrompt: "Brighten the scene." }, new AbortController().signal, run);
        expect(requests[0].input?.config).toMatchObject({ size, imageResolution: "1k", imageParameters: { size } });
    }
});

test("画面调整允许屏内位移与透视变化，出图和校对均保留物理边界", async () => {
    const modelConfig = { ...config, channels: [text, gptImageChannelWithReferenceLimit(4)] };
    const signal = new AbortController().signal;
    const reviewing = backendFixture({ text: JSON.stringify(assessment) });
    const editing = backendFixture({ images: [image("refined")] });
    const editPrompt = "把熊猫移到前景，矫正地面透视";
    const input = { ...review, manual: true as const, editMode: "composition" as const, referenceMode: "multi" as const, previous: review.base, previousPrompt: editPrompt, round: 1 };
    await editScreenRefinement(modelConfig, gpt, { ...input, current: review.base, editPrompt }, signal, editing.run);
    await assessScreenRefinement(modelConfig, six, input, signal, reviewing.run);
    for (const { prompt } of [editing.requests[0], reviewing.requests[0]]) {
        expect(prompt).toContain(editPrompt);
        expect(prompt).toContain("border, corners, cutouts, folds, seams");
        expect(prompt).toContain("allow changes to subject placement and scale");
        expect(prompt).not.toContain("Keep its camera");
        expect(prompt).not.toContain("Preserve the artwork's staging");
        expect(prompt).not.toContain("original foreground align");
    }
    expect(reviewing.requests[0].prompt).toContain("are not structural drift");
    expect(reviewing.requests[0].prompt).toContain("Omit editPrompt");
});

test("仅蒙版的建议、精修和校对共用原版显示范围，按真实附件数选择模型", async () => {
    const modelConfig = { ...config, channels: [text, gptImageChannelWithReferenceLimit(2)] };
    const signal = new AbortController().signal;
    const reviewing = backendFixture({ text: JSON.stringify(assessment) });
    const editing = backendFixture({ images: [image("refined")] });
    const mask = { ...review.mask, width: 720 };
    const input = { ...review, uv: undefined, mask, subject: undefined, manual: true as const, referenceMode: "multi" as const, previous: undefined, current: review.base, round: 0 };
    const editPrompt = "去掉屏内金属装饰框，保持飞碟位置";
    const plan = await assessScreenRefinement(modelConfig, three, input, signal, reviewing.run);
    expect(plan.editPrompt).toBe(assessment.editPrompt);
    await editScreenRefinement(modelConfig, gpt, { ...input, operationId: "edit-mask", editPrompt }, signal, editing.run);
    await assessScreenRefinement(modelConfig, three, { ...input, operationId: "review-mask", round: 1, current: review.current, previous: review.base, previousPrompt: editPrompt }, signal, reviewing.run);
    const [suggestion, verdict] = reviewing.requests;
    const [edit] = editing.requests;
    expect(edit.input?.config).toMatchObject({ count: "1" });
    expect(edit.input?.referenceImages).toMatchObject([{ storageKey: "resource:base" }, { storageKey: mask.storageKey }]);
    expect(verdict.input?.referenceImages).toMatchObject([{ storageKey: "resource:candidate" }, { storageKey: mask.storageKey }, { storageKey: "resource:base" }]);
    for (const { prompt } of [suggestion, edit, verdict]) {
        expect(prompt).toContain("Image 2: Display boundary mask.");
        expect(prompt).toContain("white marks the active area and black marks excluded pixels");
        expect(prompt).toContain('{"x":0.21875,"y":0,"width":0.5625,"height":1}');
        expect(prompt).not.toContain("UV");
    }
    expect(edit.prompt).toContain(editPrompt);
    expect(verdict.prompt).toContain("check only the outline, openings and excluded area");
    expect(verdict.prompt).toContain("Omit editPrompt");
    await expect(editScreenRefinement(modelConfig, gpt, { ...input, mask: undefined, editPrompt }, signal, editing.run, async () => undefined)).rejects.toBeInstanceOf(ScreenRefinementEditError);
    expect(editing.requests).toHaveLength(1);
});

test("精修按校对模型可读取的原图大小筛选，超限候选图可以更换模型继续校对", async () => {
    const limited = structuredClone(text);
    limited.modelCosts!.find((cost) => cost.model === "six-images")!.capabilityConfig!.screenImageInputMaxBytes = 32 * 1024 * 1024;
    const modelConfig = { ...config, channels: [limited, gptImageChannelWithReferenceLimit(2)] };
    const bytes = 2 * 1024 * 1024;
    const options = pickScreenRefinementModels(modelConfig, frame, 2, bytes, 3);
    expect(options.textModels).toEqual([six]);
    expect(options.imageModels).toEqual([gpt]);
    // 校对图只参与文本模型筛选，不能让原本能接收底图的精修模型消失。
    expect(pickScreenRefinementModels(modelConfig, frame, 2, bytes, 3, 33 * 1024 * 1024)).toEqual({ textModels: [], imageModels: [gpt] });
    const reviewing = backendFixture({ text: JSON.stringify(assessment) });
    const input = { ...review, current: { ...review.current, bytes }, uv: undefined, subject: undefined, previous: review.base, manual: true as const, referenceMode: "multi" as const };
    const signal = new AbortController().signal;
    await expect(assessScreenRefinement(modelConfig, three, input, signal, reviewing.run, async () => undefined)).rejects.toMatchObject({ capability: "text", message: expect.stringContaining("大小") });
    await expect(assessScreenRefinement(modelConfig, three, input, signal, reviewing.run, async () => ({ text: JSON.stringify(assessment) }))).resolves.toMatchObject({ summary: assessment.summary });
    expect(reviewing.requests).toHaveLength(0);
    await assessScreenRefinement(modelConfig, six, input, signal, reviewing.run);
    expect(reviewing.requests[0].input?.referenceImages).toMatchObject([{ storageKey: input.current.storageKey }, { storageKey: input.mask.storageKey }, { storageKey: input.base.storageKey }]);
});

test("仅蒙版的画面调整保留主体参考，不把蒙版轮廓当成实体框", async () => {
    const modelConfig = { ...config, channels: [text, gptImageChannelWithReferenceLimit(3)] };
    const signal = new AbortController().signal;
    const editing = backendFixture({ images: [image("refined")] });
    const input = { ...review, uv: undefined, editMode: "composition" as const, referenceMode: "multi" as const, editPrompt: "Move the subject forward." };
    await editScreenRefinement(modelConfig, gpt, input, signal, editing.run);
    const [request] = editing.requests;
    expect(request.input?.referenceImages).toMatchObject([{ storageKey: "resource:candidate" }, { storageKey: "resource:display-mask" }, { storageKey: "resource:figure" }]);
    expect(request.prompt).toContain("Image 3: Subject reference.");
    expect(request.prompt).toContain("Do not interpret its boundary as a physical frame");
    expect(request.prompt).toContain("Allow the requested changes to placement");
    expect(request.prompt).not.toContain("UV");
});

test("pairs the same structural and subject references with numbered review and edit prompts", async () => {
    const modelConfig = { ...config, channels: [text, gptImageChannelWithReferenceLimit(4)] };
    const signal = new AbortController().signal;
    const reviewing = backendFixture({ text: JSON.stringify(assessment) });
    const editing = backendFixture({ images: [image("refined")] });
    const input = { ...review, uv: { ...review.uv, width: 720 }, frame: { width: 1920, height: 1080 }, referenceMode: "multi" as const };
    const edit = { ...input, operationId: "edit-operation", current: review.previous, editPrompt: assessment.editPrompt };
    const keys = (request: CreateTaskInput) => (request.input?.referenceImages as { storageKey: string }[]).map(({ storageKey }) => storageKey);

    await assessScreenRefinement(modelConfig, six, input, signal, reviewing.run);
    const [reviewRequest] = reviewing.requests;
    expect(keys(reviewRequest)).toEqual(["resource:candidate", "resource:uv", "resource:display-mask", "resource:figure", "resource:base", "resource:previous"]);
    expect(reviewRequest.prompt).toContain("Image 4: Subject reference.");
    expect(reviewRequest.prompt).toContain('"fittedUVFractions":{"x":0.21875,"y":0,"width":0.5625,"height":1}');
    expect(reviewRequest.prompt).toContain("white marks the active area and black marks excluded pixels");
    expect(reviewRequest.prompt).toContain("Describe the actual UV folds, edges or interior landmarks");
    expect(reviewRequest.prompt).toContain("leave image numbering to the edit request");
    const four = encodeChannelModel(text.id, "four-images");
    await expect(assessScreenRefinement(modelConfig, four, input, signal, reviewing.run, async () => undefined)).rejects.toMatchObject({ capability: "text" });
    expect(reviewing.requests).toHaveLength(1);

    await editScreenRefinement(modelConfig, gpt, edit, signal, editing.run);
    const [editRequest] = editing.requests;
    expect(keys(editRequest)).toEqual(["resource:previous", ...keys(reviewRequest).slice(1, 4)]);
    expect(editRequest.prompt).toContain("Image 1: Artwork to edit.");
    expect(editRequest.prompt).toContain("Image 2: UV geometry. Use only as a structure guide");
    expect(editRequest.prompt).toContain("Image 3: Display boundary mask. Use only to identify the active display area");
    expect(editRequest.prompt).toContain("white marks the active area and black marks excluded pixels");
    expect(editRequest.prompt).toContain("Image 4: Subject reference. Use only for fine subject details");
    expect(editRequest.prompt).toContain('fractions of Image 1: {"x":0.21875,"y":0,"width":0.5625,"height":1}');
    expect(editRequest.prompt).toContain(assessment.editPrompt);

    await editScreenRefinement(modelConfig, gpt, { ...edit, operationId: "edit-without-mask", mask: undefined }, signal, editing.run);
    const withoutMask = editing.requests[1];
    expect(keys(withoutMask)).toEqual(["resource:previous", "resource:uv", "resource:figure"]);
    expect(withoutMask.prompt).toContain("Image 3: Subject reference.");
    expect(withoutMask.prompt).not.toContain("white marks the active area");
    expect(withoutMask.prompt).not.toContain("Image 4:");
    await expect(editScreenRefinement(config, gpt, edit, signal, editing.run, async () => undefined)).rejects.toMatchObject({ capability: "image" });
    expect(editing.requests).toHaveLength(2);
});

test("a multi-reference assessment cannot forward review-only numbers or role names to the edit", async () => {
    const signal = new AbortController().signal;
    for (const [reference, error] of [
        ["Image 6", "图片编号"],
        ["the sixth attachment", "图片编号"],
        ["the Current candidate", "评估对照图"],
        ["the Original base comparison", "评估对照图"],
    ]) {
        const editPrompt = `Use ${reference} as the source for the next pass.`;
        const { run } = backendFixture({ text: JSON.stringify({ ...assessment, structure: "drift", editPrompt }) });
        await expect(assessScreenRefinement(config, six, { ...review, referenceMode: "multi" }, signal, run)).rejects.toThrow(error);
        expect((await assessScreenRefinement(config, six, review, signal, run)).editPrompt).toBe(editPrompt);
    }
});

test("keeps the multi-reference verdict when no further edit can use the returned instruction", async () => {
    const signal = new AbortController().signal;
    const finish = { ...assessment, content: "ready", editPrompt: "Use Image 6 for another pass." };
    const terminalCases = [
        { round: 1, output: finish },
        { round: 0, output: { ...finish, structure: "drift" } },
        { round: 3, output: { ...assessment, editPrompt: undefined } },
    ];
    for (const { round, output } of terminalCases) {
        const { run } = backendFixture({ text: JSON.stringify(output) });
        const result = await assessScreenRefinement(config, six, { ...review, referenceMode: "multi", round }, signal, run);
        expect(result).toEqual({ structure: output.structure, content: output.content, summary: output.summary });
    }
});

test("a single manual edit is assessed without requesting another edit prompt", async () => {
    const { structure, content, summary } = assessment;
    const verdict = { structure, content, summary };
    const { requests, run } = backendFixture({ text: JSON.stringify(verdict) });
    const result = await assessScreenRefinement(config, six, { ...review, manual: true, referenceMode: "multi", round: 1 }, new AbortController().signal, run);
    expect(result).toEqual(verdict);
    expect(requests[0].prompt).toContain("Judge the requested changes against the submitted edit in previousPrompt.");
    expect(requests[0].prompt).toContain("This review concludes the edit. Omit editPrompt.");
    expect(requests[0].prompt).not.toContain("editPrompt is required");
});

test("offers a five-image review model for a four-reference manual edit", async () => {
    const five = encodeChannelModel(text.id, "five-images");
    const modelConfig = { ...config, channels: [{ ...text, models: ["five-images"] }, gptImageChannelWithReferenceLimit(4)] };
    expect(pickScreenRefinementModels(modelConfig, frame, 4, 0).textModels).toEqual([]);
    expect(pickScreenRefinementModels(modelConfig, frame, 4, 0, 5)).toEqual({ textModels: [five], imageModels: [gpt] });
    const { requests, run } = backendFixture({ text: JSON.stringify(assessment) });
    await assessScreenRefinement(modelConfig, five, { ...review, previous: review.base, manual: true, referenceMode: "multi", round: 1 }, new AbortController().signal, run);
    expect(requests[0].input?.referenceImages).toHaveLength(5);
});

test("submits the human-edited prompt with the structural guide and one output", async () => {
    const modelConfig = { ...config, channels: [text, gptImageChannelWithReferenceLimit(4)] };
    const output = image("refined");
    const { requests, run } = backendFixture({ images: [output] });
    const editPrompt = "保留图 1 的人物，只提亮圆台。 Match the outline in Image 2.";
    const result = await editScreenRefinement(modelConfig, gpt, { ...review, operationId: "manual-edit", manual: true, referenceMode: "multi", editPrompt }, new AbortController().signal, run);
    expect(result).toEqual(output);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ input: { config: { count: "1" } } });
    expect(requests[0].prompt).toContain("Image 2: UV geometry. Use only as a structure guide");
    expect(requests[0].prompt).toContain(editPrompt);
});

test("recovers an already submitted edit but never submits a saved instruction with numbered references", async () => {
    const modelConfig = { ...config, channels: [text, gptImageChannelWithReferenceLimit(4)] };
    const signal = new AbortController().signal;
    const output = image("refined");
    const { requests, run } = backendFixture({ images: [output] });
    const input = { ...review, referenceMode: "multi" as const, operationId: "saved-edit", editPrompt: "Use attachment #6 as a reference.", frame };
    await expect(editScreenRefinement(modelConfig, gpt, input, signal, run, async () => undefined)).rejects.toThrow("图片编号");
    expect(
        await editScreenRefinement(modelConfig, gpt, input, signal, run, async (request, mode) => {
            expect(request.operationId).toBe("saved-edit");
            expect(mode).toBe("image");
            return { images: [{ ...output, dataUrl: "" }] };
        }),
    ).toEqual(output);
    expect(requests).toHaveLength(0);
});

test("filters out models that cannot accept the largest edit image and catches changed limits before submission", async () => {
    const modelConfig = { ...config, channels: [text, gptImageChannelWithReferenceLimit(4)] };
    const sizeLimit = imageProfile.references.maxImageBytes;
    expect(pickScreenRefinementModels(modelConfig, frame, 4, sizeLimit).imageModels).toEqual([gpt]);
    expect(pickScreenRefinementModels(modelConfig, frame, 4, sizeLimit + 1).imageModels).toEqual([]);
    const { requests, run } = backendFixture({ images: [image("refined")] });
    const input = { ...review, referenceMode: "multi" as const, subject: { ...review.subject, bytes: sizeLimit + 1 }, operationId: "edit-operation", editPrompt: assessment.editPrompt, frame };
    await expect(editScreenRefinement(modelConfig, gpt, input, new AbortController().signal, run, async () => undefined)).rejects.toMatchObject({ capability: "image", message: expect.stringContaining("文件大小") });
    expect(requests).toHaveLength(0);
});

test("recovers the matching existing edit when model configuration changed before resuming", async () => {
    const input = { projectId: review.projectId, operationId: "edit-operation", current: review.previous, editPrompt: "Brighten the walnut.", frame };
    const signal = new AbortController().signal;
    const existing = { id: "existing", projectId: input.projectId, clientOperationId: input.operationId, type: "canvas_image", status: "running" } as GenerationTask;
    const originalAdapter = apiClient.defaults.adapter;
    let lookups = 0;
    apiClient.defaults.adapter = async (request) => {
        expect(request.method).toBe("get");
        expect(request.url).toBe("/tasks");
        expect(request.params).toEqual({ pageSize: 1, projectId: input.projectId, clientOperationId: input.operationId });
        lookups++;
        const task = lookups === 1 ? { ...existing, id: "unrelated", clientOperationId: undefined } : existing;
        return { config: request, status: 200, statusText: "", headers: {}, data: { code: 0, data: [task] } };
    };
    const result = image("existing-result");
    const wait = spyOn(taskCenter, "waitForGenerationTask").mockResolvedValue({ ...existing, status: "succeeded", resultJson: JSON.stringify({ images: [result] }) });
    const unused = backendFixture({});
    try {
        await expect(editScreenRefinement({ ...config, channels: [text] }, gpt, input, signal, unused.run)).rejects.toBeInstanceOf(ScreenRefinementModelUnavailableError);
        expect(wait).not.toHaveBeenCalled();
        expect(await editScreenRefinement({ ...config, channels: [text] }, gpt, input, signal, unused.run)).toEqual(result);
        expect(unused.requests).toEqual([]);
        expect(lookups).toBe(2);
        expect(wait).toHaveBeenCalledWith(existing.id, { signal, initialTask: existing });
    } finally {
        apiClient.defaults.adapter = originalAdapter;
        wait.mockRestore();
    }
});

test("looks up a legacy edit without submitting and restores media on its original task", async () => {
    const input = { projectId: review.projectId, operationId: "legacy-edit" };
    const signal = new AbortController().signal;
    const failed = { id: "paid-task", projectId: input.projectId, clientOperationId: input.operationId, type: "canvas_image", status: "failed", canRecoverMedia: true } as GenerationTask;
    const queued = { ...failed, status: "queued" } as GenerationTask;
    const result = image("legacy-recovered-result");
    const originalAdapter = apiClient.defaults.adapter;
    let tasks: GenerationTask[] = [];
    apiClient.defaults.adapter = async (request) => {
        expect(request.method).toBe("get");
        expect(request.url).toBe("/tasks");
        expect(request.params).toEqual({ pageSize: 1, projectId: input.projectId, clientOperationId: input.operationId });
        return { config: request, status: 200, statusText: "", headers: {}, data: { code: 0, data: tasks } };
    };
    const recover = spyOn(taskCenter, "recoverGenerationTaskMedia").mockResolvedValue(queued);
    const wait = spyOn(taskCenter, "waitForGenerationTask")
        .mockRejectedValueOnce(new taskCenter.GenerationTaskTerminalError("资源保存失败", failed))
        .mockResolvedValueOnce({ ...queued, status: "succeeded", resultJson: JSON.stringify({ images: [result] }) });
    try {
        expect(await recoverScreenRefinementEdit(input, signal)).toBeUndefined();
        expect(wait).not.toHaveBeenCalled();
        tasks = [failed];
        expect(await recoverScreenRefinementEdit(input, signal)).toEqual(result);
        expect(recover).toHaveBeenCalledTimes(1);
        expect(recover).toHaveBeenCalledWith(failed.id);
        expect(wait.mock.calls).toEqual([
            [failed.id, { signal, initialTask: failed }],
            [failed.id, { signal, initialTask: queued }],
        ]);
    } finally {
        apiClient.defaults.adapter = originalAdapter;
        recover.mockRestore();
        wait.mockRestore();
    }
});

test("recovers a review only on operation fingerprint conflict and leaves transport errors retryable", async () => {
    const signal = new AbortController().signal;
    let recoveryCount = 0;
    const recover = async () => {
        recoveryCount++;
        return { text: JSON.stringify(assessment) };
    };
    const conflict = async () => {
        throw new ApiError("changed replay fingerprint", { status: 409 });
    };
    expect(await assessScreenRefinement(config, six, review, signal, conflict, recover)).toEqual(assessment);
    const failedNetwork = new Error("network unavailable");
    await expect(
        assessScreenRefinement(
            config,
            six,
            review,
            signal,
            async () => {
                throw failedNetwork;
            },
            recover,
        ),
    ).rejects.toBe(failedNetwork);
    expect(recoveryCount).toBe(1);
});

test("recovers an existing manual edit whose prompt exceeds the current model limit", async () => {
    const input = { ...review, operationId: "saved-manual-edit", editPrompt: assessment.editPrompt, manual: true as const };
    const signal = new AbortController().signal;
    const output = image("existing-manual-result");
    const limitError = new GenerationPromptLimitError("提示词超过模型上限");
    const submit = async () => {
        throw limitError;
    };
    await expect(editScreenRefinement(config, gpt, input, signal, submit, async () => undefined)).rejects.toBe(limitError);
    const result = await editScreenRefinement(config, gpt, input, signal, submit, async (request, mode) => {
        expect(request.operationId).toBe(input.operationId);
        expect(mode).toBe("image");
        return { images: [{ ...output, dataUrl: "" }] };
    });
    expect(result).toEqual(output);
});

test("reports incompatible edit settings as a replaceable model error, while invalid prompts and output are terminal", async () => {
    const input = { projectId: review.projectId, operationId: "edit-operation", current: review.previous, editPrompt: "Brighten the walnut.", frame };
    const signal = new AbortController().signal;
    const { requests, run } = backendFixture({ images: [{ ...frame, dataUrl: "https://image.example/unmaterialized.png" }] });
    const recover = async () => undefined;
    await expect(editScreenRefinement(config, gpt, { ...input, frame: { width: 4000, height: 1000 } }, signal, run, recover)).rejects.toEqual(
        new ScreenRefinementModelUnavailableError("image", "精修生图模型已不可用或不支持本次画幅、参考图数量或文件大小"),
    );
    await expect(editScreenRefinement(config, gpt, { ...input, editPrompt: " " }, signal, run, recover)).rejects.toBeInstanceOf(ScreenRefinementEditError);
    expect(requests).toHaveLength(0);
    await expect(editScreenRefinement(config, gpt, input, signal, run, recover)).rejects.toBeInstanceOf(ScreenRefinementEditError);
    expect(requests).toHaveLength(1);
});

test("recovers an edit's persisted media on the same backend task without resubmitting generation", async () => {
    const input = { projectId: review.projectId, operationId: "edit-operation", current: review.previous, editPrompt: "Brighten the walnut.", frame };
    const signal = new AbortController().signal;
    const failed = { id: "paid-task", projectId: input.projectId, type: "canvas_image", status: "failed", canRecoverMedia: true } as GenerationTask;
    const queued = { ...failed, status: "queued" } as GenerationTask;
    const terminal = new taskCenter.GenerationTaskTerminalError("资源保存失败", failed);
    const recover = spyOn(taskCenter, "recoverGenerationTaskMedia").mockResolvedValue(queued);
    const result = image("recovered-result");
    const wait = spyOn(taskCenter, "waitForGenerationTask").mockResolvedValue({ ...queued, status: "succeeded", resultJson: JSON.stringify({ images: [result] }) });
    let submissions = 0;
    try {
        const output = await editScreenRefinement(config, gpt, input, signal, async () => {
            submissions++;
            throw terminal;
        });
        expect(output).toEqual(result);
        expect(submissions).toBe(1);
        expect(recover).toHaveBeenCalledTimes(1);
        expect(recover).toHaveBeenCalledWith(failed.id);
        expect(wait).toHaveBeenCalledWith(failed.id, { signal, initialTask: queued });
    } finally {
        recover.mockRestore();
        wait.mockRestore();
    }
});

test("自由精修只提交所选原图和手写指令", async () => {
    const output = { ...image("untouched"), width: 3072, height: 1728 };
    const { requests, run } = backendFixture({ images: [output] });
    const editPrompt = "增强水面反光，保留主体";
    const result = await editScreenRefinement(config, gpt, { ...review, manual: true, referenceMode: "free", current: review.previous, editPrompt }, new AbortController().signal, run, async () => undefined);
    expect(result).toEqual(output);
    expect(requests).toHaveLength(1);
    expect(requests[0].prompt).toBe(editPrompt);
    expect(requests[0].input?.referenceImages).toHaveLength(1);
    expect(requests[0].input?.referenceImages?.[0].storageKey).toBe(review.previous.storageKey);
    expect(requests[0].input?.outputMask).toBeUndefined();
    expect(requests[0].input?.controlNet).toBeUndefined();
});
