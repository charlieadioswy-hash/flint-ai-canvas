import { useId, useLayoutEffect, useRef, useState } from "react";
import { Button, Input } from "antd";
import { ModelPicker } from "@/components/model-picker";
import { screenRefinementPrompt, type ScreenRefinementRun } from "@/lib/canvas/irregular-screen-workflow";
import type { ScreenCreationRefinement } from "./screen-creation-types";

function RefinementRounds({ run, generationLabel, reviewLabel, selectedRound }: { run: ScreenRefinementRun; generationLabel: string; reviewLabel: string; selectedRound?: number }) {
    const list = useRef<HTMLUListElement>(null);
    const followLatest = useRef(true);
    useLayoutEffect(() => {
        if (list.current && followLatest.current) list.current.scrollTop = list.current.scrollHeight;
    }, [run.rounds, generationLabel, reviewLabel]);

    return (
        <ul
            className="screen-refinement-rounds"
            aria-label="精修轮次"
            tabIndex={0}
            ref={list}
            onScroll={(event) => {
                const { scrollHeight, clientHeight, scrollTop } = event.currentTarget;
                followLatest.current = scrollHeight - clientHeight - scrollTop <= 2;
            }}
        >
            {run.rounds.map(({ round, outcome, image, rawImage, summary }) => (
                <li key={round} aria-current={round === selectedRound ? "true" : undefined}>
                    <strong>第 {round} 轮</strong> · {outcome === "accepted" ? "通过" : outcome === "rejected" ? "未通过" : image || rawImage ? reviewLabel : generationLabel}
                    {outcome === "accepted" && run.bestRound === round && " · 推荐交付"}
                    {summary && <p>{summary}</p>}
                </li>
            ))}
        </ul>
    );
}

function RefinementModelField({
    config,
    capability,
    label,
    choices,
    value,
    busy,
    onChange,
}: Pick<ScreenCreationRefinement, "config"> & { capability: "image" | "text"; label: string; choices: string[]; value: string; busy: boolean; onChange: (model: string) => void }) {
    return (
        <div className="screen-refinement-model screen-creation-field">
            <span>{label}</span>
            <ModelPicker
                config={config}
                value={value}
                onChange={(model) => {
                    if (!busy) onChange(model);
                }}
                capability={capability}
                modelFilter={(candidate) => choices.includes(candidate)}
                placeholder={label}
                fullWidth
                showSelectedPrice={false}
                variant="creation"
            />
        </div>
    );
}

function preferredModel(choices: string[], model: string, previousModel?: string) {
    return [model, previousModel].find((candidate) => candidate && choices.includes(candidate)) || choices[0] || "";
}

