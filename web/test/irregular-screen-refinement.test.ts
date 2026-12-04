import { expect, test } from "bun:test";
import type { ScreenRefinementRun } from "@/lib/canvas/irregular-screen-workflow";
import type { AiConfig } from "@/stores/use-config-store";
import { runScreenRefinement, type ScreenRefinementInput } from "@/services/irregular-screen-refinement";
import { ScreenRefinementRegistrationError } from "@/services/irregular-screen-refinement-media";
import type { ScreenRefinementAssessment } from "@/services/irregular-screen-refinement-task";

const asset = (key: string) => ({ storageKey: `resource:${key}`, width: 1280, height: 720 });
const base = asset("base");
const input: ScreenRefinementInput = { projectId: "project", baseVersionId: "base-version", uv: asset("uv"), mask: asset("mask"), subject: asset("subject"), frame: { width: 1280, height: 720 }, brief: "Carved wooden dancers" };
const config = {} as AiConfig;
const initial: ScreenRefinementRun = { imageModel: "image", textModel: "text", base, rounds: [], status: "running" };
const signal = new AbortController().signal;
const improve: ScreenRefinementAssessment = { structure: "match", content: "improve", summary: "需要丰富木刻", editPrompt: "Refine the carved hands in place." };

test("精修最多三轮，并只从上一次通过审查的画面继续", async () => {
    const edits: string[] = [];
    const reviews: number[] = [];
    const checkpoints: ScreenRefinementRun[] = [];
    const run = await runScreenRefinement(
        config,
        input,
        { ...initial, referenceMode: "multi" },
        signal,
        async (_previous, next) => {
            checkpoints.push(next);
        },
        {
            assess: async (_config, _model, review) => {
                reviews.push(review.round);
                expect(review.base).toEqual(base);
                expect(review.uv).toEqual(input.uv);
                expect(review.referenceMode).toBe("multi");
                if (review.round === 2) return { ...improve, structure: "drift", content: "ready", summary: "圆台移动" };
                if (review.round === 3) return { ...improve, content: "worse", summary: "木偶缩小" };
                return improve;
            },
            edit: async (_config, _model, edit) => {
                expect(checkpoints.at(-1)?.rounds).toHaveLength(edits.length + 1);
                expect(edit).toMatchObject({ referenceMode: "multi", uv: input.uv, mask: input.mask, subject: input.subject });
                edits.push(edit.current.storageKey);
                return asset(`edit-${edits.length}`);
            },
            register: async (registration) => {
                expect(registration.original).toEqual(base);
                return asset(`aligned-${edits.length}`);
            },
        },
    );
    expect(reviews).toEqual([0, 1, 2, 3]);
    expect(edits).toEqual(["resource:base", "resource:aligned-1", "resource:aligned-1"]);
    expect(run.bestRound).toBe(1);
    expect(run.status).toBe("complete");
    expect(run.plan).toBeUndefined();
    expect(run.rounds.map(({ outcome }) => outcome)).toEqual(["accepted", "rejected", "rejected"]);
    expect(run.rounds.map(({ imageModel }) => imageModel)).toEqual(["image", "image", "image"]);
    expect(run.rounds.map(({ rawImage, image }) => [rawImage?.storageKey, image?.storageKey])).toEqual([
        ["resource:edit-1", "resource:aligned-1"],
        ["resource:edit-2", "resource:aligned-2"],
        ["resource:edit-3", "resource:aligned-3"],
    ]);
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
            register: async () => {
                throw new Error("unexpected registration");
            },
        });
        expect(run.status).toBe("complete");
        expect(run.rounds).toEqual([]);
    }
});

test("刷新后沿用同一提交身份，已保存的图只继续评审", async () => {
    let checkpoint: ScreenRefinementRun = { ...initial, id: "run-1" };
    const editIDs: string[] = [];
    const reviewIDs: string[] = [];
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
                    if (!review.round) return improve;
                    reviewIDs.push(review.operationId);
                    if (reviewIDs.length === 1) throw new Error("response lost during review");
                    return { ...improve, content: "ready" };
                },
                edit: async (_config, _model, edit) => {
                    editIDs.push(edit.operationId);
                    if (editIDs.length === 1) throw new Error("response lost during edit");
                    return asset("raw");
                },
                register: async () => asset("aligned"),
            },
        );
    await expect(execute()).rejects.toThrow("response lost during edit");
    expect(checkpoint.rounds[0]?.rawImage).toBeUndefined();
    await expect(execute()).rejects.toThrow("response lost during review");
    expect(checkpoint.rounds[0]?.image).toEqual(asset("aligned"));
    const result = await execute();
    expect(editIDs).toHaveLength(2);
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
                ids.push(edit.operationId);
                return asset("raw");
            },
            register: async () => asset("aligned"),
        });
        return ids;
    };
    const legacy = await operationIDs(initial);
    const legacyPrefix = "screen-refine:ad4ead020d667f191b830e4d532c8c59bbade6bc5edc5830131f031229e228cd";
    expect(legacy).toEqual([`${legacyPrefix}:review:0`, `${legacyPrefix}:edit:1`, `${legacyPrefix}:review:1`]);
    const first = await operationIDs({ ...initial, id: "run-1" });
    const second = await operationIDs({ ...initial, id: "run-2" });
    expect(new Set([...legacy, ...first, ...second]).size).toBe(9);
});

test("画幅不匹配时保留供应商原图，底图仍用于交付", async () => {
    const run = await runScreenRefinement(config, input, initial, signal, async () => {}, {
        assess: async (_config, _model, review) => {
            expect(review.round).toBe(0);
            return improve;
        },
        edit: async () => asset("raw"),
        register: async () => {
            throw new ScreenRefinementRegistrationError("精修画幅不匹配");
        },
    });
    expect(run.status).toBe("failed");
    expect(run.bestRound).toBeUndefined();
    expect(run.base).toEqual(base);
    expect(run.rounds[0]).toMatchObject({ outcome: "rejected", rawImage: asset("raw"), summary: "精修画幅不匹配" });
});
