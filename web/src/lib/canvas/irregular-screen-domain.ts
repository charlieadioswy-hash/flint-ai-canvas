import { createCanvasNode } from "@/lib/canvas/canvas-project-domain";
import { findAvailableGenerationGroupPosition } from "./canvas-generation-layout";
import { nanoid } from "nanoid";
import { generationSpecMetadata, validateGenerationSpec } from "@/lib/canvas/generation-contract";
import { GENERATION_CONTRACT_VERSION, type ControlNetParameters, type GenerationSpec, type ModelSelection, type ReferenceBinding } from "@/lib/canvas/generation-contract.generated";
import type { IrregularScreenMaskMode } from "@/lib/canvas/irregular-screen-mask";
import { screenRefinementVersions, type ScreenProjectWorkflow } from "@/lib/canvas/irregular-screen-workflow";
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

export function screenResultPosition(base: CanvasNodeData, nodes: CanvasNodeData[], size: Pick<CanvasNodeData, "width" | "height">) {
    return findAvailableGenerationGroupPosition(nodes, { x: base.position.x + base.width + 80, y: base.position.y }, size);
}

export function canRetainScreenResult(node: CanvasNodeData): node is CanvasNodeData & { metadata: CanvasNodeMetadata } {
    const metadata = node.metadata;
    return Boolean(metadata?.status === "success" && (metadata.assetId || metadata.screenVersionId) && metadata.storageKey && screenVersionId(node));
}

