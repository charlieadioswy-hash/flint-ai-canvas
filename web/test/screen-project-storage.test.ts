import { afterEach, expect, test } from "bun:test";
import { createCanvasNode } from "../src/lib/canvas/canvas-project-domain";
import { emptyScreenWorkflow, MAX_SCREEN_REFINEMENT_ROUNDS, screenDraftImage, type ScreenRefinementRun } from "../src/lib/canvas/irregular-screen-workflow";
import { CanvasNodeType } from "../src/types/canvas";
import { useCanvasStore } from "../src/stores/canvas/use-canvas-store";
import { createScreenProject, forkScreenProjectDraft, saveScreenAgentThread, updateScreenProjectDraft, switchScreenProjectDraft, updateScreenProjectRefinement } from "../src/pages/screen-creation/screen-project-storage";
import { screenHomeProjects, summarizeScreenProject } from "../src/pages/screen-creation/screen-project-library";
import { prepareScreenProjectExample } from "../src/pages/screen-creation/screen-project-example";
import { apiClient } from "../src/services/api/request";
import { canvasContentHash } from "../src/lib/canvas/canvas-content";

afterEach(() => useCanvasStore.setState({ projects: [] }));
test("the music box example registers three resources and hashes as a cloud-syncable project", async () => {
    const adapter = apiClient.defaults.adapter;
    let uploads = 0;
    apiClient.defaults.adapter = async (config) => {
        if (config.url === "/resources/image-match") {
            expect(JSON.parse(config.data).digest).toMatch(/^[a-f0-9]{64}$/);
            return { config, status: 200, statusText: "OK", headers: {}, data: { code: 0, data: { resource: null } } };
        }
        expect(config.url).toBe("/resources");
        const file = (config.data as FormData).get("file") as File;
        expect(file.size).toBeGreaterThan(0);
        return { config, status: 200, statusText: "OK", headers: {}, data: { code: 0, data: { resource: { id: "example-" + ++uploads, kind: "image", size: file.size, mimeType: file.type } } } };
    };
    try {
        const draft = await prepareScreenProjectExample("test");
        const id = createScreenProject("八音盒", draft);
        expect(uploads).toBe(3);
        expect(draft.subjectOriginal?.storageKey).toBe(draft.subject?.storageKey);
        expect((await canvasContentHash(useCanvasStore.getState().openProject(id)!)).length).toBeGreaterThan(0);
    } finally {
        apiClient.defaults.adapter = adapter;
    }
});
test("new named projects persist before an upload; revising a generated version retains both the original draft and the version inputs", () => {
    const id = createScreenProject("中庭");
    const get = () => useCanvasStore.getState().openProject(id)!;
    const workflow = () => get().creationScene!.workflow!;
    const original = workflow().drafts.main;
    expect(get().nodes).toHaveLength(0);
    expect(screenHomeProjects([get()], []).map((p) => p.id)).toEqual([id]);
    const atGeneration = { ...original, fields: { ...original.fields, subject: "双人雕像" }, step: 4 as const };
    const snapshot = { draft: atGeneration, prompt: "sculpture", modelLabel: "XL", createdAt: "2026-12-01T00:00:00Z" };
    const node = createCanvasNode(CanvasNodeType.Image, { x: 0, y: 0 }, { taskId: "task-1", assetId: "asset", storageKey: "resource:output", status: "success", screenVersionSnapshot: snapshot, taskCompletedAt: snapshot.createdAt });
    useCanvasStore.getState().updateProject(id, { nodes: [node] });
    const branch = forkScreenProjectDraft(id, "task-1");
    updateScreenProjectDraft(id, { ...workflow().drafts[branch], fields: { ...atGeneration.fields, subject: "马雕像" } });
    expect(workflow().drafts.main).toEqual(original);
    expect(get().nodes[0].metadata!.screenVersionSnapshot!.draft.fields.subject).toBe("双人雕像");
    switchScreenProjectDraft(id, "main");
    forkScreenProjectDraft(id, "task-1");
    expect(workflow().drafts[branch].fields.subject).toBe("马雕像");
    expect(summarizeScreenProject(get())).toMatchObject({ step: 3, coverKey: "resource:output", versionCount: 1, recentVersions: [{ taskId: "task-1", number: 1 }] });
});

test("old results preserve their unknown generation settings; transient upload URLs cannot enter snapshots", () => {
    const id = createScreenProject("旧项目");
    const draft = emptyScreenWorkflow().drafts.main;
    const node = createCanvasNode(CanvasNodeType.Image, { x: 0, y: 0 }, { taskId: "old", assetId: "a", status: "success", storageKey: "resource:old" });
    const scene = useCanvasStore.getState().openProject(id)!.creationScene!;
    node.id = scene.nodeIds.generation;
    const legacy = { ...node, id: "previous", metadata: { ...node.metadata, taskId: "previous", outputMask: { bindingId: "screen-output-mask", mode: "luminance" as const, resizeMode: "stretch" as const } } };
    const unrelated = { ...node, id: "independent-image", metadata: { ...node.metadata, taskId: "unrelated" } };
    useCanvasStore.getState().updateProject(id, { nodes: [unrelated, node, legacy] });
    expect(
        summarizeScreenProject(useCanvasStore.getState().openProject(id)!)
            ?.recentVersions.map((v) => v.taskId)
            .sort(),
    ).toEqual(["old", "previous"]);
    expect(() => forkScreenProjectDraft(id, "old")).toThrow("未记录生成设置");
    updateScreenProjectDraft(id, draft);
    const image = { width: 10, height: 12, storageKey: "resource:original", name: "UV", url: "blob:tab-only", blob: new Blob(["data"]) };
    expect(screenDraftImage(image)).not.toHaveProperty("url");
    expect(screenDraftImage(image)).not.toHaveProperty("blob");
    expect(() => screenDraftImage({ ...image, storageKey: "" })).toThrow("上传完成");
});

