import localforage from "localforage";

import { getActiveUserScope, scopedStorageKey, setActiveUserScope } from "../../src/lib/user-scope";

type InstanceHook = (storeName: string, key: string, value: unknown) => Promise<void> | void;

type Scenario =
    | "image-cleanup"
    | "scope-cleanup-switch"
    | "scope-cleanup-late-canvas-reference"
    | "video-commit-race"
    | "audio-commit-race"
    | "canvas-batch-commit-race"
    | "canvas-layer-ordinary-rebase"
    | "canvas-layer-attachment-rebase"
    | "canvas-layer-attachment-without-editor"
    | "canvas-multi-output"
    | "canvas-copy-generation"
    | "canvas-version-commit-race"
    | "http-registered-generation"
    | "http-generation-mismatch"
    | "http-generation-missing"
    | "http-creation-generation"
    | "http-creation-generation-mismatch"
    | "http-creation-generation-missing"
    | "http-screen-generation"
    | "http-screen-generation-mismatch"
    | "http-screen-generation-missing"
    | "canvas-mask-batch"
    | "canvas-asset-preparation"
    | "canvas-reentry-observation"
    | "canvas-video-reentry";

function installStorageHarness() {
    const originalCreateInstance = localforage.createInstance.bind(localforage);
    const originalGetItem = localforage.getItem.bind(localforage);
    const originalSetItem = localforage.setItem.bind(localforage);
    const originalRemoveItem = localforage.removeItem.bind(localforage);
    const originalReady = localforage.ready.bind(localforage);
    const originalDriver = localforage.driver.bind(localforage);
    const originalWindow = (globalThis as { window?: unknown }).window;
    const originalNavigator = (globalThis as { navigator?: unknown }).navigator;
    const originalDocument = (globalThis as { document?: unknown }).document;
    const realSetTimeout = globalThis.setTimeout.bind(globalThis);

    const defaultValues = new Map<string, unknown>();
    const instanceValues = new Map<string, Map<string, unknown>>();
    const localStorageValues = new Map<string, string>();
    const scheduled: Promise<void>[] = [];
    const hooks: { onSet?: InstanceHook; onGet?: InstanceHook } = {};
    const lockTails = new Map<string, Promise<void>>();

    const storeValues = (storeName: string) => {
        let values = instanceValues.get(storeName);
        if (!values) {
            values = new Map<string, unknown>();
            instanceValues.set(storeName, values);
        }
        return values;
    };

    localforage.getItem = (async (key: string) => {
        const value = defaultValues.get(key) ?? null;
        if (hooks.onGet) await hooks.onGet("app_state", key, value);
        return value;
    }) as typeof localforage.getItem;
    localforage.setItem = (async (key: string, value: unknown) => {
        defaultValues.set(key, value);
        await hooks.onSet?.("app_state", key, value);
        return value;
    }) as typeof localforage.setItem;
    localforage.removeItem = (async (key: string) => {
        defaultValues.delete(key);
    }) as typeof localforage.removeItem;
    localforage.createInstance = ((options: { storeName?: string }) => {
        const storeName = options.storeName || "default";
        const values = storeValues(storeName);
        return {
            getItem: async (key: string) => values.get(key) ?? null,
            setItem: async (key: string, value: unknown) => {
                values.set(key, value);
                await hooks.onSet?.(storeName, key, value);
                return value;
            },
            removeItem: async (key: string) => {
                values.delete(key);
            },
            iterate: async (iterator: (value: unknown, key: string, iterationNumber: number) => unknown) => {
                let index = 1;
                for (const [key, value] of values) {
                    const result = iterator(value, key, index);
                    index += 1;
                    if (result !== undefined) return result;
                }
                return undefined;
            },
            clear: async () => values.clear(),
            keys: async () => [...values.keys()],
            length: async () => values.size,
        } as never;
    }) as typeof localforage.createInstance;

    Object.defineProperty(globalThis, "window", {
        configurable: true,
        writable: true,
        value: {
            localStorage: {
                getItem: (key: string) => localStorageValues.get(key) ?? null,
                setItem: (key: string, value: string) => localStorageValues.set(key, value),
                removeItem: (key: string) => localStorageValues.delete(key),
            },
            setTimeout: (handler: () => unknown, delay = 0) => {
                const scheduledRun = new Promise<void>((resolve, reject) => {
                    realSetTimeout(() => {
                        Promise.resolve(handler()).then(() => resolve(), reject);
                    }, delay);
                });
                scheduled.push(scheduledRun);
                return scheduled.length;
            },
            clearTimeout: () => undefined,
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
            dispatchEvent: () => true,
        },
    });
    Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        writable: true,
        value: {
            locks: {
                request: async <T>(name: string, callback: () => Promise<T>) => {
                    const previous = lockTails.get(name) ?? Promise.resolve();
                    let release!: () => void;
                    const tail = new Promise<void>((resolve) => {
                        release = resolve;
                    });
                    const queued = previous.catch(() => undefined).then(() => tail);
                    lockTails.set(name, queued);
                    await previous.catch(() => undefined);
                    try {
                        return await callback();
                    } finally {
                        release();
                        if (lockTails.get(name) === queued) lockTails.delete(name);
                    }
                },
            },
        },
    });
    delete (globalThis as { document?: unknown }).document;

    return {
        hooks,
        scheduled,
        realSetTimeout,
        async enableIndexedDB() {
            const { name, storeName } = localforage.config();
            const database = await new Promise<IDBDatabase>((resolve, reject) => {
                const request = indexedDB.open(name!, 1);
                request.onupgradeneeded = () => request.result.createObjectStore(storeName!);
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
            });
            const access = (mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest) =>
                new Promise<unknown>((resolve, reject) => {
                    const transaction = database.transaction(storeName!, mode);
                    const request = operation(transaction.objectStore(storeName!));
                    transaction.oncomplete = () => resolve(request.result);
                    transaction.onabort = () => reject(transaction.error);
                });
            localforage.ready = (() => Promise.resolve()) as typeof localforage.ready;
            localforage.driver = () => localforage.INDEXEDDB;
            localforage.getItem = ((key: string) => access("readonly", (store) => store.get(key)).then((value) => value ?? null)) as typeof localforage.getItem;
            localforage.setItem = ((key: string, value: unknown) => access("readwrite", (store) => store.put(value, key)).then(() => value)) as typeof localforage.setItem;
            localforage.removeItem = ((key: string) => access("readwrite", (store) => store.delete(key)).then(() => undefined)) as typeof localforage.removeItem;
        },
        restore() {
            localforage.createInstance = originalCreateInstance as typeof localforage.createInstance;
            localforage.getItem = originalGetItem;
            localforage.setItem = originalSetItem;
            localforage.removeItem = originalRemoveItem;
            localforage.ready = originalReady;
            localforage.driver = originalDriver;
            if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
            else Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: originalWindow });
            if (originalNavigator === undefined) delete (globalThis as { navigator?: unknown }).navigator;
            else Object.defineProperty(globalThis, "navigator", { configurable: true, writable: true, value: originalNavigator });
            if (originalDocument === undefined) delete (globalThis as { document?: unknown }).document;
            else Object.defineProperty(globalThis, "document", { configurable: true, writable: true, value: originalDocument });
        },
    };
}

async function runImageCleanup() {
    const previousScope = getActiveUserScope();
    const harness = installStorageHarness();
    const scope = "generation-image-cleanup";
    const usedKey = `generation-image:${scope}:used`;
    const unusedKey = `generation-image:${scope}:unused`;
    const imageStorage = await import("../../src/services/image-storage.ts?generation-image-cleanup-contract-worker");

    try {
        setActiveUserScope(scope);
        await imageStorage.setImageBlob(usedKey, new Blob(["used"], { type: "image/png" }));
        await imageStorage.setImageBlob(unusedKey, new Blob(["unused"], { type: "image/png" }));
        await imageStorage.cleanupUnusedImages({ assets: [{ data: { storageKey: usedKey } }] });
        return {
            usedPresent: (await imageStorage.getImageBlob(usedKey)) instanceof Blob,
            unusedPresent: (await imageStorage.getImageBlob(unusedKey)) instanceof Blob,
        };
    } finally {
        setActiveUserScope(previousScope);
        harness.restore();
    }
}

