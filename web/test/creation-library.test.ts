import { describe, expect, test } from "bun:test";
import { captureUserSession, setActiveUserScope } from "@/lib/user-scope";
import { officialAssetToPickerItem, remoteAssetToPickerItem, type AssetLibraryPickerItem } from "@/components/assets/asset-library-picker-modal";
import { splitCreationAttachments } from "@/pages/create/creation-assets";
import { prepareBackendGenerationTask } from "@/services/api/generation-task";
import { creationHistoryMedia } from "@/services/creation-history-media";
import { createModelChannel, defaultConfig, encodeChannelModel } from "@/stores/use-config-store";
import { savedDramaPickerImage } from "@/pages/projects/studio/drama-picker-image";
import type { OfficialAsset } from "@/services/api/official-assets";
import { apiClient } from "@/services/api/request";
import { creationLibraryDisabledReason, creationLibrarySelectionToAttachments } from "@/pages/create/creation-library";
import type { Asset } from "@/stores/use-asset-store";

const base = { title: "远端素材", coverUrl: "", tags: [], createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z" };
const official: OfficialAsset = {
    ...base,
    id: "published",
    title: "官方原图",
    mediaType: "image",
    mimeType: "image/webp",
    resourceId: "official-original",
    coverStorageKey: "resource:thumbnail",
    category: "other",
    description: "",
    sourceName: "",
    sourceUrl: "",
    licenseNote: "",
    usageNote: "",
    status: "published",
    sortOrder: 0,
    width: 800,
    height: 600,
    durationMs: 0,
    size: 1234,
    publishedAt: null,
    imported: false,
};
const image: Asset = { ...base, id: "remote-image", kind: "image", data: { dataUrl: "https://example.com/image.png", width: 1280, height: 720, bytes: 1024, mimeType: "image/png" } };
const video: Asset = { ...base, id: "remote-video", kind: "video", data: { url: "https://example.com/video.mp4", storageKey: "resource:video", width: 1280, height: 720, durationMs: 1000, bytes: 2048, mimeType: "video/mp4" } };
const audio: Asset = { ...base, id: "remote-audio", kind: "audio", data: { url: "https://example.com/audio.mp3", storageKey: "resource:audio", durationMs: 1000, bytes: 512, mimeType: "audio/mpeg" } };

function remoteItem(asset: Asset, mode: "text" | "image" | "video" = "text") {
    return remoteAssetToPickerItem(asset, undefined, true, creationLibraryDisabledReason(mode, asset.kind));
}

describe("creation remote library", () => {
    test("当前模型不支持所选参考素材时，在复制官方图片前报错", async () => {
        const item = officialAssetToPickerItem(official);
        await expect(creationLibrarySelectionToAttachments([item.id], [item], "video", { maxImages: 0, maxVideos: 0, maxAudios: 0 })).rejects.toThrow("当前视频模型不支持参考图");
        await expect(creationLibrarySelectionToAttachments([item.id, video.id], [item, remoteItem(video)], "image")).rejects.toThrow("图片创作仅支持参考图");
    });

    test("个人创作历史、方舟视频和短剧都使用当前账号的官方原图副本", async () => {
        const originalAdapter = apiClient.defaults.adapter;
        const previousUser = captureUserSession().userId;
        const uploadKeys: string[] = [];
        const digest = "9514df11c4eeede6c0cdda29e0b28f97ba94474b27a7a8864cc5f1c0ee0c470e";
        let lookups = 0;
        try {
            setActiveUserScope("viewer");
            apiClient.defaults.adapter = async (config) => {
                let data;
                if (config.url === "/resources/access") {
                    expect(JSON.parse(config.data)[0].resourceId).toBe(official.resourceId);
                    data = { items: [{ resourceId: official.resourceId, access: { url: "data:image/webp;base64,V0VCUA==", delivery: "platform-local" } }] };
                } else if (config.url === "/resources/image-match") {
                    expect(config.headers.get("X-Canvas-Expected-User")).toBe("viewer");
                    expect(JSON.parse(config.data)).toMatchObject({ digest, size: 4 });
                    lookups++;
                    data = { resource: uploadKeys.includes("image-sha256:" + digest) ? { id: "user-copy", kind: "image", status: "ready", size: 4 } : null };
                } else {
                    expect(config.url).toBe("/resources");
                    expect(config.headers.get("X-Canvas-Expected-User")).toBe("viewer");
                    expect(await config.data.get("file").text()).toBe("WEBP");
                    uploadKeys.push(String(config.headers.get("X-Idempotency-Key")));
                    data = { resource: { id: "user-copy", kind: "image", status: "ready" } };
                }
                return { config, status: 200, statusText: "OK", headers: {}, data: { code: 0, data } };
            };
            const item = officialAssetToPickerItem(official);
            const attachments = await creationLibrarySelectionToAttachments([item.id], [item], "video", { maxImages: 1, maxVideos: 0, maxAudios: 0 });
            expect(attachments[0]).toMatchObject({ id: item.id, storageKey: "resource:user-copy", type: "image/webp", width: 800, height: 600 });
            expect(attachments[0].previewUrl).toContain("/user-copy/file");
            const prepareHistory = creationHistoryMedia("viewer", new AbortController().signal, () => true);
            const history = await prepareHistory({ id: "msg", role: "user", content: "用参考图生成视频", createdAt: base.createdAt, attachments });
            expect(history.attachments).toMatchObject([{ storageKey: "resource:user-copy" }]);

            const channel = createModelChannel({
                id: "ark",
                name: "方舟",
                interfaceType: "volcengine-ark-video",
                baseUrl: "https://example.com/api/v3",
                models: ["seedance"],
                modelCosts: [{ model: "seedance", capability: "video", protocol: "volcengine-ark-video", billingMode: "fixed_request", unitPriceMicrocredits: 1 }],
            });
            const model = encodeChannelModel(channel.id, "seedance");
            const task = await prepareBackendGenerationTask({
                mode: "video",
                config: { ...defaultConfig, channels: [channel], model, videoModel: model, videoArkPrivateAssetUpload: "true" },
                prompt: "用参考图生成视频",
                ...splitCreationAttachments(attachments),
            });
            expect(task.input).toMatchObject({ referenceImages: [{ storageKey: "resource:user-copy" }], config: { videoArkPrivateAssetUpload: "true" } });
            expect(await savedDramaPickerImage(item)).toBe("user-copy");
            expect(lookups).toBe(2);
            expect(uploadKeys).toEqual(["image-sha256:" + digest]);
        } finally {
            apiClient.defaults.adapter = originalAdapter;
            setActiveUserScope(previousUser);
        }
    });

    test("uncached remote media can be selected and converted without a local asset record", async () => {
        const items = [remoteItem(image), remoteItem(video), remoteItem(audio)];
        expect(items.every((item) => !item.disabledReason)).toBe(true);
        const attachments = await creationLibrarySelectionToAttachments([audio.id, image.id, video.id], items, "text");
        expect(attachments.map((item) => item.id)).toEqual([`asset:${audio.id}`, `asset:${image.id}`, `asset:${video.id}`]);
        expect(attachments.map((item) => item.type)).toEqual(["audio/mpeg", "image/png", "video/mp4"]);
        expect(attachments[0].url).toBe(audio.data.url);
        expect(attachments[1].url).toBe(image.data.dataUrl);
        expect(attachments[2].storageKey).toBe(video.data.storageKey);
    });

    test("unselected items from other pages are not added to the references", async () => {
        const attachments = await creationLibrarySelectionToAttachments([video.id, image.id], [remoteItem(image), remoteItem(audio), remoteItem(video)], "text");
        expect(attachments.map((item) => item.id)).toEqual([`asset:${video.id}`, `asset:${image.id}`]);
    });

    test("other callers still reject uncached assets unless they accept remote records", () => {
        expect(remoteAssetToPickerItem(image, undefined, false).disabledReason).toBe("此素材不适用于当前操作");
        const known = { ...remoteItem(image), disabledReason: "素材不可用" };
        expect(remoteAssetToPickerItem(image, known, true).disabledReason).toBe("素材不可用");
    });

    test("image creation applies the same media restrictions before selection and on confirmation", async () => {
        expect(remoteItem(image, "image").disabledReason).toBeUndefined();
        expect(remoteItem(video, "image").disabledReason).toBe("图片创作仅支持参考图");
        expect(remoteItem(audio, "image").disabledReason).toBe("图片创作仅支持参考图");
        await expect(creationLibrarySelectionToAttachments([image.id, video.id], [remoteItem(image), remoteItem(video)], "image")).rejects.toThrow("图片创作仅支持参考图");
    });

    test("video creation revalidates changed model capabilities on confirmation", async () => {
        const limits = { maxImages: 1, maxVideos: 1, maxAudios: 0 };
        expect(creationLibraryDisabledReason("video", "image", limits)).toBeUndefined();
        expect(creationLibraryDisabledReason("video", "video", limits)).toBeUndefined();
        expect(remoteAssetToPickerItem(audio, undefined, true, creationLibraryDisabledReason("video", "audio", limits)).disabledReason).toBe("当前视频模型不支持参考音频");
        await expect(creationLibrarySelectionToAttachments([audio.id], [remoteItem(audio)], "video", limits)).rejects.toThrow("当前视频模型不支持参考音频");
        expect((await creationLibrarySelectionToAttachments([video.id], [remoteItem(video)], "video", limits))[0].id).toBe(`asset:${video.id}`);
    });

    test("missing, disabled and unsupported records fail explicitly", async () => {
        await expect(creationLibrarySelectionToAttachments([image.id, "missing"], [remoteItem(image)], "text")).rejects.toThrow("所选素材已不存在");
        await expect(creationLibrarySelectionToAttachments([image.id], [{ ...remoteItem(image), disabledReason: "素材不可用" }], "text")).rejects.toThrow("素材不可用");
        const text: Asset = { ...base, id: "remote-text", kind: "text", data: { content: "参考文本" } };
        expect(remoteItem(text).disabledReason).toBe("此类型素材暂不支持作为创作参考");
        await expect(creationLibrarySelectionToAttachments([text.id], [remoteAssetToPickerItem(text, undefined, true)], "text")).rejects.toThrow("此类型素材暂不支持作为创作参考");
    });

    test("plugin assets are still converted alongside remote library assets", async () => {
        const external: AssetLibraryPickerItem = {
            id: "external:eagle:image",
            title: "Eagle 图片",
            category: "external:eagle",
            kindLabel: "图片",
            external: { sourceId: "eagle", sourceName: "Eagle", item: { id: "image", title: "Eagle 图片", kind: "image", fileUrl: "https://example.com/external.png" } },
        };
        const attachments = await creationLibrarySelectionToAttachments([external.id, image.id], [remoteItem(image), external], "text");
        expect(attachments.map((item) => item.id)).toEqual([external.id, `asset:${image.id}`]);
        expect(attachments[0].url).toBe("https://example.com/external.png");
    });
});
