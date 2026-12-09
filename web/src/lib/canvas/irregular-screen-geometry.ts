import { extractScreenDisplayArea, type IrregularScreenPixels } from "./irregular-screen-mask";

type Point = { x: number; y: number };
type Side = "top" | "right" | "bottom" | "left";
type Outline = {
    bounds: { left: number; top: number; right: number; bottom: number };
    turns: Partial<Record<Side, Point[]>>;
};

/** Coordinates refer to the whole working raster, including any matte padding. */
export type ScreenUVGeometry = {
    width: number;
    height: number;
    uv?: Outline;
    mask?: Outline;
    hasMask: boolean;
};

const maxAnalysisDimension = 512;

function percent(edge: number, size: number) {
    return Math.round((edge / size) * 100);
}

function profileTurns(profile: Int32Array, depth: number) {
    const ranges: { start: number; end: number }[] = [];
    let start = -1;
    for (let i = 0; i <= profile.length; i++) {
        if (i < profile.length && profile[i] >= 0) {
            if (start < 0) start = i;
        } else if (start >= 0) {
            // Keep separate pieces of the silhouette separate when a profile has a gap.
            if (i - start >= 3) ranges.push({ start, end: i - 1 });
            start = -1;
        }
    }

    const turns: number[] = [];
    while (turns.length < 2) {
        let strongest = -1;
        let rangeIndex = -1;
        let departure = depth * 0.035;
        for (const [index, { start: from, end }] of ranges.entries()) {
            const slope = (profile[end] - profile[from]) / (end - from);
            for (let i = from + 1; i < end; i++) {
                const delta = Math.abs(profile[i] - (profile[from] + (i - from) * slope));
                if (delta > departure) {
                    departure = delta;
                    rangeIndex = index;
                    strongest = i;
                }
            }
        }
        if (rangeIndex < 0) break;
        turns.push(strongest);
        const [range] = ranges.splice(rangeIndex, 1);
        if (strongest - range.start > 1) ranges.push({ start: range.start, end: strongest });
        if (range.end - strongest > 1) ranges.push({ start: strongest, end: range.end });
    }
    return turns.sort((a, b) => a - b);
}

function measureOutline({ width, height }: IrregularScreenPixels, active: (rgbaOffset: number) => boolean, minimumSpan = 1): Outline | undefined {
    const top = new Int32Array(width).fill(-1);
    const bottom = new Int32Array(width).fill(-1);
    const left = new Int32Array(height).fill(-1);
    const right = new Int32Array(height).fill(-1);
    let minX = width,
        minY = height,
        maxX = -1,
        maxY = -1;

    for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++) {
            if (!active((y * width + x) * 4)) continue;
            if (top[x] < 0) top[x] = y;
            if (left[y] < 0) left[y] = x;
            bottom[x] = y;
            right[y] = x;
            minX = Math.min(minX, x);
            maxX = Math.max(maxX, x);
            minY = Math.min(minY, y);
            maxY = Math.max(maxY, y);
        }
    if (maxX - minX + 1 < minimumSpan || maxY - minY + 1 < minimumSpan) return;

    const turns: Outline["turns"] = {};
    for (const [side, profile] of [
        ["top", top],
        ["bottom", bottom],
        ["left", left],
        ["right", right],
    ] as const) {
        const horizontal = side === "top" || side === "bottom";
        const end = side === "bottom" || side === "right" ? 1 : 0;
        const points = profileTurns(profile, horizontal ? height : width).map((i) => (horizontal ? { x: percent(i + 0.5, width), y: percent(profile[i] + end, height) } : { x: percent(profile[i] + end, width), y: percent(i + 0.5, height) }));
        if (points.length) turns[side] = points;
    }
    return {
        bounds: { left: percent(minX, width), top: percent(minY, height), right: percent(maxX + 1, width), bottom: percent(maxY + 1, height) },
        turns,
    };
}

