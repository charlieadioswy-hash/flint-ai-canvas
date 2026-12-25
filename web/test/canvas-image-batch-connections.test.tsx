import { expect, test } from "bun:test";
import { App } from "antd";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";

import { buildNodeGenerationContext } from "@/components/canvas/canvas-node-generation";
import { buildCanvasConnectionIndex } from "@/lib/canvas/canvas-connection-index";
import { createCanvasStateWriter } from "@/lib/canvas/canvas-editor-state";
import { commitCanvasGenerationResult } from "@/lib/canvas/canvas-generation-result";
import { buildGenerationTaskNodeResult } from "@/lib/canvas/canvas-generation-task-sync";
import { executeImageGeneration } from "@/pages/canvas/canvas-image-generation-executor";
import { useCanvasNodeOperations } from "@/pages/canvas/use-canvas-node-operations";
import { apiClient } from "@/services/api/request";
import { clearResourceAccessCache } from "@/services/api/resources";
import { defaultConfig } from "@/stores/use-config-store";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData, type CanvasNodeMetadata } from "@/types/canvas";

const noop = () => {};
const prompt = "调整光线";
const edit: CanvasNodeMetadata = { generationType: "edit", references: ["resource:A"], prompt, composerContent: prompt, count: 2 };

function image(id: string, key: string, x: number, y: number, metadata: CanvasNodeMetadata = {}): CanvasNodeData {
    return { id, type: CanvasNodeType.Image, title: id, position: { x, y }, width: 512, height: 288, metadata: { status: "success", storageKey: "resource:" + key, content: "/" + key + ".png", ...metadata } };
}

function edge(fromNodeId: string, toNodeId: string): CanvasConnection {
    return { id: fromNodeId + toNodeId, fromNodeId, toNodeId };
}

