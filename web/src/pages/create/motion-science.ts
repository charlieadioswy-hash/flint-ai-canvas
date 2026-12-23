import { clock } from "./motion-format";
import type { MotionPlan } from "./motion-plan";

type Context = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
type Picture = HTMLImageElement | ImageBitmap;
const chapters = [
    ["问题", "QUESTION"],
    ["原理", "EXPLANATION"],
    ["结论", "TAKEAWAY"],
];
const ink = "#0E2841";
const muted = "#47627A";
const tau = 2 * Math.PI;
const clamp = (n: number) => Math.max(0, Math.min(1, n));
const ease = (n: number) => 1 - (1 - clamp(n)) ** 3;
const font = (size: number, weight = 500) => `${weight} ${size}px "PingFang SC", "Microsoft YaHei", Arial, sans-serif`;
const two = (n: number) => String(n).padStart(2, "0");

function disc(c: Context, x: number, y: number, r: number, color: string | CanvasGradient) {
    c.beginPath();
    c.arc(x, y, r, 0, tau);
    c.fillStyle = color;
    c.fill();
}
function label(c: Context, text: string, x: number, y: number, size: number, color = ink, weight = 500, max = 810) {
    c.fillStyle = color;
    c.font = font(size, weight);
    c.fillText(text, x, y, max);
}