async function runScopeCleanupAfterSwitch() {
    const previousScope = getActiveUserScope();
    const harness = installStorageHarness();
    const scopeA = "cleanup-account-a";
    const scopeB = "cleanup-account-b";
    const referencedKey = `image:${scopeA}:canvas-only`;
    const unusedKey = `image:${scopeA}:unused`;
    const otherScopeKey = `image:${scopeB}:unrelated`;

    try {
        setActiveUserScope(scopeA);
        const imageStorage = await import("../../src/services/image-storage.ts?scope-cleanup-switch-worker");
        const { useAssetStore } = await import("../../src/stores/use-asset-store");
        const { useCanvasStore } = await import("../../src/stores/canvas/use-canvas-store");
        await imageStorage.setImageBlob(referencedKey, new Blob(["account-a-referenced"], { type: "image/png" }));
        await imageStorage.setImageBlob(unusedKey, new Blob(["account-a-unused"], { type: "image/png" }));
        await imageStorage.setImageBlob(otherScopeKey, new Blob(["account-b-unrelated"], { type: "image/png" }));
        useAssetStore.setState({ assets: [] });
        useCanvasStore.setState({
            projects: [
                {
                    id: "canvas-account-a",
                    title: "account A",
                    createdAt: "2026-08-14T00:00:00.000Z",
                    updatedAt: "2026-08-14T00:00:00.000Z",
                    nodes: [
                        {
                            id: "node-account-a-image",
                            type: "image",
                            title: "account A image",
                            position: { x: 0, y: 0 },
                            width: 1,
                            height: 1,
                            metadata: { storageKey: referencedKey },
                        },
                    ],
                    connections: [],
                    chatSessions: [],
                    activeChatId: null,
                    backgroundMode: "dots",
                    showImageInfo: false,
                    viewport: { x: 0, y: 0, k: 1 },
                    directorScenes: [],
                },
            ],
        } as never);

        useAssetStore.getState().cleanupImages({ assets: [] });
        const cleanupRun = harness.scheduled.at(-1);
        if (!cleanupRun) throw new Error("cleanup was not scheduled");

        setActiveUserScope(scopeB);
        useAssetStore.setState({ assets: [] });
        useCanvasStore.setState({
            projects: [
                {
                    id: "canvas-account-b",
                    title: "account B",
                    createdAt: "2026-08-14T00:00:00.000Z",
                    updatedAt: "2026-08-14T00:00:00.000Z",
                    nodes: [],
                    connections: [],
                    chatSessions: [],
                    activeChatId: null,
                    backgroundMode: "dots",
                    showImageInfo: false,
                    viewport: { x: 0, y: 0, k: 1 },
                    directorScenes: [],
                },
            ],
        } as never);
        await cleanupRun;

        return {
            referencedPresent: (await imageStorage.getImageBlob(referencedKey)) instanceof Blob,
            unusedPresent: (await imageStorage.getImageBlob(unusedKey)) instanceof Blob,
            otherScopePresent: (await imageStorage.getImageBlob(otherScopeKey)) instanceof Blob,
        };
    } finally {
        setActiveUserScope(previousScope);
        harness.restore();
    }
}

async function runScopeCleanupAfterLateCanvasReference() {
    const previousScope = getActiveUserScope();
    const harness = installStorageHarness();
    const scope = "cleanup-late-canvas-reference";
    const referencedKey = `image:${scope}:late-canvas-only`;
    const unusedKey = `image:${scope}:unused`;

    try {
        setActiveUserScope(scope);
        const imageStorage = await import("../../src/services/image-storage.ts?scope-cleanup-late-canvas-reference-worker");
        const { useAssetStore } = await import("../../src/stores/use-asset-store");
        const { useCanvasStore } = await import("../../src/stores/canvas/use-canvas-store");
        await imageStorage.setImageBlob(referencedKey, new Blob(["late-canvas-reference"], { type: "image/png" }));
        await imageStorage.setImageBlob(unusedKey, new Blob(["still-unused"], { type: "image/png" }));
        useAssetStore.setState({ assets: [] });
        useCanvasStore.setState({ projects: [] });

        useAssetStore.getState().cleanupImages({ assets: [] });
        const cleanupRun = harness.scheduled.at(-1);
        if (!cleanupRun) throw new Error("cleanup was not scheduled");

        useCanvasStore.setState({
            projects: [
                {
                    id: "canvas-late-reference",
                    title: "late reference",
                    createdAt: "2026-08-14T00:00:00.000Z",
                    updatedAt: "2026-08-14T00:00:00.000Z",
                    nodes: [
                        {
                            id: "node-late-reference",
                            type: "image",
                            title: "late referenced image",
                            position: { x: 0, y: 0 },
                            width: 1,
                            height: 1,
                            metadata: { storageKey: referencedKey },
                        },
                    ],
                    connections: [],
                    chatSessions: [],
                    activeChatId: null,
                    backgroundMode: "dots",
                    showImageInfo: false,
                    viewport: { x: 0, y: 0, k: 1 },
                    directorScenes: [],
                },
            ],
        } as never);

        await cleanupRun;

        return {
            referencedPresent: (await imageStorage.getImageBlob(referencedKey)) instanceof Blob,
            unusedPresent: (await imageStorage.getImageBlob(unusedKey)) instanceof Blob,
        };
    } finally {
        setActiveUserScope(previousScope);
        harness.restore();
    }
}

async function runMediaCommitRace(mediaType: "video" | "audio") {
    const previousScope = getActiveUserScope();
    const harness = installStorageHarness();
    const scope = `generation-media-commit-race-${mediaType}`;
    let releaseMediaWrite!: () => void;
    const mediaWriteGate = new Promise<void>((resolve) => {
        releaseMediaWrite = resolve;
    });
    let mediaWriteStartedResolve!: () => void;
    const mediaWriteStarted = new Promise<void>((resolve) => {
        mediaWriteStartedResolve = resolve;
    });
    let blocked = false;
    harness.hooks.onSet = async (storeName, key) => {
        if (!blocked && storeName === "media_files" && key.startsWith(`generation-${mediaType}:${scope}:`)) {
            blocked = true;
            mediaWriteStartedResolve();
            await mediaWriteGate;
        }
    };

    try {
        setActiveUserScope(scope);
        const { materializeGenerationTaskAssets } = await import("../../src/services/project-asset-sync.ts?generation-media-commit-race-worker");
        const { useAssetStore } = await import("../../src/stores/use-asset-store");
        await import("../../src/stores/canvas/use-canvas-store");
        const fileStorage = await import("../../src/services/file-storage");
        const task = {
            id: `remote-generation-media-race-${mediaType}`,
            provider: "remote-test-provider",
            type: mediaType,
            status: "succeeded",
            prompt: "redacted",
            attempts: 1,
            resultState: "PENDING_MATERIALIZATION",
            resultJson: JSON.stringify(
                mediaType === "video"
                    ? {
                          mode: "video",
                          video: {
                              dataUrl: "data:video/mp4;base64,AAAA",
                              width: 16,
                              height: 9,
                              mimeType: "video/mp4",
                          },
                      }
                    : {
                          mode: "audio",
                          audio: {
                              dataUrl: "data:audio/mpeg;base64,AAAA",
                              mimeType: "audio/mpeg",
                          },
                      },
            ),
            createdAt: "2026-08-14T00:00:00.000Z",
            updatedAt: "2026-08-14T00:00:00.000Z",
        } as const;

        const materializing = materializeGenerationTaskAssets(task as never);
        await mediaWriteStarted;
        useAssetStore.getState().cleanupImages({ assets: [] });
        const cleanupRun = harness.scheduled.at(-1);
        if (!cleanupRun) throw new Error("cleanup was not scheduled");
        await Promise.race([
            cleanupRun,
            new Promise<void>((resolve) => {
                harness.realSetTimeout(resolve, 20);
            }),
        ]);

        releaseMediaWrite();
        const materialized = await materializing;
        await cleanupRun;

        const assetId = materialized.outputs?.[0]?.materializedAssetId;
        const asset = useAssetStore.getState().assets.find((candidate) => candidate.id === assetId);
        const storageKey = asset?.kind === "video" || asset?.kind === "audio" ? asset.data.storageKey : undefined;
        const blobPresent = storageKey ? (await fileStorage.getMediaBlob(storageKey)) instanceof Blob : false;
        const generationAssetCount = useAssetStore.getState().assets.filter((candidate) => candidate.metadata?.generationEffectKey === `materialize:${task.id}:0`).length;
        return { kind: asset?.kind, storageKey, blobPresent, generationAssetCount };
    } finally {
        releaseMediaWrite();
        setActiveUserScope(previousScope);
        harness.restore();
    }
}

