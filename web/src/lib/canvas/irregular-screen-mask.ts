export type IrregularScreenMaskMode = "auto" | "color" | "luminance" | "alpha";
export type IrregularScreenPixels = { width: number; height: number; data: Uint8ClampedArray };
export type IrregularScreenMaskResult = IrregularScreenPixels & {
    mode: Exclude<IrregularScreenMaskMode, "auto">;
    valid: boolean;
    reason?: string;
    coverage: number;
    bounds?: { x: number; y: number; width: number; height: number };
    warnings: string[];
};

const BLACK_TOLERANCE = 16;
const WHITE_TOLERANCE = 239;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export function validateIrregularScreenMaskFile(file: { type: string; size: number }, signature: Uint8Array) {
    if (file.type !== "image/png") throw new Error("屏幕蒙版仅支持带透明背景的 PNG 图片");
    if (file.size > 10 * 1024 * 1024) throw new Error("屏幕蒙版不能超过 10 MB");
    if (file.size < PNG_SIGNATURE.length || signature.length < PNG_SIGNATURE.length || !PNG_SIGNATURE.every((byte, index) => signature[index] === byte)) {
        throw new Error("屏幕蒙版不是有效的 PNG 文件，请重新导出为透明背景 PNG");
    }
}

function validatePixelDimensions({ width, height, data }: IrregularScreenPixels) {
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0 || width * height * 4 !== data.length) throw new Error("蒙版像素尺寸无效");
}

// New uploads use alpha only. Legacy auto/color/luminance extraction below remains independent.
export function validateIrregularScreenMaskPixels(source: IrregularScreenPixels) {
    validatePixelDimensions(source);
    if (source.width > 4096 || source.height > 4096) throw new Error("屏幕蒙版宽高不能超过 4096 像素");
    let hasTransparent = false;
    let hasOpaque = false;
    for (let index = 3; index < source.data.length; index += 4) {
        const alpha = source.data[index];
        if (alpha <= BLACK_TOLERANCE) hasTransparent = true;
        if (alpha >= WHITE_TOLERANCE) hasOpaque = true;
        if (hasTransparent && hasOpaque) return;
    }
    if (!hasTransparent) throw new Error("屏幕蒙版缺少透明的屏幕外区域，请将屏幕外设为透明后导出 PNG");
    throw new Error("屏幕蒙版缺少不透明的屏幕区域，请保留不透明屏幕区域后导出 PNG");
}

function coloredPixel(red: number, green: number, blue: number, alpha: number) {
    const maximum = Math.max(red, green, blue);
    const chroma = maximum - Math.min(red, green, blue);
    // Chroma and saturation jointly reject JPEG ringing on black/white borders.
    return alpha > BLACK_TOLERANCE && maximum > 40 && chroma >= 32 && chroma / maximum >= 0.2;
}

function denoise(value: number) {
    return value <= BLACK_TOLERANCE ? 0 : value >= WHITE_TOLERANCE ? 255 : Math.round(value);
}

export function deriveIrregularScreenMask(source: IrregularScreenPixels, requestedMode: IrregularScreenMaskMode = "auto"): IrregularScreenMaskResult {
    const { width, height, data } = source;
    validatePixelDimensions(source);
    if (!["auto", "color", "luminance", "alpha"].includes(requestedMode)) throw new Error("蒙版识别模式无效");
    const pixels = width * height;
    let colorPixels = 0;
    let transparentPixels = 0;
    let visiblePixels = 0;
    for (let index = 0; index < data.length; index += 4) {
        if (coloredPixel(data[index], data[index + 1], data[index + 2], data[index + 3])) colorPixels++;
        if (data[index + 3] <= BLACK_TOLERANCE) transparentPixels++;
        else visiblePixels++;
    }
    const hasColor = colorPixels >= Math.max(1, Math.ceil(pixels * 0.0005));
    const hasAlphaShape = transparentPixels > 0 && visiblePixels > 0;
    const mode = requestedMode === "auto" ? (hasColor ? "color" : hasAlphaShape ? "alpha" : "luminance") : requestedMode;
    const output = new Uint8ClampedArray(data.length);
    let activePixels = 0;
    let total = 0;
    let minimum = 255;
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    for (let index = 0; index < data.length; index += 4) {
        const alpha = data[index + 3];
        const value =
            mode === "color" ? (coloredPixel(data[index], data[index + 1], data[index + 2], alpha) ? 255 : 0) : mode === "alpha" ? denoise(alpha) : denoise(((0.2126 * data[index] + 0.7152 * data[index + 1] + 0.0722 * data[index + 2]) * alpha) / 255);
        output[index] = output[index + 1] = output[index + 2] = value;
        output[index + 3] = 255;
        minimum = Math.min(minimum, value);
        total += value;
        if (value > 0) {
            activePixels++;
            const x = (index / 4) % width;
            const y = Math.floor(index / 4 / width);
            minX = Math.min(minX, x);
            minY = Math.min(minY, y);
            maxX = Math.max(maxX, x);
            maxY = Math.max(maxY, y);
        }
    }
    const reason =
        activePixels === 0 ? (mode === "color" ? "未识别到彩色有效区域，请切换为黑白灰或透明度模式" : "蒙版没有有效区域，请检查图片或切换识别模式") : minimum > BLACK_TOLERANCE ? "蒙版覆盖整张图片，未识别到屏幕外区域，请检查预览并切换识别模式" : undefined;
    const warnings: string[] = [];
    if (mode === "color") warnings.push("彩色区域合并为一个有效区域；黑底和白色边框不参与输出，颜色不对应独立提示词。");
    if (mode === "luminance" && hasColor) warnings.push("当前按亮度读取彩色图片，白色边框也会保留；可切换彩色区域模式。");
    if (activePixels > 0 && activePixels / pixels < 0.001) warnings.push("有效区域小于图片的 0.1%，请确认预览中的屏幕区域。");
    return { width, height, data: output, mode, valid: !reason, reason, coverage: total / (255 * pixels), bounds: activePixels ? { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 } : undefined, warnings };
}