// 汉字可逐字折行，英文优先在词间换行；避免单独把句末标点留在下一行。
function wrap(c: Context, text: string, width: number, maxLines: number, initial: number, weight: number) {
    const tokens = text.trim().match(/[a-zA-Z0-9]+(?:[.'-][a-zA-Z0-9]+)*|./gu) || [];
    for (let size = initial; ; size -= 2) {
        c.font = font(size, weight);
        const rows = [""];
        for (const token of tokens) {
            const i = rows.length - 1;
            const next = rows[i] + token;
            if (rows[i] && c.measureText(next).width > width && !/^[，。；、！？：,.!?:）”]/u.test(token)) rows.push(token.trimStart());
            else rows[i] = next;
        }
        if (size <= 30 || (rows.length <= maxLines && (rows.length === 1 || Array.from(rows[rows.length - 1]).length > 1 || size <= initial * 0.78))) return { rows, size };
    }
}

function note(c: Context, text: string, x: number, y: number) {
    c.font = font(25, 600);
    c.fillStyle = "#ffffffec";
    c.beginPath();
    c.roundRect(x - 16, y - 23, c.measureText(text).width + 32, 46, 12);
    c.fill();
    label(c, text, x, y, 25, ink, 600);
}

// 所有光点只由时间计算，支持拖动时间轴和逐帧导出。箭头表示传播方向，不表示波长或强度比例。
function ray(c: Context, x: number, y: number, endX: number, endY: number, color: string, phase: number, strength: number, thickness: number) {
    const length = Math.hypot(endX - x, endY - y);
    c.save();
    c.globalAlpha *= clamp(strength);
    c.translate(x, y);
    c.rotate(Math.atan2(endY - y, endX - x));
    c.fillStyle = color;
    c.fillRect(0, -thickness / 2, length - 15, thickness);
    c.beginPath();
    c.moveTo(length, 0);
    c.lineTo(length - 21, -10);
    c.lineTo(length - 21, 10);
    c.fill();
    for (let i = 0; i < 3; i++) {
        const p = (phase + i / 3) % 1;
        disc(c, p * (length - 22), 0, thickness + 2, color);
        disc(c, p * (length - 22), 0, thickness * 0.55, "#fff");
    }
    c.restore();
}

// 仅蓝天主题使用具象示意；不从其它主题推测科学结论。
function sky(c: Context, t: number, chapter: number, p: number) {
    const gradient = c.createLinearGradient(0, 0, 0, 730);
    gradient.addColorStop(0, "#80C2FF");
    gradient.addColorStop(0.66, "#CCEBFF");
    gradient.addColorStop(1, "#FFF8DF");
    c.fillStyle = gradient;
    c.fillRect(0, 0, 860, 730);
    const halo = c.createRadialGradient(128, 128, 25, 128, 128, 184);
    halo.addColorStop(0, "#FFFDE1");
    halo.addColorStop(1, "#FFED9200");
    disc(c, 128, 128, 184, halo);
    disc(c, 128, 128, 63, "#FFFAC8");
    disc(c, 128, 128, 54, "#FFF");
    for (let i = 0; i < 44; i++) {
        const x = ((i * 149 + 70) % 860) + Math.sin(t * 0.5 + i) * 8;
        const y = ((i * 73 + 30) % 520) + Math.cos(t * 0.7 + i) * 5;
        disc(c, x, y, 4 + (i % 3), "#FFFFFF99");
    }
    for (let j = 0; j < 3; j++) {
        c.fillStyle = ["#A2C7CE", "#649697", "#305B6B"][j];
        c.beginPath();
        c.moveTo(0, 730);
        for (let x = 0; x <= 864; x += 4) {
            c.lineTo(x, 585 + j * 55 + Math.sin(x / 120 + j) * 32 + Math.sin(x / 68 + j) * 13);
        }
        c.lineTo(860, 730);
        c.fill();
    }
    const spread = chapter === 0 ? ease((p - 0.26) * 2) : 1;
    const focus = chapter === 2 ? ease(p * 3) : 0;
    ray(c, 175, 159, 430, 326, "#FFF8CA", t * 0.66, 1, 10);
    ray(c, 430, 326, 790, 562, "#FFE6A3", t * 0.5, 0.93 - focus * 0.53, 7);
    for (const [x, y] of [
        [400, 104],
        [624, 151],
        [743, 320],
        [280, 482],
        [138, 366],
        [435, 533],
    ]) {
        ray(c, 430, 326, x, y, "#1166E7", 0.55 * t + y / 600, spread * (0.76 - focus * 0.5), 4);
    }
    ray(c, 430, 326, 583, 574, "#0652D2", t * 0.62, spread, 8 + focus * 3);
    disc(c, 430, 326, 40 + 5 * Math.sin(4 * t), "#FFFFFF55");
    disc(c, 430, 326, 19, "#fff");
    disc(c, 430, 326, 12, "#295791");
    // 观察者眼睛。
    c.fillStyle = "#fff";
    c.strokeStyle = ink;
    c.lineWidth = 5;
    c.beginPath();
    c.moveTo(551, 604);
    c.quadraticCurveTo(600, 550, 649, 604);
    c.quadraticCurveTo(600, 658, 551, 604);
    c.closePath();
    c.fill();
    c.stroke();
    disc(c, 600, 604, 19, "#1460D0");
    disc(c, 600, 604, 9, ink);
    disc(c, 593, 597, 5, "#fff");
    note(c, "太阳光", 200, 108);
    note(c, "空气分子", 265, 307);
    c.save();
    c.globalAlpha *= spread;
    note(c, "蓝光向各处散射", 593, 242);
    note(c, "进入眼睛", 392, 593);
    c.restore();
    label(c, "散射示意   /   非等比例", 38, 688, 22, "#ffffff", 600);
}

function plate(c: Context, t: number, index: number, p: number, color: string, images: Picture[]) {
    c.fillStyle = "#EEF4FA";
    c.fillRect(0, 0, 860, 730);
    disc(c, 430, 354, 328, color + "28");
    const picture = images[index] ?? images[0];
    if (picture) {
        const w = "naturalWidth" in picture ? picture.naturalWidth : picture.width;
        const h = "naturalHeight" in picture ? picture.naturalHeight : picture.height;
        if (w && h) {
            const k = Math.min(800 / w, 600 / h) * (0.95 + 0.05 * ease(p));
            c.drawImage(picture, (860 - w * k) / 2, (656 - h * k) / 2, w * k, h * k);
        }
        note(c, "参考图   /   " + chapters[index][0], 48, 678);
        return;
    }
    c.save();
    c.translate(430, 365);
    for (let j = 0; j < 13; j++) {
        c.rotate(0.18 + Math.cos(t * 0.45 + index) * 0.04);
        c.strokeStyle = j % 3 === 0 ? ink + "35" : color + "88";
        c.lineWidth = 3;
        c.beginPath();
        c.ellipse(0, 0, 340, 224, 0, 0, tau);
        c.stroke();
        const a = t * 0.43 + j * 0.81;
        disc(c, 340 * Math.cos(a), 224 * Math.sin(a), 8, j % 2 ? color : ink);
    }
    c.restore();
    disc(c, 430, 365, 200, "#FFFFFF");
    c.textAlign = "center";
    label(c, chapters[index][0], 430, 336, 96, ink, 700);
    label(c, chapters[index][1], 430, 438, 27, muted, 600);
    c.textAlign = "left";
}

/** 1920 × 1080 科普图解，预览与 Worker 导出共享同一套帧坐标。 */
export function drawScience(ctx: Context, plan: MotionPlan, images: Picture[], time: number): void {
    const c = ctx;
    const duration = plan.scenes.reduce((n, scene) => n + scene.seconds, 0);
    if (!plan.scenes.length || !duration) return;
    const t = Number.isFinite(time) ? clamp(time / duration) * duration : 0;
    let local = t;
    let index = 0;
    while (index < plan.scenes.length - 1 && local >= plan.scenes[index].seconds) local -= plan.scenes[index++].seconds;
    const scene = plan.scenes[index];
    const p = clamp(local / scene.seconds);
    const color = /^#[a-f0-9]{6}$/i.test(plan.accent) ? plan.accent : "#3E84EE";
    const topic = [plan.title, plan.scenes[0].title, plan.scenes[0].subtitle].join(" ");
    const isSky = !images.some(Boolean) && /(?:天空|晴空|白天的天|蓝天).{0,18}(?:蓝|散射)|蓝色的天空|瑞利散射|sky.{0,16}blue/i.test(topic);
    c.save();
    try {
        c.setTransform(c.canvas.width / 1920, 0, 0, c.canvas.height / 1080, 0, 0);
        c.globalAlpha = 1;
        c.globalCompositeOperation = "source-over";
        c.textAlign = "left";
        c.textBaseline = "middle";
        c.fillStyle = "#F9FBFC";
        c.fillRect(0, 0, 1920, 1080);
        for (let i = 0; i < 3; i++) disc(c, 121 + 22 * i, 96, 8, i === 0 ? color : i === 1 ? muted : ink);
        label(c, "科学图解   /   SCIENCE NOTES", 200, 96, 27, ink, 700);
        c.textAlign = "right";
        label(c, plan.title, 1810, 96, 30, muted, 500, 980);
        c.textAlign = "left";
        c.fillStyle = "#D9E2EC";
        c.fillRect(110, 156, 1700, 2);
        c.save();
        c.translate(950, 195);
        c.beginPath();
        c.roundRect(0, 0, 860, 730, 44);
        c.clip();
        if (isSky) sky(c, t, index, p);
        else plate(c, t, index, p, color, images);
        c.restore();
        const heading = wrap(c, scene.title, 745, 3, 100, 700);
        const body = wrap(c, scene.subtitle, 745, 4, 42, 500);
        const height = heading.size * 1.23 * heading.rows.length + body.size * 1.53 * body.rows.length;
        const enter = ease(p * 5);
        const out = index === plan.scenes.length - 1 ? 1 : clamp((1 - p) * 12);
        c.save();
        c.globalAlpha = out * (0.6 + 0.4 * enter);
        c.translate(112, Math.max(242, 528 - height / 2) + (1 - enter) * 34);
        disc(c, 23, 0, 24, color);
        disc(c, 23, 0, 16, ink);
        label(c, `${two(index + 1)}   ${chapters[index][0]}   /   ${chapters[index][1]}`, 70, 1, 28, muted, 600);
        let y = 65;
        c.textBaseline = "top";
        for (const line of heading.rows) {
            label(c, line, 0, y, heading.size, ink, 700, 795);
            y += heading.size * 1.23;
        }
        y += 30;
        for (const line of body.rows) {
            label(c, line, 0, y, body.size, muted, 500, 792);
            y += body.size * 1.53;
        }
        c.restore();
        let offset = 0;
        for (const part of plan.scenes) {
            const width = (part.seconds / duration) * 1440 - 12;
            const x = 110 + (offset / duration) * 1440;
            c.fillStyle = "#DCE5EF";
            c.fillRect(x, 988, width, 9);
            c.fillStyle = ink;
            const length = width * clamp((t - offset) / part.seconds);
            c.fillRect(x, 988, length, 9);
            if (part === scene) disc(c, x + length, 992, 12, color);
            offset += part.seconds;
        }
        c.textAlign = "right";
        label(c, `${clock(t)}   /   ${clock(duration)}`, 1810, 993, 29, muted, 600);
    } finally {
        c.restore();
    }
}
