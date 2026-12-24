import { describe, expect, test } from "bun:test";
import { defaultControlNetBinding } from "../src/lib/canvas/controlnet";
import { buildNodeGenerationContext } from "../src/components/canvas/canvas-node-generation";
import { resolveCanvasControlNetInputs } from "../src/lib/canvas/controlnet";
import { switchControlNetPreprocessor } from "../src/lib/canvas/controlnet-options";
import { readNodeGenerationSpec } from "../src/lib/canvas/generation-contract";
import { applyScreenGenerationCompletion, emptyScreenWorkflow } from "../src/lib/canvas/irregular-screen-workflow";
import {
    screenDisplayConnections,
    screenSourceNodes,
    retainScreenResultBeforeReplace,
    buildIrregularScreenTemplate,
    irregularScreenContentRect,
    isIrregularScreenScene,
    resolveIrregularScreenOutputSize,
    type IrregularScreenTemplateInput,
} from "../src/lib/canvas/irregular-screen-domain";
import { defaultImageCapabilityConfig } from "../src/lib/model-capabilities";
import { CanvasNodeType, type CanvasNodeData } from "../src/types/canvas";

function input() {
    return {
        controlImage: { storageKey: "resource:control", width: 1600, height: 900, assetId: "asset-control" },
        outputMask: { storageKey: "resource:mask", width: 1600, height: 900 },
        prompt: "A colorful landscape",
        modelSelection: { kind: "channel", channelId: "channel", modelKey: "image-model" },
        controlParameters: { ...defaultControlNetBinding("unit").parameters, model: "canny-model", resizeMode: "stretch" },
        size: "1600x900",
        maskMode: "color",
    } satisfies IrregularScreenTemplateInput;
}

