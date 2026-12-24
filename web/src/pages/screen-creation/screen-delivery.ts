import { saveAs } from "file-saver";
import { irregularScreenContentRect, parseIrregularScreenOutputSize } from "@/lib/canvas/irregular-screen-domain";
import type { ScreenVersionSnapshot } from "@/lib/canvas/irregular-screen-workflow";
import { createZip } from "@/lib/zip";
import { getImageBlob } from "@/services/image-storage";

type Size = { width: number; height: number };
export function screenDeliverySize(original: Size, longEdge: number): Size {
    const scale = longEdge / Math.max(original.width, original.height);
    return { width: Math.max(1, Math.round(original.width * scale)), height: Math.max(1, Math.round(original.height * scale)) };
}

async function resourceBitmap(key: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const blob = await getImageBlob(key);
    signal?.throwIfAborted();
    if (!blob) throw new Error("版本素材无法读取，请刷新后重试");
    return createImageBitmap(blob);
}

function surface(size: Size) {
    const canvas = document.createElement("canvas");
    canvas.width = size.width;
    canvas.height = size.height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("浏览器无法创建交付画布");
    return ctx;
}

function png(ctx: CanvasRenderingContext2D) {
    return new Promise<Blob>((resolve, reject) => ctx.canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("PNG 编码失败"))), "image/png"));
}

export async function screenUVOutline(key: string, signal?: AbortSignal) {
    const image = await resourceBitmap(key, signal);
    try {
        signal?.throwIfAborted();
        const size = screenDeliverySize(image, Math.min(1280, Math.max(image.width, image.height)));
        const ctx = surface(size);
        ctx.drawImage(image, 0, 0, size.width, size.height);
        const input = ctx.getImageData(0, 0, size.width, size.height).data;
        const lines = ctx.createImageData(size.width, size.height);
        const rowsPerBatch = Math.max(1, Math.floor(262144 / size.width));
        for (let y = 0; y < size.height; y++) {
            if (y && y % rowsPerBatch === 0) {
                await new Promise<void>((resolve) => setTimeout(resolve, 0));
                signal?.throwIfAborted();
            }
            for (let x = 0; x < size.width; x++) {
                const p = (y * size.width + x) * 4;
                const right = x + 1 < size.width ? p + 4 : p;
                const below = y + 1 < size.height ? p + size.width * 4 : p;
                let delta = 0;
                for (let c = 0; c < 4; c++) delta = Math.max(delta, Math.abs(input[p + c] - input[right + c]), Math.abs(input[p + c] - input[below + c]));
                lines.data[p] = 55;
                lines.data[p + 1] = 239;
                lines.data[p + 2] = 199;
                lines.data[p + 3] = Math.min(255, 4 * delta);
            }
        }
        ctx.putImageData(lines, 0, 0);
        const overlay = await png(ctx);
        signal?.throwIfAborted();
        return overlay;
    } finally {
        image.close();
    }
}

export async function screenMaskDifference(rawKey: string, resultKey: string, signal: AbortSignal, source: "generation" | "registered-refinement" = "generation"): Promise<Blob | null> {
    const raw = await resourceBitmap(rawKey, signal);
    let result: ImageBitmap | undefined;
    try {
        result = await resourceBitmap(resultKey, signal);
        signal.throwIfAborted();
        const resized = raw.width !== result.width || raw.height !== result.height;
        if (resized && source !== "registered-refinement") throw new Error("原图与合成图尺寸不同，无法对齐遮挡区域");
        const size = screenDeliverySize(result, Math.min(1280, Math.max(result.width, result.height)));
        let beforeImage: ImageBitmap | HTMLCanvasElement = raw;
        if (resized && (result.width !== size.width || result.height !== size.height)) {
            // Match registration before downsampling both images so interpolation alone doesn't mark interior details.
            const aligned = surface(result);
            aligned.drawImage(raw, 0, 0, result.width, result.height);
            beforeImage = aligned.canvas;
        }
        const ctx = surface(size);
        const pixelsOnBlack = (image: ImageBitmap | HTMLCanvasElement) => {
            ctx.fillStyle = "black";
            ctx.fillRect(0, 0, size.width, size.height);
            ctx.drawImage(image, 0, 0, size.width, size.height);
            return ctx.getImageData(0, 0, size.width, size.height).data;
        };
        const before = pixelsOnBlack(beforeImage);
        const after = pixelsOnBlack(result);
        const difference = ctx.createImageData(size.width, size.height);
        let hasDifference = false;
        const batch = 1024 * 1024;
        for (let start = 0; start < before.length; start += batch) {
            if (start) {
                await new Promise<void>((resolve) => setTimeout(resolve, 0));
                signal.throwIfAborted();
            }
            const end = Math.min(start + batch, before.length);
            for (let p = start; p < end; p += 4) {
                // Ignore small decoder and color conversion differences between the source and the composite PNG.
                if (Math.max(before[p] - after[p], before[p + 1] - after[p + 1], before[p + 2] - after[p + 2]) <= 8) continue;
                difference.data[p] = 255;
                difference.data[p + 1] = 68;
                difference.data[p + 2] = 135;
                difference.data[p + 3] = 160;
                hasDifference = true;
            }
        }
        if (!hasDifference) return null;
        ctx.putImageData(difference, 0, 0);
        const overlay = await png(ctx);
        signal.throwIfAborted();
        return overlay;
    } finally {
        raw.close();
        result?.close();
    }
}