async function runCanvasBatchCommitRace(multiOutput = false, mask = false, reentry = false, video = false) {
    const harness = installStorageHarness();
    const previousScope = getActiveUserScope();
    const { apiClient } = await import("../../src/services/api/request");
    const originalAdapter = apiClient.defaults.adapter;
    apiClient.defaults.adapter = async (config) => {
        if (config.method !== "post" || config.url !== "/resources/access") throw new Error(`Unexpected request: ${config.method} ${config.url}`);
        const requests = JSON.parse(config.data) as { resourceId: string; variant: string }[];
        const items = requests.map(({ resourceId, variant }) => {
            if (!["image-0", "image-1", "image-2", "image-3"].includes(resourceId)) throw new Error(`Unexpected resource: ${resourceId}`);
            return {
                resourceId,
                access: {
                    resourceId,
                    requestedVariant: variant,
                    actualVariant: variant,
                    url: `/api/resources/${resourceId}/content`,
                    delivery: "platform-local",
                    issuedAt: new Date().toISOString(),
                    refreshAt: new Date(Date.now() + 60000).toISOString(),
                    revision: "test",
                },
            };
        });
        return { config, headers: {}, status: 200, statusText: "OK", data: { code: 0, data: { items }, msg: "ok" } };
    };
    let unregister: (() => void) | undefined;
    try {
        setActiveUserScope("canvas-batch-commit-race");
        if (video) {
            const { primeResourceBlobCache } = await import("../../src/services/resource-blob-cache");
            for (const index of [0, 1]) await primeResourceBlobCache(`resource:image-${index}`, new Blob(["test-video"], { type: "video/mp4" }), { createObjectURL: false });
        }
        const { useCanvasStore, flushCanvasStorePersistence, CANVAS_STORE_KEY } = await import("../../src/stores/canvas/use-canvas-store");
        const { useAssetStore } = await import("../../src/stores/use-asset-store");
        const { applyCanvasGenerationTaskNodeEffect, registerCanvasGenerationLiveProject } = await import("../../src/services/canvas-generation-consumer");
        const { createCanvasStateWriter } = await import("../../src/lib/canvas/canvas-editor-state");
        const { localForageStorageForScope } = await import("../../src/lib/localforage-storage");
        const { parseCanvasStorageDocument } = await import("../../src/lib/canvas/canvas-storage-revision");
        const { CanvasNodeType } = await import("../../src/types/canvas");
        const projectId = useCanvasStore.getState().createProject("batch race");
        const nodes = Array.from({ length: 5 }, (_, index) => ({
            id: `node-${index}`,
            type: video ? CanvasNodeType.Video : CanvasNodeType.Image,
            title: `image-${index}`,
            position: { x: index * 400, y: 0 },
            width: 320,
            height: 240,
            metadata: {
                taskId: `task-${index}`,
                status: index < 2 ? ("loading" as const) : ("error" as const),
                content: undefined,
                storageKey: undefined,
                assetId: undefined,
                taskProgress: undefined,
                taskCompletedAt: undefined,
                ...(mask ? { batchRootId: "mask-root" } : {}),
            },
        })).filter((node) => !multiOutput || node.id !== "node-1");
        const ref: { current: import("../../src/types/canvas").CanvasNodeData[] } = { current: nodes };
        if (mask)
            ref.current = [
                ...nodes,
                { id: "mask-root", type: CanvasNodeType.Image, title: "局部重绘", position: { x: -400, y: 0 }, width: 320, height: 240, metadata: { isBatchRoot: true, batchChildIds: nodes.map((node) => node.id), status: "loading" } },
            ];
        const setNodes = createCanvasStateWriter(ref, () => {});
        useCanvasStore.getState().updateProject(projectId, { nodes: ref.current });
        await flushCanvasStorePersistence();
        if (reentry) {
            useCanvasStore
                .getState()
                .updateProject(projectId, { nodes: ref.current.map((node) => (node.id === "node-0" ? { ...node, metadata: { ...node.metadata, status: "error", errorDetails: "previous apply failed", resourceReloadAvailable: true } } : node)) });
            await flushCanvasStorePersistence();
            setNodes((current) => current.map((node) => (node.id === "node-0" ? { ...node, metadata: { ...node.metadata, status: "loading", taskStage: "正在重新加载资源" } } : node)));
        }
        // 模拟任务状态已到编辑器、自动保存尚未跟上的真实生成完成窗口。
        setNodes((current) => current.map((node) => ({ ...node, metadata: { ...node.metadata, taskStage: "正在应用结果" } })));
        useAssetStore.setState({
            assets: (multiOutput ? [0, 1, 2, 3] : [0, 1]).map((index) => ({
                id: `asset-${index}`,
                kind: video ? ("video" as const) : ("image" as const),
                title: "generated",
                coverUrl: "/image.png",
                tags: [],
                createdAt: "2026-09-21T00:00:00Z",
                updatedAt: "2026-09-21T00:00:00Z",
                data: { url: "/video.mp4", dataUrl: "/image.png", storageKey: `resource:image-${index}`, width: multiOutput ? 640 + index : 640, height: mask ? 360 : 480, bytes: 100, mimeType: video ? "video/mp4" : "image/png", duration: 5 },
            })),
        });
        unregister = registerCanvasGenerationLiveProject({ scope: getActiveUserScope(), projectId, adapter: { read: () => ({ nodes: ref.current, connections: [], chatSessions: [], activeChatId: null }), write: (state) => setNodes(state.nodes) } });
        let edited = false;
        harness.hooks.onSet = (storeName, _key, value) => {
            if (edited || storeName !== "app_state" || typeof value !== "string" || !value.includes("attach:task-")) return;
            edited = true;
            setNodes((current) => [...current.map((node) => (node.id === "node-0" ? { ...node, title: "用户改名", position: { x: 700, y: 500 } } : node)), { ...nodes[0], id: "new-during-save", metadata: {} }]);
        };
        await Promise.all(
            (multiOutput ? [0] : [0, 1]).map((index) =>
                applyCanvasGenerationTaskNodeEffect({
                    projectId,
                    nodeId: `node-${index}`,
                    nodesRef: ref,
                    setNodes,
                    task: {
                        id: `task-${index}`,
                        projectId,
                        type: video ? "canvas_video" : "canvas_image",
                        status: "succeeded",
                        prompt: "test",
                        attempts: 1,
                        createdAt: "2026-09-21T00:00:00Z",
                        updatedAt: "2026-09-21T00:00:01Z",
                        ...(mask ? { inputJson: JSON.stringify({ metadata: { edit: "mask" } }) } : {}),
                        resultJson: multiOutput ? JSON.stringify({ images: [0, 1, 2, 3].map((i) => ({ dataUrl: "/image.png", storageKey: `resource:image-${i}` })) }) : "{}",
                        ...(multiOutput ? { outputs: [0, 1, 2, 3].map((i) => ({ outputIndex: i, mediaType: "image" as const, materializedAssetId: `asset-${i}` })) } : {}),
                    },
                    output: { outputIndex: 0, mediaType: video ? "video" : "image", materializedAssetId: `asset-${index}` },
                    effectKey: `attach:task-${index}:0`,
                }),
            ),
        );
        useCanvasStore.getState().updateProject(projectId, { nodes: ref.current });
        await flushCanvasStorePersistence();
        const stored = parseCanvasStorageDocument(await localForageStorageForScope(getActiveUserScope()).getItem(CANVAS_STORE_KEY), []);
        const restored = stored.state.projects.find((project) => project.id === projectId)?.nodes;
        const live = ref.current;
        if (multiOutput) {
            setNodes(restored!);
            await applyCanvasGenerationTaskNodeEffect({
                projectId,
                nodeId: "node-0",
                nodesRef: ref,
                setNodes,
                task: {
                    id: "task-0",
                    projectId,
                    type: "canvas_image",
                    status: "succeeded",
                    prompt: "test",
                    attempts: 1,
                    createdAt: "",
                    updatedAt: "",
                    resultJson: JSON.stringify({ images: [0, 1, 2, 3].map((i) => ({ dataUrl: "/image.png", storageKey: `resource:image-${i}` })) }),
                },
                output: { outputIndex: 0, mediaType: "image", materializedAssetId: "asset-0" },
                effectKey: "attach:task-0:0",
            });
        }
        return { edited, live, restored, replayed: ref.current };
    } finally {
        unregister?.();
        apiClient.defaults.adapter = originalAdapter;
        setActiveUserScope(previousScope);
        harness.restore();
    }
}