test("refinement checkpoints require a materialized base and retain previous runs after a restart", () => {
    const id = createScreenProject("精修");
    const workflow = () => useCanvasStore.getState().openProject(id)!.creationScene!.workflow!;
    const base = { storageKey: "resource:base", width: 1280, height: 720 };
    const version = createCanvasNode(
        CanvasNodeType.Image,
        { x: 0, y: 0 },
        { taskId: "base", status: "success", assetId: "base", storageKey: base.storageKey, screenVersionSnapshot: { draft: workflow().drafts.main, prompt: "sculpture", modelLabel: "F.1", createdAt: "2026-12-01T00:00:00Z" } },
    );
    useCanvasStore.getState().updateProject(id, { nodes: [version] });
    const initial: ScreenRefinementRun = { imageModel: "image", textModel: "vision", base, status: "running", rounds: [], plan: { summary: "add wooden detail", editPrompt: "Enrich the carved panels." } };
    expect(() => updateScreenProjectRefinement(id, "missing", () => initial)).toThrow("精修底图已不可用");
    updateScreenProjectRefinement(id, "base", () => initial);
    const image = { ...base, storageKey: "resource:refined" };
    const rounds = [
        { round: 1, editPrompt: "Edit", image, outcome: "rejected" as const },
        { round: 2, editPrompt: "Retry", image, outcome: "accepted" as const },
    ];
    updateScreenProjectRefinement(id, "base", (run) => ({ ...run!, rounds, status: "complete", bestRound: 2 }));
    expect(() => updateScreenProjectRefinement(id, "base", (run) => ({ ...run!, rounds: Array.from({ length: MAX_SCREEN_REFINEMENT_ROUNDS + 1 }, (_, index) => ({ ...rounds[0], round: index + 1 })) }))).toThrow("最多 3 轮");
    expect(() => updateScreenProjectRefinement(id, "base", (run) => ({ ...run!, rounds: [rounds[1]] }))).toThrow("必须连续");
    expect(workflow().refinements?.base).toMatchObject({ status: "complete", rounds, bestRound: 2 });

    const completed = workflow().refinements!.base;
    const restarted = { ...initial, id: "new-run" };
    updateScreenProjectRefinement(id, "base", () => restarted);
    expect(workflow().refinementHistory?.base).toEqual([completed]);
    expect(() => updateScreenProjectRefinement(id, "base", () => ({ ...restarted, id: "concurrent" }))).toThrow("已有精修待完成");
    updateScreenProjectRefinement(id, "base", (run) => ({ ...run!, rounds, status: "complete", bestRound: 2 }));
    expect(workflow().refinements?.base).toMatchObject({ id: restarted.id, status: "complete", rounds, bestRound: 2 });
    expect(workflow().refinementHistory?.base).toEqual([completed]);
});

test("旧精修完成不会清除用户后来给同一底图提出的新要求", () => {
    const id = createScreenProject("精修");
    const workflow = () => useCanvasStore.getState().openProject(id)!.creationScene!.workflow!;
    const base = { storageKey: "resource:base", width: 1280, height: 720 };
    const snapshot = { draft: workflow().drafts.main, prompt: "原图", modelLabel: "F.1", createdAt: "2026-12-01" };
    const node = createCanvasNode(CanvasNodeType.Image, { x: 0, y: 0 }, { taskId: "base", status: "success", storageKey: base.storageKey, screenVersionSnapshot: snapshot });
    useCanvasStore.getState().updateProject(id, { nodes: [node] });
    const agent = { draftId: "main", messageCount: 0, sourceVersionId: "base", startedAt: snapshot.createdAt };
    saveScreenAgentThread(id, "main", { messages: [], refinement: { versionId: "base", prompt: "提亮" } });
    updateScreenProjectRefinement(id, "base", () => ({ id: "first", agent, base, status: "running", imageModel: "image", textModel: "vision", rounds: [{ round: 1, editPrompt: "提亮" }] }));
    const pending = workflow().agentThreads!.main;
    expect(pending.refinement?.runId).toBe("first");
    const proposal = { versionId: "base", prompt: "换成暖光" };
    saveScreenAgentThread(id, "main", { messages: [], refinement: proposal }, pending);
    updateScreenProjectRefinement(id, "base", (run) => ({ ...run!, status: "complete" }));
    expect(workflow().agentThreads!.main.refinement).toEqual(proposal);
});