export function ScreenRefinementReview({ config, run, models, textModels, unavailableReason, onStart, onResume, onSubmitPrompt, replacement, busy, selectedRound }: ScreenCreationRefinement & { busy: boolean; selectedRound?: number }) {
    const [imageModel, setImageModel] = useState("");
    const [textModel, setTextModel] = useState("");
    const [replacementModel, setReplacementModel] = useState("");
    const [promptDraft, setPromptDraft] = useState<{ runId?: string; round?: number; source: string; value: string }>();
    const promptId = useId();
    const running = run?.status === "running";
    const plan = run?.status === "awaiting-prompt" ? run.plan : undefined;
    const lastRound = run?.rounds.at(-1);
    const savedPrompt = screenRefinementPrompt(run);
    const prompt = promptDraft && promptDraft.runId === run?.id && promptDraft.round === lastRound?.round && promptDraft.source === savedPrompt ? promptDraft.value : savedPrompt;
    const selectedImageModel = preferredModel(models, imageModel, run?.imageModel);
    const selectedTextModel = preferredModel(textModels, textModel, run?.textModel);
    const replacementLabel = replacement?.capability === "text" ? "评估模型" : "精修模型";
    const selectedReplacement = replacement && preferredModel(replacement.models, replacementModel);
    const reviewed = run?.rounds.filter((round) => round.outcome).length;
    const activeLabel = run?.rounds.length ? "精修进行中" : "正在生成精修提示词";
    const runLabel = plan ? "等待确认精修提示词" : running ? (busy ? activeLabel : "精修待继续") : run?.status === "failed" ? "精修已中止" : "精修已完成";
    const generationLabel = running ? (busy ? "生成中" : "等待生成") : "未生成";
    const reviewLabel = running ? (busy ? "校对中" : "待校对") : "未校对";
    const summary = plan && lastRound ? lastRound.summary : run?.plan?.summary || run?.summary;
    const selectedModels = { imageModel: selectedImageModel, textModel: selectedTextModel };
    const canSubmit = !busy && !unavailableReason && selectedImageModel && selectedTextModel;
    return (
        <section className="screen-refinement-review" aria-label="AI 精修">
            <h3>AI 精修</h3>
            {run ? (
                <>
                    <p role="status">
                        {runLabel}
                        {reviewed ? ` · 已校对 ${reviewed} 轮` : ""}
                    </p>
                    {summary && !run.rounds.some((round) => round.summary === summary) && <p>{summary}</p>}
                    {run.rounds.length > 0 && <RefinementRounds key={run.id || "legacy"} run={run} generationLabel={generationLabel} reviewLabel={reviewLabel} selectedRound={selectedRound} />}
                    {running && !busy && !selectedReplacement && (
                        <>
                            {replacement && <p>当前没有可用的{replacementLabel}。</p>}
                            <Button disabled={Boolean(unavailableReason)} onClick={onResume}>
                                继续精修
                            </Button>
                        </>
                    )}
                </>
            ) : (
                <p>同一底图只生成一次 AI 提示词。修改提示词后可手动提交，每次生成一张精修图。</p>
            )}
            {running && replacement && selectedReplacement && (
                <fieldset className="screen-review-actions" disabled={busy}>
                    <RefinementModelField config={config} capability={replacement.capability} label={replacementLabel} choices={replacement.models} value={selectedReplacement} busy={busy} onChange={setReplacementModel} />
                    <Button disabled={busy || !!unavailableReason} onClick={() => replacement.onReplace(selectedReplacement)}>
                        更换模型并继续
                    </Button>
                </fieldset>
            )}
            {run && (!running || !!lastRound) && (
                <div className="screen-creation-field w-full">
                    <label htmlFor={promptId}>精修提示词</label>
                    <Input.TextArea
                        id={promptId}
                        value={prompt}
                        placeholder="填写要调整的画面细节"
                        autoSize={{ minRows: 4, maxRows: 10 }}
                        readOnly={running || busy}
                        onChange={(event) => setPromptDraft({ runId: run.id, round: lastRound?.round, source: savedPrompt, value: event.target.value })}
                    />
                </div>
            )}
            {!running && (run || models.length > 0 || textModels.length > 0) && (
                <fieldset className="screen-review-actions" disabled={busy}>
                    {(models.length > 0 || textModels.length > 0) && (
                        <>
                            <RefinementModelField config={config} capability="image" label="精修模型" choices={models} value={selectedImageModel} busy={busy} onChange={setImageModel} />
                            <RefinementModelField config={config} capability="text" label="评估文本模型" choices={textModels} value={selectedTextModel} busy={busy} onChange={setTextModel} />
                        </>
                    )}
                    {run ? (
                        <Button type="primary" disabled={!canSubmit || !prompt.trim()} onClick={() => onSubmitPrompt(prompt, selectedModels)}>
                            提交精修
                        </Button>
                    ) : (
                        <Button disabled={!canSubmit} onClick={() => onStart(selectedModels)}>
                            生成精修提示词
                        </Button>
                    )}
                </fieldset>
            )}
            {unavailableReason && <p>{unavailableReason}</p>}
        </section>
    );
}
