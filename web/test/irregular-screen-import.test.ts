import { expect, spyOn, test } from "bun:test";
import { canvasArchiveMediaKeys, requireScreenArchiveFiles, remapScreenResourceBindings, resolveMissingScreenArchiveFiles } from "@/lib/canvas/irregular-screen-archive";
import * as resources from "@/services/api/resources";
import { exportCanvasProjects } from "@/lib/canvas/canvas-export";
import { MediaPackage } from "@/lib/media-package";
import { readZip } from "@/lib/zip";
import * as files from "@/services/file-storage";
import { collectImageStorageKeys } from "@/services/image-storage";
import { collectLocalMediaKeys, ensureRemoteResourceReferences } from "@/services/user-data-sync-media";
import { isolateCopiedNodeMetadata } from "@/lib/canvas/canvas-node-copy";
import { resolveCanvasControlNetInputs } from "@/lib/canvas/controlnet";
import type { CanvasProject } from "@/stores/canvas/use-canvas-store";
import type { CanvasExportFile } from "@/types/canvas-export";
import { remapImportedCanvasNode, remapImportedScreenScene } from "@/lib/canvas/canvas-import";
import { adoptMediaVersionInCanvas, recordCommittedMediaVersion } from "@/lib/canvas/canvas-media-versions";
import { screenProjectVersionNodes } from "@/pages/screen-creation/screen-project-library";
import { createCanvasNode } from "@/lib/canvas/canvas-project-domain";
import { applyCanvasImageRotation, currentImageRotation, type CanvasImageRotation } from "@/lib/canvas/canvas-image-rotation";
import { retainScreenResultBeforeReplace, screenVersionId, type IrregularScreenScene } from "@/lib/canvas/irregular-screen-domain";
import { emptyScreenWorkflow, screenRefinementRoundId, type ScreenRefinementRun } from "@/lib/canvas/irregular-screen-workflow";
import { requiresMaterializedCanvasAsset } from "@/lib/canvas/canvas-node-asset";
import { CanvasNodeType } from "@/types/canvas";

const input = { storageKey: "resource:old-input", assetId: "old-input-asset", width: 1400, height: 780 };
const workflow = emptyScreenWorkflow();
const draft = { ...workflow.drafts.main, uv: input, originalUV: input, mask: input, subjectOriginal: input, subject: input, styleReference: input, contentReference: input, selectedVersionId: "first" };
const scene: IrregularScreenScene = {
    kind: "irregular-screen",
    version: 1,
    nodeIds: { generation: "gen", controlImage: "uv", outputMask: "matte" },
    workflow: { activeDraftId: "from-first", drafts: { main: draft, "from-first": { ...draft, sourceVersionId: "first" } }, deliveryId: "first" },
};
const version = {
    ...createCanvasNode(
        CanvasNodeType.Image,
        { x: 0, y: 0 },
        {
            status: "success",
            taskId: "first",
            taskCompletedAt: "2026-01-01T00:00:00Z",
            assetId: "old-result-asset",
            storageKey: "resource:old-result",
            generationEffectKeys: ["attach:first"],
            screenVersionSnapshot: { draft, prompt: "a mask", modelLabel: "test", createdAt: "now" },
        },
    ),
    id: "gen",
};

