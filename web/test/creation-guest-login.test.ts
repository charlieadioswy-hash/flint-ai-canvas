import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// 执行真实页面的入口回调，确认鉴权发生在上传、素材读取和画布创建之前。
function callback(file: string, name: string, scope: Record<string, unknown>) {
    const source = readFileSync(new URL(`../src/pages/create/${file}`, import.meta.url), "utf8");
    const match = source.match(new RegExp(`    const ${name} = (?:useCallback\\(\\s*)?((?:async )?\\([^\\n]*?\\) => \\{[\\s\\S]*?\\n +\\})(?:;|,\\s*\\[)`));
    if (!match) throw new Error(`Missing callback: ${name}`);
    const js = new Bun.Transpiler({ loader: "ts" }).transformSync(`const handler = ${match[1]};`);
    return new Function(...Object.keys(scope), js + "; return handler;")(...Object.values(scope));
}

function environment(user: unknown = null) {
    const events: unknown[] = [];
    const scope = {
        useUserStore: { getState: () => ({ user }) },
        setLibraryOpen: (open: boolean) => events.push(["library", open]),
        openAuth: (options: unknown) => events.push(["auth", options]),
    };
    return { events, scope, requireCreationLogin: callback("index.tsx", "requireCreationLogin", scope) };
}

test("游客打开素材库、上传、确认选择和拖入替换均进入登录且不执行后续操作", async () => {
    for (const [name, args] of [
        ["openReferenceLibrary", []],
        ["uploadLibraryAssets", [[]]],
        ["handleLibrarySelect", [[], []]],
        ["replaceReferenceFromFiles", ["reference", []]],
    ] as const) {
        const env = environment();
        const handler = callback("index.tsx", name, { ...env.scope, requireCreationLogin: env.requireCreationLogin });
        await handler(...args);
        expect(env.events).toEqual([
            ["library", false],
            ["auth", { preferDialog: true }],
        ]);
    }
});

test("已登录用户正常打开素材库", () => {
    const env = environment({ id: "user" });
    callback("index.tsx", "openReferenceLibrary", { ...env.scope, requireCreationLogin: env.requireCreationLogin })();
    expect(env.events).toEqual([["library", true]]);
});

test("游客启动 Agent 先登录，不创建画布或进入错误状态", async () => {
    const env = environment();
    await callback("creation-agent-entry.tsx", "start", { ...env.scope, lock: { current: false } })();
    expect(env.events).toEqual([["auth", { preferDialog: true }]]);
});

test("首页 Agent 空内容不跳转，发送携带技能与文件并阻止重复提交", async () => {
    const env = environment({ id: "owner" });
    const file = new File(["image"], "ref.png");
    const scope = {
        ...env.scope,
        lock: { current: false },
        created: { current: null },
        active: true,
        style: { title: "已选画风", prompt: "来自画风库的描述" },
        AGENT_PROMPT_MAX_CHARS: 16000,
        loadingAsset: false,
        userIdAtRender: "owner",
        hydrated: true,
        hasRemoteUserDataSyncSession: () => true,
        model: "platform::text",
        modelIssue: "",
        canUseSkills: true,
        selected: ["board"],
        files: [{ file, id: "ref", url: "blob:preview" }],
        setBusy: () => {},
        setError: () => {},
        t: (s: string) => s,
        useCanvasStore: {
            getState: () => ({
                createDraftProject: () => {
                    env.events.push("draft");
                    return "one";
                },
            }),
        },
        queueCanvasAgentEntry: (id: string, d: unknown) => env.events.push([id, d]),
        canvasDraftNavigationState: () => ({}),
        workspacePath: (s: string) => s,
        navigate: (path: string) => env.events.push(path),
    };
    await callback("creation-agent-entry.tsx", "start", { ...scope, text: "   " })();
    expect(env.events).toEqual([]);
    const go = callback("creation-agent-entry.tsx", "start", { ...scope, text: "  设计分镜  " });
    await go();
    await go();
    expect(env.events).toEqual(["draft", ["one", { model: "platform::text", text: "设计分镜\n\n已选画风\n来自画风库的描述", skillIds: ["board"], files: [{ file, id: "ref" }], autoSubmit: true }], "/canvas/one?agent=1"]);
});
