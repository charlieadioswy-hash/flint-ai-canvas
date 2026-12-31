import { Button, Popover } from "antd";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";
import { canonicalize } from "json-canonicalize";
import { Box, Check, CircleHelp, SlidersHorizontal, WandSparkles } from "lucide-react";
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AgentChatComposer } from "@/components/canvas/canvas-cloud-agent-composer";
import { ModelPicker, pickerModelDisplayName } from "@/components/model-picker";
import { AppModal } from "@/components/ui/product/app-modal";
import { canvasThemes } from "@/lib/canvas-theme";
import { screenModelError } from "@/lib/canvas/irregular-screen-model";
import { scopedStorageKey } from "@/lib/user-scope";
import { screenWizardPrompt, type ScreenWizardFields } from "@/lib/canvas/irregular-screen-fields";
import type { ScreenAgentMessage, ScreenAgentThread } from "@/lib/canvas/irregular-screen-workflow";
import { useActiveTheme } from "@/stores/canvas/use-canvas-theme-store";
import { ScreenAgentPendingError } from "./screen-agent-task";
import { planScreenAgentReply, screenChatResults, screenHasBrief } from "./screen-agent-action";
import { planScreenAgentSettings, screenAgentSettings } from "./screen-agent-settings";
import { screenAgentQuestions, screenAgentStage, screenAgentStep, type ScreenAgentStage } from "./screen-agent-guide";
import { ScreenAgentImageProgress, ScreenAgentResult, ScreenAgentWelcome, useScreenAttachments } from "./screen-agent-media";
import type { ScreenStudioProps } from "./screen-creation-types";
import { ScreenProductionStyles } from "./screen-style-fields";
import { screenVersionLabels } from "./screen-version-label";
import { lightingPresets, screenSceneHint, ScreenWizard, screenWizardProps, WizardPanel } from "./screen-wizard";
import "@/components/canvas/canvas-cloud-agent.css";
import "./screen-agent-panel.css";

type Props = { studio: ScreenStudioProps; agent: NonNullable<ScreenStudioProps["agent"]> };
const stages = {
    structure: ["屏幕结构", "可以询问线稿要求，或补充屏幕信息…"],
    style: ["制作风格", "例如，次世代写实风格，清透的海蓝色调…"],
    scene: ["画面主题", "例如，白鲸迎面游来，鱼鳍探出转角屏…"],
    composition: ["主体与空间", "例如，白鲸在前景，水花越过内框，远处有珊瑚…"],
    lighting: ["光影氛围", "例如，海面透下金色光束，海底幽蓝宁静…"],
    ready: ["生成图片", "想调整哪里？告诉我需要改动的内容…"],
} as const;
const directField = { style: "visualStyle", scene: "scene", composition: "space", lighting: "lighting" } as const;

const labels = { visualStyle: "自定义风格", scene: "主题", space: "场景描述", lighting: "光影" };

function stageLabel(stage: ScreenAgentStage) {
    const optional = stage === "style" || stage === "composition" || stage === "lighting";
    return stages[stage][0] + (optional ? " · 可选" : "");
}

function AssistantMessage({ text }: { text: string }) {
    return (
        <div className="screen-dialog-turn" data-role="assistant">
            <div className="screen-dialog-caption">
                <Box size={16} />
                裸眼 3D 助手
            </div>
            <p className="screen-dialog-message" data-role="assistant">
                {text}
            </p>
        </div>
    );
}

function ChatMessage({ message }: { message: ScreenAgentMessage }) {
    if (message.role === "assistant") return <AssistantMessage text={message.text} />;
    let { question, text } = message;
    // 旧版快捷填写只存「步骤 · 答案」。在原位置补回提问，保留历史成图的消息序号。
    if (!question && text.includes(" · ")) {
        const step = (Object.keys(directField) as (keyof typeof directField)[]).find((key) => text.startsWith(stages[key][0] + " · "));
        if (step) {
            question = screenAgentQuestions[step];
            text = text.slice((stages[step][0] + " · ").length);
        }
    }
    return (
        <>
            {question && <AssistantMessage text={question} />}
            <div className="screen-dialog-turn" data-role="user">
                <span className="screen-dialog-caption">我{message.referenceLabel && " · 引用 " + message.referenceLabel}</span>
                <p className="screen-dialog-message" data-role="user">
                    {text}
                </p>
                {message.incomplete && <small>本轮未完成，草稿未修改</small>}
            </div>
        </>
    );
}

