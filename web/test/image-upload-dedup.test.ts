import { test, expect } from "bun:test";
import { imageUploadKey } from "../src/lib/image-upload-key";
import { apiClient } from "../src/services/api/request";
import { uploadResourceFile } from "../src/services/api/resources";
import { canvasNodeToAsset } from "../src/lib/canvas/canvas-node-asset";
import { CanvasNodeType, type CanvasNodeData } from "../src/types/canvas";

test("图片按内容去重，改名、修改时间不影响；不同字节不合并", async () => {
    const a = new File(["abc"], "a.png");
    expect(await imageUploadKey(a)).toBe("image-sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(await imageUploadKey(new File(["abc"], "b.png"))).toBe(await imageUploadKey(a));
    expect(await imageUploadKey(new File(["abd"], "a.png"))).not.toBe(await imageUploadKey(a));
});

test("并发上传同一张图片合并请求，重新上传复用同一服务端标识", async () => {
    const adapter = apiClient.defaults.adapter;
    const keys: string[] = [];
    try {
        apiClient.defaults.adapter = async (config) => {
            if (config.url?.endsWith("/image-match")) return { config, status: 200, statusText: "OK", headers: {}, data: { code: 0, data: { resource: null } } };
            keys.push(String(config.headers.get("X-Idempotency-Key")));
            await Bun.sleep(20);
            return { config, status: 200, statusText: "OK", headers: {}, data: { code: 0, data: { resource: { id: "shared" } } } };
        };
        const upload = (name: string) => uploadResourceFile(new File(["abc"], name), "image", { idempotencyKey: name });
        const results = await Promise.all([upload("a.png"), upload("b.png")]);
        expect(results.map((item) => item.id)).toEqual(["shared", "shared"]);
        expect(keys.length).toBe(1);
        await upload("c.png");
        expect(keys).toEqual(Array(2).fill(await imageUploadKey(new Blob(["abc"]))));
    } finally {
        apiClient.defaults.adapter = adapter;
    }
});

test("仅异形屏线稿和蒙版默认隐藏，保留同名用户图片与生成结果", () => {
    for (const role of ["line", "mask", "subject", "style", undefined] as const) {
        const node = { id: "test", type: CanvasNodeType.Image, title: "屏幕线稿", metadata: { screenInputRole: role, storageKey: "resource:abc" } } as CanvasNodeData;
        const asset = canvasNodeToAsset(node, { source: "canvas-upload", canvasId: "p" });
        expect(asset?.metadata?.libraryVisibility).toBe(role === "line" || role === "mask" ? "screen-process" : undefined);
        expect(canvasNodeToAsset(node, { source: "canvas-generation", canvasId: "p" })?.metadata?.libraryVisibility).toBeUndefined();
    }
});

test("普通上传复用同目录同分类，跳过过程图、归档及生成素材", async () => {
    const { sameUploadedImage } = await import("../src/services/library-image-upload");
    const input = { kind: "image" as const, title: "a", category: "material" as const, tags: [], coverUrl: "", data: { storageKey: "resource:one", dataUrl: "", width: 1, height: 1, bytes: 1, mimeType: "image/png" } };
    const record = { ...input, id: "a", createdAt: "", updatedAt: "", metadata: { source: "manual-batch" } };
    expect(sameUploadedImage(record, input)).toBe(true);
    expect(sameUploadedImage({ ...record, metadata: { source: "canvas-upload", libraryVisibility: "screen-process" } }, input)).toBe(false);
    expect(sameUploadedImage({ ...record, status: "archived" }, input)).toBe(false);
    expect(sameUploadedImage({ ...record, folderId: "another" }, input)).toBe(false);
    expect(sameUploadedImage({ ...record, metadata: { source: "canvas-generation" } }, input)).toBe(false);
});

test("命中已有图片不再发送文件", async () => {
    const adapter = apiClient.defaults.adapter;
    const urls: string[] = [];
    try {
        apiClient.defaults.adapter = async (config) => {
            urls.push(config.url!);
            return { config, status: 200, statusText: "OK", headers: {}, data: { code: 0, data: { resource: { kind: "image", id: "existing", size: 3, status: "ready" } } } };
        };
        const result = await uploadResourceFile(new File(["abc"], "new.png"), "image");
        expect(result.id).toBe("existing");
        expect(urls.length).toBe(1);
        expect(urls[0]).toEndWith("/resources/image-match");
    } finally {
        apiClient.defaults.adapter = adapter;
    }
});