export async function screenDeliveryArchive(resultKey: string, snapshot: ScreenVersionSnapshot, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const { draft } = snapshot;
    const original = draft.originalUV || draft.uv;
    const working = draft.uv;
    const mask = draft.mask;
    const frame = parseIrregularScreenOutputSize(draft.size || "");
    if (!working || !original || !frame) throw new Error("此版本缺少生成时的结构图或工作尺寸");
    const standalone = draft.maskSource === "standalone";
    const size = screenDeliverySize(original, draft.deliveryWidth || Math.max(frame.width, frame.height));
    const rect = irregularScreenContentRect(working, frame);
    const images: ImageBitmap[] = [];
    try {
        for (const key of [resultKey, ...(!standalone ? [original.storageKey] : []), ...(mask ? [mask.storageKey] : [])]) images.push(await resourceBitmap(key, signal));
        signal?.throwIfAborted();
        const art = images[0];
        const matte = images[standalone ? 1 : 2];
        const result = surface(size);
        const sx = art.width / frame.width,
            sy = art.height / frame.height;
        result.drawImage(art, rect.x * sx, rect.y * sy, rect.width * sx, rect.height * sy, 0, 0, size.width, size.height);
        const assets = [{ name: "合成图.png", canvas: result }];
        if (!standalone) {
            const guide = surface(size);
            guide.drawImage(images[1], 0, 0, size.width, size.height);
            assets.push({ name: "线稿对位图.png", canvas: guide });
        }
        if (matte) {
            const area = surface(size);
            area.imageSmoothingEnabled = false;
            area.drawImage(matte, 0, 0, size.width, size.height);
            const pixels = result.getImageData(0, 0, size.width, size.height);
            const cover = area.getImageData(0, 0, size.width, size.height).data;
            // Apply the immutable display boundary after resizing so interpolation cannot leak into the black exterior.
            const batch = 1024 * 1024;
            for (let offset = 0; offset < cover.length; offset += batch) {
                // Yield between groups of 256k pixels so navigation can cancel a full-resolution export.
                if (offset) {
                    await new Promise<void>((resolve) => setTimeout(resolve, 0));
                    signal?.throwIfAborted();
                }
                const end = Math.min(offset + batch, cover.length);
                for (let p = offset; p < end; p += 4) {
                    if (!cover[p] || !cover[p + 3]) pixels.data[p] = pixels.data[p + 1] = pixels.data[p + 2] = 0;
                    pixels.data[p + 3] = 255;
                }
            }
            result.putImageData(pixels, 0, 0);
            assets.push({ name: "显示范围蒙版.png", canvas: area });
        }
        const files = await Promise.all(assets.map(async ({ name, canvas }) => ({ name, data: await png(canvas) })));
        signal?.throwIfAborted();
        const archive = await createZip(files);
        signal?.throwIfAborted();
        return archive;
    } finally {
        images.forEach((image) => image.close());
    }
}

export async function exportScreenVersion(resultKey: string, snapshot: ScreenVersionSnapshot, filename: string, signal?: AbortSignal, beforeDownload?: () => Promise<void>) {
    const archive = await screenDeliveryArchive(resultKey, snapshot, signal);
    await beforeDownload?.();
    signal?.throwIfAborted();
    saveAs(archive, filename.replace(/[\\/:*?"<>|]/g, "-") + "-交付素材.zip");
}
