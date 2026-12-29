import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";
import type { IrregularScreenImage } from "@/lib/canvas/irregular-screen-domain";
import type { ScreenRefinementRound, ScreenRefinementRun, ScreenRefinementStructure } from "@/lib/canvas/irregular-screen-workflow";
import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import type { AiConfig } from "@/stores/use-config-store";
import { assessScreenRefinement, canContinueScreenRefinement, editScreenRefinement, recoverScreenRefinementEdit, type ScreenRefinementAssessment } from "./irregular-screen-refinement-task";
import { registerScreenRefinementCandidate, ScreenRefinementRegistrationError } from "./irregular-screen-refinement-media";

export type ScreenRefinementInput = ScreenRefinementStructure & {
    projectId: string;
    baseVersionId: string;
    brief: string;
    subject?: IrregularScreenImage;
    frame: { width: number; height: number };
};

type ScreenRefinementDependencies = {
    assess: typeof assessScreenRefinement;
    edit: typeof editScreenRefinement;
    recoverEdit: typeof recoverScreenRefinementEdit;
    register: typeof registerScreenRefinementCandidate;
};

const defaults = { assess: assessScreenRefinement, edit: editScreenRefinement, recoverEdit: recoverScreenRefinementEdit, register: registerScreenRefinementCandidate };

type SaveCheckpoint = (previous: ScreenRefinementRun, next: ScreenRefinementRun) => Promise<void>;

export function screenRefinementRegistrationRetry(run?: ScreenRefinementRun): ScreenRefinementRun | undefined {
    const last = run?.rounds.at(-1);
    if (run?.status !== "failed" || last?.outcome !== "rejected" || !last.rawImage || last.image) return;
    // Resume the original round after the paid image checkpoint. Keep its identity and submitted prompt.
    return { ...run, status: "running", summary: undefined, rounds: [...run.rounds.slice(0, -1), { ...last, outcome: undefined, summary: undefined }] };
}

export function screenRefinementEditTarget(run: ScreenRefinementRun) {
    return run.rounds.find((round) => round.round === run.bestRound && round.outcome === "accepted")?.image || run.base;
}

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
        dependencies.assess(config, run.textModel, { ...input, manual: run.manual, editMode: run.editMode, referenceMode: run.referenceMode, operationId: operationID("review", round), base: run.base, current, previous, previousPrompt, round }, signal);
    const complete = (assessment: ScreenRefinementAssessment): ScreenRefinementRun => ({ ...run, status: "complete", summary: assessment.summary, plan: undefined });
    const updateRound = (round: ScreenRefinementRound): ScreenRefinementRun => ({ ...run, rounds: [...run.rounds.slice(0, -1), round] });

    if (run.status !== "running") return run;
    let pending = run.rounds.at(-1);
    if (run.referenceMode === "free" && (!run.manual || !pending?.editPrompt?.trim())) throw new Error("请填写自由精修提示词");
    if (run.plan && (!pending || pending.outcome)) {
        // A plan from the automatic workflow has no submitted image task yet.
        await checkpoint({ ...run, status: "awaiting-prompt" });
        return run;
    }
    if (!pending) {
        const assessment = await review(run.base, 0);
        await checkpoint(
            canContinueScreenRefinement(assessment, 0) && assessment.editPrompt ? { ...run, status: "awaiting-prompt", summary: assessment.summary, plan: { summary: assessment.summary, editPrompt: assessment.editPrompt } } : complete(assessment),
        );
        return run;
    }
    if (pending.outcome) throw new Error("精修检查点缺少待提交的提示词");

    const previous = screenRefinementEditTarget(run);
    let image = pending.image;
    if (!image) {
        let rawImage = pending.rawImage;
        if (!rawImage) {
            const operationId = operationID("edit", pending.round);
            rawImage = run.manual
                ? await dependencies.edit(
                      config,
                      run.imageModel,
                      {
                          projectId: input.projectId,
                          operationId,
                          manual: run.manual,
                          referenceMode: run.referenceMode,
                          current: previous,
                          editPrompt: pending.editPrompt,
                          frame: input.frame,
                          ...(run.referenceMode !== "free" && { uv: input.uv, mask: input.mask, subject: input.subject, editMode: run.editMode }),
                      },
                      signal,
                  )
                : await dependencies.recoverEdit({ projectId: input.projectId, operationId }, signal);
            if (!rawImage) {
                // The automatic workflow saved a pending round before submitting the image request.
                await checkpoint({ ...run, status: "awaiting-prompt", rounds: run.rounds.slice(0, -1), plan: { summary: run.summary ?? "", editPrompt: pending.editPrompt } });
                return run;
            }
            pending = { ...pending, rawImage, imageModel: run.imageModel, createdAt: new Date().toISOString() };
            if (run.referenceMode !== "free") await checkpoint(updateRound(pending));
        }
        if (run.referenceMode === "free") {
            await checkpoint({ ...updateRound({ ...pending, rawImage: undefined, image: rawImage, outcome: "accepted" }), status: "complete", bestRound: pending.round, summary: "已保留模型原图，交付时适配屏幕。" });
            return run;
        }
        try {
            const presets = modelCapabilityConfigFor(config, pending.imageModel || run.imageModel).image?.size.presets;
            image = await dependencies.register({ ...input, original: run.base, candidate: rawImage, presets }, signal);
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
    await checkpoint({
        ...updateRound({ ...pending, outcome: accepted ? "accepted" : "rejected", summary: assessment.summary }),
        bestRound: accepted ? pending.round : run.bestRound,
        status: "complete",
        summary: assessment.summary,
    });
    return run;
}
