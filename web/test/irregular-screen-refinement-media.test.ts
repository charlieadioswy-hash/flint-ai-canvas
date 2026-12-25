import { expect, spyOn, test } from "bun:test";
import { screenMaskDifference } from "../src/pages/screen-creation/screen-delivery";
import { registerScreenRefinementCandidate, screenRefinementFrameMatches, screenRefinementPresetMatches, ScreenRefinementRegistrationError } from "../src/services/irregular-screen-refinement-media";
import * as media from "../src/services/irregular-screen-media";
import * as storage from "../src/services/image-storage";

type Color = readonly [number, number, number, number];
type Raster = { width: number; height: number; data: Uint8ClampedArray };

const wooden: Color = [124, 82, 44, 255];
const copper: Color = [207, 131, 73, 255];
const black: Color = [0, 0, 0, 255];
const white: Color = [255, 255, 255, 255];

function raster(width: number, height: number, color: (x: number, y: number) => Color): Raster {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) data.set(color(x, y), (y * width + x) * 4);
    }
    return { width, height, data };
}

function image(storageKey: string, { width, height }: Pick<Raster, "width" | "height">) {
    return { storageKey, width, height };
}

function fixture(images: Record<string, Raster>) {
    const blobs = new Map(Object.keys(images).map((key) => [key, new Blob([key])]));
    const decoded = new Map(Array.from(blobs, ([key, blob]) => [blob, images[key]]));
    const outputs: Raster[] = [];
    let closed = 0;
    const globals = {
        createImageBitmap: async (blob: Blob) => ({ ...decoded.get(blob)!, close: () => closed++ }),
        document: {
            createElement: () => {
                let data: Uint8ClampedArray;
                const canvas = {
                    width: 0,
                    height: 0,
                    get data() {
                        return data;
                    },
                    getContext: () => ({
                        canvas,
                        fillRect() {},
                        createImageData: (width: number, height: number) => ({ data: new Uint8ClampedArray(width * height * 4) }),
                        drawImage: (source: Raster, _x: number, _y: number, width = source.width, height = source.height) => {
                            data = raster(width, height, (x, y) => {
                                const offset = (Math.floor((y * source.height) / height) * source.width + Math.floor((x * source.width) / width)) * 4;
                                return [source.data[offset], source.data[offset + 1], source.data[offset + 2], source.data[offset + 3]];
                            }).data;
                        },
                        getImageData: () => ({ width: canvas.width, height: canvas.height, data: data.slice() }),
                        putImageData: (pixels: Raster) => {
                            data = pixels.data.slice();
                        },
                    }),
                    toBlob: (callback: (blob: Blob) => void) => {
                        outputs.push({ width: canvas.width, height: canvas.height, data });
                        callback(new Blob([new Uint8Array(data)], { type: "image/png" }));
                    },
                };
                return canvas;
            },
        },
    };
    const previous = new Map<string, PropertyDescriptor | undefined>();
    for (const [key, value] of Object.entries(globals)) {
        previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
        Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    }
    const read = spyOn(storage, "getImageBlob").mockImplementation(async (key) => blobs.get(key) || null);
    const persist = spyOn(media, "persistScreenImage").mockImplementation(async (value) => ({ ...value, storageKey: "resource:registered", mimeType: value.blob?.type, bytes: value.blob?.size }));
    return {
        outputs,
        read,
        persist,
        closed: () => closed,
        restore: () => {
            read.mockRestore();
            persist.mockRestore();
            for (const [key, descriptor] of previous) {
                if (descriptor) Object.defineProperty(globalThis, key, descriptor);
                else Reflect.deleteProperty(globalThis, key);
            }
        },
    };
}

