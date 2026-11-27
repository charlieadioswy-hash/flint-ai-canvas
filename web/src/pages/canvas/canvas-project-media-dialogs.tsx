import { useMemo } from "react";
import { CanvasNodeAnnotationDialog, type CanvasImageAnnotationPayload } from "@/components/canvas/canvas-node-annotation-dialog";
import { CanvasNodeCropDialog, type CanvasImageCropRect } from "@/components/canvas/canvas-node-crop-dialog";
import { CanvasNodeRegionEditDialog, type CanvasImageRegionEditPayload } from "@/components/canvas/canvas-node-region-edit-dialog";
import { CanvasNodeUpscaleDialog, type CanvasImageUpscaleParams } from "@/components/canvas/canvas-node-upscale-dialog";
import { CanvasNodeImageEditDialog, type CanvasImageEditPayload } from "@/components/canvas/canvas-node-image-edit-dialog";
import { CanvasNodeLayerDecompositionDialog, type CanvasImageLayerDecompositionPayload } from "@/components/canvas/canvas-node-layer-decomposition-dialog";
import { CanvasNodeTextEditDialog, type CanvasImageTextEditPayload } from "@/components/canvas/canvas-node-text-edit-dialog";
import { imageEditSourceNode } from "@/lib/canvas/canvas-media-versions";
import { resolveCanvasImageEditModel } from "@/lib/canvas/canvas-project-generation";
import type { CanvasMediaVersion, CanvasNodeData } from "@/types/canvas";
import type { AiConfig } from "@/stores/use-config-store";

type CanvasProjectMediaDialogsProps = {
    cropNode: CanvasNodeData | null;
    annotationNode: CanvasNodeData | null;
    annotationEditNode: CanvasNodeData | null;
    regionEditNode: CanvasNodeData | null;
    imageEditNode: CanvasNodeData | null;
    imageEditMediaVersion?: CanvasMediaVersion | null;
    layerDecompositionNode: CanvasNodeData | null;
    textEditNode: CanvasNodeData | null;
    imageEditPreset?: "remove-background" | null;
    upscaleNode: CanvasNodeData | null;
    onCloseCrop: () => void;
    onCloseAnnotation: () => void;
    onCloseAnnotationEdit: () => void;
    onCloseRegionEdit: () => void;
    onCloseUpscale: () => void;
    onCloseImageEdit: () => void;
    onCloseLayerDecomposition: () => void;
    onCloseTextEdit: () => void;
    onCrop: (node: CanvasNodeData, crop: CanvasImageCropRect) => void;
    onAnnotate: (node: CanvasNodeData, dataUrl: string) => void;
    onAnnotationEdit: (node: CanvasNodeData, payload: CanvasImageAnnotationPayload) => void;
    onRegionEdit: (node: CanvasNodeData, payload: CanvasImageRegionEditPayload) => void;
    onUpscale: (node: CanvasNodeData, params: CanvasImageUpscaleParams) => void;
    onImageOperation: (node: CanvasNodeData, payload: CanvasImageEditPayload, version?: CanvasMediaVersion | null) => void;
    onLayerDecomposition: (node: CanvasNodeData, payload: CanvasImageLayerDecompositionPayload) => void;
    onDetectText: () => Promise<import("@/components/canvas/canvas-node-text-edit-dialog").CanvasImageTextLine[]>;
    onTextEdit: (node: CanvasNodeData, payload: CanvasImageTextEditPayload) => void;
    config: AiConfig;
};

/** 对话框沿用节点记录的模型、尺寸和画质，缺省时回退到当前配置。 */
function imageEditDialogConfig(config: AiConfig, metadata: CanvasNodeData["metadata"] | undefined, extra: Partial<AiConfig> = {}) {
    return { ...config, model: metadata?.model || config.model, imageModel: metadata?.model || config.imageModel, size: metadata?.size || config.size, quality: metadata?.quality || config.quality, ...extra };
}