/** 使用真实画布存储和生成持久化入口验证复制流程，不调用供应商或生成付费媒体。 */
async function runCanvasCopyGeneration() {
    const harness = installStorageHarness();
    const previousScope = getActiveUserScope();
    try {
        setActiveUserScope("canvas-copy-generation");
        const { useCanvasStore, flushCanvasStorePersistence, CANVAS_STORE_KEY } = await import("../../src/stores/canvas/use-canvas-store");
        const { persistCanvasGenerationEffect } = await import("../../src/services/canvas-generation-consumer");
        const { isolateCopiedNodeMetadata } = await import("../../src/lib/canvas/canvas-node-copy");
        const { localForageStorageForScope } = await import("../../src/lib/localforage-storage");
        const { parseCanvasStorageDocument } = await import("../../src/lib/canvas/canvas-storage-revision");
        const { CanvasNodeType } = await import("../../src/types/canvas");
        const projectId = useCanvasStore.getState().createProject("copy generation");
        const readNodes = async () => {
            const stored = parseCanvasStorageDocument(await localForageStorageForScope(getActiveUserScope()).getItem(CANVAS_STORE_KEY));
            return stored.state.projects.find((project) => project.id === projectId)!.nodes;
        };
        const initial: import("../../src/types/canvas").CanvasNodeData = {
            id: "source",
            type: CanvasNodeType.Image,
            title: "source",
            position: { x: 0, y: 0 },
            width: 320,
            height: 240,
            metadata: { content: "original-image", prompt: "test prompt", status: "success" },
        };
        useCanvasStore.getState().updateProject(projectId, { nodes: [initial] });
        await flushCanvasStorePersistence();
        const sourceEffect = "attach-node:old-task:source:0";
        await persistCanvasGenerationEffect({
            projectId,
            effectKey: sourceEffect,
            previousNodes: [initial],
            nodes: [{ ...initial, metadata: { ...initial.metadata, generationEffectKeys: [sourceEffect] } }],
        });
        const source = (await readNodes())[0]!;
        const copy = { ...source, id: "copy", title: "source_copy1", position: { x: 400, y: 0 }, metadata: isolateCopiedNodeMetadata(source, new Map([["source", "copy"]])) };
        useCanvasStore.getState().updateProject(projectId, { nodes: [source, copy] });
        await flushCanvasStorePersistence();
        const beforeGeneration = await readNodes();
        if (!beforeGeneration.some((node) => node.id === "copy")) throw new Error("复制节点在普通保存后丢失");

        const pendingNodes = [source, { ...copy, metadata: { ...copy.metadata, status: "loading" as const, taskId: "new-task" } }];
        useCanvasStore.getState().updateProject(projectId, { nodes: pendingNodes });
        await flushCanvasStorePersistence();
        // Force a real same-field race: the generation snapshot also changed the
        // title while the latest ordinary save already persisted a user rename.
        useCanvasStore.getState().updateProject(projectId, { nodes: pendingNodes.map((node) => (node.id === "copy" ? { ...node, title: "Latest user title", position: { x: 700, y: 500 } } : node)) });
        await flushCanvasStorePersistence();
        const copyEffect = "attach-node:new-task:copy:0";
        await persistCanvasGenerationEffect({
            projectId,
            effectKey: copyEffect,
            previousNodes: pendingNodes,
            nodes: pendingNodes.map((node) => (node.id === "copy" ? { ...node, title: "Stale generation title", metadata: { ...node.metadata, content: "new-image", status: "success", generationEffectKeys: [copyEffect] } } : node)),
        });
        await flushCanvasStorePersistence();
        return { beforeGeneration, restored: await readNodes() };
    } finally {
        setActiveUserScope(previousScope);
        harness.restore();
    }
}

async function runCanvasVersionCommitRace() {
    const harness = installStorageHarness();
    const previousScope = getActiveUserScope();
    try {
        setActiveUserScope("canvas-version-commit-race");
        const { useCanvasStore, flushCanvasStorePersistence, CANVAS_STORE_KEY } = await import("../../src/stores/canvas/use-canvas-store");
        const { persistCanvasGenerationEffect } = await import("../../src/services/canvas-generation-consumer");
        const { appendImageEditVersion } = await import("../../src/lib/canvas/canvas-media-versions");
        const { commitCanvasGenerationResult } = await import("../../src/lib/canvas/canvas-generation-result");
        const { localForageStorageForScope } = await import("../../src/lib/localforage-storage");
        const { parseCanvasStorageDocument } = await import("../../src/lib/canvas/canvas-storage-revision");
        const { CanvasNodeType } = await import("../../src/types/canvas");
        type Node = import("../../src/types/canvas").CanvasNodeData;
        const image = (id: string, metadata: Node["metadata"]): Node => ({ id, type: CanvasNodeType.Image, title: id, position: { x: 0, y: 0 }, width: 80, height: 80, metadata });
        const projectId = useCanvasStore.getState().createProject("version generation");
        const readNodes = async () => {
            const stored = parseCanvasStorageDocument(await localForageStorageForScope(getActiveUserScope()).getItem(CANVAS_STORE_KEY));
            return stored.state.projects.find((project) => project.id === projectId)!.nodes;
        };
        const source = image("source", { content: "/original.png", status: "success" });
        const pending = ["first", "second"].map((id) => image(id, { taskId: id, status: "loading", imagePromptEditSource: { nodeId: source.id } }));
        const baseline = pending.reduce((nodes, node) => appendImageEditVersion(nodes, source.id, node), [source]);
        useCanvasStore.getState().updateProject(projectId, { nodes: baseline });
        await flushCanvasStorePersistence();
        useCanvasStore.getState().updateProject(projectId, { nodes: baseline.filter((node) => node.id !== source.id) });
        await flushCanvasStorePersistence();

        const completion = (nodeId: string) => {
            const before = baseline.find((node) => node.id === nodeId)!;
            const effectKey = `attach-node:${nodeId}:${nodeId}:0`;
            const result: Node = { ...before, metadata: { ...before.metadata, taskStatus: "succeeded", status: "success", content: `/${nodeId}.png`, generationEffectKeys: [effectKey] } };
            return {
                projectId,
                effectKey,
                completedTaskId: nodeId,
                previousNodes: baseline,
                nodes: commitCanvasGenerationResult(baseline, before, result, nodeId, [], { deferPromptEditPromotion: true }),
                versionPromotion: { rootId: source.id, nodeId },
            };
        };
        await Promise.all([persistCanvasGenerationEffect(completion("first")), persistCanvasGenerationEffect(completion("second"))]);
        const restored = await readNodes();
        useCanvasStore.getState().updateProject(projectId, { nodes: restored.map((node) => ({ ...node, metadata: { ...node.metadata, versionPrimary: node.id === "first" } })) });
        await flushCanvasStorePersistence();
        await persistCanvasGenerationEffect(completion("second"));
        return { restored, replayed: await readNodes() };
    } finally {
        setActiveUserScope(previousScope);
        harness.restore();
    }
}

