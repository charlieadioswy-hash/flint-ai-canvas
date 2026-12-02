import { canonicalize } from "json-canonicalize";
import { nanoid } from "nanoid";
import type { SetStateAction } from "react";
import { buildNodeGenerationContext } from "@/components/canvas/canvas-node-generation";
import {
    buildIrregularScreenTemplate,
    irregularScreenContentRect,
    isIrregularScreenScene,
    MAX_SCREEN_WORKING_DIMENSION,
    parseIrregularScreenOutputSize,
    retainScreenResultBeforeReplace,
    screenContentReferenceError,
    usesStandardScreenReferences,
    type IrregularScreenImage,
    type IrregularScreenTemplateInput,
} from "@/lib/canvas/irregular-screen-domain";
import type { ScreenVersionSnapshot } from "@/lib/canvas/irregular-screen-workflow";
import { analyzeScreenUVGeometry, type ScreenUVGeometry } from "@/lib/canvas/irregular-screen-geometry";
import { controlImageReference, resolveCanvasControlNetInputs } from "@/lib/canvas/controlnet";
import { readNodeGenerationSpec } from "@/lib/canvas/generation-contract";
import { generationTaskMetadata } from "@/lib/canvas/canvas-project-generation";
import { applyGenerationTaskResultToNodes, generationTaskOutputsApplied, shouldRecoverCanvasMediaAsset } from "@/lib/canvas/canvas-generation-task-sync";
import { commitCanvasGenerationResult } from "@/lib/canvas/canvas-generation-result";
import { getActiveUserScope } from "@/lib/user-scope";
import { useCanvasStore, type CanvasProject } from "@/stores/canvas/use-canvas-store";
import { useAssetStore } from "@/stores/use-asset-store";
import type { AiConfig } from "@/stores/use-config-store";
import { submitBackendGenerationTask } from "@/services/api/generation-task";
import { createGenerationTask, listGenerationTasks, waitForGenerationTask, type GenerationTask } from "@/services/api/task-center";
import { ApiError } from "@/services/api/request";
import { resetGenerationTaskMetadata } from "@/lib/canvas/canvas-task-state";
import { ensureCanvasNodeAsset, consumeGenerationTaskNode, projectGenerationTaskResult } from "@/services/project-asset-sync";
import { applyCanvasGenerationTaskNodeEffect } from "@/services/canvas-generation-consumer";
import { attachNodeEffectKey } from "@/services/generation-task-materializer";
import { saveRemoteUserDataNow } from "@/services/user-data-sync";
import { getImageBlob } from "@/services/image-storage";
import { drawFramedScreenUV, type ScreenImage } from "@/services/irregular-screen-media";
import { resourceStorageKey, uploadResourceFile } from "@/services/api/resources";
import type { CanvasNodeData } from "@/types/canvas";

function assertScope(scope: string, signal?: AbortSignal) {
    if (signal?.aborted || scope !== getActiveUserScope()) throw new DOMException("Aborted", "AbortError");
}

type FrameLayout = ReturnType<typeof screenFrameLayout>;
type FrameRole = "uv" | "mask" | "image";
export type ScreenWorkingStructure = { layout: FrameLayout; controlBlob?: Blob; maskBlob?: Blob; geometry: ScreenUVGeometry };
type ScreenCanvasInput = Omit<IrregularScreenTemplateInput, "existingProject"> & {
    fitScreenToFrame?: boolean;
    originalUVSize?: Pick<IrregularScreenImage, "width" | "height">;
    workingStructure?: ScreenWorkingStructure;
};

function screenFrameLayout(uv: IrregularScreenImage, size: string) {
    const frame = parseIrregularScreenOutputSize(size);
    if (!frame || Math.max(frame.width, frame.height) > MAX_SCREEN_WORKING_DIMENSION) throw new Error(`生成工作图的宽高须在 1 至 ${MAX_SCREEN_WORKING_DIMENSION} 像素之间`);
    const needsPadding = frame.width * uv.height !== frame.height * uv.width;
    // The provider can scale equal-aspect controls directly to its output size.
    const { width, height } = needsPadding ? frame : uv;
    return { width, height, needsPadding, rect: irregularScreenContentRect(uv, { width, height }) };
}

