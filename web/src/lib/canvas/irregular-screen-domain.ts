import { createCanvasNode } from "@/lib/canvas/canvas-project-domain";
import { findAvailableGenerationGroupPosition } from "./canvas-generation-layout";
import { nanoid } from "nanoid";
import { generationSpecMetadata, validateGenerationSpec } from "@/lib/canvas/generation-contract";
import { GENERATION_CONTRACT_VERSION, type ControlNetParameters, type GenerationSpec, type ModelSelection, type ReferenceBinding } from "@/lib/canvas/generation-contract.generated";
import type { IrregularScreenMaskMode } from "@/lib/canvas/irregular-screen-mask";
import type { ScreenProjectWorkflow } from "@/lib/canvas/irregular-screen-workflow";
import type { ImageCapabilityConfig } from "@/lib/model-capabilities";
import { controlNetType } from "./controlnet-options";
import { nodeOutputMask } from "./controlnet";
import type { CanvasProject } from "@/stores/canvas/use-canvas-store";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData, type CanvasNodeMetadata, type Position } from "@/types/canvas";

export type ScreenOutputSizeMode = "auto" | "manual";
export const MAX_SCREEN_WORKING_DIMENSION = 4096;

export function screenVersionId(node: CanvasNodeData) {
    return node.metadata?.taskId || node.metadata?.screenVersionId;
}

export function isScreenGenerationNode(node: CanvasNodeData, scene?: IrregularScreenScene) {
    return !!(node.metadata?.screenVersionId || node.metadata?.screenVersionSnapshot || (scene && (node.id === scene.nodeIds.generation || nodeOutputMask(node)?.bindingId === "screen-output-mask")));
}

export function retainScreenResultBeforeReplace(node: CanvasNodeData): CanvasNodeData | undefined {
    if (node.metadata?.status !== "success" || (!node.metadata.assetId && !node.metadata.screenVersionId) || !node.metadata.storageKey || !screenVersionId(node)) return undefined;
    const { generationEffectKeys: _oldNodeEffects, ...metadata } = node.metadata;
    // Effect keys refer to the original node ID and would exclude the retained copy from canvas persistence.
    return { ...node, id: nanoid(), title: `${node.title} · 上次结果`, position: { x: node.position.x + node.width + 80, y: node.position.y }, metadata: { ...metadata, screenVersionId: screenVersionId(node) } };
}

export type IrregularScreenScene = {
    kind: "irregular-screen";
    version: 1;
    nodeIds: { controlImage: string; outputMask?: string; contentReference?: string; subjectReference?: string; generation: string };
    /** 停用参考时保留节点身份，恢复时沿用用户调整过的布局和连线。 */
    inactiveOutputMaskNodeId?: string;
    inactiveSubjectNodeId?: string;
    inactiveContentNodeId?: string;
    workflow?: ScreenProjectWorkflow;
    maskMode?: IrregularScreenMaskMode;
    sizeMode?: ScreenOutputSizeMode;
};

export type IrregularScreenImage = { storageKey: string; width: number; height: number; mimeType?: string; name?: string; bytes?: number; assetId?: string };
type ScreenDimensions = Pick<IrregularScreenImage, "width" | "height">;

