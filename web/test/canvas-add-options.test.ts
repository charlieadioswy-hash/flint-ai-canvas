import { expect, test } from "bun:test";
import { resolve } from "node:path";
import "../src/lib/plugins/builtin/ai-art-critique";
import { getAddNodeMenuCommands, resolveAddNodeMenuCommands, type AddNodeMenuContext } from "../src/lib/canvas/tool-registry";

const context: AddNodeMenuContext = {
    workspaceMode: "professional",
    isProjectLinked: false,
    enabledPluginIds: new Set(["ai-art-critique"]),
    handlers: { onOpenPoseLibrary: () => {} } as AddNodeMenuContext["handlers"],
};

function visible(overrides: Partial<AddNodeMenuContext> = {}) {
    return resolveAddNodeMenuCommands({ ...context, ...overrides }).map(({ id }) => id);
}

test("自由画布的每个添加选项都可独立关闭和恢复，包括使用相同节点类型的入口", () => {
    const all = getAddNodeMenuCommands().map(({ id }) => id);
    expect(all).toContain("structure-control-image");
    expect(all).toContain("ai-art-critique");
    expect(all).toContain("workflow");
    expect(all).toContain("style");
    expect(all).toContain("upload");
    expect(visible()).toEqual(all);
    for (const id of all) {
        expect(visible({ addOptions: { [id]: false } })).toEqual(all.filter((other) => other !== id));
        expect(visible({ addOptions: { [id]: true } })).toEqual(all);
    }
    expect(visible({ addOptions: Object.fromEntries(all.map((id) => [id, false])) })).toEqual([]);
});

test("开放选项不会覆盖精简模式、项目关联、插件和处理程序限制", () => {
    const commands = visible({
        addOptions: { workflow: true, frame: true, assets: true, "ai-art-critique": true, "pose-library": true },
        isProjectLinked: true,
        workspaceMode: "simple",
        enabledPluginIds: new Set(),
        handlers: {} as AddNodeMenuContext["handlers"],
    });
    for (const id of ["workflow", "frame", "assets", "ai-art-critique", "pose-library"]) expect(commands).not.toContain(id);
    expect(commands).toContain("image");
});

test("管理后台自由画布开关与连线创建交互", () => {
    const result = Bun.spawnSync([process.execPath, "test", "./test/fixtures/canvas-add-options.harness.tsx"], { cwd: resolve(import.meta.dir, ".."), timeout: 20000 });
    const log = new TextDecoder().decode(result.stdout) + new TextDecoder().decode(result.stderr);
    expect(result.exitCode, log).toBe(0);
}, 25000);