async function screenWorkingBlob(source: IrregularScreenImage & { blob?: Blob }, signal?: AbortSignal) {
    const blob = source.blob || (await getImageBlob(source.storageKey));
    signal?.throwIfAborted();
    if (!blob) throw new Error("工作图资源不可用，请重新上传");
    return blob;
}

async function renderScreenWorkingImage(blob: Blob, role: FrameRole, { width, height, rect, needsPadding }: FrameLayout, signal?: AbortSignal) {
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    try {
        signal?.throwIfAborted();
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("浏览器无法对齐工作图");
        ctx.imageSmoothingEnabled = role !== "mask";
        if (role === "uv") drawFramedScreenUV(ctx, bitmap, rect);
        else ctx.drawImage(bitmap, rect.x, rect.y, rect.width, rect.height);
        if (needsPadding) {
            ctx.globalCompositeOperation = "destination-over";
            ctx.fillStyle = "#000";
            ctx.fillRect(0, 0, width, height);
        }
    } finally {
        bitmap.close();
    }
    const result = await new Promise<Blob>((resolve, reject) => canvas.toBlob((value) => (value ? resolve(value) : reject(new Error("无法保存工作图"))), "image/png"));
    signal?.throwIfAborted();
    if (result.size > 10 * 1024 * 1024) throw new Error("补边后的控制图超过 10 MB，请使用较小的生成尺寸");
    return result;
}

export async function prepareScreenWorkingStructure(uv: ScreenImage, mask: ScreenImage | null, size: string, kind: "uv" | "mask", signal: AbortSignal): Promise<ScreenWorkingStructure> {
    const layout = screenFrameLayout(uv, size);
    if (mask && (mask.width !== uv.width || mask.height !== uv.height)) throw new Error("结构原图和输出蒙版必须使用完全相同的像素尺寸与坐标");
    const prepare = async (source: ScreenImage, role: FrameRole) => {
        const blob = await screenWorkingBlob(source, signal);
        return layout.needsPadding ? renderScreenWorkingImage(blob, role, layout, signal) : blob;
    };
    const [control, display] = await Promise.all([prepare(uv, "uv"), mask ? prepare(mask, "mask") : undefined]);
    const geometry = await analyzeScreenUVGeometry(control, display, signal, kind);
    return { layout, geometry, controlBlob: layout.needsPadding ? control : undefined, maskBlob: layout.needsPadding ? display : undefined };
}

async function uploadScreenWorkingImage(source: IrregularScreenImage, result: Blob, role: FrameRole, { width, height, rect }: FrameLayout, scope: string, signal?: AbortSignal) {
    assertScope(scope, signal);
    const fileName = (source.name?.replace(/\.[^.]+$/, "") || "异形屏") + "-工作图.png";
    const resource = await uploadResourceFile(result, "image", {
        width,
        height,
        fileName,
        expectedUserId: scope,
        signal,
        idempotencyKey: `screen-fit-v2-${source.storageKey}-${role}-${width}x${height}-${rect.width}x${rect.height}`,
    });
    assertScope(scope, signal);
    return { storageKey: resourceStorageKey(resource.id), width, height, name: fileName, mimeType: "image/png", bytes: resource.size };
}

export async function persistScreenWorkingControl(source: ScreenImage, working: ScreenWorkingStructure, signal: AbortSignal): Promise<ScreenImage> {
    if (!working.controlBlob) return source;
    return { ...(await uploadScreenWorkingImage(source, working.controlBlob, "uv", working.layout, getActiveUserScope(), signal)), url: "" };
}

async function frameScreenInputs(input: ScreenCanvasInput, scope: string, signal?: AbortSignal): Promise<ScreenCanvasInput> {
    const uv = input.controlImage;
    const region = input.outputMask;
    const base = input.generationMode === "img2img" && input.inpaint ? input.contentReference : undefined;
    const { workingStructure } = input;
    const layout = workingStructure?.layout || screenFrameLayout(uv, input.size);
    if (region && (region.width !== uv.width || region.height !== uv.height)) throw new Error("结构原图和输出蒙版必须使用完全相同的像素尺寸与坐标");
    if (input.generationMode === "img2img" && input.contentReference) {
        const issue = screenContentReferenceError(input.contentReference, !!base, uv, input.originalUVSize);
        if (issue) throw new Error(issue);
    }
    const { width, height, needsPadding } = layout;
    async function frameImage(source: IrregularScreenImage, role: FrameRole, prepared?: Blob): Promise<IrregularScreenImage> {
        assertScope(scope, signal);
        const result = prepared || (await renderScreenWorkingImage(await screenWorkingBlob(source, signal), role, layout, signal));
        return uploadScreenWorkingImage(source, result, role, layout, scope, signal);
    }
    const controlImage = needsPadding ? await frameImage(uv, "uv", workingStructure?.controlBlob) : uv;
    const outputMask = needsPadding && region ? await frameImage(region, "mask", workingStructure?.maskBlob) : region;
    const resizeBase = base && (needsPadding || base.width !== width || base.height !== height || (base.bytes ?? 0) > 10 * 1024 * 1024);
    const contentReference = resizeBase ? await frameImage(base, "image") : input.contentReference;
    return { ...input, controlImage, outputMask, contentReference };
}

