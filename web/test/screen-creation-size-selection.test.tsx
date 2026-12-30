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
    Object.assign(globalThis, {
        window: dom,
        document: dom.document,
        Element: dom.Element,
        Node: dom.Node,
        ShadowRoot: dom.ShadowRoot,
        CustomEvent: dom.CustomEvent,
        HTMLElement: dom.HTMLElement,
        HTMLBodyElement: dom.HTMLBodyElement,
        HTMLHtmlElement: dom.HTMLHtmlElement,
        SVGElement: dom.SVGElement,
        ResizeObserver: dom.ResizeObserver,
        HTMLAnchorElement: dom.HTMLAnchorElement,
        getComputedStyle: dom.getComputedStyle.bind(dom),
        IS_REACT_ACT_ENVIRONMENT: true,
    });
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
    const catalog = spyOn(configModule, "useEffectiveConfig").mockReturnValue(config);
    spyOn(quote, "useCanvasModelQuote").mockReturnValue({ quote: null, error: "", pending: false, retry: () => {} });
    const prepareUV = spyOn(wizardMedia, "prepareScreenUV").mockImplementation(async (file) => {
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
        function EditorEntry() {
            // 与实际路由一致，切换修改稿时重新加载该版本的素材。
            return <Screen key={new URLSearchParams(useLocation().search).get("draft") || ""} />;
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
                                <Route path="/screen-creation/:canvasId?" element={<EditorEntry />} />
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

    function expectLiblibPrompt(actual: string, positive: string, automatic: string) {
        const boundary = "Keep subjects and key props fully inside the visible area, clear of edges and openings.";
        const folds = "Keep objects continuous across visible folds and omit guide lines.";
        expect(automatic).toBe([boundary, folds].join("\n\n"));
        expect(actual).toBe([boundary, positive, folds].join("\n\n"));
    }

    test("Agent 模型目录晚于草稿加载时无需重选生图模型", async () => {
        const { createScreenProject } = await import("../src/pages/screen-creation/screen-project-storage");
        const { emptyScreenWorkflow } = await import("../src/lib/canvas/irregular-screen-workflow");
        const draft = emptyScreenWorkflow().drafts.main;
        const uv = { storageKey: "resource:screen-structure", width: 1280, height: 720 };
        const id = createScreenProject("模型恢复", { ...draft, model, fields: { ...draft.fields, legacyPrompt: "a music box" }, uv, originalUV: uv, mask: { ...uv, storageKey: "resource:matte" }, maskSource: "alpha" }, true);
        const sync = await import("../src/services/user-data-sync");
        const { useCanvasStore } = await import("../src/stores/canvas/use-canvas-store");
        const load = spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => useCanvasStore.getState().openProject(id)!);
        catalog.mockReturnValue({ ...config, channels: [] });
        try {
            await withScreen(`/screen-creation/${id}`, async (screen) => {
                catalog.mockReturnValue(config);
                await act(async () => {
                    useCanvasStore.setState((state) => ({ projects: [...state.projects] }));
                });
                expect(screen().model).toBe(model);
                expect(screen().disabledReason).toBeFalsy();
                expect(screen().canGenerate).toBe(true);
            });
        } finally {
            catalog.mockReturnValue(config);
            load.mockRestore();
        }
    });

    test("底图与精修版来回切换时交付素材跟随选中版本", async () => {
        const [{ ScreenVersionReview }, { emptyScreenWorkflow, screenRefinementRoundId }] = await Promise.all([import("../src/pages/screen-creation/screen-version-review"), import("../src/lib/canvas/irregular-screen-workflow")]);
        const draft = emptyScreenWorkflow().drafts.main;
        const base = { id: "base", url: "", snapshot: { draft, prompt: "Original", modelLabel: "Base", createdAt: "2026-12-01" } };
        const refined = { ...base, id: screenRefinementRoundId(base.id, 1), refinementBaseId: base.id, refinementRound: 1, refinementOutcome: "accepted" as const };
        const noop = () => {};
        const refinement = { config, models: [], textModels: [], onStart: noop, onSubmitPrompt: noop, onResume: noop };
        const host = dom.document.createElement("div");
        const root = createRoot(host as unknown as HTMLElement);
        try {
            for (const selected of [base.id, refined.id, base.id, refined.id]) {
                await act(async () => root.render(<ScreenVersionReview results={[refined, base]} selected={selected} onSelect={noop} onEdit={noop} onDownload={noop} busy={false} refinement={refinement} />));
                expect(host.querySelector(".screen-proof-info > h2")?.textContent).toBe(selected === base.id ? "此版交付素材 V01" : "此版交付素材 V01 · 精修 1");
                expect(host.querySelector('.screen-proof-info input[type="checkbox"]')).toBeNull();
            }
        } finally {
            await act(async () => root.unmount());
        }
    });

    test("从制作页切换草稿再返回，同一底图的自由精修手稿独立保留", async () => {
        const [{ default: ScreenCreationPage }, { createCanvasNode }, { CanvasNodeType }, storage, workflow, { useCanvasStore }, sync, ready, refinementTask] = await Promise.all([
            import("../src/pages/screen-creation/index"),
            import("../src/lib/canvas/canvas-project-domain"),
            import("../src/types/canvas"),
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/lib/canvas/irregular-screen-workflow"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/pages/screen-creation/use-screen-creation-scenes"),
            import("../src/services/irregular-screen-refinement-task"),
        ]);
        const uv = { storageKey: "resource:uv", width: 1280, height: 720 };
        const draft = { ...workflow.emptyScreenWorkflow().drafts.main, step: 5 as const, size: "1280x720", model, uv, selectedVersionId: "base" };
        const id = storage.createScreenProject("切换精修草稿", draft);
        const base = { ...uv, storageKey: "resource:frame" };
        const image = createCanvasNode(
            CanvasNodeType.Image,
            { x: 200, y: 80 },
            {
                status: "success",
                assetId: "image",
                taskId: "base",
                storageKey: base.storageKey,
                naturalWidth: base.width,
                naturalHeight: base.height,
                screenVersionSnapshot: { draft, prompt: "original", modelLabel: "F.1", createdAt: "2026-01-01" },
            },
        );
        useCanvasStore.getState().updateProject(id, { nodes: [image] });
        const fork = storage.forkScreenProjectDraft(id, "base");
        storage.updateScreenProjectDraft(id, { ...draft, sourceVersionId: "base" }, fork);
        storage.switchScreenProjectDraft(id, "main");
        storage.updateScreenProjectRefinement(id, "base", () => ({ id: "run", status: "awaiting-prompt", plan: { editPrompt: "柔光", summary: "柔光" }, textModel: "vision", imageModel: "image", base, rounds: [] }));
        const load = spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => useCanvasStore.getState().openProject(id)!);
        const readiness = spyOn(ready, "useScreenCreationReadiness").mockReturnValue({ ready: true, syncFailed: false });
        const models = spyOn(refinementTask, "pickScreenRefinementModels").mockReturnValue({ imageModels: ["image"], textModels: ["vision"] });
        const host = document.body.appendChild(document.createElement("div"));
        const root = createRoot(host);
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        const field = () => host.querySelector<HTMLTextAreaElement>(".screen-refinement-review textarea")!;
        const composition = () => host.querySelector<HTMLInputElement>('input[value="composition"]')!;
        const changeDraft = async (key: string) => {
            const label = key === "main" ? "主草稿" : "基于 V01 的修改稿";
            const select = host.querySelector<HTMLElement>(".screen-draft-picker")!;
            await act(async () => {
                select.dispatchEvent(new dom.MouseEvent("mousedown", { bubbles: true, button: 0 }));
            });
            const option = [...document.querySelectorAll<HTMLElement>(".ant-select-item-option")].find((node) => node.textContent?.includes(label));
            expect(option).toBeDefined();
            await act(async () => option!.click());
            expect(host.querySelector(".screen-draft-picker")?.textContent).toContain(label);
        };
        const write = (text: string) =>
            act(async () => {
                Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!.call(field(), text);
                field().dispatchEvent(new dom.Event("input", { bubbles: true }));
            });
        try {
            await act(async () =>
                root.render(
                    <QueryClientProvider client={client}>
                        <MemoryRouter initialEntries={["/screen-creation/" + id]}>
                            <Routes>
                                <Route path="/screen-creation/:canvasId" element={<ScreenCreationPage />} />
                            </Routes>
                        </MemoryRouter>
                    </QueryClientProvider>,
                ),
            );
            expect(field().value).toBe("");
            await write("暖光只照左边");
            expect(composition().checked).toBe(false);
            await changeDraft(fork);
            expect(field().value).toBe("");
            await write("从右侧打冷光");
            await changeDraft("main");
            expect(field().value).toBe("暖光只照左边");
            await changeDraft(fork);
            expect(field().value).toBe("从右侧打冷光");
        } finally {
            await act(async () => root.unmount());
            client.clear();
            host.remove();
            models.mockRestore();
            readiness.mockRestore();
            load.mockRestore();
        }
    });

    test("同一底图只生成一次精修建议，之后提交用户文字并保留历史版本", async () => {
        const [{ createCanvasNode }, { CanvasNodeType }, storage, workflow, { useCanvasStore }, sync, refinementTask, refinementService, { runBackendGenerationTask }] = await Promise.all([
            import("../src/lib/canvas/canvas-project-domain"),
            import("../src/types/canvas"),
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/lib/canvas/irregular-screen-workflow"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/services/irregular-screen-refinement-task"),
            import("../src/services/irregular-screen-refinement"),
            import("../src/services/api/generation-task"),
        ]);
        const frame = { width: 1280, height: 720 };
        const uv = { ...frame, storageKey: "resource:restart-uv" };
        const mask = { ...frame, storageKey: "resource:restart-mask" };
        const originalSubject = { width: 4096, height: 6144, bytes: 40 * 1024 * 1024, storageKey: "resource:restart-original-subject" };
        const preparedSubject = { width: 512, height: 768, bytes: 1024 * 1024, storageKey: "resource:restart-prepared-subject" };
        const base = { ...frame, storageKey: "resource:restart-base" };
        const baseVersionId = "restart-base";
        const imageModel = "screen-channel::gpt-image-2";
        const replacementImageModel = "screen-channel::replacement-image";
        const replacementTextModel = "screen-channel::replacement-vision";
        const textModel = "screen-channel::vision";
        const emptyDraft = workflow.emptyScreenWorkflow().drafts.main;
        const draft = { ...emptyDraft, step: 5 as const, size: "1280x720", model, uv, originalUV: uv, mask, subjectOriginal: originalSubject, subject: preparedSubject, fields: { ...emptyDraft.fields, legacyPrompt: "八音盒", useSubject: true } };
        const id = storage.createScreenProject("再次精修", draft);
        const optimizedPositive = "A brass music box on a dark walnut pedestal, lit from the rear.";
        const optimizedNegative = "Mirror reflections.";
        const expectedInputs = { projectId: id, baseVersionId, uv, mask, subject: preparedSubject, frame, brief: `八音盒\n\nFinal creative prompt:\n${optimizedPositive}\n\nNegative prompt used for the base image:\n${optimizedNegative}` };
        const project = () => useCanvasStore.getState().openProject(id)!;
        const node = createCanvasNode(
            CanvasNodeType.Image,
            { x: 0, y: 0 },
            {
                taskId: baseVersionId,
                status: "success",
                assetId: "base-asset",
                storageKey: base.storageKey,
                naturalWidth: frame.width,
                naturalHeight: frame.height,
                screenVersionSnapshot: { draft, prompt: optimizedPositive, negativePrompt: optimizedNegative, modelLabel: "Base", createdAt: "2026-12-01" },
            },
        );
        useCanvasStore.getState().updateProject(id, { nodes: [node] });
        let persisted = structuredClone(project());
        const load = spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        const save = spyOn(sync, "saveRemoteUserDataNow").mockImplementation(async () => {
            persisted = structuredClone(project());
        });
        const models = spyOn(refinementTask, "pickScreenRefinementModels").mockReturnValue({ imageModels: [model, imageModel], textModels: [textModel] });
        const selection = { imageModel, textModel };
        const replacement = { imageModel: replacementImageModel, textModel: replacementTextModel };
        const plan = { summary: "边框反光过强", editPrompt: "Soften the frame highlights." };
        const editPrompt = "Soften the frame highlights and preserve the brass finish.";
        const nextPrompt = "Keep the brass finish and add a subtle reflection.";
        const overlongPrompt = "调整灯光".repeat(1000);
        const grokModel = "grok-imagine-image-quality";
        const grokConfig = { ...config, model: grokModel, channels: [configModule.createModelChannel({ ...channel, interfaceType: "grok-image", models: [grokModel], modelCosts: [] })] };
        const firstImage = { ...frame, storageKey: "resource:first-refined" };
        const refine = spyOn(refinementService, "runScreenRefinement")
            .mockImplementationOnce(async (_config, input, run, _signal, saveCheckpoint) => {
                expect(input).toMatchObject(expectedInputs);
                expect(run).toMatchObject({ imageModel, textModel, base, status: "running", rounds: [], referenceMode: "multi", manual: true });
                const next = { ...run, status: "awaiting-prompt" as const, plan };
                await saveCheckpoint(run, next);
                return next;
            })
            .mockImplementationOnce(async (_config, input, run, signal) => {
                expect(input).toMatchObject(expectedInputs);
                expect(run).toMatchObject({ status: "running", manual: true, rounds: [{ round: 1, editPrompt }] });
                expect(run.plan).toBeUndefined();
                expect(persisted.creationScene!.workflow!.refinements?.[baseVersionId]).toEqual(run);
                signal.throwIfAborted();
                return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
            })
            .mockImplementationOnce(async (_config, input, run, _signal, saveCheckpoint) => {
                expect(input).toMatchObject(expectedInputs);
                expect(run.referenceMode).toBe("multi");
                const next = { ...run, status: "complete" as const, bestRound: 1, rounds: [{ ...run.rounds[0], image: firstImage, outcome: "accepted" as const }] };
                await saveCheckpoint(run, next);
                return next;
            })
            .mockImplementationOnce(async (_config, _input, run, signal) => {
                const unexpected = () => {
                    throw new Error("超限提示词不能创建任务");
                };
                await runBackendGenerationTask({ projectId: id, mode: "image", prompt: run.rounds[0].editPrompt, config: grokConfig, signal }, { createTask: unexpected, waitTask: unexpected, createId: unexpected });
                throw new Error("超限提示词应在提交前被拒绝");
            })
            .mockImplementationOnce(async (_config, input, run, _signal, saveCheckpoint) => {
                expect(input).toMatchObject(expectedInputs);
                expect(run).toMatchObject({ ...replacement, status: "running", base, manual: true, rounds: [{ round: 1, editPrompt: nextPrompt }] });
                expect(run.id).not.toBe(refine.mock.calls[2][2].id);
                expect(persisted.creationScene!.workflow!.refinements?.[baseVersionId]).toEqual(run);
                const image = { ...frame, storageKey: "resource:next-refined" };
                const next = { ...run, status: "complete" as const, bestRound: 1, rounds: [{ ...run.rounds[0], image, outcome: "accepted" as const }] };
                await saveCheckpoint(run, next);
                return next;
            });
        const path = "/screen-creation/" + id + "?review=1&version=" + encodeURIComponent(baseVersionId);
        try {
            await withScreen(path, async (screen) => {
                expect(screen().refinement?.free).toBe(true);
                await act(async () => screen().refinement!.onFreeChange!(false));
                expect(screen().selectedResultId).toBe(baseVersionId);
                expect(screen().refinement?.run).toBeUndefined();
                expect(models.mock.calls.at(-1)?.slice(1)).toEqual([frame, 4, preparedSubject.bytes, 5, preparedSubject.bytes]);
                expect(screen().refinement?.models).toEqual([imageModel]);
                expect(screen().refinement?.textModels).toEqual([textModel]);
                await act(async () => screen().refinement?.onStart({ imageModel, textModel: "unavailable" }));
                expect(screen().error).toContain("评估文本模型已不可用");
                expect(refine).not.toHaveBeenCalled();
                await act(async () => screen().refinement?.onStart(selection));
                expect(screen().busy).toBe(false);
                expect(refine).toHaveBeenCalledTimes(1);
                expect(persisted.creationScene!.workflow!.refinements?.[baseVersionId]).toMatchObject({ status: "awaiting-prompt", referenceMode: "multi", plan, rounds: [] });
            });
            useCanvasStore.setState({ projects: [persisted] });
            await withScreen(path, async (screen) => {
                expect(screen().refinement?.free).toBe(true);
                await act(async () => screen().refinement!.onFreeChange!(false));
                expect(screen().refinement?.run).toMatchObject({ status: "awaiting-prompt", plan, rounds: [] });
                await act(async () => screen().refinement?.onResume());
                await act(async () => screen().refinement?.onStart(selection));
                expect(refine).toHaveBeenCalledTimes(1);
                await act(async () => screen().refinement?.onSubmitPrompt("   ", selection));
                expect(screen().error).toContain("请填写精修提示词");
                expect(refine).toHaveBeenCalledTimes(1);
                await act(async () => screen().refinement?.onSubmitPrompt(`  ${editPrompt}  `, selection));
                expect(screen().busy).toBe(true);
                expect(refine).toHaveBeenCalledTimes(2);
            });
            expect(refine.mock.calls[1][3].aborted).toBe(true);
            useCanvasStore.setState({ projects: [persisted] });
            models.mockClear();
            await withScreen(path, async (screen) => {
                const savedRun = screen().refinement!.run!;
                expect(savedRun.id).toBeTruthy();
                expect(savedRun).toMatchObject({ status: "running", textModel, referenceMode: "multi" });
                expect(models.mock.calls.at(-1)?.slice(1)).toEqual([frame, 4, preparedSubject.bytes, 5, preparedSubject.bytes]);
                await act(async () => screen().refinement?.onResume());
                expect(refine).toHaveBeenCalledTimes(3);
                expect(refine.mock.calls[2][2]).toEqual(savedRun);
                const firstVersion = workflow.screenRefinementRoundId(baseVersionId, 1, savedRun.id);
                expect(screen().selectedResultId).toBe(firstVersion);
                expect(screen().results.find(({ id }) => id === firstVersion)?.snapshot?.prompt).toBe(editPrompt);
                await act(async () => {
                    storage.setScreenProjectDelivery(id, firstVersion);
                    await sync.saveRemoteUserDataNow(id);
                });
            });
            useCanvasStore.setState({ projects: [persisted] });
            storage.updateScreenProjectRefinement(id, baseVersionId, (run) => ({ ...run!, base: { ...base, storageKey: "image:imported-base" } }));
            models.mockReturnValue({ imageModels: [model, replacementImageModel], textModels: [replacementTextModel] });
            await withScreen(path, async (screen) => {
                await act(async () => screen().refinement!.onFreeChange!(false));
                const previous = screen().refinement!.run!;
                expect(previous).toMatchObject({ status: "complete", rounds: [{ editPrompt }] });
                const firstVersion = workflow.screenRefinementRoundId(baseVersionId, 1, previous.id);
                expect(screen().refinement?.models).toEqual([replacementImageModel]);
                expect(screen().refinement?.textModels).toEqual([replacementTextModel]);
                await act(async () => screen().refinement?.onStart(replacement));
                expect(refine).toHaveBeenCalledTimes(3);
                save.mockImplementationOnce(async () => {
                    storage.updateScreenProjectRefinement(id, baseVersionId, (run) => ({ ...run!, base }));
                    persisted = structuredClone(project());
                });
                await act(async () => screen().refinement?.onSubmitPrompt(overlongPrompt, replacement));
                expect(refine).toHaveBeenCalledTimes(4);
                expect(screen().error).toContain("超过上游 8000 字节限制");
                expect(screen().refinement?.run).toMatchObject({ status: "failed", rounds: [{ editPrompt: overlongPrompt }] });
                await act(async () => screen().refinement?.onSubmitPrompt(nextPrompt, replacement));
                expect(refine).toHaveBeenCalledTimes(5);
                const newVersion = workflow.screenRefinementRoundId(baseVersionId, 1, screen().refinement!.run!.id);
                expect(screen().selectedResultId).toBe(newVersion);
                expect(screen().results.map((result) => result.id)).toEqual([newVersion, firstVersion, baseVersionId]);
                expect(screen().results.find(({ id }) => id === newVersion)?.snapshot?.prompt).toBe(nextPrompt);
                expect(screen().results.find((result) => result.id === firstVersion)?.storageKey).toBe(firstImage.storageKey);
                expect(screen().deliveryId).toBe(firstVersion);
            });
        } finally {
            load.mockRestore();
            save.mockRestore();
            models.mockRestore();
            refine.mockRestore();
        }
    });

    test.each([false, true])("首轮手写精修提示词直接提交，失败后从原图对位检查点继续（仅蒙版 %s）", async (maskOnly) => {
        const [{ createCanvasNode }, { CanvasNodeType }, storage, workflow, { useCanvasStore }, sync, refinementTask, refinementService] = await Promise.all([
            import("../src/lib/canvas/canvas-project-domain"),
            import("../src/types/canvas"),
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/lib/canvas/irregular-screen-workflow"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/services/irregular-screen-refinement-task"),
            import("../src/services/irregular-screen-refinement"),
        ]);
        const baseId = "direct-edit-base";
        const uv = { width: 2026, height: 1035, storageKey: "resource:direct-edit-uv" };
        const rawImage = { width: 1824, height: 1024, storageKey: "resource:direct-edit-raw" };
        const mask = { ...uv, storageKey: "resource:display-mask" };
        const structure = maskOnly ? { uv: mask, mask, maskSource: "standalone" as const } : { uv };
        const draft = { ...workflow.emptyScreenWorkflow().drafts.main, step: 5 as const, size: "1280x720", model, ...structure };
        const id = storage.createScreenProject("首次手写精修", draft);
        const node = createCanvasNode(
            CanvasNodeType.Image,
            { x: 0, y: 0 },
            {
                taskId: baseId,
                status: "success",
                assetId: "direct-edit-asset",
                storageKey: "resource:direct-edit-base",
                naturalWidth: 1280,
                naturalHeight: 720,
                screenVersionSnapshot: { draft, prompt: "Original", modelLabel: "Base", createdAt: "2026-12-01" },
            },
        );
        useCanvasStore.getState().updateProject(id, { nodes: [node] });
        const selection = { imageModel: "screen-channel::image", textModel: "screen-channel::vision", editMode: "composition" as const };
        const editPrompt = "把熊猫移到前景，校正地面透视";
        const load = spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => useCanvasStore.getState().openProject(id)!);
        const save = spyOn(sync, "saveRemoteUserDataNow").mockResolvedValue();
        const alternate = "screen-channel::alternate-vision";
        const models = spyOn(refinementTask, "pickScreenRefinementModels").mockReturnValue({ imageModels: [selection.imageModel], textModels: [selection.textModel, alternate] });
        const refine = spyOn(refinementService, "runScreenRefinement")
            .mockImplementationOnce(async (_config, _input, run, _signal, saveCheckpoint) => {
                const next = { ...run, status: "failed" as const, rounds: [{ ...run.rounds[0], rawImage, outcome: "rejected" as const }] };
                await saveCheckpoint(run, next);
                return next;
            })
            .mockImplementationOnce(async (_config, _input, run) => run);
        try {
            await withScreen(`/screen-creation/${id}?review=1&version=${baseId}`, async (screen) => {
                expect(screen().refinement?.free).toBe(true);
                await act(async () => screen().refinement!.onFreeChange!(false));
                await act(async () => screen().refinement!.onSubmitPrompt(editPrompt, selection));
                expect(refine.mock.calls[0][1].uv).toEqual(maskOnly ? undefined : uv);
                expect(refine.mock.calls[0][1].mask).toEqual(maskOnly ? mask : undefined);
                expect(refine.mock.calls[0][2]).toMatchObject({ ...selection, manual: true, status: "running", rounds: [{ round: 1, editPrompt }] });
                await act(async () => screen().refinement!.onRetryRegistration!("unavailable"));
                expect(screen().refinement?.run?.status).toBe("failed");
                expect(screen().error).toContain("所选评估文本模型无法校对");
                expect(refine).toHaveBeenCalledTimes(1);
                await act(async () => screen().refinement!.onRetryRegistration!(alternate));
                const retry = refine.mock.calls[1][2];
                expect(refine.mock.calls[1][1]).toEqual(refine.mock.calls[0][1]);
                expect(retry).toMatchObject({ ...selection, textModel: alternate, id: refine.mock.calls[0][2].id, status: "running", rounds: [{ round: 1, editPrompt, rawImage }] });
                expect(screen().refinement?.run?.textModel).toBe(alternate);
                expect(retry.rounds[0].outcome).toBeUndefined();
                expect(screen().refinement?.onRetryRegistration).toBeUndefined();
            });
        } finally {
            load.mockRestore();
            save.mockRestore();
            models.mockRestore();
            refine.mockRestore();
        }
    });

    test("精修原图对位中断后可结束本轮，保留原图和手稿，重新提交才创建新任务", async () => {
        const [{ createCanvasNode }, { CanvasNodeType }, storage, workflow, { useCanvasStore }, sync, task, service] = await Promise.all([
            import("../src/lib/canvas/canvas-project-domain"),
            import("../src/types/canvas"),
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/lib/canvas/irregular-screen-workflow"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/services/irregular-screen-refinement-task"),
            import("../src/services/irregular-screen-refinement"),
        ]);
        const baseId = "interrupted-base";
        const base = { width: 1280, height: 720, storageKey: "resource:interrupted-base" };
        const rawImage = { width: 1824, height: 1024, storageKey: "resource:interrupted-raw" };
        const draft = { ...workflow.emptyScreenWorkflow().drafts.main, step: 5 as const, size: "1280x720", model, uv: { ...base, storageKey: "resource:uv" } };
        const id = storage.createScreenProject("原图对位中断", draft);
        const node = createCanvasNode(
            CanvasNodeType.Image,
            { x: 0, y: 0 },
            {
                taskId: baseId,
                status: "success",
                assetId: "interrupted-asset",
                storageKey: base.storageKey,
                naturalWidth: base.width,
                naturalHeight: base.height,
                screenVersionSnapshot: { draft, prompt: "Original", modelLabel: "Base", createdAt: "2026-12-01" },
            },
        );
        useCanvasStore.getState().updateProject(id, { nodes: [node] });
        const selection = { imageModel: "image", textModel: "vision", editMode: "composition" as const };
        const editPrompt = "把熊猫移到前景";
        const route = `/screen-creation/${id}?review=1&version=${baseId}`;
        const project = () => useCanvasStore.getState().openProject(id)!;
        const load = spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        const save = spyOn(sync, "saveRemoteUserDataNow").mockResolvedValue();
        const models = spyOn(task, "pickScreenRefinementModels").mockReturnValue({ imageModels: ["image"], textModels: ["vision"] });
        const refine = spyOn(service, "runScreenRefinement")
            .mockImplementationOnce(async (_config, _input, run, _signal, saveCheckpoint) => {
                await saveCheckpoint(run, { ...run, rounds: [{ ...run.rounds[0], rawImage }] });
                throw new Error("读取线稿失败");
            })
            .mockImplementation(async (_config, _input, run) => run);
        try {
            await withScreen(route, async (screen) => {
                expect(screen().refinement?.free).toBe(true);
                await act(async () => screen().refinement!.onFreeChange!(false));
                await act(async () => screen().refinement!.onSubmitPrompt(editPrompt, selection));
                expect(screen().error).toContain("对位阶段中断。读取线稿失败");
                expect(screen().refinement?.onEndRound).toBeDefined();
            });
            models.mockReturnValue({ imageModels: [], textModels: [] });
            await withScreen(route, async (screen) => {
                const end = screen().refinement!.onEndRound!;
                await act(async () => storage.updateScreenProjectRefinement(id, baseId, (run) => ({ ...run!, textModel: "other" })));
                await act(async () => end());
                expect(screen().error).toContain("精修进度已在其他位置更新");
                expect(screen().refinement?.run?.status).toBe("running");
                await act(async () => screen().refinement!.onEndRound!());
                expect(screen().refinement?.run).toMatchObject({ status: "stopped", textModel: "other", rounds: [{ editPrompt, rawImage }] });
                expect(screen().refinement?.run?.rounds[0].outcome).toBeUndefined();
                expect(screen().refinement?.onEndRound).toBeUndefined();
                expect(screen().refinement?.onRetryRegistration).toBeUndefined();
                expect(refine).toHaveBeenCalledTimes(1);
            });
            models.mockReturnValue({ imageModels: ["image"], textModels: ["vision"] });
            await withScreen(route, async (screen) => {
                await act(async () => screen().refinement!.onFreeChange!(false));
                const previous = screen().refinement!.run!;
                expect(workflow.screenRefinementPrompt(previous)).toBe(editPrompt);
                await act(async () => screen().refinement!.onSubmitPrompt("校正地面透视", selection));
                expect(refine).toHaveBeenCalledTimes(2);
                expect(refine.mock.calls[1][2]).toMatchObject({ base, rounds: [{ round: 1, editPrompt: "校正地面透视" }] });
                expect(refine.mock.calls[1][2].id).not.toBe(previous.id);
                expect(project().creationScene!.workflow!.refinementHistory?.[baseId]).toEqual([previous]);
                expect(screen().results.find((result) => result.storageKey === rawImage.storageKey)?.refinementRawOnly).toBe(true);
                expect(screen().refinement?.onEndRound).toBeUndefined();
            });
        } finally {
            load.mockRestore();
            save.mockRestore();
            models.mockRestore();
            refine.mockRestore();
        }
    });

    test.each([
        { referenceMode: "multi" as const, capacity: 5, required: 6 },
        { referenceMode: "multi" as const, capacity: 6, required: 6 },
        { referenceMode: "multi" as const, capacity: 5, required: 5, sameAsBase: true },
        { referenceMode: undefined, capacity: 4, required: 4 },
    ])("历史多轮对位按已通过图和原任务的必需素材筛选评估模型 %o", async ({ referenceMode, capacity, required, sameAsBase }) => {
        const [{ createCanvasNode }, { CanvasNodeType }, storage, workflow, { useCanvasStore }, sync, task, service] = await Promise.all([
            import("../src/lib/canvas/canvas-project-domain"),
            import("../src/types/canvas"),
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/lib/canvas/irregular-screen-workflow"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/services/irregular-screen-refinement-task"),
            import("../src/services/irregular-screen-refinement"),
        ]);
        const baseId = "retry-base";
        const image = (name: string) => ({ width: 1280, height: 720, storageKey: "resource:" + name });
        const base = image(baseId);
        const original = workflow.emptyScreenWorkflow().drafts.main;
        const draft = { ...original, step: 5 as const, size: "1280x720", model, uv: image("uv"), mask: image("mask"), subject: image("subject"), fields: { ...original.fields, useSubject: true } };
        const id = storage.createScreenProject("历史对位", draft);
        const node = createCanvasNode(
            CanvasNodeType.Image,
            { x: 0, y: 0 },
            {
                taskId: baseId,
                status: "success",
                assetId: "retry-asset",
                storageKey: base.storageKey,
                naturalWidth: base.width,
                naturalHeight: base.height,
                screenVersionSnapshot: { draft, prompt: "Original", modelLabel: "Base", createdAt: "2026-12-01" },
            },
        );
        useCanvasStore.getState().updateProject(id, { nodes: [node] });
        const rawImage = image("raw");
        storage.updateScreenProjectRefinement(id, baseId, () => ({
            id: "failed",
            referenceMode,
            imageModel: "retired",
            textModel: "old",
            base,
            status: "failed",
            bestRound: 1,
            rounds: [
                { round: 1, editPrompt: "First", image: sameAsBase ? base : image("accepted"), outcome: "accepted" },
                { round: 2, editPrompt: "Second", rawImage, outcome: "rejected" },
            ],
        }));
        const load = spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => useCanvasStore.getState().openProject(id)!);
        const save = spyOn(sync, "saveRemoteUserDataNow").mockResolvedValue();
        const models = spyOn(task, "pickScreenRefinementModels").mockImplementation((_config, _frame, count = 1, _bytes, minimum = count + 2) => ({ imageModels: [], textModels: minimum <= capacity ? ["vision"] : [] }));
        const refine = spyOn(service, "runScreenRefinement").mockImplementation(async (_config, _input, run) => run);
        try {
            await withScreen(`/screen-creation/${id}?review=1&version=${baseId}`, async (screen) => {
                expect(models.mock.calls.at(-1)?.[4]).toBe(required);
                expect(screen().refinement?.textModels).toEqual(capacity >= 5 ? ["vision"] : []);
                expect(screen().refinement?.models).toEqual([]);
                if (capacity < required) {
                    expect(screen().refinement?.onRetryRegistration).toBeUndefined();
                    expect(screen().refinement?.run?.status).toBe("failed");
                    expect(refine).not.toHaveBeenCalled();
                    return;
                }
                expect(screen().refinement?.retryTextModels).toEqual(["vision"]);
                await act(async () => screen().refinement!.onRetryRegistration!("vision"));
                const retry = refine.mock.calls[0][2];
                expect(retry).toMatchObject({ imageModel: "retired", textModel: "vision", bestRound: 1, status: "running" });
                expect(retry.rounds[1]).toMatchObject({ round: 2, rawImage, editPrompt: "Second" });
            });
        } finally {
            load.mockRestore();
            save.mockRestore();
            models.mockRestore();
            refine.mockRestore();
        }
    });

    test("更换精修模型保留已有轮次的模型和下一轮的来源版本", async () => {
        const [{ createCanvasNode }, { CanvasNodeType }, storage, workflow, { useCanvasStore }, sync, refinementTask, refinementService] = await Promise.all([
            import("../src/lib/canvas/canvas-project-domain"),
            import("../src/types/canvas"),
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/lib/canvas/irregular-screen-workflow"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/services/irregular-screen-refinement-task"),
            import("../src/services/irregular-screen-refinement"),
        ]);
        const frame = { width: 1280, height: 720 };
        const uv = { ...frame, storageKey: "resource:change-model-uv" };
        const base = { ...frame, storageKey: "resource:change-model-base" };
        const first = { ...frame, storageKey: "resource:change-model-first" };
        const second = { ...frame, storageKey: "resource:change-model-second" };
        const baseId = "change-model-base";
        const oldModel = "screen-channel::old-refiner";
        const newModel = "screen-channel::new-refiner";
        const textModel = "screen-channel::vision";
        const draft = { ...workflow.emptyScreenWorkflow().drafts.main, step: 5 as const, size: "1280x720", model, uv };
        const id = storage.createScreenProject("更换精修模型", draft);
        const project = () => useCanvasStore.getState().openProject(id)!;
        const node = createCanvasNode(
            CanvasNodeType.Image,
            { x: 0, y: 0 },
            {
                taskId: baseId,
                status: "success",
                assetId: "change-model-base-asset",
                storageKey: base.storageKey,
                naturalWidth: frame.width,
                naturalHeight: frame.height,
                screenVersionSnapshot: { draft, prompt: "Original", modelLabel: "Base", createdAt: "2026-12-01" },
            },
        );
        useCanvasStore.getState().updateProject(id, { nodes: [node] });
        storage.updateScreenProjectRefinement(id, baseId, () => ({
            id: "resume-run",
            referenceMode: "multi",
            imageModel: oldModel,
            textModel,
            base,
            status: "running",
            bestRound: 1,
            rounds: [
                { round: 1, editPrompt: "First prompt", image: first, outcome: "accepted" },
                { round: 2, editPrompt: "Second prompt" },
            ],
        }));
        const load = spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        const save = spyOn(sync, "saveRemoteUserDataNow").mockResolvedValue();
        const models = spyOn(refinementTask, "pickScreenRefinementModels").mockReturnValue({ imageModels: [newModel], textModels: [textModel] });
        const refine = spyOn(refinementService, "runScreenRefinement")
            .mockRejectedValueOnce(new refinementTask.ScreenRefinementModelUnavailableError("image", "原模型已不可用"))
            .mockImplementationOnce(async (_config, _input, run, _signal, saveCheckpoint) => {
                const next = { ...run, status: "complete" as const, bestRound: 2, rounds: [run.rounds[0], { ...run.rounds[1], image: second, outcome: "accepted" as const }] };
                await saveCheckpoint(run, next);
                return next;
            });
        try {
            await withScreen(`/screen-creation/${id}?review=1&version=${baseId}`, async (screen) => {
                await act(async () => screen().refinement?.onResume());
                expect(screen().refinement?.replacement?.models).toEqual([newModel]);
                await act(async () => screen().refinement?.replacement?.onReplace(newModel));
                expect(refine).toHaveBeenCalledTimes(2);
                const firstVersion = workflow.screenRefinementRoundId(baseId, 1, "resume-run");
                const secondVersion = workflow.screenRefinementRoundId(baseId, 2, "resume-run");
                expect(screen().results.find(({ id }) => id === firstVersion)?.snapshot).toMatchObject({ modelLabel: oldModel, draft: { sourceVersionId: baseId } });
                expect(screen().results.find(({ id }) => id === secondVersion)?.snapshot).toMatchObject({ modelLabel: newModel, draft: { sourceVersionId: firstVersion } });
                expect(screen().selectedResultId).toBe(secondVersion);
                await act(async () => screen().openCanvas());
                expect(
                    useCanvasStore
                        .getState()
                        .openProject(id)
                        ?.nodes.some((node) => node.metadata?.storageKey === second.storageKey),
                ).toBe(true);
            });
        } finally {
            load.mockRestore();
            save.mockRestore();
            models.mockRestore();
            refine.mockRestore();
        }
    });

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

    test("查看历史保留草稿进度，修改场景不覆盖手稿，恢复分步后使用新场景", async () => {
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
            expect(screen().prompt).toBe("a city at night");
            await act(async () => screen().onFieldsChange({ promptOverride: "", manualPrompt: false }));
            expect(screen().prompt).toContain("sunlit square");
            expect(project().creationScene!.workflow!.drafts.main.fields.promptOverride).toBe("");
        });
    });

    test("Agent 历史与交付不会改动创作模式和草稿", async () => {
        const [{ createCanvasNode }, { CanvasNodeType }, { createScreenProject }, { emptyScreenWorkflow }, { useCanvasStore }, sync] = await Promise.all([
            import("../src/lib/canvas/canvas-project-domain"),
            import("../src/types/canvas"),
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/lib/canvas/irregular-screen-workflow"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
        ]);
        const uv = { storageKey: "resource:screen-structure", width: 1280, height: 720 };
        const draft = { ...emptyScreenWorkflow().drafts.main, step: 4 as const, model, uv, size: "1280x720", selectedVersionId: "base-b" };
        const id = createScreenProject("两种创作方式", draft, true);
        const project = () => useCanvasStore.getState().openProject(id)!;
        const nodes = ["base-a", "base-b"].map((taskId, i) =>
            createCanvasNode(
                CanvasNodeType.Image,
                { x: i * 500, y: 0 },
                {
                    taskId,
                    status: "success",
                    assetId: "asset-" + taskId,
                    storageKey: "resource:" + taskId,
                    naturalWidth: 1280,
                    naturalHeight: 720,
                    screenVersionSnapshot: { draft, prompt: "theme", modelLabel: "Base", createdAt: "2026-12-01" },
                },
            ),
        );
        useCanvasStore.getState().updateProject(id, { nodes });
        const load = spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        const save = spyOn(sync, "saveRemoteUserDataNow").mockImplementation(async () => {});
        const path = "/screen-creation/" + id;
        try {
            await withScreen(path + "?mode=agent", async (screen) => {
                expect(screen().agent?.active).toBe(true);
                await act(async () => screen().onFieldsChange({ productionStyle: "3D卡通", styleTags: ["可爱", "海底"], scene: "小海豚", action: "跃出水面", atmosphere: "欢快" }));
                await act(async () => screen().openHistory());
                await act(async () => screen().setSelectedResultId("base-a"));
                await act(async () => screen().resumeDraft!());
                expect(screen().agent?.active).toBe(true);
                expect(screen().selectedResultId).toBe("base-b");
                await act(async () => screen().openHistory());
                await act(async () => screen().setSelectedResultId("base-a"));
                await act(async () => screen().goStep(3));
                expect(screen().resumeDraft).toBeUndefined();
                expect(screen().agent?.active).toBe(true);
                expect(project().creationScene!.workflow!.agentMode).toBe(true);
                await act(async () => screen().openDelivery!("base-a"));
                expect(screen().step).toBe(6);
                expect(screen().selectedResultId).toBe("base-a");
                await act(async () => screen().resumeDraft!());
                expect(screen().agent?.active).toBe(true);
            });
            await withScreen(path, async (screen, _upload, location) => {
                expect(screen().agent?.active).toBe(true);
                expect(screen().fields).toMatchObject({ productionStyle: "3D卡通", styleTags: ["可爱", "海底"], scene: "小海豚", atmosphere: "欢快" });
                save.mockRejectedValueOnce(new Error("画布尚未同步"));
                await act(async () => screen().openVersionInCanvas());
                expect(screen().error).toContain("画布尚未同步");
                expect(location()).toBe(path);
                await act(async () => screen().openVersionInCanvas());
                expect(location()).toBe("/canvas/" + id);
                expect(project().nodes).toHaveLength(2);
            });
        } finally {
            load.mockRestore();
            save.mockRestore();
        }
    });

    test("Agent 在主体与空间直接填入描述时保留旧稿的独立材质", async () => {
        const [{ createScreenProject }, { emptyScreenWorkflow }, { useCanvasStore }, sync, { screenWizardPrompt }] = await Promise.all([
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/lib/canvas/irregular-screen-workflow"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/lib/canvas/irregular-screen-fields"),
        ]);
        const draft = emptyScreenWorkflow().drafts.main;
        const uv = { storageKey: "resource:line", width: 1280, height: 720 };
        const id = createScreenProject("历史材质", { ...draft, uv, originalUV: uv, fields: { ...draft.fields, finish: "青铜拉丝", scene: "机械鲸鱼", productionStyle: "3D卡通" } }, true);
        const project = () => useCanvasStore.getState().openProject(id)!;
        const load = spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        try {
            await withScreen("/screen-creation/" + id, async (screen) => {
                expect(screen().agent?.stage).toBe("composition");
                await act(async () => screen().onFieldsChange({ space: "远处有拱门" }));
                expect(screen().prompt).toContain("远处有拱门\n屏内材质：青铜拉丝");
                const fields = project().creationScene!.workflow!.drafts.main.fields;
                expect(screenWizardPrompt(fields)).toContain("Surface finish: 青铜拉丝");
                expect(screen().agent?.stage).toBe("lighting");
            });
        } finally {
            load.mockRestore();
        }
    });

    test("已保存的场景更换光照后可以直接返回生成，并恢复新光照", async () => {
        const [{ createScreenProject }, { useCanvasStore }, sync, { emptyScreenWorkflow }] = await Promise.all([
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/lib/canvas/irregular-screen-workflow"),
        ]);
        const uv = { storageKey: "resource:lighting-uv", width: 1280, height: 720 };
        const draft = emptyScreenWorkflow().drafts.main;
        const lighting = "Cool blue rim light from the rear with a soft frontal fill.";
        const id = createScreenProject("已保存的场景", {
            ...draft,
            step: 3,
            completedSteps: [1, 2, 3, 4],
            model,
            uv,
            originalUV: uv,
            fields: { ...draft.fields, scene: "A music box", frameMaterial: "Brass", frameShape: "Arch", finish: "Matte", lighting: "Warm light", promptOverride: "A brightly lit music box" },
        });
        const project = () => useCanvasStore.getState().openProject(id)!;
        const path = "/screen-creation/" + id;
        const load = spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        try {
            await withScreen(path, async (screen) => {
                expect(screen().prompt).toBe("A brightly lit music box");
                await act(async () => screen().onFieldsChange({ lighting }));
                expect(screen().completedSteps).toEqual([1, 2]);
                await act(async () => screen().goStep(4));
                expect(screen().canGenerate, screen().disabledReason).toBe(true);
                expect(screen().prompt).toBe("A brightly lit music box");
            });
            await withScreen(path, async (screen) => {
                expect(screen().step).toBe(4);
                expect(screen().fields.lighting).toBe(lighting);
                expect(screen().prompt).toBe("A brightly lit music box");
                await act(async () => screen().onFieldsChange({ promptOverride: "", manualPrompt: false }));
                expect(screen().prompt).toContain(lighting);
                expect(screen().completedSteps).toEqual([1, 2]);
                await act(async () => screen().goStep(3));
                await act(async () => screen().onFieldsChange({ frameShape: "Square" }));
                await act(async () => screen().goStep(4));
                expect(screen().canGenerate, screen().disabledReason).toBe(true);
                expect(screen().prompt).toContain("Square");
                expect(screen().prompt).toContain("屏内材质：Matte");
                await act(async () => screen().onFieldsChange({ space: "地面为白色石材", finish: undefined }));
                expect(screen().prompt).not.toContain("Matte");
                expect(screen().prompt).toContain("场景描述：地面为白色石材");
            });
            await withScreen(path, async (screen) => {
                expect(screen().fields.finish).toBeUndefined();
                expect(screen().fields.space).toBe("地面为白色石材");
                expect(screen().fields.frameMaterial).toBe("Brass");
            });
        } finally {
            load.mockRestore();
        }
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

    test("上传显示范围蒙版期间同步了同尺寸的新线稿图，保留新线稿图对应的蒙版", async () => {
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
                expect(screen().error).toContain("屏幕线稿图已更换");
                expect(screen().originalUV?.storageKey).toBe("resource:uv-B");
                expect(screen().effectiveMaskStorageKey).toBe("resource:auto-B");
                expect(project().creationScene!.workflow!.drafts.main.mask?.storageKey).toBe("resource:auto-B");
            });
        } finally {
            prepareMask.mockRestore();
        }
    });

    test("Agent 补加和更换线稿保留手动蒙版，比例不符时不覆盖，移除后才使用自动蒙版", async () => {
        const [{ createScreenProject }, { emptyScreenWorkflow }, { useCanvasStore }, sync, storage] = await Promise.all([
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/lib/canvas/irregular-screen-workflow"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/services/image-storage"),
        ]);
        const mask = { storageKey: "resource:manual-mask", width: 1280, height: 720 };
        const draft = emptyScreenWorkflow().drafts.main;
        const id = createScreenProject("保留蒙版", { ...draft, model, uv: mask, mask, maskSource: "standalone" }, true);
        const project = () => useCanvasStore.getState().openProject(id)!;
        const load = spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        const sources = spyOn(screenGeneration, "saveScreenSources").mockResolvedValue(undefined);
        const blob = spyOn(storage, "getImageBlob").mockResolvedValue(new Blob(["mask"]));
        const resized = { storageKey: "resource:aligned", width: 640, height: 360, url: "" };
        const align = spyOn(wizardMedia, "prepareScreenDisplayMask").mockResolvedValue(resized);
        const path = "/screen-creation/" + id;
        try {
            await withScreen(path, async (screen, upload) => {
                await upload("1280x720");
                expect(screen().maskSource).toBe("uploaded");
                expect(screen().effectiveMaskStorageKey).toBe(mask.storageKey);
                expect(sources.mock.calls[0][1].mask?.storageKey).toBe(mask.storageKey);
            });
            await withScreen(path, async (screen, upload) => {
                const line = { ...mask, storageKey: "resource:lineB", url: "" };
                prepareUV.mockResolvedValueOnce({ original: line, control: line, mask: null, maskSource: null });
                await upload("1280x720");
                expect(screen().mask?.storageKey).toBe(line.storageKey);
                expect(screen().effectiveMaskStorageKey).toBe(mask.storageKey);
                await upload("720x1280");
                expect(screen().error).toContain("画幅比例不同");
                expect(project().creationScene!.workflow!.drafts.main).toMatchObject({ uv: { storageKey: line.storageKey }, mask, maskSource: "uploaded" });
                expect(sources).toHaveBeenCalledTimes(2);
                expect(blob).not.toHaveBeenCalled();
                await upload("640x360");
                expect(align).toHaveBeenCalledTimes(1);
                expect(blob).toHaveBeenCalledWith(mask.storageKey);
                expect(screen().effectiveMaskStorageKey).toBe(resized.storageKey);
                expect(screen().maskSource).toBe("uploaded");
                await act(async () => screen().clearDisplayMask());
                await upload("720x1280");
                expect(screen().maskSource).toBe("alpha");
                expect(screen().effectiveMaskStorageKey).toBe("resource:显示范围");
            });
        } finally {
            load.mockRestore();
            sources.mockRestore();
            blob.mockRestore();
            align.mockRestore();
        }
    });

    test("仅使用线稿图后可在重新打开的草稿中上传显示范围蒙版", async () => {
        const [{ createScreenProject }, { useCanvasStore }, sync, { emptyScreenWorkflow }] = await Promise.all([
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/lib/canvas/irregular-screen-workflow"),
        ]);
        const draft = emptyScreenWorkflow().drafts.main;
        const originalUV = { storageKey: "resource:original", width: 2560, height: 1440 };
        const uv = { storageKey: "resource:control", width: 1280, height: 720 };
        const id = createScreenProject("重新上传蒙版", { ...draft, uv, originalUV, mask: { ...uv, storageKey: "resource:auto" }, maskSource: "alpha" });
        const project = () => useCanvasStore.getState().openProject(id)!;
        const path = "/screen-creation/" + id;
        const load = spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        const file = new File(["mask"], "manual.png", { type: "image/png" });
        const prepareMask = spyOn(wizardMedia, "prepareScreenDisplayMask").mockResolvedValue({ ...uv, storageKey: "", name: file.name, url: "", blob: file });
        try {
            await withScreen(path, async (screen) => {
                expect(screen().effectiveMaskStorageKey).toBe("resource:auto");
                await act(async () => screen().clearDisplayMask());
                expect(screen().effectiveMaskStorageKey).toBeUndefined();
            });
            await withScreen(path, async (screen) => {
                expect(screen().originalUV?.storageKey).toBe(originalUV.storageKey);
                expect(screen().effectiveMaskStorageKey).toBeUndefined();
                await act(async () => screen().uploadDisplayMask(file));
                expect(prepareMask).toHaveBeenCalledWith(file, expect.objectContaining(originalUV), expect.objectContaining(uv));
                expect(screen().effectiveMaskStorageKey).toBe("resource:manual.png");
                expect(project().creationScene!.workflow!.drafts.main).toMatchObject({ uv, originalUV, mask: { storageKey: "resource:manual.png" }, maskSource: "uploaded" });
            });
        } finally {
            prepareMask.mockRestore();
            load.mockRestore();
        }
    });

    test("去掉显示蒙版后重新打开草稿，使用原线稿图提交并记录无蒙版版本", async () => {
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
        const id = createScreenProject("仅使用线稿图", { ...draft, model, fields: { ...draft.fields, legacyPrompt: "a music box" }, uv, originalUV: uv, mask: { ...uv, storageKey: "resource:matte" }, maskSource: "alpha" });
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
                await act(async () => screen().advance());
                expect(screen().canGenerate, screen().disabledReason).toBe(true);
                await act(async () => screen().generate());
                const input = save.mock.calls[0][1];
                expect(input).toMatchObject({ controlImage: uv, controlParameters: { controlType: "canny" }, size: "1280x720" });
                expect(Object.hasOwn(input, "outputMask")).toBe(false);
                expectLiblibPrompt(input.prompt, "a music box", screen().automaticPrompt!);
                expect(submit.mock.calls[0][3]?.draft).toMatchObject({ originalUV: uv, uv });
                expect(submit.mock.calls[0][3]?.draft.mask).toBeUndefined();
            });
        } finally {
            catalog.mockReturnValue(config);
            save.mockRestore();
            submit.mockRestore();
        }
    });

    test("Agent 仅蒙版起步，按草稿逐项推进，刷新后复用 F.1 双控制并记录对话位置", async () => {
        const [{ createScreenProject }, { useCanvasStore }, sync, { emptyScreenWorkflow }] = await Promise.all([
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/lib/canvas/irregular-screen-workflow"),
        ]);
        const testConfig = structuredClone(config);
        const cost = testConfig.channels[0].modelCosts![0];
        const union = "13c1e1b96ba64f9cbb2b54f89b5fe873";
        cost.defaultOptions = { ...cost.defaultOptions, family: "f1", controlNetModel: union };
        cost.capabilityConfig!.image!.controlNet = { supported: true, maxUnits: 2, baseModel: "f1", preprocessors: ["canny", "inpaint_global_harmonious"], models: [union, "31df01fc271d484ca4d496179d69a665"] };
        const catalog = spyOn(configModule, "useEffectiveConfig").mockReturnValue(testConfig);
        const draft = emptyScreenWorkflow().drafts.main;
        const id = createScreenProject("异形屏对话", { ...draft, model, completedSteps: [] }, true);
        const project = () => useCanvasStore.getState().openProject(id)!;
        const path = "/screen-creation/" + id;
        const mask = { storageKey: "resource:mask", name: "mask.png", url: "", width: 1280, height: 720 };
        const prepared = spyOn(wizardMedia, "prepareScreenDisplayMask").mockResolvedValue(mask);
        spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        const sources = spyOn(screenGeneration, "saveScreenSources").mockResolvedValue(undefined);
        const save = spyOn(screenGeneration, "saveScreenCanvas").mockImplementation(async () => project());
        const submit = spyOn(screenGeneration, "submitScreenGeneration").mockRejectedValue(new Error("已捕获提交"));
        try {
            await withScreen(path + "?mode=agent", async (screen) => {
                expect(screen().agent?.stage).toBe("structure");
                await act(async () => screen().uploadDisplayMask(new File(["mask"], mask.name, { type: "image/png" })));
                expect(prepared.mock.calls[0]).toHaveLength(1);
                expect(screen().agent?.stage).toBe("style");
                expect(screen().maskSource).toBe("standalone");
                expect(sources.mock.calls[0][1]).toMatchObject({ mask: { storageKey: mask.storageKey } });
                await act(async () => screen().agent!.skip("style"));
                expect(screen().agent?.stage).toBe("scene");
                expect(screen().canGenerate).toBe(false);
                await act(async () => screen().generate());
                expect(save).not.toHaveBeenCalled();
                await act(async () => {
                    screen().agent!.saveThread({ messages: [{ role: "user", text: "a whale" }] });
                    screen().onFieldsChange({ scene: "a whale" });
                });
                expect(screen().agent?.stage).toBe("composition");
                const { planScreenAgentSettings, screenAgentSettings } = await import("../src/pages/screen-creation/screen-agent-settings");
                expect(screenAgentSettings(screen(), screen().agent!)).not.toHaveProperty("strength");
                expect(() => planScreenAgentSettings(screen(), screen().agent!, { steps: 32, strength: 0.5 })).toThrow("控制强度");
                expect(screen().advanced.steps).not.toBe(32);
                await act(async () => planScreenAgentSettings(screen(), screen().agent!, { steps: 26, seed: 42 }).apply());
                expect(screen().advanced).toMatchObject({ steps: 26, seed: 42 });
                await act(async () => screen().agent!.skip("composition"));
                await act(async () => screen().agent!.skip("lighting"));
                expect(screen().agent?.stage).toBe("ready");
                expect(screen().step).toBe(1);
                expect(screen().completedSteps).toEqual([]);
            });
            await withScreen(path, async (screen) => {
                expect(screen().agent?.active).toBe(true);
                expect(screen().agent?.thread?.messages[0].text).toBe("a whale");
                expect(screen().advanced).toMatchObject({ steps: 26, seed: 42 });
                expect(screen().agent?.stage).toBe("ready");
                expect(screen().canGenerate, screen().disabledReason).toBe(true);
                expect(prepareWorking.mock.calls.at(-1)?.[3]).toBe("mask");
                const saving = Promise.withResolvers<ReturnType<typeof project>>();
                save.mockReturnValueOnce(saving.promise);
                let generation!: Promise<void>;
                await act(async () => {
                    generation = screen().generate();
                });
                const preparing = screen().agent!.generation!;
                expect(preparing).toMatchObject({ phase: "prepare", messageCount: 1 });
                expect(preparing.startedAt).toBeString();
                await act(async () => {
                    saving.resolve(project());
                    await generation;
                });
                expect(save.mock.calls[0][1]).toMatchObject({
                    controlImage: { storageKey: mask.storageKey },
                    outputMask: { storageKey: mask.storageKey },
                    controlParameters: { controlType: "inpaint" },
                    secondaryControlParameters: { controlType: "canny" },
                });
                expect(submit.mock.calls[0][3]).toMatchObject({ createdAt: preparing.startedAt, agentMessageCount: 1, draftId: "main", draft: { maskSource: "standalone", step: 1, completedSteps: [] } });
                expect(screen().agent!.generation).toBeUndefined();
                expect(screen().agent?.stage).toBe("ready");
                await act(async () => screen().clearDisplayMask());
                expect(screen().agent?.stage).toBe("structure");
                expect(screen().canGenerate).toBe(false);
            });
        } finally {
            catalog.mockReturnValue(config);
            prepared.mockRestore();
            sources.mockRestore();
            save.mockRestore();
            submit.mockRestore();
        }
    });

    const policyApi = await import("../src/services/api/screen-agent-models");
    const modelPolicy = spyOn(policyApi, "getScreenAgentModels");
    afterAll(() => modelPolicy.mockRestore());

    function promptTextChannel(textModels: string[]) {
        const allowed = textModels.map((name) => configModule.encodeChannelModel("prompt-text-channel", name));
        modelPolicy.mockResolvedValue({ enabled: true, allowed, default: allowed[allowed.length - 1] });
        return configModule.createModelChannel({
            id: "prompt-text-channel",
            scope: "system",
            baseUrl: "https://provider.example",
            apiKey: "system",
            interfaceType: "chat-completion",
            models: textModels,
            modelCosts: textModels.map((model, maxImages) => ({
                model,
                capability: "text",
                protocol: "chat-completion",
                billingMode: "token",
                inputTokenPriceMicrocredits: 0,
                outputTokenPriceMicrocredits: 0,
                cachedTokenPriceMicrocredits: 0,
                capabilityConfig: { version: 1, text: { contextWindowTokens: 32768, maxOutputTokens: 4096, references: { promptMaxChars: 32768, maxImages, maxImageBytes: 1024 * 1024, maxVideos: 0, maxVideoBytes: 0 } } },
            })),
        });
    }

    test("Agent 首次生图前可对照线稿和独立蒙版，附带图片遵守模型上限", async () => {
        const [{ createScreenProject }, { emptyScreenWorkflow }, { useCanvasStore }, sync, agentTask] = await Promise.all([
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/lib/canvas/irregular-screen-workflow"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/pages/screen-creation/screen-agent-task"),
        ]);
        const text = promptTextChannel(["plain", "one", "two"]);
        const choice = (name: string) => configModule.encodeChannelModel(text.id, name);
        const catalog = spyOn(configModule, "useEffectiveConfig").mockReturnValue({ ...config, channels: [channel, text], textModel: choice("two") });
        const uv = { storageKey: "resource:line", width: 1280, height: 720 };
        const id = createScreenProject("屏幕对照", { ...emptyScreenWorkflow().drafts.main, model, uv, originalUV: uv, mask: { ...uv, storageKey: "resource:mask" }, maskSource: "uploaded", size: "1280x720" }, true);
        const load = spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => useCanvasStore.getState().openProject(id)!);
        const send = spyOn(agentTask, "runScreenAgentTurn").mockResolvedValue({ reply: "可以对照这两张图。", patch: {} });
        try {
            await withScreen("/screen-creation/" + id + "?mode=agent", async (screen) => {
                expect(screen().agent!.attachments).toEqual(["线稿工作图", "显示范围蒙版"]);
                await screen().agent!.send("检查线稿和蒙版是否匹配", [], new AbortController().signal);
                const turn = send.mock.calls[0][0];
                expect(turn).toMatchObject({ hasMask: true, hasImage: false });
                expect(turn.references!.map((item) => item.role)).toEqual(["structure", "mask"]);
                expect(await Promise.all(turn.references!.map(async (item) => (await item.prepare()).storageKey))).toEqual(["resource:line", "resource:mask"]);
                await act(async () => screen().agent!.setModel(choice("one")));
                expect(screen().agent!.attachments).toEqual(["线稿工作图"]);
                await act(async () => screen().agent!.setModel(choice("plain")));
                expect(screen().agent!.attachments).toEqual([]);
            });
        } finally {
            send.mockRestore();
            load.mockRestore();
            catalog.mockReturnValue(config);
        }
    });

    test("Agent 从历史版本建立修改稿时，讨论的是该版本成图，图片名额足够时附带线稿和蒙版", async () => {
        const [{ createCanvasNode }, { CanvasNodeType }, { createScreenProject }, { emptyScreenWorkflow }, { useCanvasStore }, sync, agentTask] = await Promise.all([
            import("../src/lib/canvas/canvas-project-domain"),
            import("../src/types/canvas"),
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/lib/canvas/irregular-screen-workflow"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/pages/screen-creation/screen-agent-task"),
        ]);
        const text = promptTextChannel(["plain", "one", "two", "three"]);
        const choice = (name: string) => configModule.encodeChannelModel(text.id, name);
        const catalog = spyOn(configModule, "useEffectiveConfig").mockReturnValue({ ...config, channels: [channel, text], textModel: choice("three") });
        const uv = { storageKey: "resource:line", width: 1280, height: 720 };
        const draft = { ...emptyScreenWorkflow().drafts.main, model, uv, originalUV: uv, mask: { ...uv, storageKey: "resource:mask" }, maskSource: "uploaded" as const, size: "1280x720" };
        draft.fields.scene = "竹林";
        const id = createScreenProject("竹林转角", draft, true);
        const nodes = ["first", "second"].map((taskId, index) =>
            createCanvasNode(
                CanvasNodeType.Image,
                { x: 0, y: 0 },
                {
                    taskId,
                    status: "success",
                    assetId: "asset-" + taskId,
                    storageKey: "resource:" + taskId,
                    naturalWidth: 1280,
                    naturalHeight: 720,
                    taskCompletedAt: "2026-01-0" + (index + 1),
                    screenVersionSnapshot: { draft, draftId: "main", prompt: "Bamboo", modelLabel: "Base", createdAt: "2026-01-01" },
                },
            ),
        );
        useCanvasStore.getState().updateProject(id, { nodes });
        const load = spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => useCanvasStore.getState().openProject(id)!);
        const send = spyOn(agentTask, "runScreenAgentTurn").mockResolvedValue({ reply: "我会对照成图和线稿。", patch: {} });
        try {
            await withScreen("/screen-creation/" + id + "?mode=agent", async (screen) => {
                await act(async () => screen().editVersion("first"));
                expect(screen().agent!.attachments).toEqual(["V01 成图", "线稿工作图", "显示范围蒙版"]);
                await screen().agent!.send("转角不自然", [], new AbortController().signal);
                const turn = send.mock.calls[0][0];
                expect(turn.version).toBe("V01");
                expect(await Promise.all(turn.references!.map(async (item) => (await item.prepare()).storageKey))).toEqual(["resource:first", "resource:line", "resource:mask"]);
                await act(async () => screen().agent!.setModel(choice("one")));
                expect(screen().agent!.attachments).toEqual(["V01 成图"]);
                await act(async () => screen().agent!.setModel(choice("plain")));
                expect(screen().agent!.attachments).toEqual([]);
            });
        } finally {
            send.mockRestore();
            load.mockRestore();
            catalog.mockReturnValue(config);
        }
    });

    test("Agent 引用较早成图自由精修，保留时间线和历史，并在下一轮使用实际精修图", async () => {
        const [{ createCanvasNode }, { CanvasNodeType }, { createScreenProject }, { emptyScreenWorkflow }, { useCanvasStore }, sync, service, agentTask] = await Promise.all([
            import("../src/lib/canvas/canvas-project-domain"),
            import("../src/types/canvas"),
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/lib/canvas/irregular-screen-workflow"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/services/irregular-screen-refinement"),
            import("../src/pages/screen-creation/screen-agent-task"),
        ]);
        const text = promptTextChannel(["plain", "one", "two", "vision"]);
        const vision = configModule.encodeChannelModel(text.id, "vision");
        const visionProfile = text.modelCosts!.find((cost) => cost.model === "vision")!.capabilityConfig!;
        visionProfile.screenImageInputMaxBytes = 32 * 1024 * 1024;
        const profile = defaultImageCapabilityConfig("wangsu-images", "gpt-image-2.5-flare");
        const images = configModule.createModelChannel({
            id: "editor",
            scope: "system",
            baseUrl: "https://image.example",
            apiKey: "system",
            interfaceType: "wangsu-images",
            models: ["edit", "edit2"],
            modelCosts: ["edit", "edit2"].map((model) => ({
                model,
                capability: "image",
                protocol: "wangsu-images",
                billingMode: "fixed_request",
                unitPriceMicrocredits: 1,
                capabilityConfig: { version: 1, image: { ...profile, size: { parameter: "size", values: ["1280x720"], default: "1280x720", allowCustom: false }, references: { ...profile.references, maxImages: 4 } } },
            })),
        });
        const editor = configModule.encodeChannelModel(images.id, "edit2");
        const catalog = spyOn(configModule, "useEffectiveConfig").mockReturnValue({ ...config, channels: [channel, text, images], textModel: vision });
        const raster = { width: 1280, height: 720 };
        const uv = { storageKey: "resource:current-line", ...raster };
        const draft = { ...emptyScreenWorkflow().drafts.main, model, uv, originalUV: uv, size: "1280x720" };
        const id = createScreenProject("Agent 引用精修", draft, true);
        // 原图与蒙版大于文本模型的单图上限，但仍在后端可压缩范围内。
        const originalMask = { ...raster, storageKey: "resource:second-mask", bytes: 2 * 1024 * 1024 };
        const nodes = ["first", "second"].map((taskId, index) =>
            createCanvasNode(
                CanvasNodeType.Image,
                { x: 0, y: 0 },
                {
                    taskId,
                    status: "success",
                    assetId: "asset-" + taskId,
                    storageKey: "resource:" + taskId,
                    bytes: index ? 3 * 1024 * 1024 : undefined,
                    naturalWidth: 1280,
                    naturalHeight: 720,
                    taskCompletedAt: "2026-01-0" + (index + 1),
                    screenVersionSnapshot: {
                        draft: index ? { ...draft, uv: originalMask, mask: originalMask, originalUV: undefined, maskSource: "standalone" } : { ...draft, uv: { ...uv, storageKey: "resource:" + taskId + "-line" } },
                        draftId: "main",
                        agentMessageCount: index,
                        prompt: "Bamboo",
                        modelLabel: "Base",
                        createdAt: "2026-01-01",
                    },
                },
            ),
        );
        useCanvasStore.getState().updateProject(id, { nodes });
        const load = spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => useCanvasStore.getState().openProject(id)!);
        const save = spyOn(sync, "saveRemoteUserDataNow").mockResolvedValue();
        const send = spyOn(agentTask, "runScreenAgentTurn").mockResolvedValue({ reply: "调整光影。", patch: {} });
        const edit = spyOn(service, "runScreenRefinement").mockImplementation(async (_config, _input, run, _signal, checkpoint) => {
            const image = { ...raster, storageKey: "resource:refined-" + run.id };
            const next = { ...run, status: "complete" as const, bestRound: 1, rounds: [{ ...run.rounds[0], image, outcome: "accepted" as const }] };
            await checkpoint(run, next);
            return next;
        });
        try {
            const path = "/screen-creation/" + id + "?mode=agent";
            await withScreen(path, async (screen) => {
                const agent = () => screen().agent!;
                expect(agent().refiner.versionId).toBe("second");
                expect(agent().refiner.unavailable).toBeUndefined();
                expect(agent().attachments).toContain("原版蒙版");
                await agent().send("去掉上图的装饰框", [], new AbortController().signal);
                const turn = send.mock.calls[0][0];
                expect(turn.refinement?.original?.maskOnly).toBe(true);
                expect(turn.references!.map(({ role, source }) => [role, source])).toEqual([
                    ["result", undefined],
                    ["mask", "original"],
                    ["structure", undefined],
                ]);
                send.mockClear();
                const messages = [
                    { role: "user" as const, text: "调整第一张的光影" },
                    { role: "assistant" as const, text: "保留构图。" },
                ];
                const reference = { messages, refinement: { versionId: "first", prompt: "水面提亮", editMode: "detail" as const } };
                await act(async () => agent().saveThread(reference));
                expect(agent().refiner.versionId).toBe("first");
                expect(agent().refiner.choices).toContain(editor);
                await act(async () => agent().refiner.setModel(editor));
                await act(async () => agent().setModel(configModule.encodeChannelModel(text.id, "one")));
                expect(agent().refiner.unavailable).toBeUndefined();
                await act(async () => agent().setModel(vision));
                expect(agent().refiner.unavailable).toBeUndefined();
                await agent().send("水面提亮", [], new AbortController().signal);
                expect(send.mock.calls[0][0]).toMatchObject({ version: "V01", refinement: { referenced: true, prompt: "水面提亮" } });
                expect(await Promise.all(send.mock.calls[0][0].references!.map(async (image) => (await image.prepare()).storageKey))).toEqual(["resource:first"]);
                const syncing = Promise.withResolvers<void>();
                save.mockReturnValueOnce(syncing.promise);
                await act(async () => agent().refiner.submit(reference));
                const preparing = agent().generation!;
                expect(preparing).toMatchObject({ phase: "prepare", messageCount: 2 });
                expect(preparing.startedAt).toBeString();
                await act(async () => syncing.resolve());
                expect(edit).toHaveBeenCalledTimes(1);
                expect(edit.mock.calls[0][2].agent?.startedAt).toBe(preparing.startedAt);
                expect(edit.mock.calls[0][1]).toMatchObject({ baseVersionId: "first", uv: { storageKey: "resource:first-line" } });
                expect(edit.mock.calls[0][2]).toMatchObject({ manual: true, referenceMode: "free", imageModel: editor, textModel: "", base: { storageKey: "resource:first" }, rounds: [{ round: 1, editPrompt: "水面提亮" }] });
                expect(agent().thread?.refinement).toBeUndefined();
                const result = screen().results.find((entry) => entry.refinementBaseId)!;
                expect(result.snapshot).toMatchObject({ draftId: "main", agentMessageCount: 2, draft: { sourceVersionId: "first" } });
                expect(agent().refiner.versionId).toBe(result.id);
                expect(agent().attachments).toContain("原版线稿");
                expect(agent().attachments).toContain("线稿工作图");
                for (const message of ["优化这个图片", "用精修模型优化上面的图片", "优化最后一张图", "把上图的熊猫往前挪", "上图的光线怎么样？", "把主光改成暖色，再生成图片"]) {
                    await agent().send(message, [], new AbortController().signal);
                    const turn = send.mock.calls.at(-1)![0];
                    expect(turn.refinement).toMatchObject({ referenced: false, original: { maskOnly: false, fields: draft.fields } });
                    expect(turn.references!.map(({ role, source }) => [role, source])).toEqual([
                        ["result", undefined],
                        ["structure", "original"],
                        ["structure", undefined],
                    ]);
                    expect(await Promise.all(turn.references!.map(async (image) => (await image.prepare()).storageKey)), message).toEqual([result.storageKey, "resource:first-line", "resource:current-line"]);
                }
                const again = { messages: [...messages, ...messages], refinement: { versionId: result.id, prompt: "减少水花" } };
                await act(async () => agent().saveThread(again));
                await act(async () => agent().refiner.submit(again));
                expect(edit.mock.calls[1][2].base.storageKey).toBe(result.storageKey);
                expect(screen().results.filter((entry) => entry.refinementBaseId)).toHaveLength(2);
                expect(screen().model).toBe(model);
                const latest = screen().results.find((item) => item.id === agent().refiner.versionId)!;
                expect(latest.storageKey).toBe("resource:refined-" + edit.mock.calls[1][2].id);
                await act(async () => screen().openCanvas());
                expect(
                    useCanvasStore
                        .getState()
                        .openProject(id)
                        ?.nodes.filter((node) => node.metadata?.storageKey === latest.storageKey),
                ).toHaveLength(1);
            });
            await withScreen(path, async (screen) => {
                expect(screen().agent!.refiner.model).toBe(editor);
                expect(screen().agent!.thread?.refinement).toBeUndefined();
                expect(edit).toHaveBeenCalledTimes(2);
                const third = { messages: [...screen().agent!.thread!.messages, { role: "user" as const, text: "精修第一版" }], refinement: { versionId: "first", prompt: "调整水面" } };
                await act(async () => screen().agent!.saveThread(third));
                edit.mockImplementationOnce(async (_config, _input, run, _signal, checkpoint) => {
                    // Simulate recovery of a protected edit from an older session.
                    await checkpoint(run, { ...run, referenceMode: "multi", textModel: vision, rounds: [{ ...run.rounds[0], rawImage: { ...raster, storageKey: "resource:paid" } }] });
                    throw new Error("网络中断");
                });
                await act(async () => screen().agent!.refiner.submit(third));
                expect(screen().error).toContain("对位阶段中断");
                expect(screen().agent!.generation).toBeUndefined();
            });
            await withScreen(path, async (screen) => {
                expect(edit).toHaveBeenCalledTimes(3);
                expect(screen().agent!.refiner.unavailable).toContain("继续原任务");
                const saved = screen().agent!.thread!;
                expect(saved.refinement).toMatchObject({ versionId: "first", runId: edit.mock.calls[2][2].id });
                const messages = [...saved.messages, { role: "user" as const, text: "这张图的光线如何？" }, { role: "assistant" as const, text: "光线自然。" }];
                await act(async () => screen().agent!.saveThread({ ...saved, messages }));
                const savingFailure = Promise.withResolvers<void>();
                edit.mockImplementationOnce(async (_config, _input, run, _signal, checkpoint) => {
                    const failed = { ...run, status: "failed" as const, rounds: [{ ...run.rounds[0], outcome: "rejected" as const, summary: "对位失败" }] };
                    save.mockReturnValueOnce(savingFailure.promise);
                    await checkpoint(run, failed);
                    return failed;
                });
                await act(async () => screen().refinement!.onResume());
                expect(edit.mock.calls[3][2]).toMatchObject({ id: edit.mock.calls[2][2].id, rounds: [{ rawImage: { storageKey: "resource:paid" } }] });
                expect(screen().refinement!.run!.status).toBe("failed");
                expect(screen().busy).toBe(true);
                expect(screen().agent!.generation).toBeUndefined();
                await act(async () => savingFailure.resolve());

                const syncingRetry = Promise.withResolvers<void>();
                save.mockReturnValueOnce(syncingRetry.promise);
                await act(async () => screen().refinement!.onRetryRegistration!(vision));
                expect(screen().busy).toBe(true);
                expect(screen().agent!.generation).toBeUndefined();
                await act(async () => syncingRetry.resolve());
                expect(edit.mock.calls[4][2]).toMatchObject({ id: edit.mock.calls[2][2].id, rounds: [{ rawImage: { storageKey: "resource:paid" } }] });
                expect(screen().agent!.thread?.messages).toEqual(messages);
                expect(screen().agent!.thread?.refinement).toBeUndefined();
                expect(screen().agent!.refiner.versionId).toBe(screen().selectedResultId);
                expect(screen().agent!.refiner.versionId).not.toBe("first");
            });
            await withScreen(path, async (screen) => {
                const agent = () => screen().agent!;
                const reference = { messages: agent().thread!.messages, refinement: { versionId: "second", prompt: "去掉屏内金属装饰框" } };
                await act(async () => agent().saveThread(reference));
                expect(agent().refiner.unavailable).toBeUndefined();
                await agent().send("就这样精修", [], new AbortController().signal);
                const turn = send.mock.calls.at(-1)![0];
                expect(turn).toMatchObject({ maskOnly: true, hasStructure: true, hasMask: true, refinement: { referenced: true } });
                expect(turn.references!.map(({ role }) => role)).toEqual(["result"]);
                expect(await Promise.all(turn.references!.map(async (image) => (await image.prepare()).storageKey))).toEqual(["resource:second"]);
                await act(async () => agent().refiner.submit(reference));
                const [, input, run] = edit.mock.calls.at(-1)!;
                expect(input).toMatchObject({ baseVersionId: "second", mask: originalMask });
                expect(input.uv).toBeUndefined();
                expect(run.base.storageKey).toBe("resource:second");
                expect(agent().refiner.versionId).toBe(screen().selectedResultId);
                expect(agent().refiner.unavailable).toBeUndefined();
            });
        } finally {
            edit.mockRestore();
            send.mockRestore();
            save.mockRestore();
            load.mockRestore();
            catalog.mockReturnValue(config);
        }
    });

    test("手动选择文本模型后，提示词优化使用该模型及其参考图能力", async () => {
        const optimization = await import("../src/pages/screen-creation/screen-wizard-prompt-task");
        const textModels = ["prompt-plain", "prompt-vision"];
        const textChannel = promptTextChannel(textModels);
        const [plain, vision] = textModels.map((model) => configModule.encodeChannelModel(textChannel.id, model));
        const catalog = spyOn(configModule, "useEffectiveConfig").mockReturnValue({ ...config, textModel: plain, channels: [channel, textChannel] });
        const optimize = spyOn(optimization, "optimizeScreenWizardPrompts").mockResolvedValue({ positive: "A music box", negative: "" });
        const prepareSubject = spyOn(wizardMedia, "prepareScreenSubject").mockImplementation(async (file) => {
            const original = { storageKey: "", name: file.name, blob: file, url: "", width: 320, height: 240 };
            return { original, image: original };
        });
        try {
            await withScreen("/screen-creation", async (screen, upload) => {
                await upload("1280x720");
                await act(async () => screen().goStep(4));
                expect(screen().promptOptimizationPicker?.value).toBe(vision);
                const context = screen().promptOptimization!.context;
                await act(async () => screen().promptOptimizationPicker!.onChange(plain));
                expect(screen().promptOptimizationPicker?.value).toBe(plain);
                expect(screen().promptOptimization!.context).not.toBe(context);
                await act(async () => {
                    await screen().promptOptimization!.run({ positive: "八音盒", negative: "" }, new AbortController().signal);
                });
                expect(optimize.mock.calls[0][1]).toBe(plain);
                expect(optimize.mock.calls[0][3]).toEqual([]);

                await act(async () => screen().uploadSubject(new File(["reference"], "subject.png", { type: "image/png" })));
                expect(screen().promptOptimizationPicker?.requirements?.input?.imageCount).toBe(1);
                expect(screen().promptOptimization).toBeUndefined();
                expect(screen().promptOptimizationUnavailableReason).toContain("所选文本模型无法读取主体参考图");
                await act(async () => screen().promptOptimizationPicker!.onChange(vision));
                expect(screen().promptOptimizationPicker?.value).toBe(vision);
                await act(async () => {
                    await screen().promptOptimization!.run({ positive: "八音盒", negative: "" }, new AbortController().signal);
                });
                expect(optimize.mock.calls[1][1]).toBe(vision);
                const subjectReferences = optimize.mock.calls[1][3];
                expect(subjectReferences.map(({ role }) => role)).toEqual(["subject"]);
                expect(await subjectReferences[0].prepare()).toMatchObject({ storageKey: "resource:subject.png" });
                await act(async () => screen().uploadStyleReference(new File(["style"], "style.png", { type: "image/png" })));
                expect(screen().promptOptimizationPicker?.requirements?.input?.imageCount).toBe(2);
                expect(screen().promptOptimization).toBeUndefined();
                expect(screen().promptOptimizationUnavailableReason).toContain("主体参考图和风格参考图");
                await act(async () => screen().clearSubject());
                await act(async () => {
                    await screen().promptOptimization!.run({ positive: "八音盒", negative: "" }, new AbortController().signal);
                });
                const styleReferences = optimize.mock.calls[2][3];
                expect(styleReferences.map(({ role }) => role)).toEqual(["style"]);
                expect(await styleReferences[0].prepare()).toMatchObject({ storageKey: "resource:style.png" });
                await act(async () => screen().clearStyleReference());
                expect(screen().styleReference).toBeNull();
            });

            catalog.mockReturnValue({ ...config, textModel: plain, channels: [textChannel] });
            await withScreen("/screen-creation", async (screen, upload) => {
                await upload("1280x720");
                await act(async () => screen().goStep(4));
                expect(screen().promptOptimizationPicker?.value).toBe(vision);
                expect(screen().promptOptimization).toBeUndefined();
                expect(screen().promptOptimizationUnavailableReason).toContain("暂无可用的异形屏模型");
            });
        } finally {
            catalog.mockReturnValue(config);
            optimize.mockRestore();
            prepareSubject.mockRestore();
        }
    });

    test.each(["style", "subject"] as const)("手动优化后替换 %s 参考图，刷新后重新读图，保留编辑稿并只连接新图", async (role) => {
        const [{ createScreenProject }, { emptyScreenWorkflow }, { useCanvasStore }, sync, promptTask, { screenSourceNodes, screenDisplayConnections }, { createCanvasNode }, { CanvasNodeType }] = await Promise.all([
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/lib/canvas/irregular-screen-workflow"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/pages/screen-creation/screen-wizard-prompt-task"),
            import("../src/lib/canvas/irregular-screen-domain"),
            import("../src/lib/canvas/canvas-project-domain"),
            import("../src/types/canvas"),
        ]);
        const draft = emptyScreenWorkflow().drafts.main;
        const uv = { storageKey: "resource:line", width: 1280, height: 720 };
        const first = { ...uv, storageKey: "resource:first" };
        const second = { ...uv, storageKey: "resource:second", name: "second", url: "" };
        const textChannel = promptTextChannel(["plain", "vision", "visionPair"]);
        const catalog = spyOn(configModule, "useEffectiveConfig").mockReturnValue({ ...config, channels: [channel, textChannel] });
        const id = createScreenProject(
            "换图",
            {
                ...draft,
                model,
                uv,
                originalUV: uv,
                ...(role === "style" ? { styleReference: first } : { subject: first }),
                agentSkipped: ["style", "composition", "lighting"],
                fields: { ...draft.fields, scene: "whale" },
            },
            true,
        );
        const project = () => useCanvasStore.getState().openProject(id)!;
        const path = "/screen-creation/" + id;
        const load = spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        const sources = spyOn(screenGeneration, "saveScreenSources").mockResolvedValue(undefined);
        const prep = spyOn(wizardMedia, "prepareScreenSubject").mockResolvedValue({ original: second, image: second });
        const optimize = spyOn(promptTask, "optimizeScreenWizardPrompts").mockResolvedValueOnce({ positive: "Whale A", negative: "", draft: { positive: "旧图中的白鲸", negative: "" } });
        const save = spyOn(screenGeneration, "saveScreenCanvas").mockImplementation(async () => project());
        const submit = spyOn(screenGeneration, "submitScreenGeneration").mockRejectedValue(new Error("已捕获提交"));
        const edited = "保留手写的喷水动作";
        try {
            await withScreen(path, async (screen) => {
                await act(async () => {
                    const output = (await screen().promptOptimization!.run({ positive: screen().prompt, negative: "" }, new AbortController().signal))!;
                    screen().onFieldsChange({ manualPrompt: true, promptOverride: output.positive });
                    screen().setAdvanced({ negativePrompt: output.negative });
                });
                expect(screen().submissionPreview?.positive).toContain("Whale A");
                if (role === "subject") {
                    await editPrompt(screen, edited);
                    expect(screen().translateBeforeGeneration).toBe(true);
                    optimize.mockResolvedValueOnce({ positive: "Whale A spouts", negative: "" });
                    await act(async () => {
                        await screen().promptOptimization!.run({ positive: edited, negative: "" }, new AbortController().signal, true);
                    });
                    expect(optimize.mock.calls.at(-1)?.[3]).toEqual([]);
                }
                const upload = role === "style" ? screen().uploadStyleReference : screen().uploadSubject;
                await act(async () => upload(new File(["data"], "new.png", { type: "image/png" })));
                expect(screen().referencesNeedOptimization).toBe(true);
                expect(screen().submissionPreview).toBeUndefined();
                await act(async () => screen().agent!.setModel(configModule.encodeChannelModel(textChannel.id, "plain")));
                expect(screen().canGenerate).toBe(false);
                expect(screen().disabledReason).toContain("无法读取");
                await act(async () => screen().generate());
                expect(submit).not.toHaveBeenCalled();
            });
            await withScreen(path, async (screen) => {
                expect(screen().referencesNeedOptimization).toBe(true);
                await act(async () => screen().agent!.setModel(configModule.encodeChannelModel(textChannel.id, "visionPair")));
                expect(screen().optimizeBeforeGeneration).toBe(true);
                expect(screen().translateBeforeGeneration).toBe(false);
                optimize.mockResolvedValueOnce({ positive: "Whale B", negative: "" });
                await act(async () => screen().generate());
                const [, , input, refs] = optimize.mock.calls.at(-1)!;
                expect(input.purpose).toBe("generate");
                expect(input.positive).toBe(role === "style" ? "Scene: whale" : edited);
                expect((await refs.find((ref) => ref.role === role)!.prepare()).storageKey).toBe(second.storageKey);
                expect(screen().prompt).toBe(role === "style" ? "旧图中的白鲸" : edited);
                const snapshot = submit.mock.calls[0][3]!;
                expect(snapshot.prompt).toContain("Whale B");
                expect(snapshot.prompt).not.toContain("Whale A");
                const nodes = [first, second].flatMap((image) => screenSourceNodes([], { [role]: image }));
                const result = createCanvasNode(CanvasNodeType.Image, { x: 0, y: 0 }, { screenVersionSnapshot: snapshot });
                expect(screenDisplayConnections([...nodes, result], []).map((edge) => edge.fromNodeId)).toEqual([nodes[1].id]);
            });
        } finally {
            catalog.mockReturnValue(config);
            load.mockRestore();
            sources.mockRestore();
            prep.mockRestore();
            optimize.mockRestore();
            save.mockRestore();
            submit.mockRestore();
        }
    });

    test("保留主体和风格参考图时，纯文本模型可翻译手稿和生成，不能重新分析图片", async () => {
        const [{ ScreenWizardGenerationPrompt }, { createScreenProject }, { emptyScreenWorkflow }, { useCanvasStore }, sync, promptTask] = await Promise.all([
            import("../src/pages/screen-creation/screen-wizard-generation"),
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/lib/canvas/irregular-screen-workflow"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/pages/screen-creation/screen-wizard-prompt-task"),
        ]);
        const textChannel = promptTextChannel(["plain"]);
        const plain = configModule.encodeChannelModel(textChannel.id, "plain");
        const catalog = spyOn(configModule, "useEffectiveConfig").mockReturnValue({ ...config, textModel: plain, channels: [channel, textChannel] });
        const uv = { storageKey: "resource:uv", width: 1280, height: 720 };
        const draft = emptyScreenWorkflow().drafts.main;
        const id = createScreenProject("中文手稿", {
            ...draft,
            model,
            step: 4,
            completedSteps: [1, 2, 3],
            uv,
            originalUV: uv,
            subject: { ...uv, storageKey: "resource:subject" },
            styleReference: { ...uv, storageKey: "resource:style" },
            fields: { ...draft.fields, scene: "机车", manualPrompt: true, promptOverride: "红色机车" },
            optimizedPromptFingerprint: "prior-edit",
        });
        const project = () => useCanvasStore.getState().openProject(id)!;
        const load = spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        const optimize = spyOn(promptTask, "optimizeScreenWizardPrompts").mockResolvedValueOnce({ positive: "Blue motorcycle", negative: "" }).mockResolvedValueOnce({ positive: "Green motorcycle", negative: "" });
        const save = spyOn(screenGeneration, "saveScreenCanvas").mockImplementation(async () => project());
        const submit = spyOn(screenGeneration, "submitScreenGeneration").mockRejectedValue(new Error("已捕获提交"));
        const host = dom.document.createElement("div");
        const root = createRoot(host as unknown as HTMLElement);
        try {
            await withScreen("/screen-creation/" + id, async (screen) => {
                await editPrompt(screen, "蓝色机车");
                expect(screen().promptOptimizationPicker?.value).toBe(plain);
                expect(screen().promptOptimizationPicker?.requirements?.input?.imageCount).toBe(0);
                expect(screen().canGenerate, screen().disabledReason).toBe(true);
                await act(async () => root.render(<ScreenWizardGenerationPrompt fields={screen().fields} controls={{ ...screen(), promptOptimizationPicker: undefined }} onChange={screen().onFieldsChange} />));
                const button = (label: string) => Array.from(host.querySelectorAll("button")).find((item) => item.textContent.includes(label))!;
                expect(button("AI 优化提示词").disabled).toBe(true);
                await act(async () => button("翻译并预览").click());
                expect(screen().submissionPreview?.positive).toContain("Blue motorcycle");
                expect(submit).not.toHaveBeenCalled();
                await act(async () => screen().generate());
                expect(optimize).toHaveBeenCalledTimes(1);
                await editPrompt(screen, "绿色机车");
                await act(async () => screen().generate());
                expect(optimize).toHaveBeenCalledTimes(2);
                for (const [, selected, input, references] of optimize.mock.calls) {
                    expect(selected).toBe(plain);
                    expect(input.purpose).toBe("translate");
                    expect(references).toEqual([]);
                }
                expect(submit.mock.calls[1][3]?.prompt).toContain("Green motorcycle");
                expect(submit.mock.calls[1][3]?.draft).toMatchObject({ subject: { storageKey: "resource:subject" }, styleReference: { storageKey: "resource:style" } });
                const { ScreenPromptTooLongError } = await import("../src/pages/screen-creation/screen-wizard-prompt-optimization");
                optimize.mockRejectedValueOnce(new ScreenPromptTooLongError("自动精简失败（文本模型繁忙）。正向提示词超长", { positive: "A red motorcycle. ".repeat(150), negative: "" }));
                await editPrompt(screen, "红色机车驶过街道");
                await act(async () => screen().generate());
                expect(screen().promptIssue).toContain("文本模型繁忙");
                expect(screen().prompt).toBe("红色机车驶过街道");
                await act(async () => screen().englishCorrection!.change({ positive: "A red motorcycle." }));
                await act(async () => screen().clearSubject());
                await act(async () => screen().generate());
                expect(optimize).toHaveBeenCalledTimes(3);
                expect(submit.mock.calls[2][3]?.prompt).toContain("A red motorcycle.");
                await editPrompt(screen, "金色机车");
                expect(screen().englishCorrection).toBeUndefined();
                expect(screen().translateBeforeGeneration).toBe(true);
                await act(async () => screen().onFieldsChange({ manualPrompt: false, promptOverride: "" }));
                expect(screen().promptOptimization).toBeUndefined();
                expect(screen().canGenerate).toBe(false);
            });
        } finally {
            await act(async () => root.unmount());
            catalog.mockReturnValue(config);
            load.mockRestore();
            optimize.mockRestore();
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
        const selection = spyOn(optimization, "screenPromptOptimizationModel").mockReturnValue(undefined);
        const optimize = spyOn(optimization, "optimizeScreenWizardPrompts").mockResolvedValue({ positive: "A music box", negative: "" });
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
                expect(screen().canGenerate, screen().disabledReason).toBe(true);

                const structure = Array.from(screen().automaticPrompt!).length + 2;
                const budget = 2000 - structure;
                await editPrompt(screen, "a".repeat(budget));
                expect(screen().canGenerate, screen().disabledReason).toBe(true);
                await editPrompt(screen, "a".repeat(budget + 1));
                expect(screen().canGenerate).toBe(false);
                expect(screen().disabledReason).toContain("2000");
                await act(async () => screen().generate());

                await editPrompt(screen, "A music box.");
                await act(async () => screen().setAdvanced({ negativePrompt: "b".repeat(2001) }));
                expect(screen().canGenerate).toBe(false);
                expect(screen().disabledReason).toContain("负向提示词超过 2000");
                await act(async () => screen().generate());
                expect(optimize).not.toHaveBeenCalled();
            });

            selection.mockReturnValue({ model: "text-model", referenceRoles: ["structure"] });
            await withScreen("/screen-creation/" + id, async (screen) => {
                const structure = Array.from(screen().automaticPrompt!).length + 2;
                await act(async () => screen().setAdvanced({ negativePrompt: "" }));
                await act(async () => {
                    await screen().promptOptimization!.run({ positive: screen().prompt, negative: "" }, new AbortController().signal);
                });
                expect(optimize.mock.calls[0][2].reservedPositiveCharacters).toBe(structure);
                const structureReferences = optimize.mock.calls[0][3];
                expect(structureReferences.map(({ role }) => role)).toEqual(["structure"]);
                expect(await structureReferences[0].prepare()).toMatchObject(uv);

                await act(async () => screen().setAdvanced({ negativePrompt: "Blur.", additionalNetwork: [{ modelId: loraId, weight: 0.5 }] }));
                expect(screen().canGenerate).toBe(false);
                expect(screen().disabledReason).toContain("LoRA 的触发词含有中文");
                await act(async () => screen().generate());
                expect(optimize).toHaveBeenCalledTimes(1);
            });
        } finally {
            catalog.mockReturnValue(config);
            selection.mockRestore();
            optimize.mockRestore();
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
                const beforeResize = screen().promptOptimization!;
                await act(async () => screen().setSize("1024x1024"));
                const input = { positive: screen().prompt, negative: "" };
                const signal = new AbortController().signal;
                await act(async () => {
                    await expect(beforeResize.run(input, signal)).rejects.toThrow();
                });
                expect(optimize).not.toHaveBeenCalled();
                const automaticPrompt = screen().automaticPrompt!;
                await act(async () => screen().generate());
                expect(optimize.mock.calls[0][2]).toMatchObject({ geometryControlled: true, geometry: { width: 1024, height: 1024, hasMask: true } });
                const structureReferences = optimize.mock.calls[0][3];
                expect(structureReferences.map(({ role }) => role)).toEqual(["structure"]);
                expect(await structureReferences[0].prepare()).toMatchObject({ storageKey: "resource:work-1024x1024" });
                expect(screen().prompt).toBe(draft.fields.legacyPrompt);
                const work = uploadWorking.mock.calls[0][1];
                expect(save.mock.calls[0][1].workingStructure).toBe(work);
                const submitted = save.mock.calls[0][1].prompt;
                expectLiblibPrompt(submitted, input.positive, automaticPrompt);
                expect(submit.mock.calls[0][3]).toMatchObject({ prompt: submitted, uvGeometry: work.geometry, draft: { uv, mask } });

                await act(async () => screen().clearDisplayMask());
                expect(prepareWorking.mock.lastCall?.[1]).toBeNull();
                await act(async () => {
                    await screen().promptOptimization!.run(input, signal);
                });
                expect(optimize.mock.calls[1][2].geometry).toMatchObject({ width: 1024, height: 1024, hasMask: false });

                await act(async () => screen().setAdvanced({ strength: 0 }));
                expect(screen().automaticPrompt).toContain("Guide outline bounds (5,8)–(92,93).");
            });
        } finally {
            selection.mockRestore();
            optimize.mockRestore();
            uploadWorking.mockRestore();
            save.mockRestore();
            submit.mockRestore();
        }
    });

    test.each(["text2img", "img2img"] as const)("恢复旧版 %s 草稿后只提交一次文生图", async (mode) => {
        const { createScreenProject } = await import("../src/pages/screen-creation/screen-project-storage");
        const { useCanvasStore } = await import("../src/stores/canvas/use-canvas-store");
        const sync = await import("../src/services/user-data-sync");
        const id = createScreenProject("历史草稿");
        const project = () => useCanvasStore.getState().openProject(id)!;
        const scene = structuredClone(project().creationScene!);
        const draft = scene.workflow!.drafts.main;
        const uv = { storageKey: "resource:old-uv", width: 1280, height: 720 };
        const subject = { ...uv, storageKey: "resource:old-subject" };
        const contentReference = mode === "img2img" ? { ...uv, storageKey: "resource:user-upload" } : undefined;
        Object.assign(draft, { model, structureModel: model, generationMode: mode, step: 4, completedSteps: [1, 2, 3], originalUV: uv, uv, subject, contentReference });
        draft.fields.referenceMode = "joint";
        draft.fields.legacyPrompt = "A pair of dancers on the stage.";
        Object.assign(draft.fields, { optimizedStructure: { source: "old layout", text: "An empty stage." } });
        useCanvasStore.setState({ projects: [{ ...project(), creationScene: scene }] });
        const fixture = structuredClone(config);
        const modelCost = fixture.channels[0].modelCosts![0];
        modelCost.defaultOptions!.imageToImageTemplateUuid = "9c7d531dc75f476aa833b3d452b8f7ad";
        modelCost.capabilityConfig!.image!.references.maxImages = 1;
        const catalog = spyOn(configModule, "useEffectiveConfig").mockReturnValue(fixture);
        const load = spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        const save = spyOn(screenGeneration, "saveScreenCanvas").mockImplementation(async () => project());
        const submit = spyOn(screenGeneration, "submitScreenGeneration").mockRejectedValue(new Error("已捕获提交"));
        try {
            await withScreen("/screen-creation/" + id, async (screen) => {
                expect(screen().canGenerate, screen().disabledReason).toBe(true);
                await act(async () => screen().generate());
                expect(save).toHaveBeenCalledTimes(1);
                const input = save.mock.calls[0][1];
                expect(input).toMatchObject({ controlImage: uv, providerOptions: { "liblib-image": { templateUuid: "e10adc3949ba59abbe56e057f20f883e" } } });
                expect(input).not.toHaveProperty("contentReference");
                expect(input).not.toHaveProperty("subjectReference");
                expect(submit).toHaveBeenCalledTimes(1);
                const snapshot = submit.mock.calls[0][3]!;
                expect(snapshot.prompt).toContain(draft.fields.legacyPrompt);
                expect(snapshot.draft.subject).toMatchObject(subject);
                expect(snapshot.draft).not.toHaveProperty("contentReference");
                expect(snapshot).not.toHaveProperty("structureBase");
                expect(snapshot.draft).not.toHaveProperty("structureModel");
                expect(snapshot.draft.fields).not.toHaveProperty("optimizedStructure");
                expect(snapshot.draft.fields).not.toHaveProperty("referenceMode");
            });
        } finally {
            catalog.mockReturnValue(config);
            load.mockRestore();
            save.mockRestore();
            submit.mockRestore();
        }
    });

    for (const [mode, stillOverLimit] of [
        ["手动优化", true],
        ["直接生成", true],
        ["直接生成", false],
    ] as const) {
        test(`${mode}精简后${stillOverLimit ? "仍超长时保留可编辑英文稿，缩短后直接提交一次生图" : "符合限制时自动提交一次生图"}`, async () => {
            const { ScreenWizardGenerationPrompt } = await import("../src/pages/screen-creation/screen-wizard-generation");
            const [{ createScreenProject }, { emptyScreenWorkflow }, { useCanvasStore }, sync, promptTask, taskCenter, generationTasks] = await Promise.all([
                import("../src/pages/screen-creation/screen-project-storage"),
                import("../src/lib/canvas/irregular-screen-workflow"),
                import("../src/stores/canvas/use-canvas-store"),
                import("../src/services/user-data-sync"),
                import("../src/pages/screen-creation/screen-wizard-prompt-task"),
                import("../src/services/api/task-center"),
                import("../src/services/api/generation-task"),
            ]);
            const uv = { storageKey: "resource:uv", name: "UV", width: 1280, height: 720 };
            const draft = emptyScreenWorkflow().drafts.main;
            const id = createScreenProject(mode, { ...draft, model, step: 4, completedSteps: [1, 2, 3], fields: { ...draft.fields, legacyPrompt: "未来机车" }, uv, originalUV: uv });
            const project = () => useCanvasStore.getState().openProject(id)!;
            const load = spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
            const selection = spyOn(promptTask, "screenPromptOptimizationModel").mockReturnValue({ model: "text-model", referenceRoles: [] });
            const lookup = spyOn(taskCenter, "findGenerationTaskByClientOperation").mockResolvedValue(undefined);
            const english = "b".repeat(stillOverLimit ? 1900 : 1843);
            const run = spyOn(generationTasks, "runBackendGenerationTask")
                .mockResolvedValueOnce({ text: JSON.stringify({ positive: "a".repeat(1999), negative: "blur", positiveZh: "未来风格机车", negativeZh: "模糊" }) })
                .mockResolvedValueOnce({ text: JSON.stringify({ positive: english, negative: "blur" }) });
            const save = spyOn(screenGeneration, "saveScreenCanvas").mockImplementation(async () => project());
            const submit = spyOn(screenGeneration, "submitScreenGeneration").mockRejectedValue(new Error("已捕获提交"));
            const host = dom.document.createElement("div");
            const root = createRoot(host as unknown as HTMLElement);
            try {
                const path = "/screen-creation/" + id;
                await withScreen(path, async (screen) => {
                    const renderPrompt = () => act(async () => root.render(<ScreenWizardGenerationPrompt fields={screen().fields} controls={{ ...screen(), promptOptimizationPicker: undefined }} onChange={screen().onFieldsChange} />));
                    if (mode === "手动优化") {
                        await renderPrompt();
                        const optimize = Array.from(host.querySelectorAll("button")).find((item) => item.textContent.includes("AI 优化提示词"));
                        await act(async () => optimize!.click());
                    } else await act(async () => screen().generate());
                    expect(run).toHaveBeenCalledTimes(2);
                    if (!stillOverLimit) {
                        expect(submit).toHaveBeenCalledTimes(1);
                        expectLiblibPrompt(save.mock.calls[0][1].prompt, english, screen().automaticPrompt!);
                        expect(screen().cachedOptimization?.positive).toBe(english);
                        return;
                    }
                    await renderPrompt();
                    expect(host.querySelector("textarea")?.value).toBe("未来机车");
                    expect(host.querySelector('textarea[aria-label="英文正向发送稿"]')?.textContent).toBe(english);
                    expect(host.querySelector('[role="alert"]')?.textContent).toContain("精简 57 个字符");
                    expect(screen().prompt).toBe("未来机车");
                    expect(screen().englishCorrection?.negative).toBe("blur");
                    expect(screen().promptIssue).toContain("精简 57 个字符");
                    expect(screen().disabledReason).toContain("精简 57 个字符");
                    expect(screen().canGenerate).toBe(false);
                    expect(screen().busy).toBe(false);
                    expect(save).not.toHaveBeenCalled();
                    expect(submit).not.toHaveBeenCalled();
                });
                if (!stillOverLimit) return;
                await withScreen(path, async (screen) => {
                    expect(screen().prompt).toBe("未来机车");
                    expect(screen().englishCorrection?.positive).toBe(english);
                    expect(screen().canGenerate).toBe(false);
                    await act(async () => screen().englishCorrection!.change({ positive: "A motorcycle." }));
                    expect(screen().promptIssue).toBeUndefined();
                    expect(screen().canGenerate).toBe(true);
                    await act(async () => screen().generate());
                    expect(run).toHaveBeenCalledTimes(2);
                    expect(submit).toHaveBeenCalledTimes(1);
                    expectLiblibPrompt(save.mock.calls[0][1].prompt, "A motorcycle.", screen().automaticPrompt!);
                });
            } finally {
                await act(async () => root.unmount());
                load.mockRestore();
                selection.mockRestore();
                lookup.mockRestore();
                run.mockRestore();
                save.mockRestore();
                submit.mockRestore();
            }
        });
    }

    test.each(["手动", "自动"])("%s优化超长后精简英文稿，重开时复用，换主体图后重新优化", async (mode) => {
        const [{ createScreenProject }, { emptyScreenWorkflow }, { useCanvasStore }, sync, promptTask, { ScreenPromptTooLongError }] = await Promise.all([
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/lib/canvas/irregular-screen-workflow"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/pages/screen-creation/screen-wizard-prompt-task"),
            import("../src/pages/screen-creation/screen-wizard-prompt-optimization"),
        ]);
        const textChannel = promptTextChannel(["plain", "vision", "visionPair"]);
        const vision = configModule.encodeChannelModel(textChannel.id, "vision");
        const visionPair = configModule.encodeChannelModel(textChannel.id, "visionPair");
        const catalog = spyOn(configModule, "useEffectiveConfig").mockReturnValue({ ...config, channels: [channel, textChannel] });
        const uv = { storageKey: "resource:uv", width: 1280, height: 720 };
        const draft = emptyScreenWorkflow().drafts.main;
        const id = createScreenProject("替换主体", {
            ...draft,
            model,
            step: 4,
            completedSteps: [1, 2, 3],
            uv,
            originalUV: uv,
            subject: { ...uv, storageKey: "resource:cat" },
            fields: { ...draft.fields, scene: "台上的小动物" },
        });
        const project = () => useCanvasStore.getState().openProject(id)!;
        const load = spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        const optimize = spyOn(promptTask, "optimizeScreenWizardPrompts")
            .mockRejectedValueOnce(new ScreenPromptTooLongError("超长", { positive: "A cat.", negative: "blur ".repeat(450), draft: { positive: "一只猫", negative: "模糊" } }))
            .mockResolvedValueOnce({ positive: "A dog.", negative: "" });
        const prepare = spyOn(wizardMedia, "prepareScreenSubject").mockImplementation(async (file) => {
            const image = { ...uv, storageKey: "", name: file.name, blob: file, url: "" };
            return { original: image, image };
        });
        const save = spyOn(screenGeneration, "saveScreenCanvas").mockImplementation(async () => project());
        const submit = spyOn(screenGeneration, "submitScreenGeneration").mockRejectedValue(new Error("已捕获提交"));
        try {
            const path = "/screen-creation/" + id;
            await withScreen(path, async (screen) => {
                await act(async () => screen().promptOptimizationPicker!.onChange(vision));
                if (mode === "手动") {
                    const { ScreenWizardGenerationPrompt } = await import("../src/pages/screen-creation/screen-wizard-generation");
                    const host = dom.document.createElement("div");
                    const root = createRoot(host as unknown as HTMLElement);
                    try {
                        await act(async () => root.render(<ScreenWizardGenerationPrompt fields={screen().fields} controls={{ ...screen(), promptOptimizationPicker: undefined }} onChange={screen().onFieldsChange} />));
                        const button = Array.from(host.querySelectorAll("button")).find((item) => item.textContent.includes("AI 优化提示词"))!;
                        await act(async () => button.click());
                    } finally {
                        await act(async () => root.unmount());
                    }
                } else await act(async () => screen().generate());
                expect(optimize.mock.calls[0][3].map(({ role }) => role)).toEqual(["subject"]);
                expect(screen().fields.manualPrompt).toBeFalsy();
                expect(screen().prompt).toBe("画面主题：台上的小动物");
                await act(async () => screen().englishCorrection!.change({ negative: "blur" }));
                expect(screen().submissionPreview?.positive).toContain("A cat.");
                expect(submit).not.toHaveBeenCalled();
            });
            catalog.mockReturnValue(config);
            await withScreen(path, async (screen) => {
                expect(screen().promptOptimization).toBeUndefined();
                expect(screen().englishCorrection?.negative).toBe("blur");
                expect(screen().submissionPreview?.positive).toContain("A cat.");
                expect(screen().canGenerate, screen().disabledReason).toBe(true);
            });
            catalog.mockReturnValue({ ...config, channels: [channel, textChannel] });
            await withScreen(path, async (screen) => {
                expect(screen().promptOptimizationPicker?.value).toBe(visionPair);
                expect(screen().submissionPreview?.positive).toContain("A cat.");
                expect(screen().englishCorrection?.negative).toBe("blur");
                await act(async () => screen().generate());
                expect(optimize).toHaveBeenCalledTimes(1);
                expect(submit.mock.calls[0][3]?.negativePrompt).toBe("blur");
                expectLiblibPrompt(submit.mock.calls[0][3]!.prompt, "A cat.", screen().automaticPrompt!);
                await act(async () => screen().goStep(3));
                await act(async () => screen().uploadSubject(new File(["dog"], "dog.png", { type: "image/png" })));
                await act(async () => screen().goStep(4));
                expect(screen().englishCorrection).toBeUndefined();
                expect(screen().submissionPreview).toBeUndefined();
                expect(screen().optimizeBeforeGeneration).toBe(true);
                await act(async () => screen().generate());
                expect(optimize).toHaveBeenCalledTimes(2);
                expect(optimize.mock.calls[1][2].purpose).toBe("generate");
                const subject = optimize.mock.calls[1][3].find(({ role }) => role === "subject")!;
                expect(await subject.prepare()).toMatchObject({ storageKey: "resource:dog.png" });
                expect(submit).toHaveBeenCalledTimes(2);
                expect(submit.mock.calls[1][3]?.draft.subject?.storageKey).toBe("resource:dog.png");
                expectLiblibPrompt(submit.mock.calls[1][3]!.prompt, "A dog.", screen().automaticPrompt!);
            });
        } finally {
            catalog.mockReturnValue(config);
            load.mockRestore();
            prepare.mockRestore();
            optimize.mockRestore();
            save.mockRestore();
            submit.mockRestore();
        }
    });

    test("手动优化与分步原文相同时沿用结果，手改不复用旧缓存，主动恢复才重新优化", async () => {
        const { ScreenWizardGenerationPrompt } = await import("../src/pages/screen-creation/screen-wizard-generation");
        const [{ createScreenProject }, { emptyScreenWorkflow }, { useCanvasStore }, sync, service, promptTask] = await Promise.all([
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/lib/canvas/irregular-screen-workflow"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/services/irregular-screen-generation"),
            import("../src/pages/screen-creation/screen-wizard-prompt-task"),
        ]);
        const uv = { storageKey: "resource:edited-uv", name: "edited-uv", width: 1280, height: 720 };
        const draft = emptyScreenWorkflow().drafts.main;
        const initial = "A single candle.";
        const structured = "画面主题：一间小屋";
        const id = createScreenProject("手改稿", { ...draft, model, step: 4, completedSteps: [1, 2, 3], fields: { ...draft.fields, scene: "一间小屋", promptOverride: initial, manualPrompt: true }, uv, originalUV: uv });
        const project = () => useCanvasStore.getState().openProject(id)!;
        const load = spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        const selection = spyOn(promptTask, "screenPromptOptimizationModel").mockReturnValue({ model: "text-model", referenceRoles: [] });
        const optimize = spyOn(promptTask, "optimizeScreenWizardPrompts")
            .mockResolvedValueOnce({ positive: "Automatic result.", negative: "" })
            .mockResolvedValueOnce({ positive: "A small room.", negative: "", draft: { positive: structured, negative: "" } });
        const save = spyOn(service, "saveScreenCanvas").mockImplementation(async () => project());
        const submit = spyOn(service, "submitScreenGeneration").mockRejectedValue(new Error("已捕获提交"));
        const host = dom.document.createElement("div");
        dom.document.body.append(host);
        const root = createRoot(host as unknown as HTMLElement);
        try {
            await withScreen("/screen-creation/" + id, async (screen) => {
                const renderPrompt = () => act(async () => root.render(<ScreenWizardGenerationPrompt fields={screen().fields} controls={{ ...screen(), promptOptimizationPicker: undefined }} onChange={screen().onFieldsChange} />));
                const click = async (label: string) => {
                    await renderPrompt();
                    const button = Array.from(host.querySelectorAll("button")).find((item) => item.textContent.includes(label));
                    await act(async () => button!.click());
                };
                await act(async () => screen().generate());
                expectLiblibPrompt(save.mock.calls[0][1].prompt, "Automatic result.", screen().automaticPrompt!);
                expect(screen().cachedOptimization).toEqual({ positive: "Automatic result.", negative: "" });
                expect(screen().optimizeBeforeGeneration).toBe(false);
                expect(screen().fields.promptOverride).toBe(initial);
                await act(async () => screen().generate());
                expect(optimize).toHaveBeenCalledTimes(1);
                expectLiblibPrompt(save.mock.calls[1][1].prompt, "Automatic result.", screen().automaticPrompt!);
                await click("AI 优化提示词");
                expect(screen().prompt).toBe(structured);
                expect(screen().optimizeBeforeGeneration).toBe(false);
                await act(async () => screen().generate());
                expect(optimize).toHaveBeenCalledTimes(2);
                expect(optimize.mock.calls[1][2].purpose).toBe("edit");
                expectLiblibPrompt(save.mock.calls[2][1].prompt, "A small room.", screen().automaticPrompt!);
                await editPrompt(screen, initial);
                expect(screen().cachedOptimization).toBeUndefined();
                await act(async () => screen().generate());
                expect(optimize).toHaveBeenCalledTimes(2);
                expectLiblibPrompt(save.mock.calls[3][1].prompt, initial, screen().automaticPrompt!);
                await renderPrompt();
                const input = host.querySelector("textarea")!;
                await act(async () => {
                    Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!.call(input, structured);
                    input.dispatchEvent(new dom.Event("input", { bubbles: true }));
                });
                expect(screen().prompt).toBe(structured);
                expect(screen().optimizeBeforeGeneration).toBe(false);
                await act(async () => screen().setAdvanced({ negativePrompt: "过曝" }));
                expect(screen().submissionPreview).toBeUndefined();
                optimize.mockResolvedValueOnce({ positive: "A small room.", negative: "Overexposure" });
                await click("翻译并预览");
                await renderPrompt();
                const preview = Array.from(host.querySelectorAll("summary")).find((item) => item.textContent === "最终发送内容预览");
                expect(preview?.closest("details")?.open).toBe(true);
                expect(optimize.mock.calls[2][2].purpose).toBe("translate");
                expect(screen().advanced.negativePrompt).toBe("过曝");
                expect(screen().submissionPreview?.negative).toBe("Overexposure");
                expect(submit).toHaveBeenCalledTimes(4);
                await act(async () => screen().generate());
                expect(optimize).toHaveBeenCalledTimes(3);
                expect(submit.mock.calls[4][3]?.negativePrompt).toBe("Overexposure");
                await click("恢复分步描述");
                expect(screen().fields.manualPrompt).toBe(false);
                expect(screen().submissionPreview).toBeUndefined();
                expect(screen().optimizeBeforeGeneration).toBe(true);
            });
        } finally {
            await act(async () => root.unmount());
            host.remove();
            load.mockRestore();
            selection.mockRestore();
            optimize.mockRestore();
            save.mockRestore();
            submit.mockRestore();
        }
    });

    test("生成 Liblib 画面会等待自动优化，且复用当前输入的手动优化结果", async () => {
        const [{ createScreenProject }, { emptyScreenWorkflow }, { useCanvasStore }, sync, service, promptTask] = await Promise.all([
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/lib/canvas/irregular-screen-workflow"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/services/irregular-screen-generation"),
            import("../src/pages/screen-creation/screen-wizard-prompt-task"),
        ]);
        const uv = { storageKey: "resource:translation-uv", name: "translation-uv", width: 1280, height: 720 };
        const draft = emptyScreenWorkflow().drafts.main;
        const original = { positive: "烛光下的木雕".repeat(334), negative: "避免模糊".repeat(501) };
        const id = createScreenProject("先优化再生成", { ...draft, model, step: 4, completedSteps: [1, 2, 3], fields: { ...draft.fields, legacyPrompt: original.positive }, uv, originalUV: uv });
        const project = () => useCanvasStore.getState().openProject(id)!;
        const load = spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        const selection = spyOn(promptTask, "screenPromptOptimizationModel").mockReturnValue({ model: "text-model", referenceRoles: [] });
        const english = { positive: "Wood carving by candlelight.", negative: "Blur." };
        const chinese = { positive: "烛光下的木雕，雕刻纹理清晰。", negative: "模糊" };
        const automatic = Promise.withResolvers<typeof english>();
        const manual = Promise.withResolvers<typeof english & { draft: typeof chinese }>();
        const optimize = spyOn(promptTask, "optimizeScreenWizardPrompts").mockReturnValueOnce(automatic.promise).mockRejectedValueOnce(new Error("文本模型繁忙")).mockReturnValueOnce(manual.promise);
        const save = spyOn(service, "saveScreenCanvas").mockImplementation(async () => project());
        const submit = spyOn(service, "submitScreenGeneration").mockRejectedValue(new Error("已捕获提交"));
        try {
            await withScreen("/screen-creation/" + id, async (screen) => {
                await act(async () => screen().setAdvanced({ negativePrompt: original.negative }));
                expect(screen().canGenerate, screen().disabledReason).toBe(true);
                expect(screen().optimizeBeforeGeneration).toBe(true);
                expect(screen().generateLabel).toBe("生成单帧");
                let generation!: Promise<void>;
                await act(async () => {
                    generation = screen().generate();
                });
                await act(async () => screen().generate());
                expect(screen().canGenerate).toBe(false);
                expect(screen().busy).toBe(true);
                expect(screen().statusText).toBe("正在执行 AI 优化并译为英文…");
                expect(optimize).toHaveBeenCalledTimes(1);
                expect(optimize.mock.calls[0][2]).toMatchObject(original);
                expect(save).not.toHaveBeenCalled();
                expect(submit).not.toHaveBeenCalled();

                await act(async () => {
                    automatic.resolve(english);
                    await generation;
                });
                const first = save.mock.calls[0][1];
                expectLiblibPrompt(first.prompt, english.positive, screen().automaticPrompt!);
                expect(first.providerOptions).toMatchObject({ "liblib-image": { negativePrompt: english.negative } });
                expect(submit.mock.calls[0][3]).toMatchObject({ prompt: first.prompt, negativePrompt: english.negative, draft: { fields: { legacyPrompt: original.positive }, advanced: { negativePrompt: original.negative } } });
                expect(screen().prompt).toBe(original.positive);
                expect(screen().advanced.negativePrompt).toBe(original.negative);

                await act(async () => screen().generate());
                expect(optimize).toHaveBeenCalledTimes(1);
                expect(submit.mock.calls[1][3]?.prompt).toBe(first.prompt);

                const edited = { ...original, positive: "烛光下的小幅木雕" };
                await editPrompt(screen, edited.positive);
                await act(async () => screen().generate());
                expect(screen().error).toContain("提示词优化失败。文本模型繁忙");
                expect(screen().canGenerate, screen().disabledReason).toBe(true);
                expect(screen().prompt).toBe(edited.positive);
                expect(save).toHaveBeenCalledTimes(2);
                expect(submit).toHaveBeenCalledTimes(2);

                let optimization!: Promise<typeof english | undefined>;
                await act(async () => {
                    optimization = screen().promptOptimization!.run(edited, new AbortController().signal);
                });
                expect(screen().canGenerate).toBe(false);
                await act(async () => screen().generate());
                expect(save).toHaveBeenCalledTimes(2);
                expect(submit).toHaveBeenCalledTimes(2);
                await act(async () => {
                    manual.resolve({ ...english, draft: chinese });
                    const result = (await optimization)!;
                    screen().onFieldsChange({ promptOverride: result.positive, manualPrompt: true });
                    screen().setAdvanced({ negativePrompt: result.negative });
                });
                expect(screen().canGenerate, screen().disabledReason).toBe(true);
                expect(screen().optimizeBeforeGeneration).toBe(false);
                expect(screen().submissionPreview?.positive).toBe(first.prompt);
                expect(screen().submissionPreview?.negative).toBe(english.negative);
                await act(async () => screen().generate());
                expect(submit.mock.calls[2][3]?.prompt).toBe(first.prompt);
                expect(optimize).toHaveBeenCalledTimes(3);
            });

            await withScreen("/screen-creation/" + id, async (screen) => {
                expect(screen().prompt).toBe(chinese.positive);
                expect(screen().advanced.negativePrompt).toBe(chinese.negative);
                expect(screen().optimizeBeforeGeneration).toBe(false);
                await act(async () => screen().generate());
                expect(submit.mock.calls[3][3]?.prompt).toBe(save.mock.calls[0][1].prompt);
                expect(optimize).toHaveBeenCalledTimes(3);
                await editPrompt(screen, "Carved oak with a single flame.");
                await act(async () => screen().setAdvanced({ negativePrompt: "No smoke." }));
                expect(screen().optimizeBeforeGeneration).toBe(false);
                await act(async () => screen().generate());
                expectLiblibPrompt(save.mock.calls[4][1].prompt, "Carved oak with a single flame.", screen().automaticPrompt!);
                expect(submit.mock.calls[4][3]?.negativePrompt).toBe("No smoke.");
                expect(optimize).toHaveBeenCalledTimes(3);
                await editPrompt(screen, "一支蜡烛");
                expect(screen().optimizeBeforeGeneration).toBe(true);
                expect(screen().translateBeforeGeneration).toBe(true);
                expect(screen().submissionPreview).toBeUndefined();
                optimize.mockResolvedValueOnce({ positive: "A single candle.", negative: "No smoke." });
                await act(async () => screen().generate());
                expect(optimize.mock.calls[3][2].purpose).toBe("translate");
                expect(optimize.mock.calls[3][3]).toEqual([]);
                expect(screen().prompt).toBe("一支蜡烛");
                expect(submit.mock.calls[5][3]?.prompt).toContain("A single candle.");
                expect(screen().submissionPreview?.positive).toBe(submit.mock.calls[5][3]?.prompt);
            });

            selection.mockReturnValue(undefined);
            await withScreen("/screen-creation/" + id, async (screen) => {
                await editPrompt(screen, original.positive);
                expect(screen().canGenerate).toBe(false);
                expect(screen().disabledReason).toContain("Liblib 需要英文提示词，请配置可用的文本模型，或直接填写英文。");
                await act(async () => screen().setAdvanced({ negativePrompt: "" }));
                await editPrompt(screen, english.positive);
                expect(screen().canGenerate, screen().disabledReason).toBe(true);
                await act(async () => screen().generate());
                expectLiblibPrompt(save.mock.calls[6][1].prompt, english.positive, screen().automaticPrompt!);
                expect(submit).toHaveBeenCalledTimes(7);
                expect(optimize).toHaveBeenCalledTimes(4);
            });
        } finally {
            load.mockRestore();
            selection.mockRestore();
            optimize.mockRestore();
            save.mockRestore();
            submit.mockRestore();
        }
    });

    test.each(["手动优化", "自动优化", "翻译预览", "自动翻译", "自动精简", "自动翻译精简"] as const)("%s停止等待后立即恢复原稿，不接受迟到结果，重试时复用已受理任务", async (mode) => {
        const [{ createScreenProject }, { emptyScreenWorkflow }, { useCanvasStore }, sync, promptTask, taskCenter, generationTasks] = await Promise.all([
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/lib/canvas/irregular-screen-workflow"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/pages/screen-creation/screen-wizard-prompt-task"),
            import("../src/services/api/task-center"),
            import("../src/services/api/generation-task"),
        ]);
        const automatic = mode.startsWith("自动");
        const translate = mode.includes("翻译");
        const shorten = mode.endsWith("精简");
        const uv = { storageKey: "resource:wait-uv", name: "UV", width: 1280, height: 720 };
        const draft = emptyScreenWorkflow().drafts.main;
        const original = { positive: "红色机车", negative: "模糊" };
        const id = createScreenProject(mode, {
            ...draft,
            model,
            step: 4,
            completedSteps: [1, 2, 3],
            uv,
            originalUV: uv,
            fields: { ...draft.fields, scene: original.positive, promptOverride: original.positive, manualPrompt: true },
            optimizedPromptFingerprint: translate ? "prior-edit" : undefined,
        });
        const project = () => useCanvasStore.getState().openProject(id)!;
        const load = spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        const selection = spyOn(promptTask, "screenPromptOptimizationModel").mockReturnValue({ model: "text-model", referenceRoles: [] });
        const accepted = new Map<string, import("../src/services/api/task-center").GenerationTask>();
        const lookup = spyOn(taskCenter, "findGenerationTaskByClientOperation").mockImplementation(async (projectId, operationId) => (projectId === id ? accepted.get(operationId) : undefined));
        const wait = spyOn(taskCenter, "waitForGenerationTask").mockImplementation(async (taskId) => Array.from(accepted.values()).find((task) => task.id === taskId)!);
        const late = Promise.withResolvers<{ text: string }>();
        const text = spyOn(generationTasks, "runBackendGenerationTask").mockImplementation(async ({ clientOperationId, projectId }) => {
            const overflow = shorten && !accepted.size;
            const result = { text: JSON.stringify({ positive: overflow ? "a".repeat(2001) : "A red motorcycle.", negative: "Blur.", positiveZh: "优化后的机车", negativeZh: "模糊" }) };
            accepted.set(clientOperationId!, { id: "text-" + accepted.size, clientOperationId, projectId, type: "canvas_text", status: "succeeded", prompt: "", attempts: 1, createdAt: "", updatedAt: "", resultJson: JSON.stringify(result) });
            return overflow ? result : late.promise;
        });
        const save = spyOn(screenGeneration, "saveScreenCanvas").mockImplementation(async () => project());
        const submit = spyOn(screenGeneration, "submitScreenGeneration").mockRejectedValue(new Error("已捕获提交"));
        try {
            await withScreen("/screen-creation/" + id, async (screen) => {
                await act(async () => screen().setAdvanced({ negativePrompt: original.negative }));
                let turn!: Promise<unknown>;
                await act(async () => {
                    turn = automatic ? Promise.resolve(screen().generate()) : screen().promptOptimization!.run(original, new AbortController().signal, translate);
                });
                expect(screen().promptWait).toMatchObject({ automatic, phase: shorten ? "shorten" : translate ? "translate" : "optimize" });
                expect(screen().canGenerate).toBe(false);
                await act(async () => screen().generate());
                const count = shorten ? 2 : 1;
                expect(text).toHaveBeenCalledTimes(count);
                await act(async () => {
                    screen().promptWait!.stop();
                    expect(await turn).toBeUndefined();
                });
                expect(text.mock.calls.at(-1)![0].signal?.aborted).toBe(true);
                expect(screen().promptWait).toBeUndefined();
                expect(screen().canGenerate, screen().disabledReason).toBe(true);
                expect(screen().error).toBe("");
                await act(async () => late.resolve({ text: "迟到的结果" }));
                expect(screen().prompt).toBe(original.positive);
                expect(screen().advanced.negativePrompt).toBe(original.negative);
                expect(screen().submissionPreview).toBeUndefined();
                expect(screen().error).toBe("");
                expect(save).not.toHaveBeenCalled();
                expect(submit).not.toHaveBeenCalled();
                if (automatic && translate) {
                    expect(screen().translateBeforeGeneration).toBe(true);
                    lookup.mockRejectedValueOnce(new Error("暂时无法查询原任务"));
                    await act(async () => {
                        await expect(screen().promptOptimization!.run(original, new AbortController().signal, true)).rejects.toThrow("暂时无法查询原任务");
                    });
                    expect(text).toHaveBeenCalledTimes(count);
                    await act(async () => {
                        expect(await screen().promptOptimization!.run(original, new AbortController().signal, true)).toEqual(original);
                    });
                    expect(text).toHaveBeenCalledTimes(count);
                    expect(screen().submissionPreview?.positive).toContain("A red motorcycle.");
                    expect(submit).not.toHaveBeenCalled();
                }
                await act(async () => screen().generate());
                expect(text).toHaveBeenCalledTimes(count);
                expect(wait).toHaveBeenCalledTimes(count);
                expect(submit).toHaveBeenCalledTimes(1);
                expect(submit.mock.calls[0][3]?.prompt).toContain("A red motorcycle.");
            });
        } finally {
            load.mockRestore();
            selection.mockRestore();
            lookup.mockRestore();
            wait.mockRestore();
            text.mockRestore();
            save.mockRestore();
            submit.mockRestore();
        }
    });

    test.each(["failed", "cancelled"] as const)("手动优化停止等待后，原任务进入 %s，用户重试可提交新任务", async (status) => {
        const [promptTask, taskCenter, generationTasks] = await Promise.all([import("../src/pages/screen-creation/screen-wizard-prompt-task"), import("../src/services/api/task-center"), import("../src/services/api/generation-task")]);
        const selection = spyOn(promptTask, "screenPromptOptimizationModel").mockReturnValue({ model: "text-model", referenceRoles: [] });
        const draft = { positive: "红色机车", negative: "" };
        const output = { text: JSON.stringify({ positive: "A red motorcycle.", negative: "", positiveZh: "一辆红色机车", negativeZh: "" }) };
        const first = Promise.withResolvers<typeof output>();
        const text = spyOn(generationTasks, "runBackendGenerationTask").mockResolvedValue(output).mockReturnValueOnce(first.promise);
        const task = { id: "stopped-preview", type: "canvas_text", status, prompt: "", attempts: 1, createdAt: "", updatedAt: "" };
        const lookup = spyOn(taskCenter, "findGenerationTaskByClientOperation").mockImplementation(async (_, operationId) => {
            if (operationId === text.mock.calls[0][0].clientOperationId) return { ...task, clientOperationId: operationId };
        });
        const wait = spyOn(taskCenter, "waitForGenerationTask").mockRejectedValue(new taskCenter.GenerationTaskTerminalError("原任务已结束", task));
        try {
            await withScreen("/screen-creation", async (screen, upload) => {
                await upload("1280x720");
                await act(async () => screen().goStep(4));
                const optimize = () => screen().promptOptimization!.run(draft, new AbortController().signal);
                let pending!: Promise<unknown>;
                await act(async () => {
                    pending = optimize();
                });
                await act(async () => {
                    screen().promptWait!.stop();
                    expect(await pending).toBeUndefined();
                });
                expect(text).toHaveBeenCalledTimes(1);
                await act(async () => {
                    expect(await optimize()).toEqual({ positive: "一辆红色机车", negative: "" });
                });
                expect(lookup.mock.calls[0][1]).toBe(text.mock.calls[0][0].clientOperationId);
                expect(text).toHaveBeenCalledTimes(2);
                expect(text.mock.calls[1][0].clientOperationId).not.toBe(text.mock.calls[0][0].clientOperationId);
                expect(wait).not.toHaveBeenCalled();
            });
        } finally {
            first.resolve(output);
            selection.mockRestore();
            lookup.mockRestore();
            wait.mockRestore();
            text.mockRestore();
        }
    });

    test("重新打开项目或清空会话存储后仍能按项目恢复已受理的文本任务", async () => {
        const [{ createScreenProject, updateScreenProjectDraft }, { emptyScreenWorkflow }, { useCanvasStore }, sync, promptTask, taskCenter, generationTasks] = await Promise.all([
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/lib/canvas/irregular-screen-workflow"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/pages/screen-creation/screen-wizard-prompt-task"),
            import("../src/services/api/task-center"),
            import("../src/services/api/generation-task"),
        ]);
        const uv = { storageKey: "image:guest:canvas-import:optimization-recovery-uv", name: "optimization-recovery-uv", width: 1280, height: 720 };
        const draft = emptyScreenWorkflow().drafts.main;
        const id = createScreenProject("等待优化结果", { ...draft, model, step: 4, completedSteps: [1, 2, 3], fields: { ...draft.fields, legacyPrompt: "烛光下的木雕" }, uv, originalUV: uv });
        const project = () => useCanvasStore.getState().openProject(id)!;
        const load = spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        const selection = spyOn(promptTask, "screenPromptOptimizationModel").mockReturnValue({ model: "text-model", referenceRoles: ["structure"] });
        const result = { text: JSON.stringify({ positive: "Wood carving by candlelight.", negative: "Avoid blur." }) };
        const tasks = new Map<string, import("../src/services/api/task-center").GenerationTask>();
        const lookup = spyOn(taskCenter, "findGenerationTaskByClientOperation").mockImplementation(async (projectId, operationId) => {
            const task = tasks.get(operationId);
            if (task?.projectId === projectId) return task;
        });
        const wait = spyOn(taskCenter, "waitForGenerationTask")
            .mockRejectedValueOnce(new Error("暂时无法读取文本结果"))
            .mockImplementation(async (taskId) => Array.from(tasks.values()).find((task) => task.id === taskId)!);
        const runText = spyOn(generationTasks, "runBackendGenerationTask").mockImplementation(async ({ projectId, clientOperationId, mode, referenceImages }) => {
            expect(mode).toBe("text");
            expect(projectId).toBe(id);
            expect(clientOperationId).toBeTruthy();
            expect(tasks.has(clientOperationId!)).toBe(false);
            expect(referenceImages?.[0].storageKey).toBe("resource:optimization-recovery-uv");
            const attempts = tasks.size + 1;
            tasks.set(clientOperationId!, {
                id: `text-${attempts}`,
                clientOperationId,
                projectId,
                type: "canvas_text",
                status: attempts === 1 ? "running" : "succeeded",
                prompt: "",
                attempts: 1,
                createdAt: "",
                updatedAt: "",
                resultJson: JSON.stringify(result),
            });
            if (attempts === 1) throw new Error("等待文本任务超时");
            return result;
        });
        const save = spyOn(screenGeneration, "saveScreenCanvas").mockImplementation(async () => project());
        const imageTask = { id: "image-task", type: "canvas_image", status: "queued" as const, prompt: "", attempts: 1, createdAt: "", updatedAt: "" };
        const submit = spyOn(screenGeneration, "submitScreenGeneration").mockResolvedValue(imageTask);
        const recover = spyOn(screenGeneration, "recoverScreenGeneration").mockRejectedValue(new taskCenter.GenerationTaskTerminalError("图片任务失败", { ...imageTask, status: "failed" }));
        try {
            const path = "/screen-creation/" + id;
            await withScreen(path, async (screen) => {
                await act(async () => screen().generate());
                expect(screen().error).toContain("等待文本任务超时");
                expect(save).not.toHaveBeenCalled();
                expect(submit).not.toHaveBeenCalled();
            });

            const originalOperation = runText.mock.calls[0][0].clientOperationId!;
            expect(originalOperation).toBeTruthy();
            const promotedUV = { ...uv, storageKey: "resource:optimization-recovery-uv" };
            updateScreenProjectDraft(id, { ...project().creationScene!.workflow!.drafts.main, uv: promotedUV, originalUV: promotedUV });
            window.sessionStorage.clear();
            await withScreen(path, async (screen) => {
                await act(async () => screen().generate());
                expect(lookup.mock.calls.at(-1)?.slice(0, 2)).toEqual([id, originalOperation]);
                expect(screen().error).toContain("暂时无法读取文本结果");
                expect(runText).toHaveBeenCalledTimes(1);
                expect(save).not.toHaveBeenCalled();
                expect(submit).not.toHaveBeenCalled();

                tasks.get(originalOperation)!.status = "failed";
                await act(async () => screen().generate());
                const newOperation = runText.mock.calls[1][0].clientOperationId;
                expect(newOperation).toBeTruthy();
                expect(newOperation).not.toBe(originalOperation);
                expect(runText).toHaveBeenCalledTimes(2);
                expect(submit).toHaveBeenCalledTimes(1);
                expect(recover).toHaveBeenCalledTimes(1);
                expect(screen().error).toContain("图片任务失败");
            });

            window.sessionStorage.clear();
            await withScreen(path, async (screen) => {
                await act(async () => screen().generate());
                expect(lookup.mock.calls.at(-1)?.slice(0, 2)).toEqual([id, runText.mock.calls[1][0].clientOperationId]);
                expect(runText).toHaveBeenCalledTimes(2);
                expect(submit).toHaveBeenCalledTimes(2);
            });
        } finally {
            load.mockRestore();
            selection.mockRestore();
            lookup.mockRestore();
            wait.mockRestore();
            runText.mockRestore();
            save.mockRestore();
            submit.mockRestore();
            recover.mockRestore();
        }
    });

    test("Agent 续读使用生成快照的尺寸、时间和对话位置，其他草稿不显示占位，读取异常后结束等待", async () => {
        const [{ createScreenProject }, { useCanvasStore }, sync, { createCanvasNode }, { CanvasNodeType }] = await Promise.all([
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/lib/canvas/canvas-project-domain"),
            import("../src/types/canvas"),
        ]);
        const id = createScreenProject("生图进度", undefined, true);
        const project = () => useCanvasStore.getState().openProject(id)!;
        const scene = structuredClone(project().creationScene!);
        const workflow = scene.workflow!;
        const draft = { ...structuredClone(workflow.drafts.main), model, size: "720x1280", sourceVersionId: "A" };
        workflow.drafts["from-A"] = draft;
        const snapshot = { draftId: "from-A", agentMessageCount: 2, draft, modelLabel: "F.1", prompt: "竹林", createdAt: "2026-01-01T00:00:00Z" };
        const node = createCanvasNode(CanvasNodeType.Image, { x: 0, y: 0 }, { taskId: "B", status: "loading", screenVersionSnapshot: snapshot });
        node.id = scene.nodeIds.generation;
        useCanvasStore.getState().updateProject(id, { creationScene: scene, nodes: [node] });
        const load = spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        const pending = Promise.withResolvers<void>();
        const recover = spyOn(screenGeneration, "recoverScreenGeneration").mockReturnValue(pending.promise);
        try {
            const path = "/screen-creation/" + id + "?mode=agent&draft=";
            await withScreen(path + "main", async (screen) => {
                expect(screen().busy).toBe(true);
                expect(screen().agent!.generation).toBeUndefined();
            });
            await withScreen(path + "from-A", async (screen) => {
                expect(screen().agent!.generation).toEqual({ phase: "generate", messageCount: 2, startedAt: snapshot.createdAt, size: "720x1280" });
                await act(async () => pending.reject(new Error("暂时无法读取")));
                expect(screen().busy).toBe(false);
                expect(screen().agent!.generation).toBeUndefined();
                expect(screen().generateLabel).toBe("继续读取结果");
            });
        } finally {
            recover.mockRestore();
            load.mockRestore();
        }
    });

    test("在主草稿恢复已提交的修改稿任务，只更新发起制作的草稿", async () => {
        const [{ createScreenProject }, { useCanvasStore }, sync, service, { createCanvasNode }, { CanvasNodeType }, promptTask] = await Promise.all([
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/services/irregular-screen-generation"),
            import("../src/lib/canvas/canvas-project-domain"),
            import("../src/types/canvas"),
            import("../src/pages/screen-creation/screen-wizard-prompt-task"),
        ]);
        const id = createScreenProject("两份草稿");
        const project = () => useCanvasStore.getState().openProject(id)!;
        const scene = structuredClone(project().creationScene!);
        const workflow = scene.workflow!;
        workflow.drafts["from-A"] = { ...structuredClone(workflow.drafts.main), step: 4, sourceVersionId: "A", selectedVersionId: "A" };
        workflow.activeDraftId = "from-A";
        const uv = { storageKey: "resource:recovery-uv", width: 1280, height: 720 };
        Object.assign(workflow.drafts.main, { model, step: 4, completedSteps: [1, 2, 3], uv, originalUV: uv });
        workflow.drafts.main.fields.legacyPrompt = "Draft A.";
        const snapshot = { draft: structuredClone(workflow.drafts["from-A"]), modelLabel: "示例", prompt: "draft B", createdAt: "2026-01-01T00:00:00Z" };
        const node = createCanvasNode(CanvasNodeType.Image, { x: 0, y: 0 }, { taskId: "B", status: "loading", screenVersionSnapshot: snapshot });
        node.id = scene.nodeIds.generation;
        useCanvasStore.setState({ projects: [{ ...project(), creationScene: scene, nodes: [node] }] });
        spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        const completedNode = { ...node, metadata: { ...node.metadata, storageKey: "resource:result", assetId: "asset", status: "success" as const, taskStatus: "succeeded" as const } };
        let onMaterialized: typeof workflow | undefined;
        const selection = spyOn(promptTask, "screenPromptOptimizationModel").mockReturnValue({ model: "text-model", referenceRoles: [] });
        const optimize = spyOn(promptTask, "optimizeScreenWizardPrompts").mockRejectedValue(new Error("恢复期间不应优化"));
        const recover = spyOn(service, "recoverScreenGeneration")
            .mockRejectedValueOnce(new Error("原任务暂时无法读取"))
            .mockImplementation(async () => {
                useCanvasStore.getState().updateProject(id, { nodes: [completedNode] });
                onMaterialized = project().creationScene!.workflow;
            });
        try {
            await withScreen("/screen-creation/" + id + "?draft=main", async (screen) => {
                expect(screen().step).toBe(4);
                expect(screen().generateLabel).toBe("继续读取结果");
                expect(screen().optimizeBeforeGeneration).toBe(false);
                expect(screen().quoteLabel).toBe("继续读取原任务，不会重新提交");
                await act(async () => screen().generate());
                expect(optimize).not.toHaveBeenCalled();
                expect(screen().optimizeBeforeGeneration).toBe(true);
                expect(project().creationScene!.workflow!.drafts.main).toEqual(workflow.drafts.main);
                expect(project().creationScene!.workflow!.drafts["from-A"]).toMatchObject({ step: 4, selectedVersionId: "B", completedSteps: [4] });
            });
            expect(onMaterialized).toMatchObject({ lastCompletedTaskId: "B", drafts: { "from-A": { step: 4, selectedVersionId: "B" } } });
            // Older clients could persist the finished node before recording the selected version.
            useCanvasStore.setState({ projects: [{ ...project(), creationScene: scene, nodes: [completedNode] }] });
            const path = "/screen-creation/" + id + "?draft=from-A";
            await withScreen(path, async (screen) => {
                expect(screen().step).toBe(4);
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
            expect(recover).toHaveBeenCalledTimes(2);
        } finally {
            recover.mockRestore();
            selection.mockRestore();
            optimize.mockRestore();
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

    test("导入草稿保留主体供 AI 优化，生图只用 UV 控制并自动补边", async () => {
        const [{ createScreenProject }, { useCanvasStore }, sync, service, promptTask] = await Promise.all([
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/services/irregular-screen-generation"),
            import("../src/pages/screen-creation/screen-wizard-prompt-task"),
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
            styleReference: { ...subject, name: "style", storageKey: "image:guest:canvas-import:i:4" },
        };
        useCanvasStore.setState({ projects: [{ ...project(), creationScene: scene }] });
        spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        const testConfig = structuredClone(config);
        const image = testConfig.channels[0].modelCosts![0].capabilityConfig!.image!;
        image.size = { ...image.size, values: ["1024x1024", "768x1024", "1024x768"], default: "1024x1024" };
        const catalog = spyOn(configModule, "useEffectiveConfig").mockReturnValue(testConfig);
        const selection = spyOn(promptTask, "screenPromptOptimizationModel").mockReturnValue({ model: "text-model", referenceRoles: ["subject", "style"] });
        const optimize = spyOn(promptTask, "optimizeScreenWizardPrompts").mockResolvedValue({ positive: "Two wooden dancers", negative: "" });
        const save = spyOn(service, "saveScreenCanvas").mockImplementation(async () => project());
        const submit = spyOn(service, "submitScreenGeneration").mockRejectedValue(new Error("已捕获提交"));
        try {
            await withScreen("/screen-creation/" + id, async (screen) => {
                expect(screen().canGenerate, screen().disabledReason).toBe(true);
                const edited = "Two wooden dancers on a circular platform. Keep the rear window mullions visible.";
                await editPrompt(screen, `${edited} @[asset:old-subject]`);
                expect(screen().canGenerate, screen().disabledReason).toBe(true);
                await act(async () => screen().generate());
                expect(optimize.mock.calls[0][2].positive).toBe(edited);
                const subjectReferences = optimize.mock.calls[0][3];
                expect(subjectReferences.map(({ role }) => role)).toEqual(["subject", "style"]);
                expect(await subjectReferences[0].prepare()).toMatchObject({ storageKey: "resource:subject" });
                expect(await subjectReferences[1].prepare()).toMatchObject({ storageKey: "resource:style" });
                const input = save.mock.calls[0][1];
                expect(input).toMatchObject({ size: "1024x768", sizeMode: "auto", fitScreenToFrame: true, controlParameters: { controlType: "canny" } });
                expect(input).not.toHaveProperty("subjectReference");
                expect(input).not.toHaveProperty("styleReference");
                expect(input.secondaryControlParameters).toBeUndefined();
                expectLiblibPrompt(input.prompt, "Two wooden dancers", screen().automaticPrompt!);
                expect(input.prompt).not.toContain("Image 1");
                expect(submit.mock.calls[0][3]).toMatchObject({
                    draftId: "main",
                    prompt: input.prompt,
                    draft: {
                        size: "1024x768",
                        sizeMode: "auto",
                        fields: { promptOverride: `${edited} @[asset:old-subject]` },
                        uv: { storageKey: "resource:uv", width: 1280, height: 720 },
                        mask: { storageKey: "resource:mask", width: 1280, height: 720 },
                        originalUV: { storageKey: "resource:uv", width: 1280, height: 720 },
                        subject: { storageKey: "resource:subject" },
                        subjectOriginal: { storageKey: "resource:subject" },
                        styleReference: { storageKey: "resource:style" },
                    },
                });
            });
        } finally {
            catalog.mockReturnValue(config);
            selection.mockRestore();
            optimize.mockRestore();
            save.mockRestore();
            submit.mockRestore();
        }
    });

    test("普通模型提交结构约束和优化后的提示词，独立保存请求比例与交付画幅", async () => {
        const [{ createScreenProject }, { useCanvasStore }, sync, service, promptTask] = await Promise.all([
            import("../src/pages/screen-creation/screen-project-storage"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/services/irregular-screen-generation"),
            import("../src/pages/screen-creation/screen-wizard-prompt-task"),
        ]);
        const id = createScreenProject("普通模型文生图");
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
        const selection = spyOn(promptTask, "screenPromptOptimizationModel").mockReturnValue({ model: "text-model", referenceRoles: [] });
        const english = "A music box.";
        const longPrompt = "a".repeat(2001);
        const optimize = spyOn(promptTask, "optimizeScreenWizardPrompts")
            .mockImplementationOnce(async (...args) => args[6]!.validateOutput!({ positive: longPrompt, negative: "" }))
            .mockResolvedValue({ positive: english, negative: "" });
        const save = spyOn(service, "saveScreenCanvas").mockImplementation(async () => project());
        const submit = spyOn(service, "submitScreenGeneration").mockRejectedValue(new Error("已捕获提交"));
        try {
            await withScreen("/screen-creation/" + id, async (screen) => {
                const original = longPrompt + "，八音盒";
                await editPrompt(screen, original);
                expect(screen().canGenerate, screen().disabledReason).toBe(true);
                await act(async () => screen().generate());
                expect(optimize).toHaveBeenCalledTimes(1);
                expect(screen().error).toContain("最多 2000 个字符");
                expect(save).not.toHaveBeenCalled();
                expect(submit).not.toHaveBeenCalled();

                expect(screen().canGenerate, screen().disabledReason).toBe(true);
                expect(screen().modelSize).toBe("16:9");
                expect(screen().size).toBe("1024x576");
                await act(async () => screen().generate());
                expect(optimize).toHaveBeenCalledTimes(2);
                expect(optimize.mock.calls[1][6]?.clientOperationId).toBe(optimize.mock.calls[0][6]?.clientOperationId);
                expect(screen().prompt).toBe(original);
                const input = save.mock.calls[0][1];
                expect(input).toMatchObject({ size: "1024x576", modelSize: "16:9", standardImageModel: true, controlImage: uv, outputMask: mask });
                expect(input.controlParameters).toBeUndefined();
                expect(input).not.toHaveProperty("standardSubject");
                expect(input.prompt).toContain("Align fold lines, inner-frame edges");
                expect(input.prompt).toContain("platform boundaries");
                expect(input.prompt).toContain("Guide outline bounds (5,8)–(92,93).");
                expect(input.prompt).not.toContain("subject reference");
                expect(input.prompt).toBe(screen().automaticPrompt + "\n\n" + english);
                expect(submit.mock.calls[0][1].size).toBe("16:9");
                expect(submit.mock.calls[0][3]?.prompt).toBe(input.prompt);
                expect(submit.mock.calls[0][3]?.draft).toMatchObject({ size: "1024x576", modelSize: "16:9", uv, mask, subject, fields: { promptOverride: original } });
            });

            selection.mockReturnValue(undefined);
            await withScreen("/screen-creation/" + id, async (screen) => {
                expect(screen().canGenerate).toBe(false);
                expect(screen().disabledReason).toContain("最多 2000 个字符");
                await editPrompt(screen, "Follow @图片1.");
                expect(screen().canGenerate, screen().disabledReason).toBe(true);
                await act(async () => screen().generate());
                expect(optimize).toHaveBeenCalledTimes(2);
                expect(save.mock.calls[1][1].prompt).toContain("Follow @图片1.");
                expect(submit).toHaveBeenCalledTimes(2);
            });
        } finally {
            catalog.mockReturnValue(config);
            selection.mockRestore();
            optimize.mockRestore();
            save.mockRestore();
            submit.mockRestore();
        }
    });

    test("无工作流的旧画布不能通过链接切换到 Agent，保留节点设置", async () => {
        const [{ buildIrregularScreenTemplate }, { screenControlParameters, screenDefaultSettings }, { useCanvasStore }, sync, storage] = await Promise.all([
            import("../src/lib/canvas/irregular-screen-domain"),
            import("../src/lib/canvas/irregular-screen-model"),
            import("../src/stores/canvas/use-canvas-store"),
            import("../src/services/user-data-sync"),
            import("../src/services/image-storage"),
        ]);
        const controlImage = { storageKey: "resource:control", width: 1280, height: 720 };
        const outputMask = { ...controlImage, storageKey: "resource:mask" };
        const template = buildIrregularScreenTemplate({
            controlImage,
            outputMask,
            prompt: "历史提示词",
            modelSelection: { kind: "channel", channelId, modelKey },
            controlParameters: screenControlParameters(screenDefaultSettings(config, model)),
            size: "1280x720",
            sizeMode: "auto",
            maskMode: "alpha",
        });
        const id = useCanvasStore.getState().importProject({ ...template, title: "历史画布" });
        const project = () => useCanvasStore.getState().openProject(id)!;
        const load = spyOn(sync, "loadCanvasProjectForEditing").mockImplementation(async () => project());
        const resolve = spyOn(storage, "resolveImageUrl").mockResolvedValue("/synthetic-mask.png");
        const path = "/screen-creation/" + id;
        try {
            await withScreen(path + "?mode=agent", async (screen) => {
                expect(screen().agent?.active).toBe(false);
                expect(project().creationScene?.workflow?.agentMode).not.toBe(true);
                expect(screen().mask?.storageKey).toBe(controlImage.storageKey);
                expect(screen().effectiveMaskStorageKey).toBe(outputMask.storageKey);
                expect(screen().prompt).toBe("历史提示词");
            });
        } finally {
            load.mockRestore();
            resolve.mockRestore();
        }
    });

    test.each(["结构底图", "内容原图"] as const)("无工作流的旧画布含%s时仍可打开并沿用自动尺寸", async (oldReference) => {
        const [{ buildIrregularScreenTemplate }, { screenControlParameters, screenDefaultSettings }, sync, storage] = await Promise.all([
            import("../src/lib/canvas/irregular-screen-domain"),
            import("../src/lib/canvas/irregular-screen-model"),
            import("../src/services/user-data-sync"),
            import("../src/services/image-storage"),
        ]);
        const template = buildIrregularScreenTemplate({
            controlImage: { storageKey: "resource:control", width: 1280, height: 720 },
            outputMask: { storageKey: "resource:mask", width: 1280, height: 720 },
            prompt: "测试场景",
            modelSelection: { kind: "channel", channelId, modelKey },
            controlParameters: screenControlParameters(screenDefaultSettings(config, model)),
            size: "1280x720",
            sizeMode: "auto",
            maskMode: "alpha",
        });
        const control = template.nodes.find((node) => node.id === template.creationScene.nodeIds.controlImage)!;
        const reference = { ...control, id: "archived-reference", metadata: { ...control.metadata, storageKey: "resource:old-reference" } };
        template.nodes.push(reference);
        if (oldReference === "内容原图") template.creationScene.nodeIds.contentReference = reference.id;
        const generator = template.nodes.find((node) => node.id === template.generationNodeId)!;
        generator.metadata!.generationSpec!.referenceBindings.push({ id: "screen-old-reference", nodeId: reference.id, role: "reference", mediaType: "image", order: 2, resolution: "latest" });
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
            expect(screen().loadFailed).toBe(false);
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