test("adopting an older image keeps each workbench version bound to its own pixels and settings, including after import", () => {
    const first = recordCommittedMediaVersion(version);
    const second = recordCommittedMediaVersion({
        ...first,
        metadata: {
            ...first.metadata,
            taskId: "second",
            taskCompletedAt: "2026-01-02T00:00:00Z",
            assetId: "new-result-asset",
            storageKey: "resource:new-result",
            screenVersionSnapshot: { draft, prompt: "second prompt", modelLabel: "test", createdAt: "2026-01-02" },
        },
    });
    const originals = [second, retainScreenResultBeforeReplace(first, [second])!];
    expect(originals[1].position).toEqual({ x: second.position.x + second.width + 80, y: second.position.y });
    const media = new Map([
        ["resource:old-input", { storageKey: "resource:imported-input", url: "input" }],
        ["resource:old-result", { storageKey: "resource:imported-old", url: "old" }],
        ["resource:new-result", { storageKey: "resource:imported-new", url: "new" }],
    ]);
    const imported = originals.map((node) => remapImportedCanvasNode(node, media, scene));
    const firstId = first.metadata!.currentMediaVersionId!;
    const secondId = second.metadata!.currentMediaVersionId!;
    for (const initial of [originals, imported]) {
        const oldKey = initial[1].metadata!.storageKey;
        const newKey = initial[0].metadata!.storageKey;
        expect(adoptMediaVersionInCanvas(initial, initial[0], secondId, scene)).toBe(initial);
        const restored = adoptMediaVersionInCanvas(initial, initial[0], firstId, scene)!;
        const [, firstArchive, secondArchive] = restored;
        expect(secondArchive.position.x >= firstArchive.position.x + firstArchive.width || secondArchive.position.y >= firstArchive.position.y + firstArchive.height).toBe(true);
        expect(restored[0].metadata?.storageKey).toBe(oldKey);
        expect(restored[0].metadata?.screenVersionSnapshot).toBeUndefined();
        expect(screenVersionId(restored[0])).toBeUndefined();
        const switchedAgain = adoptMediaVersionInCanvas(restored, restored[0], secondId, scene)!;
        expect(switchedAgain).toHaveLength(3);
        expect(switchedAgain[0].metadata?.storageKey).toBe(newKey);
        for (const nodes of [restored, switchedAgain]) {
            const versions = screenProjectVersionNodes({ creationScene: scene, nodes } as CanvasProject);
            expect(versions.map((node) => [screenVersionId(node), node.metadata?.storageKey, node.metadata?.screenVersionSnapshot?.prompt])).toEqual([
                ["second", newKey, "second prompt"],
                ["first", oldKey, "a mask"],
            ]);
        }
    }
    const ordinary = { ...second, metadata: { ...second.metadata, screenVersionSnapshot: undefined } };
    expect(adoptMediaVersionInCanvas([ordinary], ordinary, firstId)).toHaveLength(1);
});

for (const prefix of ["resource:", "image:guest:canvas-import:test:"]) {
    test("imports screen drafts, result and source images with independent ownership via " + prefix, () => {
        const media = new Map([
            ["resource:old-input", { storageKey: prefix + "input", url: "input-url" }],
            ["resource:old-result", { storageKey: prefix + "result", url: "result-url" }],
        ]);
        const copy = remapImportedCanvasNode(version, media, scene);
        const restored = remapImportedScreenScene(scene, media)!;
        expect(restored.workflow!.deliveryId).toBe("first");
        expect(restored.workflow!.drafts["from-first"].sourceVersionId).toBe("first");
        for (const value of [...Object.values(restored.workflow!.drafts), copy.metadata!.screenVersionSnapshot!.draft]) {
            for (const field of ["uv", "originalUV", "mask", "subject", "subjectOriginal", "styleReference", "contentReference"] as const) {
                expect(value[field]?.storageKey).toBe(prefix + "input");
                expect(value[field]?.assetId).toBeUndefined();
            }
        }
        expect(copy.metadata!.storageKey).toBe(prefix + "result");
        expect(copy.metadata!.assetId).toBeUndefined();
        expect(copy.metadata!.taskId).toBeUndefined();
        expect(copy.metadata!.generationEffectKeys).toBeUndefined();
        expect(screenVersionId(copy)).toBe("first");
        expect(requiresMaterializedCanvasAsset(copy)).toBe(false);
        expect(retainScreenResultBeforeReplace(copy, [copy])?.metadata?.screenVersionId).toBe("first");
        const plainCopy = isolateCopiedNodeMetadata(copy, new Map());
        expect(plainCopy.screenVersionId).toBeUndefined();
        expect(plainCopy.screenVersionSnapshot).toBeUndefined();
        expect(version.metadata!.taskId).toBe("first");
        expect(draft.uv.storageKey).toBe("resource:old-input");
    });
}
test("archives a completed version's structure base and drops the source project's pending operation", () => {
    const base = { storageKey: "resource:original-base", width: 1400, height: 780, modelLabel: "F.1", taskId: "structure-task" };
    const withBase = { ...version, metadata: { ...version.metadata, screenVersionSnapshot: { ...version.metadata!.screenVersionSnapshot!, structureBase: base } } };
    const from = { ...scene, workflow: { ...scene.workflow!, structureRuns: { main: { fingerprint: "original-inputs", operationId: "pending-structure", prompt: "A gallery" } } } };
    const media = new Map([
        ["resource:old-input", { storageKey: "resource:new-input", url: "input" }],
        ["resource:old-result", { storageKey: "resource:new-result", url: "result" }],
        [base.storageKey, { storageKey: "resource:imported-base", url: "base" }],
    ]);
    expect(canvasArchiveMediaKeys({ creationScene: from, nodes: [withBase] } as CanvasProject)).toContain(base.storageKey);
    expect(remapImportedScreenScene(from, media)!.workflow).not.toHaveProperty("structureRuns");
    expect(remapImportedCanvasNode(withBase, media, from).metadata?.screenVersionSnapshot?.structureBase).toEqual({ ...base, storageKey: "resource:imported-base" });
});

