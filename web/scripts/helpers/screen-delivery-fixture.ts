import { emptyScreenWorkflow } from "../../src/lib/canvas/irregular-screen-workflow";
import { readZip } from "../../src/lib/zip";
import { exportScreenVersion, screenDeliveryArchive, screenUVOutline } from "../../src/pages/screen-creation/screen-delivery";
import { setImageBlob } from "../../src/services/image-storage";
import { drawFramedScreenUV } from "../../src/services/irregular-screen-media";

function check(condition: unknown, message: string) {
    if (!condition) throw new Error(message);
}

function surface(width: number, height: number) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    return canvas.getContext("2d", { willReadFrequently: true })!;
}

async function storeImage(key: string, ctx: CanvasRenderingContext2D) {
    const blob = await new Promise<Blob>((resolve) => ctx.canvas.toBlob((file) => resolve(file!), "image/png"));
    await setImageBlob(key, blob);
    return { storageKey: key, width: ctx.canvas.width, height: ctx.canvas.height };
}

export async function checkDelivery() {
    const blackUV = surface(6, 3);
    blackUV.fillStyle = "#000";
    blackUV.fillRect(2, 1, 2, 2);
    blackUV.fillStyle = "#123456";
    blackUV.fillRect(5, 2, 1, 1);
    const control = surface(8, 5);
    const uvBitmap = await createImageBitmap(blackUV.canvas);
    try {
        drawFramedScreenUV(control, uvBitmap, { x: 1, y: 1, width: 6, height: 3 });
        const colorAt = (x: number, y: number) => control.getImageData(x, y, 1, 1).data.join();
        check(colorAt(2, 2) === "255,255,255,255", "Black-on-transparent UV edge missing from RGB control");
        check(colorAt(1, 1) === "0,0,0,255" && colorAt(3, 2) === "0,0,0,255", "UV exterior or solid interior was promoted to an edge");
        check(colorAt(6, 3) === "18,52,86,255", "Opaque UV color changed away from an edge");
    } finally {
        uvBitmap.close();
    }
    const paddedUV = surface(7, 5);
    paddedUV.fillStyle = "#000";
    paddedUV.fillRect(0, 0, 6, 4);
    paddedUV.fillStyle = "#75bf93";
    paddedUV.fillRect(2, 1, 2, 2);
    const opaqueUV = surface(7, 5);
    opaqueUV.fillStyle = "#000";
    opaqueUV.fillRect(0, 0, 7, 5);
    opaqueUV.drawImage(paddedUV.canvas, 0, 0);
    const renderControl = async (source: HTMLCanvasElement) => {
        const framed = surface(16, 12);
        const bitmap = await createImageBitmap(source);
        try {
            drawFramedScreenUV(framed, bitmap, { x: 1, y: 1, width: 14, height: 10 });
            return framed.getImageData(0, 0, 16, 12).data;
        } finally {
            bitmap.close();
        }
    };
    const paddedControl = await renderControl(paddedUV.canvas);
    const opaqueControl = await renderControl(opaqueUV.canvas);
    check(
        paddedControl.every((value, offset) => value === opaqueControl[offset]),
        "Transparent UV export padding introduced RGB edges when resized",
    );
    paddedUV.fillStyle = "#000";
    paddedUV.fillRect(0, 0, 6, 4);
    const alphaRectangle = await renderControl(paddedUV.canvas);
    check(
        alphaRectangle.some((value, offset) => offset % 4 === 0 && value > 0),
        "One-pixel transparent border is the outline of a solid black UV",
    );
    const blackGuide = await storeImage("image:delivery-check:black-uv", blackUV);
    const overlay = await createImageBitmap(await screenUVOutline(blackGuide.storageKey));
    try {
        const ctx = surface(6, 3);
        ctx.drawImage(overlay, 0, 0);
        check(ctx.getImageData(1, 1, 1, 1).data[3] === 255 && ctx.getImageData(2, 1, 1, 1).data[3] === 0, "Black-on-transparent UV proof outline is missing or fills its interior");
    } finally {
        overlay.close();
    }
    const art = surface(12, 8);
    art.fillStyle = "#ff0000";
    art.fillRect(0, 0, 12, 8);
    // The usable 2:1 UV occupies rows 1 through 6 of this non-square 3:2 generation frame.
    art.fillStyle = "#00ff00";
    art.fillRect(0, 1, 6, 6);
    art.fillStyle = "#0000ff";
    art.fillRect(6, 1, 6, 6);
    const guide = surface(6, 3);
    guide.fillStyle = "#123456";
    guide.fillRect(2, 1, 1, 1);
    const matte = surface(6, 3);
    matte.fillStyle = "#fff";
    matte.fillRect(0, 0, 6, 3);
    matte.fillStyle = "#000";
    matte.fillRect(0, 0, 1, 3);
    const image = await storeImage("image:delivery-check:art", art);
    const uv = await storeImage("image:delivery-check:uv", guide);
    const mask = await storeImage("image:delivery-check:mask", matte);
    const draft = { ...emptyScreenWorkflow().drafts.main, size: "12x8", deliveryWidth: 6, originalUV: uv, uv, mask };
    const snapshot = { draft, prompt: "Fixed shapes", modelLabel: "Local test", createdAt: "2026-01-01T00:00:00Z" };
    const zip = await screenDeliveryArchive(image.storageKey, snapshot);
    const files = await readZip(zip);
    check(files.size === 3, "Expected three PNG files");
    for (const name of ["合成图.png", "线稿对位图.png", "显示范围蒙版.png"]) {
        const file = files.get(name);
        check(file, "Missing ZIP entry " + name);
        const bytes = new Uint8Array(await file!.slice(0, 8).arrayBuffer());
        check(bytes.join() === "137,80,78,71,13,10,26,10", name + " PNG signature");
        const bitmap = await createImageBitmap(file!);
        try {
            check(bitmap.width === 6 && bitmap.height === 3, name + " screen dimensions");
            const ctx = surface(6, 3);
            ctx.drawImage(bitmap, 0, 0);
            const data = ctx.getImageData(0, 0, 6, 3).data;
            for (let y = 0; y < 3; y++) {
                for (let x = 0; x < 6; x++) {
                    const pixel = data.slice((y * 6 + x) * 4, (y * 6 + x + 1) * 4).join();
                    let expected: string;
                    if (name === "合成图.png") expected = x === 0 ? "0,0,0,255" : x < 3 ? "0,255,0,255" : "0,0,255,255";
                    else if (name === "线稿对位图.png") expected = x === 2 && y === 1 ? "18,52,86,255" : "0,0,0,0";
                    else expected = x === 0 ? "0,0,0,255" : "255,255,255,255";
                    check(pixel === expected, name + " pixel (" + x + "," + y + ") observed " + pixel + ", expected " + expected);
                }
            }
        } finally {
            bitmap.close();
        }
    }
    const uvOnly = await readZip(await screenDeliveryArchive(image.storageKey, { ...snapshot, draft: { ...draft, mask: undefined } }));
    check(uvOnly.size === 2 && uvOnly.has("合成图.png") && uvOnly.has("线稿对位图.png"), "Expected only artwork and alignment guide in line-drawing-only delivery");
    const unmasked = await createImageBitmap(uvOnly.get("合成图.png")!);
    try {
        check(unmasked.width === 6 && unmasked.height === 3, "UV-only artwork screen dimensions");
        const ctx = surface(6, 3);
        ctx.drawImage(unmasked, 0, 0);
        check(ctx.getImageData(0, 0, 1, 1).data.join() === "0,255,0,255", "UV-only delivery should crop working padding and preserve artwork along the edge");
    } finally {
        unmasked.close();
    }
    const controller = new AbortController();
    const encode = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (...args) {
        controller.abort();
        encode.apply(this, args);
    };
    try {
        await exportScreenVersion(image.storageKey, snapshot, "Cancelled", controller.signal);
        throw new Error("Cancelled export reached download");
    } catch (error) {
        if (!(error instanceof DOMException && error.name === "AbortError")) throw error;
    } finally {
        HTMLCanvasElement.prototype.toBlob = encode;
    }
    return "transparent UV control and proof outline, clean resized export padding, masked and UV-only ZIPs, aligned pixels, cropped letterbox, cancelled export";
}
