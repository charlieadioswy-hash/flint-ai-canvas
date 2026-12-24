import { expect, test } from "bun:test";
import { apiBaseURL, apiClient } from "../src/services/api/request";
import { clearResourceAccessCache, getResourceBlob } from "../src/services/api/resources";

test("图片处理跳过云端预览缓存，音视频和平台资源保留原有缓存与凭证策略", async () => {
    const adapter = apiClient.defaults.adapter;
    const originalFetch = globalThis.fetch;
    const backendOrigin = URL.canParse(apiBaseURL) ? new URL(apiBaseURL).origin : "";
    const image = { bypassPreviewCache: true };
    const cases = [
        { id: "edit", delivery: "origin", url: "https://oss.example.test/edit.png", options: image, credentials: "omit", cache: "no-store" },
        { id: "mask", delivery: "cdn", url: "https://cdn.example.test/mask.png", options: image, credentials: "omit", cache: "no-store" },
        { id: "video", delivery: "origin", url: "https://oss.example.test/video.mp4", credentials: "omit", cache: "default" },
        { id: "audio", delivery: "cdn", url: "https://cdn.example.test/audio.mp3", credentials: "omit", cache: "default" },
        { id: "base", delivery: "platform-local", url: "/api/public/resources/base/file?signature=test", options: image, credentials: "omit", cache: "default" },
        { id: "private", delivery: "platform-proxy", url: "/api/resources/private/file", options: image, credentials: "include", cache: "no-store" },
    ];
    try {
        for (const { id: resourceId, delivery, url, options, credentials, cache } of cases) {
            apiClient.defaults.adapter = async (config) => {
                expect(config.url).toBe("/resources/access");
                expect(JSON.parse(config.data)).toEqual([{ resourceId, purpose: "browser-process", variant: "original" }]);
                const items = [{ resourceId, access: { resourceId, delivery, url } }];
                return { config, headers: {}, status: 200, statusText: "OK", data: { code: 0, data: { items } } };
            };
            globalThis.fetch = (async (input, init) => {
                expect(input).toBe(url.startsWith("/") ? backendOrigin + url : url);
                expect(init).toMatchObject({ mode: "cors", credentials, cache });
                return new Response("image");
            }) as typeof fetch;
            const blob = await getResourceBlob("resource:" + resourceId, "browser-process", options);
            expect(await blob?.text()).toBe("image");
        }
    } finally {
        globalThis.fetch = originalFetch;
        apiClient.defaults.adapter = adapter;
        clearResourceAccessCache();
    }
});