async function runHTTPRegisteredGeneration(variant: "registered" | "mismatch" | "missing" = "registered", screen = false, creation = false) {
    const harness = installStorageHarness();
    const previousScope = getActiveUserScope();
    const originalCrypto = globalThis.crypto;
    const originalIndexedDB = globalThis.indexedDB;
    const { apiClient } = await import("../../src/services/api/request");
    const originalAdapter = apiClient.defaults.adapter;
    const assetId = "generation_e8a36a9adf905e4dfd72cd164c1f5b412e6464d00dc490e3d988121db742e6e4";
    const storageKey = "resource:http-image";
    const asset = {
        id: assetId,
        kind: "image",
        title: "用户已修改标题",
        category: "material",
        tags: ["精选"],
        status: "confirmed",
        source: "生成任务",
        createdAt: "2026-08-14T00:00:00.000Z",
        updatedAt: "2026-08-14T00:00:00.000Z",
        coverUrl: "/api/resources/http-image/file",
        metadata: { taskId: "task-http-recovery", generationEffectKey: "materialize:task-http-recovery:0", outputIndex: 0 },
        data: { dataUrl: "/api/resources/http-image/file", storageKey, width: 640, height: 480, bytes: 100, mimeType: "image/png" },
    };
    const requests: string[] = [];
    let savedProject: import("../../src/stores/canvas/use-canvas-store").CanvasProject | undefined;
    let remoteProject: import("../../src/stores/canvas/use-canvas-store").CanvasProject;
    let polledTask: import("../../src/services/api/task-center").GenerationTask;
    apiClient.defaults.adapter = async (config) => {
        requests.push(`${config.method}:${config.url}`);
        const body = typeof config.data === "string" ? JSON.parse(config.data) : config.data;
        let data: unknown;
        if (config.url === "/tasks/task-http-recovery") data = polledTask;
        else if (config.url === "/assets/batch") data = { assets: body.ids.includes(assetId) && variant !== "missing" ? [{ ...asset, data: { ...asset.data, storageKey: variant === "mismatch" ? "resource:other-image" : storageKey } }] : [] };
        else if (config.url === "/resources/access")
            data = {
                items: [
                    {
                        access: {
                            resourceId: "http-image",
                            requestedVariant: "original",
                            actualVariant: "original",
                            url: "/api/resources/http-image/file",
                            delivery: "platform-local",
                            issuedAt: new Date().toISOString(),
                            expiresAt: new Date(Date.now() + 3600000).toISOString(),
                        },
                    },
                ],
            };
        else if (config.method === "get" && config.url?.startsWith("/canvas-projects/")) data = { project: remoteProject };
        else if (config.method === "patch" && config.url === `/canvas-projects/${remoteProject.id}/operations`) {
            const request = body as import("../../src/services/api/user-data").CanvasOperationsRequest;
            if (!request.mutationId || request.baseRevision !== remoteProject.revision || !request.operations.length) throw new Error("保存请求缺少操作身份或正确版本基线");
            const next = structuredClone(remoteProject);
            for (const operation of request.operations) {
                if (operation.type !== "patch_node") throw new Error(`恢复已有节点不应提交 ${operation.type}`);
                const target = next.nodes.find((node) => node.id === operation.id);
                if (!target || JSON.stringify(Object.keys(operation.patch).sort()) !== JSON.stringify(Object.keys(operation.before || {}).sort())) throw new Error("节点补丁缺少完整基线");
                for (const [path, value] of Object.entries(operation.patch)) {
                    const segments = path.split(".");
                    let cursor = target as unknown as Record<string, unknown>;
                    for (const segment of segments.slice(0, -1)) {
                        const child = cursor[segment];
                        if (child === undefined) cursor[segment] = {};
                        else if (!child || typeof child !== "object" || Array.isArray(child)) throw new Error("节点补丁路径无效");
                        cursor = cursor[segment] as Record<string, unknown>;
                    }
                    const key = segments.at(-1)!;
                    if (JSON.stringify(cursor[key] ?? null) !== JSON.stringify(operation.before![path] ?? null)) throw new Error("节点补丁基线与服务端不一致");
                    if (value === null) delete cursor[key];
                    else cursor[key] = value;
                }
            }
            savedProject = { ...next, revision: (remoteProject.revision || 0) + 1 };
            if (savedProject?.nodes[0]?.metadata?.assetId !== assetId || savedProject.nodes[0].metadata.storageKey !== storageKey) throw new Error("保存 payload 没有引用已登记素材");
            remoteProject = structuredClone(savedProject);
            data = { project: { id: savedProject.id, title: savedProject.title, createdAt: savedProject.createdAt, updatedAt: savedProject.updatedAt, revision: savedProject.revision }, mutationId: request.mutationId };
        } else throw new Error(`不应调用 ${config.method}:${config.url}`);
        return { config, status: 200, statusText: "OK", headers: {}, data: { code: 0, data, msg: "ok" } };
    };
    try {
        // 内网 HTTP 仅保留 CSPRNG；不能靠测试提供 Web Lock / subtle / randomUUID 掩盖故障。
        Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} });
        const { Window } = await import("happy-dom");
        Object.defineProperty(globalThis, "document", { configurable: true, value: new Window({ url: "http://canvas.test" }).document });
        Object.defineProperty(globalThis, "crypto", { configurable: true, value: { getRandomValues: originalCrypto.getRandomValues.bind(originalCrypto) } });
        const { IDBFactory } = await import("fake-indexeddb");
        Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: new IDBFactory() });
        await import("../../src/lib/localforage-storage");
        await harness.enableIndexedDB();
        setActiveUserScope("http-registered-generation");
        const { useCanvasStore, flushCanvasStorePersistence, CANVAS_STORE_KEY } = await import("../../src/stores/canvas/use-canvas-store");
        const { useAssetStore } = await import("../../src/stores/use-asset-store");
        const { initializeRemoteUserDataSession, saveRemoteUserDataNow, resetRemoteUserDataSync } = await import("../../src/services/user-data-sync");
        const { materializeGenerationTaskAssets, consumeGenerationTaskNode, consumeGenerationTaskMessage, projectGenerationTaskResult } = await import("../../src/services/project-asset-sync");
        const { generationTaskOutputsApplied, shouldRecoverCanvasMediaAsset } = await import("../../src/lib/canvas/canvas-generation-task-sync");
        const { canvasContentHash } = await import("../../src/lib/canvas/canvas-content");
        const { localForageStorageForScope } = await import("../../src/lib/localforage-storage");
        const { parseCanvasStorageDocument } = await import("../../src/lib/canvas/canvas-storage-revision");
        const { CanvasNodeType } = await import("../../src/types/canvas");
        useAssetStore.setState({ assets: [] });
        const projectId = useCanvasStore.getState().createProject("HTTP recovery");
        const node: import("../../src/types/canvas").CanvasNodeData = {
            id: "front",
            type: CanvasNodeType.Image,
            title: "用户改名",
            position: { x: 700, y: 100 },
            width: 320,
            height: 240,
            metadata: { taskId: "task-http-recovery", taskStatus: "succeeded", status: "loading", size: "640x480", manualSize: true },
        };
        if (screen) node.metadata = { taskId: "task-http-recovery", taskStatus: "succeeded", status: "loading", size: "640x480" };
        useCanvasStore.getState().updateProject(projectId, {
            nodes: [node],
            ...(screen ? { creationScene: { kind: "irregular-screen" as const, version: 1 as const, nodeIds: { controlImage: "screen-control", outputMask: "screen-mask", generation: node.id } } } : {}),
        });
        const baseline = useCanvasStore.getState().openProject(projectId)!;
        const remoteContentHash = await canvasContentHash(baseline);
        useCanvasStore.setState((state) => ({ projects: state.projects.map((project) => (project.id === projectId ? { ...project, revision: 1, remoteContentHash } : project)) }));
        await flushCanvasStorePersistence();
        remoteProject = structuredClone(useCanvasStore.getState().projects.find((project) => project.id === projectId)!);
        await initializeRemoteUserDataSession("http-user");
        const task: import("../../src/services/api/task-center").GenerationTask = {
            id: "task-http-recovery",
            projectId,
            type: "canvas_image",
            status: "succeeded",
            prompt: "robot front",
            attempts: 1,
            createdAt: "",
            updatedAt: "",
            resultJson: JSON.stringify({ images: [{ dataUrl: "/api/resources/http-image/file", storageKey, width: 640, height: 480, bytes: 100, mimeType: "image/png" }] }),
        };
        polledTask = task;
        if (creation) {
            const { applyGenerationConsumerEffect } = await import("../../src/services/generation-consumer-dedupe");
            const { saveCreationConversations, loadCreationConversations } = await import("../../src/services/creation-conversation-store");
            let message: import("../../src/pages/create/creation-types").CreationMessage = {
                id: "http-message",
                role: "assistant",
                mode: "image",
                content: "生成失败",
                status: "error",
                taskIds: [task.id],
                createdAt: "",
                error: "当前浏览器不支持跨页面生成副作用互斥",
            };
            let applied = 0;
            const consume = () =>
                consumeGenerationTaskMessage(task, message.id, async ({ effectKey, resultUrls, resultStorageKeys }) => {
                    const update = applyGenerationConsumerEffect(message, effectKey, (current) => ({ ...current, status: "done" as const, content: "图片已生成", error: undefined, resultUrls, resultStorageKeys }));
                    message = update.value;
                    if (update.applied) applied++;
                    await saveCreationConversations([{ id: "http-conversation", title: "保留标题", updatedAt: "", messages: [message] }]);
                });
            let rejection = "";
            try {
                await consume();
                await Promise.all([consume(), consume()]);
            } catch (error) {
                rejection = error instanceof Error ? error.message : String(error);
            }
            const restored = await loadCreationConversations<import("../../src/pages/create/creation-types").CreationConversation>();
            const result = { rejection, applied, message, restored, assets: useAssetStore.getState().assets, requests };
            resetRemoteUserDataSync();
            return result;
        }
        if (screen) {
            const { recoverScreenGeneration } = await import("../../src/services/irregular-screen-generation");
            let rejection = "";
            try {
                await recoverScreenGeneration(projectId, new AbortController().signal, () => {});
            } catch (error) {
                rejection = error instanceof Error ? error.message : String(error);
            }
            await flushCanvasStorePersistence();
            const restored = parseCanvasStorageDocument(await localForageStorageForScope(getActiveUserScope()).getItem(CANVAS_STORE_KEY)).state.projects.find((project) => project.id === projectId)!;
            let replay: { node: import("../../src/types/canvas").CanvasNodeData; nodeCount: number; effectState: string } | undefined;
            if (!rejection) {
                // Re-open the durable snapshot before re-reading the same task;
                // the HTTP path must retain its committed attach identity.
                useCanvasStore.setState((state) => ({ projects: state.projects.map((project) => (project.id === projectId ? restored : project)) }));
                await recoverScreenGeneration(projectId, new AbortController().signal, () => {});
                await flushCanvasStorePersistence();
                const replayed = parseCanvasStorageDocument(await localForageStorageForScope(getActiveUserScope()).getItem(CANVAS_STORE_KEY)).state.projects.find((project) => project.id === projectId)!;
                const { createProviderNeutralGenerationTaskEffectStore } = await import("../../src/services/provider-neutral-generation-effects");
                const effect = await createProviderNeutralGenerationTaskEffectStore().claim(`attach-node:${task.id}:${node.id}:0`, task.id);
                replay = { node: replayed.nodes[0], nodeCount: replayed.nodes.length, effectState: effect.status };
            }
            const result = { rejection, saved: savedProject?.nodes[0], restored: restored.nodes[0], replay, assets: useAssetStore.getState().assets, requests };
            resetRemoteUserDataSync();
            return result;
        }
        const needsRecovery = node.metadata?.status === "loading" || (shouldRecoverCanvasMediaAsset(node) && !generationTaskOutputsApplied(node, task));
        const { applyCanvasGenerationTaskNodeEffect } = await import("../../src/services/canvas-generation-consumer");
        const nodesRef = {
            get current() {
                return useCanvasStore.getState().projects.find((project) => project.id === projectId)!.nodes;
            },
        };
        const setNodes: import("react").Dispatch<import("react").SetStateAction<import("../../src/types/canvas").CanvasNodeData[]>> = (update) => {
            useCanvasStore.getState().updateProject(projectId, { nodes: typeof update === "function" ? update(nodesRef.current) : update });
        };
        let applied = 0;
        const consume = () =>
            consumeGenerationTaskNode(task, node.id, 0, async (input) => {
                applied++;
                await applyCanvasGenerationTaskNodeEffect({ ...input, projectId, nodeId: node.id, nodesRef, setNodes });
            });
        if (variant !== "registered") {
            let rejection = "";
            try {
                await consume();
            } catch (error) {
                rejection = error instanceof Error ? error.message : String(error);
            }
            resetRemoteUserDataSync();
            return { rejection, boundAssetId: nodesRef.current[0].metadata?.assetId, requests };
        }
        const materialized = await materializeGenerationTaskAssets(task);
        const projected = projectGenerationTaskResult(materialized);
        await consume();
        await consume();
        await saveRemoteUserDataNow(projectId);
        await flushCanvasStorePersistence();
        const restored = parseCanvasStorageDocument(await localForageStorageForScope(getActiveUserScope()).getItem(CANVAS_STORE_KEY)).state.projects.find((project) => project.id === projectId)!;
        const result = {
            needsRecovery,
            applied,
            materializedId: materialized.outputs?.[0]?.materializedAssetId,
            projectedId: projected.outputs?.[0]?.materializedAssetId,
            saved: savedProject?.nodes[0],
            restored: restored.nodes[0],
            replayed: nodesRef.current[0],
            assets: useAssetStore.getState().assets,
            requests,
        };
        resetRemoteUserDataSync();
        return result;
    } finally {
        apiClient.defaults.adapter = originalAdapter;
        Object.defineProperty(globalThis, "crypto", { configurable: true, value: originalCrypto });
        if (originalIndexedDB === undefined) delete (globalThis as { indexedDB?: unknown }).indexedDB;
        else Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: originalIndexedDB });
        setActiveUserScope(previousScope);
        harness.restore();
    }
}

