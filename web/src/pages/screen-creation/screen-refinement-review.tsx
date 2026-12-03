import { useState } from "react";
import { Button } from "antd";
import { MAX_SCREEN_REFINEMENT_ROUNDS } from "@/lib/canvas/irregular-screen-workflow";
import type { ScreenCreationRefinement } from "./screen-creation-types";

export function ScreenRefinementReview({ run, models, unavailableReason, onStart, onResume, replacement, busy, selectedRound }: ScreenCreationRefinement & { busy: boolean; selectedRound?: number }) {
    const [model, setModel] = useState("");
    const running = run?.status === "running";
    const modelChoices = run ? (running ? replacement?.models || [] : []) : models;
    const selectedModel = modelChoices.some(({ value }) => value === model) ? model : modelChoices[0]?.value || "";
    const modelLabel = replacement?.capability === "text" ? "评估模型" : "精修模型";
    const chooseModel = replacement?.onReplace || onStart;
    const reviewed = run?.rounds.filter((round) => round.outcome).length;
    const runLabel = running ? (busy ? "精修进行中" : "精修待继续") : run?.status === "failed" ? "精修已中止" : "精修已完成";
    const generationLabel = running ? (busy ? "生成中" : "等待生成") : "未生成";
    const reviewLabel = running ? (busy ? "校对中" : "待校对") : "未校对";
    const summary = (running ? run.plan?.summary : undefined) || run?.summary;
    return (
        <section className="screen-refinement-review" aria-label="AI 精修">
            <h3>AI 精修</h3>
            {run ? (
                <>
                    <p role="status">
                        {runLabel} · 已校对 {reviewed} / {MAX_SCREEN_REFINEMENT_ROUNDS} 轮
                    </p>
                    {summary && !run.rounds.some((round) => round.summary === summary) && <p>{summary}</p>}
                    {run.rounds.length > 0 && (
                        <ul className="screen-refinement-rounds" aria-label="精修轮次">
                            {run.rounds.map(({ round, outcome, image, rawImage, summary }) => (
                                <li key={round} aria-current={round === selectedRound ? "true" : undefined}>
                                    <strong>第 {round} 轮</strong> · {outcome === "accepted" ? "通过" : outcome === "rejected" ? "未通过" : image || rawImage ? reviewLabel : generationLabel}
                                    {outcome === "accepted" && run.bestRound === round && " · 推荐交付"}
                                    {summary && <p>{summary}</p>}
                                </li>
                            ))}
                        </ul>
                    )}
                    {running && !busy && modelChoices.length === 0 && (
                        <>
                            {replacement && <p>当前没有可用的{modelLabel}。</p>}
                            <Button disabled={Boolean(unavailableReason)} onClick={onResume}>
                                继续精修
                            </Button>
                        </>
                    )}
                </>
            ) : (
                <p>最多精修 {MAX_SCREEN_REFINEMENT_ROUNDS} 轮。每轮校对显示范围、折线与场景结构。</p>
            )}
            {modelChoices.length > 0 && (
                <div className="screen-review-actions">
                    <label className="screen-refinement-model">
                        {modelLabel}
                        <select value={selectedModel} disabled={busy} onChange={(event) => setModel(event.target.value)}>
                            {modelChoices.map(({ value, label }) => (
                                <option key={value} value={value}>
                                    {label}
                                </option>
                            ))}
                        </select>
                    </label>
                    <Button disabled={busy || !!unavailableReason || !selectedModel} onClick={() => chooseModel(selectedModel)}>
                        {replacement ? "更换模型并继续" : "开始精修"}
                    </Button>
                </div>
            )}
            {unavailableReason && (!run || running) && <p>{unavailableReason}</p>}
        </section>
    );
}
