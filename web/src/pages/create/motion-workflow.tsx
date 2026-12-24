import { Check, Circle, LoaderCircle, Minus } from "lucide-react";
import type { MotionProject } from "./motion-project";

export type MotionStep = "plan" | "images" | "review" | null;

type Props = {
    item: MotionProject;
    step: MotionStep;
    shots: HTMLImageElement[];
    fallback: boolean;
    progress: number | null;
};

export function MotionWorkflow({ item, step, shots, fallback, progress }: Props) {
    const directed = Boolean(item.imageModel) || step === "plan";
    const full = shots.length === 3;
    const ready = !directed || full || fallback;
    const reviewed = item.reviewed ?? item.messages.some((m) => m.role === "assistant" && m.text.startsWith("已调用") && m.text.includes("视觉检查"));
    const steps = [
        { label: directed ? "AI 分镜" : "脚本编排", active: step === "plan", done: true },
        { label: directed ? `画面生成 ${shots.length}/3` : "本机素材", active: step === "images", done: !directed || full, skip: fallback && !full },
        { label: "视觉检查", active: step === "review", done: reviewed, skip: ready && !reviewed },
        { label: progress !== null ? `导出 ${Math.round(progress * 100)}%` : "合成成片", active: progress !== null, done: ready && !step },
    ];
    const current = steps.findIndex((s) => s.active);
    return (
        <section className="fm-workflow" aria-label="视频制作流程">
            <ol>
                {steps.map((s, i) => {
                    const pending = current >= 0 && i > current;
                    const state = s.active ? "active" : pending ? "pending" : s.skip ? "skip" : s.done ? "done" : "pending";
                    const Icon = state === "active" ? LoaderCircle : state === "done" ? Check : state === "skip" ? Minus : Circle;
                    return (
                        <li key={i} data-state={state} aria-current={s.active ? "step" : undefined}>
                            <Icon size={14} aria-hidden="true" className={s.active ? "animate-spin" : undefined} />
                            <span className="sr-only">{{ active: "进行中", pending: "待处理", done: "已完成", skip: "已跳过" }[state]}</span>
                            {s.label}
                            {state === "skip" && (i === 1 ? " · 动画补位" : " · 跳过")}
                        </li>
                    );
                })}
            </ol>
            {shots.length > 0 && (
                <div className="fm-stills">
                    {shots.map((shot, i) => (
                        <img key={shot.src} src={shot.src} alt={`分镜 ${i + 1}`} />
                    ))}
                </div>
            )}
        </section>
    );
}
