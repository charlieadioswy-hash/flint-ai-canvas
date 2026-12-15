import { expect, test } from "bun:test";
import { resolve } from "node:path";

test("异形屏 Agent 对话保留待采用建议，保护手改和切换中的草稿", () => {
    const result = Bun.spawnSync([process.execPath, "test", "./test/fixtures/screen-agent-panel.harness.tsx"], { cwd: resolve(import.meta.dir, ".."), timeout: 60000 });
    const output = new TextDecoder().decode(result.stdout) + new TextDecoder().decode(result.stderr);
    expect(result.exitCode, output).toBe(0);
    expect(output).toContain("0 fail");
}, 60000);
