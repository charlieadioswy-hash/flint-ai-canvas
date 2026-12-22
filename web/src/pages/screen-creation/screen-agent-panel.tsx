import { Button, Input } from "antd";
import { canonicalize } from "json-canonicalize";
import { ArrowUp, Check, ImagePlus, Sparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ModelPicker } from "@/components/model-picker";
import { screenProjectSteps } from "@/lib/canvas/irregular-screen-workflow";
import type { ScreenWizardFields } from "@/lib/canvas/irregular-screen-fields";
import type { ScreenStudioProps } from "./screen-creation-types";
import { ScreenAgentPendingError, type ScreenAgentMessage, type ScreenAgentReceipt, type ScreenAgentReply } from "./screen-agent-task";
import "./screen-agent-panel.css";

type Props = { studio: ScreenStudioProps; agent: NonNullable<ScreenStudioProps["agent"]>; visible: boolean };
type Suggestion = ScreenAgentReply & { source: string };
const examples = [
    ["3D卡通产品展示", "我想做一个 3D 卡通风格的产品展示画面，请帮我设计场景和构图。"],
    ["未来科技动物", "想生成一个未来科技感的动物形象，请给出主体、动作和出屏效果。"],
    ["可爱风 + 边框材质", "我想做一幅可爱风格的画面，有哪些合适的边框材质？"],
];
const labels: Partial<Record<keyof ScreenWizardFields, string>> = {
    productionStyle: "制作风格",
    styleTags: "类型风格",
    visualStyle: "自定义风格",
    scene: "主题",
    frameMaterial: "边框材质",
    frameShape: "边框造型",
    subject: "主体",
    useSubject: "使用主体描述和参考图",
    space: "场景描述",
    action: "动作",
    lighting: "光影",
    atmosphere: "氛围",
    finish: "屏内材质",
    position: "主体位置",
    scale: "主体尺度",
    foreground: "前景",
    midground: "中景",
    background: "远景",
    pop: "主体探出内框",
};

