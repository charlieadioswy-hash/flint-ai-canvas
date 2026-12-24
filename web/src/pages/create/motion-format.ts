import type { MotionPlan } from "./motion-plan";
export const formats = { "16:9": [1920, 1080], "9:16": [1080, 1920], "4:3": [1440, 1080], "3:4": [1080, 1440], "21:9": [1904, 816], "1:1": [1080, 1080] } as const;
export type FilmRatio = keyof typeof formats;
export const ratios = Object.keys(formats) as FilmRatio[];
export function formatPlan(plan: MotionPlan, ratio: FilmRatio, duration: number) {
    if (!Number.isInteger(duration) || duration < 5 || duration > 60 || !ratios.includes(ratio)) throw Error("画幅或时长无效");
    const total = plan.scenes.reduce((sum, s) => sum + s.seconds, 0);
    let elapsed = 0,
        edge = 0;
    const scenes = plan.scenes.map((scene, i) => {
        elapsed += scene.seconds;
        const end = Math.max(edge + 1, Math.min(duration - 2 + i, Math.round((elapsed * duration) / total)));
        const seconds = end - edge;
        edge = end;
        return { ...scene, seconds };
    });
    return { ...plan, ratio, duration, scenes };
}
export const clock = (n: number) => `${String(Math.floor(n / 60)).padStart(2, "0")}:${String(Math.floor(n % 60)).padStart(2, "0")}`;
