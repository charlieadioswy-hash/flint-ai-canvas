import { describe, expect, test } from "bun:test";
import { defaultControlNetBinding } from "../src/lib/canvas/controlnet";
import { buildNodeGenerationContext } from "../src/components/canvas/canvas-node-generation";
import { resolveCanvasControlNetInputs } from "../src/lib/canvas/controlnet";
import { switchControlNetPreprocessor } from "../src/lib/canvas/controlnet-options";
import { readNodeGenerationSpec } from "../src/lib/canvas/generation-contract";
import {
    buildIrregularScreenTemplate,
    irregularScreenContentRect,
    irregularScreenGenerationMode,
    isIrregularScreenScene,
    resolveIrregularScreenOutputSize,
    screenContentReferenceError,
    type IrregularScreenTemplateInput,
} from "../src/lib/canvas/irregular-screen-domain";
import { defaultImageCapabilityConfig } from "../src/lib/model-capabilities";
import { CanvasNodeType, type CanvasNodeData } from "../src/types/canvas";

function input() {
    return {
        generationMode: "text2img",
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
    test("accepts aligned inpaint masters and older working images, retaining whole-image repaint limits", () => {
        const original = { width: 5983, height: 3368, storageKey: "resource:master" };
        const working = { width: 1930, height: 1087, storageKey: "resource:working" };
        expect(screenContentReferenceError(original, true, working, original)).toBe("");
        expect(screenContentReferenceError(working, true, working)).toBe("");
        expect(screenContentReferenceError({ ...working, height: 1086 }, true, working, original)).toContain("像素尺寸一致");
        expect(screenContentReferenceError(original, false, working, original)).toContain("4096");
        expect(screenContentReferenceError({ ...working, bytes: 10 * 1024 * 1024 + 1 }, false, working)).toContain("10 MB");
        expect(screenContentReferenceError({ ...working, width: 800, height: 1200 }, false, working)).toBe("");
    });
    test("ControlNet Inpaint binds its own region without enabling local repaint", () => {
        const controlParameters = switchControlNetPreprocessor(input().controlParameters, "inpaint_only");
        const template = buildIrregularScreenTemplate({ ...input(), controlParameters });
        const spec = readNodeGenerationSpec(template.nodes.find((node) => node.id === template.generationNodeId)!)!;
        expect(spec.referenceBindings.find((binding) => binding.role === "control-mask")).toMatchObject({ id: "screen-control-mask", nodeId: template.creationScene.nodeIds.outputMask });
        expect(spec.options.controlNet?.[0].maskBindingId).toBe("screen-control-mask");
        expect(spec.options.outputMask?.bindingId).toBe("screen-output-mask");
        expect(spec.referenceBindings.some((binding) => binding.role === "mask")).toBe(false);
        expect(() => buildIrregularScreenTemplate({ ...input(), outputMask: undefined, controlParameters })).toThrow("添加输出蒙版");
    });
    test("persists independent image resolution without changing ordinary quality", () => {
        const template = buildIrregularScreenTemplate({ ...input(), imageResolution: "4k", quality: "auto" });
        const generator = template.nodes.find((node) => node.id === template.generationNodeId)!;
        const spec = readNodeGenerationSpec(generator)!;
        expect(spec.options.imageResolution).toBe("4k");
        expect(spec.options.quality).toBe("auto");
        expect(generator.metadata?.imageResolution).toBe("4k");
    });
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

    test("image-to-image binds its required original as ordinary reference rather than structural control", () => {
        const providerOptions = { "liblib-image": { steps: 20 } };
        const template = buildIrregularScreenTemplate({ ...input(), generationMode: "img2img", contentReference: { storageKey: "resource:reference", width: 800, height: 1200 }, providerOptions });
        expect(template.nodes).toHaveLength(4);
        const generator = template.nodes.find((node) => node.id === template.generationNodeId)!;
        const spec = readNodeGenerationSpec(generator)!;
        expect(spec.referenceBindings.find((binding) => binding.nodeId === template.creationScene.nodeIds.contentReference)?.role).toBe("reference");
        expect(generator.metadata?.providerOptions).toEqual(providerOptions);
    });

    test("switches a screen to ordinary UV and subject references without carrying over ControlNet", () => {
        const first = buildIrregularScreenTemplate({
            ...input(),
            subjectReference: { image: { storageKey: "resource:subject", width: 600, height: 800 }, parameters: input().controlParameters },
            providerOptions: { "liblib-image": { steps: 20 } },
        });
        const result = buildIrregularScreenTemplate({
            ...input(),
            standardReferences: true,
            standardSubject: { storageKey: "resource:subject", width: 600, height: 800 },
            controlParameters: undefined,
            modelSize: "16:9",
            existingProject: first,
        });
        expect(result.creationScene.nodeIds).toEqual(first.creationScene.nodeIds);
        const generator = result.nodes.find((node) => node.id === result.generationNodeId)!;
        const spec = readNodeGenerationSpec(generator)!;
        expect(spec.options.size).toBe("16:9");
        expect(spec.options.controlNet).toBeUndefined();
        expect(generator.metadata?.structureControl).toBeUndefined();
        expect(generator.metadata?.providerOptions).toBeUndefined();
        expect(irregularScreenGenerationMode(spec)).toEqual({ generationMode: "text2img", inpaint: false });
        expect(buildNodeGenerationContext(result.generationNodeId, result.nodes, result.connections, spec.prompt, [], true).referenceImages.map((image) => image.storageKey)).toEqual(["resource:control", "resource:subject"]);
        expect(resolveCanvasControlNetInputs(generator, result.nodes)).toMatchObject({ controlNet: [], outputMask: { image: { storageKey: "resource:mask" } } });
    });

    test("persists inpainting as a separate mask binding while reusing the screen mask node", () => {
        const contentReference = { storageKey: "resource:reference", width: 1600, height: 900 };
        const first = buildIrregularScreenTemplate({ ...input(), generationMode: "img2img", contentReference, inpaint: true });
        expect(first.nodes).toHaveLength(4);
        expect(first.connections).toHaveLength(3);
        expect(first.creationScene.version).toBe(1);
        const saved = JSON.parse(JSON.stringify(first));
        const generator = saved.nodes.find((node: CanvasNodeData) => node.id === first.generationNodeId)!;
        const spec = readNodeGenerationSpec(generator)!;
        expect(spec.referenceBindings.find((binding) => binding.role === "mask")).toMatchObject({ id: "screen-inpaint-mask", nodeId: first.creationScene.nodeIds.outputMask });
        expect(spec.referenceBindings.find((binding) => binding.role === "output-mask")?.nodeId).toBe(first.creationScene.nodeIds.outputMask);
        expect(spec.options.outputMask?.bindingId).toBe("screen-output-mask");
        expect(irregularScreenGenerationMode(spec)).toEqual({ generationMode: "img2img", inpaint: true });

        const disabled = buildIrregularScreenTemplate({ ...input(), generationMode: "img2img", contentReference, inpaint: false, existingProject: saved });
        const next = readNodeGenerationSpec(disabled.nodes.find((node) => node.id === disabled.generationNodeId)!)!;
        expect(next.referenceBindings.some((binding) => binding.role === "mask")).toBe(false);
        expect(next.referenceBindings.find((binding) => binding.role === "output-mask")?.nodeId).toBe(first.creationScene.nodeIds.outputMask);
        expect(disabled.creationScene.nodeIds).toEqual(first.creationScene.nodeIds);
        expect(irregularScreenGenerationMode(next)).toEqual({ generationMode: "img2img", inpaint: false });

        const text = buildIrregularScreenTemplate({ ...input(), generationMode: "text2img", contentReference, inpaint: true, existingProject: saved });
        const textGenerator = text.nodes.find((node) => node.id === text.generationNodeId)!;
        const textSpec = readNodeGenerationSpec(textGenerator)!;
        expect(irregularScreenGenerationMode(textSpec)).toEqual({ generationMode: "text2img", inpaint: false });
        expect(text.creationScene.nodeIds.contentReference).toBeUndefined();
        expect(textSpec.referenceBindings.map((binding) => binding.role)).toEqual(["control-image", "output-mask"]);
        expect(buildNodeGenerationContext(text.generationNodeId, text.nodes, text.connections, textSpec.prompt, [], true).referenceImages).toEqual([]);
        expect(resolveCanvasControlNetInputs(textGenerator, text.nodes).mask).toBeUndefined();
    });

    test("requires a matching original image only when inpainting is enabled", () => {
        expect(() => buildIrregularScreenTemplate({ ...input(), generationMode: "img2img" })).toThrow("内容原图");
        expect(() => buildIrregularScreenTemplate({ ...input(), generationMode: "img2img", inpaint: true })).toThrow("内容原图");
        expect(() => buildIrregularScreenTemplate({ ...input(), generationMode: "img2img", inpaint: true, contentReference: { storageKey: "resource:reference", width: 800, height: 450 } })).toThrow("相同的像素尺寸");
        expect(() => buildIrregularScreenTemplate({ ...input(), generationMode: "img2img", inpaint: true, outputMask: undefined, contentReference: input().controlImage })).toThrow("添加输出蒙版");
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

    test("toggling joint reference reuses the positioned subject node and its other canvas connections", () => {
        const subjectReference = { image: { storageKey: "resource:subject", width: 640, height: 960 }, parameters: defaultControlNetBinding("subject").parameters };
        const first = buildIrregularScreenTemplate({ ...input(), subjectReference });
        const subjectId = first.creationScene.nodeIds.subjectReference!;
        const placement = { title: "展厅主体", position: { x: -90, y: 340 } };
        const otherEdge = { id: "manual", fromNodeId: subjectId, toNodeId: first.creationScene.nodeIds.outputMask! };
        let project = { ...first, nodes: first.nodes.map((node) => (node.id === subjectId ? { ...node, ...placement } : node)), connections: [...first.connections, otherEdge] };
        for (let i = 0; i < 2; i++) {
            const disabled = buildIrregularScreenTemplate({ ...input(), existingProject: project });
            expect(isIrregularScreenScene(disabled.creationScene)).toBe(true);
            expect(disabled.creationScene.nodeIds.subjectReference).toBeUndefined();
            expect(disabled.nodes).toHaveLength(4);
            expect(disabled.connections.filter((edge) => edge.fromNodeId === subjectId)).toEqual([otherEdge]);
            project = buildIrregularScreenTemplate({ ...input(), subjectReference, existingProject: JSON.parse(JSON.stringify(disabled)) });
            expect(project.creationScene.nodeIds.subjectReference).toBe(subjectId);
            expect(project.nodes).toHaveLength(4);
            expect(project.nodes.find((node) => node.id === subjectId)).toMatchObject(placement);
            expect(project.connections).toContainEqual(otherEdge);
            expect(project.connections.filter((edge) => edge.fromNodeId === subjectId && edge.toNodeId === project.generationNodeId)).toHaveLength(1);
            const spec = readNodeGenerationSpec(project.nodes.find((node) => node.id === project.generationNodeId)!);
            expect(spec?.referenceBindings.filter((binding) => binding.nodeId === subjectId)).toHaveLength(1);
        }
        const disabled = buildIrregularScreenTemplate({ ...input(), existingProject: project });
        const deletedSubject = { ...disabled, nodes: disabled.nodes.filter((node) => node.id !== subjectId), connections: disabled.connections.filter((edge) => edge.fromNodeId !== subjectId) };
        const rebuilt = buildIrregularScreenTemplate({ ...input(), subjectReference, existingProject: deletedSubject });
        expect(rebuilt.creationScene.nodeIds.subjectReference).not.toBe(subjectId);
        expect(rebuilt.nodes).toHaveLength(4);
    });

    test("adding content beside a joint reference avoids occupied slots and reuses it across mode switches", () => {
        const subjectReference = { image: { storageKey: "resource:subject", width: 640, height: 960 }, parameters: defaultControlNetBinding("subject").parameters };
        const textInput = { ...input(), subjectReference };
        const imgInput = { ...textInput, generationMode: "img2img" as const, contentReference: { storageKey: "resource:content", width: 800, height: 450 } };
        const first = buildIrregularScreenTemplate(textInput);
        const subjectId = first.creationScene.nodeIds.subjectReference!;
        const defaultPosition = first.nodes.find((node) => node.id === subjectId)!.position;
        // Older projects placed a subject without a content reference in the current content slot.
        for (const position of [defaultPosition, { x: 200, y: 1040 }]) {
            const existing = { ...first, nodes: first.nodes.map((node) => (node.id === subjectId ? { ...node, position } : node)) };
            const next = buildIrregularScreenTemplate({ ...imgInput, existingProject: existing });
            const contentId = next.creationScene.nodeIds.contentReference!;
            const content = next.nodes.find((node) => node.id === contentId)!;
            const subject = next.nodes.find((node) => node.id === subjectId)!;
            expect(subject.position).toEqual(position);
            expect(
                content.position.x + content.width <= subject.position.x || subject.position.x + subject.width <= content.position.x || content.position.y + content.height <= subject.position.y || subject.position.y + subject.height <= content.position.y,
            ).toBe(true);
            const manualPosition = { x: 950, y: 1500 };
            const otherEdge = { id: "content-manual", fromNodeId: contentId, toNodeId: subjectId };
            const edited = { ...next, nodes: next.nodes.map((node) => (node.id === contentId ? { ...node, position: manualPosition } : node)), connections: [...next.connections, otherEdge] };
            const disabled = buildIrregularScreenTemplate({ ...textInput, existingProject: edited });
            expect(disabled.creationScene.nodeIds.contentReference).toBeUndefined();
            expect(disabled.creationScene.inactiveContentNodeId).toBe(contentId);
            expect(disabled.connections.filter((edge) => edge.fromNodeId === contentId)).toEqual([otherEdge]);
            const restored = buildIrregularScreenTemplate({ ...imgInput, existingProject: JSON.parse(JSON.stringify(disabled)) });
            expect(restored.nodes).toHaveLength(next.nodes.length);
            expect(restored.creationScene.nodeIds.contentReference).toBe(contentId);
            expect(restored.nodes.find((node) => node.id === contentId)?.position).toEqual(manualPosition);
            expect(restored.connections).toContainEqual(otherEdge);
            expect(restored.connections.filter((edge) => edge.fromNodeId === contentId && edge.toNodeId === restored.generationNodeId)).toHaveLength(1);
            const deleted = { ...disabled, nodes: disabled.nodes.filter((node) => node.id !== contentId), connections: disabled.connections.filter((edge) => edge.fromNodeId !== contentId) };
            const rebuilt = buildIrregularScreenTemplate({ ...imgInput, existingProject: deleted });
            expect(rebuilt.creationScene.nodeIds.contentReference).not.toBe(contentId);
            expect(rebuilt.nodes).toHaveLength(next.nodes.length);
        }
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
