import { describe, expect, test } from "bun:test";

import { canGenerateImageInPlace, canGenerateMediaInPlace, findAvailableGenerationGroupPosition, imageBatchChildPositions, imageGenerationGroupSize, layoutPendingImageBatch } from "../src/lib/canvas/canvas-generation-layout";
import { CanvasNodeType, type CanvasNodeData } from "../src/types/canvas";

function node(id: string, x: number, y: number, width = 340, height = 240): CanvasNodeData {
    return { id, type: CanvasNodeType.Image, title: id, position: { x, y }, width, height };
}

describe("findAvailableGenerationGroupPosition", () => {
    test("已有存储标识但预览未恢复的媒体不能当作空节点覆盖", () => {
        expect(canGenerateImageInPlace({ ...node("stored", 0, 0), metadata: { storageKey: "resource:image" } })).toBe(false);
        expect(canGenerateMediaInPlace({ ...node("video", 0, 0), type: CanvasNodeType.Video, metadata: { storageKey: "resource:video" } }, CanvasNodeType.Video)).toBe(false);
    });
    test("首选位置没有占用时保持原坐标", () => {
        expect(findAvailableGenerationGroupPosition([node("source", 0, 0)], { x: 436, y: 0 }, { width: 340, height: 240 })).toEqual({ x: 436, y: 0 });
    });

    test("右侧已有节点时选择距离更短的下方空位", () => {
        expect(findAvailableGenerationGroupPosition([node("occupied", 436, 0)], { x: 436, y: 0 }, { width: 340, height: 240 })).toEqual({ x: 436, y: 276 });
    });

    test("纵向大节点遮挡时改为向右避让", () => {
        expect(findAvailableGenerationGroupPosition([node("occupied", 436, 0, 340, 900)], { x: 436, y: 0 }, { width: 340, height: 240 })).toEqual({ x: 812, y: 0 });
    });

    test("多图占位按最大成图范围避让，单图仍按原尺寸定位", () => {
        const preferred = { x: 0, y: 0 };
        const size = { width: 340, height: 240 };
        const occupied = [node("old", 1500, 990, 100, 100)];
        expect(layoutPendingImageBatch(occupied, preferred, size, 0, "new")).toEqual({ rootPosition: preferred, childPositions: [] });
        const layout = layoutPendingImageBatch(occupied, preferred, size, 3, "new");
        expect(layout.rootPosition).toEqual({ x: 190, y: 1266 });
        expect(layout.childPositions).toEqual([
            { x: 1030, y: 1266 },
            { x: 1030, y: 1822 },
            { x: 1030, y: 2378 },
        ]);
    });

    test("区域编辑按左上角预留空间，手动放大的占位保留原尺寸", () => {
        const preferred = { x: 0, y: 0 };
        expect(layoutPendingImageBatch([], preferred, { width: 340, height: 240 }, 2, "region")).toEqual({
            rootPosition: preferred,
            childPositions: [
                { x: 840, y: 0 },
                { x: 840, y: 556 },
            ],
        });
        expect(layoutPendingImageBatch([], preferred, { width: 900, height: 600 }, 2, "in-place").childPositions).toEqual([
            { x: 1020, y: 0 },
            { x: 1020, y: 636 },
        ]);
    });

    test("恢复不同高度的结果时按实际高度依次排开", () => {
        const size = { width: 340, height: 240 };
        expect(imageBatchChildPositions({ x: 0, y: 10 }, 340, [size, { width: 200, height: 100 }, size])).toEqual([
            { x: 460, y: 10 },
            { x: 460, y: 286 },
            { x: 460, y: 422 },
        ]);
        const positions = imageBatchChildPositions({ x: 0, y: 0 }, 340, [size, size], [node("old", 460, 276)]);
        expect(positions[0]).toEqual({ x: 460, y: 552 });
        expect(positions[1]).toEqual({ x: 460, y: 828 });
    });

    test("拆层仍按两列完整范围检测碰撞", () => {
        const groupSize = imageGenerationGroupSize({ width: 340, height: 240 }, { width: 340, height: 240 }, 4);
        expect(groupSize).toEqual({ width: 1176, height: 516 });
        expect(findAvailableGenerationGroupPosition([node("child-area", 900, 0)], { x: 436, y: 0 }, groupSize)).toEqual({ x: 436, y: 276 });
    });
});

describe("canGenerateImageInPlace", () => {
    test("空图片和显式复制节点复用原节点", () => {
        expect(canGenerateImageInPlace(node("empty", 0, 0))).toBe(true);
        expect(canGenerateImageInPlace({ ...node("result", 0, 0), metadata: { content: "image-url" } })).toBe(false);
        expect(canGenerateImageInPlace({ ...node("copy", 0, 0), metadata: { content: "image-url", generationResultPlacement: "replace-node" } })).toBe(true);
        expect(canGenerateImageInPlace({ ...node("copy", 0, 0), metadata: { content: "image-url", generationResultPlacement: "new-version", copiedFromNodeId: "source" } })).toBe(false);
        expect(canGenerateImageInPlace({ ...node("text", 0, 0), type: CanvasNodeType.Text })).toBe(false);
    });

    test("视频复制节点与图片使用相同的结果落点规则", () => {
        const video = { ...node("video-copy", 0, 0), type: CanvasNodeType.Video, metadata: { content: "video-url", generationResultPlacement: "replace-node" as const } };
        expect(canGenerateMediaInPlace(video, CanvasNodeType.Video)).toBe(true);
        expect(canGenerateMediaInPlace({ ...video, metadata: { ...video.metadata, generationResultPlacement: "new-version" } }, CanvasNodeType.Video)).toBe(false);
    });
});