test("an imported pending task resumes as an editable draft without polling its original project", () => {
    const copy = remapImportedCanvasNode({ ...version, metadata: { ...version.metadata, status: "loading", taskClientOperationId: "old-request" } }, new Map(), scene);
    expect(copy.metadata?.taskId).toBeUndefined();
    expect(copy.metadata?.taskClientOperationId).toBeUndefined();
    expect(copy.metadata?.screenVersionSnapshot).toBeUndefined();
    expect(copy.metadata?.status).toBe("idle");
});

test("legacy screen ZIPs can use only accessible cloud files omitted by the original exporter", async () => {
    const project = { title: "旧版屏幕", nodes: [version], creationScene: scene } as CanvasProject;
    const files = [{ storageKey: "resource:old-result" }];
    const check = spyOn(resources, "refreshResource").mockResolvedValue({ id: "old-input", status: "ready" } as resources.RemoteResource);
    try {
        const restored = await resolveMissingScreenArchiveFiles(project, files);
        expect(check.mock.calls).toEqual([["old-input"]]);
        expect(remapImportedScreenScene(scene, restored)?.workflow?.drafts.main.uv?.storageKey).toBe("resource:old-input");
        check.mockRejectedValue(new Error("无权限"));
        await expect(resolveMissingScreenArchiveFiles(project, files)).rejects.toThrow("无权限");
        const localProject = { ...project, nodes: [], creationScene: { ...scene, workflow: { activeDraftId: "main", drafts: { main: { ...emptyScreenWorkflow().drafts.main, uv: { ...input, storageKey: "image:old-account:lost" } } } } } };
        await expect(resolveMissingScreenArchiveFiles(localProject, [])).rejects.toThrow("缺少本地媒体");
        expect(check).toHaveBeenCalledTimes(2);
    } finally {
        check.mockRestore();
    }
});

test("Agent 项目副本保留成图和模式，新对话不继承原项目的对话及续查信息", () => {
    const copy = structuredClone(scene);
    copy.workflow!.agentMode = true;
    copy.workflow!.agentThreads = { main: { messages: [{ role: "user", text: "上一版的要求" }], pending: { source: "old", model: "model", message: "修改", receipt: { step: 3, clientOperationId: "old-id" } } } };
    const media = new Map([
        [input.storageKey, { storageKey: "resource:new-input", url: "input" }],
        ["resource:old-result", { storageKey: "resource:new-result", url: "output" }],
    ]);
    const imported = remapImportedScreenScene(copy, media)!;
    expect(imported.workflow!.agentMode).toBe(true);
    expect(imported.workflow!.agentThreads).toBeUndefined();
    expect(copy.workflow!.agentThreads.main.messages).toHaveLength(1);
    const result = structuredClone(version);
    result.metadata!.screenVersionSnapshot!.agentMessageCount = 3;
    expect(remapImportedCanvasNode(result, media, imported).metadata!.screenVersionSnapshot!.agentMessageCount).toBe(0);
});

