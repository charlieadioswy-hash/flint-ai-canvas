import { expect, test } from "bun:test";
import type { ScreenRefinementRun } from "@/lib/canvas/irregular-screen-workflow";
import { defaultConfig } from "@/stores/use-config-store";
import { runScreenRefinement, screenRefinementRegistrationRetry, type ScreenRefinementInput } from "@/services/irregular-screen-refinement";
import { ScreenRefinementRegistrationError } from "@/services/irregular-screen-refinement-media";
import type { ScreenRefinementAssessment } from "@/services/irregular-screen-refinement-task";

const asset = (key: string) => ({ storageKey: `resource:${key}`, width: 1280, height: 720 });
const base = asset("base");
const input: ScreenRefinementInput = { projectId: "project", baseVersionId: "base-version", uv: asset("uv"), mask: asset("mask"), subject: asset("subject"), frame: { width: 1280, height: 720 }, brief: "Carved wooden dancers" };
const config = defaultConfig;
const initial: ScreenRefinementRun = { imageModel: "image", textModel: "text", base, rounds: [], status: "running" };
const signal = new AbortController().signal;
const improve: ScreenRefinementAssessment = { structure: "match", content: "improve", summary: "需要丰富木刻", editPrompt: "Refine the carved hands in place." };
const unexpected = async () => {
    throw new Error("不应执行此精修操作");
};

test("先保存待编辑的提示词，用户提交后只精修一张图", async () => {
    const edits: string[] = [];
    const reviews: number[] = [];
    let saved: ScreenRefinementRun = { ...initial, manual: true, referenceMode: "multi" };
    const dependencies: Parameters<typeof runScreenRefinement>[5] = {
        assess: async (_config, _model, review) => {
            reviews.push(review.round);
            expect(review).toMatchObject({ base, uv: input.uv, referenceMode: "multi", manual: true });
            return improve;
        },
        edit: async (_config, _model, edit) => {
            expect(edit).toMatchObject({ current: base, referenceMode: "multi", manual: true, uv: input.uv, mask: input.mask, subject: input.subject });
            edits.push(edit.editPrompt);
            return asset("raw");
        },
        recoverEdit: unexpected,
        register: async (registration) => {
            expect(registration.original).toEqual(base);
            return asset("aligned");
        },
    };
    const execute = () =>
        runScreenRefinement(
            config,
            input,
            saved,
            signal,
            async (previous, next) => {
                expect(previous).toBe(saved);
                saved = next;
            },
            dependencies,
        );
    const planned = await execute();
    expect(planned).toMatchObject({ status: "awaiting-prompt", rounds: [], plan: { summary: improve.summary, editPrompt: improve.editPrompt } });
    expect(await execute()).toBe(planned);
    expect(reviews).toEqual([0]);
    expect(edits).toEqual([]);

    const editPrompt = "只提亮圆台，保留人物。";
    saved = { ...planned, status: "running", plan: undefined, rounds: [{ round: 1, editPrompt }] };
    const run = await execute();
    expect(reviews).toEqual([0, 1]);
    expect(edits).toEqual([editPrompt]);
    expect(run.bestRound).toBe(1);
    expect(run.status).toBe("complete");
    expect(run.plan).toBeUndefined();
    expect(run.rounds).toEqual([expect.objectContaining({ outcome: "accepted", editPrompt, imageModel: "image", rawImage: asset("raw"), image: asset("aligned") })]);
});

test("仅有已对位图片的检查点恢复校对时跳过生图与对位", async () => {
    const editPrompt = "保留屏幕结构，调整屏内颜色。";
    const checkpoint: ScreenRefinementRun = { ...initial, id: "image-only", referenceMode: "multi", manual: true, rounds: [{ round: 1, editPrompt, image: asset("aligned") }] };
    const result = await runScreenRefinement(config, input, checkpoint, signal, async () => {}, {
        assess: async (_config, _model, review) => {
            expect(review).toMatchObject({ current: asset("aligned"), previous: base, previousPrompt: editPrompt, round: 1 });
            return { ...improve, content: "ready" };
        },
        edit: unexpected,
        recoverEdit: unexpected,
        register: unexpected,
    });
    expect(result).toMatchObject({ status: "complete", bestRound: 1, rounds: [{ editPrompt, image: asset("aligned"), outcome: "accepted" }] });
});

