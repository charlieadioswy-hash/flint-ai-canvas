import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { CanvasProject } from "../src/stores/canvas/use-canvas-store";
import type { AiConfig } from "../src/stores/use-config-store";
import type { CreateTaskInput, GenerationTask } from "../src/services/api/task-center";
import { emptyScreenWorkflow, type ScreenVersionSnapshot } from "../src/lib/canvas/irregular-screen-workflow";

// Module and store spies stay in a child process, including when the whole suite runs.
if (process.env.IRREGULAR_SCREEN_GENERATION_TEST_CHILD !== "1") {
    test("irregular screen generation preserves submission and recovery contracts", async () => {
        const child = Bun.spawn([process.execPath, "test", import.meta.path], {
            cwd: new URL("..", import.meta.url).pathname,
            env: { ...process.env, IRREGULAR_SCREEN_GENERATION_TEST_CHILD: "1" },
            stdout: "pipe",
            stderr: "pipe",
        });
        const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
        expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
    }, 30_000);
} else {
    const [{ useCanvasStore }, { useAssetStore }, sync, { http, ApiError }, configModule, domain, model, capabilities] = await Promise.all([
        import("../src/stores/canvas/use-canvas-store"),
        import("../src/stores/use-asset-store"),
        import("../src/services/user-data-sync"),
        import("../src/services/api/request"),
        import("../src/stores/use-config-store"),
        import("../src/lib/canvas/irregular-screen-domain"),
        import("../src/lib/canvas/irregular-screen-model"),
        import("../src/lib/model-capabilities"),
    ]);
    const localValues = new Map<string, string>();
    Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: Object.assign(new EventTarget(), {
            localStorage: { getItem: (key: string) => localValues.get(key) ?? null, setItem: (key: string, value: string) => localValues.set(key, value), removeItem: (key: string) => localValues.delete(key) },
            location: { pathname: "/screen-creation" },
        }),
    });

    let project: CanvasProject;
    let config: AiConfig;
    let nodeId: string;
    let submitted: CreateTaskInput[];
    let saved: CanvasProject[];
    let postError: Error | undefined;
    let saveErrorAt: number | undefined;
    let polledTask: GenerationTask;
    const canvasState = useCanvasStore.getState();
    const assetState = useAssetStore.getState();
    spyOn(useCanvasStore, "getState").mockImplementation(() => ({
        ...canvasState,
        projects: [project],
        openProject: (id) => (id === project.id ? project : undefined),
        updateProject: (id, changes) => {
            if (id === project.id) project = { ...project, ...changes };
        },
    }));
    spyOn(useAssetStore, "getState").mockImplementation(() => ({ ...assetState, assets: [] }));
    spyOn(sync, "saveRemoteUserDataNow").mockImplementation(async () => {
        saved.push(structuredClone(project));
        if (saved.length === saveErrorAt) throw new Error("canvas save failed");
    });
    spyOn(http, "post").mockImplementation(async (url, input) => {
        if (url !== "/tasks") throw new Error(`Unexpected POST ${url}`);
        submitted.push(structuredClone(input as CreateTaskInput));
        if (postError) throw postError;
        const metadata = submitted.at(-1)!.input!.metadata as { clientOperationId: string; nodeId: string };
        return { ...task("queued"), clientOperationId: metadata.clientOperationId, clientContext: { nodeId: metadata.nodeId } } as never;
    });
    spyOn(http, "get").mockImplementation(async (url) => {
        if (url !== "/tasks/screen-task") throw new Error(`Unexpected GET ${url}`);
        return polledTask as never;
    });
    const { saveScreenCanvas, submitScreenGeneration, recoverScreenGeneration, prepareScreenWorkingStructure, persistScreenWorkingControl } = await import("../src/services/irregular-screen-generation");

    function task(status: GenerationTask["status"]): GenerationTask {
        return { id: "screen-task", projectId: "screen-canvas", type: "canvas_image", status, stage: status, prompt: "A colorful landscape", attempts: 1, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
    }

    function setup(contentReference = false, inpaint = false) {
        const channelId = "screen-channel";
        const modelKey = "0ea388c7eb854be3ba3c6f65aac6bfd3";
        const modelName = configModule.encodeChannelModel(channelId, modelKey);
        const profile = capabilities.defaultImageCapabilityConfig("liblib-image");
        profile.references.maskSupported = inpaint;
        const channel = configModule.createModelChannel({
            id: channelId,
            name: "Screen",
            scope: "system",
            apiKey: "system",
            baseUrl: "https://provider.example",
            interfaceType: "liblib-image",
            models: [modelKey],
            modelCosts: [
                {
                    model: modelKey,
                    protocol: "liblib-image",
                    capability: "image",
                    available: true,
                    billingMode: "fixed_request",
                    unitPriceMicrocredits: 1,
                    defaultOptions: { family: "sd", controlNetModel: "b6806516962f4e1599a93ac4483c3d23", textToImageTemplateUuid: "e10adc3949ba59abbe56e057f20f883e", imageToImageTemplateUuid: "9c7d531dc75f476aa833b3d452b8f7ad" },
                    capabilityConfig: { version: 1, image: { ...profile, controlNet: { supported: true, maxUnits: 1, preprocessors: ["canny"], models: ["b6806516962f4e1599a93ac4483c3d23"] } } },
                },
            ],
        });
        config = { ...configModule.defaultConfig, channels: [channel], model: modelName, imageModel: modelName, size: "1024x1024", count: "1" };
        const settings = model.screenDefaultSettings(config, modelName);
        const template = domain.buildIrregularScreenTemplate({
            generationMode: contentReference ? "img2img" : "text2img",
            controlImage: { storageKey: "resource:control", width: 1024, height: 1024 },
            outputMask: { storageKey: "resource:mask", width: 1024, height: 1024 },
            contentReference: contentReference ? { storageKey: "resource:content", width: 1024, height: 1024 } : undefined,
            inpaint,
            prompt: "A colorful landscape",
            modelSelection: { kind: "channel", channelId, modelKey },
            size: "1024x1024",
            maskMode: "color",
            controlParameters: model.screenControlParameters(settings),
            providerOptions: {
                "liblib-image": {
                    ...model.screenProviderOptions(config, modelName, settings, contentReference ? "img2img" : "text2img", inpaint)["liblib-image"],
                },
            },
        });
        nodeId = template.generationNodeId;
        project = { id: "screen-canvas", title: "Screen", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", ...template };
    }

    function node() {
        return project.nodes.find((item) => item.id === nodeId)!;
    }
    function assertRetryable() {
        expect(node().metadata?.status).toBe("error");
        expect(node().metadata?.taskId).toBeUndefined();
        expect(node().metadata?.taskClientOperationId).toBeUndefined();
        expect(node().metadata?.taskStage).toBeUndefined();
    }

    beforeEach(() => {
        submitted = [];
        saved = [];
        postError = undefined;
        saveErrorAt = undefined;
        polledTask = task("queued");
        setup();
    });

    describe("real generation preparation", () => {
        test("fits the original inpaint image to the same pixel rectangle as the UV and output mask before task submission", async () => {
            const [resources, storage, assets] = await Promise.all([import("../src/services/api/resources"), import("../src/services/image-storage"), import("../src/services/project-asset-sync")]);
            const draws: number[][] = [];
            const raster = {
                getContext: () => ({
                    drawImage: (_: unknown, ...rect: number[]) => draws.push(rect),
                    fillRect() {},
                    getImageData: (_x: number, _y: number, width: number, height: number) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }),
                    putImageData() {},
                }),
                toBlob: (done: (value: Blob) => void) => done(new Blob(["working image"])),
            };
            Object.defineProperty(globalThis, "document", { configurable: true, value: { createElement: () => ({ ...raster }) } });
            Object.defineProperty(globalThis, "createImageBitmap", { configurable: true, value: async () => ({ width: 1024, height: 1024, close() {} }) });
            const read = spyOn(storage, "getImageBlob").mockResolvedValue(new Blob(["original"]));
            const upload = spyOn(resources, "uploadResourceFile").mockImplementation(async (blob, _kind, meta) => ({ id: meta!.fileName!, size: blob.size }) as Awaited<ReturnType<typeof resources.uploadResourceFile>>);
            const asset = spyOn(assets, "ensureCanvasNodeAsset").mockImplementation(async ({ node }) => ({ assetId: "asset-" + node.id, created: true, linkedToProject: false, syncPending: false }));
            try {
                for (const { original, working, frame, rect, padded } of [
                    { original: [4608, 2304], working: [2048, 1024], frame: [1024, 512], rect: [0, 0, 2048, 1024], padded: false },
                    { original: [5983, 3368], working: [1930, 1087], frame: [1024, 1024], rect: [0, 223, 1024, 577], padded: true },
                ]) {
                    setup(true, true);
                    draws.length = 0;
                    const inputImage = (name: string, [width, height]: number[]) => ({ storageKey: "resource:" + name, name, width, height });
                    const contentReference = inputImage("base", original);
                    const settings = model.screenDefaultSettings(config, config.model, "img2img");
                    const input = {
                        fitScreenToFrame: true,
                        originalUVSize: { width: original[0], height: original[1] },
                        generationMode: "img2img" as const,
                        inpaint: true,
                        controlImage: inputImage("uv", working),
                        outputMask: inputImage("matte", working),
                        contentReference,
                        size: frame.join("x"),
                        prompt: "Repaint the screen",
                        modelSelection: node().metadata!.generationSpec!.modelSelection,
                        controlParameters: model.screenControlParameters(settings),
                        providerOptions: model.screenProviderOptions(config, config.model, settings, "img2img", true),
                    };
                    await expect(saveScreenCanvas(project.id, { ...input, contentReference: { ...contentReference, height: contentReference.height - 1 } })).rejects.toThrow("像素尺寸一致");
                    config.size = input.size;
                    const signal = new AbortController().signal;
                    const control = { ...input.controlImage, url: "" };
                    const workingStructure = padded ? await prepareScreenWorkingStructure(control, { ...input.outputMask, url: "" }, input.size, "uv", signal) : undefined;
                    const optimizationControl = workingStructure && (await persistScreenWorkingControl(control, workingStructure, signal));
                    if (workingStructure) {
                        expect(workingStructure.geometry).toMatchObject({ width: 1024, height: 1024, hasMask: true });
                        expect(draws.slice(0, 2)).toEqual([rect, rect]);
                    }
                    draws.length = 0;
                    const canvas = await saveScreenCanvas(project.id, { ...input, workingStructure });
                    await submitScreenGeneration(canvas, config);
                    const [width, height] = padded ? frame : working;
                    expect(draws).toEqual([rect]);
                    const submittedInput = submitted.at(-1)!.input!;
                    expect(submittedInput.referenceImages).toMatchObject([{ storageKey: "resource:base-工作图.png", width, height }]);
                    expect(submittedInput.mask).toMatchObject({ width, height });
                    expect(submittedInput.outputMask!.image).toMatchObject({ width, height });
                    expect(submittedInput.controlNet![0].image).toMatchObject({ width, height });
                    if (optimizationControl && workingStructure) {
                        expect(submittedInput.controlNet![0].image.storageKey).toBe(optimizationControl.storageKey);
                        const uvUploads = upload.mock.calls.filter(([, , meta]) => meta?.fileName === "uv-工作图.png");
                        expect(uvUploads).toHaveLength(2);
                        expect(uvUploads[0][0]).toBe(workingStructure.controlBlob!);
                        expect(uvUploads[1][0]).toBe(uvUploads[0][0]);
                        expect(uvUploads[1][2]?.idempotencyKey).toBe(uvUploads[0][2]?.idempotencyKey);
                    }
                }
            } finally {
                read.mockRestore();
                upload.mockRestore();
                asset.mockRestore();
                Reflect.deleteProperty(globalThis, "document");
                Reflect.deleteProperty(globalThis, "createImageBitmap");
            }
        });
        test("binds a portrait subject as a second control, preserves the UV when replacing or removing the subject", async () => {
            const profile = config.channels[0].modelCosts![0].capabilityConfig!.image!.controlNet!;
            profile.maxUnits = 2;
            profile.preprocessors.push("ip-adapter_clip_sdxl_plus_vith");
            profile.models!.push("38ee73f1d45c11ee9b5e00163e365853");
            const settings = model.screenDefaultSettings(config, config.model);
            const controls = model.screenSubjectControls(config, config.model, settings);
            if ("error" in controls) throw new Error(controls.error);
            const input = {
                generationMode: "text2img" as const,
                controlImage: { storageKey: "resource:uv", width: 1024, height: 576 },
                outputMask: { storageKey: "resource:area", width: 1024, height: 576 },
                subjectReference: { image: { storageKey: "resource:sculpture", width: 268, height: 304 }, parameters: controls.subject },
                controlParameters: controls.structure,
                size: "1024x576",
                prompt: "A sculpture on the platform",
                modelSelection: node().metadata!.generationSpec!.modelSelection,
                providerOptions: model.screenProviderOptions(config, config.model, settings, "text2img"),
            };
            const template = domain.buildIrregularScreenTemplate({ ...input, existingProject: project });
            expect(domain.isIrregularScreenScene(template.creationScene)).toBe(true);
            const replacement = { ...input.subjectReference, image: { ...input.subjectReference.image, storageKey: "resource:horse" } };
            const next = domain.buildIrregularScreenTemplate({ ...input, subjectReference: replacement, existingProject: template });
            expect(next.creationScene.nodeIds).toEqual(template.creationScene.nodeIds);
            project = { ...project, ...next };
            config.size = input.size;
            await submitScreenGeneration(project, config);
            expect(submitted[0].input!.controlNet).toMatchObject([
                { image: { storageKey: "resource:uv" }, parameters: { preprocessor: "canny" } },
                { image: { storageKey: "resource:horse", width: 268, height: 304 }, parameters: { preprocessor: "ip-adapter_clip_sdxl_plus_vith", resizeMode: "fill" } },
            ]);
            expect(submitted[0].input!.referenceImages).toEqual([]);
            expect(submitted[0].input!.outputMask).toMatchObject({ image: { storageKey: "resource:area" } });
            const removed = domain.buildIrregularScreenTemplate({ ...input, subjectReference: undefined, existingProject: next });
            expect(removed.creationScene.nodeIds.subjectReference).toBeUndefined();
            expect(removed.connections).toHaveLength(2);
            expect(removed.nodes.find((n) => n.id === removed.generationNodeId)?.metadata?.generationSpec?.options.controlNet).toHaveLength(1);
        });
        test("submits ordinary UV, subject and content references in order and keeps the output mask separate", async () => {
            const channel = config.channels[0];
            channel.interfaceType = "gemini-image";
            const modelCost = channel.modelCosts![0];
            modelCost.protocol = "gemini-image";
            modelCost.defaultOptions = {};
            modelCost.capabilityConfig = { version: 1, image: capabilities.defaultImageCapabilityConfig("gemini-image") };
            config.size = "16:9";
            const template = domain.buildIrregularScreenTemplate({
                generationMode: "img2img",
                standardReferences: true,
                controlImage: { storageKey: "resource:uv", width: 1024, height: 576 },
                outputMask: { storageKey: "resource:area", width: 1024, height: 576 },
                standardSubject: { storageKey: "resource:subject", width: 268, height: 304 },
                contentReference: { storageKey: "resource:base", width: 1024, height: 576 },
                prompt: "A sculpture on the platform",
                modelSelection: node().metadata!.generationSpec!.modelSelection,
                size: "1024x576",
                modelSize: "16:9",
                existingProject: project,
            });
            project = { ...project, ...template };
            expect(domain.irregularScreenGenerationMode(node().metadata!.generationSpec!)).toEqual({ generationMode: "img2img", inpaint: false });

            project.connections = [...template.connections].reverse();
            await expect(submitScreenGeneration(project, config)).rejects.toThrow("参考图或顺序已更改");
            expect(submitted).toHaveLength(0);
            expect(saved).toHaveLength(0);

            project.connections = template.connections;
            await submitScreenGeneration(project, config);
            const input = submitted[0].input!;
            expect(input.config).toMatchObject({ interfaceType: "gemini-image", size: "16:9" });
            expect(input.referenceImages?.map((image) => image.storageKey)).toEqual(["resource:uv", "resource:subject", "resource:base"]);
            expect(input.outputMask).toMatchObject({ image: { storageKey: "resource:area" }, mode: "luminance" });
            expect(input.mask).toBeUndefined();
            expect(input.controlNet).toBeUndefined();
            expect(input.metadata?.providerOptions).toBeUndefined();
        });

        test("saves and submits the UV as a standard reference without a repaint or output mask", async () => {
            const channel = config.channels[0];
            channel.interfaceType = "openai-image";
            const modelCost = channel.modelCosts![0];
            modelCost.protocol = "openai-image";
            modelCost.defaultOptions = {};
            modelCost.capabilityConfig = { version: 1, image: capabilities.defaultImageCapabilityConfig("openai-image") };
            config.size = "1536x1024";
            const assets = await import("../src/services/project-asset-sync");
            const asset = spyOn(assets, "ensureCanvasNodeAsset").mockImplementation(async ({ node }) => ({ assetId: "asset-" + node.id, created: true, linkedToProject: false, syncPending: false }));
            try {
                const prepared = await saveScreenCanvas(project.id, {
                    fitScreenToFrame: true,
                    generationMode: "text2img",
                    standardReferences: true,
                    controlImage: { storageKey: "resource:uv", width: 1536, height: 1024 },
                    prompt: "Follow the UV layout",
                    modelSelection: node().metadata!.generationSpec!.modelSelection,
                    size: config.size,
                });
                expect(asset).toHaveBeenCalledTimes(1);
                await submitScreenGeneration(prepared, config);
            } finally {
                asset.mockRestore();
            }

            const input = submitted[0].input!;
            expect(input.config).toMatchObject({ interfaceType: "openai-image", size: "1536x1024" });
            expect(input.referenceImages?.map((image) => image.storageKey)).toEqual(["resource:uv"]);
            expect(input.outputMask).toBeUndefined();
            expect(input.mask).toBeUndefined();
            expect(input.controlNet).toBeUndefined();
        });

        test("submits square output with a wide ControlNet Inpaint mask", async () => {
            const controls = config.channels[0].modelCosts![0].capabilityConfig!.image!.controlNet!;
            controls.preprocessors = ["canny", "inpaint_global_harmonious", "inpaint_only", "inpaint_only+lama"];
            controls.models = ["b6806516962f4e1599a93ac4483c3d23", "a311363995dd4f2fa42ee3fc9582d920"];
            const settings = model.screenDefaultSettings(config, config.model, "text2img");
            const template = domain.buildIrregularScreenTemplate({
                generationMode: "text2img",
                controlImage: { storageKey: "resource:control", width: 1280, height: 720 },
                outputMask: { storageKey: "resource:mask", width: 1280, height: 720 },
                prompt: "A colorful landscape",
                size: "1024x1024",
                controlParameters: model.screenControlParameters(settings),
                modelSelection: node().metadata!.generationSpec!.modelSelection,
                providerOptions: model.screenProviderOptions(config, config.model, settings, "text2img"),
                existingProject: project,
            });
            project = { ...project, ...template };
            nodeId = template.generationNodeId;

            await submitScreenGeneration(project, config);

            const input = submitted[0].input!;
            expect(input.config).toMatchObject({ size: "1024x1024" });
            expect(input.referenceImages).toEqual([]);
            expect(input.mask).toBeUndefined();
            expect(input.controlNet).toMatchObject([
                {
                    image: { storageKey: "resource:control", width: 1280, height: 720 },
                    mask: { storageKey: "resource:mask", width: 1280, height: 720 },
                    parameters: {
                        controlType: "inpaint",
                        preprocessor: "inpaint_global_harmonious",
                        model: "a311363995dd4f2fa42ee3fc9582d920",
                        strength: 1,
                        start: 0,
                        end: 1,
                        pixelPerfect: false,
                        processorParameters: {},
                    },
                },
            ]);
            expect(input.controlNet![0].parameters).not.toHaveProperty("canny");
            expect(input.outputMask).toMatchObject({ image: { storageKey: "resource:mask" }, mode: "luminance", resizeMode: "stretch" });
        });

        for (const withContent of [false, true])
            test(`keeps control/mask separate and chooses ${withContent ? "img2img" : "txt2img"} defaults`, async () => {
                setup(withContent);
                await submitScreenGeneration(project, config);
                expect(submitted).toHaveLength(1);
                const input = submitted[0].input!;
                expect(input.referenceImages).toMatchObject(withContent ? [{ storageKey: "resource:content" }] : []);
                expect(input.referenceImages).toHaveLength(Number(withContent));
                expect(input.controlNet).toMatchObject([{ image: { storageKey: "resource:control" }, parameters: { model: "b6806516962f4e1599a93ac4483c3d23", preprocessor: "canny" } }]);
                expect(input.outputMask).toMatchObject({ image: { storageKey: "resource:mask" }, mode: "luminance", resizeMode: "stretch" });
                expect(input.mask).toBeUndefined();
                expect(input.metadata).toMatchObject({ nodeId, providerOptions: { "liblib-image": { family: "sd", templateUuid: withContent ? "9c7d531dc75f476aa833b3d452b8f7ad" : "e10adc3949ba59abbe56e057f20f883e" } } });
                expect(node().metadata?.taskId).toBe("screen-task");
            });

        test("submits persisted inpaint bindings as an independent top-level mask", async () => {
            setup(true, true);
            project = structuredClone(project);
            await submitScreenGeneration(project, config);
            const input = submitted[0].input!;
            expect(input.referenceImages).toMatchObject([{ storageKey: "resource:content" }]);
            expect(input.referenceImages).toHaveLength(1);
            expect(input.mask).toMatchObject({ storageKey: "resource:mask", width: 1024, height: 1024 });
            expect(input.outputMask).toMatchObject({ image: { storageKey: "resource:mask" }, mode: "luminance" });
            expect(input.controlNet).toMatchObject([{ image: { storageKey: "resource:control" }, parameters: { preprocessor: "canny" } }]);
            expect(input.metadata).toMatchObject({ providerOptions: { "liblib-image": { inpaintMaskMode: "luminance", templateUuid: "9c7d531dc75f476aa833b3d452b8f7ad" } } });
        });

        test("switching a saved mask repaint scene to text-to-image removes both image and repaint inputs", async () => {
            setup(true, true);
            const previous = JSON.parse(JSON.stringify(project)) as CanvasProject;
            const previousSpec = node().metadata!.generationSpec!;
            expect(domain.irregularScreenGenerationMode(previousSpec)).toEqual({ generationMode: "img2img", inpaint: true });
            const settings = model.screenDefaultSettings(config, config.model);
            const template = domain.buildIrregularScreenTemplate({
                generationMode: "text2img",
                controlImage: { storageKey: "resource:control", width: 1024, height: 1024 },
                outputMask: { storageKey: "resource:mask", width: 1024, height: 1024 },
                contentReference: { storageKey: "resource:stale-content", width: 1024, height: 1024 },
                inpaint: true,
                prompt: "A new landscape",
                size: "1024x1024",
                controlParameters: model.screenControlParameters(settings),
                modelSelection: previousSpec.modelSelection,
                providerOptions: model.screenProviderOptions(config, config.model, settings, "text2img", true),
                existingProject: previous,
            });
            project = { ...previous, ...template };
            await submitScreenGeneration(project, config);
            const input = submitted[0].input!;
            expect(input.referenceImages).toEqual([]);
            expect(input.mask).toBeUndefined();
            expect(input.outputMask).toMatchObject({ image: { storageKey: "resource:mask" }, mode: "luminance" });
            expect(input.metadata).toMatchObject({ providerOptions: { "liblib-image": { templateUuid: "e10adc3949ba59abbe56e057f20f883e" } } });
            expect((input.metadata as { providerOptions: Record<string, Record<string, unknown>> }).providerOptions["liblib-image"]).not.toHaveProperty("inpaintMaskMode");
            expect(domain.irregularScreenGenerationMode(node().metadata!.generationSpec!)).toEqual({ generationMode: "text2img", inpaint: false });
        });

        test("rejects a changed inpaint source size before saving or submitting", async () => {
            setup(true, true);
            const source = project.nodes.find((item) => item.id === project.creationScene!.nodeIds.contentReference)!;
            source.metadata!.naturalWidth = 512;
            await expect(submitScreenGeneration(project, config)).rejects.toThrow("相同的像素尺寸");
            expect(submitted).toHaveLength(0);
            expect(saved).toHaveLength(0);
        });

        test("rejects unexpected ordinary canvas input before persisting pending state", async () => {
            const extra = { ...project.nodes[0], id: "extra-content" };
            project.nodes.push(extra);
            project.connections.push({ id: "extra-connection", fromNodeId: extra.id, toNodeId: nodeId });
            await expect(submitScreenGeneration(project, config)).rejects.toThrow("参考图或顺序已更改");
            expect(submitted).toHaveLength(0);
            expect(saved).toHaveLength(0);
            expect(node().metadata?.status).not.toBe("loading");
        });

        for (const when of ["template", "pending"] as const) {
            test(`keeps a concurrently changed template and rejects the outdated snapshot during ${when} save`, async () => {
                const assets = await import("../src/services/project-asset-sync");
                const register = spyOn(assets, "ensureCanvasNodeAsset").mockImplementation(async ({ node }) => ({ assetId: "asset-" + node.id, created: true, linkedToProject: false, syncPending: false }));
                const settings = model.screenDefaultSettings(config, config.model);
                const input = {
                    generationMode: "text2img" as const,
                    controlImage: { storageKey: "resource:uv-a", width: 1024, height: 1024 },
                    outputMask: { storageKey: "resource:mask", width: 1024, height: 1024 },
                    size: "1024x1024",
                    prompt: "Generate a silver clock",
                    modelSelection: node().metadata!.generationSpec!.modelSelection,
                    controlParameters: model.screenControlParameters(settings),
                    providerOptions: model.screenProviderOptions(config, config.model, settings, "text2img"),
                };
                const changeDuringSave = () =>
                    spyOn(sync, "saveRemoteUserDataNow").mockImplementationOnce(async () => {
                        project = { ...project, ...domain.buildIrregularScreenTemplate({ ...input, prompt: "Generate a red truck", controlImage: { ...input.controlImage, storageKey: "resource:uv-b" }, existingProject: project }) };
                    });
                try {
                    if (when === "template") changeDuringSave();
                    const prepared = await saveScreenCanvas(project.id, input);
                    if (when === "pending") changeDuringSave();
                    const snapshot = { draft: emptyScreenWorkflow().drafts.main, prompt: input.prompt, modelLabel: "Liblib", createdAt: new Date().toISOString() };
                    await expect(submitScreenGeneration(prepared, config, undefined, snapshot)).rejects.toThrow("已在其他位置更新");
                    expect(submitted).toHaveLength(0);
                    expect(node().metadata?.generationSpec?.prompt).toBe("Generate a red truck");
                } finally {
                    register.mockRestore();
                }
            });
        }

        test("projects the executed prompt, automatic LoRA and pre-mask image onto the version while keeping its editable draft", async () => {
            const { buildGenerationTaskNodeResult } = await import("../src/lib/canvas/canvas-generation-task-sync");
            const original = { draft: emptyScreenWorkflow().drafts.main, prompt: "clock", loras: [], modelLabel: "Liblib", createdAt: "2026-01-01" };
            node().metadata = { ...node().metadata, taskId: "screen-task", screenVersionSnapshot: original };
            const effective = { prompt: "clock\nproject style\ntrigger", loras: [{ modelId: "automatic", name: "项目画风", weight: 0.8 }], rawImage: { storageKey: "resource:raw" } };
            const completed = { ...task("succeeded"), resultJson: JSON.stringify({ mode: "image", images: [{ dataUrl: "/result.png", storageKey: "resource:result", width: 1024, height: 1024 }], screenGeneration: effective }) };
            const storage = await import("../src/services/image-storage");
            const resolve = spyOn(storage, "resolveImageUrl").mockResolvedValue("/result.png");
            try {
                const updated = await buildGenerationTaskNodeResult(node(), completed);
                expect(updated.metadata?.screenVersionSnapshot).toEqual({ ...original, ...effective, executionConfirmed: true });
                expect(node().metadata?.screenVersionSnapshot).toEqual(original);
            } finally {
                resolve.mockRestore();
            }
        });
        test("submits only the main prompt even when an old draft stores a separate composition prompt", async () => {
            const draft = emptyScreenWorkflow().drafts.main;
            const legacyFields = { ...draft.fields, screen3DPrompt: "Preserve the corner occlusion.", screen3DSkillOptimized: true };
            const snapshot = { draft: { ...draft, fields: legacyFields }, prompt: "A colorful landscape", modelLabel: "Liblib", createdAt: "2026-01-01" };
            await submitScreenGeneration(project, config, undefined, snapshot);
            const input = submitted[0].input!;
            expect(input.prompt).toBe(snapshot.prompt);
            expect(input.metadata?.screen3DPrompt).toBeUndefined();
            expect(input.metadata?.screen3DSkillOptimized).toBeUndefined();
        });
        test("regeneration retains the previous result without inheriting its persistence stamp", async () => {
            const previous = node();
            const effectKeys = [`attach:previous-task:node:${nodeId}:0`];
            const oldSnapshot: ScreenVersionSnapshot = { draft: emptyScreenWorkflow().drafts.main, prompt: "old subject", modelLabel: "Previous model", createdAt: "2026-01-01T00:00:00Z" };
            const newSnapshot: ScreenVersionSnapshot = { ...oldSnapshot, prompt: "new subject", modelLabel: "New model", createdAt: "2026-01-02T00:00:00Z" };
            previous.metadata = {
                ...previous.metadata,
                status: "success",
                taskId: "previous-task",
                taskStatus: "succeeded",
                content: "/previous.png",
                storageKey: "resource:previous-result",
                assetId: "previous-asset",
                generationEffectKeys: effectKeys,
                screenVersionSnapshot: oldSnapshot,
            };

            await submitScreenGeneration(project, config, undefined, newSnapshot);

            const retained = saved[0].nodes.find((item) => item.id !== nodeId && item.metadata?.taskId === "previous-task");
            expect(retained).toBeDefined();
            expect(retained?.metadata).toMatchObject({ status: "success", content: "/previous.png", storageKey: "resource:previous-result", assetId: "previous-asset" });
            expect(retained?.metadata?.generationEffectKeys).toBeUndefined();
            expect(retained?.metadata?.screenVersionSnapshot).toEqual(oldSnapshot);
            expect(node().metadata?.screenVersionSnapshot).toMatchObject(newSnapshot);
            expect(node().metadata?.screenVersionSnapshot?.controls?.[0]).toMatchObject({ imageBindingId: "screen-control", parameters: { strength: expect.any(Number) } });
            expect(node().metadata?.screenVersionSnapshot?.draft).not.toBe(newSnapshot.draft);
            expect(previous.metadata.generationEffectKeys).toEqual(effectKeys);
            expect(node().metadata?.generationEffectKeys).toEqual(effectKeys);
            expect(node().metadata?.taskId).toBe("screen-task");
        });
    });

    describe("submission failure identity", () => {
        for (const failure of ["save", "validation", 422, 429] as const)
            test(`regeneration preserves the previous result after ${failure} rejection and retry`, async () => {
                node().metadata = {
                    ...node().metadata,
                    status: "success",
                    taskId: "previous-task",
                    taskStatus: "succeeded",
                    content: "/previous.png",
                    storageKey: "resource:previous-result",
                    assetId: "previous-asset",
                    generationEffectKeys: [`attach:previous-task:node:${nodeId}:0`],
                };
                if (failure === "save") saveErrorAt = 1;
                else if (failure === "validation") config.channels[0].modelCosts![0].capabilityConfig!.image!.controlNet!.supported = false;
                else postError = new ApiError("generation rejected", { status: failure });

                await expect(submitScreenGeneration(project, config)).rejects.toThrow();
                assertRetryable();
                expect(submitted).toHaveLength(typeof failure === "number" ? 1 : 0);

                // Reopen the saved scene, then retry: the completed image must remain
                // independently addressable while the generation node is reused.
                project = structuredClone(saved.at(-1)!);
                const previousResults = project.nodes.filter((item) => item.metadata?.taskId === "previous-task");
                expect(previousResults).toHaveLength(1);
                const previousResult = previousResults[0];
                expect(previousResult.id).not.toBe(nodeId);
                expect(previousResult.metadata).toMatchObject({ status: "success", content: "/previous.png", storageKey: "resource:previous-result", assetId: "previous-asset" });
                expect(previousResult.metadata?.generationEffectKeys).toBeUndefined();

                saveErrorAt = undefined;
                postError = undefined;
                config.channels[0].modelCosts![0].capabilityConfig!.image!.controlNet!.supported = true;
                await submitScreenGeneration(project, config);
                expect(node().metadata?.taskId).toBe("screen-task");
                expect(saved.at(-1)!.nodes.filter((item) => item.metadata?.taskId === "previous-task")).toEqual([previousResult]);
            });

        test("a save failure before dispatch restores retryable state", async () => {
            saveErrorAt = 1;
            await expect(submitScreenGeneration(project, config)).rejects.toThrow("canvas save failed");
            expect(submitted).toHaveLength(0);
            assertRetryable();
            expect(saved.at(-1)!.nodes.find((item) => item.id === nodeId)?.metadata?.status).toBe("error");
        });

        test("local provider capability validation after pending save restores retryable state", async () => {
            config.channels[0].modelCosts![0].capabilityConfig!.image!.controlNet!.supported = false;
            await expect(submitScreenGeneration(project, config)).rejects.toThrow();
            expect(submitted).toHaveLength(0);
            expect(saved).toHaveLength(2);
            assertRetryable();
        });

        test("an explicit HTTP rejection restores retryable state and allows resubmission", async () => {
            postError = new ApiError("invalid model", { status: 422, reason: "model_capability_not_supported" });
            await expect(submitScreenGeneration(project, config)).rejects.toThrow("invalid model");
            expect(submitted).toHaveLength(1);
            assertRetryable();
            postError = undefined;
            await submitScreenGeneration(project, config);
            expect(submitted).toHaveLength(2);
            expect(node().metadata?.taskId).toBe("screen-task");
        });

        test("unknown transport outcome retains operation identity and blocks duplicate dispatch", async () => {
            postError = new ApiError("connection reset", { retryable: true });
            await expect(submitScreenGeneration(project, config)).rejects.toThrow("connection reset");
            const operationId = (submitted[0].input!.metadata as { clientOperationId: string }).clientOperationId;
            expect(operationId).not.toBe("");
            expect(node().metadata).toMatchObject({ status: "loading", taskStage: "submission_unconfirmed", taskClientOperationId: operationId });
            expect(node().metadata?.taskId).toBeUndefined();
            await expect(submitScreenGeneration(project, config)).rejects.toThrow("当前任务尚未完成");
            expect(submitted).toHaveLength(1);
        });

        test("save failure after acceptance retains the accepted task identity", async () => {
            saveErrorAt = 2;
            await expect(submitScreenGeneration(project, config)).rejects.toThrow("canvas save failed");
            expect(submitted).toHaveLength(1);
            expect(node().metadata).toMatchObject({ status: "loading", taskId: "screen-task", taskStatus: "queued" });
            expect(node().metadata?.taskStage).not.toBe("submission_unconfirmed");
            await expect(submitScreenGeneration(project, config)).rejects.toThrow("当前任务尚未完成");
            expect(submitted).toHaveLength(1);
        });
    });

    test("real task polling persists failed terminal state before throwing", async () => {
        await submitScreenGeneration(project, config);
        polledTask = { ...task("failed"), error: "provider failed" };
        const updates: GenerationTask[] = [];
        await expect(recoverScreenGeneration(project.id, new AbortController().signal, (value) => updates.push(value))).rejects.toThrow("provider failed");
        expect(updates.map((value) => value.status)).toEqual(["failed"]);
        expect(node().metadata).toMatchObject({ status: "error", taskId: "screen-task", taskStatus: "failed", errorDetails: "provider failed" });
        expect(saved.at(-1)!.nodes.find((item) => item.id === nodeId)?.metadata?.status).toBe("error");
    });
}