async function runCanvasAssetPreparation() {
    const harness = installStorageHarness();
    const previousScope = getActiveUserScope();
    try {
        setActiveUserScope("canvas-asset-preparation");
        const { useCanvasStore, flushCanvasStorePersistence } = await import("../../src/stores/canvas/use-canvas-store");
        const { useAssetStore, flushAssetStorePersistence, ASSET_STORE_KEY } = await import("../../src/stores/use-asset-store");
        const { prepareCanvasMediaNodeAsset, isCanvasGenerationDurableAckError } = await import("../../src/services/canvas-generation-consumer");
        const { localForageStorageForScope } = await import("../../src/lib/localforage-storage");
        const { CanvasNodeType } = await import("../../src/types/canvas");
        const projectId = useCanvasStore.getState().createProject("asset preparation");
        const placeholder = { id: "result", type: CanvasNodeType.Image, position: { x: 0, y: 0 }, width: 320, height: 240, metadata: { status: "loading" as const } };
        useCanvasStore.getState().updateProject(projectId, { nodes: [placeholder] });
        await flushCanvasStorePersistence();
        const candidate = { ...placeholder, metadata: { status: "success" as const, content: "/derived.png", storageKey: "resource:derived", imageLayerGroup: { width: 640, height: 480, layers: [] } } };
        let release!: () => void;
        let entered!: () => void;
        const started = new Promise<void>((resolve) => {
            entered = resolve;
        });
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        harness.hooks.onSet = async (_store, key) => {
            if (key !== scopedStorageKey(ASSET_STORE_KEY)) return;
            entered();
            await gate;
        };
        let resolved = false;
        const pending = prepareCanvasMediaNodeAsset(projectId, candidate).then((node) => {
            resolved = true;
            return node;
        });
        await Promise.race([
            started,
            pending.then(() => {
                throw new Error("素材持久化等待被绕过");
            }),
        ]);
        const resolvedBeforePersistence = resolved;
        const nodesBeforePersistence = useCanvasStore.getState().projects.find((project) => project.id === projectId)!.nodes;
        release();
        const prepared = await pending;
        harness.hooks.onSet = undefined;
        const persisted = await localForageStorageForScope(getActiveUserScope()).getItem(ASSET_STORE_KEY);
        const countBeforeReuse = useAssetStore.getState().assets.length;
        const reused = await prepareCanvasMediaNodeAsset(projectId, prepared);
        const countAfterReuse = useAssetStore.getState().assets.length;
        let missingBindingError = false;
        try {
            await prepareCanvasMediaNodeAsset(projectId, { ...candidate, metadata: { content: "/original.png", storageKey: "resource:original", taskId: "task" } });
        } catch (error) {
            missingBindingError = isCanvasGenerationDurableAckError(error);
        }
        const controller = new AbortController();
        controller.abort();
        let aborted = false;
        try {
            await prepareCanvasMediaNodeAsset(projectId, candidate, controller.signal);
        } catch (error) {
            aborted = error instanceof Error && error.name === "AbortError";
        }
        await flushAssetStorePersistence();
        return { resolvedBeforePersistence, nodesBeforePersistence, prepared, persisted, countBeforeReuse, countAfterReuse, reusedSameNode: reused === prepared, missingBindingError, aborted, finalAssetCount: useAssetStore.getState().assets.length };
    } finally {
        setActiveUserScope(previousScope);
        harness.restore();
    }
}