test("screen ZIP restores version snapshots, layer sources and direct bindings on online import and offline sync", async () => {
    const historyKey = "resource:historical-reference";
    const rotationFile = (id: string) => ({ storageKey: "resource:" + id, content: "/api/resources/" + id + "/file", width: 32, height: 16, bytes: 80, mimeType: "image/png" });
    const rotation: CanvasImageRotation = { quarterTurns: 1, original: { ...rotationFile("master"), storageKey: undefined }, variants: { 1: rotationFile("old-result"), 3: rotationFile("rotated-left") } };
    const historicalRotation: CanvasImageRotation = { quarterTurns: 0, original: rotationFile("previous-master"), variants: { 2: rotationFile("previous-flip") } };
    const generationSpec = {
        version: 1 as const,
        mode: "image" as const,
        prompt: "",
        options: { outputMask: { bindingId: "matte", mode: "luminance" as const, resizeMode: "stretch" as const } },
        textInputMode: "prompt-only" as const,
        referenceBindings: [{ id: "matte", resourceId: "direct-mask", role: "output-mask" as const, mediaType: "image" as const, order: 0, resolution: "snapshot" as const }],
    };
    const output = {
        ...version,
        metadata: {
            ...version.metadata,
            screenVersionSnapshot: { ...version.metadata!.screenVersionSnapshot!, rawImage: { storageKey: "resource:pre-mask" } },
            imageRotation: rotation,
            layerExtraction: {
                sourceNodeId: "uv",
                groupId: "layers",
                index: 0,
                phase: "complete" as const,
                source: { storageKey: "resource:layer-source", dataUrl: "/api/resources/layer-source/file", mimeType: "image/png" },
                backgroundPatch: { source: { dataUrl: "/api/resources/layer-base/file" }, regions: [] },
                sourceResultStorageKey: "resource:old-task-result",
                extractionTaskId: "source-task",
            },
            generationSpec,
            references: ["resource:direct-ref"],
            mediaVersions: [
                {
                    id: "older",
                    number: 1,
                    createdAt: "yesterday",
                    source: "generate" as const,
                    media: { storageKey: "resource:previous-master", assetId: "old", imageRotation: historicalRotation },
                    generation: { taskId: "old-task", references: [historyKey] },
                },
            ],
        },
    };
    const refinementImage = (name: string) => ({ width: 1280, height: 720, storageKey: "resource:" + name, assetId: name + "-asset" });
    const savedRefinement: ScreenRefinementRun = {
        agent: { sourceVersionId: "first", draftId: "main", messageCount: 5, startedAt: "2026-01-01" },
        status: "running",
        base: refinementImage("refinement-base"),
        imageModel: "image-model",
        textModel: "vision-model",
        rounds: [{ round: 1, editPrompt: "carve the frame", image: refinementImage("refinement-result"), rawImage: refinementImage("refinement-raw"), outcome: "accepted", summary: "geometry retained" }],
        bestRound: 1,
        plan: { summary: "planned second round", editPrompt: "next round" },
    };
    const refinementHistory: ScreenRefinementRun[] = [
        {
            status: "complete",
            base: refinementImage("archived-refinement-base"),
            imageModel: "original-image-model",
            textModel: "vision-model",
            rounds: [{ round: 1, editPrompt: "retain the fold", image: refinementImage("archived-refinement-result"), rawImage: refinementImage("archived-refinement-raw"), outcome: "accepted" }],
            bestRound: 1,
        },
        {
            id: "previous-refinement",
            status: "failed",
            base: refinementImage("refinement-base"),
            imageModel: "image-model",
            textModel: "vision-model",
            rounds: [{ round: 1, editPrompt: "add shadows", rawImage: refinementImage("previous-refinement-raw"), outcome: "rejected" }],
        },
    ];
    const deliveryId = screenRefinementRoundId("first", 1);
    const project: CanvasProject = {
        id: "screen",
        title: "展厅屏幕",
        createdAt: "now",
        updatedAt: "now",
        nodes: [output],
        connections: [],
        creationScene: {
            ...scene,
            workflow: { ...scene.workflow!, deliveryId, refinements: { first: savedRefinement }, refinementHistory: { first: refinementHistory } },
        },
        chatSessions: [],
        activeChatId: null,
        viewport: { x: 0, y: 0, k: 1 },
        backgroundMode: "dots",
        showImageInfo: false,
        previsScenes: [],
    };
    const expected = [
        "resource:old-input",
        "resource:old-result",
        "resource:pre-mask",
        "resource:master",
        "resource:rotated-left",
        "resource:previous-master",
        "resource:previous-flip",
        "resource:direct-mask",
        "resource:direct-ref",
        "resource:layer-source",
        "resource:layer-base",
        "resource:refinement-base",
        "resource:refinement-result",
        "resource:refinement-raw",
        "resource:archived-refinement-base",
        "resource:archived-refinement-result",
        "resource:archived-refinement-raw",
        "resource:previous-refinement-raw",
        historyKey,
    ];
    expect([...canvasArchiveMediaKeys(project)].sort()).toEqual(expected.toSorted());
    expect(() =>
        requireScreenArchiveFiles(
            project,
            canvasArchiveMediaKeys(project),
            expected.filter((k) => k !== historyKey).map((storageKey) => ({ storageKey })),
        ),
    ).toThrow(historyKey);
    let archive: Blob | undefined;
    const mediaBlob = spyOn(files, "getMediaBlob").mockImplementation(async (key) => (expected.includes(key) ? new Blob([key], { type: "image/png" }) : null));
    const finish = MediaPackage.prototype.finish;
    const capture = spyOn(MediaPackage.prototype, "finish").mockImplementation(async function (this: MediaPackage, name, manifest) {
        archive = await finish.call(this, name, manifest);
        return archive;
    });
    try {
        await exportCanvasProjects([project]);
        const zip = await readZip(archive!);
        const {
            projects: [item],
        } = JSON.parse(await zip.get("projects.json")!.text()) as CanvasExportFile;
        const media = new Map<string, { storageKey: string; url: string }>();
        const uploaded = new Map<string, string>();
        for (const entry of item.files) {
            expect(await zip.get(entry.path)?.text()).toBe(entry.storageKey);
            const key = "image:guest:canvas-import:" + entry.storageKey;
            media.set(entry.storageKey, { storageKey: key, url: "blob:import" });
            uploaded.set(key, entry.storageKey.replace("resource:", "resource:new-"));
        }
        const copied = remapImportedCanvasNode(item.project.nodes[0], media, item.project.creationScene);
        const remoteFiles = new Map([...media].map(([old, { storageKey }]) => [old, { storageKey: uploaded.get(storageKey)!, url: resources.resourceFileUrl(uploaded.get(storageKey)!.slice("resource:".length)) }]));
        const remoteNode = remapImportedCanvasNode(item.project.nodes[0], remoteFiles, item.project.creationScene);
        const remoteScene = remapImportedScreenScene(item.project.creationScene, remoteFiles);
        const remoteRefinement = remoteScene?.workflow?.refinements?.first;
        expect(remoteRefinement).toMatchObject({ status: "failed", bestRound: 1, summary: "导出时精修仍在进行。此副本保留了当时已保存的图片。" });
        expect(remoteRefinement?.plan).toBeUndefined();
        expect(remoteRefinement?.agent).toMatchObject({ sourceVersionId: "first", draftId: "main", messageCount: 0 });
        expect(remoteRefinement?.base).toEqual({ width: 1280, height: 720, storageKey: "resource:new-refinement-base" });
        expect(remoteRefinement?.rounds[0]).toEqual({
            round: 1,
            editPrompt: "carve the frame",
            image: { width: 1280, height: 720, storageKey: "resource:new-refinement-result" },
            rawImage: { width: 1280, height: 720, storageKey: "resource:new-refinement-raw" },
            outcome: "accepted",
            summary: "geometry retained",
        });
        const remoteHistory = remoteScene?.workflow?.refinementHistory?.first;
        expect(remoteHistory).toEqual([
            {
                ...refinementHistory[0],
                base: { width: 1280, height: 720, storageKey: "resource:new-archived-refinement-base" },
                rounds: [
                    {
                        ...refinementHistory[0].rounds[0],
                        image: { width: 1280, height: 720, storageKey: "resource:new-archived-refinement-result" },
                        rawImage: { width: 1280, height: 720, storageKey: "resource:new-archived-refinement-raw" },
                    },
                ],
            },
            {
                ...refinementHistory[1],
                base: { width: 1280, height: 720, storageKey: "resource:new-refinement-base" },
                rounds: [{ ...refinementHistory[1].rounds[0], rawImage: { width: 1280, height: 720, storageKey: "resource:new-previous-refinement-raw" } }],
            },
        ]);
        expect(savedRefinement.status).toBe("running");
        for (const [node, mapping] of [
            [copied, media],
            [remoteNode, remoteFiles],
        ] as const) {
            expect(node.metadata?.screenVersionSnapshot?.rawImage?.storageKey).toBe(mapping.get("resource:pre-mask")!.storageKey);
            const state = currentImageRotation(node);
            expect(state).toBeDefined();
            const restored = applyCanvasImageRotation(node, { ...state!, quarterTurns: 0 });
            expect(restored.metadata?.storageKey).toBe(mapping.get("resource:master")!.storageKey);
            expect(restored.metadata?.content).toBe(mapping.get("resource:master")!.url);
            expect(state?.variants?.[3]?.storageKey).toBe(mapping.get("resource:rotated-left")!.storageKey);
            const previous = node.metadata?.mediaVersions?.[0].media.imageRotation;
            expect(previous?.original.storageKey).toBe(mapping.get("resource:previous-master")!.storageKey);
            expect(previous?.variants?.[2]?.content).toBe(mapping.get("resource:previous-flip")!.url);
            const layer = node.metadata!.layerExtraction!;
            const layerFile = mapping.get("resource:layer-source")!;
            const baseFile = mapping.get("resource:layer-base")!;
            expect(layer.source).toEqual({ storageKey: layerFile.storageKey, dataUrl: layerFile.url, mimeType: "image/png" });
            expect(layer.backgroundPatch).toEqual({ source: { storageKey: baseFile.storageKey, dataUrl: baseFile.url }, regions: [] });
            expect(layer.extractionTaskId).toBeUndefined();
            expect(layer.sourceResultStorageKey).toBeUndefined();
        }
        expect(output.metadata.layerExtraction.source.storageKey).toBe("resource:layer-source");
        expect(output.metadata.layerExtraction.backgroundPatch.source.dataUrl).toBe("/api/resources/layer-base/file");
        expect(output.metadata.layerExtraction.extractionTaskId).toBe("source-task");
        const online = remapScreenResourceBindings([remoteNode], [], remoteFiles);
        expect(online.nodes).toHaveLength(1);
        expect(resolveCanvasControlNetInputs(online.nodes[0], online.nodes).outputMask?.image.storageKey).toBe("resource:new-direct-mask");
        const graph = remapScreenResourceBindings([copied], [], media);
        expect(graph.connections).toHaveLength(1);
        expect(resolveCanvasControlNetInputs(graph.nodes[0], graph.nodes).outputMask?.image.storageKey).toBe(media.get("resource:direct-mask")!.storageKey);
        expect(copied.metadata?.mediaVersions?.[0].media.assetId).toBeUndefined();
        expect(copied.metadata?.mediaVersions?.[0].generation?.taskId).toBeUndefined();
        const imported = { ...graph, creationScene: remapImportedScreenScene(item.project.creationScene, media) };
        expect(collectLocalMediaKeys(imported).sort()).toEqual([...uploaded.keys()].sort());
        expect([...collectImageStorageKeys(imported)].sort()).toEqual([...uploaded.keys()].sort());
        const synced = await ensureRemoteResourceReferences(imported, uploaded);
        expect(JSON.stringify(synced)).not.toContain("image:guest:");
        expect(synced.creationScene?.workflow?.refinements).toEqual(remoteScene?.workflow?.refinements);
        expect(synced.creationScene?.workflow?.refinementHistory?.first).toEqual(remoteHistory);
        expect(synced.creationScene?.workflow?.deliveryId).toBe(deliveryId);
        expect(synced.nodes[0].metadata?.screenVersionSnapshot?.rawImage).toEqual(remoteNode.metadata?.screenVersionSnapshot?.rawImage);
        expect(synced.nodes[0].metadata?.imageRotation).toEqual(remoteNode.metadata?.imageRotation);
        expect(synced.nodes[0].metadata?.layerExtraction).toEqual(remoteNode.metadata?.layerExtraction);
        expect(synced.nodes[0].metadata?.mediaVersions?.[0].media.imageRotation).toEqual(remoteNode.metadata?.mediaVersions?.[0].media.imageRotation);
        expect(synced.nodes[0].metadata?.mediaVersions?.[0].generation?.references).toEqual(["resource:new-historical-reference"]);
        expect(resolveCanvasControlNetInputs(synced.nodes[0], synced.nodes).outputMask?.image.storageKey).toBe("resource:new-direct-mask");
    } finally {
        capture.mockRestore();
        mediaBlob.mockRestore();
    }
});