// A 同时供单图 B 和多图批次 C 使用。C 显示第一张 D 的封面，E 是同批第二张。
function graph() {
    const nodesRef = {
        current: [
            image("A", "A", -600, 0),
            image("B", "B", 0, -400, { ...edit, taskId: "old" }),
            image("C", "D", 0, 0, { ...edit, copiedFromNodeId: "B", generationResultPlacement: "replace-node", isBatchRoot: true, batchChildIds: ["D", "E"], primaryImageId: "D", imageBatchExpanded: true, batchUsesReferenceImages: true }),
            image("D", "D", 632, 0, { ...edit, batchRootId: "C", taskId: "first" }),
            image("E", "E", 632, 324, { ...edit, batchRootId: "C", taskId: "second" }),
        ],
    };
    const connectionsRef = { current: [edge("A", "B"), edge("A", "C"), edge("C", "D"), edge("C", "E")] };
    const setNodes = createCanvasStateWriter(nodesRef, noop);
    const setConnections = createCanvasStateWriter(connectionsRef, noop);
    const node = (id: string) => nodesRef.current.find((n) => n.id === id)!;
    const context = (id: string) => buildNodeGenerationContext(id, nodesRef.current, connectionsRef.current, prompt, []);
    const refs = (id: string) => context(id).referenceImages.map((r) => r.storageKey);
    const display = () => [...buildCanvasConnectionIndex(nodesRef.current, connectionsRef.current).entriesById.values()].map((entry) => entry.fromId + "->" + entry.toId);
    let ops!: ReturnType<typeof useCanvasNodeOperations>;
    function Probe() {
        ops = useCanvasNodeOperations({
            projectId: "",
            defaultDrawingEngine: "excalidraw",
            nodesRef,
            connectionsRef,
            selectedNodeIdsRef: { current: new Set() },
            setNodes,
            setConnections,
            getCanvasCenter: () => ({ x: 0, y: 0 }),
            setSelectedNodeIds: noop,
            setSelectedConnectionId: noop,
            setContextMenu: noop,
            setDialogNodeId: noop,
            onNodesDeleted: noop,
        });
        return null;
    }
    renderToStaticMarkup(
        <QueryClientProvider client={new QueryClient()}>
            <App>
                <Probe />
            </App>
        </QueryClientProvider>,
    );
    function copy(id: string, mode: "copy" | "variant" | "linked-copy") {
        ops.duplicateNode(id, mode);
        return nodesRef.current.at(-1)!.id;
    }
    async function generate(id: string, count: number, options: { cancelSecond?: boolean; results?: { width: number; height: number }[]; secondFirst?: boolean } = {}) {
        const controller = new AbortController();
        const requests: { target: string; refs: (string | undefined)[] }[] = [];
        const first = Promise.withResolvers<void>();
        await executeImageGeneration(
            {
                nodeId: id,
                sourceNode: node(id),
                canvasNodes: nodesRef.current,
                canvasConnections: connectionsRef.current,
                prompt,
                effectivePrompt: prompt,
                generationContext: context(id),
                generationConfig: { ...defaultConfig, model: defaultConfig.imageModel, count: String(count), size: "auto" },
                controller,
                projectId: "",
                editingTextNode: false,
                styleMetadata: {},
                skillMetadata: {},
                setNodes,
                setConnections,
                setSelectedNodeIds: noop,
                setSelectedConnectionId: noop,
                setDialogNodeId: noop,
                startGenerationRequest: () => controller,
                finishGenerationRequest: (target) => {
                    if (target === requests[options.secondFirst ? 1 : 0]?.target) first.resolve();
                },
                registerPendingNodeIds: noop,
                showError: (message) => {
                    throw new Error(message);
                },
                bindGenerationTask: noop,
                applyGenerationTaskResult: async (target, task) => {
                    if (options.results) {
                        const index = requests.findIndex((request) => request.target === target);
                        const before = node(target);
                        const image = { storageKey: "resource:batch-size-" + task.id, dataUrl: "/sample.png", ...options.results[index] };
                        const result = await buildGenerationTaskNodeResult(before, { ...task, resultJson: JSON.stringify({ images: [image] }) }, nodesRef.current);
                        setNodes((nodes) => commitCanvasGenerationResult(nodes, before, result, task.id));
                        return;
                    }
                    setNodes((nodes) => nodes.map((n) => (n.id !== target ? n : { ...n, metadata: { ...n.metadata, status: "success", taskId: task.id, storageKey: "resource:" + task.id, content: "/" + task.id + ".png" } })));
                },
            },
            async (request) => {
                requests.push({ target: request.nodeId!, refs: request.referenceImages!.map((r) => r.storageKey) });
                if (options.cancelSecond && requests.length === 2) {
                    await first.promise;
                    controller.abort();
                    throw controller.signal.reason;
                }
                const id = "new" + requests.length;
                if (options.secondFirst && requests.length === 1) await first.promise;
                request.onTaskCreated?.({ id, status: "succeeded", type: "canvas_image", prompt, attempts: 1, createdAt: "", updatedAt: "" });
                return { mode: "image", images: [{ dataUrl: "/sample.png" }] };
            },
        );
        return requests;
    }
    function copyToClipboard(ids: string[]) {
        // 无浏览器的测试只走内部剪贴板，模拟系统剪贴板不可用。
        const original = Object.getOwnPropertyDescriptor(globalThis, "window");
        try {
            Object.defineProperty(globalThis, "window", { configurable: true, value: { isSecureContext: false } });
            ops.copyNodesToClipboard(new Set(ids));
        } finally {
            if (original) Object.defineProperty(globalThis, "window", original);
            else Reflect.deleteProperty(globalThis, "window");
        }
    }
    return { refs, display, generate, copy, node, nodesRef, connectionsRef, ops, copyToClipboard };
}

test("收起隐藏分组线，保持两张子图的生成参考", () => {
    const g = graph();
    expect(g.display()).toEqual(["A->B", "A->C", "C->D", "C->E"]);
    g.node("C").metadata!.imageBatchExpanded = false;
    expect(g.display()).toEqual(["A->B", "A->C"]);
    for (const id of ["C", "D", "E"]) expect(g.refs(id)).toEqual(["resource:A"]);
});

test("生成副本首次生成多张，子图纵向并列，两个任务均提交原图", async () => {
    const g = graph();
    const root = g.copy("B", "copy");
    const requests = await g.generate(root, 2);
    const children = g.node(root).metadata!.batchChildIds!;
    const [first, second] = children.map(g.node);
    expect(first.position.x).toBe(second.position.x);
    expect(first.position.y + first.height).toBeLessThan(second.position.y);
    expect(requests).toEqual(children.map((target) => ({ target, refs: ["resource:A"] })));
    for (const child of children) {
        expect(g.display()).toContain(root + "->" + child);
        expect(g.refs(child)).toEqual(["resource:A"]);
    }
});