async function runCanvasLayerOrdinaryRebase() {
    const previousScope = getActiveUserScope();
    const harness = installStorageHarness();
    const scope = "canvas-layer-ordinary-rebase";
    try {
        setActiveUserScope(scope);
        const { useCanvasStore, flushCanvasStorePersistence, CANVAS_STORE_KEY, subscribeCanvasStorageRebase, withCanvasStorePersistenceLock } = await import("../../src/stores/canvas/use-canvas-store");
        const { parseCanvasStorageDocument, serializeCanvasStorageDocument } = await import("../../src/lib/canvas/canvas-storage-revision");
        const { localForageStorageForScope } = await import("../../src/lib/localforage-storage");
        const { persistCanvasGenerationEffect } = await import("../../src/services/canvas-generation-consumer");
        const { CanvasNodeType } = await import("../../src/types/canvas");
        type Node = import("../../src/types/canvas").CanvasNodeData;
        type Task = import("../../src/services/api/task-center").GenerationTask;
        const dimensions = { width: 4096, height: 4096 };
        const image = (id: string): Node => ({
            id,
            type: CanvasNodeType.Image,
            title: id,
            position: { x: 0, y: 0 },
            ...dimensions,
            metadata: { content: `/${id}.png`, status: "success", batchRootId: "group", imageLayer: { groupId: "group", outputIndex: 0 } },
        });
        const layerNodes = (ids: string[]): Node[] => [
            {
                ...image("group"),
                metadata: { isBatchRoot: true, batchChildIds: ids, imageLayerGroup: { ...dimensions, layers: ids.map((nodeId) => ({ nodeId, x: 0, y: 0, visible: true })) } },
            },
            ...ids.map(image),
        ];
        const firstLayers = ["a", "b", "c"];
        const projectId = useCanvasStore.getState().createProject("图层");
        const read = async () => parseCanvasStorageDocument(await localForageStorageForScope(scope).getItem(CANVAS_STORE_KEY));
        const getProject = () => useCanvasStore.getState().openProject(projectId)!;
        const getSavedProject = async () => (await read()).state.projects.find((project) => project.id === projectId)!;
        const summarize = (nodes: Node[]) => ({ layers: nodes.find(({ id }) => id === "group")?.metadata?.imageLayerGroup?.layers.map(({ nodeId }) => nodeId), nodes });
        const otherTab = (apply: (document: Awaited<ReturnType<typeof read>>) => void) =>
            withCanvasStorePersistenceLock(scope, async (guard) => {
                const document = await read();
                document.storageRevision++;
                apply(document);
                await localForageStorageForScope(scope, guard).setItem(CANVAS_STORE_KEY, serializeCanvasStorageDocument(document));
            });
        useCanvasStore.getState().updateProject(projectId, { nodes: layerNodes(firstLayers) });
        await flushCanvasStorePersistence();
        await otherTab((document) => {
            document.state.projects.find((project) => project.id === projectId)!.nodes = layerNodes([...firstLayers, "durable"]);
        });
        let editedDuringSave = false;
        harness.hooks.onSet = (store, key) => {
            if (store !== "app_state" || key !== scopedStorageKey(CANVAS_STORE_KEY, scope) || editedDuringSave) return;
            editedDuringSave = true;
            useCanvasStore.getState().updateProject(projectId, { nodes: getProject().nodes.map((item) => (item.id === "a" ? { ...item, title: "写入期间改名" } : item)) });
        };
        let editor: ReturnType<typeof summarize> | undefined;
        const unsubscribe = subscribeCanvasStorageRebase((previous, project, mergeEditor) => {
            if (project.id !== projectId) return;
            editor = summarize(mergeEditor({ ...previous, nodes: previous.nodes.map((item) => (item.id === "b" ? { ...item, title: "编辑器尚未提交的改名" } : item)) }).nodes);
        });
        try {
            useCanvasStore.getState().updateProject(projectId, { nodes: layerNodes([...firstLayers, "local"]) });
            await flushCanvasStorePersistence();
        } finally {
            unsubscribe();
        }
        harness.hooks.onSet = undefined;
        const live = summarize(getProject().nodes);
        useCanvasStore.getState().renameProject(projectId, "无关的标题编辑");
        await flushCanvasStorePersistence();
        const savedAgain = summarize((await getSavedProject()).nodes);

        const pending = {
            ...image("paid"),
            metadata: {
                status: "loading" as const,
                batchRootId: "group",
                imageLayer: { groupId: "group", outputIndex: 0, kind: "transparent" as const },
                imagePromptEditSource: { nodeId: "paid", newLayer: true },
                taskId: "task",
                taskClientOperationId: "operation",
                taskStatus: "running" as const,
            },
        };
        useCanvasStore.getState().updateProject(projectId, { nodes: [...layerNodes(firstLayers), pending] });
        await flushCanvasStorePersistence();
        const previousNodes = getProject().nodes;
        await otherTab((document) => {
            const project = document.state.projects.find((item) => item.id === projectId)!;
            project.nodes = project.nodes.filter(({ id }) => id !== pending.id);
            document.tombstones.nodes[projectId] = { [pending.id]: document.storageRevision };
        });
        useCanvasStore.getState().renameProject(projectId, "观察到另一标签页删除");
        await flushCanvasStorePersistence();
        const effectKey = "attach-node:task:paid:0";
        const applyPaidResult = async () => {
            try {
                await persistCanvasGenerationEffect({
                    projectId,
                    effectKey,
                    completedTaskId: "task",
                    previousNodes,
                    nodeTask: { nodeId: pending.id, task: { id: "task", clientOperationId: "operation", status: "succeeded" } as Task },
                    nodes: previousNodes.map((item) =>
                        item.id === pending.id ? { ...item, metadata: { ...item.metadata, status: "success", taskStatus: "succeeded", content: "/paid.png", storageKey: "resource:paid", generationEffectKeys: [effectKey] } } : item,
                    ),
                    imageLayerAttachment: { rootId: "group", nodeId: pending.id, ...dimensions },
                });
                return "";
            } catch (error) {
                return error instanceof Error ? error.message : String(error);
            }
        };
        const rejection = await applyPaidResult();
        const saved = await read();
        const savedAfterResult = summarize(saved.state.projects.find((project) => project.id === projectId)!.nodes);
        await otherTab((document) => {
            const project = document.state.projects.find((item) => item.id === projectId)!;
            project.nodes.push({ ...pending, metadata: { ...pending.metadata, status: "error", taskStatus: "succeeded", rejectedImageLayerTaskId: "task" } });
            delete document.tombstones.nodes[projectId]?.[pending.id];
        });
        const refusal = await applyPaidResult();
        const rejectedNode = (await getSavedProject()).nodes.find(({ id }) => id === pending.id);
        return { editedDuringSave, live, editor, savedAgain, rejection, savedAfterResult, tombstone: saved.tombstones.nodes[projectId]?.[pending.id], refusal, rejectedNode };
    } finally {
        setActiveUserScope(previousScope);
        harness.restore();
    }
}

