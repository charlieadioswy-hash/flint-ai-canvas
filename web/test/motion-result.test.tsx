import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MotionResult } from "@/pages/create/motion-result";
import { MotionWorkflow } from "@/pages/create/motion-workflow";
import { localMotionPlan } from "@/pages/create/motion-plan";

test("制作流程按真实素材数量和检查结果显示当前步骤", () => {
    const item = { id: "sample", imageModel: "image", messages: [], plan: localMotionPlan("清晨", "手表"), versions: [], files: [], updated: 1 };
    const shots = ["one", "two", "three"].map((src) => ({ src }) as HTMLImageElement);
    const working = renderToStaticMarkup(<MotionWorkflow item={item} step="images" shots={shots.slice(0, 1)} fallback={false} progress={null} />);
    expect(working).toContain("画面生成 1/3");
    expect(working).toContain('aria-current="step"');
    expect(working.match(/data-state="pending"/g)).toHaveLength(2);
    const skipped = renderToStaticMarkup(<MotionWorkflow item={item} step={null} shots={shots} fallback={false} progress={null} />);
    expect(skipped).toContain('data-state="skip"');
    const exporting = renderToStaticMarkup(<MotionWorkflow item={{ ...item, reviewed: true }} step={null} shots={shots} fallback={false} progress={0.57} />);
    expect(exporting).toContain("导出 57%");
    expect(exporting.match(/data-state="done"/g)).toHaveLength(3);
});

test("对话内成片保留下载、播放和旧工程时长，科普隐藏声音开关", () => {
    const base = localMotionPlan("轻盈，清澈", "耳机");
    for (const kind of ["ad", "science"] as const) {
        const plan = { ...base, kind, duration: undefined, ratio: undefined };
        const html = renderToStaticMarkup(<MotionResult plan={plan} images={[]} download={() => {}} />);
        expect(html).toContain("播放成片");
        expect(html).toContain("放大播放成片");
        expect(html).toContain("播放进度");
        expect(html).toContain("关闭播放");
        expect(html).toContain("下载成片");
        expect(html).toContain("15 秒");
        expect(html).toContain("16:9");
        expect(html.includes("开启声音")).toBe(kind === "ad");
        expect(html).not.toContain("<li>");
        expect(html).not.toContain(plan.scenes[0].title);
    }
});
