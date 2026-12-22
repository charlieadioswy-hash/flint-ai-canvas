import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

test("首页文本不展示流式或思考选项，始终请求流式和模型默认强度", () => {
    const composer = readFileSync(new URL("../src/pages/create/creation-workspace.tsx", import.meta.url), "utf8");
    const page = readFileSync(new URL("../src/pages/create/index.tsx", import.meta.url), "utf8");
    expect(composer).not.toContain("ThinkingLevelSlider");
    expect(composer).not.toContain("流式");
    expect(page).not.toContain("creation.composer.text-");
    expect(page).toContain("streamText: true");
    expect(page).toContain('thinkingLevel: "auto"');
});

test("Agent chat composer exposes the same thinking control as settings", () => {
    const parts = readFileSync(new URL("../src/components/canvas/canvas-cloud-agent-panel-parts.tsx", import.meta.url), "utf8");
    const composer = parts.slice(parts.indexOf("export function ComposerControls("), parts.indexOf("export function ApprovalCard("));
    expect(composer).toContain("<ThinkingLevelSlider");
    expect(composer).toContain("onChange={onReasoningModeChange}");
    expect(composer).toContain('className="agent-thinking-popover"');
    expect(composer).toContain('className="agent-thinking-trigger"');
    expect(composer).toContain("aria-expanded={thinkingOpen}");
    expect(composer).not.toContain('className="agent-composer-thinking"');
    const panel = readFileSync(new URL("../src/components/canvas/canvas-cloud-agent-panel.tsx", import.meta.url), "utf8");
    const wiring = panel.slice(panel.indexOf("<ComposerControls"));
    expect(wiring).toContain("reasoningMode={reasoningMode}");
    expect(wiring).toContain("onReasoningModeChange={setReasoningMode}");
});