async function runCanvasLayerAttachmentRebase(withEditor: boolean) {
    const previousScope = getActiveUserScope();
    const harness = installStorageHarness();
    const scope = "canvas-layer-attachment-rebase";
    let unregister: (() => void) | undefined;
    try {
        setActiveUserScope(scope);
        const { useCanvasStore, flushCanvasStorePersistence, CANVAS_STORE_KEY, withCanvasStorePersistenceLock } = await import("../../src/stores/canvas/use-canvas-store");
        const { parseCanvasStorageDocument, serializeCanvasStorageDocument } = await import("../../src/lib/canvas/canvas-storage-revision");
        const { localForageStorageForScope } = await import("../../src/lib/localforage-storage");
        const { useAssetStore } = await import("../../src/stores/use-asset-store");
        const { applyCanvasGenerationTaskNodeEffect, registerCanvasGenerationLiveProject } = await import("../../src/services/canvas-generation-consumer");
        const { createCanvasStateWriter } = await import("../../src/lib/canvas/canvas-editor-state");
        const { CanvasNodeType } = await import("../../src/types/canvas");
        type Node = import("../../src/types/canvas").CanvasNodeData;
        type Connection = import("../../src/types/canvas").CanvasConnection;
        const dimensions = { width: 4096, height: 4096 };
        const layerIds = ["removed", "a", "b", "c"];
        const image = (id: string, metadata: Node["metadata"]): Node => ({ id, type: CanvasNodeType.Image, title: id, position: { x: 0, y: 0 }, ...dimensions, metadata });
        const root = image("group", { isBatchRoot: true, batchChildIds: layerIds, imageLayerGroup: { ...dimensions, layers: layerIds.map((nodeId) => ({ nodeId, x: 0, y: 0, visible: true })) } });
        // A previously materialized result can still be waiting to attach to the group.
        const generated = image("generated", {
            status: "success",
            content: "/generated.png",
            storageKey: "resource:generated",
            taskId: "task",
            batchRootId: root.id,
            imageLayer: { groupId: root.id, outputIndex: 0, kind: "transparent" },
            imagePromptEditSource: { nodeId: "generated", newLayer: true },
        });
        const nodesRef = { current: [root, ...layerIds.map((id) => image(id, { batchRootId: root.id, imageLayer: { groupId: root.id, outputIndex: 0 } })), generated] };
        const connectionsRef = { current: layerIds.map((id): Connection => ({ id: `image-layer:${id}`, fromNodeId: root.id, toNodeId: id })) };
        const setNodes = createCanvasStateWriter(nodesRef, () => {});
        const projectId = useCanvasStore.getState().createProject("图层回填");
        const read = async () => parseCanvasStorageDocument(await localForageStorageForScope(scope).getItem(CANVAS_STORE_KEY));
        useCanvasStore.getState().updateProject(projectId, { nodes: nodesRef.current, connections: connectionsRef.current });
        await flushCanvasStorePersistence();
        await withCanvasStorePersistenceLock(scope, async (guard) => {
            const document = await read();
            document.storageRevision++;
            const project = document.state.projects.find((item) => item.id === projectId)!;
            project.nodes = project.nodes.filter(({ id }) => id !== "removed");
            const metadata = project.nodes.find(({ id }) => id === root.id)!.metadata!;
            metadata.imageLayerGroup!.layers = metadata.imageLayerGroup!.layers.filter(({ nodeId }) => nodeId !== "removed");
            metadata.batchChildIds = layerIds.slice(1);
            project.connections = project.connections.filter(({ toNodeId }) => toNodeId !== "removed");
            document.tombstones.nodes[projectId] = { removed: document.storageRevision };
            document.tombstones.connections[projectId] = { "image-layer:removed": document.storageRevision };
            await localForageStorageForScope(scope, guard).setItem(CANVAS_STORE_KEY, serializeCanvasStorageDocument(document));
        });
        const output = { outputIndex: 0, mediaType: "image" as const, materializedAssetId: "generated-asset" };
        useAssetStore.setState({
            assets: [
                {
                    id: output.materializedAssetId,
                    kind: "image",
                    title: "generated",
                    coverUrl: "/generated.png",
                    tags: [],
                    createdAt: "2026-09-21T00:00:00Z",
                    updatedAt: "2026-09-21T00:00:00Z",
                    data: { dataUrl: "/generated.png", storageKey: "resource:generated", ...dimensions, bytes: 100, mimeType: "image/png" },
                },
            ],
        });
        const chat = { id: "new-chat", title: "保存期间新建的会话", messages: [], createdAt: "2026-09-21T00:00:00Z", updatedAt: "2026-09-21T00:00:00Z" };
        let chatSessions: import("../../src/types/canvas").CanvasAssistantSession[] = [];
        let activeChatId: string | null = null;
        if (withEditor) {
            unregister = registerCanvasGenerationLiveProject({
                scope,
                projectId,
                adapter: {
                    read: () => ({ nodes: nodesRef.current, connections: connectionsRef.current, chatSessions, activeChatId }),
                    write: ({ nodes, connections }) => {
                        setNodes(nodes);
                        connectionsRef.current = connections;
                    },
                },
            });
        }
        const effectKey = "attach-node:task:generated:0";
        let edited = false;
        harness.hooks.onGet = (store, key, value) => {
            if (edited || store !== "app_state" || key !== scopedStorageKey(CANVAS_STORE_KEY, scope) || typeof value !== "string" || !value.includes(effectKey)) return;
            edited = true;
            setNodes((nodes) =>
                nodes.map((node) => {
                    if (node.id === "a") return { ...node, title: "回填期间改名" };
                    const group = node.metadata?.imageLayerGroup;
                    if (node.id !== root.id || !group) return node;
                    return { ...node, metadata: { ...node.metadata, imageLayerGroup: { ...group, layers: group.layers.map((layer) => (layer.nodeId === "b" ? { ...layer, x: 27, scale: 1.5 } : layer)) } } };
                }),
            );
            if (withEditor) {
                connectionsRef.current = [...connectionsRef.current, { id: "new-edge", fromNodeId: "a", toNodeId: "b" }];
                chatSessions = [chat];
                activeChatId = chat.id;
            }
            useCanvasStore.getState().updateProject(projectId, { title: "回填期间改画布名称", viewport: { x: 20, y: 30, scale: 1 }, ...(!withEditor && { chatSessions: [chat], activeChatId: chat.id }) });
        };
        await applyCanvasGenerationTaskNodeEffect({
            projectId,
            nodeId: generated.id,
            nodesRef,
            setNodes,
            task: { id: "task", projectId, type: "canvas_image", status: "succeeded", prompt: "test", attempts: 1, createdAt: "", updatedAt: "", resultJson: "{}", outputs: [output] },
            output,
            effectKey,
        });
        const live = { nodes: nodesRef.current, connections: withEditor ? connectionsRef.current : useCanvasStore.getState().openProject(projectId)!.connections };
        const published = useCanvasStore.getState().openProject(projectId)!;
        useCanvasStore.getState().updateProject(projectId, live);
        await flushCanvasStorePersistence();
        const restored = (await read()).state.projects.find((project) => project.id === projectId)!;
        return { edited, live, published, restored };
    } finally {
        unregister?.();
        setActiveUserScope(previousScope);
        harness.restore();
    }
}

async function respond(scenario: Scenario, send: (response: object) => void) {
    try {
        if (scenario === "canvas-layer-attachment-rebase" || scenario === "canvas-layer-attachment-without-editor") {
            send({ ok: true, result: await runCanvasLayerAttachmentRebase(scenario === "canvas-layer-attachment-rebase") });
            return;
        }
        if (scenario === "canvas-layer-ordinary-rebase") {
            send({ ok: true, result: await runCanvasLayerOrdinaryRebase() });
            return;
        }
        if (scenario === "canvas-video-reentry") {
            send({ ok: true, result: await runCanvasBatchCommitRace(false, false, true, true) });
            return;
        }
        if (scenario === "canvas-reentry-observation") {
            send({ ok: true, result: await runCanvasBatchCommitRace(false, false, true) });
            return;
        }
        if (scenario === "canvas-mask-batch" || scenario === "canvas-asset-preparation") {
            const result = scenario === "canvas-mask-batch" ? await runCanvasBatchCommitRace(false, true) : await runCanvasAssetPreparation();
            send({ ok: true, result });
            return;
        }
        const result =
            scenario === "http-creation-generation"
                ? await runHTTPRegisteredGeneration("registered", false, true)
                : scenario === "http-creation-generation-mismatch"
                  ? await runHTTPRegisteredGeneration("mismatch", false, true)
                  : scenario === "http-creation-generation-missing"
                    ? await runHTTPRegisteredGeneration("missing", false, true)
                    : scenario === "http-screen-generation"
                      ? await runHTTPRegisteredGeneration("registered", true)
                      : scenario === "http-screen-generation-mismatch"
                        ? await runHTTPRegisteredGeneration("mismatch", true)
                        : scenario === "http-screen-generation-missing"
                          ? await runHTTPRegisteredGeneration("missing", true)
                          : scenario === "http-generation-mismatch"
                            ? await runHTTPRegisteredGeneration("mismatch")
                            : scenario === "http-generation-missing"
                              ? await runHTTPRegisteredGeneration("missing")
                              : scenario === "http-registered-generation"
                                ? await runHTTPRegisteredGeneration()
                                : scenario === "image-cleanup"
                                  ? await runImageCleanup()
                                  : scenario === "scope-cleanup-switch"
                                    ? await runScopeCleanupAfterSwitch()
                                    : scenario === "scope-cleanup-late-canvas-reference"
                                      ? await runScopeCleanupAfterLateCanvasReference()
                                      : scenario === "canvas-multi-output"
                                        ? await runCanvasBatchCommitRace(true)
                                        : scenario === "canvas-version-commit-race"
                                          ? await runCanvasVersionCommitRace()
                                          : scenario === "canvas-copy-generation"
                                            ? await runCanvasCopyGeneration()
                                            : scenario === "canvas-batch-commit-race"
                                              ? await runCanvasBatchCommitRace()
                                              : await runMediaCommitRace(scenario === "audio-commit-race" ? "audio" : "video");
        send({ ok: true, result });
    } catch (error) {
        send({ ok: false, error: error instanceof Error ? error.stack || `${error.name}: ${error.message}` : String(error) });
    }
}

if (process.argv[2] === "--scenario") {
    await respond(process.argv[3] as Scenario, (response) => console.log(JSON.stringify(response)));
} else {
    self.onmessage = (event: MessageEvent<Scenario>) => void respond(event.data, (response) => self.postMessage(response));
}