test.each([true, false])("精修按原始蒙版居中补边，保留开孔和灰度边缘，对位可重复执行（含线稿 %s）", async (withLineArt) => {
    const original = raster(14, 10, () => wooden);
    const candidate = raster(28, 20, () => copper);
    const mask = raster(10, 10, (x, y) => {
        if (x === 1 && y === 3) return [128, 128, 128, 255];
        return x >= 1 && x <= 8 && y >= 1 && y <= 8 && !(x === 5 && y === 5) ? white : black;
    });
    const run = fixture({ original, candidate, mask });
    try {
        const request = { original: image("original", original), candidate: image("candidate", candidate), ...(withLineArt && { uv: image("uv", mask) }), mask: image("mask", mask), frame: { width: 14, height: 10 } };
        const signal = new AbortController().signal;
        expect(await registerScreenRefinementCandidate(request, signal)).toMatchObject({ storageKey: "resource:registered", width: 14, height: 10, mimeType: "image/png" });
        const expected = raster(14, 10, (x, y) => {
            const inside = x >= 4 && x <= 9 && y >= 2 && y <= 7;
            const nearHole = Math.abs(x - 7) <= 1 && Math.abs(y - 5) <= 1;
            const nearPartialEdge = x === 4 && Math.abs(y - 3) <= 1;
            return inside && !nearHole && !nearPartialEdge ? copper : wooden;
        });
        expect(run.outputs[0]).toEqual(expected);
        expect(run.read.mock.calls.map(([key]) => key)).toEqual(["original", "candidate", "mask"]);
        expect(run.closed()).toBe(3);
        await registerScreenRefinementCandidate(request, signal);
        expect(run.persist.mock.calls[0][1]).toBe(run.persist.mock.calls[1][1]);
    } finally {
        run.restore();
    }
});

test.each([
    { width: 1280, height: 720 },
    { width: 1920, height: 1080 },
])("遮挡预览只对已对位精修图按底图尺寸缩放供应商原图 %o", async (frame) => {
    const preset = { tier: "1k", ratio: "16:9", width: 1824, height: 1024, size: "1824x1024" };
    const original = raster(frame.width, frame.height, () => black);
    const candidate = raster(preset.width, preset.height, (x) => (x % 2 ? copper : white));
    const mask = raster(32, 18, (x) => (x < 16 ? white : black));
    const signal = new AbortController().signal;
    const run = fixture({ original, candidate, mask });
    try {
        await registerScreenRefinementCandidate({ original: image("original", original), candidate: image("candidate", candidate), uv: image("uv", mask), mask: image("mask", mask), frame, presets: [preset] }, signal);
    } finally {
        run.restore();
    }
    const comparison = fixture({ candidate, result: run.outputs[0] });
    try {
        await expect(screenMaskDifference("candidate", "result", signal)).rejects.toThrow("原图与合成图尺寸不同");
        expect(await screenMaskDifference("candidate", "result", signal, "registered-refinement")).toBeInstanceOf(Blob);
        const overlay = comparison.outputs[0];
        expect([overlay.width, overlay.height]).toEqual([1280, 720]);
        const row = 360 * overlay.width;
        expect(overlay.data.slice((row + 5) * 4, (row + 630) * 4).some(Boolean)).toBe(false);
        expect(overlay.data[(row + 960) * 4 + 3]).toBe(160);
    } finally {
        comparison.restore();
    }
});

test("uses a closed UV outline without interpreting its black interior as excluded", async () => {
    const original = raster(11, 9, () => wooden);
    const candidate = raster(11, 9, () => copper);
    const uv = raster(11, 9, (x, y) => (((x === 1 || x === 9) && y >= 1 && y <= 7) || ((y === 1 || y === 7) && x >= 1 && x <= 9) ? white : black));
    const run = fixture({ original, candidate, uv });
    try {
        await registerScreenRefinementCandidate({ original: image("original", original), candidate: image("candidate", candidate), uv: image("uv", uv), frame: { width: 11, height: 9 } }, new AbortController().signal);
        expect(run.outputs[0]).toEqual(raster(11, 9, (x, y) => (x >= 2 && x <= 8 && y >= 2 && y <= 6 ? copper : wooden)));
    } finally {
        run.restore();
    }
});

test("preserves base output dimensions when the provider raster differs from the nominal frame", async () => {
    const original = raster(7, 5, () => wooden);
    const candidate = raster(14, 10, () => copper);
    const mask = raster(10, 10, (x, y) => (x >= 1 && x <= 8 && y >= 1 && y <= 8 ? white : black));
    const run = fixture({ original, candidate, mask });
    try {
        const request = { original: image("original", original), candidate: image("candidate", candidate), uv: image("uv", mask), mask: image("mask", mask), frame: { width: 14, height: 10 } };
        expect(await registerScreenRefinementCandidate(request, new AbortController().signal)).toMatchObject({ width: 7, height: 5 });
        expect(run.outputs[0]).toEqual(raster(7, 5, (x, y) => (x >= 3 && x <= 4 && y >= 2 && y <= 3 ? copper : wooden)));
    } finally {
        run.restore();
    }
});