export async function saveScreenCanvas(id: string, input: ScreenCanvasInput, signal?: AbortSignal) {
    const scope = getActiveUserScope();
    const existing = useCanvasStore.getState().openProject(id);
    if (!existing) throw new Error("画布不存在，请重新打开");
    assertScope(scope, signal);
    const prepared = input.fitScreenToFrame ? await frameScreenInputs(input, scope, signal) : input;
    assertScope(scope, signal);
    const template = buildIrregularScreenTemplate({ ...prepared, existingProject: existing });
    const sources = Object.values(template.creationScene.nodeIds).filter((nodeId) => nodeId !== template.generationNodeId);
    // 素材先完成服务端登记，再把引用写入画布；避免仅有 resource 的节点保存失败。
    for (const nodeId of sources) {
        const node = template.nodes.find((item) => item.id === nodeId)!;
        const asset = await ensureCanvasNodeAsset({ canvasId: id, node, source: "canvas-upload", signal });
        assertScope(scope, signal);
        node.metadata = { ...node.metadata, assetId: asset.assetId };
    }
    const current = useCanvasStore.getState().openProject(id);
    if (!current || (current !== existing && (JSON.stringify(current.nodes) !== JSON.stringify(existing.nodes) || JSON.stringify(current.connections) !== JSON.stringify(existing.connections)))) throw new Error("画布已在其他位置更新，请重新打开后继续");
    if (isIrregularScreenScene(current.creationScene)) template.creationScene.workflow = current.creationScene.workflow;
    useCanvasStore.getState().updateProject(id, { nodes: template.nodes, connections: template.connections, creationScene: template.creationScene });
    const saved = useCanvasStore.getState().openProject(id)!;
    await saveRemoteUserDataNow(id);
    assertScope(scope, signal);
    return saved;
}

function screenGenerationInputs(project: CanvasProject) {
    if (!isIrregularScreenScene(project.creationScene)) throw new Error("画布不是异形屏场景");
    const nodeIds = project.creationScene.nodeIds;
    const nodeId = nodeIds.generation;
    const node = project.nodes.find((item) => item.id === nodeId);
    if (!node) throw new Error("生成节点已移除，请在画布中恢复");
    const spec = readNodeGenerationSpec(node);
    if (!spec?.prompt.trim()) throw new Error("请输入画面描述");
    const context = buildNodeGenerationContext(nodeId, project.nodes, project.connections, spec.prompt, useAssetStore.getState().assets, true);
    const expectedReferences = [...(usesStandardScreenReferences(spec) ? [nodeIds.controlImage, nodeIds.subjectReference] : []), nodeIds.contentReference].filter(Boolean);
    if (context.referenceImages.length !== expectedReferences.length || context.referenceImages.some((image, index) => image.id !== expectedReferences[index])) {
        throw new Error("画布的参考图或顺序已更改，请在完整画布生成，或恢复异形屏参考图连线");
    }
    const controls = resolveCanvasControlNetInputs(node, project.nodes);
    let referenceImages = context.referenceImages;
    if (controls.mask) {
        const sourceNode = project.nodes.find((item) => item.id === referenceImages[0]?.id);
        const source = sourceNode ? controlImageReference(sourceNode) : null;
        if (!source) throw new Error("蒙版重绘需要先添加内容原图");
        if (source.width !== controls.mask.width || source.height !== controls.mask.height) throw new Error("蒙版重绘内容原图和屏幕蒙版必须使用完全相同的像素尺寸");
        referenceImages = [{ ...referenceImages[0], width: source.width, height: source.height }];
    }
    return { nodeId, spec, prompt: context.prompt, referenceImages, controls, providerOptions: node.metadata?.providerOptions };
}

