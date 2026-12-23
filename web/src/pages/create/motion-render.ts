import { formats, clock } from "./motion-format";
import { drawCinematic } from "./motion-cinematic";
import { encodeSound, type SoundStyle } from "./motion-sound";
import { drawScience } from "./motion-science";
import type { MotionPlan } from "./motion-plan";
import { MotionMp4 } from "./motion-mp4";

type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
type Picture = HTMLImageElement | ImageBitmap;
const TAU = Math.PI * 2;
const clamp = (v: number) => Math.max(0, Math.min(1, v));
const ease = (v: number) => 1 - (1 - clamp(v)) ** 4;
const font = (size: number, weight = 500) => `${weight} ${size}px "PingFang SC","Microsoft YaHei",Arial,sans-serif`;
const pad = (n: number) => String(n).padStart(2, "0");

// 保留手动折行，长标题缩字号，极端长度才截断；导出每帧都使用相同的排版。
function lines(ctx: Ctx, text: string, maxWidth: number, size: number, min: number, count: number, weight: number) {
    let rows: string[] = [];
    const chars = Array.from(text.trim().replace(/\r/g, ""));
    for (; ; size = Math.max(min, size - 4)) {
        ctx.font = font(size, weight);
        rows = [""];
        for (const ch of chars) {
            const i = rows.length - 1;
            if (ch === "\n" || ctx.measureText(rows[i] + ch).width > maxWidth) rows.push(ch.trimStart());
            else rows[i] += ch;
            if (rows.length > count) break;
        }
        if (rows.length <= count) break;
        if (size === min) {
            rows.length = count;
            const last = Array.from(rows[count - 1]);
            while (last.length && ctx.measureText(last.join("") + "…").width > maxWidth) last.pop();
            rows[count - 1] = last.join("") + "…";
            break;
        }
    }
    return { rows, size, weight };
}
function fittedImage(c: Ctx, img: Picture, x: number, y: number, w: number, h: number, scale = 1) {
    const iw = "naturalWidth" in img ? img.naturalWidth : img.width,
        ih = "naturalHeight" in img ? img.naturalHeight : img.height;
    if (!iw || !ih) return;
    const k = Math.min(w / iw, h / ih) * scale;
    const width = iw * k,
        height = ih * k;
    c.drawImage(img, x - width / 2, y - height / 2, width, height);
}
function artwork(c: Ctx, color: string, t: number, step: number, progress: number, product?: Picture) {
    c.save();
    c.translate(1390, 540);
    c.scale(0.94 + 0.06 * ease(progress * 4), 0.94 + 0.06 * ease(progress * 4));
    const glow = c.createRadialGradient(0, 0, 0, 0, 0, 680);
    glow.addColorStop(0, color + "89");
    glow.addColorStop(0.55, color + "34");
    glow.addColorStop(1, color + "00");
    c.fillStyle = glow;
    c.fillRect(-680, -680, 1360, 1360);
    c.save();
    c.rotate(0.24 * t);
    for (let i = 0; i < 96; i++) {
        c.fillStyle = i % 12 === 0 ? "#ffffff99" : "#ffffff36";
        c.fillRect(435, 0, i % 12 === 0 ? 16 : 5, 2);
        c.rotate(TAU / 96);
    }
    c.restore();
    if (product) {
        c.strokeStyle = "#ffffff32";
        c.lineWidth = 1.5;
        c.beginPath();
        c.arc(0, 0, 411, 0, TAU);
        c.stroke();
        c.shadowColor = "#00000055";
        c.shadowBlur = (28 * c.canvas.width) / 1920;
        c.shadowOffsetY = (14 * c.canvas.width) / 1920;
        const zoom = step % 2 === 0 ? 0.93 + 0.07 * progress : 1 - 0.07 * progress;
        fittedImage(c, product, 0, 10 * Math.sin(t * 1.1), 800, 770, zoom);
    } else {
        // A sculptural, travelling ribbon made from projected ellipses.
        c.rotate(-0.65 + 0.23 * Math.sin(t * 0.77));
        const ink = c.createLinearGradient(-310, -340, 330, 290);
        ink.addColorStop(0, "#ffffff");
        ink.addColorStop(0.28, color);
        ink.addColorStop(0.58, "#fafaff");
        ink.addColorStop(0.86, color);
        ink.addColorStop(1, "#ffffffaa");
        c.strokeStyle = ink;
        for (let i = 0; i < 58; i++) {
            const u = i / 57,
                phase = t * 0.85 + u * Math.PI;
            c.globalAlpha = 0.48 + Math.cos(u * 6 + t) * 0.22;
            c.lineWidth = 2 + u * 1.6;
            c.beginPath();
            c.ellipse((u - 0.5) * 275, Math.sin(phase) * 79, 165 + Math.cos(phase) * 97, 282 + Math.sin(phase) * 40, u * 2.6 + 0.45 * Math.cos(phase), 0, TAU);
            c.stroke();
        }
    }
    c.restore();
}

