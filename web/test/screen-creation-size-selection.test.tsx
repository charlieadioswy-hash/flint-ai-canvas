import { afterAll, expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import type { ScreenStudioProps } from "../src/pages/screen-creation/screen-creation-types";

if (process.env.SCREEN_CREATION_SIZE_TEST_CHILD !== "1") {
    // Keep DOM globals and module spies out of the rest of the suite.
    test("异形屏制作草稿、尺寸与提交", async () => {
        const child = Bun.spawn([process.execPath, "test", import.meta.path], {
            cwd: new URL("..", import.meta.url).pathname,
            env: { ...process.env, SCREEN_CREATION_SIZE_TEST_CHILD: "1" },
            stdout: "pipe",
            stderr: "pipe",
        });
        const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
        expect(code, `${stdout}\n${stderr}`).toBe(0);
    });
} else {
    const dom = new Window({ url: "http://localhost/screen-creation" });
    Object.assign(globalThis, { window: dom, document: dom.document, HTMLAnchorElement: dom.HTMLAnchorElement, IS_REACT_ACT_ENVIRONMENT: true });
    afterAll(() => dom.happyDOM.abort());

    const [{ act }, { createRoot }, { MemoryRouter, Routes, Route, useLocation }, configModule, { defaultImageCapabilityConfig }, wizardMedia, media, quote] = await Promise.all([
        import("react"),
        import("react-dom/client"),
        import("react-router"),
        import("../src/stores/use-config-store"),
        import("../src/lib/model-capabilities"),
        import("../src/pages/screen-creation/screen-wizard-media"),
        import("../src/services/irregular-screen-media"),
        import("../src/components/canvas/use-canvas-model-quote"),
    ]);
    const { QueryClient, QueryClientProvider, notifyManager } = await import("@tanstack/react-query");
    const screenGeneration = await import("../src/services/irregular-screen-generation");
    notifyManager.setScheduler(queueMicrotask);
    const channelId = "screen-channel";
    const modelKey = "0ea388c7eb854be3ba3c6f65aac6bfd3";
    const model = configModule.encodeChannelModel(channelId, modelKey);
    const profile = defaultImageCapabilityConfig("liblib-image");
    const canny = "b6806516962f4e1599a93ac4483c3d23";
    profile.size = { ...profile.size, values: ["1280x720", "720x1280", "1024x1024"], default: "1280x720", allowCustom: false };
    profile.controlNet = { supported: true, maxUnits: 1, baseModel: "sdxl", preprocessors: ["canny"], models: [canny] };
    const channel = configModule.createModelChannel({
        id: channelId,
        name: "Screen",
        scope: "system",
        baseUrl: "https://provider.example",
        interfaceType: "liblib-image",
        models: [modelKey],
        modelCosts: [
            {
                model: modelKey,
                capability: "image",
                protocol: "liblib-image",
                available: true,
                billingMode: "fixed_request",
                unitPriceMicrocredits: 1,
                defaultOptions: { family: "sd", textToImageTemplateUuid: "e10adc3949ba59abbe56e057f20f883e", controlNetModel: canny },
                capabilityConfig: { version: 1, image: profile },
            },
        ],
    });
    const config = { ...configModule.defaultConfig, channels: [channel], model, imageModel: model };
    spyOn(configModule, "useEffectiveConfig").mockReturnValue(config);
    spyOn(quote, "useCanvasModelQuote").mockReturnValue({ quote: null, error: "", pending: false, retry: () => {} });
    spyOn(wizardMedia, "prepareScreenUV").mockImplementation(async (file) => {
        const [width, height] = file.name.split(".")[0].split("x").map(Number);
        const image = { storageKey: "", name: file.name, blob: file, url: "", width, height };
        return { original: image, control: image, mask: { ...image, name: "显示范围" }, maskSource: "alpha" };
    });
    spyOn(media, "persistScreenImage").mockImplementation(async (image) => ({ ...image, storageKey: image.storageKey.startsWith("resource:") ? image.storageKey : "resource:" + image.name }));
    const prepareWorking = spyOn(screenGeneration, "prepareScreenWorkingStructure").mockImplementation(async (control, mask, size) => {
        const [width, height] = size.split("x").map(Number);
        return {
            layout: { width, height, needsPadding: false, rect: { x: 0, y: 0, width, height } },
            geometry: { width, height, hasMask: !!mask, uv: { bounds: { left: 5, top: 8, right: 92, bottom: 93 }, turns: {} } },
        };
    });

    const { useScreenCreation } = await import("../src/pages/screen-creation/use-screen-creation");

    async function withScreen(path: string, check: (current: () => ScreenStudioProps, upload: (size: string) => Promise<void>, location: () => string) => Promise<void>) {
        let screen: ScreenStudioProps | undefined;
        let route = path;
        function Location() {
            route = useLocation().pathname;
            return null;
        }
        function Screen() {
            screen = useScreenCreation();
            return null;
        }
        const root = createRoot(dom.document.createElement("div") as unknown as HTMLElement);
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        try {
            await act(async () => {
                root.render(
                    <QueryClientProvider client={queryClient}>
                        <MemoryRouter initialEntries={[path]}>
                            <Location />
                            <Routes>
                                <Route path="/screen-creation/:canvasId?" element={<Screen />} />
                                <Route path="/canvas/:canvasId" element={null} />
                            </Routes>
                        </MemoryRouter>
                    </QueryClientProvider>,
                );
            });
            await check(
                () => screen!,
                async (size) => {
                    await act(async () => screen!.uploadUV(new File([size], `${size}.png`, { type: "image/png" })));
                },
                () => route,
            );
        } finally {
            await act(async () => root.unmount());
            queryClient.clear();
        }
    }

    async function editPrompt(screen: () => ScreenStudioProps, text: string) {
        await act(async () => screen().onFieldsChange({ promptOverride: text, manualPrompt: true }));
    }

    test("自动尺寸跟随更换后的蒙版，手动尺寸不变", async () => {
        await withScreen("/screen-creation", async (screen, upload) => {
            expect(screen().model).toBe(model);
            await upload("1280x720");
            expect(screen().size).toBe("1280x720");
            await upload("720x1280");
            expect(screen().size).toBe("720x1280");

            await act(async () => screen().setSize("1024x1024"));
            await upload("1280x720");
            expect(screen().mask).toMatchObject({ width: 1280, height: 720 });
            expect(screen().size).toBe("1024x1024");
        });
    });

    test("查看历史保留草稿进度，修改场景后重新编译提示词", async () => {
        const [{ createScreenProject }, { useCanvasStore }, sync] = await Promise.all([import("../src/pages/screen-creation/screen-project-storage"), import("../src/stores/canvas/use-canvas-store"), import("../src/services/user-data-sync")]);
        const id = createScreenProject("历史与修改");
        const project = () => useCanvasStore.getState().openProject(id)!;
        spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        await withScreen("/screen-creation/" + id, async (screen) => {
            await act(async () => screen().goStep(2));
            await act(async () => screen().onFieldsChange({ scene: "夜景", promptOverride: "a city at night" }));
            expect(screen().prompt).toBe("a city at night");
            await act(async () => screen().openHistory());
            expect(screen().step).toBe(5);
            expect(project().creationScene!.workflow!.drafts.main.step).toBe(2);
            await act(async () => screen().resumeDraft!());
            expect(screen().step).toBe(2);
            await act(async () => screen().onFieldsChange({ scene: "sunlit square" }));
            expect(screen().prompt).toContain("sunlit square");
            expect(project().creationScene!.workflow!.drafts.main.fields.promptOverride).toBe("");
        });
    });

    test("同步的草稿更新进入表单，修改边框保留另一设备的场景描述", async () => {
        const [{ createScreenProject }, { useCanvasStore }, sync] = await Promise.all([import("../src/pages/screen-creation/screen-project-storage"), import("../src/stores/canvas/use-canvas-store"), import("../src/services/user-data-sync")]);
        const id = createScreenProject("云端草稿");
        const project = () => useCanvasStore.getState().openProject(id)!;
        spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        await withScreen("/screen-creation/" + id, async (screen) => {
            const incoming = structuredClone(project().creationScene!);
            incoming.workflow!.drafts.main.fields.scene = "云端内厅";
            await act(async () => {
                useCanvasStore.setState({ projects: [{ ...project(), revision: 2, creationScene: incoming }] });
            });
            expect(screen().fields.scene).toBe("云端内厅");
            await act(async () => screen().onFieldsChange({ frameShape: "新边框" }));
            expect(project().creationScene!.workflow!.drafts.main.fields).toMatchObject({ scene: "云端内厅", frameShape: "新边框" });
            const simultaneous = structuredClone(project().creationScene!);
            simultaneous.workflow!.drafts.main.fields.scene = "云端草地";
            await act(async () => {
                useCanvasStore.setState({ projects: [{ ...project(), revision: 3, creationScene: simultaneous }] });
                screen().onFieldsChange({ frameShape: "本地拱形" });
            });
            expect(screen().fields).toMatchObject({ scene: "云端草地", frameShape: "本地拱形" });
            expect(project().creationScene!.workflow!.drafts.main.fields).toMatchObject({ scene: "云端草地", frameShape: "本地拱形" });
            const conflict = structuredClone(project().creationScene!);
            conflict.workflow!.drafts.main.fields.scene = "另一设备的海边";
            await act(async () => {
                useCanvasStore.setState({ projects: [{ ...project(), revision: 4, creationScene: conflict }] });
                screen().onFieldsChange({ scene: "本机的山顶" });
            });
            expect(screen().error).toContain("当前输入尚未保存");
            expect(screen().fields.scene).toBe("本机的山顶");
            expect(project().creationScene!.workflow!.drafts.main.fields.scene).toBe("另一设备的海边");
            await act(async () => screen().openHistory());
            expect(screen().step).toBe(5);
            await act(async () => screen().resumeDraft!());
            expect(screen().fields.scene).toBe("本机的山顶");
            expect(screen().error).toContain("当前输入尚未保存");
            expect(project().creationScene!.workflow!.drafts.main.fields.scene).toBe("另一设备的海边");
        });
    });

    test("上传显示范围蒙版期间同步了同尺寸的新 UV，保留新 UV 对应的蒙版", async () => {
        const [{ createScreenProject }, { useCanvasStore }, sync] = await Promise.all([import("../src/pages/screen-creation/screen-project-storage"), import("../src/stores/canvas/use-canvas-store"), import("../src/services/user-data-sync")]);
        const id = createScreenProject("上传蒙版");
        const project = () => useCanvasStore.getState().openProject(id)!;
        const scene = structuredClone(project().creationScene!);
        const uv = { storageKey: "resource:uv-A", width: 1280, height: 720 };
        scene.workflow!.drafts.main = { ...scene.workflow!.drafts.main, uv, originalUV: uv, mask: { ...uv, storageKey: "resource:auto-A" } };
        useCanvasStore.setState({ projects: [{ ...project(), creationScene: scene }] });
        spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        const preparation = Promise.withResolvers<void>();
        const prepareMask = spyOn(wizardMedia, "prepareScreenDisplayMask").mockImplementation(async () => {
            await preparation.promise;
            return { ...uv, storageKey: "", name: "manual-A", url: "", blob: new Blob() };
        });
        try {
            await withScreen("/screen-creation/" + id, async (screen) => {
                let upload!: Promise<void>;
                await act(async () => {
                    upload = screen().uploadDisplayMask(new File(["mask"], "manual-A.png"));
                });
                const incoming = structuredClone(project().creationScene!);
                const nextUV = { ...uv, storageKey: "resource:uv-B" };
                incoming.workflow!.drafts.main = { ...incoming.workflow!.drafts.main, uv: nextUV, originalUV: nextUV, mask: { ...uv, storageKey: "resource:auto-B" } };
                await act(async () => useCanvasStore.setState({ projects: [{ ...project(), creationScene: incoming }] }));
                await act(async () => {
                    preparation.resolve();
                    await upload;
                });
                expect(screen().error).toContain("屏幕 UV 已更换");
                expect(screen().originalUV?.storageKey).toBe("resource:uv-B");
                expect(screen().effectiveMaskStorageKey).toBe("resource:auto-B");
                expect(project().creationScene!.workflow!.drafts.main.mask?.storageKey).toBe("resource:auto-B");
            });
        } finally {
            prepareMask.mockRestore();
        }
    });

    test("去掉显示蒙版后重新打开草稿，使用原 UV 提交并记录无蒙版版本", async () => {
        const [{ createScreenProject }, { useCanvasStore }, sync, service, { emptyScreenWorkflow }] = await Promise.all([
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/services/irregular-screen-generation"),
            import("../src/lib/canvas/irregular-screen-workflow"),
        ]);
        const testConfig = structuredClone(config);
        const controls = testConfig.channels[0].modelCosts![0].capabilityConfig!.image!.controlNet!;
        controls.preprocessors.push("inpaint_global_harmonious");
        controls.models.push("a311363995dd4f2fa42ee3fc9582d920");
        const catalog = spyOn(configModule, "useEffectiveConfig").mockReturnValue(testConfig);
        const uv = { storageKey: "resource:uv", width: 1280, height: 720, name: "uv" };
        const draft = emptyScreenWorkflow().drafts.main;
        const id = createScreenProject("仅 UV", { ...draft, model, fields: { ...draft.fields, legacyPrompt: "a music box" }, uv, originalUV: uv, mask: { ...uv, storageKey: "resource:matte" }, maskSource: "alpha" });
        const project = () => useCanvasStore.getState().openProject(id)!;
        const path = "/screen-creation/" + id;
        spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        const save = spyOn(service, "saveScreenCanvas").mockImplementation(async () => project());
        const submit = spyOn(service, "submitScreenGeneration").mockRejectedValue(new Error("已捕获提交"));
        try {
            await withScreen(path, async (screen) => {
                expect(screen().effectiveMaskStorageKey).toBe("resource:matte");
                expect(screen().advanced.controlType).toBe("inpaint");
                await act(async () => screen().clearDisplayMask());
                expect(screen().advanced.controlType).toBe("canny");
                await act(async () => screen().advance());
                expect(screen().step).toBe(2);
            });
            await withScreen(path, async (screen) => {
                expect(screen().step).toBe(2);
                expect(screen().originalUV?.storageKey).toBe(uv.storageKey);
                expect(screen().effectiveMaskStorageKey).toBeUndefined();
                await act(async () => screen().advance());
                await act(async () => screen().advance(true));
                expect(screen().canGenerate, screen().disabledReason).toBe(true);
                await act(async () => screen().generate());
                const input = save.mock.calls[0][1];
                expect(input).toMatchObject({ controlImage: uv, controlParameters: { controlType: "canny" }, size: "1280x720" });
                expect(Object.hasOwn(input, "outputMask")).toBe(false);
                expect(input.prompt).toContain("Use the UV as a fixed projection");
                expect(submit.mock.calls[0][3]?.draft).toMatchObject({ originalUV: uv, uv });
                expect(submit.mock.calls[0][3]?.draft.mask).toBeUndefined();
            });
        } finally {
            catalog.mockReturnValue(config);
            save.mockRestore();
            submit.mockRestore();
        }
    });

    test("Liblib 只为发送的 UV 约束和 LoRA 预留提示词空间", async () => {
        const [{ createScreenProject }, { useCanvasStore }, sync, optimization] = await Promise.all([
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/pages/screen-creation/screen-wizard-prompt-task"),
        ]);
        const uv = { storageKey: "resource:uv", name: "UV", width: 1280, height: 720 };
        const id = createScreenProject("提示词预算");
        const project = () => useCanvasStore.getState().openProject(id)!;
        const scene = structuredClone(project().creationScene!);
        const draft = scene.workflow!.drafts.main;
        Object.assign(draft, { model, step: 4, completedSteps: [1, 2, 3], uv, originalUV: uv });
        draft.fields.legacyPrompt = "A music box";
        useCanvasStore.setState({ projects: [{ ...project(), creationScene: scene }] });
        spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        const selection = spyOn(optimization, "screenPromptOptimizationModel").mockReturnValue({ model: "text-model", referenceRoles: ["structure"] });
        const optimize = spyOn(optimization, "optimizeScreenWizardPrompts").mockResolvedValue({ positive: "A music box", negative: "" });
        const translate = spyOn(optimization, "translateScreenWizardPrompts").mockRejectedValue(new Error("不应提交翻译"));
        const loraId = "11111111111111111111111111111111";
        const testConfig = structuredClone(config);
        testConfig.channels[0].modelCosts![0].capabilityConfig!.image!.lora = {
            supported: true,
            maxNetworks: 1,
            baseModel: "sdxl",
            models: [{ id: loraId, name: "测试 LoRA", baseModel: "sdxl", triggerWords: ["雕花"] }],
        };
        const catalog = spyOn(configModule, "useEffectiveConfig").mockReturnValue(testConfig);
        try {
            await withScreen("/screen-creation/" + id, async (screen) => {
                expect(screen().promptOptimization).toBeDefined();
                expect(screen().canGenerate, screen().disabledReason).toBe(true);

                const structure = Array.from(screen().automaticPrompt!).length + 2;
                const budget = 2000 - structure;
                await editPrompt(screen, "a".repeat(budget));
                expect(screen().canGenerate, screen().disabledReason).toBe(true);
                await editPrompt(screen, "a".repeat(budget + 1));
                expect(screen().canGenerate).toBe(false);
                expect(screen().disabledReason).toContain("2000");
                await act(async () => screen().setAdvanced({ negativePrompt: "模糊" }));
                expect(screen().canGenerate).toBe(false);
                expect(screen().disabledReason).toContain("2000");
                await act(async () => screen().generate());
                expect(translate).not.toHaveBeenCalled();
                await screen().promptOptimization!.run({ positive: screen().prompt, negative: "" }, new AbortController().signal);
                expect(optimize.mock.calls[0][2].reservedPositiveCharacters).toBe(structure);
                expect(optimize.mock.calls[0][3]).toMatchObject([{ role: "structure", image: uv }]);

                await editPrompt(screen, "A music box.");
                await act(async () => screen().setAdvanced({ negativePrompt: "b".repeat(2000) + "，模糊" }));
                expect(screen().canGenerate).toBe(false);
                expect(screen().disabledReason).toContain("负向提示词超过 2000");
                await act(async () => screen().generate());
                expect(translate).not.toHaveBeenCalled();

                await act(async () => screen().setAdvanced({ negativePrompt: "模糊", additionalNetwork: [{ modelId: loraId, weight: 0.5 }] }));
                expect(screen().canGenerate).toBe(false);
                expect(screen().disabledReason).toContain("LoRA 的触发词含有中文");
                await act(async () => screen().generate());
                expect(translate).not.toHaveBeenCalled();
            });
        } finally {
            catalog.mockReturnValue(config);
            selection.mockRestore();
            optimize.mockRestore();
            translate.mockRestore();
        }
    });

    test("尺寸或蒙版更新后只用当前工作图优化，提交和版本沿用同一份几何", async () => {
        const [{ createScreenProject }, { useCanvasStore }, sync, optimization] = await Promise.all([
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/pages/screen-creation/screen-wizard-prompt-task"),
        ]);
        const uv = { storageKey: "resource:uv", name: "UV", width: 1280, height: 720 };
        const mask = { ...uv, storageKey: "resource:display", name: "显示范围" };
        const id = createScreenProject("工作图几何");
        const project = () => useCanvasStore.getState().openProject(id)!;
        const scene = structuredClone(project().creationScene!);
        const draft = scene.workflow!.drafts.main;
        Object.assign(draft, { model, step: 4, completedSteps: [1, 2, 3], uv, originalUV: uv, mask });
        draft.fields.legacyPrompt = "A ceramic vase near the front of the room.";
        useCanvasStore.setState({ projects: [{ ...project(), creationScene: scene }] });
        spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        const selection = spyOn(optimization, "screenPromptOptimizationModel").mockReturnValue({ model: "text-model", referenceRoles: ["structure"] });
        const optimize = spyOn(optimization, "optimizeScreenWizardPrompts").mockResolvedValue({ positive: draft.fields.legacyPrompt, negative: "" });
        const uploadWorking = spyOn(screenGeneration, "persistScreenWorkingControl").mockImplementation(async (image, { geometry }) => ({ ...image, storageKey: `resource:work-${geometry.width}x${geometry.height}` }));
        const save = spyOn(screenGeneration, "saveScreenCanvas").mockImplementation(async () => project());
        const submit = spyOn(screenGeneration, "submitScreenGeneration").mockRejectedValue(new Error("已捕获提交"));
        try {
            await withScreen("/screen-creation/" + id, async (screen) => {
                expect(screen().automaticPrompt).toContain("1280×720");
                const beforeResize = screen().promptOptimization!;
                await act(async () => screen().setSize("1024x1024"));
                const input = { positive: screen().prompt, negative: "" };
                const signal = new AbortController().signal;
                await expect(beforeResize.run(input, signal)).rejects.toThrow();
                expect(optimize).not.toHaveBeenCalled();
                await screen().promptOptimization!.run(input, signal);
                expect(optimize.mock.calls[0][2].geometry).toMatchObject({ width: 1024, height: 1024, hasMask: true });
                expect(optimize.mock.calls[0][3]).toMatchObject([{ role: "structure", image: { storageKey: "resource:work-1024x1024" } }]);
                expect(screen().prompt).toBe(draft.fields.legacyPrompt);
                const work = uploadWorking.mock.calls[0][1];
                const automaticPrompt = screen().automaticPrompt;
                await act(async () => screen().generate());
                expect(save.mock.calls[0][1].workingStructure).toBe(work);
                expect(save.mock.calls[0][1].prompt).toBe(automaticPrompt + "\n\n" + input.positive);
                expect(submit.mock.calls[0][3]).toMatchObject({ uvGeometry: work.geometry, draft: { uv, mask } });

                await act(async () => screen().clearDisplayMask());
                expect(prepareWorking.mock.lastCall?.[1]).toBeNull();
                await screen().promptOptimization!.run(input, signal);
                expect(optimize.mock.calls[1][2].geometry).toMatchObject({ width: 1024, height: 1024, hasMask: false });
            });
        } finally {
            selection.mockRestore();
            optimize.mockRestore();
            uploadWorking.mockRestore();
            save.mockRestore();
            submit.mockRestore();
        }
    });

    test("一次翻译所有中文提示词，回显后用相同文本生成，重试跳过英文", async () => {
        const [{ createScreenProject }, { emptyScreenWorkflow }, { useCanvasStore }, sync, service, translation] = await Promise.all([
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/lib/canvas/irregular-screen-workflow"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/services/irregular-screen-generation"),
            import("../src/pages/screen-creation/screen-wizard-prompt-task"),
        ]);
        const input = { positive: "两位木雕舞者站在圆台中央", negative: "画面模糊" };
        const output = { positive: "Two wooden dancers stand at the center of the pedestal.", negative: "Blur." };
        const uv = { storageKey: "resource:translation-uv", name: "translation-uv", width: 1280, height: 720 };
        const draft = emptyScreenWorkflow().drafts.main;
        const legacyFields = { ...draft.fields, legacyPrompt: input.positive, screen3DPrompt: "让圆台前沿遮住内转角" };
        const id = createScreenProject("点击生成时翻译", {
            ...draft,
            model,
            step: 4,
            completedSteps: [1, 2, 3],
            fields: legacyFields,
            uv,
            originalUV: uv,
        });
        const project = () => useCanvasStore.getState().openProject(id)!;
        spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        const selection = spyOn(translation, "screenPromptOptimizationModel").mockImplementation((_config, referenceRoles) => ({ model: "text-model", referenceRoles: [...referenceRoles] }));
        const translated = Promise.withResolvers<typeof output>();
        const translate = spyOn(translation, "translateScreenWizardPrompts").mockReturnValue(translated.promise);
        const save = spyOn(service, "saveScreenCanvas").mockImplementation(async () => project());
        const submit = spyOn(service, "submitScreenGeneration").mockRejectedValue(new Error("已捕获提交"));
        try {
            await withScreen("/screen-creation/" + id, async (screen) => {
                const promptStatesAtSubmission: Array<{ positive: string; negative: string; translated?: boolean }> = [];
                submit.mockImplementation(async () => {
                    promptStatesAtSubmission.push({ positive: screen().prompt, negative: screen().advanced.negativePrompt, translated: screen().promptTranslated });
                    throw new Error("已捕获提交");
                });
                await act(async () => screen().setAdvanced({ negativePrompt: input.negative }));
                expect(screen().canGenerate, screen().disabledReason).toBe(true);
                let generation!: void | Promise<void>;
                await act(async () => {
                    generation = screen().generate();
                });
                expect(screen().busy).toBe(true);
                expect(selection.mock.calls.some(([, referenceRoles]) => referenceRoles.length === 0)).toBe(true);
                await act(async () => {
                    void screen().generate();
                });
                expect(translate).toHaveBeenCalledTimes(1);
                expect(translate.mock.calls[0].slice(1, 3)).toEqual(["text-model", input]);
                expect(screen().prompt).toBe(input.positive);
                expect(save).not.toHaveBeenCalled();
                expect(submit).not.toHaveBeenCalled();

                await act(async () => translated.resolve(output));
                await act(async () => {
                    await generation;
                });
                const expectedPrompt = screen().automaticPrompt + "\n\n" + output.positive;
                expect(save.mock.calls[0][1]).toMatchObject({ prompt: expectedPrompt, providerOptions: { "liblib-image": { negativePrompt: output.negative } } });
                expect(promptStatesAtSubmission).toEqual([{ ...output, translated: true }]);
                expect(submit.mock.calls[0][3]).toMatchObject({
                    prompt: expectedPrompt,
                    draft: { fields: { legacyPrompt: input.positive, promptOverride: output.positive }, advanced: { negativePrompt: output.negative } },
                });
                expect(project().creationScene!.workflow!.drafts.main.fields.promptOverride).toBe(output.positive);
                expect(screen().canGenerate, screen().disabledReason).toBe(true);
                await act(async () => screen().generate());
                expect(translate).toHaveBeenCalledTimes(1);
                expect(submit).toHaveBeenCalledTimes(2);
            });
        } finally {
            selection.mockRestore();
            translate.mockRestore();
            save.mockRestore();
            submit.mockRestore();
        }
    });

    test("翻译失败、译文超长、草稿变更或缺少文本模型时不提交生图", async () => {
        const [{ createScreenProject }, { emptyScreenWorkflow }, { useCanvasStore }, sync, service, translation] = await Promise.all([
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/lib/canvas/irregular-screen-workflow"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/services/irregular-screen-generation"),
            import("../src/pages/screen-creation/screen-wizard-prompt-task"),
        ]);
        const uv = { storageKey: "resource:translation-errors-uv", name: "translation-errors-uv", width: 1280, height: 720 };
        const draft = emptyScreenWorkflow().drafts.main;
        const id = createScreenProject("翻译失败时阻止生成", {
            ...draft,
            model,
            step: 4,
            completedSteps: [1, 2, 3],
            fields: { ...draft.fields, legacyPrompt: "烛光" },
            uv,
            originalUV: uv,
        });
        const project = () => useCanvasStore.getState().openProject(id)!;
        spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        const selection = spyOn(translation, "screenPromptOptimizationModel").mockReturnValue({ model: "text-model", referenceRoles: [] });
        const translate = spyOn(translation, "translateScreenWizardPrompts")
            .mockRejectedValueOnce(new Error("文本模型暂不可用"))
            .mockResolvedValueOnce({ positive: "a".repeat(2001) });
        const save = spyOn(service, "saveScreenCanvas").mockImplementation(async () => project());
        const submit = spyOn(service, "submitScreenGeneration").mockRejectedValue(new Error("不应提交生图"));
        try {
            await withScreen("/screen-creation/" + id, async (screen) => {
                await act(async () => screen().setAdvanced({ negativePrompt: "Blur." }));
                expect(screen().canGenerate, screen().disabledReason).toBe(true);
                await act(async () => screen().generate());
                expect(screen().error).toContain("文本模型暂不可用");
                expect(screen().prompt).toBe("烛光");
                expect(screen().advanced.negativePrompt).toBe("Blur.");
                expect(translate.mock.calls[0][2]).toEqual({ positive: "烛光" });
                expect(save).not.toHaveBeenCalled();
                expect(submit).not.toHaveBeenCalled();

                await act(async () => screen().generate());
                expect(screen().error).toContain("2000");
                expect(save).not.toHaveBeenCalled();
                expect(submit).not.toHaveBeenCalled();

                await editPrompt(screen, "烛光下的木雕");
                const pending = Promise.withResolvers<{ positive: string }>();
                translate.mockReturnValueOnce(pending.promise);
                let generation!: void | Promise<void>;
                await act(async () => {
                    generation = screen().generate();
                });
                expect(translate).toHaveBeenCalledTimes(3);
                const incoming = structuredClone(project().creationScene!);
                incoming.workflow!.drafts.main.fields.promptOverride = "另一设备修改的画面";
                await act(async () => useCanvasStore.setState({ projects: [{ ...project(), revision: (project().revision ?? 0) + 1, creationScene: incoming }] }));
                await act(async () => pending.resolve({ positive: "Wood carving by candlelight." }));
                await act(async () => {
                    await generation;
                });
                expect(screen().prompt).toBe("另一设备修改的画面");
                expect(save).not.toHaveBeenCalled();
                expect(submit).not.toHaveBeenCalled();

                selection.mockReturnValue(undefined);
                await editPrompt(screen, "An English prompt.");
                await editPrompt(screen, "最后修改的画面");
                expect(screen().canGenerate).toBe(false);
                expect(screen().disabledReason).toContain("文本模型");
                await act(async () => screen().generate());
                expect(translate).toHaveBeenCalledTimes(3);
                expect(submit).not.toHaveBeenCalled();
            });
        } finally {
            selection.mockRestore();
            translate.mockRestore();
            save.mockRestore();
            submit.mockRestore();
        }
    });

    test("在主草稿恢复已提交的修改稿任务，只更新发起制作的草稿", async () => {
        const [{ createScreenProject }, { useCanvasStore }, sync, service, { createCanvasNode }, { CanvasNodeType }] = await Promise.all([
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/services/irregular-screen-generation"),
            import("../src/lib/canvas/canvas-project-domain"),
            import("../src/types/canvas"),
        ]);
        const id = createScreenProject("两份草稿");
        const project = () => useCanvasStore.getState().openProject(id)!;
        const scene = structuredClone(project().creationScene!);
        const workflow = scene.workflow!;
        workflow.drafts.main.step = 2;
        workflow.drafts["from-A"] = { ...structuredClone(workflow.drafts.main), step: 4, sourceVersionId: "A", selectedVersionId: "A" };
        workflow.activeDraftId = "from-A";
        const snapshot = { draft: structuredClone(workflow.drafts["from-A"]), modelLabel: "示例", prompt: "draft B", createdAt: "2026-01-01T00:00:00Z" };
        const node = createCanvasNode(CanvasNodeType.Image, { x: 0, y: 0 }, { taskId: "B", status: "loading", screenVersionSnapshot: snapshot });
        node.id = scene.nodeIds.generation;
        useCanvasStore.setState({ projects: [{ ...project(), creationScene: scene, nodes: [node] }] });
        spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        const completedNode = { ...node, metadata: { ...node.metadata, storageKey: "resource:result", assetId: "asset", status: "success" as const, taskStatus: "succeeded" as const } };
        let onMaterialized: typeof workflow | undefined;
        const recover = spyOn(service, "recoverScreenGeneration").mockImplementation(async () => {
            useCanvasStore.getState().updateProject(id, { nodes: [completedNode] });
            onMaterialized = project().creationScene!.workflow;
        });
        try {
            await withScreen("/screen-creation/" + id + "?draft=main", async (screen) => {
                expect(screen().step).toBe(2);
                expect(project().creationScene!.workflow!.drafts.main).toEqual(workflow.drafts.main);
                expect(project().creationScene!.workflow!.drafts["from-A"]).toMatchObject({ step: 5, selectedVersionId: "B", completedSteps: [4] });
            });
            expect(onMaterialized).toMatchObject({ lastCompletedTaskId: "B", drafts: { "from-A": { step: 5, selectedVersionId: "B" } } });
            // Older clients could persist the finished node before recording step 5.
            useCanvasStore.setState({ projects: [{ ...project(), creationScene: scene, nodes: [completedNode] }] });
            const path = "/screen-creation/" + id + "?draft=from-A";
            await withScreen(path, async (screen) => {
                expect(screen().step).toBe(5);
                expect(screen().selectedResultId).toBe("B");
                await act(async () => screen().goStep(4));
                await act(async () => screen().setSelectedResultId("A"));
            });
            await withScreen(path, async (screen) => {
                expect(screen().step).toBe(4);
                expect(screen().selectedResultId).toBe("A");
            });
            const editedScene = structuredClone(scene);
            editedScene.workflow!.drafts["from-A"].fields.scene = "已修改的场景";
            useCanvasStore.setState({ projects: [{ ...project(), creationScene: editedScene, nodes: [completedNode] }] });
            await withScreen(path, async (screen) => {
                expect(screen().step).toBe(4);
                expect(screen().fields.scene).toBe("已修改的场景");
                expect(screen().selectedResultId).toBe("A");
            });
            expect(recover).toHaveBeenCalledTimes(1);
        } finally {
            recover.mockRestore();
        }
    });

    test("从制作台打开完整画布保留用户上次在画布里修改的节点参数", async () => {
        const [{ createScreenProject }, { useCanvasStore }, sync, domain, modelLib] = await Promise.all([
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/lib/canvas/irregular-screen-domain"),
            import("../src/lib/canvas/irregular-screen-model"),
        ]);
        const id = createScreenProject("手工编辑画布");
        const project = () => useCanvasStore.getState().openProject(id)!;
        const workflow = structuredClone(project().creationScene!.workflow!);
        const uv = { storageKey: "resource:uv", width: 1280, height: 720 },
            mask = { ...uv, storageKey: "resource:mask" };
        workflow.drafts.main = { ...workflow.drafts.main, step: 4, fields: { ...workflow.drafts.main.fields, legacyPrompt: "old wizard prompt" }, completedSteps: [1, 2, 3], uv, mask, model, size: "1280x720", generationMode: "text2img" };
        const template = domain.buildIrregularScreenTemplate({
            controlImage: uv,
            outputMask: mask,
            prompt: "edited on full canvas",
            maskMode: "luminance",
            size: "1280x720",
            modelSelection: { kind: "channel", channelId, modelKey },
            generationMode: "text2img",
            controlParameters: modelLib.screenControlParameters(modelLib.screenDefaultSettings(config, model)),
        });
        useCanvasStore.setState({ projects: [{ ...project(), nodes: template.nodes, connections: template.connections, creationScene: { ...template.creationScene, workflow } }] });
        spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        await withScreen("/screen-creation/" + id, async (screen, _upload, location) => {
            expect(screen().canGenerate).toBe(true);
            await act(async () => screen().openCanvas());
            expect(location()).toBe("/canvas/" + id);
            expect(project().nodes.find((n) => n.id === template.generationNodeId)?.metadata?.generationSpec?.prompt).toBe("edited on full canvas");
        });
        useCanvasStore.getState().updateProject(id, { nodes: [], connections: [] });
        await withScreen("/screen-creation/" + id, async (screen, _upload, location) => {
            expect(screen().canGenerate).toBe(true);
            await act(async () => screen().openCanvas());
            expect(location()).toBe("/canvas/" + id);
            expect(project().nodes).toHaveLength(0);
        });
    });

    test("导入项目使用 SDXL 双参考生成时自动补边，版本快照保留原 UV 和工作画幅", async () => {
        const [{ createScreenProject }, { useCanvasStore }, sync, service] = await Promise.all([
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/services/irregular-screen-generation"),
        ]);
        const id = createScreenProject("导入画布");
        const project = () => useCanvasStore.getState().openProject(id)!;
        const scene = structuredClone(project().creationScene!);
        const workflow = scene.workflow!;
        const uv = { storageKey: "image:guest:canvas-import:i:1", width: 1280, height: 720, name: "uv" };
        const mask = { ...uv, storageKey: "image:guest:canvas-import:i:2", name: "mask" };
        const subject = { ...uv, storageKey: "image:guest:canvas-import:i:3", name: "subject" };
        workflow.drafts.main = {
            ...workflow.drafts.main,
            step: 4,
            fields: { ...workflow.drafts.main.fields, legacyPrompt: "a music box" },
            model,
            size: "",
            completedSteps: [1, 2, 3],
            uv,
            mask,
            originalUV: { ...uv },
            subject,
            subjectOriginal: { ...subject },
        };
        useCanvasStore.setState({ projects: [{ ...project(), creationScene: scene }] });
        spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        const testConfig = structuredClone(config);
        const image = testConfig.channels[0].modelCosts![0].capabilityConfig!.image!;
        image.size = { ...image.size, values: ["1024x1024", "768x1024", "1024x768"], default: "1024x1024" };
        const controls = image.controlNet!;
        controls.maxUnits = 2;
        controls.preprocessors.push("ip-adapter_clip_sdxl_plus_vith");
        controls.models.push("38ee73f1d45c11ee9b5e00163e365853");
        const catalog = spyOn(configModule, "useEffectiveConfig").mockReturnValue(testConfig);
        const save = spyOn(service, "saveScreenCanvas").mockImplementation(async () => project());
        const submit = spyOn(service, "submitScreenGeneration").mockRejectedValue(new Error("已捕获提交"));
        try {
            await withScreen("/screen-creation/" + id, async (screen) => {
                expect(screen().canGenerate, screen().disabledReason).toBe(true);
                await editPrompt(screen, "a".repeat(1990));
                expect(screen().canGenerate).toBe(false);
                expect(screen().disabledReason).toContain("2000");
                const edited = "Two wooden dancers on a circular platform. Keep the rear window mullions visible.";
                await editPrompt(screen, edited);
                expect(screen().canGenerate, screen().disabledReason).toBe(true);
                await act(async () => screen().generate());
                const input = save.mock.calls[0][1];
                expect(input).toMatchObject({ size: "1024x768", sizeMode: "auto", fitScreenToFrame: true, subjectReference: { image: { storageKey: "resource:subject" } } });
                expect(input.prompt).toBe(screen().automaticPrompt + "\n\n" + edited);
                expect(input.prompt).toContain("Continue matching edges across faces");
                expect(input.prompt).not.toContain("Image 1");
                expect(submit.mock.calls[0][3]).toMatchObject({
                    draftId: "main",
                    prompt: input.prompt,
                    draft: {
                        size: "1024x768",
                        sizeMode: "auto",
                        fields: { promptOverride: edited },
                        uv: { storageKey: "resource:uv", width: 1280, height: 720 },
                        mask: { storageKey: "resource:mask", width: 1280, height: 720 },
                        originalUV: { storageKey: "resource:uv", width: 1280, height: 720 },
                        subject: { storageKey: "resource:subject" },
                        subjectOriginal: { storageKey: "resource:subject" },
                    },
                });
            });
        } finally {
            catalog.mockReturnValue(config);
            save.mockRestore();
            submit.mockRestore();
        }
    });

    test("普通模型按顺序接收 UV 和主体，独立保存请求比例与交付画幅", async () => {
        const [{ createScreenProject }, { useCanvasStore }, sync, service, translation] = await Promise.all([
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/services/irregular-screen-generation"),
            import("../src/pages/screen-creation/screen-wizard-prompt-task"),
        ]);
        const id = createScreenProject("普通模型双参考");
        const project = () => useCanvasStore.getState().openProject(id)!;
        const scene = structuredClone(project().creationScene!);
        const uv = { storageKey: "resource:ordinary-uv", width: 1920, height: 1080, name: "ordinary-uv" };
        const mask = { ...uv, storageKey: "resource:ordinary-mask", name: "ordinary-mask" };
        const subject = { ...uv, storageKey: "resource:ordinary-subject", name: "ordinary-subject" };
        scene.workflow!.drafts.main = {
            ...scene.workflow!.drafts.main,
            step: 4,
            fields: { ...scene.workflow!.drafts.main.fields, legacyPrompt: "八音盒" },
            model,
            completedSteps: [1, 2, 3],
            uv,
            mask,
            originalUV: uv,
            subject,
        };
        useCanvasStore.setState({ projects: [{ ...project(), creationScene: scene }] });
        spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        const ordinary = structuredClone(config);
        const image = defaultImageCapabilityConfig("wangsu-gemini-image");
        image.size = { parameter: "aspect_ratio", default: "1:1", values: ["1:1", "16:9"], allowCustom: false };
        image.references.maxImages = 2;
        image.references.promptMaxChars = 2000;
        Object.assign(ordinary.channels[0].modelCosts![0], { protocol: "wangsu-gemini-image", defaultOptions: {}, capabilityConfig: { version: 1, image } });
        const catalog = spyOn(configModule, "useEffectiveConfig").mockReturnValue(ordinary);
        const selection = spyOn(translation, "screenPromptOptimizationModel").mockReturnValue({ model: "text-model", referenceRoles: [] });
        const translate = spyOn(translation, "translateScreenWizardPrompts").mockResolvedValue({ positive: "A music box" });
        const save = spyOn(service, "saveScreenCanvas").mockImplementation(async () => project());
        const submit = spyOn(service, "submitScreenGeneration").mockRejectedValue(new Error("已捕获提交"));
        try {
            await withScreen("/screen-creation/" + id, async (screen) => {
                await editPrompt(screen, "a".repeat(2001) + "，八音盒");
                expect(screen().canGenerate).toBe(false);
                expect(screen().disabledReason).toContain("最多 2000 个字符");
                await act(async () => screen().generate());
                expect(translate).not.toHaveBeenCalled();
                expect(submit).not.toHaveBeenCalled();

                await editPrompt(screen, "八音盒");
                expect(screen().canGenerate, screen().disabledReason).toBe(true);
                expect(screen().modelSize).toBe("16:9");
                expect(screen().size).toBe("1024x576");
                expect(screen().imageToImageUnavailableReason).toContain("最多支持 2 张参考图");
                await act(async () => screen().generate());
                expect(translate).toHaveBeenCalledTimes(1);
                expect(translate.mock.calls[0][2]).toEqual({ positive: "八音盒" });
                expect(screen().prompt).toBe("A music box");
                const input = save.mock.calls[0][1];
                expect(input).toMatchObject({ size: "1024x576", modelSize: "16:9", standardReferences: true, controlImage: uv, outputMask: mask, standardSubject: subject });
                expect(input.controlParameters).toBeUndefined();
                expect(input.prompt).toContain("Image 1 is the screen UV layout.");
                expect(input.prompt).toContain("Its geometry overrides conflicting text and references.");
                expect(input.prompt).toContain("Align all visible fold lines, inner-frame edges");
                expect(input.prompt).toContain("platform boundaries");
                expect(input.prompt).toContain("Image 2 is the subject reference.");
                expect(input.prompt).toContain("A music box");
                expect(input.prompt).toBe(screen().automaticPrompt + "\n\n" + screen().prompt);
                expect(submit.mock.calls[0][1].size).toBe("16:9");
                expect(submit.mock.calls[0][3]?.prompt).toBe(input.prompt);
                expect(submit.mock.calls[0][3]?.draft).toMatchObject({ size: "1024x576", modelSize: "16:9", uv, mask, subject });

                await editPrompt(screen, "Follow @图片1.");
                expect(screen().canGenerate, screen().disabledReason).toBe(true);
                await act(async () => screen().generate());
                expect(translate).toHaveBeenCalledTimes(1);
                expect(save.mock.calls[1][1].prompt).toContain("Follow @图片1.");
                expect(submit).toHaveBeenCalledTimes(2);
            });
        } finally {
            catalog.mockReturnValue(config);
            selection.mockRestore();
            translate.mockRestore();
            save.mockRestore();
            submit.mockRestore();
        }
    });

    test("重新打开场景后，自动尺寸仍随更换后的蒙版调整", async () => {
        const [{ buildIrregularScreenTemplate }, { screenControlParameters, screenDefaultSettings }, sync, storage] = await Promise.all([
            import("../src/lib/canvas/irregular-screen-domain"),
            import("../src/lib/canvas/irregular-screen-model"),
            import("../src/services/user-data-sync"),
            import("../src/services/image-storage"),
        ]);
        const template = buildIrregularScreenTemplate({
            generationMode: "text2img",
            controlImage: { storageKey: "resource:control", width: 1280, height: 720 },
            outputMask: { storageKey: "resource:mask", width: 1280, height: 720 },
            prompt: "测试场景",
            modelSelection: { kind: "channel", channelId, modelKey },
            controlParameters: screenControlParameters(screenDefaultSettings(config, model)),
            size: "1280x720",
            sizeMode: "auto",
            maskMode: "alpha",
        });
        spyOn(sync, "loadCanvasProjectForEditing").mockResolvedValue({
            ...template,
            id: "saved-screen",
            title: "测试场景",
            createdAt: "2026-11-19T00:00:00Z",
            updatedAt: "2026-11-19T00:00:00Z",
        });
        spyOn(storage, "resolveImageUrl").mockResolvedValue("/synthetic-mask.png");
        await withScreen("/screen-creation/saved-screen", async (screen, upload) => {
            expect(screen().loading).toBe(false);
            expect(screen().size).toBe("1280x720");
            await upload("720x1280");
            expect(screen().size).toBe("720x1280");
        });
    });
    test("导入项目首次生成期间收到新的 UV 和蒙版时，保留远端修改并中止发单", async () => {
        const [{ createScreenProject }, { useCanvasStore }, sync, service] = await Promise.all([
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/services/irregular-screen-generation"),
        ]);
        const id = createScreenProject("导入后的同步");
        const project = () => useCanvasStore.getState().openProject(id)!;
        const scene = structuredClone(project().creationScene!);
        const file = (key: string) => ({ storageKey: key, width: 1280, height: 720, name: key });
        Object.assign(scene.workflow!.drafts.main, {
            step: 4,
            fields: { ...scene.workflow!.drafts.main.fields, legacyPrompt: "scene" },
            model,
            size: "1280x720",
            completedSteps: [1, 2, 3],
            uv: file("image:old"),
            originalUV: file("image:old"),
            mask: file("image:mask"),
        });
        useCanvasStore.setState({ projects: [{ ...project(), creationScene: scene }] });
        spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        const barrier = Promise.withResolvers<void>();
        const persist = spyOn(media, "persistScreenImage").mockImplementation(async (image) => {
            await barrier.promise;
            return { ...image, storageKey: image.storageKey.replace("image:", "resource:") };
        });
        const save = spyOn(service, "saveScreenCanvas").mockImplementation(async () => project());
        const submit = spyOn(service, "submitScreenGeneration").mockRejectedValue(new Error("capture submission"));
        try {
            await withScreen("/screen-creation/" + id, async (screen) => {
                expect(screen().canGenerate, screen().disabledReason).toBe(true);
                let pending: Promise<void>;
                await act(async () => {
                    pending = screen().generate();
                });
                expect(screen().busy).toBe(true);
                const newest = structuredClone(project().creationScene!);
                Object.assign(newest.workflow!.drafts.main, { uv: file("resource:uploaded-B"), originalUV: file("resource:uploaded-B"), mask: file("resource:mask-B") });
                await act(async () => useCanvasStore.setState({ projects: [{ ...project(), creationScene: newest }] }));
                expect(screen().mask?.storageKey).toBe("resource:uploaded-B");
                await act(async () => {
                    barrier.resolve();
                    await pending;
                });
                expect(project().creationScene!.workflow!.drafts.main.uv?.storageKey).toBe("resource:uploaded-B");
                expect(project().creationScene!.workflow!.drafts.main.mask?.storageKey).toBe("resource:mask-B");
                expect(screen().error).toContain("草稿已在其他位置更新");
                expect(save).not.toHaveBeenCalled();
                expect(submit).not.toHaveBeenCalled();
            });
        } finally {
            persist.mockRestore();
            save.mockRestore();
            submit.mockRestore();
        }
    });
}
