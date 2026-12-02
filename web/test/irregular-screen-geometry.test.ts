import { expect, test } from "bun:test";
import { measureScreenUVGeometry, screenUVGeometryPrompt } from "../src/lib/canvas/irregular-screen-geometry";

function pixels(width: number, height: number, active: (x: number, y: number) => boolean, alpha = false, visibleLevel = 255) {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++) {
            const i = (y * width + x) * 4;
            const isActive = active(x, y);
            data[i] = data[i + 1] = data[i + 2] = !alpha && isActive ? visibleLevel : 0;
            data[i + 3] = alpha ? (isActive ? visibleLevel : 0) : 255;
        }
    return { width, height, data };
}

test("measures the different upper and lower contour turns in working-canvas coordinates", () => {
    const working = pixels(100, 100, (x, y) => x >= 10 && x < 90 && y >= 16 + Math.abs(x - 38) / 2 && y < 72 + Math.abs(x - 66) / 5);
    const geometry = measureScreenUVGeometry(working, undefined, "uv");

    expect(geometry.uv?.bounds).toEqual({ left: 10, top: 16, right: 90, bottom: 84 });
    const upper = geometry.uv?.turns.top?.[0];
    const lower = geometry.uv?.turns.bottom?.[0];
    expect(upper?.x).toBeCloseTo(38, -1);
    expect(lower?.x).toBeCloseTo(66, -1);
    const prompt = screenUVGeometryPrompt(geometry);
    expect(prompt).toContain("UV silhouette");
    expect(prompt).toContain("contour points");
    expect(prompt).not.toContain("fold");
});

test("keeps UV structure and explicit delivery-mask measurements separate", () => {
    const uv = pixels(100, 60, (x, y) => x >= 10 && x < 90 && y >= 6 && y < 54);
    const display = pixels(100, 60, (x, y) => x >= 20 && x < 85 && y >= 12 && y < 48);
    const geometry = measureScreenUVGeometry(uv, display, "uv");

    expect(geometry.uv?.turns).toEqual({});
    expect(geometry.uv?.bounds).toEqual({ left: 10, top: 10, right: 90, bottom: 90 });
    expect(geometry.mask?.bounds).toEqual({ left: 20, top: 20, right: 85, bottom: 80 });
    expect(screenUVGeometryPrompt(geometry)).toContain("inside the visible region");
});

test("describes only the boundary and openings when the working raster is a mask", () => {
    const area = (x: number, y: number) => x >= 4 && x < 16 && y >= 4 && y < 16 && !(x >= 8 && x < 12 && y >= 8 && y < 12);
    const alpha = measureScreenUVGeometry(pixels(20, 20, area, true), undefined, "mask");
    const grayscale = measureScreenUVGeometry(pixels(20, 20, area), undefined, "mask");
    expect(alpha).toEqual(grayscale);
    expect(alpha.uv).toBeUndefined();
    expect(alpha.mask?.bounds).toEqual({ left: 20, top: 20, right: 80, bottom: 80 });
    expect(screenUVGeometryPrompt(alpha)).toContain("outline and any openings");
    expect(screenUVGeometryPrompt(alpha)).not.toContain("UV silhouette");
});

test("omits inferred anchors from an opaque work image without a detectable silhouette", () => {
    const geometry = measureScreenUVGeometry(
        pixels(30, 30, () => true),
        undefined,
        "uv",
    );
    expect(geometry.uv).toBeUndefined();
    expect(screenUVGeometryPrompt(geometry)).not.toContain("Measured positions");
});

test("includes low nonzero grayscale in the visible display region", () => {
    const uv = pixels(100, 100, (x, y) => x >= 10 && x < 90 && y >= 10 && y < 90);
    const mask = pixels(100, 100, (x, y) => x >= 20 && x < 70 && y >= 30 && y < 80, false, 12);
    const geometry = measureScreenUVGeometry(uv, mask, "uv");

    expect(geometry.mask?.bounds).toEqual({ left: 20, top: 30, right: 70, bottom: 80 });
    expect(screenUVGeometryPrompt(geometry)).toContain("Display boundary bounds (20,30)–(70,80)");
});

test("omits UV measurements if thin-guide sampling has retained only a single edge", () => {
    const sampled = pixels(512, 256, (x, y) => x === 449 && y >= 50 && y < 200);
    const geometry = measureScreenUVGeometry(sampled, undefined, "uv");

    expect(geometry.uv).toBeUndefined();
    expect(screenUVGeometryPrompt(geometry)).not.toContain("Measured positions");
});
