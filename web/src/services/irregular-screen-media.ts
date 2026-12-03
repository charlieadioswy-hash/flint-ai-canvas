import { blackUVExportBounds, deriveIrregularScreenMask, validateIrregularScreenMaskFile, validateIrregularScreenMaskPixels, type IrregularScreenMaskMode } from "@/lib/canvas/irregular-screen-mask";
import type { IrregularScreenImage } from "@/lib/canvas/irregular-screen-domain";
import { getImageBlob, resolveImageUrl } from "@/services/image-storage";
import { resourceStorageKey, uploadResourceFile } from "@/services/api/resources";
import { getActiveUserScope } from "@/lib/user-scope";

export type ScreenImage = IrregularScreenImage & { url: string; blob?: Blob; uploadKey?: string };

function readBitmapPixels(bitmap: ImageBitmap) {
    const { width, height } = bitmap;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("浏览器无法读取图片");
    context.drawImage(bitmap, 0, 0);
    return context.getImageData(0, 0, width, height);
}

/** Render alpha boundaries into the RGB control image before it is composited over black padding. */
export function drawFramedScreenUV(ctx: CanvasRenderingContext2D, bitmap: ImageBitmap, rect: { x: number; y: number; width: number; height: number }) {
    const { x, y, width, height } = rect;
    ctx.drawImage(bitmap, x, y, width, height);
    const pixels = ctx.getImageData(x, y, width, height);
    // Check the source pixels because resizing can spread the one-pixel alpha border into multiple pixels.
    const source = width === bitmap.width && height === bitmap.height ? pixels : readBitmapPixels(bitmap);
    const hasExportPadding = Boolean(blackUVExportBounds(source));
    const data = pixels.data;
    for (let row = 0; row < height; row++) {
        for (let column = 0; column < width; column++) {
            const p = (row * width + column) * 4;
            const alpha = data[p + 3];
            const right = column + 1 < width ? data[p + 7] : alpha;
            const below = row + 1 < height ? data[p + 4 * width + 3] : alpha;
            const edge = hasExportPadding ? 0 : Math.max(Math.abs(alpha - right), Math.abs(alpha - below));
            if (alpha === 255 && edge === 0) continue;
            // A black line on transparency otherwise disappears completely in an RGB preprocessor.
            for (let c = 0; c < 3; c++) data[p + c] = Math.max(edge, (data[p + c] * alpha) / 255);
            data[p + 3] = 255;
        }
    }
    ctx.putImageData(pixels, x, y);
}

export async function readScreenImage(blob: Blob) {
    if (!["image/png", "image/jpeg"].includes(blob.type)) throw new Error("请上传 PNG 或 JPEG 图片");
    if (blob.size > 10 * 1024 * 1024) throw new Error("图片不能超过 10 MB");
    return readScreenPixels(blob, "图片");
}

async function readScreenPixels(blob: Blob, label: "图片" | "屏幕蒙版") {
    let bitmap: ImageBitmap;
    try {
        bitmap = await createImageBitmap(blob);
    } catch {
        throw new Error(label === "屏幕蒙版" ? "屏幕蒙版无法读取，请上传完整且有效的透明背景 PNG" : "图片无法读取，请上传完整且有效的 PNG 或 JPEG 图片");
    }
    try {
        if (bitmap.width > 4096 || bitmap.height > 4096) throw new Error(`${label}宽高不能超过 4096 像素`);
        return readBitmapPixels(bitmap);
    } finally {
        bitmap.close();
    }
}

export async function readScreenMask(blob: Blob) {
    validateIrregularScreenMaskFile(blob, new Uint8Array(await blob.slice(0, 8).arrayBuffer()));
    const pixels = await readScreenPixels(blob, "屏幕蒙版");
    validateIrregularScreenMaskPixels(pixels);
    return pixels;
}

export async function deriveScreenOutputMask(image: ScreenImage, mode: IrregularScreenMaskMode) {
    const blob = image.blob || (await getImageBlob(image.storageKey));
    if (!blob) throw new Error("蒙版原图读取失败，请重新上传");
    const pixels = await readScreenImage(blob);
    const result = deriveIrregularScreenMask(pixels, mode);
    if (!result.valid) throw new Error(result.reason || "没有识别到有效屏幕区域");
    const canvas = document.createElement("canvas");
    canvas.width = pixels.width;
    canvas.height = pixels.height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("浏览器无法生成输出蒙版");
    context.putImageData(new ImageData(new Uint8ClampedArray(result.data), pixels.width, pixels.height), 0, 0);
    const output = await new Promise<Blob>((resolve, reject) => canvas.toBlob((value) => (value ? resolve(value) : reject(new Error("输出蒙版生成失败"))), "image/png"));
    return {
        image: { storageKey: "", url: URL.createObjectURL(output), blob: output, width: pixels.width, height: pixels.height, name: "屏幕输出蒙版.png", mimeType: "image/png", bytes: output.size } satisfies ScreenImage,
        warnings: result.warnings,
        mode: result.mode,
    };
}

export async function persistScreenImage(image: ScreenImage, idempotencyKey: string, signal?: AbortSignal): Promise<ScreenImage> {
    if (image.storageKey.startsWith("resource:")) return image;
    const scope = getActiveUserScope();
    // Offline ZIP imports have a scoped IndexedDB key. Reuse the same upload identity as cloud sync.
    const local = image.storageKey.startsWith("image:");
    const blob = image.blob || (local ? await getImageBlob(image.storageKey) : undefined);
    if (!blob) throw new Error("图片尚未准备好，请重新上传");
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const resource = await uploadResourceFile(blob, "image", { fileName: image.name, width: image.width, height: image.height, idempotencyKey: local ? image.storageKey : idempotencyKey, expectedUserId: scope, signal });
    if (scope !== getActiveUserScope() || signal?.aborted) throw new DOMException("Aborted", "AbortError");
    return { ...image, storageKey: resourceStorageKey(resource.id), bytes: resource.size, mimeType: resource.mimeType };
}

export async function screenImageFromNode(node: { title: string; metadata?: { storageKey?: string; assetId?: string; naturalWidth?: number; naturalHeight?: number; mimeType?: string; bytes?: number } }): Promise<ScreenImage | null> {
    const metadata = node.metadata;
    if (!metadata?.storageKey || !metadata.naturalWidth || !metadata.naturalHeight) return null;
    return { storageKey: metadata.storageKey, assetId: metadata.assetId, width: metadata.naturalWidth, height: metadata.naturalHeight, name: node.title, url: await resolveImageUrl(metadata.storageKey), mimeType: metadata.mimeType, bytes: metadata.bytes };
}
