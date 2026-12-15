import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { CanvasProject } from "../src/stores/canvas/use-canvas-store";
import type { AiConfig } from "../src/stores/use-config-store";
import type { CreateTaskInput, GenerationTask } from "../src/services/api/task-center";
import { emptyScreenWorkflow, screenRefinementRoundId, type ScreenVersionSnapshot } from "../src/lib/canvas/irregular-screen-workflow";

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
    const [{ useCanvasStore }, sync, { http, ApiError }, configModule, domain, model, capabilities] = await Promise.all([
        import("../src/stores/canvas/use-canvas-store"),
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
    spyOn(useCanvasStore, "getState").mockImplementation(() => ({
        ...canvasState,
        projects: [project],
        openProject: (id) => (id === project.id ? project : undefined),
        updateProject: (id, changes) => {
            if (id === project.id) project = { ...project, ...changes };
        },
    }));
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

    function setup() {
        const channelId = "screen-channel";
        const modelKey = "0ea388c7eb854be3ba3c6f65aac6bfd3";
        const modelName = configModule.encodeChannelModel(channelId, modelKey);
        const profile = capabilities.defaultImageCapabilityConfig("liblib-image");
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
            controlImage: { storageKey: "resource:control", width: 1024, height: 1024 },
            outputMask: { storageKey: "resource:mask", width: 1024, height: 1024 },
            prompt: "A colorful landscape",
            modelSelection: { kind: "channel", channelId, modelKey },
            size: "1024x1024",
            maskMode: "color",
            controlParameters: model.screenControlParameters(settings),
            providerOptions: model.screenProviderOptions(config, modelName, settings),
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
        test("fits UV and display mask to the same pixel rectangle before task submission", async () => {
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
                for (const { working, frame, rect, padded } of [
                    { working: [2048, 1024], frame: [1024, 512], rect: [0, 0, 2048, 1024], padded: false },
                    { working: [1930, 1087], frame: [1024, 1024], rect: [0, 223, 1024, 577], padded: true },
                ]) {
                    setup();
                    draws.length = 0;
                    const inputImage = (name: string, [width, height]: number[]) => ({ storageKey: "resource:" + name, name, width, height });
                    const settings = model.screenDefaultSettings(config, config.model);
                    const input = {
                        fitScreenToFrame: true,
                        controlImage: inputImage("uv", working),
                        outputMask: inputImage("matte", working),
                        size: frame.join("x"),
                        prompt: "Repaint the screen",
                        modelSelection: node().metadata!.generationSpec!.modelSelection,
                        controlParameters: model.screenControlParameters(settings),
                        providerOptions: model.screenProviderOptions(config, config.model, settings),
                    };
                    config.size = input.size;
                    const signal = new AbortController().signal;
                    const control = { ...input.controlImage, url: "" };
                    const workingStructure = padded ? await prepareScreenWorkingStructure(control, { ...input.outputMask, url: "" }, input.size, "uv", signal) : undefined;
                    const optimizationControl = workingStructure && (await persistScreenWorkingControl(control, workingStructure, signal));
                    if (workingStructure) {
                        expect(workingStructure.geometry).toMatchObject({ width: 1024, height: 1024, hasMask: true });
                        expect(draws.filter((draw) => draw.length === 4).slice(0, 2)).toEqual([rect, rect]);
                    }
                    draws.length = 0;
                    const canvas = await saveScreenCanvas(project.id, { ...input, workingStructure });
                    await submitScreenGeneration(canvas, config);
                    const [width, height] = padded ? frame : working;
                    expect(draws).toEqual([]);
                    const submittedInput = submitted.at(-1)!.input!;
                    expect(submittedInput.referenceImages).toEqual([]);
                    expect(submittedInput.mask).toBeUndefined();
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
        test.each([true, false])("submits the F.1 text-to-image preset with mask available = %s", async (hasMask) => {
            const cost = config.channels[0].modelCosts![0];
            const loraId = "cb8ffe3f3fd54832bbd01885520b23d0";
            cost.defaultOptions = { family: "f1", textToImageTemplateUuid: "6f7c4652458d4802969f8d089cf5b91f", sampler: 1, cfgScale: 3.5, steps: 25 };
            const image = cost.capabilityConfig!.image!;
            image.controlNet = {
                supported: true,
                baseModel: "f1",
                maxUnits: 2,
                preprocessors: ["canny", "inpaint_global_harmonious"],
                models: ["13c1e1b96ba64f9cbb2b54f89b5fe873", "31df01fc271d484ca4d496179d69a665"],
            };
            image.lora = { supported: true, baseModel: "f1", maxNetworks: 5, models: [{ id: loraId, name: "裸眼 3D", baseModel: "f1", defaultWeight: 0.8, triggerWords: ["Naked eye 3D advertising screen"] }] };
            config.size = "1280x720";
            const settings = { ...model.screenDefaultSettings(config, config.model), seed: 20261022 };
            const controls = model.screenStructureControls(config, config.model, settings, hasMask);
            if ("error" in controls) throw new Error(controls.error);
            const template = domain.buildIrregularScreenTemplate({
                controlImage: { storageKey: "resource:full-uv", width: 1280, height: 720 },
                outputMask: hasMask ? { storageKey: "resource:display-mask", width: 1280, height: 720 } : undefined,
                controlParameters: controls.primary,
                secondaryControlParameters: controls.secondary,
                size: config.size,
                prompt: "Two carved dancers on the stage",
                modelSelection: node().metadata!.generationSpec!.modelSelection,
                providerOptions: model.screenProviderOptions(config, config.model, settings),
                existingProject: project,
            });
            project = { ...project, ...template };
            await submitScreenGeneration(project, config);

            const request = submitted[0].input!;
            expect(request.referenceImages).toEqual([]);
            expect(request.mask).toBeUndefined();
            expect(request.controlNet).toHaveLength(hasMask ? 2 : 1);
            if (hasMask) {
                expect(request.controlNet![0]).toMatchObject({
                    image: { storageKey: "resource:full-uv" },
                    mask: { storageKey: "resource:display-mask" },
                    parameters: { preprocessor: "inpaint_global_harmonious", strength: 0.9, start: 0, end: 0.9, pixelPerfect: false },
                });
                expect(request.outputMask?.image.storageKey).toBe("resource:display-mask");
            } else {
                expect(request.outputMask).toBeUndefined();
            }
            expect(request.controlNet!.at(-1)).toMatchObject({
                image: { storageKey: "resource:full-uv" },
                parameters: { preprocessor: "canny", strength: 0.65, start: 0, end: 0.55, pixelPerfect: true, canny: { resolution: 512, lowThreshold: 100, highThreshold: 200 } },
            });
            expect(request.controlNet!.at(-1)?.mask).toBeUndefined();
            expect(request.config).toMatchObject({ size: "1280x720" });
            expect(request.metadata).toMatchObject({ providerOptions: { "liblib-image": { templateUuid: "6f7c4652458d4802969f8d089cf5b91f", additionalNetwork: [{ modelId: loraId, weight: 0.8 }], steps: 25, sampler: 1, cfgScale: 3.5, seed: 20261022 } } });
        });

        test("keeps UV available for editing and submits a text-only request to an ordinary model", async () => {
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
                    standardImageModel: true,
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
            expect(input.referenceImages).toEqual([]);
            expect(input.outputMask).toBeUndefined();
            expect(input.mask).toBeUndefined();
            expect(input.controlNet).toBeUndefined();
        });

        test("submits square output with a wide ControlNet Inpaint mask", async () => {
            const controls = config.channels[0].modelCosts![0].capabilityConfig!.image!.controlNet!;
            controls.preprocessors = ["canny", "inpaint_global_harmonious", "inpaint_only", "inpaint_only+lama"];
            controls.models = ["b6806516962f4e1599a93ac4483c3d23", "a311363995dd4f2fa42ee3fc9582d920"];
            const settings = model.screenDefaultSettings(config, config.model);
            const template = domain.buildIrregularScreenTemplate({
                controlImage: { storageKey: "resource:control", width: 1280, height: 720 },
                outputMask: { storageKey: "resource:mask", width: 1280, height: 720 },
                prompt: "A colorful landscape",
                size: "1024x1024",
                controlParameters: model.screenControlParameters(settings),
                modelSelection: node().metadata!.generationSpec!.modelSelection,
                providerOptions: model.screenProviderOptions(config, config.model, settings),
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

        test("does not dispatch persisted content, subject, or top-level mask from a legacy canvas", async () => {
            const legacy = node().metadata!.generationSpec!;
            const scene = project.creationScene!;
            const uv = project.nodes.find((item) => item.id === scene.nodeIds.controlImage)!;
            const subject = { ...uv, id: "legacy-subject", metadata: { ...uv.metadata, storageKey: "resource:legacy-subject" } };
            const content = { ...uv, id: "legacy-content", metadata: { ...uv.metadata, storageKey: "resource:legacy-content" } };
            project.nodes.push(subject, content);
            scene.nodeIds.subjectReference = subject.id;
            scene.nodeIds.contentReference = content.id;
            project.connections.push({ id: "old-subject", fromNodeId: subject.id, toNodeId: nodeId }, { id: "old-content", fromNodeId: content.id, toNodeId: nodeId });
            legacy.referenceBindings.push(
                { id: "screen-content-reference", nodeId: content.id, mediaType: "image", role: "reference", order: 2, resolution: "latest" },
                { id: "screen-subject", nodeId: subject.id, mediaType: "image", role: "control-image", order: 3, resolution: "latest" },
                { id: "screen-inpaint-mask", nodeId: scene.nodeIds.outputMask, mediaType: "image", role: "mask", order: 4, resolution: "latest" },
            );
            legacy.options.controlNet!.push({ ...legacy.options.controlNet![0], id: "screen-subject-unit", imageBindingId: "screen-subject" });
            const options = node().metadata!.providerOptions!["liblib-image"];
            options.templateUuid = "9c7d531dc75f476aa833b3d452b8f7ad";
            options.inpaintMaskMode = "luminance";

            await submitScreenGeneration(project, config);

            const input = submitted[0].input!;
            expect(input.referenceImages).toEqual([]);
            expect(input.mask).toBeUndefined();
            expect(input.controlNet).toHaveLength(1);
            expect(input.controlNet![0].image.storageKey).toBe("resource:control");
            expect(input.outputMask?.image.storageKey).toBe("resource:mask");
            expect(input.metadata).toMatchObject({ providerOptions: { "liblib-image": { templateUuid: "e10adc3949ba59abbe56e057f20f883e" } } });
            expect((input.metadata as { providerOptions: Record<string, Record<string, unknown>> }).providerOptions["liblib-image"]).not.toHaveProperty("inpaintMaskMode");
            expect(project.nodes).toEqual(expect.arrayContaining([subject, content]));
        });

        test("ignores canvas input edges and prompt mentions", async () => {
            const extra = { ...project.nodes[0], id: "extra-content", metadata: { ...project.nodes[0].metadata, storageKey: "resource:extra" } };
            project.nodes.push(extra);
            project.connections.push({ id: "extra-connection", fromNodeId: extra.id, toNodeId: nodeId });
            const prompt = "A wooden landscape @图片1";
            node().metadata!.generationSpec!.prompt = prompt;

            await submitScreenGeneration(project, config);

            expect(submitted[0].prompt).toBe(prompt);
            expect(submitted[0].input!.referenceImages).toEqual([]);
            expect(JSON.stringify(submitted[0])).not.toContain("resource:extra");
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
                    providerOptions: model.screenProviderOptions(config, config.model, settings),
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

        test("projects executed parameters onto the version while keeping the submitted negative prompt and editable draft", async () => {
            const { buildGenerationTaskNodeResult } = await import("../src/lib/canvas/canvas-generation-task-sync");
            const draft = { ...emptyScreenWorkflow().drafts.main, advanced: { ...model.screenDefaultSettings(config, config.model), negativePrompt: "避免模糊" } };
            const original = { draft, prompt: "clock", negativePrompt: "Avoid blur.", loras: [], modelLabel: "Liblib", createdAt: "2026-01-01" };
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
        test("regeneration keeps the previous result clear of a refinement already added to the canvas and drops its persistence stamp", async () => {
            const { ensureScreenCanvasResult } = await import("../src/pages/screen-creation/screen-canvas-handoff");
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
            const base = { width: 1024, height: 1024, storageKey: "resource:previous-result" };
            const image = { ...base, storageKey: "resource:refinement" };
            project.creationScene!.workflow = {
                ...emptyScreenWorkflow(),
                refinements: { "previous-task": { base, imageModel: "image", textModel: "text", status: "complete", rounds: [{ round: 1, outcome: "accepted", image, editPrompt: "Details" }] } },
            };
            const refinement = ensureScreenCanvasResult(project.id, { id: screenRefinementRoundId("previous-task", 1), refinementBaseId: "previous-task", url: "", storageKey: image.storageKey });
            const initialPosition = { ...refinement.position };

            await submitScreenGeneration(project, config, undefined, newSnapshot);

            const retained = saved[0].nodes.find((item) => item.id !== nodeId && item.metadata?.taskId === "previous-task");
            expect(retained).toBeDefined();
            expect(saved[0].nodes.find((item) => item.id === refinement.id)).toMatchObject({ position: initialPosition, metadata: { storageKey: image.storageKey } });
            expect(retained!.position.x >= initialPosition.x + refinement.width || retained!.position.y >= initialPosition.y + refinement.height).toBe(true);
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