test("rejects provider cropping and an unidentified silhouette while missing resources remain retryable", async () => {
    const original = raster(12, 8, () => wooden);
    const candidate = raster(12, 8, () => copper);
    const square = raster(8, 8, () => copper);
    const uv = raster(8, 8, () => black);
    const run = fixture({ original, candidate, square, uv });
    const request = { original: image("original", original), uv: image("uv", uv), frame: { width: 12, height: 8 } };
    const signal = new AbortController().signal;
    try {
        await expect(registerScreenRefinementCandidate({ ...request, candidate: image("square", original) }, signal)).rejects.toThrow(ScreenRefinementRegistrationError);
        await expect(registerScreenRefinementCandidate({ ...request, candidate: image("candidate", candidate) }, signal)).rejects.toThrow("无法从线稿图确定显示范围");
        const readError = await registerScreenRefinementCandidate({ ...request, candidate: image("missing", candidate) }, signal).catch((error: unknown) => error);
        expect(readError).toBeInstanceOf(Error);
        expect(readError).not.toBeInstanceOf(ScreenRefinementRegistrationError);
        expect(run.persist).not.toHaveBeenCalled();
        expect(run.closed()).toBe(6);
    } finally {
        run.restore();
    }
});

test("matches only proportional raster sizes with shorter-edge pixel rounding", () => {
    expect(screenRefinementFrameMatches({ width: 1280, height: 720 }, { width: 1920, height: 1080 })).toBe(true);
    expect(screenRefinementFrameMatches({ width: 1000, height: 563 }, { width: 1920, height: 1080 })).toBe(true);
    expect(screenRefinementFrameMatches({ width: 563, height: 1000 }, { width: 1080, height: 1920 })).toBe(true);
    expect(screenRefinementFrameMatches({ width: 1920, height: 1082 }, { width: 1920, height: 1080 })).toBe(false);
    expect(screenRefinementFrameMatches({ width: 1536, height: 1024 }, { width: 1920, height: 1080 })).toBe(false);
});

test("仅对声明为相同画幅的近似像素预设做校正，保留底图边缘并拒绝错误蒙版", async () => {
    const presets = [
        { tier: "1k", ratio: "16:9", width: 1824, height: 1024, size: "1824x1024" },
        { tier: "2k", ratio: "16:9", width: 2752, height: 1536, size: "2752x1536" },
    ];
    const frame = { width: 1280, height: 720 };
    for (const preset of presets) expect(screenRefinementPresetMatches(preset, frame, presets)).toBe(true);
    expect(screenRefinementPresetMatches({ width: 1920, height: 1082 }, frame, presets)).toBe(false);
    expect(screenRefinementPresetMatches(presets[0], frame, [{ ...presets[0], ratio: "3:2" }])).toBe(false);
    const distorted = { ...presets[1], width: 2400, size: "2400x1536" };
    expect(screenRefinementPresetMatches(distorted, frame, [distorted])).toBe(false);
    const original = raster(32, 18, () => wooden);
    const candidate = raster(1824, 1024, () => copper);
    const mask = raster(32, 18, (x) => (x < 16 ? white : black));
    const run = fixture({ original, candidate, mask });
    try {
        const request = { original: image("original", original), candidate: image("candidate", candidate), uv: image("uv", mask), mask: image("mask", mask), frame };
        const signal = new AbortController().signal;
        await expect(registerScreenRefinementCandidate(request, signal)).rejects.toThrow("精修结果（1824×1024）与原生成画幅（1280×720）不一致");
        await expect(registerScreenRefinementCandidate({ ...request, presets, mask: request.candidate }, signal)).rejects.toThrow("显示范围素材与原始线稿图的画幅不一致");
        await expect(registerScreenRefinementCandidate({ ...request, presets, uv: undefined, mask: { ...request.mask, storageKey: request.candidate.storageKey } }, signal)).rejects.toThrow("显示范围蒙版与原版记录的画幅不一致");
        expect(await registerScreenRefinementCandidate({ ...request, presets }, signal)).toMatchObject({ width: 32, height: 18 });
        const pixel = (x: number) => Array.from(run.outputs[0].data.slice((32 * 9 + x) * 4, (32 * 9 + x + 1) * 4));
        expect(pixel(5)).toEqual(copper);
        expect(pixel(15)).toEqual(wooden);
        expect(pixel(20)).toEqual(wooden);
    } finally {
        run.restore();
    }
});
