import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";
import type { IrregularScreenImage } from "@/lib/canvas/irregular-screen-domain";
import { MAX_SCREEN_REFINEMENT_ROUNDS, type ScreenRefinementRound, type ScreenRefinementRun } from "@/lib/canvas/irregular-screen-workflow";
import type { AiConfig } from "@/stores/use-config-store";
import { assessScreenRefinement, canContinueScreenRefinement, editScreenRefinement, type ScreenRefinementAssessment } from "./irregular-screen-refinement-task";
import { registerScreenRefinementCandidate, ScreenRefinementRegistrationError } from "./irregular-screen-refinement-media";

export type ScreenRefinementInput = {
    projectId: string;
    baseVersionId: string;
    brief: string;
    uv: IrregularScreenImage;
    mask?: IrregularScreenImage;
    subject?: IrregularScreenImage;
    frame: { width: number; height: number };
};

type ScreenRefinementDependencies = {
    assess: typeof assessScreenRefinement;
    edit: typeof editScreenRefinement;
    register: typeof registerScreenRefinementCandidate;
};

const defaults = { assess: assessScreenRefinement, edit: editScreenRefinement, register: registerScreenRefinementCandidate };

type SaveCheckpoint = (previous: ScreenRefinementRun, next: ScreenRefinementRun) => Promise<void>;

export async function runScreenRefinement(config: AiConfig, input: ScreenRefinementInput, initial: ScreenRefinementRun, signal: AbortSignal, save: SaveCheckpoint, dependencies: ScreenRefinementDependencies = defaults) {
    let run = initial;
    const checkpoint = async (next: ScreenRefinementRun) => {
        signal.throwIfAborted();
        await save(run, next);
        signal.throwIfAborted();
        run = next;
    };
    // Preserve the two-part identity for older checkpoints so they can recover their submitted tasks.
    const identity = [input.projectId, input.baseVersionId];
    if (initial.id) identity.push(initial.id);
    const digest = bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(identity))));
    const operationID = (phase: "review" | "edit", round: number) => `screen-refine:${digest}:${phase}:${round}`;
    const review = (current: IrregularScreenImage, round: number, previous?: IrregularScreenImage, previousPrompt?: string) =>
        dependencies.assess(config, run.textModel, { ...input, referenceMode: run.referenceMode, operationId: operationID("review", round), base: run.base, current, previous, previousPrompt, round }, signal);
    const complete = (assessment: ScreenRefinementAssessment): ScreenRefinementRun => ({ ...run, status: "complete", summary: assessment.summary, plan: undefined });
    const updateRound = (round: ScreenRefinementRound): ScreenRefinementRun => ({ ...run, rounds: [...run.rounds.slice(0, -1), round] });

    if (run.status !== "running") return run;
    if (!run.plan && !run.rounds.length) {
        const assessment = await review(run.base, 0);
        await checkpoint(canContinueScreenRefinement(assessment, 0) && assessment.editPrompt ? { ...run, summary: assessment.summary, plan: { summary: assessment.summary, editPrompt: assessment.editPrompt } } : complete(assessment));
    }

    while (run.status === "running") {
        let pending = run.rounds.at(-1);
        if (!pending || pending.outcome) {
            if (!run.plan || run.rounds.length >= MAX_SCREEN_REFINEMENT_ROUNDS) throw new Error("精修检查点无效，已停止提交");
            pending = { round: run.rounds.length + 1, editPrompt: run.plan.editPrompt };
            await checkpoint({ ...run, plan: undefined, rounds: [...run.rounds, pending] });
        }

        const previous = run.rounds.find((round) => round.round === run.bestRound && round.outcome === "accepted")?.image || run.base;
        let rawImage = pending.rawImage;
        if (!rawImage) {
            rawImage = await dependencies.edit(config, run.imageModel, { ...input, referenceMode: run.referenceMode, operationId: operationID("edit", pending.round), current: previous, editPrompt: pending.editPrompt }, signal);
            pending = { ...pending, rawImage, imageModel: run.imageModel, createdAt: new Date().toISOString() };
            await checkpoint(updateRound(pending));
        }
        let image = pending.image;
        if (!image) {
            try {
                image = await dependencies.register({ original: run.base, candidate: rawImage, uv: input.uv, mask: input.mask, frame: input.frame }, signal);
                pending = { ...pending, image };
            } catch (failure) {
                if (!(failure instanceof ScreenRefinementRegistrationError)) throw failure;
                await checkpoint({ ...updateRound({ ...pending, outcome: "rejected", summary: failure.message }), status: "failed", summary: failure.message });
                return run;
            }
            await checkpoint(updateRound(pending));
        }

        const assessment = await review(image, pending.round, previous, pending.editPrompt);
        const accepted = assessment.structure === "match" && assessment.content !== "worse";
        const next = updateRound({ ...pending, outcome: accepted ? "accepted" : "rejected", summary: assessment.summary });
        const plan = canContinueScreenRefinement(assessment, pending.round) && assessment.editPrompt ? { summary: assessment.summary, editPrompt: assessment.editPrompt } : undefined;
        await checkpoint({
            ...next,
            bestRound: accepted ? pending.round : run.bestRound,
            status: plan ? "running" : "complete",
            summary: assessment.summary,
            plan,
        });
    }
    return run;
}