export function CanvasProjectMediaDialogs({
    cropNode,
    annotationNode,
    annotationEditNode,
    regionEditNode,
    imageEditNode,
    imageEditMediaVersion,
    layerDecompositionNode,
    textEditNode,
    imageEditPreset,
    upscaleNode,
    onCloseCrop,
    onCloseAnnotation,
    onCloseAnnotationEdit,
    onCloseRegionEdit,
    onCloseUpscale,
    onCloseImageEdit,
    onCloseLayerDecomposition,
    onCloseTextEdit,
    onCrop,
    onAnnotate,
    onAnnotationEdit,
    onRegionEdit,
    onUpscale,
    onImageOperation,
    onLayerDecomposition,
    onDetectText,
    onTextEdit,
    config,
}: CanvasProjectMediaDialogsProps) {
    const editSource = imageEditNode && imageEditSourceNode(imageEditNode, imageEditMediaVersion);
    const editMetadata = editSource?.metadata;
    const editConfig = useMemo(() => {
        const model = resolveCanvasImageEditModel(config, editMetadata?.model);
        return imageEditDialogConfig(config, editMetadata, { model, imageModel: model });
    }, [config, editMetadata]);
    return (
        <>
            {cropNode?.metadata?.content ? <CanvasNodeCropDialog dataUrl={cropNode.metadata.content} open onClose={onCloseCrop} onConfirm={(crop) => onCrop(cropNode, crop)} /> : null}
            {annotationNode?.metadata?.content ? (
                <CanvasNodeAnnotationDialog
                    image={{ url: annotationNode.metadata.content, storageKey: annotationNode.metadata.storageKey }}
                    open
                    onClose={onCloseAnnotation}
                    onConfirm={(dataUrl) => {
                        if (typeof dataUrl === "string") onAnnotate(annotationNode, dataUrl);
                    }}
                />
            ) : null}
            {annotationEditNode?.metadata?.content ? (
                <CanvasNodeAnnotationDialog
                    image={{ url: annotationEditNode.metadata.content, storageKey: annotationEditNode.metadata.storageKey }}
                    editMode
                    open
                    onClose={onCloseAnnotationEdit}
                    onConfirm={(payload) => {
                        if (typeof payload !== "string") onAnnotationEdit(annotationEditNode, payload);
                    }}
                />
            ) : null}
            {regionEditNode?.metadata?.content ? (
                <CanvasNodeRegionEditDialog
                    image={{ url: regionEditNode.metadata.content, storageKey: regionEditNode.metadata.storageKey }}
                    config={imageEditDialogConfig(config, regionEditNode.metadata, { count: String(regionEditNode.metadata.count || config.count) })}
                    open
                    onClose={onCloseRegionEdit}
                    onConfirm={(payload) => onRegionEdit(regionEditNode, payload)}
                />
            ) : null}
            {upscaleNode?.metadata?.content ? <CanvasNodeUpscaleDialog dataUrl={upscaleNode.metadata.content} open onClose={onCloseUpscale} onConfirm={(params) => onUpscale(upscaleNode, params)} /> : null}
            {imageEditNode && (editSource?.metadata?.content || editSource?.metadata?.storageKey) ? (
                <CanvasNodeImageEditDialog
                    dataUrl={editSource.metadata.content || ""}
                    storageKey={editSource.metadata.storageKey}
                    preset={imageEditPreset}
                    config={editConfig}
                    open
                    onClose={onCloseImageEdit}
                    onConfirm={(payload) => onImageOperation(imageEditNode, payload, imageEditMediaVersion)}
                />
            ) : null}
            {layerDecompositionNode?.metadata?.content ? (
                <CanvasNodeLayerDecompositionDialog
                    dataUrl={layerDecompositionNode.metadata.content}
                    sourceSize={layerDecompositionNode.metadata.naturalWidth && layerDecompositionNode.metadata.naturalHeight ? { width: layerDecompositionNode.metadata.naturalWidth, height: layerDecompositionNode.metadata.naturalHeight } : undefined}
                    config={imageEditDialogConfig(config, layerDecompositionNode.metadata)}
                    open
                    onClose={onCloseLayerDecomposition}
                    onConfirm={(payload) => onLayerDecomposition(layerDecompositionNode, payload)}
                />
            ) : null}
            {textEditNode?.metadata?.content ? <CanvasNodeTextEditDialog dataUrl={textEditNode.metadata.content} open onClose={onCloseTextEdit} onDetect={onDetectText} onConfirm={(payload) => onTextEdit(textEditNode, payload)} /> : null}
        </>
    );
}