export function ScreenAgentPanel({ studio, agent, visible }: Props) {
    const [messages, setMessages] = useState<ScreenAgentMessage[]>([]);
    const [input, setInput] = useState("");
    const [sending, setSending] = useState(false);
    const [error, setError] = useState("");
    const [unconfirmed, setUnconfirmed] = useState<{ source: string; message: string; model: string; receipt: ScreenAgentReceipt }>();
    const [suggestion, setSuggestion] = useState<Suggestion>();
    const [applied, setApplied] = useState(false);
    const pending = useRef<AbortController | null>(null);
    const thread = useRef<HTMLDivElement>(null);
    const file = useRef<HTMLInputElement>(null);
    useEffect(() => () => pending.current?.abort(), []);
    useEffect(() => {
        if (visible && thread.current) thread.current.scrollTop = thread.current.scrollHeight;
    }, [visible, messages, sending, applied]);

    if (!visible) return null;
    const { fields, mask } = studio;
    // 模型回复只能应用到发起对话时的内容，切换步骤本身不改变草稿。
    const source = canonicalize([fields, mask?.storageKey, studio.effectiveMaskStorageKey, studio.styleReference?.storageKey, studio.subject?.storageKey, studio.selectedResultId]);
    const stale = suggestion && suggestion.source !== source;
    const retry = unconfirmed && unconfirmed.source === source && unconfirmed.message === input.trim() && unconfirmed.model === agent.model ? unconfirmed.receipt : undefined;
    const sendLabel = retry?.taskId ? "继续读取" : retry ? "重试发送" : "发送";
    const proposed = suggestion?.patch;
    // 旧稿可保留未启用的主体信息，恢复时也需要用户确认。
    const includeSubject = proposed && !fields.useSubject && [proposed.subject, proposed.action, proposed.scale, proposed.position, proposed.foreground, proposed.midground, proposed.background, proposed.pop].some(Boolean);
    const patch = includeSubject ? { ...proposed, useSubject: true } : proposed;
    const changes = Object.entries(patch || {}).filter(([key, value]) => JSON.stringify(fields[key as keyof ScreenWizardFields]) !== JSON.stringify(value));
    const blocked = studio.busy || studio.uploading || sending;
    const manual = !!(fields.manualPrompt || fields.promptOverride);
    const ask = async () => {
        const text = input.trim();
        if (!text || blocked || agent.unavailable || pending.current) return;
        const request = new AbortController();
        pending.current = request;
        setError("");
        setSending(true);
        try {
            const result = await agent.send(text, messages.slice(-12), request.signal, retry);
            if (request.signal.aborted) return;
            setUnconfirmed(undefined);
            setMessages((previous) => [...previous, { role: "user", text }, { role: "assistant", text: result.reply, proposal: result.patch }]);
            // 纯问答没有替代方案，仍然允许用户采用刚刚讨论的建议。
            if (Object.keys(result.patch).length || !changes.length || applied || stale) {
                setSuggestion({ ...result, source });
                setApplied(false);
            }
            setInput("");
        } catch (reason) {
            if (request.signal.aborted) return;
            if (reason instanceof ScreenAgentPendingError) setUnconfirmed({ source, message: text, model: agent.model, receipt: reason.receipt });
            else setUnconfirmed(undefined);
            setError(reason instanceof Error ? reason.message : "对话失败，请重试。");
        } finally {
            pending.current = null;
            if (!request.signal.aborted) setSending(false);
        }
    };
    const apply = () => {
        if (!patch || stale || blocked || applied || agent.unavailable) return;
        studio.onFieldsChange({ ...patch, ...(manual ? { manualPrompt: false, promptOverride: "" } : {}) });
        setApplied(true);
        if (!mask || !studio.completedSteps.includes(1)) studio.goStep(1);
        else studio.goStep(3);
    };
    const next = suggestion?.nextStep;
    return (
        <aside className="screen-agent" aria-label="裸眼 3D Agent">
            <header>
                <Sparkles size={17} />
                <strong>裸眼 3D Agent</strong>
                <small>创作助手</small>
            </header>
            <div className="screen-agent-thread" role="log" ref={thread}>
                <p>{mask ? "已载入屏幕结构。描述你想要的场景，我会结合当前草稿给出建议。" : "请先上传屏幕结构图，或直接告诉我你的创意。我会帮你整理风格和画面描述。"}</p>
                {messages.map((message, i) => (
                    <p key={i} data-role={message.role}>
                        {message.text}
                    </p>
                ))}
                {suggestion &&
                    (applied ? (
                        <div className="screen-agent-applied">
                            <Check size={15} />
                            已写入当前草稿
                        </div>
                    ) : stale ? (
                        <small>草稿或参考素材已变化，请重新发送要求。</small>
                    ) : changes.length > 0 ? (
                        <section className="screen-agent-suggestion">
                            <strong>建议修改</strong>
                            <dl>
                                {changes.map(([key, value]) => (
                                    <div key={key}>
                                        <dt>{labels[key as keyof ScreenWizardFields]}</dt>
                                        <dd>{typeof value === "boolean" ? (value ? "开启" : "关闭") : (Array.isArray(value) ? value.join("、") : String(value)) || "清空"}</dd>
                                    </div>
                                ))}
                            </dl>
                            {manual && <small>采用后将用更新的分步描述替换当前手改的正向提示词。</small>}
                            <div className="screen-review-actions">
                                <Button size="small" type="primary" onClick={apply} disabled={blocked || !!agent.unavailable}>
                                    {manual ? "采用并重新汇总" : "采用建议"}
                                </Button>
                                <Button size="small" onClick={() => setSuggestion(undefined)} disabled={sending}>
                                    忽略
                                </Button>
                            </div>
                        </section>
                    ) : null)}
                {next && next !== studio.step && (!stale || applied) && (applied || !changes.length) && (
                    <Button size="small" disabled={blocked} onClick={() => studio.goStep(next)}>
                        前往{screenProjectSteps[next - 1]}
                    </Button>
                )}
                {sending && (
                    <>
                        <p data-role="user">{input}</p>
                        <small role="status">正在整理创作建议…</small>
                    </>
                )}
            </div>
            {!messages.length && !sending && (
                <div className="screen-agent-examples">
                    {examples.map(([title, text]) => (
                        <button key={title} type="button" onClick={() => setInput(text)}>
                            {title}
                        </button>
                    ))}
                </div>
            )}
            <div className="screen-agent-composer">
                <div className="screen-agent-assets">
                    <input
                        ref={file}
                        hidden
                        type="file"
                        accept="image/png,image/jpeg"
                        onChange={(e) => {
                            const selected = e.target.files?.[0];
                            e.target.value = "";
                            if (selected) {
                                studio.goStep(1);
                                void studio.uploadUV(selected);
                            }
                        }}
                    />
                    <Button type="text" size="small" icon={<ImagePlus size={15} />} disabled={blocked} onClick={() => file.current?.click()}>
                        {mask ? "更换结构图" : "上传结构图"}
                    </Button>
                    <small>{agent.attachments.length ? "随消息发送" + agent.attachments.join("、") : "仅发送文字"}</small>
                </div>
                <Input.TextArea
                    aria-label="描述裸眼 3D 画面"
                    placeholder="描述你的想法，或继续补充细节…"
                    autoSize={{ minRows: 2, maxRows: 5 }}
                    value={input}
                    disabled={sending}
                    onChange={(e) => setInput(e.target.value)}
                    onPressEnter={(e) => {
                        if (!e.shiftKey && !e.nativeEvent.isComposing) {
                            e.preventDefault();
                            void ask();
                        }
                    }}
                />
                <div className="screen-agent-tools">
                    <ModelPicker
                        config={agent.config}
                        value={agent.model}
                        capability="text"
                        modelFilter={(entry) => agent.choices.includes(entry)}
                        requirements={agent.requirements}
                        disabled={blocked}
                        onChange={agent.setModel}
                        placeholder="选择文本模型"
                        fullWidth
                        showOptionPrices
                        variant="creation"
                    />
                    <Button type="primary" aria-label={sendLabel} icon={<ArrowUp size={16} />} disabled={blocked || !!agent.unavailable || !input.trim()} loading={sending} onClick={() => void ask()}>
                        {sendLabel}
                    </Button>
                </div>
                {error && <small role="alert">{error}</small>}
                {unconfirmed && !sending && <small>{retry?.taskId ? "原任务已提交，继续读取不会重复提交。" : retry ? "上次提交状态未知，重试将先查询原任务。" : "上次任务状态未确认，当前内容已变化，发送将创建新任务。"}</small>}
                <small>{agent.unavailable || "对话按文本模型计费，生图和精修需手动提交。"}</small>
            </div>
        </aside>
    );
}
