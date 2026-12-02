import { expect, test } from "bun:test";
import { resolve } from "node:path";

test("异形屏画面提示词支持手动编辑、AI 优化及恢复分步描述", () => {
    const result = Bun.spawnSync([process.execPath, "test", "./test/fixtures/screen-wizard-prompt-editor.harness.tsx"], { cwd: resolve(import.meta.dir, ".."), timeout: 60000 });
    const output = new TextDecoder().decode(result.stdout) + new TextDecoder().decode(result.stderr);
    expect(result.exitCode, output).toBe(0);
    expect(output).toContain("0 fail");
}, 60000);