export function screenContentReferenceError(reference: IrregularScreenImage, inpaint: boolean, working: ScreenDimensions | null, original?: ScreenDimensions | null) {
    if (inpaint) {
        const matches = (size?: ScreenDimensions | null) => size?.width === reference.width && size.height === reference.height;
        if (working && !matches(working) && !matches(original)) return "局部重绘的内容原图须与屏幕 UV 原稿或工作蒙版的像素尺寸一致";
    } else if (Math.max(reference.width, reference.height) > 4096 || (reference.bytes ?? 0) > 10 * 1024 * 1024) {
        return "整图改绘的底图宽高须在 4096 像素以内，且不得超过 10 MB；与 UV 原稿对齐的大图可用于局部重绘";
    }
    return "";
}
export type ScreenGenerationMode = "text2img" | "img2img";
export type IrregularScreenTemplateInput = {
    generationMode: ScreenGenerationMode;
    controlImage: IrregularScreenImage;
    outputMask?: IrregularScreenImage;
    contentReference?: IrregularScreenImage;
    subjectReference?: { image: IrregularScreenImage; parameters: ControlNetParameters };
    standardReferences?: true;
    standardSubject?: IrregularScreenImage;
    inpaint?: boolean;
    prompt: string;
    modelSelection?: ModelSelection;
    controlParameters?: ControlNetParameters;
    size: string;
    modelSize?: string;
    sizeMode?: ScreenOutputSizeMode;
    quality?: string;
    imageResolution?: string;
    providerOptions?: Record<string, Record<string, unknown>>;
    maskMode?: IrregularScreenMaskMode;
    existingProject?: Pick<CanvasProject, "nodes" | "connections" | "creationScene">;
};

export function usesStandardScreenReferences(spec: Pick<GenerationSpec, "referenceBindings">) {
    return spec.referenceBindings.some((binding) => binding.id === "screen-control" && binding.role === "reference");
}

export function irregularScreenGenerationMode(spec: Pick<GenerationSpec, "referenceBindings">): { generationMode: ScreenGenerationMode; inpaint: boolean } {
    const inpaint = spec.referenceBindings.some((binding) => binding.role === "mask");
    const standard = usesStandardScreenReferences(spec);
    const hasContent = spec.referenceBindings.some((binding) => binding.role === "reference" && (!standard || binding.id === "screen-content-reference"));
    return { generationMode: inpaint || hasContent ? "img2img" : "text2img", inpaint };
}

export function isIrregularScreenScene(value: unknown): value is IrregularScreenScene {
    if (!value || typeof value !== "object") return false;
    const scene = value as Partial<IrregularScreenScene>;
    if (scene.kind !== "irregular-screen" || scene.version !== 1 || !scene.nodeIds || typeof scene.nodeIds !== "object") return false;
    const ids = [
        scene.nodeIds.controlImage,
        scene.nodeIds.generation,
        ...[scene.nodeIds.outputMask, scene.nodeIds.contentReference, scene.nodeIds.subjectReference, scene.inactiveOutputMaskNodeId, scene.inactiveSubjectNodeId, scene.inactiveContentNodeId].filter((id) => id !== undefined),
    ];
    return ids.every((id) => typeof id === "string" && id.trim()) && new Set(ids).size === ids.length;
}

function validDimensions({ width, height }: { width: number; height: number }) {
    return Number.isSafeInteger(width) && Number.isSafeInteger(height) && width > 0 && height > 0;
}

export function parseIrregularScreenOutputSize(value: string) {
    const match = /^(\d+)[x×](\d+)$/i.exec(value.trim());
    if (!match) return undefined;
    const result = { width: Number(match[1]), height: Number(match[2]) };
    return validDimensions(result) ? result : undefined;
}

function similarRatio(a: { width: number; height: number }, b: { width: number; height: number }) {
    return Math.abs((a.width * b.height) / (b.width * a.height) - 1) <= 0.005;
}

/** Pixel bounds after fitting an entire screen into the model's working raster. */
export function irregularScreenContentRect(source: { width: number; height: number }, frame: { width: number; height: number }) {
    if (!validDimensions(source) || !validDimensions(frame)) throw new Error("屏幕及生成画幅须为有效像素尺寸");
    const scale = Math.min(frame.width / source.width, frame.height / source.height);
    const width = Math.max(1, Math.round(source.width * scale));
    const height = Math.max(1, Math.round(source.height * scale));
    return { x: Math.floor((frame.width - width) / 2), y: Math.floor((frame.height - height) / 2), width, height };
}