function hasOnlyTransparentPadding({ width, height }: IrregularScreenPixels, bounds: NonNullable<IrregularScreenMaskResult["bounds"]>, transparentPixels: number) {
    return width - bounds.width <= 1 && height - bounds.height <= 1 && bounds.width * bounds.height === width * height - transparentPixels;
}

function blackScreenPixel(data: Uint8ClampedArray, offset: number) {
    return Math.max(data[offset], data[offset + 1], data[offset + 2]) * data[offset + 3] <= BLACK_TOLERANCE * 255;
}

/** Some black-background UVs export with one transparent row or column outside the black border. */
export function blackUVExportBounds(pixels: IrregularScreenPixels) {
    const { width, height, data } = pixels;
    let left = width;
    let top = height;
    let right = -1;
    let bottom = -1;
    let visible = 0;
    let hasGuide = false;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const offset = (y * width + x) * 4;
            if (data[offset + 3] <= BLACK_TOLERANCE) {
                if (x > 0 && x < width - 1 && y > 0 && y < height - 1) return;
                continue;
            }
            if (!hasGuide && !blackScreenPixel(data, offset)) hasGuide = true;
            visible++;
            if (x < left) left = x;
            if (x > right) right = x;
            if (y < top) top = y;
            if (y > bottom) bottom = y;
        }
    }
    const bounds = { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
    if (!hasGuide || visible === width * height || !hasOnlyTransparentPadding(pixels, bounds, width * height - visible)) return;
    for (let x = left; x <= right; x++) {
        if (!blackScreenPixel(data, (top * width + x) * 4) || !blackScreenPixel(data, (bottom * width + x) * 4)) return;
    }
    for (let y = top + 1; y < bottom; y++) {
        if (!blackScreenPixel(data, (y * width + left) * 4) || !blackScreenPixel(data, (y * width + right) * 4)) return;
    }
    return bounds;
}

function alphaScreenDisplayArea(pixels: IrregularScreenPixels) {
    const result = deriveIrregularScreenMask(pixels, "alpha");
    return result.valid ? { data: result.data, source: "alpha" as const } : null;
}

/** Black areas inside a closed screen outline stay visible, including internal UV guides. */
export function extractScreenDisplayArea(pixels: IrregularScreenPixels) {
    const { width, height, data } = pixels;
    const count = width * height;
    let hasTransparency = false;
    for (let offset = 3; offset < data.length; offset += 4) {
        if (data[offset] <= BLACK_TOLERANCE) {
            hasTransparency = true;
            break;
        }
    }
    const exportBounds = hasTransparency ? blackUVExportBounds(pixels) : undefined;
    if (hasTransparency && !exportBounds) return alphaScreenDisplayArea(pixels);
    const bounds = exportBounds || { x: 0, y: 0, width, height };
    const outside = new Uint8Array(count);
    const queue = new Uint32Array(count);
    let start = 0,
        end = 0;
    function include(index: number) {
        if (outside[index]) return;
        if (!blackScreenPixel(data, index * 4)) return;
        outside[index] = 1;
        queue[end++] = index;
    }
    const right = bounds.x + bounds.width - 1;
    const bottom = bounds.y + bounds.height - 1;
    for (let x = bounds.x; x <= right; x++) {
        include(bounds.y * width + x);
        include(bottom * width + x);
    }
    for (let y = bounds.y + 1; y < bottom; y++) {
        include(y * width + bounds.x);
        include(y * width + right);
    }
    while (start < end) {
        const index = queue[start++],
            x = index % width;
        if (x > 0) include(index - 1);
        if (x < width - 1) include(index + 1);
        if (index >= width) include(index - width);
        if (index < count - width) include(index + width);
    }
    if (!end || end === count) return hasTransparency ? alphaScreenDisplayArea(pixels) : null;
    const output = new Uint8ClampedArray(data.length);
    for (let i = 0; i < count; i++) {
        const value = outside[i] ? 0 : 255;
        output[i * 4] = output[i * 4 + 1] = output[i * 4 + 2] = value;
        output[i * 4 + 3] = 255;
    }
    return { data: output, source: "black-background" as const };
}

export function normalizeUploadedScreenMask(pixels: IrregularScreenPixels) {
    const { data } = pixels;
    let transparentPixels = 0;
    let hasColor = false;
    for (let index = 0; index < data.length; index += 4) {
        if (data[index + 3] <= BLACK_TOLERANCE) transparentPixels++;
        else if (data[index] !== data[index + 1] || data[index] !== data[index + 2]) hasColor = true;
    }

    if (hasColor) {
        const area = extractScreenDisplayArea(pixels);
        if (!area) throw new Error("未能从 UV 识别屏幕外区域，请上传黑底 UV、黑白蒙版或屏外透明的 PNG。");
        return area.data;
    }

    const alpha = transparentPixels ? deriveIrregularScreenMask(pixels, "alpha") : undefined;
    if (alpha?.valid && alpha.bounds && !hasOnlyTransparentPadding(pixels, alpha.bounds, transparentPixels)) return alpha.data;

    // A dedicated grayscale mask may contain closed black openings even when the export adds a transparent border.
    const grayscale = deriveIrregularScreenMask(pixels, "luminance");
    if (grayscale.valid) return grayscale.data;
    if (alpha?.valid) return alpha.data;
    throw new Error(grayscale.reason);
}
