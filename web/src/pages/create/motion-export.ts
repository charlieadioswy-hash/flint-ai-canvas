import type { MotionProject } from "./motion-project";
import { exportMotion } from "./motion-render";

export function renderProject({ plan, files, frames }: MotionProject, images: HTMLImageElement[], progress: (value: number) => void, signal: AbortSignal, onAudio?: (enabled: boolean) => void): Promise<Blob> {
    signal.throwIfAborted();
    if (typeof OffscreenCanvas === "undefined" || typeof Worker === "undefined") return exportMotion(plan, images, progress, signal, onAudio);
    return new Promise((resolve, reject) => {
        const worker = new Worker(new URL("./motion-render.worker.ts", import.meta.url), { type: "module" });
        const close = () => {
            signal.removeEventListener("abort", abort);
            worker.terminate();
        };
        const abort = () => {
            close();
            reject(signal.reason);
        };
        signal.addEventListener("abort", abort, { once: true });
        worker.onerror = (event) => {
            close();
            reject(Error(event.message || "渲染线程异常，请重试"));
        };
        worker.onmessage = ({ data }) => {
            if (typeof data.progress === "number") {
                progress(data.progress);
                return;
            }
            close();
            if (data.blob instanceof Blob) {
                onAudio?.(data.audio);
                resolve(data.blob);
            } else reject(Error(data.error || "未生成视频"));
        };
        try {
            worker.postMessage({ plan, files: frames?.length ? [files[0] ?? null, files[1] ?? null, ...frames.map((f) => f.file)] : files });
        } catch (e) {
            close();
            reject(e);
        }
    });
}
