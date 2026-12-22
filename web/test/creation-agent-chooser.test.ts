import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { filterHomeStyles, homeStyles, skillGuides } from "../src/pages/create/creation-agent-catalog";

test("首页选款有独立风格和示例，技能对应内置目录，支持按画面质感筛选", async () => {
    const catalog: { key: string }[] = await Bun.file(resolve(import.meta.dir, "../../backend/builtin/curated/manifest.json")).json();
    const ids = new Set(catalog.map((s) => s.key));
    for (const guide of skillGuides) expect(ids.has(guide.skillId)).toBeTrue();
    expect(new Set(homeStyles.map((s) => s.id)).size).toBe(homeStyles.length);
    expect(new Set(homeStyles.map((s) => s.prompt)).size).toBe(homeStyles.length);
    expect(filterHomeStyles("影像", " 35MM ").map((s) => s.title)).toEqual(["雨夜电影"]);
    expect(filterHomeStyles("商业", "35mm")).toEqual([]);
});

test("首页技能和风格在真实 Agent 输入框中联动", () => {
    const result = Bun.spawnSync([process.execPath, "test", "./test/fixtures/creation-agent-chooser.harness.tsx"], { cwd: resolve(import.meta.dir, ".."), timeout: 15_000 });
    const output = new TextDecoder().decode(result.stdout) + new TextDecoder().decode(result.stderr);
    expect(result.exitCode, output).toBe(0);
    expect(output).toContain("3 pass");
}, 20_000);
