import { useEffect, useRef, useState } from "react";
import { Download, Maximize2, Pause, Play, Volume2, VolumeX, X } from "lucide-react";
import { drawMotion, scoreStyle } from "./motion-render";
import { soundtrack } from "./motion-sound";
import { formats } from "./motion-format";
import type { MotionPlan } from "./motion-plan";

export function MotionResult({ plan, images, download }: { plan: MotionPlan; images: HTMLImageElement[]; download: () => void }) {
    const canvas = useRef<HTMLCanvasElement>(null);
    const largeCanvas = useRef<HTMLCanvasElement>(null);
    const dialog = useRef<HTMLDialogElement>(null);
    const slider = useRef<HTMLInputElement>(null);
    const elapsed = useRef<HTMLOutputElement>(null);
    const [expanded, setExpanded] = useState(false);
    const clock = useRef(0);
    const audio = useRef<AudioContext | null>(null);
    const [playing, setPlaying] = useState(false);
    const [sound, setSound] = useState(false);
    const [width, height] = formats[plan.ratio ?? "16:9"];
    const duration = plan.duration ?? 15;
    function expand() {
        dialog.current?.showModal();
        setExpanded(true);
        setPlaying(true);
    }
    function toggleSound() {
        if (!sound) {
            audio.current ??= new AudioContext();
            void audio.current.resume();
            setPlaying(true);
        }
        setSound(!sound);
    }
    const soundButton = plan.kind !== "science" && (
        <button aria-label={sound ? "静音" : "开启声音"} onClick={toggleSound}>
            {sound ? <Volume2 size={16} /> : <VolumeX size={16} />}
        </button>
    );
    function updateTime() {
        if (slider.current) slider.current.value = String(clock.current);
        if (elapsed.current) elapsed.current.value = clock.current.toFixed(1) + " / " + duration + "s";
    }
    useEffect(
        () => () => {
            void audio.current?.close();
            audio.current = null;
        },
        [],
    );
    useEffect(() => {
        const ctx = (expanded ? largeCanvas : canvas).current?.getContext("2d");
        if (!ctx) return;
        if (!playing) {
            drawMotion(ctx, plan, images, clock.current || (expanded ? 0 : Math.min(1, plan.scenes[0].seconds / 2)));
            updateTime();
            return;
        }
        let source: AudioBufferSourceNode | undefined;
        const ac = audio.current;
        if (sound && ac) {
            const pcm = soundtrack(scoreStyle(plan), duration);
            const buffer = ac.createBuffer(1, pcm.length, 48000);
            buffer.copyToChannel(pcm, 0);
            source = ac.createBufferSource();
            source.buffer = buffer;
            source.connect(ac.destination);
            source.start(0, clock.current);
        }
        const start = performance.now() - clock.current * 1000;
        let frame = 0;
        const tick = () => {
            clock.current = (performance.now() - start) / 1000;
            if (clock.current >= duration) {
                clock.current = 0;
                setPlaying(false);
                return;
            }
            drawMotion(ctx, plan, images, clock.current);
            if (expanded) updateTime();
            frame = requestAnimationFrame(tick);
        };
        tick();
        return () => {
            cancelAnimationFrame(frame);
            source?.stop();
            source?.disconnect();
        };
    }, [playing, sound, plan, images, duration, expanded]);
    return (
        <figure className="fm-result">
            <div style={{ width: Math.min(350, (345 * width) / height) }}>
                <button className="fm-film" aria-label="放大播放成片" onClick={expand}>
                    <canvas ref={canvas} width={width} height={height} />
                    <Play size={20} />
                </button>
                <div className="fm-tools">
                    <button aria-label="放大播放" title="放大播放" onClick={expand}>
                        <Maximize2 size={16} />
                    </button>
                    <button aria-label="下载成片" onClick={download}>
                        <Download size={16} />
                    </button>
                </div>
            </div>
            <dialog
                className="fm-cinema"
                ref={dialog}
                aria-label="成片播放"
                onClose={() => {
                    setPlaying(false);
                    setExpanded(false);
                }}
                onClick={(e) => {
                    if (e.target === e.currentTarget) dialog.current?.close();
                }}
            >
                <button className="fm-close" aria-label="关闭播放" onClick={() => dialog.current?.close()}>
                    <X size={22} />
                </button>
                <button className="fm-screen" aria-label={playing ? "暂停成片" : "继续播放成片"} onClick={() => setPlaying(!playing)}>
                    <canvas ref={largeCanvas} width={width} height={height} />
                    {!playing && <Play size={32} />}
                </button>
                <div className="fm-controls">
                    <button aria-label={playing ? "暂停" : "播放"} onClick={() => setPlaying(!playing)}>
                        {playing ? <Pause size={20} /> : <Play size={20} />}
                    </button>
                    <input
                        ref={slider}
                        aria-label="播放进度"
                        type="range"
                        min="0"
                        max={duration}
                        step="0.01"
                        defaultValue={0}
                        onChange={(e) => {
                            setPlaying(false);
                            clock.current = Math.min(duration - 0.001, e.currentTarget.valueAsNumber);
                            const ctx = largeCanvas.current?.getContext("2d");
                            if (ctx) drawMotion(ctx, plan, images, clock.current);
                            updateTime();
                        }}
                    />
                    <output ref={elapsed} aria-live="off" />
                    {soundButton}
                    <button
                        aria-label="下载视频"
                        onClick={() => {
                            dialog.current?.close();
                            download();
                        }}
                    >
                        <Download size={18} />
                    </button>
                </div>
            </dialog>
            <figcaption>
                <small>
                    {duration} 秒 · {plan.ratio ?? "16:9"}
                </small>
            </figcaption>
        </figure>
    );
}