export function scoreStyle(plan: MotionPlan): SoundStyle {
    const words = [plan.title, ...plan.scenes.map((s) => s.title + " " + s.subtitle)].join(" ");
    return /耳机|air\s*pods|earbuds/i.test(words) ? "buds" : /手表|腕表|watch|suunto/i.test(words) ? "watch" : "brand";
}
/** Draw a deterministic frame, independent of wall time, for preview and export. */
export function drawMotion(ctx: Ctx, plan: MotionPlan, images: Picture[], time: number): void {
    if (plan.ratio && plan.ratio !== "16:9") return drawSized(ctx, plan, images, time);
    if (plan.kind === "science") return drawScience(ctx, plan, images.length > 2 ? images.slice(2) : images, time);
    // Generated shots are separate from the original product and logo images.
    if (images.length > 2 || (!images[0] && scoreStyle(plan) === "buds")) return drawCinematic(ctx, plan, images.slice(2), images[1], time);
    const c = ctx,
        { width, height } = c.canvas;
    const accent = /^#[a-f0-9]{6}$/i.test(plan.accent) ? plan.accent : "#98b7ff";
    const scenes = plan.scenes.filter((s) => Number.isFinite(s.seconds) && s.seconds > 0);
    const duration = scenes.reduce((total, s) => total + s.seconds, 0);
    const t = Math.min(duration, Math.max(0, Number.isFinite(time) ? time : 0));
    c.save();
    try {
        c.setTransform(width / 1920, 0, 0, height / 1080, 0, 0);
        c.globalAlpha = 1;
        c.globalCompositeOperation = "source-over";
        c.fillStyle = "#0a0c12";
        c.fillRect(0, 0, 1920, 1080);
        if (!scenes.length) return;
        let local = t,
            index = 0;
        while (index < scenes.length - 1 && local >= scenes[index].seconds) {
            local -= scenes[index].seconds;
            index++;
        }
        const scene = scenes[index],
            p = clamp(local / scene.seconds);
        c.imageSmoothingEnabled = true;
        c.imageSmoothingQuality = "high";
        c.textAlign = "left";
        c.textBaseline = "top";
        artwork(c, accent, t, index, p, images[0]);
        c.fillStyle = accent;
        c.fillRect(118, 100, 44, 6);
        c.fillStyle = "#ffffffbd";
        c.font = font(27, 600);
        const label = lines(c, plan.title, 750, 27, 24, 1, 600);
        c.fillText(label.rows[0], 186, 89, 750);
        if (images[1]) fittedImage(c, images[1], 1716, 100, 164, 88);
        const headline = lines(c, scene.title, 804, 112, 48, 3, 700);
        const caption = lines(c, scene.subtitle, 786, 40, 28, 3, 400);
        const gap = headline.size * 1.19;
        const top = 535 - (gap * headline.rows.length + caption.size * 1.5 * caption.rows.length + 40) / 2;
        const fade = index === scenes.length - 1 ? 1 : clamp((1 - p) * 9);
        const appear = (delay: number) => ease((p - delay) * 3.8);
        c.globalAlpha = fade * (0.6 + 0.4 * appear(0));
        c.font = font(27, 500);
        c.fillStyle = "#ffffffaa";
        c.fillText(`${pad(index + 1)}   /   ${pad(scenes.length)}`, 118, top - 75);
        c.font = font(headline.size, headline.weight);
        c.fillStyle = "#fcfcff";
        headline.rows.forEach((row, i) => {
            const k = appear(i * 0.036);
            c.globalAlpha = (index === 0 ? 0.92 + 0.08 * k : k) * fade;
            c.fillText(row, 116, top + gap * i + (1 - k) * 48, 804);
        });
        const k = appear(0.095);
        c.globalAlpha = k * fade;
        c.font = font(caption.size, caption.weight);
        c.fillStyle = "#e0e3ec";
        caption.rows.forEach((row, i) => c.fillText(row, 120, top + gap * headline.rows.length + 38 + i * caption.size * 1.5 + (1 - k) * 28, 786));
        c.globalAlpha = 1;
        const track = 785 / scenes.length;
        scenes.forEach((_, i) => {
            c.fillStyle = "#ffffff29";
            c.fillRect(120 + track * i, 973, track - 10, 4);
            c.fillStyle = accent;
            c.fillRect(120 + track * i, 973, (track - 10) * (index === i ? p : index > i ? 1 : 0), 4);
        });
        if (index > 0 && p < 0.14) {
            c.fillStyle = accent;
            c.globalAlpha = 0.12 * (1 - ease(p / 0.14));
            c.fillRect(0, 0, 1920, 1080);
        }
    } finally {
        c.restore();
    }
}

