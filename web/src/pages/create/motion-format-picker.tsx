import { Popover, Switch } from "antd";
import { ChevronDown, Clock3 } from "lucide-react";
import { formats, ratios, type FilmRatio } from "./motion-format";
function Shape({ ratio }: { ratio: FilmRatio }) {
    const [w, h] = formats[ratio];
    return (
        <span className="fm-shape" aria-hidden>
            <i style={{ width: Math.round((16 * w) / Math.max(w, h)), height: Math.round((16 * h) / Math.max(w, h)) }} />
        </span>
    );
}
export function MotionFormatPicker({
    open,
    setOpen,
    ratio,
    setRatio,
    seconds,
    setSeconds,
    auto,
    setAuto,
    busy,
}: {
    open: string;
    setOpen: (k: string) => void;
    ratio: FilmRatio;
    setRatio: (r: FilmRatio) => void;
    seconds: number;
    setSeconds: (n: number) => void;
    auto: boolean;
    setAuto: (v: boolean) => void;
    busy: boolean;
}) {
    return (
        <>
            <Popover
                open={open === "ratio"}
                onOpenChange={(v) => setOpen(v ? "ratio" : "")}
                trigger="click"
                placement={window.innerWidth < 600 ? "bottom" : "bottomLeft"}
                arrow={false}
                content={
                    <div className="fm-format-popup">
                        <strong>画面比例</strong>
                        <div className="fm-ratio-grid">
                            {ratios.map((r) => (
                                <button
                                    type="button"
                                    key={r}
                                    aria-pressed={r === ratio}
                                    onClick={() => {
                                        setRatio(r);
                                        setOpen("");
                                    }}
                                >
                                    <Shape ratio={r} />
                                    {r}
                                </button>
                            ))}
                        </div>
                    </div>
                }
            >
                <button type="button" className="fm-format-button" disabled={busy} aria-label={"画面比例 " + ratio} aria-expanded={open === "ratio"}>
                    <Shape ratio={ratio} />
                    {ratio}
                    <ChevronDown size={13} />
                </button>
            </Popover>
            <Popover
                open={open === "duration"}
                onOpenChange={(v) => setOpen(v ? "duration" : "")}
                trigger="click"
                placement={window.innerWidth < 600 ? "bottom" : "bottomLeft"}
                arrow={false}
                content={
                    <div className="fm-format-popup fm-time">
                        <div>
                            <strong>视频时长</strong>
                            <output>{auto ? "自动" : `${seconds}s`}</output>
                        </div>
                        <input
                            type="range"
                            min={5}
                            max={60}
                            step={1}
                            aria-label="视频时长"
                            aria-valuetext={`${seconds} 秒`}
                            value={seconds}
                            disabled={auto}
                            style={{ "--portion": `${((seconds - 5) / 55) * 100}%` } as React.CSSProperties}
                            onChange={(e) => setSeconds(Number(e.target.value))}
                        />
                        <div>
                            <label htmlFor="fm-auto-duration">Agent 自动匹配时长</label>
                            <Switch id="fm-auto-duration" aria-label="Agent 自动匹配时长" checked={auto} onChange={setAuto} />
                        </div>
                    </div>
                }
            >
                <button type="button" className="fm-format-button" disabled={busy} aria-expanded={open === "duration"} aria-label={"视频时长 " + (auto ? "自动" : seconds + " 秒")}>
                    <Clock3 size={16} />
                    {auto ? "自动时长" : `${seconds}s`}
                    <ChevronDown size={13} />
                </button>
            </Popover>
        </>
    );
}
