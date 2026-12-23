import { exportMotion } from "./motion-render";
import type { MotionPlan } from "./motion-plan";
// 仅执行内置渲染器。输入只含三幕分镜与本地图片，不传用户配置、凭据或对话历史。
self.onmessage = async ({ data }: MessageEvent<{ plan: MotionPlan; files: (File | null)[] }>) => {
    const images: ImageBitmap[] = [];
    try {
        for (const [i, file] of data.files.entries()) if (file) images[i] = await createImageBitmap(file);
        let audio = false;
        const blob = await exportMotion(
            data.plan,
            images,
            (progress) => self.postMessage({ progress }),
            new AbortController().signal,
            (enabled) => {
                audio = enabled;
            },
        );
        self.postMessage({ blob, audio });
    } catch (err) {
        self.postMessage({ error: err instanceof Error ? err.message : "本机渲染失败" });
    } finally {
        for (const image of images) image?.close();
    }
};