export function retainScreenResultBeforeReplace(node: CanvasNodeData, nodes: CanvasNodeData[], current = nodes.find((item) => item.id === node.id) || node): CanvasNodeData | undefined {
    if (!canRetainScreenResult(node)) return undefined;
    // 替换期间节点可能被拖动，按最新位置避让，归档图沿用原尺寸。
    const position = screenResultPosition({ ...current, width: Math.max(current.width, node.width) }, nodes, node);
    const { generationEffectKeys: _oldNodeEffects, ...metadata } = node.metadata;
    // Effect keys refer to the original node ID and would exclude the retained copy from canvas persistence.
    return { ...node, id: nanoid(), title: `${node.title} · 上次结果`, position, metadata: { ...metadata, screenVersionId: screenVersionId(node) } };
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

/** Generation mode retained for historical version metadata. */
export type ScreenGenerationMode = "text2img" | "img2img";
export type IrregularScreenTemplateInput = {
    controlImage: IrregularScreenImage;
    outputMask?: IrregularScreenImage;
    standardImageModel?: true;
    prompt: string;
    modelSelection?: ModelSelection;
    controlParameters?: ControlNetParameters;
    secondaryControlParameters?: ControlNetParameters;
    size: string;
    modelSize?: string;
    sizeMode?: ScreenOutputSizeMode;
    quality?: string;
    imageResolution?: string;
    providerOptions?: Record<string, Record<string, unknown>>;
    maskMode?: IrregularScreenMaskMode;
    existingProject?: Pick<CanvasProject, "nodes" | "connections" | "creationScene">;
};

/** Only the managed UV and display mask may be read for an irregular-screen request. */
export function screenTextGenerationSpec(spec: GenerationSpec, { controlImage, outputMask }: IrregularScreenScene["nodeIds"]): GenerationSpec {
    const referenceBindings = spec.referenceBindings.filter((binding) => {
        if (!binding.nodeId || binding.resourceId || binding.transientId || binding.mediaType !== "image") return false;
        if (binding.id === "screen-control") return binding.role === "control-image" && binding.nodeId === controlImage;
        if (binding.nodeId !== outputMask) return false;
        return (binding.id === "screen-output-mask" && binding.role === "output-mask") || (binding.id === "screen-control-mask" && binding.role === "control-mask");
    });
    const controlNet = (spec.options.controlNet || []).filter((unit) => unit.imageBindingId === "screen-control" && (!unit.maskBindingId || unit.maskBindingId === "screen-control-mask"));
    return { ...spec, referenceBindings, options: { ...spec.options, controlNet }, textInputMode: "prompt-only" };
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
    // 复用已登记的输入图时保留画布尺寸、位置和资产 ID。
    if (existing?.metadata?.screenInputRole && existing.metadata.storageKey === image.storageKey) return { ...existing };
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

export type ScreenSources = Partial<Record<NonNullable<CanvasNodeMetadata["screenInputRole"]>, IrregularScreenImage | null>>;
const screenSourceLabels = { line: "屏幕线稿", mask: "显示范围蒙版", subject: "主体参考", style: "风格参考" };

export function screenSourceNodes(nodes: CanvasNodeData[], sources: ScreenSources) {
    const added: CanvasNodeData[] = [];
    for (const role of Object.keys(sources) as (keyof ScreenSources)[]) {
        const image = sources[role];
        if (!image || nodes.some((node) => node.metadata?.screenInputRole === role && node.metadata.storageKey === image.storageKey)) continue;
        const index = Object.keys(screenSourceLabels).indexOf(role);
        const node = imageNode(undefined, screenSourceLabels[role], { x: 200, y: 200 + index * 420 }, image, [...nodes, ...added]);
        node.metadata = { ...node.metadata, screenInputRole: role };
        added.push(node);
    }
    return added;
}

// 使用版本里的素材身份，避免更换参考图后将历史成图连到新素材。
export function screenDisplayConnections(nodes: CanvasNodeData[], connections: CanvasConnection[], workflow?: ScreenProjectWorkflow) {
    const inputs = new Map<string, string>();
    const images = new Map<string, CanvasNodeData>();
    for (const node of nodes) {
        const { metadata } = node;
        if (!metadata?.storageKey) continue;
        if (metadata.screenInputRole) inputs.set(metadata.screenInputRole + ":" + metadata.storageKey, node.id);
        if (node.type === CanvasNodeType.Image && !images.has(metadata.storageKey)) images.set(metadata.storageKey, node);
    }
    if (!inputs.size && !workflow?.refinements && !workflow?.refinementHistory) return connections;
    const existing = new Set(connections.map((edge) => JSON.stringify([edge.fromNodeId, edge.toNodeId])));
    const projected: CanvasConnection[] = [];
    const connect = (from: string | undefined, to: string, label: string) => {
        if (!from || from === to) return;
        const pair = JSON.stringify([from, to]);
        if (existing.has(pair)) return;
        existing.add(pair);
        projected.push({ id: "screen-source-" + from + "-" + to, fromNodeId: from, toNodeId: to, screenSource: label });
    };
    const connectInputs = (to: string, sources: ScreenSources) => {
        for (const role of Object.keys(sources) as (keyof ScreenSources)[]) {
            const image = sources[role];
            if (image) connect(inputs.get(role + ":" + image.storageKey), to, screenSourceLabels[role]);
        }
    };
    for (const node of nodes) {
        const snapshot = node.metadata?.screenVersionSnapshot;
        if (!snapshot) continue;
        const draft = snapshot.draft;
        const sources: ScreenSources = {
            line: draft.maskSource === "standalone" ? undefined : draft.originalUV || draft.uv,
            mask: draft.mask,
            subject: draft.fields.useSubject ? draft.subjectOriginal || draft.subject : undefined,
        };
        if (snapshot.agentMessageCount !== undefined) connectInputs(node.id, { ...sources, style: draft.styleReference });
        const baseId = screenVersionId(node);
        if (!baseId || !workflow) continue;
        // 精修图是普通图片节点。按任务记录中的版本和资源定位，避免换图后继承旧连线。
        const versions = new Map([[baseId, node]]);
        for (const { id, sourceVersionId, source, run, round } of screenRefinementVersions(workflow, baseId)) {
            if (round.outcome !== "accepted" || !round.image) continue;
            const target = images.get(round.image.storageKey);
            if (!target) continue;
            const parent = versions.get(sourceVersionId);
            versions.set(id, target);
            if (parent?.metadata?.storageKey !== source.storageKey || parent === target) continue;
            connect(parent.id, target.id, "精修底图");
            if (run.referenceMode === "multi" || (run.agent && run.referenceMode !== "free")) connectInputs(target.id, sources);
        }
    }
    return projected.length ? [...connections, ...projected] : connections;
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
    const structure = input.controlParameters;
    const secondary = input.secondaryControlParameters;
    const controlUsesMask = structure && controlNetType(structure) === "inpaint";
    if (controlUsesMask && !outputMask) throw new Error("ControlNet Inpaint 需要输出蒙版");
    if (outputMask && (input.controlImage.width !== outputMask.width || input.controlImage.height !== outputMask.height)) throw new Error("结构原图和输出蒙版必须使用完全相同的像素尺寸与坐标");
    const output = parseIrregularScreenOutputSize(input.size);
    if (!output) throw new Error("请选择有效的输出尺寸");
    if (!input.standardImageModel && !structure) throw new Error("请添加异形屏结构控制参数");
    if ((structure && structure.resizeMode !== "stretch") || (secondary && secondary.resizeMode !== "stretch")) throw new Error("异形屏结构控制必须使用一致的完整图片坐标");
    const existing = input.existingProject;
    const scene = isIrregularScreenScene(existing?.creationScene) ? existing.creationScene : undefined;
    const byId = new Map(existing?.nodes.map((node) => [node.id, node]));
    const owned = (id?: string) => {
        const node = id ? byId.get(id) : undefined;
        return node?.type === CanvasNodeType.Image ? node : undefined;
    };
    const occupied = existing?.nodes || [];
    const source = (previous: CanvasNodeData | undefined, role: "line" | "mask", image: IrregularScreenImage) => {
        const matching = occupied.find((node) => node.metadata?.screenInputRole === role && node.metadata.storageKey === image.storageKey);
        if (matching) return matching;
        // 已被版本引用的原图保持不变，更换输入只改本次控制绑定。
        return previous?.metadata?.screenInputRole ? undefined : previous;
    };
    const control = imageNode(source(owned(scene?.nodeIds.controlImage), "line", input.controlImage), "屏幕结构原图", { x: 200, y: 200 }, input.controlImage, occupied);
    const existingMask = owned(scene?.nodeIds.outputMask ?? scene?.inactiveOutputMaskNodeId);
    const mask = outputMask ? imageNode(source(existingMask, "mask", outputMask), "屏幕输出蒙版", { x: 200, y: 620 }, outputMask, [...occupied, control]) : undefined;
    const existingContent = owned(scene?.nodeIds.contentReference ?? scene?.inactiveContentNodeId);
    const existingSubject = owned(scene?.nodeIds.subjectReference ?? scene?.inactiveSubjectNodeId);
    const previousGeneration = owned(scene?.nodeIds.generation);
    const generation = previousGeneration || createCanvasNode(CanvasNodeType.Image, { x: 780, y: 360 });
    const referenceBindings: ReferenceBinding[] = [
        ...(structure ? [{ id: "screen-control", nodeId: control.id, mediaType: "image" as const, role: "control-image" as const, order: 0, resolution: "latest" as const }] : []),
        ...(mask ? [{ id: "screen-output-mask", nodeId: mask.id, mediaType: "image" as const, role: "output-mask" as const, order: 1, resolution: "latest" as const }] : []),
        ...(controlUsesMask && mask ? [{ id: "screen-control-mask", nodeId: mask.id, mediaType: "image" as const, role: "control-mask" as const, order: 2, resolution: "latest" as const }] : []),
    ];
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
                          ...(secondary ? [{ id: "screen-canny-unit", imageBindingId: "screen-control", parameters: secondary }] : []),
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
            providerOptions: input.providerOptions,
            structureControl: structure ? true : undefined,
            ...generationSpecMetadata(spec),
        },
    };
    const sources = [...(structure ? [control] : []), ...(mask ? [mask] : [])];
    const managed = [control, ...(mask ? [mask] : []), generationNode];
    const replacements = new Map(managed.map((node) => [node.id, node]));
    const nodes = (existing?.nodes || []).map((node) => replacements.get(node.id) || node);
    for (const node of managed) if (!byId.has(node.id)) nodes.push(node);
    // 旧作品重新生成时断开旧参考图，保留其节点和历史图片。
    const oldBase = previousGeneration?.metadata?.generationSpec?.referenceBindings.find((binding) => binding.id === "screen-structure-base");
    const previousSourceIds = new Set(
        scene ? [scene.nodeIds.controlImage, scene.nodeIds.outputMask, scene.inactiveOutputMaskNodeId, scene.nodeIds.contentReference, scene.inactiveContentNodeId, scene.nodeIds.subjectReference, scene.inactiveSubjectNodeId, oldBase?.nodeId] : [],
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
            nodeIds: { controlImage: control.id, ...(mask ? { outputMask: mask.id } : {}), generation: generationNode.id },
            ...(!mask && existingMask ? { inactiveOutputMaskNodeId: existingMask.id } : {}),
            ...(existingSubject ? { inactiveSubjectNodeId: existingSubject.id } : {}),
            ...(existingContent ? { inactiveContentNodeId: existingContent.id } : {}),
            ...(scene?.workflow ? { workflow: scene.workflow } : {}),
            maskMode: input.maskMode,
            ...(input.sizeMode ? { sizeMode: input.sizeMode } : {}),
        },
        generationNodeId: generationNode.id,
    };
}