describe("irregular screen canvas template", () => {
    test("对话来源按资源和用途复用，替换风格时保留历史成图连线，不作为普通生图参考", () => {
        const args = input();
        const styleA = { ...args.controlImage, storageKey: "resource:style-A" };
        const styleB = { ...styleA, storageKey: "resource:style-B" };
        const sources = { line: args.controlImage, mask: args.outputMask, style: styleA };
        const nodes = screenSourceNodes([], sources);
        const line = nodes[0];
        line.position = { x: 10, y: 23 };
        line.width = 480;
        expect(screenSourceNodes(nodes, sources)).toEqual([]);
        const template = buildIrregularScreenTemplate({ ...args, existingProject: { nodes, connections: [] } });
        expect(template.nodes).toHaveLength(4);
        expect(template.nodes[0]).toEqual(line);
        const generator = template.nodes.find((item) => item.id === template.generationNodeId)!;
        const workflow = emptyScreenWorkflow();
        const draft = { ...workflow.drafts.main, uv: args.controlImage, mask: args.outputMask, styleReference: styleA, completedSteps: [] };
        workflow.drafts.main = draft;
        const snapshot = { draftId: "main", agentMessageCount: 0, draft, prompt: args.prompt, modelLabel: "F.1", createdAt: "2026-01-01" };
        generator.metadata = { ...generator.metadata, taskId: "1", assetId: "art1", storageKey: "resource:art1", status: "success", screenVersionSnapshot: snapshot };
        const completed = applyScreenGenerationCompletion({ ...template.creationScene, workflow }, template.nodes);
        expect(completed.workflow?.drafts.main).toMatchObject({ step: 1, completedSteps: [], selectedVersionId: "1" });
        const v1 = retainScreenResultBeforeReplace(generator, template.nodes)!;
        const [nextStyle] = screenSourceNodes(template.nodes, { style: styleB });
        const next = buildIrregularScreenTemplate({ ...args, existingProject: { ...template, nodes: [...template.nodes, nextStyle, v1] } });
        const v2 = next.nodes.find((item) => item.id === next.generationNodeId)!;
        v2.metadata = { ...v2.metadata, taskId: "2", screenVersionSnapshot: { ...snapshot, draft: { ...draft, styleReference: styleB } } };
        expect(next.connections).toHaveLength(2);
        expect(buildNodeGenerationContext(v2.id, next.nodes, next.connections, args.prompt, [], true).referenceImages).toEqual([]);
        const visible = screenDisplayConnections(next.nodes, next.connections);
        const links = (id: string) =>
            visible
                .filter((edge) => edge.toNodeId === id)
                .map((edge) => edge.fromNodeId)
                .sort();
        expect(links(v1.id)).toEqual(nodes.map((node) => node.id).sort());
        expect(links(v2.id)).toEqual([line.id, nodes[1].id, nextStyle.id].sort());
        expect(visible.find((edge) => edge.fromNodeId === nextStyle.id)?.screenSource).toBe("风格参考");
        expect(screenDisplayConnections(next.nodes, visible)).toBe(visible);
    });

    test("ControlNet Inpaint binds its own region without enabling local repaint", () => {
        const controlParameters = switchControlNetPreprocessor(input().controlParameters, "inpaint_only");
        const template = buildIrregularScreenTemplate({ ...input(), controlParameters });
        const spec = readNodeGenerationSpec(template.nodes.find((node) => node.id === template.generationNodeId)!)!;
        expect(spec.referenceBindings.find((binding) => binding.role === "control-mask")).toMatchObject({ id: "screen-control-mask", nodeId: template.creationScene.nodeIds.outputMask });
        expect(spec.options.controlNet?.[0].maskBindingId).toBe("screen-control-mask");
        expect(spec.options.outputMask?.bindingId).toBe("screen-output-mask");
        expect(spec.referenceBindings.some((binding) => binding.role === "mask")).toBe(false);
        expect(() => buildIrregularScreenTemplate({ ...input(), outputMask: undefined, controlParameters })).toThrow("需要输出蒙版");
    });
    test("persists independent image resolution without changing ordinary quality", () => {
        const template = buildIrregularScreenTemplate({ ...input(), imageResolution: "4k", quality: "auto" });
        const generator = template.nodes.find((node) => node.id === template.generationNodeId)!;
        const spec = readNodeGenerationSpec(generator)!;
        expect(spec.options.imageResolution).toBe("4k");
        expect(spec.options.quality).toBe("auto");
        expect(generator.metadata?.imageResolution).toBe("4k");
    });
    for (const standardImageModel of [true, undefined] as const) {
        test(`reopens an archived ${standardImageModel ? "standard" : "ControlNet"} refinement and submits without its generated base`, () => {
            const saved = buildIrregularScreenTemplate({ ...input(), standardImageModel, controlParameters: standardImageModel ? undefined : input().controlParameters });
            const generator = saved.nodes.find((node) => node.id === saved.generationNodeId)!;
            const control = saved.nodes.find((node) => node.id === saved.creationScene.nodeIds.controlImage)!;
            const base = { ...control, id: "old-base", metadata: { ...control.metadata, storageKey: "resource:base" } };
            const spec = generator.metadata!.generationSpec!;
            spec.referenceBindings.unshift({ id: "screen-structure-base", nodeId: base.id, mediaType: "image", role: "reference", order: 0, resolution: "latest" });
            const controlBinding = spec.referenceBindings.find((binding) => binding.id === "screen-control");
            if (controlBinding) controlBinding.order = 3;
            saved.nodes.push(base);
            const manualEdge = { id: "manual", fromNodeId: base.id, toNodeId: control.id };
            saved.connections.push({ id: "base-to-result", fromNodeId: base.id, toNodeId: generator.id }, manualEdge);
            const existingProject = { ...saved, creationScene: { ...saved.creationScene, nodeIds: { ...saved.creationScene.nodeIds, structureBase: base.id } } };

            const next = buildIrregularScreenTemplate({ ...input(), standardImageModel, controlParameters: standardImageModel ? undefined : input().controlParameters, existingProject });
            expect(next.nodes).toContain(base);
            expect(next.connections.filter((edge) => edge.fromNodeId === base.id)).toEqual([manualEdge]);
            expect(next.creationScene.nodeIds).not.toHaveProperty("structureBase");
            const request = buildNodeGenerationContext(next.generationNodeId, next.nodes, next.connections, spec.prompt, [], true);
            expect(request.referenceImages.map((image) => image.storageKey)).toEqual([]);
        });
    }
    test("builds three standard image nodes with separate control and output-mask bindings", () => {
        const template = buildIrregularScreenTemplate(input());
        expect(template.nodes).toHaveLength(3);
        expect(template.nodes.every((node) => node.type === CanvasNodeType.Image)).toBe(true);
        expect(template.connections).toHaveLength(2);
        expect(isIrregularScreenScene(template.creationScene)).toBe(true);
        const generator = template.nodes.find((node) => node.id === template.generationNodeId)!;
        const spec = readNodeGenerationSpec(generator)!;
        expect(spec.prompt).toBe("A colorful landscape");
        expect(spec.options.size).toBe("1600x900");
        expect(spec.options.controlNet?.[0].parameters.model).toBe("canny-model");
        expect(spec.options.controlNet?.[0].maskBindingId).toBeUndefined();
        expect(spec.referenceBindings.map((binding) => binding.role)).toEqual(["control-image", "output-mask"]);
        expect(spec.options.outputMask?.mode).toBe("luminance");
        expect(template.nodes[0].metadata?.assetId).toBe("asset-control");
        expect(generator.width / generator.height).toBeCloseTo(16 / 9);
    });

    test("switches to an ordinary model while keeping the UV and output mask for editing", () => {
        const first = buildIrregularScreenTemplate({ ...input(), providerOptions: { "liblib-image": { steps: 20 } } });
        const result = buildIrregularScreenTemplate({ ...input(), standardImageModel: true, controlParameters: undefined, modelSize: "16:9", existingProject: first });
        expect(result.creationScene.nodeIds).toEqual(first.creationScene.nodeIds);
        const generator = result.nodes.find((node) => node.id === result.generationNodeId)!;
        const spec = readNodeGenerationSpec(generator)!;
        expect(spec.options.size).toBe("16:9");
        expect(spec.referenceBindings.map((binding) => binding.role)).toEqual(["output-mask"]);
        expect(spec.options.controlNet).toBeUndefined();
        expect(generator.metadata?.structureControl).toBeUndefined();
        expect(generator.metadata?.providerOptions).toBeUndefined();
        expect(buildNodeGenerationContext(result.generationNodeId, result.nodes, result.connections, spec.prompt, [], true).referenceImages).toEqual([]);
        expect(resolveCanvasControlNetInputs(generator, result.nodes)).toMatchObject({ controlNet: [], outputMask: { image: { storageKey: "resource:mask" } } });
    });

    test("creates a UV-only scene and can disconnect and restore an existing mask", () => {
        const uvOnly = { ...input(), outputMask: undefined };
        const fresh = buildIrregularScreenTemplate(uvOnly);
        expect(isIrregularScreenScene(fresh.creationScene)).toBe(true);
        expect(fresh.nodes).toHaveLength(2);
        expect(fresh.connections).toHaveLength(1);

        const first = buildIrregularScreenTemplate(input());
        const maskId = first.creationScene.nodeIds.outputMask!;
        const otherEdge = { id: "manual", fromNodeId: maskId, toNodeId: first.creationScene.nodeIds.controlImage };
        const placement = { x: 140, y: 920 };
        const nodes = first.nodes.map((node) => (node.id === maskId ? { ...node, position: placement } : node));
        const disabled = buildIrregularScreenTemplate({ ...uvOnly, existingProject: { ...first, nodes, connections: [...first.connections, otherEdge] } });
        const generator = disabled.nodes.find((node) => node.id === disabled.generationNodeId)!;
        expect(isIrregularScreenScene(disabled.creationScene)).toBe(true);
        expect(disabled.creationScene.nodeIds.outputMask).toBeUndefined();
        expect(disabled.connections.filter((edge) => edge.fromNodeId === maskId)).toEqual([otherEdge]);
        expect(readNodeGenerationSpec(generator)?.referenceBindings.map((binding) => binding.role)).toEqual(["control-image"]);
        expect(generator.metadata?.outputMask).toBeUndefined();
        expect(resolveCanvasControlNetInputs(generator, disabled.nodes).outputMask).toBeUndefined();

        const restored = buildIrregularScreenTemplate({ ...input(), existingProject: structuredClone(disabled) });
        expect(restored.creationScene.nodeIds.outputMask).toBe(maskId);
        expect(restored.nodes).toHaveLength(3);
        expect(restored.nodes.find((node) => node.id === maskId)?.position).toEqual(placement);
        expect(restored.connections.filter((edge) => edge.fromNodeId === maskId)).toHaveLength(2);
    });

    test("updating inputs retains node IDs, previous results, user placement and unrelated nodes/edges", () => {
        const first = buildIrregularScreenTemplate(input());
        const foreign: CanvasNodeData = { id: "unrelated", title: "Untouched", type: CanvasNodeType.Image, position: { x: 7, y: 9 }, width: 100, height: 100, metadata: { storageKey: "resource:unrelated" } };
        const nodes = first.nodes.map((node) =>
            node.id === first.generationNodeId ? { ...node, position: { x: 1400, y: 300 }, metadata: { ...node.metadata, storageKey: "resource:previous-result", content: "cached-result", naturalWidth: 1600, naturalHeight: 900 } } : node,
        );
        const extraConnection = { id: "unrelated-edge", fromNodeId: foreign.id, toNodeId: first.generationNodeId };
        const second = buildIrregularScreenTemplate({ ...input(), prompt: "Updated prompt", existingProject: { ...first, nodes: [...nodes, foreign], connections: [...first.connections, extraConnection] } });
        expect(second.creationScene.nodeIds).toEqual(first.creationScene.nodeIds);
        expect(second.nodes).toHaveLength(4);
        expect(second.nodes.find((node) => node.id === foreign.id)).toBe(foreign);
        expect(second.connections).toContain(extraConnection);
        const generator = second.nodes.find((node) => node.id === first.generationNodeId)!;
        expect(generator.position).toEqual({ x: 1400, y: 300 });
        expect(generator.metadata?.storageKey).toBe("resource:previous-result");
        expect(generator.metadata?.content).toBe("cached-result");
        expect(readNodeGenerationSpec(generator)?.prompt).toBe("Updated prompt");
        expect(second.connections).toHaveLength(3);
    });

    test("rebuilds a missing managed node without damaging other nodes", () => {
        const first = buildIrregularScreenTemplate(input());
        const second = buildIrregularScreenTemplate({ ...input(), existingProject: { ...first, nodes: first.nodes.filter((node) => node.id !== first.creationScene.nodeIds.controlImage) } });
        expect(second.nodes).toHaveLength(3);
        expect(second.creationScene.nodeIds.controlImage).not.toBe(first.creationScene.nodeIds.controlImage);
        expect(second.generationNodeId).toBe(first.generationNodeId);
    });

    test("retains historical subject and content nodes and disconnects them from the managed generator", () => {
        const first = buildIrregularScreenTemplate(input());
        const [uv] = first.nodes;
        const oldSources = [
            { ...uv, id: "old-subject", metadata: { ...uv.metadata, storageKey: "resource:subject" } },
            { ...uv, id: "old-content", metadata: { ...uv.metadata, storageKey: "resource:content" } },
        ];
        first.nodes.push(...oldSources);
        Object.assign(first.creationScene.nodeIds, { subjectReference: oldSources[0].id, contentReference: oldSources[1].id });
        for (const source of oldSources) first.connections.push({ id: "input-" + source.id, fromNodeId: source.id, toNodeId: first.generationNodeId });
        const manualEdge = { id: "manual", fromNodeId: oldSources[0].id, toNodeId: oldSources[1].id };
        first.connections.push(manualEdge);
        const next = buildIrregularScreenTemplate({ ...input(), existingProject: first });
        expect(next.creationScene.nodeIds.subjectReference).toBeUndefined();
        expect(next.creationScene.nodeIds.contentReference).toBeUndefined();
        expect(next.creationScene.inactiveSubjectNodeId).toBe(oldSources[0].id);
        expect(next.creationScene.inactiveContentNodeId).toBe(oldSources[1].id);
        expect(next.nodes).toEqual(expect.arrayContaining(oldSources));
        expect(next.connections.filter((edge) => edge.fromNodeId.startsWith("old-"))).toEqual([manualEdge]);
        const spec = readNodeGenerationSpec(next.nodes.find((node) => node.id === next.generationNodeId)!)!;
        expect(spec.referenceBindings.map((binding) => binding.role)).toEqual(["control-image", "output-mask"]);
    });

    test("allows a different output ratio while requiring valid dimensions and aligned inputs", () => {
        const template = buildIrregularScreenTemplate({ ...input(), size: "720x1280" });
        const generator = template.nodes.find((node) => node.id === template.generationNodeId)!;
        const spec = readNodeGenerationSpec(generator)!;
        expect(spec.options.size).toBe("720x1280");
        expect(spec.options.outputMask?.resizeMode).toBe("stretch");
        expect(generator.width / generator.height).toBeCloseTo(9 / 16);
        expect(() => buildIrregularScreenTemplate({ ...input(), outputMask: { storageKey: "resource:mask", width: 800, height: 450 } })).toThrow("相同");
        expect(() => buildIrregularScreenTemplate({ ...input(), size: "0x1024" })).toThrow("输出尺寸");
        expect(() => buildIrregularScreenTemplate({ ...input(), controlParameters: { ...input().controlParameters, resizeMode: "crop" } })).toThrow("坐标");
    });

    test("prefers near-identical aspect ratio presets even when custom dimensions are allowed", () => {
        const profile = defaultImageCapabilityConfig("liblib-image");
        profile.size = { ...profile.size, values: ["768x1024", "1024x576"], default: "768x1024" };
        expect(resolveIrregularScreenOutputSize({ width: 3803, height: 2139 }, profile)).toBe("1024x576");
    });

    test("chooses the configured default generation scale instead of the upload resolution", () => {
        const profile = defaultImageCapabilityConfig("liblib-image");
        profile.size = { ...profile.size, values: ["3840x2160", "1024x576", "2048x1152"], default: "1024x576" };
        expect(resolveIrregularScreenOutputSize({ width: 3840, height: 2160 }, profile)).toBe("1024x576");
        profile.size.default = "2048x1152";
        expect(resolveIrregularScreenOutputSize({ width: 3840, height: 2160 }, profile)).toBe("2048x1152");
    });

    test("uses a supported size with the least padding when the UV ratio has no preset", () => {
        const profile = defaultImageCapabilityConfig("liblib-image");
        profile.size = { ...profile.size, allowCustom: false, values: ["1024x1024", "768x1024", "1024x768", "7680x4320"], default: "1024x1024" };
        expect(resolveIrregularScreenOutputSize({ width: 1920, height: 1080 }, profile)).toBe("1024x768");
        expect(resolveIrregularScreenOutputSize({ width: 1080, height: 1920 }, profile)).toBe("768x1024");
        expect(irregularScreenContentRect({ width: 1920, height: 1080 }, { width: 1024, height: 768 })).toEqual({ x: 0, y: 96, width: 1024, height: 576 });
        profile.size.values = ["1024x1024", "1280x720"];
        profile.size.default = "1280x720";
        profile.size.allowCustom = true;
        expect(resolveIrregularScreenOutputSize({ width: 3000, height: 4000 }, profile)).toBe("960x1280");
        expect(irregularScreenContentRect({ width: 5983, height: 3368 }, { width: 1024, height: 576 })).toEqual({ x: 0, y: 0, width: 1023, height: 576 });
        expect(irregularScreenContentRect({ width: 720, height: 1280 }, { width: 1024, height: 1024 })).toEqual({ x: 224, y: 0, width: 576, height: 1024 });
    });

    test("rejects corrupt scene identities", () => {
        expect(isIrregularScreenScene({ kind: "irregular-screen", version: 1, nodeIds: { controlImage: "a", outputMask: "a", generation: "b" } })).toBe(false);
    });
});