export function resolveIrregularScreenOutputSize(source: { width: number; height: number }, profile: ImageCapabilityConfig): string {
    if (!validDimensions(source)) throw new Error("屏幕图片尺寸无效");
    if (profile.size.parameter === "none") throw new Error("当前模型不能指定输出尺寸，请选择支持设置尺寸的结构控制模型");
    const candidates = profile.size.values.flatMap((size) => {
        const dimensions = parseIrregularScreenOutputSize(size);
        return dimensions && Math.max(dimensions.width, dimensions.height) <= MAX_SCREEN_WORKING_DIMENSION ? [{ ...dimensions, size }] : [];
    });
    // Upload resolution describes the screen coordinates, not the default generation budget.
    const preferred = parseIrregularScreenOutputSize(profile.size.default) || source;
    const preferredPixels = preferred.width * preferred.height;
    const scaleDistance = (frame: ScreenDimensions) => Math.abs(Math.log((frame.width * frame.height) / preferredPixels));
    const similar = candidates.filter((candidate) => similarRatio(source, candidate));
    similar.sort((a, b) => scaleDistance(a) - scaleDistance(b));
    const selected = similar[0];
    if (selected) return selected.size;
    if (profile.size.parameter === "size" && profile.size.allowCustom) {
        // Use the channel's normal generation scale even when the uploaded UV is a large master.
        const maxSide = Math.min(1536, Math.max(preferred.width, preferred.height), Math.max(source.width, source.height));
        const { width, height } = irregularScreenContentRect(source, { width: maxSide, height: maxSide });
        if (Math.min(width, height) >= 128) return `${width}x${height}`;
    }
    // A smaller log-ratio distance leaves less of the working frame as padding.
    const ratioDistance = (frame: ScreenDimensions) => Math.abs(Math.log((frame.width * source.height) / (frame.height * source.width)));
    const padded = candidates.sort((a, b) => ratioDistance(a) - ratioDistance(b) || scaleDistance(a) - scaleDistance(b))[0];
    if (padded) return padded.size;
    throw new Error("当前模型没有可用于异形屏的工作画幅，请选择其他模型");
}

function requireImage(image: IrregularScreenImage, label: string) {
    if (!image.storageKey.trim() || !validDimensions(image)) throw new Error(`${label}缺少已保存的图片或有效尺寸`);
}

function imageMetadata(image: IrregularScreenImage): CanvasNodeMetadata {
    return { storageKey: image.storageKey, assetId: image.assetId, content: undefined, previewContent: undefined, naturalWidth: image.width, naturalHeight: image.height, mimeType: image.mimeType || "image/png", bytes: image.bytes };
}

function imageNode(existing: CanvasNodeData | undefined, title: string, position: Position, image: IrregularScreenImage, occupied?: CanvasNodeData[]): CanvasNodeData {
    const base = existing || createCanvasNode(CanvasNodeType.Image, position);
    const scale = 320 / Math.max(image.width, image.height);
    const size = { width: image.width * scale, height: image.height * scale };
    return {
        ...base,
        ...size,
        position: !existing && occupied ? findAvailableGenerationGroupPosition(occupied, base.position, size) : base.position,
        title: existing?.title || title,
        updatedAt: new Date().toISOString(),
        metadata: { ...base.metadata, ...imageMetadata(image) },
    };
}