for (const [width, height, resultWidth, resultHeight, secondFirst, manualSize] of [
    [720, 405, 1024, 1024, false, false],
    [512, 288, 1920, 1080, true, false],
    [360, 220, 1024, 1024, true, true],
] as const) {
    test(`自动尺寸 ${width}×${height} 回填 ${resultWidth}×${resultHeight}，${secondFirst ? "逆序" : "顺序"}完成后保持间距`, async () => {
        const adapter = apiClient.defaults.adapter;
        clearResourceAccessCache();
        apiClient.defaults.adapter = async (config) => {
            if (config.url !== "/resources/access") throw new Error("意外请求");
            const items = JSON.parse(config.data).map((_: unknown, index: number) => ({ access: { url: `/api/resources/batch-${index}/file` } }));
            return { config, status: 200, statusText: "OK", headers: {}, data: { code: 0, data: { items } } };
        };
        try {
            const g = graph();
            const root = g.copy("B", "copy");
            Object.assign(g.node(root), { width, height });
            g.node(root).metadata!.manualSize = manualSize;
            const originalPosition = g.node(root).position;
            const results = Array(2).fill({ width: resultWidth, height: resultHeight });
            const requests = await g.generate(root, 2, { results, secondFirst });
            const [first, second] = requests.map(({ target }) => g.node(target));
            expect(g.node(root).metadata?.primaryImageId).toBe(secondFirst ? second.id : first.id);
            if (manualSize) expect(g.node(root)).toMatchObject({ width, height, position: originalPosition });
            for (const child of [first, second]) {
                expect(child.metadata?.naturalHeight).toBe(resultHeight);
                expect(child.position.x).toBeGreaterThan(g.node(root).position.x + g.node(root).width);
            }
            expect(second.position.y - first.position.y - first.height).toBeGreaterThanOrEqual(36);
        } finally {
            apiClient.defaults.adapter = adapter;
            clearResourceAccessCache();
        }
    });
}

test("批次原地重生成时旧结果保持原位和原参考，新结果避开旧图", async () => {
    const g = graph();
    const before = g.node("E").position;
    const requests = await g.generate("C", 2);
    expect(requests.map((r) => r.refs)).toEqual([["resource:A"], ["resource:A"]]);
    expect(g.node("C").metadata!.storageKey).toBe("resource:new1");
    expect(g.node("E").position).toEqual(before);
    expect(g.node("E").metadata!.batchRootId).toBeUndefined();
    expect(g.display()).not.toContain("C->E");
    expect(g.display()).toContain("A->E");
    for (const { target } of requests) {
        const { x, y } = g.node(target).position;
        // 父图和子图都会以自身中心放大到 720 宽，新列应为两者预留完整间距。
        expect(x - g.node("C").position.x).toBe(720 + 120);
        expect(y).toBeGreaterThanOrEqual(before.y + g.node("E").height);
    }
    expect((await g.generate("E", 1))[0].refs).toEqual(["resource:A"]);
});

for (const mode of ["copy", "variant"] as const)
    test("第二张子图创建 " + mode + " 后仍提交原图", async () => {
        const g = graph();
        const copy = g.copy("E", mode);
        expect(g.refs("E")).toEqual(["resource:A"]);
        expect(g.refs(copy)).toEqual(["resource:A"]);
        expect((await g.generate(copy, 1))[0].refs).toEqual(["resource:A"]);
    });

test("编辑副本仍然直接引用所选子图", () => {
    const g = graph();
    expect(g.refs(g.copy("E", "linked-copy"))).toEqual(["resource:E"]);
});

test("取消时只剩一张结果，下一次生成不会引用自己", async () => {
    const g = graph();
    const root = g.copy("B", "copy");
    const [done, pending] = await g.generate(root, 2, { cancelSecond: true });
    expect(g.node(pending.target)).toBeUndefined();
    expect(g.node(done.target).metadata!.batchRootId).toBeUndefined();
    expect(g.node(root).metadata!.storageKey).toBe("resource:new1");
    expect(done.refs).toEqual(["resource:A"]);
    expect((await g.generate(done.target, 1))[0].refs).toEqual(["resource:A"]);
});

test("子图的独立输入覆盖批次输入，复制与拆组都不追加封面或重复输入", async () => {
    const g = graph();
    const manual = { ...edge("B", "E"), fromHandleId: "output", toHandleId: "input" };
    g.connectionsRef.current.push(manual);
    expect(g.refs(g.copy("E", "copy"))).toEqual(["resource:B"]);
    await g.generate("C", 2);
    expect(g.connectionsRef.current.filter((c) => c.toNodeId === "E")).toEqual([manual]);
    expect(g.refs("E")).toEqual(["resource:B"]);
});

function connectConfig(g: ReturnType<typeof graph>, ...sources: string[]) {
    g.nodesRef.current.push({ id: "Q", type: CanvasNodeType.Config, title: "生成设置", position: { x: 1800, y: 200 }, width: 320, height: 240 });
    g.connectionsRef.current.push(...sources.map((id) => edge(id, "Q")));
}

