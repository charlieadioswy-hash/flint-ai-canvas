import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { emptyScreenWorkflow } from "../src/lib/canvas/irregular-screen-workflow";
import { ScreenSingleFramePreview, ScreenVersionReview } from "../src/pages/screen-creation/screen-version-review";
import { defaultConfig } from "../src/stores/use-config-store";

const noop = () => {};
const draft = emptyScreenWorkflow().drafts.main;
const base = { id: "base", url: "blob:original", width: 1280, height: 720, snapshot: { draft, prompt: "Hello", modelLabel: "F.1", createdAt: "2026-12-01" } };
const another = { id: "another", url: "blob:another" };
const refined = {
    id: "refined",
    url: "blob:edited",
    refinementRound: 1,
    refinementBaseId: base.id,
    refinementOutcome: "accepted" as const,
    snapshot: { ...base.snapshot, draft: { ...draft, sourceVersionId: base.id }, modelLabel: "Seedream" },
};
const controls = { results: [another, refined, base], selectedResultId: base.id, setSelectedResultId: noop, busy: false, loading: false, uploading: false, downloadResult: noop };
const review = { results: controls.results, selected: refined.id, busy: false, onSelect: noop, onDownload: noop, onEdit: noop };
const refinement = { config: defaultConfig, models: [], textModels: [], onStart: noop, onSubmitPrompt: noop, onResume: noop };

test("单帧预览展示选中版和实测尺寸，缺失版本不会误展示其他成图", () => {
    const markup = renderToStaticMarkup(<ScreenSingleFramePreview controls={controls} />);
    expect(markup).toContain('aria-label="预览版本"');
    expect(markup).toContain("F.1 · 1280 × 720 px");
    expect(markup).toContain('aria-label="放大V01 画面"');
    expect(markup).toContain('src="blob:original"');
    expect(markup).not.toContain('src="blob:another"');
    const missing = renderToStaticMarkup(<ScreenSingleFramePreview controls={{ ...controls, selectedResultId: "missing" }} />);
    expect(missing).toContain("请选择要查看的版本");
    expect(missing).not.toContain("下载成图");
    const initial = renderToStaticMarkup(<ScreenSingleFramePreview controls={{ ...controls, results: [], selectedResultId: "" }} />);
    expect(initial).toContain("生成单帧后");
});

test("精修对比左边为本次输入，右边为选中结果，交付时保留选版并隐藏精修操作", () => {
    const markup = renderToStaticMarkup(<ScreenVersionReview {...review} refinement={refinement} />);
    const pair = markup.match(/class="screen-review-pair">([\s\S]*?)<\/figure>\s*<figure>([\s\S]*?)<\/figure>/);
    expect(pair?.[1]).toContain("精修前");
    expect(pair?.[1]).toContain('src="blob:original"');
    expect(pair?.[2]).toContain("精修后");
    expect(pair?.[2]).toContain('src="blob:edited"');
    expect(markup).toContain("提交精修");
    expect(markup).not.toContain("人工自查");
    const delivery = renderToStaticMarkup(<ScreenVersionReview {...review} reviewNotice={<p>跳过扩精度</p>} />);
    expect(delivery).toContain("跳过扩精度");
    expect(delivery).not.toContain("提交精修");
    expect(delivery).not.toContain("前后对比");
    expect(delivery).toContain('aria-label="查看 V01 · 精修 1" aria-pressed="true"');
});

test("旧多轮精修画面和实际输入的上一轮比较，不误用其他单帧", () => {
    const next = { ...refined, id: "round-2", url: "blob:next", refinementRound: 2, snapshot: { ...refined.snapshot, draft: { ...draft, sourceVersionId: refined.id } } };
    const markup = renderToStaticMarkup(<ScreenVersionReview {...review} results={[another, next, refined, base]} selected={next.id} refinement={refinement} />);
    expect(markup).toContain('aria-label="放大V01 · 精修 1 精修前"');
    expect(markup).toContain('aria-label="放大V01 · 精修 2 合成图"');
});