export function buildIrregularScreenTemplate(input: IrregularScreenTemplateInput): {
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
    creationScene: IrregularScreenScene;
    generationNodeId: string;
} {
    requireImage(input.controlImage, "结构原图");
    const outputMask = input.outputMask;
    if (outputMask) requireImage(outputMask, "输出蒙版");
    const contentReference = input.generationMode === "img2img" ? input.contentReference : undefined;
    const inpaint = input.generationMode === "img2img" && input.inpaint;
    const structure = input.standardReferences ? undefined : input.controlParameters;
    const controlUsesMask = structure && controlNetType(structure) === "inpaint";
    const subjectImage = input.standardReferences ? input.standardSubject : input.subjectReference?.image;
    if (input.generationMode === "img2img" && !contentReference) throw new Error("图生图需要先添加内容原图");
    if (inpaint && input.standardReferences) throw new Error("普通参考图模式不支持蒙版重绘");
    if ((inpaint || controlUsesMask) && !outputMask) throw new Error("蒙版重绘需要先添加输出蒙版");
    if (contentReference) requireImage(contentReference, "内容原图");
    if (subjectImage) requireImage(subjectImage, "主体参考图");
    if (inpaint && contentReference && outputMask) {
        if (contentReference.width !== outputMask.width || contentReference.height !== outputMask.height) throw new Error("蒙版重绘内容原图和屏幕蒙版必须使用完全相同的像素尺寸");
    }
    if (outputMask && (input.controlImage.width !== outputMask.width || input.controlImage.height !== outputMask.height)) throw new Error("结构原图和输出蒙版必须使用完全相同的像素尺寸与坐标");
    const output = parseIrregularScreenOutputSize(input.size);
    if (!output) throw new Error("请选择有效的输出尺寸");
    if (!input.standardReferences && !structure) throw new Error("请添加异形屏结构控制参数");
    if (structure && structure.resizeMode !== "stretch") throw new Error("异形屏结构控制必须使用一致的完整图片坐标");
    const existing = input.existingProject;
    const scene = isIrregularScreenScene(existing?.creationScene) ? existing.creationScene : undefined;
    const byId = new Map(existing?.nodes.map((node) => [node.id, node]));
    const owned = (id?: string) => {
        const node = id ? byId.get(id) : undefined;
        return node?.type === CanvasNodeType.Image ? node : undefined;
    };
    const control = imageNode(owned(scene?.nodeIds.controlImage), "屏幕结构原图", { x: 200, y: 200 }, input.controlImage);
    const occupied = existing?.nodes || [];
    const existingMask = owned(scene?.nodeIds.outputMask ?? scene?.inactiveOutputMaskNodeId);
    const mask = outputMask ? imageNode(existingMask, "屏幕输出蒙版", { x: 200, y: 620 }, outputMask, occupied) : undefined;
    const existingContent = owned(scene?.nodeIds.contentReference ?? scene?.inactiveContentNodeId);
    const reference = contentReference ? imageNode(existingContent, "内容原图", { x: 200, y: 1040 }, contentReference, occupied) : undefined;
    const existingSubject = owned(scene?.nodeIds.subjectReference ?? scene?.inactiveSubjectNodeId);
    const subject = subjectImage ? imageNode(existingSubject, "主体参考图", { x: 200, y: 1460 }, subjectImage, reference ? [...occupied, reference] : occupied) : undefined;
    const previousGeneration = owned(scene?.nodeIds.generation);
    const generation = previousGeneration || createCanvasNode(CanvasNodeType.Image, { x: 780, y: 360 });
    const referenceBindings: ReferenceBinding[] = [
        { id: "screen-control", nodeId: control.id, mediaType: "image", role: input.standardReferences ? "reference" : "control-image", order: 0, resolution: "latest" },
        ...(mask ? [{ id: "screen-output-mask", nodeId: mask.id, mediaType: "image" as const, role: "output-mask" as const, order: 1, resolution: "latest" as const }] : []),
        ...(reference ? [{ id: "screen-content-reference", nodeId: reference.id, mediaType: "image" as const, role: "reference" as const, order: input.standardReferences ? 3 : 2, resolution: "latest" as const }] : []),
        ...(inpaint && mask ? [{ id: "screen-inpaint-mask", nodeId: mask.id, mediaType: "image" as const, role: "mask" as const, order: 3, resolution: "latest" as const }] : []),
        ...(controlUsesMask && mask ? [{ id: "screen-control-mask", nodeId: mask.id, mediaType: "image" as const, role: "control-mask" as const, order: 4, resolution: "latest" as const }] : []),
    ];
    if (subject) referenceBindings.push({ id: "screen-subject", nodeId: subject.id, mediaType: "image", role: input.standardReferences ? "reference" : "control-image", order: input.standardReferences ? 2 : 5, resolution: "latest" });
    referenceBindings.sort((a, b) => a.order - b.order);
    const spec: GenerationSpec = validateGenerationSpec({
        version: GENERATION_CONTRACT_VERSION,
        mode: "image",
        prompt: input.prompt,
        modelSelection: input.modelSelection,
        options: {
            count: 1,
            size: input.modelSize ?? input.size,
            ...(input.quality ? { quality: input.quality } : {}),
            ...(input.imageResolution ? { imageResolution: input.imageResolution } : {}),
            ...(structure
                ? {
                      controlNet: [
                          { id: "screen-control-unit", imageBindingId: "screen-control", ...(controlUsesMask ? { maskBindingId: "screen-control-mask" } : {}), parameters: structure },
                          ...(input.subjectReference ? [{ id: "screen-subject-unit", imageBindingId: "screen-subject", parameters: input.subjectReference.parameters }] : []),
                      ],
                  }
                : {}),
            ...(mask ? { outputMask: { bindingId: "screen-output-mask", mode: "luminance", resizeMode: "stretch" } } : {}),
        },
        referenceBindings,
        textInputMode: "prompt-only",
    });
    const generationScale = 320 / Math.max(output.width, output.height);
    const generationNode: CanvasNodeData = {
        ...generation,
        ...(!previousGeneration ? { width: output.width * generationScale, height: output.height * generationScale } : {}),
        title: previousGeneration?.title || "异形屏画面",
        updatedAt: new Date().toISOString(),
        metadata: {
            ...generation.metadata,
            ...(input.providerOptions || input.standardReferences ? { providerOptions: input.providerOptions } : {}),
            structureControl: structure ? true : undefined,
            ...generationSpecMetadata(spec),
        },
    };
    const references = input.standardReferences ? [subject, reference] : [reference, subject];
    const sources = [control, ...[mask, ...references].filter((node): node is CanvasNodeData => Boolean(node))];
    const managed = [...sources, generationNode];
    const replacements = new Map(managed.map((node) => [node.id, node]));
    const nodes = (existing?.nodes || []).map((node) => replacements.get(node.id) || node);
    for (const node of managed) if (!byId.has(node.id)) nodes.push(node);
    const previousSourceIds = new Set(
        scene ? [scene.nodeIds.controlImage, scene.nodeIds.outputMask, scene.inactiveOutputMaskNodeId, scene.nodeIds.contentReference, scene.inactiveContentNodeId, scene.nodeIds.subjectReference, scene.inactiveSubjectNodeId] : [],
    );
    const connections = (existing?.connections || []).filter((connection) => !(connection.toNodeId === scene?.nodeIds.generation && previousSourceIds.has(connection.fromNodeId)));
    for (const source of sources) {
        const old = existing?.connections.find((connection) => connection.fromNodeId === source.id && connection.toNodeId === generationNode.id);
        connections.push(old || { id: `screen-${source.id}-${generationNode.id}`, fromNodeId: source.id, toNodeId: generationNode.id });
    }
    return {
        nodes,
        connections,
        creationScene: {
            kind: "irregular-screen",
            version: 1,
            nodeIds: { controlImage: control.id, ...(mask ? { outputMask: mask.id } : {}), ...(reference ? { contentReference: reference.id } : {}), ...(subject ? { subjectReference: subject.id } : {}), generation: generationNode.id },
            ...(!mask && existingMask ? { inactiveOutputMaskNodeId: existingMask.id } : {}),
            ...(!subject && existingSubject ? { inactiveSubjectNodeId: existingSubject.id } : {}),
            ...(!reference && existingContent ? { inactiveContentNodeId: existingContent.id } : {}),
            ...(scene?.workflow ? { workflow: scene.workflow } : {}),
            maskMode: input.maskMode,
            ...(input.sizeMode ? { sizeMode: input.sizeMode } : {}),
        },
        generationNodeId: generationNode.id,
    };
}
