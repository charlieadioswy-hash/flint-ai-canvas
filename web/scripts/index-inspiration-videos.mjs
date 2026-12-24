// 老内容包只保留封面。按从旧到新的顺序传入 LearnPrompt/awesome-seedance 的 data/cases.json。
import { readFileSync, writeFileSync } from "node:fs";
const paths = process.argv.slice(2);
if (!paths.length) throw new Error("请传入 cases.json 文件路径");
const videos = new Map();
for (const path of paths) {
    const data = JSON.parse(readFileSync(path, "utf8"));
    for (const { slug, mediaType, mediaUrl } of data.cases ?? data) {
        if (!slug) continue;
        const prefix = "https://media.goodcase.ai/";
        if (mediaType === "video" && mediaUrl?.startsWith(prefix) && mediaUrl.endsWith(".mp4")) {
            videos.set("seedance:" + slug, mediaUrl.slice(prefix.length));
        } else videos.delete("seedance:" + slug);
    }
}
if (!videos.size) throw new Error("没有可用的视频地址");
writeFileSync(new URL("../src/lib/inspirations/video-paths.json", import.meta.url), JSON.stringify(Object.fromEntries([...videos].sort()), null, 2) + "\n");
