import { expect, test } from "bun:test";
import { resolve } from "node:path";
test("空画布真实输入、跨画布草稿及快捷入口在独立 DOM 中通过", () => {
    const result = Bun.spawnSync([process.execPath, "test", "./test/fixtures/canvas-freeform-entry.harness.tsx"], { cwd: resolve(import.meta.dir, ".."), timeout: 20000 });
    const log = new TextDecoder().decode(result.stdout) + new TextDecoder().decode(result.stderr);
    expect(result.exitCode, log).toBe(0);
    expect(log).toContain("1 pass");
    expect(log).toContain("0 fail");
}, 25000);