const fps = 30;
export async function exportMotion(plan: MotionPlan, images: Picture[], progress: (fraction: number) => void, signal: AbortSignal, onAudio?: (enabled: boolean) => void): Promise<Blob> {
    signal.throwIfAborted();
    const duration = plan.scenes.reduce((n, s) => n + s.seconds, 0);
    if (!Number.isFinite(duration) || duration !== (plan.duration ?? 15) || duration < 5 || duration > 60 || !Number.isInteger(duration) || plan.scenes.some((s) => s.seconds <= 0)) throw Error("镜头总时长与工程不一致，请检查各镜头时长");
    if (images.some((img) => img && "complete" in img && (!img.complete || !img.naturalWidth))) throw Error("参考图片尚未加载完成，请重试");
    if (typeof VideoEncoder === "undefined" || typeof VideoFrame === "undefined") throw Error("当前环境不支持视频编码，请使用 HTTPS 或 localhost 下的新版 Chrome");
    const [width, height] = formats[plan.ratio ?? "16:9"],
        frames = duration * fps;
    const config: VideoEncoderConfig = { width, height, codec: "avc1.42E028", framerate: fps, bitrate: 9000000, latencyMode: "realtime", avc: { format: "avc" } };
    if (!(await VideoEncoder.isConfigSupported(config)).supported) throw Error("此浏览器不支持 1080p H.264 编码，请换用新版 Chrome 或 Edge");
    signal.throwIfAborted();
    const canvas = typeof document === "undefined" ? new OffscreenCanvas(width, height) : document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { alpha: false }) as Ctx | null;
    if (!ctx) throw Error("无法创建渲染画布");
    const mux = new MotionMp4(width, height, fps);
    let failure: unknown;
    const encoder = new VideoEncoder({
        output: (chunk, meta) => {
            try {
                mux.add(chunk, meta);
            } catch (e) {
                failure = e;
            }
        },
        error: (e) => {
            failure = e;
        },
    });
    const close = () => {
        if (encoder.state !== "closed") encoder.close();
    };
    signal.addEventListener("abort", close, { once: true });
    try {
        encoder.configure(config);
        progress(0);
        for (let i = 0; i < frames; i++) {
            signal.throwIfAborted();
            if (failure) throw failure;
            drawMotion(ctx, plan, images, i / fps);
            const stamp = Math.round((i * 1e6) / fps);
            const frame = new VideoFrame(canvas, { timestamp: stamp, duration: Math.round(((i + 1) * 1e6) / fps) - stamp });
            try {
                encoder.encode(frame, { keyFrame: i % 60 === 0 });
            } finally {
                frame.close();
            }
            if (i % 4 === 3 || encoder.encodeQueueSize > 5) {
                progress((i + 1) / (frames + 1));
                do {
                    await new Promise<void>((resolve) => setTimeout(resolve, 0));
                    signal.throwIfAborted();
                    if (failure) throw failure;
                } while (encoder.encodeQueueSize > 5);
            }
        }
        await encoder.flush();
        signal.throwIfAborted();
        if (failure) throw failure;
        const audio = plan.kind === "science" ? undefined : await encodeSound(scoreStyle(plan), signal, duration);
        signal.throwIfAborted();
        const blob = mux.finish(frames, audio);
        onAudio?.(!!audio);
        progress(1);
        return blob;
    } catch (e) {
        signal.throwIfAborted();
        if (e instanceof DOMException && e.name === "SecurityError") throw Error("图片来源不允许导出，请重新上传本地图片");
        throw failure || e;
    } finally {
        signal.removeEventListener("abort", close);
        close();
        canvas.width = canvas.height = 1;
    }
}