test("旧版自动精修的未提交提示词会等待手动提交", async () => {
    const previous = { round: 1, editPrompt: "Lift shadows", image: asset("aligned"), outcome: "accepted" as const };
    const legacy: ScreenRefinementRun = { ...initial, id: "existing", bestRound: 1, rounds: [previous], plan: { editPrompt: improve.editPrompt!, summary: improve.summary } };
    const saved = await runScreenRefinement(config, input, legacy, signal, async () => {}, { assess: unexpected, edit: unexpected, recoverEdit: unexpected, register: unexpected });
    expect(saved).toEqual({ ...legacy, status: "awaiting-prompt" });
});

test("旧版待生成记录查无任务时，只将本轮提示词退回人工确认", async () => {
    const previous = { round: 1, editPrompt: "Lift shadows", image: asset("aligned"), outcome: "accepted" as const };
    const legacy: ScreenRefinementRun = { ...initial, summary: improve.summary, bestRound: 1, rounds: [previous, { round: 2, editPrompt: improve.editPrompt! }] };
    const checkpoint = async (before: ScreenRefinementRun, after: ScreenRefinementRun) => {
        expect(before).toBe(legacy);
        expect(after).toEqual({ ...legacy, status: "awaiting-prompt", rounds: [previous], plan: { summary: improve.summary, editPrompt: improve.editPrompt } });
    };
    const result = await runScreenRefinement(config, input, legacy, signal, checkpoint, { assess: unexpected, edit: unexpected, recoverEdit: async () => undefined, register: unexpected });
    expect(result.status).toBe("awaiting-prompt");
});

test("旧版待生成记录无法查询时，保留检查点供重试", async () => {
    const legacy: ScreenRefinementRun = { ...initial, rounds: [{ round: 1, editPrompt: improve.editPrompt! }] };
    const offline = new Error("任务查询失败");
    await expect(
        runScreenRefinement(config, input, legacy, signal, unexpected, {
            assess: unexpected,
            edit: unexpected,
            recoverEdit: async () => {
                throw offline;
            },
            register: unexpected,
        }),
    ).rejects.toBe(offline);
});

test("底图已满足需求或无法确认原始结构时不提交精修生图", async () => {
    for (const assessment of [
        { ...improve, content: "ready" as const },
        { ...improve, structure: "uncertain" as const },
    ]) {
        const run = await runScreenRefinement(config, input, initial, signal, async () => {}, {
            assess: async () => assessment,
            edit: async () => {
                throw new Error("unexpected edit");
            },
            recoverEdit: unexpected,
            register: async () => {
                throw new Error("unexpected registration");
            },
        });
        expect(run.status).toBe("complete");
        expect(run.rounds).toEqual([]);
    }
});

test("精修中断后沿用原任务，依次从生图、对位和校对进度恢复", async () => {
    let checkpoint: ScreenRefinementRun = { ...initial, id: "run-1", manual: true, rounds: [{ round: 1, editPrompt: "Brighten the platform." }] };
    const editIDs: string[] = [];
    const reviewIDs: string[] = [];
    let registrations = 0;
    const execute = () =>
        runScreenRefinement(
            config,
            input,
            checkpoint,
            signal,
            async (_previous, next) => {
                checkpoint = next;
            },
            {
                assess: async (_config, _model, review) => {
                    expect(review.round).toBe(1);
                    reviewIDs.push(review.operationId);
                    if (reviewIDs.length === 1) throw new Error("response lost during review");
                    return { ...improve, content: "ready" };
                },
                edit: async (_config, _model, edit) => {
                    editIDs.push(edit.operationId);
                    if (editIDs.length === 1) throw new Error("response lost during edit");
                    return asset("raw");
                },
                recoverEdit: unexpected,
                register: async ({ candidate }) => {
                    expect(candidate).toEqual(asset("raw"));
                    if (++registrations === 1) throw new Error("线稿读取失败");
                    return asset("aligned");
                },
            },
        );
    await expect(execute()).rejects.toThrow("response lost during edit");
    expect(checkpoint.rounds[0]?.rawImage).toBeUndefined();
    await expect(execute()).rejects.toThrow("线稿读取失败");
    expect(checkpoint.rounds[0]?.rawImage).toEqual(asset("raw"));
    expect(checkpoint.rounds[0]?.image).toBeUndefined();
    expect(checkpoint.status).toBe("running");
    expect(reviewIDs).toHaveLength(0);
    await expect(execute()).rejects.toThrow("response lost during review");
    expect(checkpoint.rounds[0]?.image).toEqual(asset("aligned"));
    const result = await execute();
    expect(editIDs).toHaveLength(2);
    expect(registrations).toBe(2);
    expect(reviewIDs).toHaveLength(2);
    expect(new Set(editIDs).size).toBe(1);
    expect(new Set(reviewIDs).size).toBe(1);
    expect(result.rounds[0]?.outcome).toBe("accepted");
});

