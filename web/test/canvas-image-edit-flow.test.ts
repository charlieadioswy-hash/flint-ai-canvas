import { expect, test } from "bun:test";
import { resolve } from "node:path";

test("image editing, new layer reservations and recovery pass in isolation", () => {
    const result = Bun.spawnSync([process.execPath, "test", "./test/fixtures/canvas-image-edit.harness.tsx"], { cwd: resolve(import.meta.dir, ".."), timeout: 30000 });
    const output = new TextDecoder().decode(result.stdout) + new TextDecoder().decode(result.stderr);
    expect(result.exitCode, output).toBe(0);
    expect(output).toContain("3 pass");
}, 30000);
