import { irregularScreenContentRect, MAX_SCREEN_WORKING_DIMENSION, type IrregularScreenImage } from "@/lib/canvas/irregular-screen-domain";
import { extractScreenDisplayArea, normalizeUploadedScreenMask, type IrregularScreenPixels } from "@/lib/canvas/irregular-screen-mask";
import type { ScreenRefinementStructure } from "@/lib/canvas/irregular-screen-workflow";
import type { ImageResolutionOption } from "@/lib/image-resolution-tiers";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { getImageBlob } from "@/services/image-storage";
import { persistScreenImage } from "@/services/irregular-screen-media";

type Size = { width: number; height: number };

type RefinementCandidate = ScreenRefinementStructure & {
    original: IrregularScreenImage;
    candidate: IrregularScreenImage;
    frame: Size;
    presets?: ImageResolutionOption[];
};

export class ScreenRefinementRegistrationError extends Error {}

function isWorkingSize({ width, height }: Size) {
    return Number.isSafeInteger(width) && Number.isSafeInteger(height) && width > 0 && height > 0 && Math.max(width, height) <= MAX_SCREEN_WORKING_DIMENSION;
}

export function screenRefinementFrameMatches(size: Size, frame: Size) {
    if (!isWorkingSize(size) || !isWorkingSize(frame)) return false;
    // Keep the same rounding convention as the wizard's display-mask import.
    return frame.width >= frame.height ? size.height === Math.max(1, Math.round((size.width * frame.height) / frame.width)) : size.width === Math.max(1, Math.round((size.height * frame.width) / frame.height));
}

/** A provider can round a nominal ratio to its pixel grid. Never apply this tolerance to masks or the base image. */
export function screenRefinementPresetMatches(size: Size, frame: Size, presets?: ImageResolutionOption[]) {
    if (!presets?.length || !isWorkingSize(size) || !isWorkingSize(frame)) return false;
    const short = frame.width >= frame.height ? size.height : size.width;
    const target = frame.width >= frame.height ? (size.width * frame.height) / frame.width : (size.height * frame.width) / frame.height;
    // Seedream's 16:9 presets differ by 2 px at 1824 and 12 px at 2752. Cap the correction at one grid step and 1%.
    if (Math.abs(short - target) > Math.min(16, target * 0.01)) return false;
    return presets.some(({ width, height, ratio }) => {
        if (width !== size.width || height !== size.height) return false;
        const [w, h] = ratio.split(":").map(Number);
        return w > 0 && h > 0 && w * frame.height === h * frame.width;
    });
}

async function readBitmap(image: IrregularScreenImage, label: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const blob = await getImageBlob(image.storageKey);
    signal.throwIfAborted();
    if (!blob) throw new Error(`无法读取${label}，请重新打开项目后重试`);
    try {
        return await createImageBitmap(blob);
    } catch (cause) {
        throw new Error(`${label}无法解码`, { cause });
    }
}

function imageSurface({ width, height }: Size) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("浏览器无法读取异形屏图片像素");
    return context;
}

function displayAreaPixels(pixels: ImageData, hasMask: boolean) {
    if (hasMask) {
        try {
            return normalizeUploadedScreenMask(pixels);
        } catch (cause) {
            throw new ScreenRefinementRegistrationError("无法从显示范围蒙版确定可编辑区域，请检查蒙版", { cause });
        }
    }
    const area = extractScreenDisplayArea(pixels);
    if (!area) throw new ScreenRefinementRegistrationError("无法从线稿图确定显示范围，请添加与线稿图对齐的显示范围蒙版");
    return area.data;
}

async function readDisplayArea({ uv, mask }: ScreenRefinementStructure, signal: AbortSignal): Promise<IrregularScreenPixels> {
    const guide = uv ?? mask;
    const bitmap = await readBitmap(mask ?? guide, mask ? "显示范围蒙版" : "线稿图", signal);
    try {
        signal.throwIfAborted();
        if (!screenRefinementFrameMatches(bitmap, guide)) {
            throw new ScreenRefinementRegistrationError(uv ? "显示范围素材与原始线稿图的画幅不一致，无法对位精修" : "显示范围蒙版与原版记录的画幅不一致，无法对位精修");
        }
        const context = imageSurface(bitmap);
        context.drawImage(bitmap, 0, 0);
        const pixels = context.getImageData(0, 0, bitmap.width, bitmap.height);
        return { width: bitmap.width, height: bitmap.height, data: displayAreaPixels(pixels, Boolean(mask)) };
    } finally {
        bitmap.close();
    }
}

function maskAxis(outputLength: number, workingLength: number, start: number, length: number, maskLength: number) {
    return Int32Array.from({ length: outputLength }, (_, index) => {
        const position = Math.floor((index * workingLength) / outputLength) - start;
        // Match the nearest-neighbour mask drawn into the original working frame.
        return position < 0 || position >= length ? -1 : Math.floor(((position + 0.5) * maskLength) / length);
    });
}