function measureDisplayMask(pixels: IrregularScreenPixels, allowAlpha: boolean) {
    const { data } = pixels;
    let hasTransparency = false;
    if (allowAlpha) {
        for (let i = 3; i < data.length; i += 4) {
            if (data[i] <= 16) {
                hasTransparency = true;
                break;
            }
        }
    }
    return measureOutline(pixels, (i) => {
        const alpha = data[i + 3];
        if (hasTransparency) return alpha > 0;
        // The normalized grayscale mask and both compositing modes admit every nonzero visible level.
        return alpha > 0 && (data[i] > 0 || data[i + 1] > 0 || data[i + 2] > 0);
    });
}

export function measureScreenUVGeometry(working: IrregularScreenPixels, displayMask: IrregularScreenPixels | undefined, kind: "uv" | "mask"): ScreenUVGeometry {
    const { width, height } = working;
    if (displayMask && (displayMask.width !== width || displayMask.height !== height)) throw new Error("线稿工作图与显示范围蒙版的几何坐标不一致");
    const area = kind === "uv" ? extractScreenDisplayArea(working) : null;
    // A thin UV outline can lose edges during sampling. A remaining single row or column is not a measured boundary.
    const uv = area ? measureOutline(working, (i) => area.data[i] > 16, 2) : undefined;
    const mask = displayMask || (kind === "mask" ? working : undefined);
    return { width, height, uv, mask: mask && measureDisplayMask(mask, !displayMask), hasMask: Boolean(mask) };
}

async function readAnalysisPixels(blob: Blob, kind: "uv" | "mask", signal?: AbortSignal) {
    signal?.throwIfAborted();
    const bitmap = await createImageBitmap(blob);
    try {
        signal?.throwIfAborted();
        const { width, height } = bitmap;
        const scale = Math.min(1, maxAnalysisDimension / Math.max(width, height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(width * scale));
        canvas.height = Math.max(1, Math.round(height * scale));
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) throw new Error("浏览器无法读取结构分析所需的图像像素");
        // Blend thin UV lines into the samples. Keep mask sampling sharp so it adds no coverage at boundaries.
        ctx.imageSmoothingEnabled = kind === "uv";
        if (ctx.imageSmoothingEnabled) ctx.imageSmoothingQuality = "high";
        ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        return { width, height, pixels: ctx.getImageData(0, 0, canvas.width, canvas.height) };
    } finally {
        bitmap.close();
    }
}

export async function analyzeScreenUVGeometry(workingBlob: Blob, maskBlob?: Blob, signal?: AbortSignal, kind: "uv" | "mask" = "uv"): Promise<ScreenUVGeometry> {
    const [working, display] = await Promise.all([readAnalysisPixels(workingBlob, kind, signal), maskBlob && readAnalysisPixels(maskBlob, "mask", signal)]);
    signal?.throwIfAborted();
    if (display && (display.width !== working.width || display.height !== working.height)) throw new Error("线稿工作图与显示范围蒙版的几何坐标不一致");
    const measured = measureScreenUVGeometry(working.pixels, display?.pixels, kind);
    return { ...measured, width: working.width, height: working.height };
}

function describeOutline(label: string, outline: Outline) {
    const { left, top, right, bottom } = outline.bounds;
    const turns = Object.entries(outline.turns).map(([side, points]) => `${side} ${points.map(({ x, y }) => `(${x},${y})`).join(" ")}`);
    return `${label} bounds (${left},${top})–(${right},${bottom})${turns.length ? `; contour points ${turns.join(", ")}` : ""}.`;
}

export function screenUVGeometryPrompt({ width, height, uv, mask, hasMask }: ScreenUVGeometry) {
    return [
        `Working canvas ${width}×${height}.`,
        (uv || mask) && "Measured positions are (x,y) percentages from the top left.",
        uv && describeOutline("Guide outline", uv),
        mask && describeOutline("Display boundary", mask),
        hasMask
            ? "Retain the display outline and any openings. Set key subjects and essential props entirely inside the visible region with clearance from its edges."
            : "Set key subjects and essential props entirely inside the screen boundary with room to spare.",
    ]
        .filter(Boolean)
        .join(" ");
}
