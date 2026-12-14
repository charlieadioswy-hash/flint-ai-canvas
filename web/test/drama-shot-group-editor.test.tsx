import { expect, test } from "bun:test";
import { resolve } from "node:path";

test("多镜头编辑器保存当前镜头、按组报价与加载历史", () => {
    const result = Bun.spawnSync([process.execPath, "test", "./test/fixtures/drama-shot-group-editor.harness.tsx"], { cwd: resolve(import.meta.dir, ".."), timeout: 15_000 });
    const output = new TextDecoder().decode(result.stdout) + new TextDecoder().decode(result.stderr);
    expect(result.exitCode, output).toBe(0);
    expect(output).toContain("18 pass");
}, 20_000);
