import { expect, test } from "bun:test";
import { resolve } from "node:path";

test("画布快捷键保护浮层交互，关闭后恢复画布操作", () => {
    const result = Bun.spawnSync([process.execPath, "test", "./test/fixtures/canvas-keyboard.harness.tsx"], { cwd: resolve(import.meta.dir, ".."), timeout: 30000 });
    const output = new TextDecoder().decode(result.stdout) + new TextDecoder().decode(result.stderr);
    expect(result.exitCode, output).toBe(0);
    expect(output).toContain("0 fail");
}, 35000);
