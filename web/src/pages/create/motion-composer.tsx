import { useEffect, useRef, useState } from "react";
import { App, Dropdown, Tooltip } from "antd";
import { ArrowUp, ChevronDown, CodeXml, Info, Plus, X, Zap } from "lucide-react";
import { modelOptionName, selectableModelsByCapability, type AiConfig } from "@/stores/use-config-store";
import { modelCompatibilityError } from "@/lib/model-selection";
import { MotionFormatPicker } from "./motion-format-picker";
import type { FilmRatio } from "./motion-format";
import type { MotionProject } from "./motion-project";

export type MotionEdit = {
    ratio: FilmRatio;
    seconds: number;
    auto: boolean;
    files: File[];
    text: string;
    model?: string;
};

type Props = {
    item: MotionProject;
    busy: boolean;
    config: AiConfig;
    choice: string;
    setChoice: (model: string) => void;
    onSend: (edit: MotionEdit) => void;
};

export function MotionComposer({ item, busy, config, choice, setChoice, onSend }: Props) {
    const { message } = App.useApp();
    const input = useRef<HTMLInputElement>(null);
    const [text, setText] = useState("");
    const [files, setFiles] = useState<File[]>([]);
    const [urls, setUrls] = useState<string[]>([]);
    const [panel, setPanel] = useState("");
    const [ratio, setRatio] = useState<FilmRatio>(item.plan.ratio ?? "16:9");
    const [seconds, setSeconds] = useState(item.plan.duration ?? 15);
    const [auto, setAuto] = useState(!!item.autoDuration);
    const models = selectableModelsByCapability(config, "text").filter(
        (m) =>
            !files.length ||
            !modelCompatibilityError(config, m, {
                capability: "text",
                input: { imageCount: files.length, textCount: 1, characterCount: 0, audioCount: 0, videoCount: 0 },
            }),
    );
    const model = models.includes(choice) ? choice : models[0];
    const changed = ratio !== (item.plan.ratio ?? "16:9") || auto !== !!item.autoDuration || (!auto && seconds !== (item.plan.duration ?? 15));
    const canSend = !busy && (!!text.trim() || changed || files.length > 0);
    useEffect(() => {
        const next = files.map((file) => URL.createObjectURL(file));
        setUrls(next);
        return () => next.forEach((url) => URL.revokeObjectURL(url));
    }, [files]);
    function send() {
        if (!canSend) return;
        if (files.length && !model) return void message.warning("暂无支持这些参考图的模型，请减少参考图或移除图片。");
        setPanel("");
        onSend({ text: text.trim(), files, ratio, seconds, auto, model });
    }
    const billing = "文案和节奏调整优先在本机完成。调用模型时按渠道计费，参考图仅用于本次编排，不会重新生成画面。";
    return (
        <div className="fm-chat">
            <div className="fm-assets">
                <input
                    ref={input}
                    hidden
                    type="file"
                    multiple
                    accept="image/png,image/jpeg,image/webp"
                    onChange={(e) => {
                        const incoming = Array.from(e.target.files ?? []);
                        e.target.value = "";
                        if (files.length + incoming.length > 2) return void message.warning("最多上传两张参考图");
                        if (incoming.some((file) => !["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > 10 * 1024 * 1024)) return void message.warning("请选择 10 MB 以内的 JPG、PNG 或 WebP 图片");
                        setFiles([...files, ...incoming]);
                    }}
                />
                {files.length < 2 && (
                    <button type="button" disabled={busy} onClick={() => input.current?.click()} aria-label="上传本次编排参考图" title="参考图仅用于本次编排">
                        <Plus size={18} />
                        上传
                    </button>
                )}
                {urls.map((url, i) => (
                    <span key={url}>
                        <img src={url} alt={`参考图 ${i + 1}`} />
                        <button disabled={busy} aria-label="移除参考图" onClick={() => setFiles(files.filter((_, j) => j !== i))}>
                            <X size={13} />
                        </button>
                    </span>
                ))}
            </div>
            <textarea
                rows={2}
                aria-label="修改视频"
                disabled={busy}
                maxLength={2000}
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !e.repeat) {
                        e.preventDefault();
                        send();
                    }
                }}
                placeholder="一句话描述你的需求或创意，让 Agent 帮你调整视频"
            />
            <div className="fm-row">
                {model ? (
                    <Dropdown
                        trigger={["click"]}
                        placement="topLeft"
                        menu={{
                            selectedKeys: [model],
                            items: models.map((m) => ({ key: m, label: modelOptionName(m) })),
                            onClick: ({ key }) => setChoice(key),
                            style: { maxHeight: 300, overflowY: "auto" },
                        }}
                    >
                        <button className="fm-model" disabled={busy} aria-label={`选择编排模型，当前为 ${modelOptionName(model)}`}>
                            <CodeXml size={16} />
                            <span>{modelOptionName(model)}</span>
                            <ChevronDown size={13} />
                        </button>
                    </Dropdown>
                ) : (
                    <small>{files.length ? "无可用模型" : "本机编辑"}</small>
                )}
                <MotionFormatPicker open={panel} setOpen={setPanel} {...{ ratio, setRatio, seconds, setSeconds, auto, setAuto, busy }} />
                <div className="fm-spacer" />
                <Tooltip title={billing}>
                    <button className="fm-billing" aria-label={billing}>
                        <Zap size={14} />
                        <span>按量计费</span>
                        <Info size={13} />
                    </button>
                </Tooltip>
                <button aria-label="发送修改" className="fm-primary" disabled={!canSend} onClick={send}>
                    <ArrowUp size={17} />
                </button>
            </div>
        </div>
    );
}
