import { expect, test } from "bun:test";
import { resolve } from "node:path";

test("the canvas layer editor resizes, reorders, and configures generation references", () => {
    const result = Bun.spawnSync([process.execPath, "test", "./test/fixtures/canvas-image-layer-editor.harness.tsx"], { cwd: resolve(import.meta.dir, ".."), timeout: 30000 });
    const output = new TextDecoder().decode(result.stdout) + new TextDecoder().decode(result.stderr);
    expect(result.exitCode, output).toBe(0);
    expect(output).toContain("1 pass");
}, 35000);