export async function submitScreenGeneration(project: CanvasProject, config: AiConfig, signal?: AbortSignal, snapshot?: ScreenVersionSnapshot) {
    const scope = getActiveUserScope();
    const inputs = screenGenerationInputs(project);
    const { nodeId, spec, prompt, referenceImages, controls, providerOptions } = inputs;
    const conflict = "画布生成配置已在其他位置更新，请核对后重新提交";
    const currentInputs = () => {
        const current = useCanvasStore.getState().openProject(project.id);
        if (!current || (current !== project && canonicalize(screenGenerationInputs(current)) !== canonicalize(inputs))) throw new Error(conflict);
        return current;
    };
    const current = currentInputs();
    const node = current.nodes.find((item) => item.id === nodeId)!;
    if (node.metadata?.status === "loading") throw new Error("当前任务尚未完成，请等待结果");
    if (node.metadata?.taskStage === "submission_unconfirmed") throw new Error("上次提交状态尚未确认，请重新打开此场景读取原任务，勿重复提交");
    const operationId = nanoid();
    const oldResult = retainScreenResultBeforeReplace(node);
    const pending: CanvasNodeData = {
        ...node,
        metadata: {
            ...node.metadata,
            screenVersionId: undefined,
            screenVersionSnapshot: snapshot && structuredClone({ ...snapshot, ...(usesStandardScreenReferences(spec) ? { standardReferences: true } : {}), controls: spec.options.controlNet }),
            status: "loading",
            errorDetails: undefined,
            taskId: undefined,
            taskClientOperationId: operationId,
            taskStatus: "queued",
            taskStage: "submission_unconfirmed",
        },
    };
    useCanvasStore.getState().updateProject(project.id, { nodes: [...current.nodes.map((item) => (item.id === nodeId ? pending : item)), ...(oldResult ? [oldResult] : [])] });
    let dispatched = false;
    let accepted = false;
    try {
        await saveRemoteUserDataNow(project.id);
        assertScope(scope, signal);
        const task = await submitBackendGenerationTask(
            {
                projectId: project.id,
                mode: "image",
                prompt,
                config,
                referenceImages,
                ...controls,
                controlNet: controls.controlNet.length ? controls.controlNet : undefined,
                clientOperationId: operationId,
                signal,
                metadata: { nodeId, source: "irregular-screen", providerOptions },
            },
            {
                createId: nanoid,
                waitTask: waitForGenerationTask,
                createTask: (input) => {
                    assertScope(scope, signal);
                    if (currentInputs().nodes.find((item) => item.id === nodeId)?.metadata?.taskClientOperationId !== operationId) throw new Error(conflict);
                    dispatched = true;
                    return createGenerationTask(input);
                },
            },
        );
        accepted = true;
        assertScope(scope, signal);
        bindScreenTask(project.id, nodeId, task);
        await saveRemoteUserDataNow(project.id);
        return task;
    } catch (error) {
        // A local preparation error or an explicit rejection has no upstream task.
        // Ambiguous transport failures keep the operation identity for discovery.
        const rejected = error instanceof ApiError && [400, 401, 403, 404, 422, 429].includes(error.status || 0);
        if (!accepted && (!dispatched || rejected) && scope === getActiveUserScope()) {
            const current = useCanvasStore.getState().openProject(project.id);
            // 失败仅重置本次提交；上次成功结果仍作为独立副本保留，供查看和下载。
            if (current)
                useCanvasStore.getState().updateProject(project.id, {
                    nodes: current.nodes.map((item) =>
                        item.id === nodeId && item.metadata?.taskClientOperationId === operationId
                            ? { ...item, metadata: { ...resetGenerationTaskMetadata(item.metadata), status: "error", errorDetails: error instanceof Error ? error.message : "提交失败" } }
                            : item,
                    ),
                });
            try {
                await saveRemoteUserDataNow(project.id);
            } catch {
                /* Local retryable state remains pending cloud sync. */
            }
        }
        throw error;
    }
}