test("同批子图共同接入配置，拆组和整组粘贴都不会让子图互相引用", async () => {
    const g = graph();
    connectConfig(g, "D", "E");
    g.copyToClipboard(["D", "E"]);
    g.ops.pasteCopiedNodes({ x: 3000, y: 0 });
    for (const copy of g.nodesRef.current.slice(-2)) expect(g.refs(copy.id)).toEqual(["resource:A"]);
    await g.generate("C", 2);
    expect(g.display()).not.toContain("D->E");
    expect(g.display()).not.toContain("E->D");
    expect(g.display()).toContain("D->Q");
    expect(g.display()).toContain("E->Q");
    g.ops.deleteNodes(new Set(["Q"]));
    expect(g.refs("D")).toEqual(["resource:A"]);
    expect((await g.generate("E", 1))[0].refs).toEqual(["resource:A"]);
});

test("单独复制子图沿用当前配置的输入，拆组时保留手动连线", async () => {
    const g = graph();
    const manual = edge("B", "E");
    g.connectionsRef.current.push(manual);
    connectConfig(g, "E", "A");
    expect(g.refs("E")).toEqual(["resource:A"]);
    const copy = g.copy("E", "copy");
    expect((await g.generate(copy, 1))[0].refs).toEqual(["resource:A"]);
    await g.generate("C", 2);
    expect(g.connectionsRef.current.filter((c) => c.toNodeId === "E")).toEqual([manual]);
    g.ops.deleteNodes(new Set(["Q"]));
    expect(g.refs("E")).toEqual(["resource:B"]);
});

test("单独复制子图保留配置到子图的入边，分组线不会作为素材复制", () => {
    const g = graph();
    connectConfig(g);
    g.connectionsRef.current.push(edge("Q", "E"));
    const copy = g.copy("E", "copy");
    expect(g.display()).toContain("Q->" + copy);
    expect(g.display()).not.toContain("C->" + copy);
    expect(g.refs(copy)).toEqual(["resource:A"]);
});

test("文生图批次复制和拆组后仍无参考图", async () => {
    const g = graph();
    g.connectionsRef.current = g.connectionsRef.current.filter((c) => c.toNodeId !== "C");
    for (const key of ["C", "D", "E"]) Object.assign(g.node(key).metadata!, { generationType: "generation", references: [], batchUsesReferenceImages: false });
    const copy = g.copy("E", "copy");
    expect((await g.generate(copy, 1))[0].refs).toEqual([]);
    await g.generate("C", 2);
    expect(g.refs("E")).toEqual([]);
});

for (const ids of [["E"], ["B", "E"], ["B", "C", "E"]])
    test("复制粘贴保持批次输入顺序并重映射选中的参考节点 " + ids.join(","), () => {
        const g = graph();
        g.connectionsRef.current.push(edge("B", "C"));
        g.copyToClipboard(ids);
        expect(g.ops.pasteCopiedNodes({ x: 3000, y: 0 })).toBe(true);
        const copied = g.nodesRef.current.slice(-ids.length);
        const child = copied.at(-1)!;
        expect(g.refs(child.id)).toEqual(["resource:A", "resource:B"]);
        expect(g.connectionsRef.current.filter((c) => c.toNodeId === child.id).map((c) => c.fromNodeId)).toEqual(["A", ids.includes("B") ? copied[0].id : "B"]);
    });

test("复制第二张参考图和整批结果，父图、子图的 @图片1 仍指向未复制的第一张图", () => {
    const g = graph();
    g.connectionsRef.current.push(edge("B", "C"));
    g.copyToClipboard(["B", "C", "D", "E"]);
    expect(g.ops.pasteCopiedNodes({ x: 3000, y: 0 })).toBe(true);
    const [second, ...batch] = g.nodesRef.current.slice(-4);
    for (const node of batch) {
        const context = buildNodeGenerationContext(node.id, g.nodesRef.current, g.connectionsRef.current, "@图片1 做主体，@图片2 做背景", []);
        expect(context.referenceImages.map((image) => image.id)).toEqual(["A", second.id]);
    }
});

test("连同分组框一起复制时，子图保留框外的参考图", () => {
    const g = graph();
    g.nodesRef.current.push({ id: "frame", type: CanvasNodeType.Frame, title: "框", position: { x: 0, y: 0 }, width: 1200, height: 800 });
    for (const id of ["C", "D", "E"]) g.node(id).parentId = "frame";
    const child = g.copy("frame", "copy");
    expect(g.refs(child)).toEqual(["resource:A"]);
});

test("粘贴时原参考已删除，不恢复悬空连线", () => {
    const g = graph();
    g.copyToClipboard(["E"]);
    g.ops.deleteNodes(new Set(["A"]));
    g.ops.pasteCopiedNodes({ x: 3000, y: 0 });
    const last = g.nodesRef.current.at(-1)!;
    expect(g.connectionsRef.current.some((c) => c.toNodeId === last.id)).toBe(false);
});
