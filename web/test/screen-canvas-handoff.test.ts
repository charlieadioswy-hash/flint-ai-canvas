import { afterEach, expect, test } from "bun:test";
import { createCanvasNode } from "../src/lib/canvas/canvas-project-domain";
import { screenDisplayConnections, screenSourceNodes } from "../src/lib/canvas/irregular-screen-domain";
import { screenRefinementRoundId, type ScreenRefinementRun } from "../src/lib/canvas/irregular-screen-workflow";
import { ensureScreenCanvasResult } from "../src/pages/screen-creation/screen-canvas-handoff";
import { screenProjectVersionNodes } from "../src/pages/screen-creation/screen-project-library";
import { createScreenProject, updateScreenProjectRefinement } from "../src/pages/screen-creation/screen-project-storage";
import { useCanvasStore } from "../src/stores/canvas/use-canvas-store";
import { CanvasNodeType } from "../src/types/canvas";

afterEach(() => useCanvasStore.setState({ projects: [] }));

const area = { width: 1280, height: 720 };
const frame = { id: "version", url: "", storageKey: "resource:frame" };
const base = { storageKey: frame.storageKey, width: 1280, height: 720 };
const output = { storageKey: "resource:registered", width: 1024, height: 512, mimeType: "image/png", bytes: 500 };
const refined = { id: screenRefinementRoundId(frame.id, 1, "run"), refinementRunId: "run", refinementBaseId: frame.id, refinementRound: 1, url: "", storageKey: output.storageKey };
const run: ScreenRefinementRun = { id: "run", status: "complete", base, textModel: "text", imageModel: "image", bestRound: 1, rounds: [{ round: 1, editPrompt: "Enhance", outcome: "accepted", image: output }] };

function setup() {
    const id = createScreenProject("交接");
    const read = () => useCanvasStore.getState().openProject(id)!;
    const source = createCanvasNode(
        CanvasNodeType.Image,
        { x: 2200, y: 600 },
        {
            taskId: frame.id,
            storageKey: frame.storageKey,
            assetId: "asset",
            status: "success",
            screenVersionSnapshot: { draft: read().creationScene!.workflow!.drafts.main, prompt: "frame", modelLabel: "F.1", createdAt: "2026-12-01" },
        },
    );
    useCanvasStore.getState().updateProject(id, { nodes: [source] });
    updateScreenProjectRefinement(id, frame.id, () => run);
    return { id, source, read };
}

test("单帧只调整视口，不覆盖已有图片或影响项目内容", () => {
    const { id, source, read } = setup();
    const before = read();
    expect(ensureScreenCanvasResult(id, frame, "V01", area)).toBe(source);
    expect(read().nodes).toBe(before.nodes);
    expect(read().updatedAt).toBe(before.updatedAt);
    expect(read().creationScene).toBe(before.creationScene);
    const { x, y, k } = read().viewport;
    expect(x + (source.position.x + source.width / 2) * k).toBeCloseTo(area.width / 2);
    expect(y + (source.position.y + source.height / 2) * k).toBeCloseTo(area.height / 2);
});

test("历史精修只加入一次，避让已有节点，保留资源与历史", () => {
    const { id, source, read } = setup();
    updateScreenProjectRefinement(id, frame.id, () => ({ ...run, id: "later", rounds: [{ round: 1, editPrompt: "Next", image: { ...output, storageKey: "resource:other" } }] }));
    const obstacle = createCanvasNode(CanvasNodeType.Text, { x: 0, y: 0 }, { storageKey: output.storageKey });
    obstacle.position = { x: source.position.x + source.width + 80, y: source.position.y };
    useCanvasStore.getState().updateProject(id, { nodes: [source, obstacle] });
    const before = read();
    const inserted = ensureScreenCanvasResult(id, refined, "V01 · 精修 1", area);
    expect(inserted.type).toBe(CanvasNodeType.Image);
    expect(inserted.title).toContain("V01 · 精修 1");
    expect(inserted.metadata).toMatchObject({ status: "success", storageKey: output.storageKey, mimeType: output.mimeType, naturalWidth: output.width, naturalHeight: output.height, prompt: "Enhance" });
    expect(inserted.position.x >= obstacle.position.x + obstacle.width || inserted.position.y >= obstacle.position.y + obstacle.height).toBe(true);
    expect(read().nodes).toEqual([source, obstacle, inserted]);
    expect(screenProjectVersionNodes(read())).toEqual([source]);
    expect(read().creationScene).toEqual(before.creationScene);
    expect(read().connections).toBe(before.connections);
    const first = read();
    expect(ensureScreenCanvasResult(id, refined, "V01 · 精修 1", area)).toBe(inserted);
    expect(read()).toBe(first);
});

test("原图与精修版资源相同时复用，无运行编号的旧精修图也可带入", () => {
    const { id, source, read } = setup();
    updateScreenProjectRefinement(id, frame.id, () => ({ ...run, rounds: [{ round: 1, editPrompt: "Same", image: base, outcome: "accepted" }] }));
    expect(ensureScreenCanvasResult(id, { ...refined, storageKey: frame.storageKey })).toBe(source);
    expect(read().nodes).toHaveLength(1);
    expect(screenDisplayConnections(read().nodes, [], read().creationScene?.workflow)).toEqual([]);
    updateScreenProjectRefinement(id, frame.id, () => ({ ...run, id: undefined }));
    const legacy = ensureScreenCanvasResult(id, { ...refined, id: screenRefinementRoundId(frame.id, 1), refinementRunId: undefined });
    expect(legacy.metadata?.storageKey).toBe(output.storageKey);
    expect(read().creationScene?.workflow?.deliveryId).toBeUndefined();
    expect(screenProjectVersionNodes(read())).toEqual([source]);
});