function workingDisplayArea(area: IrregularScreenPixels, guide: Size, frame: Size, output: Size) {
    // 复用底图生成时对线稿或独立蒙版的等比居中补边。
    const working = guide.width * frame.height === frame.width * guide.height ? guide : frame;
    const rect = irregularScreenContentRect(guide, working);
    const xs = maskAxis(output.width, working.width, rect.x, rect.width, area.width);
    const ys = maskAxis(output.height, working.height, rect.y, rect.height, area.height);
    const visible = new Uint8Array(output.width * output.height);
    for (let y = 0; y < output.height; y++) {
        if (ys[y] < 0) continue;
        const source = ys[y] * area.width;
        const target = y * output.width;
        for (let x = 0; x < output.width; x++) {
            if (xs[x] >= 0) visible[target + x] = area.data[(source + xs[x]) * 4];
        }
    }
    return visible;
}

function applyInterior(original: ImageData, candidate: ImageData, visible: Uint8Array) {
    const { width, height, data } = original;
    let hasInterior = false;
    for (let y = 1; y < height - 1; y++) {
        for (let x = 1; x < width - 1; x++) {
            const i = y * width + x;
            // Protect the immediate boundary and antialiased edge, including excluded openings.
            if (
                visible[i] !== 255 ||
                visible[i - 1] !== 255 ||
                visible[i + 1] !== 255 ||
                visible[i - width - 1] !== 255 ||
                visible[i - width] !== 255 ||
                visible[i - width + 1] !== 255 ||
                visible[i + width - 1] !== 255 ||
                visible[i + width] !== 255 ||
                visible[i + width + 1] !== 255
            )
                continue;
            hasInterior = true;
            const p = i * 4;
            data[p] = candidate.data[p];
            data[p + 1] = candidate.data[p + 1];
            data[p + 2] = candidate.data[p + 2];
            data[p + 3] = candidate.data[p + 3];
        }
    }
    if (!hasInterior) throw new ScreenRefinementRegistrationError("显示范围内没有可精修的区域，请检查原版的显示范围");
}

/** Normalize the raster and lock the display edge. Interior UV landmarks require visual review. */
export async function registerScreenRefinementCandidate(input: RefinementCandidate, signal: AbortSignal): Promise<IrregularScreenImage> {
    const { original, candidate, uv, mask, frame, presets } = input;
    const session = captureUserSession();
    const active = AbortSignal.any([signal, session.signal]);
    const base = await readBitmap(original, "原始底图", active);
    let context: CanvasRenderingContext2D;
    let pixels: ImageData;
    try {
        active.throwIfAborted();
        if (!screenRefinementFrameMatches(base, frame)) throw new ScreenRefinementRegistrationError("原始底图与原生成画幅不一致，无法对位精修");
        context = imageSurface(base);
        context.drawImage(base, 0, 0);
        pixels = context.getImageData(0, 0, base.width, base.height);
    } finally {
        base.close();
    }
    const edit = await readBitmap(candidate, "精修结果", active);
    try {
        active.throwIfAborted();
        if (!screenRefinementFrameMatches(edit, frame) && !screenRefinementPresetMatches(edit, frame, presets)) {
            throw new ScreenRefinementRegistrationError(`精修结果（${edit.width}×${edit.height}）与原生成画幅（${frame.width}×${frame.height}）不一致，无法与底图对齐`);
        }
        context.drawImage(edit, 0, 0, pixels.width, pixels.height);
    } finally {
        edit.close();
    }
    const guide = uv ?? mask;
    const area = await readDisplayArea(input, active);
    const visible = workingDisplayArea(area, guide, frame, pixels);
    applyInterior(pixels, context.getImageData(0, 0, pixels.width, pixels.height), visible);
    context.putImageData(pixels, 0, 0);
    const blob = await new Promise<Blob>((resolve, reject) => context.canvas.toBlob((value) => (value ? resolve(value) : reject(new Error("无法保存已对位的精修图"))), "image/png"));
    active.throwIfAborted();
    assertCurrentUserSession(session);
    const name = "异形屏精修-已对位.png";
    const { width, height } = pixels;
    const identity = JSON.stringify([original.storageKey, candidate.storageKey, guide.storageKey, mask?.storageKey, frame.width, frame.height]);
    const saved = await persistScreenImage({ storageKey: "", url: "", blob, name, width, height }, `screen-refinement-v1-${identity}`, active);
    assertCurrentUserSession(session);
    return { storageKey: saved.storageKey, name, width, height, mimeType: saved.mimeType, bytes: saved.bytes };
}
