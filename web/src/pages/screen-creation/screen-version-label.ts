import type { ScreenCreationResult } from "./screen-creation-types";

export function screenVersionLabels(results: readonly ScreenCreationResult[]) {
    const bases = results.filter((result) => !result.refinementBaseId);
    const labels = new Map(bases.map((base, index) => [base.id, "V" + String(bases.length - index).padStart(2, "0")]));
    for (const result of results) {
        if (!result.refinementBaseId || result.refinementRound === undefined) continue;
        const baseLabel = labels.get(result.refinementBaseId);
        const runLabel = result.refinementRunNumber && result.refinementRunNumber > 1 ? `第 ${result.refinementRunNumber} 次 · ` : "";
        labels.set(result.id, (baseLabel ? baseLabel + " · " : "") + runLabel + "精修 " + result.refinementRound);
    }
    return labels;
}