export function bindScreenTask(projectId: string, nodeId: string, task: GenerationTask) {
    const project = useCanvasStore.getState().openProject(projectId);
    const target = project?.nodes.find((item) => item.id === nodeId);
    const taskMetadata = generationTaskMetadata(task);
    const operation = taskMetadata.taskClientOperationId;
    if (!project || !target || !(target.metadata?.taskId === task.id || (operation && target.metadata?.taskClientOperationId === operation))) return;
    useCanvasStore.getState().updateProject(projectId, {
        nodes: project.nodes.map((node) => (node.id !== nodeId ? node : { ...node, metadata: { ...node.metadata, ...taskMetadata, status: task.status === "failed" || task.status === "cancelled" ? "error" : "loading", errorDetails: task.error } })),
    });
}

export async function recoverScreenGeneration(projectId: string, signal: AbortSignal, onUpdate: (task: GenerationTask) => void) {
    const scope = getActiveUserScope();
    let project = useCanvasStore.getState().openProject(projectId);
    if (!project || !isIrregularScreenScene(project.creationScene)) return;
    const nodeId = project.creationScene.nodeIds.generation;
    const node = project.nodes.find((item) => item.id === nodeId);
    if (!node) return;
    let taskId = node.metadata?.taskId;
    if (!taskId && node.metadata?.taskClientOperationId) {
        const tasks = await listGenerationTasks(100, { projectId }, undefined, signal);
        assertScope(scope, signal);
        const matching = tasks.find((task) => task.clientOperationId === node.metadata?.taskClientOperationId && task.clientContext?.nodeId === nodeId);
        if (!matching) throw new Error("上次提交尚未找到任务记录，请到任务中心核对，勿重复提交");
        taskId = matching.id;
    }
    if (!taskId) return;
    const task = await waitForGenerationTask(taskId, {
        signal,
        onTaskUpdate: (task) => {
            assertScope(scope, signal);
            bindScreenTask(projectId, nodeId, task);
            onUpdate(task);
        },
    }).catch(async (error: unknown) => {
        assertScope(scope, signal);
        await saveRemoteUserDataNow(projectId);
        throw error;
    });
    assertScope(scope, signal);
    if (task.status !== "succeeded") {
        await saveRemoteUserDataNow(projectId);
        throw new Error(task.error || "生成未完成");
    }
    const nodesRef = { current: useCanvasStore.getState().openProject(projectId)!.nodes };
    const setNodes = (update: SetStateAction<CanvasNodeData[]>) => {
        assertScope(scope, signal);
        const current = useCanvasStore.getState().openProject(projectId)!;
        nodesRef.current = typeof update === "function" ? update(current.nodes) : update;
        useCanvasStore.getState().updateProject(projectId, { nodes: nodesRef.current });
    };
    try {
        const materialized = await consumeGenerationTaskNode(task, nodeId, 0, (effect) => applyCanvasGenerationTaskNodeEffect({ projectId, nodeId, ...effect, nodesRef, setNodes }), { signal });
        assertScope(scope, signal);
        project = useCanvasStore.getState().openProject(projectId)!;
        const live = project.nodes.find((item) => item.id === nodeId);
        if (live && !generationTaskOutputsApplied(live, materialized)) {
            const output = materialized.outputs?.find((item) => item.outputIndex === 0);
            if (!output) throw new Error("生成结果尚未保存，请重新读取任务");
            await applyCanvasGenerationTaskNodeEffect({ projectId, nodeId, task: materialized, output, effectKey: attachNodeEffectKey(taskId, nodeId, 0), signal, nodesRef, setNodes });
        }
    } catch (error) {
        assertScope(scope, signal);
        const storedTask = projectGenerationTaskResult(task);
        const current = useCanvasStore.getState().openProject(projectId);
        const before = current?.nodes.find((item) => item.id === nodeId);
        // HTTP 环境无法确认 attach effect；只回填已登记的不可变资源，不重建素材或执行合成。
        if (!before || before.metadata?.emotionEdit || !storedTask.outputs?.length || storedTask.outputs.some((output) => !output.providerArtifactRef?.startsWith("resource:"))) throw error;
        const applied = await applyGenerationTaskResultToNodes(current!.nodes, storedTask, nodeId).catch(() => {
            throw error;
        });
        assertScope(scope, signal);
        if (!applied.updated || !applied.node || [applied.node, ...(applied.additionalNodes || [])].some(shouldRecoverCanvasMediaAsset)) throw error;
        setNodes((nodes) => commitCanvasGenerationResult(nodes, before, applied.node!, task.id, applied.additionalNodes));
    }
    await saveRemoteUserDataNow(projectId);
}
