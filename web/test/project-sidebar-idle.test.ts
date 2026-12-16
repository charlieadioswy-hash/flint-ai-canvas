import { expect, test } from "bun:test";
import { resolve } from "node:path";

test("短剧制作支持返回列表和首页，并保留侧栏开关、闲置收起、键盘和移动端交互", () => {
    const result = Bun.spawnSync([process.execPath, "test", "./test/fixtures/project-sidebar-idle.harness.tsx"], { cwd: resolve(import.meta.dir, ".."), timeout: 15_000 });
    const output = new TextDecoder().decode(result.stdout) + new TextDecoder().decode(result.stderr);
    expect(result.exitCode, output).toBe(0);
    expect(output).toContain("10 pass");
    expect(output).toContain("0 fail");
}, 20_000);