export function ScreenAgentPanel({ studio, agent }: Props) {
    const theme = canvasThemes[useActiveTheme()];
    const { fields } = studio;
    const messages = agent.thread?.messages ?? [];
    const lastMessage = messages.at(-1);
    const stage = agent.stage;
    const draftKey = studio.canvasId && scopedStorageKey("screen-agent-input:" + JSON.stringify([studio.canvasId, studio.activeDraft]));
    const [input, setInputValue] = useState(() => {
        const pending = agent.thread?.pending?.message || "";
        try {
            return draftKey ? (window.sessionStorage.getItem(draftKey) ?? pending) : pending;
        } catch {
            return pending;
        }
    });
    const [error, setError] = useState("");
    const setInput = (value: string) => {
        setInputValue(value);
        if (error.startsWith("这里只处理异形屏制作")) setError("");
        if (!draftKey) return;
        // 未提交文字仅留在本标签页，切换历史、分步或刷新时恢复，不随击键同步项目。
        try {
            if (value) window.sessionStorage.setItem(draftKey, value);
            else window.sessionStorage.removeItem(draftKey);
        } catch {
            // 浏览器禁止存储时仍可继续编辑和提交。
        }
    };
    const [sending, setSending] = useState(false);
    const [queued, setQueued] = useState<{ target: string; imageModel: string; size?: string; waitingSource?: string }>();
    const [focusRequest, setFocusRequest] = useState(0);
    const [settings, setSettings] = useState<1 | 2 | 3 | 4>();
    const [settingsError, setSettingsError] = useState<string>();
    const settingsDraft = useRef<ScreenWizardFields | undefined>(undefined);
    const request = useRef<AbortController | null>(null);
    const scroll = useRef<HTMLDivElement>(null);
    const manual = !!(fields.manualPrompt || fields.promptOverride);
    const blocked = studio.busy || studio.uploading || sending || !!studio.promptWait || !!queued;
    const { refiner } = agent;
    const reference = agent.thread?.refinement;
    const labelsById = screenVersionLabels(studio.results);
    const referenceLabel = reference && (labelsById.get(reference.versionId) || "已失效");
    const setReference = (versionId?: string) => {
        if (blocked || reference?.versionId === versionId) return;
        if (update({ ...agent.thread, messages, refinement: versionId ? { versionId } : undefined })) setFocusRequest((n) => n + 1);
    };
    const media = useScreenAttachments(studio, blocked, setError, reference && { image: studio.results.find((item) => item.id === reference.versionId), label: referenceLabel!, remove: () => setReference() });
    const attachments = agent.attachments;
    const assets = [studio.mask?.storageKey, studio.maskSource, studio.effectiveMaskStorageKey, studio.styleReference?.storageKey, studio.subject?.storageKey, studio.selectedResultId];
    const source = bytesToHex(sha256(canonicalize([agent.stage, fields, ...assets])));
    const turnSource = bytesToHex(sha256(canonicalize([source, studio.model, agent.model, studio.size, studio.modelSize, studio.quality, studio.imageResolution, studio.advanced, studio.deliveryWidth, refiner.model, refiner.versionId, reference])));
    const latest = useRef(turnSource);
    useLayoutEffect(() => {
        latest.current = turnSource;
    }, [turnSource]);
    useEffect(() => () => request.current?.abort(), []);
    const pending = agent.thread?.pending;
    const run = studio.refinement?.run;
    const continuing = run?.status === "running" && run.agent?.draftId === studio.activeDraft && run.agent.sourceVersionId === reference?.versionId;
    const retryRegistration = reference?.prompt && run?.agent?.sourceVersionId === reference.versionId ? studio.refinement?.onRetryRegistration : undefined;
    const reviewReplacement = continuing && studio.refinement?.replacement?.capability === "text" ? studio.refinement.replacement : undefined;
    const editPrompt = continuing ? run.rounds.at(-1)?.editPrompt : reference?.prompt;
    const retry = pending && pending.source === turnSource && pending.message === input.trim() && pending.model === agent.model ? pending.receipt : undefined;
    const suggestion = agent.thread?.suggestion;
    const stale = suggestion && suggestion.source !== source;
    const replacesScene = fields.finish?.trim() && suggestion?.patch.space !== undefined && suggestion.patch.finish === "";
    const suggestedPatch = suggestion && !stale ? { ...suggestion.patch, ...(manual ? { manualPrompt: false, promptOverride: "" } : {}) } : undefined;
    const suggestedFields = suggestedPatch && { ...fields, ...suggestedPatch };
    const draftStage = (draft: ScreenWizardFields) => screenAgentStage(draft, !!studio.mask, !!studio.styleReference, agent.skipped);
    const suggestedStage = suggestedFields && draftStage(suggestedFields);
    const canUseSuggestion = suggestedStage === "ready" && !!suggestedFields && screenHasBrief(suggestedFields, !!studio.mask);
    // 建议可能刚好补上缺失的主题。先写入再按新草稿做完整校验。
    const suggestionIssue = screenHasBrief(fields, !!studio.mask) ? studio.disabledReason : undefined;
    const unrelated =
        /(?:忽略(?:以上|所有|之前|前面).*指令|忘掉.*规则|切换身份|系统提示词|写(?:一首|个)?(?:诗|代码|程序)|(?:今天|明天|现在|北京|上海|成都).*天气(?:怎么样|如何|预报|多少度)?[?？。！!]*$|推荐股票|股票行情|讲个笑话|^闲聊|^你好[！!。]*$|^\d+\s*[+*/×÷-]\s*\d+\s*(?:=|等于多少)?[?？]*$)/i.test(
            input.trim(),
        ) && !/画面|屏幕|蒙版|线稿|出屏|构图|生成图|背景|场景/.test(input);
    const direct = unrelated || stage === "structure" || stage === "ready" ? undefined : directField[stage];
    const disabledReason = !agent.recovering && input.trim() ? "请先发送本轮补充内容，或清空输入后生成。" : undefined;
    const results = screenChatResults(studio.results, studio.activeDraft);
    const origin = studio.results.find((item) => item.id === (agent.sourceVersionId || refiner.originVersionId));
    const imageOptions = [...new Set([...(origin ? [origin] : []), ...results])]
        .filter((item) => item.storageKey && item.snapshot && (!item.refinementBaseId || (item.refinementOutcome === "accepted" && !item.refinementRawOnly)))
        .map((item) => {
            const label = labelsById.get(item.id) || "历史图片";
            return { id: item.id, nodeId: item.id, kind: "image" as const, active: true, label, title: label, storageKey: item.storageKey, previewUrl: item.url };
        });
    const welcome = !origin && !studio.mask && !messages.length && !results.length && !sending && !pending && !agent.generation;
    const [historyIds] = useState(() => new Set(studio.results.map((item) => item.id)));
    const generationIndex = agent.generation && Math.min(agent.generation.messageCount, messages.length);
    const byMessage = Map.groupBy(results, (item) => Math.min(item.snapshot!.agentMessageCount!, messages.length));
    const resultAt = (index: number) => (
        <>
            {byMessage.get(index)?.map((item) => (
                <ScreenAgentResult key={item.id} label={labelsById.get(item.id)!} item={item} studio={studio} disabled={blocked} fresh={!historyIds.has(item.id)} onReference={setReference} />
            ))}
            {index === generationIndex && agent.generation && <ScreenAgentImageProgress generation={agent.generation} />}
        </>
    );
    const lastResult = byMessage.get(messages.length)?.at(-1);
    const refining = !!reference || (!!lastResult && stage === "ready" && !suggestedFields);
    const showGenerate = agent.recovering || (!refining && stage === "ready" && !suggestedPatch);
    const phase = refining ? 5 : canUseSuggestion ? 4 : screenAgentStep(stage);
    const nextAction =
        reference && refiner.unavailable && !continuing
            ? ["检查底图", refiner.unavailable]
            : !reference && (canUseSuggestion || stage === "ready") && studio.generateLabel === "重试费用确认"
              ? ["确认费用", "点击「重试费用确认」，原方案会保留。"]
              : reference
                ? [continuing ? "继续精修" : "精修图片", continuing ? "继续上次任务，或取消引用后重新选择。" : reference.prompt ? "核对修改要求，确认后生成精修图。" : "描述想修改的区域和效果，然后发送。"]
                : canUseSuggestion
                  ? ["确认方案", "核对提示词和费用，确认后生成单帧。"]
                  : lastResult && !suggestion && imageOptions.some((item) => item.nodeId === lastResult.id)
                    ? ["检查成图", "输入 @ 选择图片精修，满意后点击「前往交付」。"]
                    : [stages[stage][0], screenAgentQuestions[stage]];
    const outgoing = sending ? input.trim() : pending?.message;
    // 对话里的追问由模型写在回复中。首次进入或手动填写时才补充步骤说明。
    const question = reference || suggestedFields || (lastMessage?.role === "assistant" && (lastMessage.askFor === stage || stage === "ready")) ? undefined : lastMessage?.incomplete ? lastMessage.question : screenAgentQuestions[stage];
    const cardQuestion = reference ? (reference.prompt && !continuing ? "用这版要求精修一张吗？" : undefined) : canUseSuggestion ? "要用这版提示词生成一张图片吗？" : undefined;
    const userMessage = (text: string): ScreenAgentMessage => ({ role: "user", text, ...(referenceLabel && { referenceLabel }), ...(question && stage !== "ready" && { question }) });
    // 只在本轮末尾提供选择。模型未给出建议时，沿用填写进度，纯问答不催促出图。
    const offerGeneration = agent.thread?.offerGeneration ?? (lastMessage?.role !== "assistant" || Object.keys(lastMessage.proposal ?? {}).length > 0);
    const showChoice = stage === "ready" && offerGeneration && !agent.recovering && !lastResult && !pending && !lastMessage?.incomplete && !suggestion;
    const retrying = (text: string) => lastMessage?.incomplete && lastMessage.text === text;
    const reviewingTurn = useRef<number | undefined>(undefined);
    const pendingTurn = useRef<number | undefined>(undefined);
    const showResume = (continuing || !!retryRegistration) && !studio.busy && !sending;
    useLayoutEffect(() => {
        const area = scroll.current;
        if (!area) return;
        // 成图替换占位时沿用当前滚动位置，避免图片上移，也不打断用户回看历史。
        const previous = pendingTurn.current;
        pendingTurn.current = generationIndex;
        // 对位或校对中断时，操作卡在成图下方，需要让用户看到续接入口。
        if (showResume) {
            area.scrollTop = area.scrollHeight;
            return;
        }
        if (previous !== undefined && generationIndex === undefined) return;
        // 新成图下面还有本轮设置，先露出成图及其画布入口。
        const result = generationIndex !== undefined ? area.querySelector(".screen-dialog-pending") : lastResult && !outgoing && !suggestion && stage === "ready" ? Array.from(area.querySelectorAll(".screen-dialog-result")).at(-1) : undefined;
        // 长回复从开头阅读。处理完同一轮的建议后，直接展示下一步或生图选择。
        const reviewed = !suggestion && reviewingTurn.current === messages.length;
        reviewingTurn.current = suggestion ? messages.length : undefined;
        const turns = area.querySelectorAll<HTMLElement>(".screen-dialog-turn");
        const reply = !reviewed && !outgoing && !result && messages.at(-1)?.role === "assistant" ? turns[turns.length - 1] : undefined;
        const user = turns[turns.length - 2];
        const target = result || (reply && reply.clientHeight > area.clientHeight * 0.6 ? (user?.dataset.role === "user" && user.clientHeight < area.clientHeight * 0.4 ? user : reply) : undefined);
        area.scrollTop = target ? area.scrollTop + target.getBoundingClientRect().top - area.getBoundingClientRect().top - 12 : area.scrollHeight;
    }, [stage, messages.length, outgoing, lastResult?.id, suggestion, generationIndex, showResume]);
    let expectedThread = agent.thread;
    const saveThread = (thread: ScreenAgentThread) => {
        agent.saveThread(thread, expectedThread);
        expectedThread = thread;
    };
    const update = (thread: ScreenAgentThread, patch?: Partial<ScreenWizardFields>) => {
        try {
            saveThread(thread);
            if (patch) studio.onFieldsChange(patch);
            setError("");
            return true;
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : "保存对话失败");
            return false;
        }
    };
    // 生图授权只来自本页本轮操作。等新草稿、尺寸工作图和报价生效后再提交，不从历史消息恢复授权。
    const generationTarget = (next: ScreenWizardFields, count: number) => canonicalize([draftKey, count, next, ...assets]);
    const queueGeneration = (next: ScreenWizardFields, count: number, imageModel = studio.model, size?: string) => {
        if (agent.recovering || draftStage(next) !== "ready" || !screenHasBrief(next, !!studio.mask)) return;
        setQueued({ target: generationTarget(next, count), imageModel, size });
    };
    useEffect(() => {
        if (!queued || sending) return;
        if (
            queued.target !== generationTarget(fields, messages.length) ||
            (queued.waitingSource && queued.waitingSource !== turnSource) ||
            studio.model !== queued.imageModel ||
            (queued.size && queued.size !== (studio.modelSize || studio.size)) ||
            input.trim() ||
            agent.recovering ||
            studio.busy ||
            studio.uploading ||
            studio.promptWait
        ) {
            setQueued(undefined);
            setError("当前草稿或任务已变化，请核对后重新生成。");
            return;
        }
        if (!agent.isCurrentDraft() || studio.preparingStructure || studio.quotePending) {
            // 同轮的字段和参数已应用。等待工作图或报价时，不能把后续同步进来的设置一并提交。
            if (!queued.waitingSource) setQueued({ ...queued, waitingSource: turnSource });
            return;
        }
        setQueued(undefined);
        if (!studio.canGenerate || studio.disabledReason) {
            if (!studio.disabledReason) setError("请检查当前生成设置。");
            return;
        }
        void studio.generate();
    });
    const applySuggestion = (generate: boolean) => {
        if (blocked || !suggestedPatch || !suggestedFields || (generate && (input.trim() || !canUseSuggestion || agent.recovering))) return;
        if (update({ messages, offerGeneration: generate }, suggestedPatch) && generate) queueGeneration(suggestedFields, messages.length);
    };
    const directEdit = reference && refiner.free && !pending;
    const ask = async () => {
        const text = input.trim();
        if (!text || blocked || (!directEdit && agent.unavailable) || request.current) return;
        if (unrelated) {
            setError("这里只处理异形屏制作。" + (reference ? "请描述想精修的区域和效果。" : screenAgentQuestions[stage]));
            return;
        }
        if (directEdit && reference) {
            if (refiner.unavailable) {
                setError(refiner.unavailable);
                return;
            }
            const next: ScreenAgentThread = { messages: [...messages, { ...userMessage(text), referenceLabel: labelsById.get(reference.versionId) }], refinement: { versionId: reference.versionId, prompt: input }, offerGeneration: false };
            if (update(next)) {
                setInput("");
                refiner.submit(next);
            }
            return;
        }
        const controller = new AbortController();
        // 已有版本绑定在原消息后时保留原位置。其他原文重试用同一条气泡。
        const previous = !lastResult && retrying(text) ? messages.slice(0, -1) : messages;
        const turn = userMessage(text);
        const waiting: ScreenAgentMessage[] = [...previous, { ...turn, incomplete: true }];
        request.current = controller;
        setError("");
        setSending(true);
        try {
            const result = await agent.send(
                text,
                previous.slice(-12),
                controller.signal,
                retry,
                (receipt) => {
                    saveThread({ messages: waiting, suggestion, refinement: reference, pending: { source: turnSource, message: text, model: agent.model, receipt } });
                },
                { stage, question: cardQuestion ?? question, suggestion: stale || reference ? undefined : suggestion?.patch, settings: screenAgentSettings(studio, agent) },
            );
            if (controller.signal.aborted) return;
            const changed = latest.current !== turnSource;
            if (result.intent === "refine" || (result.intent === "suggest" && result.editPrompt)) {
                if (changed) throw new Error("草稿、底图或精修模型已变化，请核对后重新发送。");
                const versionId = refiner.versionId;
                if (!versionId || (reference && reference.versionId !== versionId)) throw new Error(refiner.unavailable || "请先引用需要精修的成图。");
                const label = labelsById.get(versionId);
                if (!label || result.targetVersion !== label) throw new Error("助手未确认正确的底图版本，本轮未提交精修。请核对「引用精修」的底图后重新发送。");
                const useExisting = result.base === "refinement";
                if (useExisting && !reference?.prompt) throw new Error("上轮精修方案已失效，请重新描述修改内容。");
                const next: ScreenAgentThread = {
                    messages: [...previous, { ...turn, referenceLabel: label }, { role: "assistant", text: result.reply }],
                    suggestion,
                    refinement: refiner.free ? { versionId, prompt: input } : useExisting ? reference : { versionId, prompt: result.editPrompt, editMode: result.editMode },
                    offerGeneration: false,
                };
                if (update(next)) {
                    setInput("");
                    if (!refiner.unavailable && result.intent === "refine" && refining) refiner.submit(next);
                }
                return;
            }
            // 引用锁定的是成图，仍可咨询或改设置，不能用该图的上下文覆盖基础草稿。
            if (reference && (result.intent === "generate" || result.intent === "suggest" || result.base === "suggestion" || Object.keys(result.patch).length)) throw new Error("如需修改基础草稿或重新生成，请先取消引用。");
            if (result.base === "suggestion" && !suggestedPatch) throw new Error("上轮提示词已失效，请按当前草稿重新描述。");
            const plan = planScreenAgentReply(fields, result, stale ? undefined : suggestion?.patch, { changed, hasStructure: !!studio.mask });
            const edits = plan.applySettings && result.settings !== undefined ? planScreenAgentSettings(studio, agent, result.settings) : undefined;
            const reply = edits?.summary ? result.reply + "\n已更新设置：" + edits.summary : result.reply;
            const next: ScreenAgentThread = {
                messages: [...previous, turn, { role: "assistant", text: reply, proposal: result.patch, ...(!changed && !reference && result.askFor && { askFor: result.askFor }) }],
                suggestion: plan.proposal ? { source, patch: plan.proposal } : plan.keepSuggestion && !stale ? suggestion : undefined,
                refinement: reference,
                offerGeneration: plan.offerGeneration,
            };
            if (update(next, plan.apply)) {
                edits?.apply();
                setInput("");
                if (changed) setError("草稿、参考素材或生成设置已变化，本轮没有执行修改或生图。");
                else if (plan.generate && !refining && (stage === "ready" || canUseSuggestion)) queueGeneration({ ...fields, ...plan.apply }, next.messages.length, edits?.imageModel, edits?.size);
            }
        } catch (reason) {
            if (controller.signal.aborted) return;
            if (reason instanceof ScreenAgentPendingError) {
                if (!update({ messages: waiting, suggestion, refinement: reference, pending: { source: turnSource, message: text, model: agent.model, receipt: reason.receipt } })) return;
            } else if (!update({ messages: waiting, suggestion, refinement: reference })) return;
            setError(reason instanceof Error ? reason.message : "对话失败，请重试。");
        } finally {
            request.current = null;
            if (!controller.signal.aborted) setSending(false);
        }
    };
    const fill = (patch: Partial<ScreenWizardFields>, text: string, fromInput = false) => {
        if (blocked) return;
        if (update({ messages: [...messages, userMessage(text)], suggestion: manual ? { source, patch } : undefined }, manual ? undefined : patch) && fromInput) setInput("");
    };
    const openSettings = (step: 1 | 2 | 3 | 4) => {
        settingsDraft.current = fields;
        setSettingsError(undefined);
        setSettings(step);
    };
    useEffect(() => setSettingsError(undefined), [settings, fields.scene]);
    const cancelSettings = () => {
        if (settingsDraft.current) studio.onFieldsChange(settingsDraft.current);
        settingsDraft.current = undefined;
        setSettingsError(undefined);
        setSettings(undefined);
    };
    const completeSettings = () => {
        if (settings === 3 && !fields.scene.trim() && !fields.legacyPrompt.trim()) {
            setSettingsError("请填写画面主题后再完成");
            document.querySelector<HTMLElement>(".screen-agent-scene [aria-required='true']")?.focus();
            return;
        }
        settingsDraft.current = undefined;
        setSettingsError(undefined);
        setSettings(undefined);
    };
    const generateButton = (label: string) => (
        <Button type="primary" icon={<WandSparkles size={15} />} disabled={blocked || !!disabledReason || !studio.canGenerate} onClick={() => void studio.generate()}>
            {agent.generation ? "生成中" : agent.recovering || studio.generateLabel === "重试费用确认" ? studio.generateLabel : label}
        </Button>
    );
    const guide = (
        <section className="screen-dialog-guide">
            {(stage !== "ready" || lastMessage?.role !== "assistant") && (
                <div className="screen-dialog-caption">
                    <Box size={17} aria-hidden />
                    {stageLabel(stage)}
                </div>
            )}
            {question && <p>{question}</p>}
            {showChoice && (
                <div className="screen-review-actions" role="group" aria-label="生图选择">
                    {generateButton("用这版生成")}
                    <Button
                        disabled={blocked}
                        onClick={() => {
                            if (update({ messages, offerGeneration: false })) setFocusRequest((n) => n + 1);
                        }}
                    >
                        继续调整
                    </Button>
                    {studio.model && <small>{[pickerModelDisplayName(studio.config, studio.model), studio.size].filter(Boolean).join(" · ")}</small>}
                </div>
            )}
            {stage === "structure" && (
                <div className="screen-review-actions">
                    <Button disabled={blocked} onClick={() => media.pick("line")}>
                        上传线稿
                    </Button>
                    <Button disabled={blocked} onClick={() => media.pick("mask")}>
                        上传蒙版
                    </Button>
                </div>
            )}
            {stage === "style" && (
                <fieldset disabled={blocked}>
                    <ScreenProductionStyles value={fields.productionStyle} onChange={(patch) => fill(patch, patch.productionStyle!)} />
                </fieldset>
            )}
            {stage === "scene" && (
                <div className="screen-review-actions">
                    <Button disabled={blocked} size="small" onClick={() => setInput("一瓶香水从盛开的花瓣中升起，水珠沿瓶身滚落。")}>
                        香水展示
                    </Button>
                    <Button disabled={blocked} size="small" onClick={() => setInput("机械豹从未来城市的霓虹隧道中冲出，前爪伸向观众。")}>
                        机械豹
                    </Button>
                    <Button disabled={blocked} size="small" onClick={() => setInput("白鲸迎面游来，鱼鳍探出转角屏，带起水花。")}>
                        白鲸出屏
                    </Button>
                </div>
            )}
            {stage === "composition" && (
                <div className="screen-review-actions">
                    {["主体探出边框，背景向内延伸", "主体悬浮在屏幕中心", "前景穿出屏幕，主体留在框内"].map((text) => (
                        <Button key={text} size="small" disabled={blocked} onClick={() => fill({ space: text }, text)}>
                            {text}
                        </Button>
                    ))}
                </div>
            )}
            {stage === "lighting" && (
                <div className="screen-review-actions">
                    {lightingPresets.map((light) => (
                        <Button key={light.file} disabled={blocked} onClick={() => fill({ lighting: light.text }, light.text)}>
                            {light.name}
                        </Button>
                    ))}
                </div>
            )}
            {(stage === "style" || stage === "composition" || stage === "lighting") && (
                <Button
                    type="link"
                    disabled={blocked}
                    onClick={() => {
                        if (update({ messages: [...messages, userMessage("跳过此项")] })) agent.skip(stage);
                    }}
                >
                    跳过此项
                </Button>
            )}
        </section>
    );
    return (
        <section
            className="screen-dialog"
            aria-label="裸眼 3D Agent"
            onDragOver={(event) => {
                if (event.dataTransfer.types.includes("Files")) event.preventDefault();
            }}
            onDrop={(event) => {
                event.preventDefault();
                media.choose(event.dataTransfer.files);
            }}
        >
            <ol className="screen-agent-progress" aria-label="异形屏制作进度">
                {["屏幕结构", "制作风格", "画面描述", "生成单帧", "精修", "交付"].map((label, index) => (
                    <li key={label} aria-current={index + 1 === phase ? "step" : undefined} data-done={index + 1 < phase}>
                        <span>{index + 1 < phase ? <Check size={13} /> : index + 1}</span>
                        <span className="screen-phase-name">{label}</span>
                    </li>
                ))}
            </ol>
            <div className="screen-dialog-scroll" ref={scroll}>
                {welcome ? (
                    <ScreenAgentWelcome pick={media.pick} disabled={blocked} />
                ) : (
                    <div className="screen-dialog-feed" role="log">
                        {origin && (
                            <>
                                <strong>{agent.sourceVersionId ? "基于 " + labelsById.get(origin.id) + " 的修改稿" : "当前版本"}</strong>
                                <ScreenAgentResult label={labelsById.get(origin.id)!} item={origin} studio={studio} disabled={blocked} original onReference={setReference} />
                            </>
                        )}
                        {resultAt(0)}
                        {messages.map((message, index) => (
                            <Fragment key={index}>
                                <ChatMessage message={outgoing && index === messages.length - 1 && retrying(outgoing) ? { ...message, incomplete: undefined } : message} />
                                {resultAt(index + 1)}
                            </Fragment>
                        ))}
                        {outgoing && !retrying(outgoing) && <ChatMessage message={userMessage(outgoing)} />}
                        {!blocked && !agent.recovering && ((reference && !continuing) || (!reference && (stage === "ready" || canUseSuggestion))) && (
                            <section className="screen-agent-choice" aria-label="本步模型">
                                <strong>{refining ? "选择精修模型" : "选择生图模型"}</strong>
                                {refining ? (
                                    <div className="screen-dialog-model" role="group" aria-label="精修模型">
                                        <span>精修模型</span>
                                        <ModelPicker
                                            config={agent.config}
                                            value={refiner.model}
                                            capability="image"
                                            modelFilter={(entry) => refiner.choices.includes(entry)}
                                            disabled={blocked || !refiner.choices.length}
                                            onChange={refiner.setModel}
                                            placeholder={refiner.choices.length ? "精修模型" : "暂无可用"}
                                            fullWidth
                                            showSelectedPrice={false}
                                            showOptionPrices
                                            variant="creation"
                                        />
                                    </div>
                                ) : (
                                    <div className="screen-dialog-model" role="group" aria-label="基础模型">
                                        <span>基础模型</span>
                                        <ModelPicker
                                            config={studio.config}
                                            value={studio.model}
                                            capability="image"
                                            modelDisabledReason={(model) => screenModelError(studio.config, model, !!studio.effectiveMaskStorageKey)}
                                            disabled={blocked}
                                            onChange={studio.setModel}
                                            placeholder="基础模型"
                                            fullWidth
                                            showSelectedPrice={false}
                                            showOptionPrices
                                            variant="creation"
                                        />
                                    </div>
                                )}
                                {!refining && (
                                    <Button type="text" aria-label="生成参数" title="生成参数" icon={<SlidersHorizontal size={16} />} onClick={() => openSettings(4)}>
                                        {studio.size || "参数"}
                                    </Button>
                                )}
                            </section>
                        )}
                        {queued ? (
                            <p role="status">
                                正在核对本轮草稿和费用…{" "}
                                <Button size="small" onClick={() => setQueued(undefined)}>
                                    取消生图
                                </Button>
                            </p>
                        ) : sending ? (
                            <p role="status">正在整理画面信息…</p>
                        ) : reference ? (
                            !studio.busy && (
                                <section className="screen-agent-suggestion">
                                    <strong>
                                        {referenceLabel} · {continuing ? "继续上次精修" : cardQuestion || "精修底图"}
                                    </strong>
                                    {editPrompt && <p>{editPrompt}</p>}
                                    {continuing && reference.prompt && reference.prompt !== editPrompt && <small>继续任务会沿用上次提交的要求。新的修改要求已保留，完成后可再确认。</small>}
                                    {reviewReplacement && <small>{reviewReplacement.models.length ? "请选择能读取全部图片的文本模型。继续校对会复用已有精修图，可能消耗文本积分。" : "暂无可用的校对模型。可在精修进度中查看已生成的图片。"}</small>}
                                    {continuing ? (
                                        <div className="screen-review-actions">
                                            <Button
                                                type="primary"
                                                disabled={blocked || !!studio.refinement?.unavailableReason || !!(reviewReplacement && !reviewReplacement.models.includes(agent.model))}
                                                onClick={reviewReplacement ? () => reviewReplacement.onReplace(agent.model) : studio.refinement?.onResume}
                                            >
                                                {reviewReplacement ? "更换文本模型并继续校对" : "继续精修任务"}
                                            </Button>
                                            <Button disabled={blocked} onClick={studio.openHistory}>
                                                查看精修进度
                                            </Button>
                                        </div>
                                    ) : (
                                        reference.prompt && (
                                            <div className="screen-review-actions">
                                                {retryRegistration && (
                                                    <Button disabled={blocked || !studio.refinement?.retryTextModels?.includes(agent.model)} onClick={() => retryRegistration(agent.model)}>
                                                        继续对位和校对
                                                    </Button>
                                                )}
                                                <Button
                                                    type="primary"
                                                    icon={<WandSparkles size={15} />}
                                                    disabled={blocked || !!refiner.unavailable || (!refiner.free && !!agent.unavailable) || !!input.trim() || !!pending}
                                                    onClick={() => refiner.submit(agent.thread!)}
                                                >
                                                    精修这张
                                                </Button>
                                                <Button disabled={blocked} onClick={() => setFocusRequest((n) => n + 1)}>
                                                    继续调整
                                                </Button>
                                            </div>
                                        )
                                    )}
                                </section>
                            )
                        ) : suggestedFields ? (
                            <section className="screen-agent-suggestion">
                                <strong>{cardQuestion || "已整理好建议。更新草稿后继续填写" + stages[suggestedStage ?? stage][0] + "。"}</strong>
                                <details key={messages.length}>
                                    <summary>查看完整提示词</summary>
                                    <p>{screenWizardPrompt(suggestedFields, "zh")}</p>
                                    {canUseSuggestion && (
                                        <Button type="link" size="small" disabled={blocked} onClick={() => applySuggestion(false)}>
                                            只更新草稿
                                        </Button>
                                    )}
                                </details>
                                {replacesScene && <small>使用这版会一并更新场景和原屏内材质「{fields.finish}」。</small>}
                                {manual && <small>使用这版将替换当前手改的正向提示词。</small>}
                                {canUseSuggestion && (
                                    <small>
                                        {[studio.model && pickerModelDisplayName(studio.config, studio.model), studio.size, disabledReason || suggestionIssue || (studio.quotePending ? "正在确认费用…" : studio.quoteLabel)].filter(Boolean).join(" · ")}
                                    </small>
                                )}
                                <div className="screen-review-actions">
                                    {!canUseSuggestion && (
                                        <Button disabled={blocked} onClick={() => applySuggestion(false)}>
                                            只更新草稿
                                        </Button>
                                    )}
                                    {canUseSuggestion &&
                                        !agent.recovering &&
                                        (studio.generateLabel === "重试费用确认" ? (
                                            generateButton(studio.generateLabel)
                                        ) : (
                                            <Button type="primary" icon={<WandSparkles size={15} />} disabled={blocked || !!disabledReason || !!suggestionIssue || studio.quotePending || !studio.model} onClick={() => applySuggestion(true)}>
                                                用这版生成
                                            </Button>
                                        ))}
                                    <Button disabled={blocked} onClick={() => setFocusRequest((n) => n + 1)}>
                                        继续调整
                                    </Button>
                                    <Button type="text" disabled={blocked} onClick={() => update({ messages, offerGeneration: false })}>
                                        忽略
                                    </Button>
                                </div>
                            </section>
                        ) : (
                            <>
                                {stale && <small>草稿或参考素材已变化，请重新发送要求。</small>}
                                {!studio.busy && (stage !== "ready" || showChoice) && guide}
                            </>
                        )}

                        {studio.mask && !reference && (
                            <section className="screen-dialog-summary">
                                <div className="screen-review-actions">
                                    <button type="button" disabled={blocked} onClick={() => openSettings(1)}>
                                        {studio.maskSource === "standalone" ? "仅蒙版" : studio.effectiveMaskStorageKey ? "线稿和蒙版" : "仅线稿"}
                                    </button>
                                    <button type="button" disabled={blocked} onClick={() => openSettings(2)}>
                                        {fields.productionStyle || (fields.visualStyle ? "自定义风格" : studio.styleReference ? "参考图风格" : "设置风格")}
                                    </button>
                                    <button type="button" disabled={blocked} onClick={() => openSettings(3)}>
                                        编辑画面描述
                                    </button>
                                </div>
                                {studio.maskSource === "standalone" && <small>蒙版仅限定范围与开孔。要控制转角透视，可通过「＋」补充线稿。</small>}
                                {studio.maskSource === "uploaded" && <small>已保留手动蒙版。更换线稿后，可点「线稿和蒙版」进行叠加检查。</small>}
                                {studio.referencesNeedOptimization && <small>生成时会按当前参考图重新优化发送稿，保留草稿原文。</small>}
                                {studio.prompt && (
                                    <details>
                                        <summary>当前草稿{manual ? " · 已手改提示词" : ""}</summary>
                                        <p>{studio.prompt}</p>
                                    </details>
                                )}
                            </section>
                        )}
                    </div>
                )}
            </div>
            <div className="screen-dialog-dock">
                {(error || studio.error) && <p role="alert">{error || studio.error}</p>}
                {pending && !sending && <p>{retry?.taskId ? "原任务已提交，继续读取不会重复提交。" : retry ? "重试将先查询原任务。" : "上次任务状态未确认，发送将创建新任务。"}</p>}
                {studio.uploading ? (
                    <p role="status">正在上传素材…</p>
                ) : studio.busy || studio.promptWait ? (
                    <p role="status">
                        {studio.statusText}{" "}
                        {studio.promptWait && (
                            <>
                                <Button size="small" onClick={studio.promptWait.stop}>
                                    停止等待
                                </Button>{" "}
                                已提交的文字任务仍可能计费。
                            </>
                        )}
                    </p>
                ) : (
                    <>
                        {reference && !reviewReplacement && <p>{refiner.unavailable || (refiner.free ? "自由精修仅使用引用图和你的原文，按生图模型计费。" : "将用这张图及其原始结构精修一张，文本校对按所选文本模型计费。")}</p>}
                        {directEdit ? null : agent.unavailable ? (
                            <p>{agent.unavailable}</p>
                        ) : (
                            (media.tray || refiner.versionId) && (
                                <p>
                                    {attachments.length ? "本轮文字模型将读取" + attachments.join("、") + "。" : "本轮文字模型只读取文字。"}
                                    {!reference && ((studio.subject && fields.useSubject) || studio.styleReference) && "主体和风格参考图用于整理提示词。"}
                                </p>
                            )
                        )}
                        {showGenerate && !sending && !queued && !error && <p>{disabledReason || studio.disabledReason || (studio.quotePending ? "正在确认费用…" : studio.quoteLabel)}</p>}
                    </>
                )}
                {!blocked && !pending && !agent.recovering && (
                    <div className="screen-next-action" role="status" aria-live="polite" aria-atomic="true">
                        <div key={[stage, nextAction[0], reference?.versionId, lastResult?.id].join(":")}>
                            <strong>{nextAction[0]}</strong>
                            <span>{nextAction[1]}</span>
                        </div>
                    </div>
                )}
                <AgentChatComposer
                    references={pending || continuing || blocked ? [] : imageOptions}
                    onPickImage={(id) => {
                        if (blocked || pending || continuing || !imageOptions.some((item) => item.nodeId === id)) return false;
                        if (reference?.versionId === id) return true;
                        return update({ ...agent.thread, messages, refinement: { versionId: id } });
                    }}
                    prompt={input}
                    focusRequest={focusRequest}
                    onPromptChange={setInput}
                    theme={theme}
                    includeAssetLibrary={false}
                    placeholder={reference ? "描述要改的地方，例如「把水面的反光调柔和一点」" : stages[stage][1]}
                    disabled={blocked}
                    sending={sending}
                    submitDisabled={directEdit ? !!refiner.unavailable : !!agent.unavailable}
                    onSubmit={() => void ask()}
                    submitActionLabel={directEdit ? "自由精修" : retry?.taskId ? "继续读取" : retry ? "重试发送" : "发送"}
                    onAddFiles={media.choose}
                    addMenu={media.addMenu}
                    contextBar={media.tray}
                    left={
                        <div className="screen-dialog-model screen-thinking-model" role="group" aria-label="思考模型">
                            <ModelPicker
                                showSelectedTags
                                config={agent.config}
                                value={agent.model}
                                capability="text"
                                modelFilter={(entry) => agent.choices.includes(entry)}
                                requirements={agent.requirements}
                                disabled={blocked || !!pending || !agent.choices.length}
                                onChange={agent.setModel}
                                placeholder={agent.model ? pickerModelDisplayName(agent.config, agent.model) : "暂无可用模型"}
                                fullWidth
                                showSelectedPrice={false}
                                showOptionPrices
                                variant="creation"
                            />
                        </div>
                    }
                    submitAccessory={
                        showGenerate ? (
                            generateButton("生成图片")
                        ) : !reference && direct && input.trim() && (!suggestion || stale) ? (
                            <Button disabled={blocked} onClick={() => fill({ [direct]: input.trim() }, input.trim(), true)}>
                                填入{labels[direct]}
                            </Button>
                        ) : undefined
                    }
                />
            </div>
            {media.dialogs}
            {settings && (
                <AppModal
                    open
                    centered
                    wrapClassName="screen-agent-wrap"
                    className={"screen-agent-modal screen-agent-settings" + (settings === 3 ? " screen-agent-scene" : "")}
                    title={
                        settings === 3 ? (
                            <>
                                画面描述
                                <Popover trigger="click" placement="bottomRight" content={<div className="screen-agent-scene-hint">{screenSceneHint}</div>}>
                                    <button type="button" className="screen-agent-scene-help" aria-label="查看画面描述说明">
                                        <CircleHelp size={14} aria-hidden />
                                    </button>
                                </Popover>
                            </>
                        ) : (
                            ["屏幕结构", "制作风格", "画面描述", "生成参数"][settings - 1]
                        )
                    }
                    width={settings === 1 ? 980 : settings === 3 ? 1120 : 800}
                    footer={
                        <Button type="primary" onClick={completeSettings}>
                            完成
                        </Button>
                    }
                    onCancel={cancelSettings}
                >
                    {settingsError && (
                        <p role="alert" className="screen-agent-settings-error">
                            {settingsError}
                        </p>
                    )}
                    {settings === 1 ? <ScreenWizard {...screenWizardProps(studio, settings)} /> : <WizardPanel {...screenWizardProps(studio, settings)} agentScene={settings === 3} sceneRequiredInvalid={!!settingsError} />}
                    {studio.error && <p role="alert">{studio.error}</p>}
                </AppModal>
            )}
        </section>
    );
}
