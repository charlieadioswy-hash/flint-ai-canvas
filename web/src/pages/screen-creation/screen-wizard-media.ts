import { nanoid } from "nanoid";
import { extractScreenDisplayArea } from "@/lib/canvas/irregular-screen-mask";
import type { ScreenImage } from "@/services/irregular-screen-media";

type Dimensions = { width: number; height: number };
const maxControlBytes = 10 * 1024 * 1024;

export function screenWorkSize({ width, height }: Dimensions): Dimensions {
    // Leave room for PNG encoding overhead under the ControlNet 10 MiB limit.
    const scale = Math.min(1, 4096 / Math.max(width, height), Math.sqrt((2 * 1024 * 1024) / (width * height)));
    return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

export function screenDisplayAspectMatches(image: Dimensions, uv: Dimensions) {
    return uv.width >= uv.height ? image.height === Math.max(1, Math.round((image.width * uv.height) / uv.width)) : image.width === Math.max(1, Math.round((image.height * uv.width) / uv.height));
}

async function decode(file: File, mask = false) {
    const bytes = new Uint8Array(await file.slice(0, 8).arrayBuffer());
    const isPng = bytes.length === 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((byte, i) => byte === bytes[i]);
    const isJpeg = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
    if (!isPng && (mask || !isJpeg)) throw new Error(mask ? "显示范围蒙版需要有效的 PNG 图片" : "请上传有效的 PNG 或 JPEG 图片");
    const type = isPng ? "image/png" : "image/jpeg";
    const blob = file.type === type ? file : file.slice(0, file.size, type);
    let bitmap: ImageBitmap;
    try {
        bitmap = await createImageBitmap(blob);
    } catch {
        throw new Error("无法解码图片，请检查文件是否完整。");
    }
    return { bitmap, blob };
}

function workingCanvas(bitmap: ImageBitmap, size: Dimensions, smoothing = true) {
    const canvas = document.createElement("canvas");
    canvas.width = size.width;
    canvas.height = size.height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("浏览器无法读取图片像素");
    ctx.imageSmoothingEnabled = smoothing;
    ctx.drawImage(bitmap, 0, 0, size.width, size.height);
    return ctx;
}

function encodePNG(canvas: HTMLCanvasElement): Promise<Blob> {
    return new Promise((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("PNG 图片编码失败"))), "image/png"));
}

function toScreenImage(blob: Blob, name: string, { width, height }: Dimensions): ScreenImage {
    return { name, width, height, storageKey: "", url: URL.createObjectURL(blob), uploadKey: nanoid(), blob, mimeType: blob.type, bytes: blob.size };
}

export async function prepareScreenUV(file: File) {
    const { bitmap, blob } = await decode(file);
    try {
        const size = screenWorkSize(bitmap);
        const ctx = workingCanvas(bitmap, size);
        const pixels = ctx.getImageData(0, 0, size.width, size.height);
        const area = extractScreenDisplayArea(pixels);
        const reuse = blob.type === "image/png" && size.width === bitmap.width && size.height === bitmap.height && blob.size <= maxControlBytes;
        const working = reuse ? blob : await encodePNG(ctx.canvas);
        let maskBlob: Blob | null = null;
        if (area) {
            pixels.data.set(area.data);
            ctx.putImageData(pixels, 0, 0);
            maskBlob = await encodePNG(ctx.canvas);
        }
        const original = toScreenImage(blob, file.name, bitmap);
        return { original, control: reuse ? original : toScreenImage(working, "UV 结构工作图.png", size), mask: maskBlob ? toScreenImage(maskBlob, "屏幕输出蒙版.png", size) : null, maskSource: area?.source ?? null };
    } finally {
        bitmap.close();
    }
}

/** Keep the source pixels in the draft. Inpaint uses the UV transform at generation time. */
export async function prepareScreenContentReference(file: File) {
    const { bitmap, blob } = await decode(file);
    try {
        return toScreenImage(blob, file.name, bitmap);
    } finally {
        bitmap.close();
    }
}

export async function prepareScreenDisplayMask(file: File, originalUV: Dimensions, control: Dimensions): Promise<ScreenImage> {
    const { bitmap } = await decode(file, true);
    try {
        if (!(bitmap.width === control.width && bitmap.height === control.height) && !screenDisplayAspectMatches(bitmap, originalUV)) {
            throw new Error("显示范围蒙版须与 UV 使用同一画幅比例，请上传已对齐的 PNG。");
        }
        const ctx = workingCanvas(bitmap, control, false);
        const pixels = ctx.getImageData(0, 0, control.width, control.height);
        let hasTransparency = false;
        for (let i = 3; i < pixels.data.length; i += 4)
            if (pixels.data[i] <= 16) {
                hasTransparency = true;
                break;
            }
        let visible = false;
        for (let i = 0; i < pixels.data.length; i += 4) {
            const r = pixels.data[i],
                g = pixels.data[i + 1],
                b = pixels.data[i + 2],
                a = pixels.data[i + 3];
            if (!hasTransparency && (r !== g || g !== b)) throw new Error("请上传白色为屏内、黑色为屏外的灰度 PNG，或屏外透明的 PNG。");
            const value = hasTransparency ? a : r;
            pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = value;
            pixels.data[i + 3] = 255;
            if (value > 0) visible = true;
        }
        if (!visible) throw new Error("蒙版中没有可显示的区域，请检查屏内颜色或透明度。");
        ctx.putImageData(pixels, 0, 0);
        return toScreenImage(await encodePNG(ctx.canvas), file.name, control);
    } finally {
        bitmap.close();
    }
}

export async function prepareScreenSubject(file: File) {
    const { bitmap, blob } = await decode(file);
    try {
        if (bitmap.width <= 4096 && bitmap.height <= 4096 && blob.size <= maxControlBytes) {
            const original = toScreenImage(blob, file.name, bitmap);
            return { original, image: original };
        }
        const size = screenWorkSize(bitmap);
        const working = await encodePNG(workingCanvas(bitmap, size).canvas);
        return { original: toScreenImage(blob, file.name, bitmap), image: toScreenImage(working, "主体参考工作图.png", size) };
    } finally {
        bitmap.close();
    }
}