test("精修来源虚线指向实际底图和原版素材，排除风格与新草稿，保留已有连接", () => {
    const { id, read, source } = setup();
    const line = { ...base, storageKey: "resource:original" };
    const mask = { ...base, storageKey: "resource:mask" };
    const subject = { ...base, storageKey: "resource:subject" };
    const style = { ...base, storageKey: "resource:style" };
    const inputs = screenSourceNodes([], { line, mask, subject, style });
    const snapshot = source.metadata!.screenVersionSnapshot!;
    const draft = { ...snapshot.draft, fields: { ...snapshot.draft.fields, useSubject: true }, uv: { ...line, storageKey: "resource:working" }, originalUV: line, mask, subjectOriginal: subject, styleReference: style };
    const node = { ...source, metadata: { ...source.metadata, screenVersionSnapshot: { ...snapshot, draft, agentMessageCount: 2 } } };
    const replacement = screenSourceNodes(inputs, { line: { ...line, storageKey: "resource:new" } });
    useCanvasStore.getState().updateProject(id, { nodes: [...inputs, ...replacement, node] });
    updateScreenProjectRefinement(id, frame.id, () => ({ ...run, agent: { draftId: "main", messageCount: 4, sourceVersionId: frame.id, startedAt: "2026-12-01" } }));
    const target = ensureScreenCanvasResult(id, refined);
    const { nodes, connections, creationScene } = read();
    const links = screenDisplayConnections(nodes, connections, creationScene?.workflow);
    expect(links.filter((link) => link.toNodeId === node.id).map((link) => link.fromNodeId)).toEqual(inputs.map((item) => item.id));
    expect(links.filter((link) => link.toNodeId === target.id).map((link) => [link.fromNodeId, link.screenSource])).toEqual([
        [node.id, "精修底图"],
        [inputs[0].id, "屏幕线稿"],
        [inputs[1].id, "显示范围蒙版"],
        [inputs[2].id, "主体参考"],
    ]);
    expect(connections).toEqual([]);
    expect(screenDisplayConnections(nodes, links, creationScene?.workflow)).toBe(links);
    const real = { id: "real", fromNodeId: node.id, toNodeId: target.id };
    expect(screenDisplayConnections(nodes, [real], creationScene?.workflow).filter((link) => link.fromNodeId === node.id)).toEqual([real]);
    const replaced = { ...target, metadata: { ...target.metadata, storageKey: "resource:unrelated" } };
    expect(screenDisplayConnections([node, replaced], [], creationScene?.workflow)).toEqual([]);
});

test("直接打开连续精修的最后一版只补齐实际父图，未登记素材时也显示底图来源", () => {
    const { id, read, source } = setup();
    const agent = { draftId: "main", messageCount: 4, sourceVersionId: frame.id, startedAt: "2026-12-01" };
    updateScreenProjectRefinement(id, frame.id, () => ({ ...run, agent, id: "other", rounds: [{ ...run.rounds[0], image: { ...output, storageKey: "resource:other" } }] }));
    const last = { ...output, storageKey: "resource:last" };
    updateScreenProjectRefinement(id, frame.id, () => ({ ...run, id: "last", agent: { ...agent, sourceVersionId: refined.id }, base: output, rounds: [{ ...run.rounds[0], image: last }] }));
    const selected = { ...refined, id: screenRefinementRoundId(frame.id, 1, "last"), refinementRunId: "last", storageKey: last.storageKey };
    const target = ensureScreenCanvasResult(id, selected, "V01 · 第 3 次 · 精修 1", area);
    const project = read();
    expect(project.nodes.map((node) => node.metadata?.storageKey)).toEqual([frame.storageKey, output.storageKey, last.storageKey]);
    const parent = project.nodes[1];
    expect(screenDisplayConnections(project.nodes, project.connections, project.creationScene?.workflow).map((link) => [link.fromNodeId, link.toNodeId])).toEqual([
        [source.id, parent.id],
        [parent.id, target.id],
    ]);
    expect(project.connections).toEqual([]);
    expect(screenProjectVersionNodes(project)).toEqual([source]);
    expect(ensureScreenCanvasResult(id, selected, undefined, area)).toBe(target);
    expect(read()).toBe(project);
});

test("最新校对未通过或只有未对位原图时，不会带入画布", () => {
    const { id, source, read } = setup();
    const selected = { ...refined, refinementOutcome: "accepted" as const };
    updateScreenProjectRefinement(id, frame.id, () => ({ ...run, bestRound: undefined, rounds: [{ round: 1, editPrompt: "Same", image: output, outcome: "rejected" }] }));
    expect(() => ensureScreenCanvasResult(id, selected)).toThrow("通过校对");
    updateScreenProjectRefinement(id, frame.id, () => ({ ...run, bestRound: undefined, rounds: [{ round: 1, editPrompt: "Same", rawImage: output }] }));
    expect(() => ensureScreenCanvasResult(id, selected)).toThrow("通过校对");
    expect(read().nodes).toEqual([source]);
});

test("所选版本缺失、换图或所属项目已删除时不带入旧资源", () => {
    const { id, read } = setup();
    const before = read();
    expect(() => ensureScreenCanvasResult(id, { ...frame, storageKey: "resource:replaced" })).toThrow("单帧结果已变更");
    expect(() => ensureScreenCanvasResult(id, { ...refined, storageKey: frame.storageKey })).toThrow("精修结果已变更");
    expect(() => ensureScreenCanvasResult(id, { ...refined, id: "gone" })).toThrow("精修结果已变更");
    expect(() => ensureScreenCanvasResult(id, { ...refined, storageKey: undefined })).toThrow("此版本已不可用");
    expect(() => ensureScreenCanvasResult("missing", frame)).toThrow("找不到此异形屏项目");
    expect(read()).toBe(before);
});
