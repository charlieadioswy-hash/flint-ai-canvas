import { createContext, useContext, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Button, Input, Radio } from "antd";
import { ModelPicker } from "@/components/model-picker";
import { pendingScreenRefinementStage, screenRefinementPrompt, type ScreenRefinementRun } from "@/lib/canvas/irregular-screen-workflow";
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
                    <strong>第 {round} 轮</strong> · {outcome === "accepted" ? (run.referenceMode === "free" ? "已生成" : "通过") : outcome === "rejected" ? "未通过" : image || rawImage ? reviewLabel : generationLabel}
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
                disabled={busy}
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

type RefinementInput = Pick<ScreenRefinementRun, "editMode" | "imageModel" | "textModel"> & { prompt: string };
type ScreenRefinementDraft = RefinementInput & { runId?: string; round?: number; source: string };
type RefinementDrafts = Record<string, ScreenRefinementDraft>;
function useModes() {
    return useState<Record<string, boolean>>({});
}
const DraftContext = createContext<{ modes: ReturnType<typeof useModes>; drafts: RefinementDrafts; save: (key: string, draft: ScreenRefinementDraft) => void } | null>(null);

export function useRefinementModes() {
    const local = useModes();
    return useContext(DraftContext)?.modes ?? local;
}

export function ScreenRefinementSession({ children }: { children: ReactNode }) {
    const modes = useModes();
    const [drafts, setDrafts] = useState<RefinementDrafts>({});
    const save = (key: string, draft: ScreenRefinementDraft) => setDrafts((previous) => ({ ...previous, [key]: draft }));
    return <DraftContext value={{ drafts, save, modes }}>{children}</DraftContext>;
}

export type ScreenRefinementEditor = ScreenCreationRefinement & { draftKey?: string };