// 非横版母版按实际画幅重排，字幕独立绘制，避免直接拉伸或裁掉原有文字。
function drawSized(c: Ctx, plan: MotionPlan, images: Picture[], time: number) {
    const { width: w, height: h } = c.canvas;
    const unit = Math.min(w, h);
    const science = plan.kind === "science";
    const vertical = w <= h;
    const t = Math.max(0, Math.min(time, plan.duration ?? 15));
    let local = t,
        i = 0;
    while (i < 2 && local >= plan.scenes[i].seconds) local -= plan.scenes[i++].seconds;
    const scene = plan.scenes[i],
        p = local / scene.seconds;
    const pic = images[i + 2] ?? images[science ? i : 0] ?? images[0];
    c.save();
    try {
        c.setTransform(1, 0, 0, 1, 0, 0);
        c.fillStyle = science ? "#f5f8ff" : "#0a0b12";
        c.fillRect(0, 0, w, h);
        const pad = unit * 0.062;
        const artW = science ? (vertical ? w - pad * 2 : w * 0.47) : w;
        const artH = science ? (vertical ? h * 0.51 : h - pad * 2) : h;
        const x = science ? (vertical ? pad : w - artW - pad) : 0,
            y = science ? pad : 0;
        c.save();
        c.beginPath();
        c.rect(x, y, artW, artH);
        c.clip();
        if (pic) {
            const iw = "naturalWidth" in pic ? pic.naturalWidth : pic.width,
                ih = "naturalHeight" in pic ? pic.naturalHeight : pic.height;
            const scale = (science ? Math.min : Math.max)(artW / iw, artH / ih) * (science ? 0.92 + 0.075 * p : 1 + 0.055 * (scene.shot?.camera === "pull" ? 1 - p : p));
            c.drawImage(pic, x + (artW - iw * scale) / 2, y + (artH - ih * scale) / 2, iw * scale, ih * scale);
        } else {
            const g = c.createRadialGradient(x + artW * 0.5, y + artH * 0.42, 0, x + artW * 0.5, y + artH * 0.42, unit * 0.7);
            g.addColorStop(0, plan.accent + "88");
            g.addColorStop(1, plan.accent + "00");
            c.fillStyle = g;
            c.fillRect(x, y, artW, artH);
        }
        c.restore();
        const textX = pad;
        const maxW = vertical ? w - 2 * pad : w * 0.39;
        if (!science) {
            const g = vertical ? c.createLinearGradient(0, h * 0.35, 0, h) : c.createLinearGradient(w * 0.7, 0, 0, 0);
            g.addColorStop(0, "#00000000");
            g.addColorStop(1, "#000000ef");
            c.fillStyle = g;
            c.fillRect(0, 0, w, h);
            const logo = images[1];
            if (logo) {
                const k = Math.min((unit * 0.23) / logo.width, (unit * 0.09) / logo.height);
                c.drawImage(logo, pad, pad, logo.width * k, logo.height * k);
            }
        }
        const lines = (text: string, size: number, weight: number) => {
            c.font = `${weight} ${size}px system-ui,sans-serif`;
            const list: string[] = [];
            let row = "";
            for (const ch of text) {
                if (row && c.measureText(row + ch).width > maxW) {
                    list.push(row);
                    row = "";
                }
                row += ch;
            }
            if (row) list.push(row);
            return list;
        };
        let size = unit * 0.072;
        const layout = () => {
            const title = lines(scene.title, size, 700),
                sub = lines(scene.subtitle, size * 0.49, 450);
            return { title, sub, height: (title.length * 1.25 + sub.length * 0.76 + 0.34) * size };
        };
        let block = layout();
        while (block.height > h * (vertical ? 0.3 : 0.66) && size > 18) {
            size -= 2;
            block = layout();
        }
        let top = (vertical ? h * 0.915 - block.height : (h - block.height) / 2) + unit * 0.025 * (1 - Math.min(1, p * 6));
        c.textBaseline = "top";
        c.textAlign = "left";
        c.fillStyle = plan.accent;
        c.fillRect(textX, top - size * 0.45, unit * 0.085, unit * 0.007);
        c.fillStyle = science ? "#12273f" : "#fff";
        c.font = `700 ${size}px system-ui,sans-serif`;
        for (const row of block.title) {
            c.fillText(row, textX, top, maxW);
            top += size * 1.25;
        }
        top += size * 0.34;
        c.font = `450 ${size * 0.49}px system-ui,sans-serif`;
        for (const row of block.sub) {
            c.fillText(row, textX, top, maxW);
            top += size * 0.76;
        }
        if (science) {
            c.fillStyle = plan.accent;
            c.fillRect(pad, h - pad * 0.45, ((w - 2 * pad) * t) / (plan.duration ?? 15), 6);
            c.font = `500 ${unit * 0.023}px system-ui`;
            c.fillStyle = "#435875";
            c.fillText(`${["问题", "原理", "结论"][i]}  /  ${clock(t)} · ${clock(plan.duration ?? 15)}`, pad, h - pad);
        }
    } finally {
        c.restore();
    }
}