test("同一底图的各次精修使用独立任务，旧检查点保留原任务标识", async () => {
    const operationIDs = async (run: ScreenRefinementRun) => {
        const ids: string[] = [];
        await runScreenRefinement(config, input, run, signal, async () => {}, {
            assess: async (_config, _model, review) => {
                ids.push(review.operationId);
                return review.round === 0 ? improve : { ...improve, content: "ready" };
            },
            edit: async (_config, _model, edit) => {
                expect(run.manual).toBe(true);
                ids.push(edit.operationId);
                return asset("raw");
            },
            recoverEdit: async ({ projectId, operationId }) => {
                expect(projectId).toBe(input.projectId);
                ids.push(operationId);
                return asset("raw");
            },
            register: async () => asset("aligned"),
        });
        return ids;
    };
    const pending: ScreenRefinementRun = { ...initial, rounds: [{ round: 1, editPrompt: improve.editPrompt! }] };
    const legacy = await operationIDs(pending);
    const legacyPrefix = "screen-refine:ad4ead020d667f191b830e4d532c8c59bbade6bc5edc5830131f031229e228cd";
    expect(await operationIDs(initial)).toEqual([`${legacyPrefix}:review:0`]);
    expect(legacy).toEqual([`${legacyPrefix}:edit:1`, `${legacyPrefix}:review:1`]);
    const first = await operationIDs({ ...pending, id: "run-1", manual: true });
    const second = await operationIDs({ ...pending, id: "run-2", manual: true });
    expect(new Set([...legacy, ...first, ...second]).size).toBe(6);
});

test("首次手写的画面调整只出一张图，对位失败后复用原图校对", async () => {
    const editPrompt = "把熊猫移到前景";
    const pending: ScreenRefinementRun = { ...initial, id: "first-edit", referenceMode: "multi", manual: true, editMode: "composition", rounds: [{ round: 1, editPrompt }] };
    const run = await runScreenRefinement(config, input, pending, signal, async () => {}, {
        assess: async () => {
            throw new Error("未能对齐的图片不能进入评估");
        },
        edit: async (_config, _model, input) => {
            expect(input).toMatchObject({ editMode: "composition", editPrompt, current: base });
            return asset("raw");
        },
        recoverEdit: unexpected,
        register: async () => {
            throw new ScreenRefinementRegistrationError("精修画幅不匹配");
        },
    });
    expect(run.status).toBe("failed");
    expect(run.bestRound).toBeUndefined();
    expect(run.base).toEqual(base);
    expect(run.rounds[0]).toMatchObject({ outcome: "rejected", rawImage: asset("raw"), summary: "精修画幅不匹配" });
    expect(screenRefinementRegistrationRetry({ ...run, rounds: pending.rounds })).toBeUndefined();
    const retry = screenRefinementRegistrationRetry(run)!;
    expect(retry).toMatchObject({ id: "first-edit", status: "running" });
    const result = await runScreenRefinement(config, input, retry, signal, async () => {}, {
        edit: unexpected,
        recoverEdit: unexpected,
        register: async ({ candidate }) => {
            expect(candidate).toEqual(asset("raw"));
            return asset("aligned");
        },
        assess: async (_config, _model, input) => {
            expect(input).toMatchObject({ round: 1, editMode: "composition", previousPrompt: editPrompt, current: asset("aligned") });
            return { ...improve, content: "ready" };
        },
    });
    expect(result).toMatchObject({ status: "complete", bestRound: 1, rounds: [{ editPrompt, outcome: "accepted" }] });
    expect(screenRefinementRegistrationRetry(result)).toBeUndefined();
});

test("自由精修按原始分辨率保存，不对位和校对", async () => {
    const original = { ...asset("untouched"), width: 3072, height: 1728 };
    const result = await runScreenRefinement(config, input, { ...initial, manual: true, referenceMode: "free", textModel: "", rounds: [{ round: 1, editPrompt: "加强光影" }] }, signal, async () => {}, {
        edit: async (_config, _model, request) => {
            expect(request.editPrompt).toBe("加强光影");
            for (const key of ["brief", "mask", "uv", "subject", "editMode"]) expect(request).not.toHaveProperty(key);
            return original;
        },
        register: unexpected,
        assess: unexpected,
        recoverEdit: unexpected,
    });
    expect(result.status).toBe("complete");
    expect(result.rounds[0].image).toEqual(original);
    expect(result.bestRound).toBe(1);
});