export function ScreenRefinementReview({
    config,
    run,
    models,
    textModels,
    unavailableReason,
    free,
    onFreeChange,
    onStart,
    onResume,
    onEndRound,
    retryTextModels,
    onRetryRegistration,
    onSubmitPrompt,
    replacement,
    busy,
    selectedRound,
    baseLabel,
    maskOnly,
    draftKey,
}: ScreenRefinementEditor & { busy: boolean; selectedRound?: number; baseLabel?: string; maskOnly?: boolean }) {
    const session = useContext(DraftContext);
    const [localDraft, setLocalDraft] = useState<ScreenRefinementDraft>();
    const promptId = useId();
    const running = run?.status === "running";
    const plan = !free && run?.status === "awaiting-prompt" ? run.plan : undefined;
    const lastRound = run?.rounds.at(-1);
    const savedPrompt = free ? "" : screenRefinementPrompt(run);
    const pending = session && draftKey ? session.drafts[draftKey] : localDraft;
    const current = pending && pending.runId === run?.id && pending.round === lastRound?.round && pending.source === savedPrompt ? pending : undefined;
    const prompt = current?.prompt ?? savedPrompt;
    const selectedImageModel = preferredModel(models, current?.imageModel ?? "", run?.imageModel);
    const reviewModels = retryTextModels ? [...new Set([...retryTextModels, ...textModels])] : textModels;
    const selectedTextModel = preferredModel(reviewModels, current?.textModel ?? "", run?.textModel);
    const replacementLabel = replacement?.capability === "text" ? "评估模型" : "精修模型";
    const replacementField = replacement?.capability === "text" ? "textModel" : "imageModel";
    const selectedReplacement = replacement && preferredModel(replacement.models, current?.[replacementField] ?? "");
    const reviewed = run?.rounds.filter((round) => round.image && round.outcome).length;
    const activeLabel = run?.rounds.length ? "精修进行中" : "正在生成精修提示词";
    const stage = pendingScreenRefinementStage(run);
    const resumeLabel = stage === "registration" ? "继续对位与校对" : stage === "review" ? "继续校对" : "继续精修";
    const runLabel = plan ? "等待确认精修提示词" : running ? (busy ? activeLabel : "精修待继续") : run?.status === "failed" ? "精修已中止" : run?.status === "stopped" ? "本轮已结束" : "精修已完成";
    const generationLabel = running ? (busy ? "生成中" : "等待生成") : "未生成";
    const reviewLabel = !running ? "未校对" : stage === "registration" ? (busy ? "对位中" : "待对位") : busy ? "校对中" : "待校对";
    const summary = plan && lastRound ? lastRound.summary : run?.plan?.summary || run?.summary;
    const editMode = current?.editMode ?? run?.editMode ?? "detail";
    const selection = { imageModel: selectedImageModel, textModel: selectedTextModel, editMode };
    const edit = (change: Partial<RefinementInput>) => {
        const draft = { runId: run?.id, round: lastRound?.round, source: savedPrompt, prompt, ...selection, ...change };
        if (session && draftKey) session.save(draftKey, draft);
        else setLocalDraft(draft);
    };
    const canSubmit = !busy && !unavailableReason && selectedImageModel && (free || textModels.includes(selectedTextModel));
    const canRetry = retryTextModels?.includes(selectedTextModel);
    return (
        <section className="screen-refinement-review" aria-label="AI 精修">
            <h2>AI 精修 {baseLabel && <small>底图 {baseLabel}</small>}</h2>
            {run ? (
                <>
                    <p role="status">
                        {runLabel}
                        {run.referenceMode !== "free" && reviewed ? ` · 已校对 ${reviewed} 轮` : ""}
                    </p>
                    {summary && !run.rounds.some((round) => round.summary === summary) && <p>{summary}</p>}
                    {run.rounds.length > 0 && <RefinementRounds key={run.id || "legacy"} run={run} generationLabel={generationLabel} reviewLabel={reviewLabel} selectedRound={selectedRound} />}
                    {running && !busy && (
                        <>
                            {replacement && !selectedReplacement && <p>当前没有可用的{replacementLabel}。</p>}
                            {stage && <p>继续会复用已有精修图，校对可能消耗积分。结束本轮会保留图片和提示词{stage === "review" && "，已提交的校对任务不会取消"}。</p>}
                            <div className="screen-review-actions">
                                {!selectedReplacement && (
                                    <Button disabled={Boolean(unavailableReason)} onClick={onResume}>
                                        {resumeLabel}
                                    </Button>
                                )}
                                {stage && onEndRound && <Button onClick={onEndRound}>结束本轮并修改</Button>}
                            </div>
                        </>
                    )}
                </>
            ) : (
                !free && <p>首次精修时，留空可让 AI 提供一次建议，也可以直接手写。每次生成一张精修图。</p>
            )}
            {!running && (models.length > 0 || reviewModels.length > 0) && (
                <fieldset className="screen-review-actions" disabled={busy}>
                    <RefinementModelField config={config} capability="image" label="精修模型" choices={models} value={selectedImageModel} busy={busy} onChange={(imageModel) => edit({ imageModel })} />
                    {!free && <RefinementModelField config={config} capability="text" label="评估文本模型" choices={reviewModels} value={selectedTextModel} busy={busy} onChange={(textModel) => edit({ textModel })} />}
                </fieldset>
            )}
            {running && replacement && selectedReplacement && (
                <fieldset className="screen-review-actions" disabled={busy}>
                    <RefinementModelField config={config} capability={replacement.capability} label={replacementLabel} choices={replacement.models} value={selectedReplacement} busy={busy} onChange={(model) => edit({ [replacementField]: model })} />
                    <Button disabled={busy || !!unavailableReason} onClick={() => replacement.onReplace(selectedReplacement)}>
                        更换模型并继续
                    </Button>
                </fieldset>
            )}
            {(!running || !!lastRound) && (
                <div className="screen-creation-field w-full">
                    <Radio.Group
                        aria-label="精修模式"
                        value={free ? "free" : editMode}
                        disabled={running || busy}
                        onChange={({ target: { value } }) => {
                            onFreeChange?.(value === "free");
                            if (value !== "free") edit({ editMode: value });
                        }}
                        options={[...(onFreeChange ? [{ label: "自由精修", value: "free" }] : []), { label: "细节精修", value: "detail" }, { label: "画面调整", value: "composition" }]}
                    />
                    {free ? (
                        <p>自由精修仅使用选中底图和本次提示词，保留模型输出的原始分辨率，交付时再适配屏幕。</p>
                    ) : (
                        <p>
                            {maskOnly && "蒙版只限定显示范围和开孔，屏内装饰框可以移除。"}
                            {!maskOnly && editMode === "composition" && "保留屏幕边框、开孔和折缝，"}
                            {editMode === "composition" ? "允许调整屏内主体位置、大小和地面透视。" : "保留原构图、透视和主体位置，调整材质、光影和细节。"}
                        </p>
                    )}
                    <label htmlFor={promptId}>精修提示词</label>
                    <Input.TextArea
                        id={promptId}
                        aria-describedby={!free && !run && prompt.trim() ? promptId + "-hint" : undefined}
                        value={prompt}
                        placeholder={editMode === "composition" ? "例如，将熊猫移到前景，校正地面透视" : maskOnly ? "例如，去掉屏内金属装饰框，保留飞碟的位置" : "例如，减弱边框反光，增强木纹细节"}
                        autoSize={{ minRows: 4, maxRows: 10 }}
                        readOnly={running || busy}
                        onChange={(event) => edit({ prompt: event.target.value })}
                    />
                    {!free && !run && prompt.trim() && (
                        <p id={promptId + "-hint"} className="screen-creation-hint" role="status">
                            已有手写提示词，AI 建议已停用，避免覆盖你的内容。{canSubmit ? "可点击「提交精修」，或清空输入框后获取首次建议。" : "若想获取首次建议，请先清空输入框。"}
                        </p>
                    )}
                </div>
            )}
            {!run && !busy && !unavailableReason && !canSubmit && <p>请先选择可用的{!selectedImageModel ? "精修模型" : "评估文本模型"}。</p>}
            {!running && (
                <fieldset className="screen-review-actions" disabled={busy}>
                    {!free && !run && (
                        <Button disabled={!canSubmit || !!prompt.trim()} onClick={() => onStart(selection)}>
                            生成精修提示词
                        </Button>
                    )}
                    <Button type="primary" disabled={!canSubmit || !prompt.trim()} onClick={() => onSubmitPrompt(prompt, selection)}>
                        提交精修
                    </Button>
                    {onRetryRegistration && (
                        <Button disabled={busy || !canRetry} onClick={() => onRetryRegistration(selectedTextModel)}>
                            重试上次对位与校对
                        </Button>
                    )}
                </fieldset>
            )}
            {lastRound && !running && !unavailableReason && <p>再次提交会从{baseLabel ? "底图 " + baseLabel : "原始底图"}重新精修，沿用上次提示词，可自行修改。</p>}
            {onRetryRegistration && <p>{canRetry ? "重试会使用上次的精修原图和原提示词，无需重新生图。对位成功后将调用所选评估模型校对，可能消耗积分。" : "所选评估模型无法读取上次校对所需的全部图片，请更换模型后重试。"}</p>}
            {retryTextModels?.length === 0 && <p>暂无可读取上次校对所需全部图片的评估模型，无法重试对位。</p>}
            {!running && !unavailableReason && canRetry && !textModels.includes(selectedTextModel) && <p>所选评估模型仅可用于重试对位，请更换模型后再提交新精修。</p>}
            {unavailableReason && <p>{unavailableReason}</p>}
        </section>
    );
}
