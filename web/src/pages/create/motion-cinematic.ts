import type { MotionPlan } from "./motion-plan";
import { drawBuds } from "./motion-buds";

type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
type Picture = ImageBitmap | HTMLImageElement;
type Layout = "left" | "center" | "right" | "bottom";
type Shot = { camera: "push" | "pull" | "slide" | "orbit"; layout: Layout; effect: "glow" | "pulse" | "particles" | "mist" | "clean"; prompt: string };
const W = 1920,
    H = 1080,
    TAU = 2 * Math.PI;
const defaults: Shot[] = [
    { camera: "push", layout: "left", effect: "glow", prompt: "" },
    { camera: "orbit", layout: "bottom", effect: "particles", prompt: "" },
    { camera: "pull", layout: "left", effect: "mist", prompt: "" },
];
const clamp = (x: number) => Math.min(1, Math.max(0, x));
const smooth = (x: number) => {
    const t = clamp(x);
    return t * t * (3 - 2 * t);
};
const arrive = (x: number) => 1 - (1 - clamp(x)) ** 4;
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const size = (p: Picture) => ("naturalWidth" in p ? [p.naturalWidth, p.naturalHeight] : [p.width, p.height]);
const ready = (p?: Picture): p is Picture => !!p && size(p).every((n) => n > 0);
const font = (size: number, weight: number) => `${weight} ${size}px "Helvetica Neue","PingFang SC","Microsoft YaHei",Arial,sans-serif`;
function flare(c: Ctx, x: number, y: number, w: number, h: number, color: string, alpha: number) {
    if (alpha <= 0) return;
    c.save();
    c.translate(x, y);
    c.scale(w, h);
    c.globalAlpha *= clamp(alpha);
    const light = c.createRadialGradient(0, 0, 0, 0, 0, 1);
    light.addColorStop(0, color);
    light.addColorStop(0.38, color + "55");
    light.addColorStop(1, color + "00");
    c.fillStyle = light;
    c.fillRect(-1, -1, 2, 2);
    c.restore();
}
function sweep(c: Ctx, phase: number, color: string, strength: number) {
    if (phase <= 0 || phase >= 1) return;
    c.save();
    c.globalCompositeOperation = "screen";
    c.globalAlpha *= strength * Math.sin(phase * Math.PI);
    c.translate(mix(-700, 2500, phase), 540);
    c.rotate(0.44);
    const strip = c.createLinearGradient(-390, 0, 320, 0);
    strip.addColorStop(0, color + "00");
    strip.addColorStop(0.42, color + "49");
    strip.addColorStop(0.55, "#ffffffbc");
    strip.addColorStop(0.57, color + "65");
    strip.addColorStop(1, color + "00");
    c.fillStyle = strip;
    c.fillRect(-390, -1200, 710, 2400);
    c.restore();
}

// Cover the entire shot even during rotation. Map each camera move to a different
// path, and ease off the closing move so the final lock-up stays legible.
function photograph(c: Ctx, img: Picture, shot: Shot, part: number, p: number) {
    const [iw, ih] = size(img);
    const move = part === 2 ? smooth(p * 1.65) : 0.45 * arrive(p) + 0.55 * p;
    const toward = shot.layout === "right" ? -1 : 1;
    let angle = 0,
        x = 0,
        y = 0,
        zoom = 1;
    switch (shot.camera) {
        case "push":
            zoom = 1.015 + move * (part === 0 ? 0.26 : 0.16);
            x = -0.4 * move * toward;
            y = 0.25 * move;
            break;
        case "pull":
            zoom = 1.015 + (1 - move) * (part === 2 ? 0.34 : 0.21);
            x = -0.45 * (1 - move) * toward;
            y = -0.25 * (1 - move);
            break;
        case "orbit":
            angle = mix(-0.105, 0.067, move);
            zoom = 1.1 + 0.09 * Math.sin(move * Math.PI);
            x = 0.55 * Math.sin(move * TAU);
            y = 0.51 * Math.cos(move * TAU);
            break;
        case "slide":
            zoom = 1.16 + 0.04 * move;
            x = toward * mix(-0.9, 0.9, smooth(p));
            y = 0.15 * Math.sin(p * Math.PI);
            break;
    }
    const lockup = part === 2 && (shot.layout === "bottom" || shot.layout === "center");
    if (lockup) {
        // Reserve space *below* the product, extending the edge colour into the bleed.
        const k = (0.86 + 0.31 * (1 - smooth(p * 2.8))) * Math.max(W / iw, H / ih);
        const w = iw * k,
            h = ih * k;
        const left = (W - w) / 2,
            top = 418 - h * 0.46;
        c.save();
        if (left > 0) {
            c.drawImage(img, 0, 0, 1, ih, 0, top, left + 1, h);
            c.drawImage(img, iw - 1, 0, 1, ih, left + w - 1, top, left + 2, h);
        }
        c.drawImage(img, left, top, w, h);
        const tail = c.createLinearGradient(0, top + h * 0.8, 0, top + h);
        tail.addColorStop(0, "#03060c00");
        tail.addColorStop(1, "#03060c");
        c.fillStyle = tail;
        c.fillRect(0, top + h * 0.8, W, H);
        c.restore();
        return;
    }
    const co = Math.abs(Math.cos(angle)),
        si = Math.abs(Math.sin(angle));
    const viewW = W * co + H * si,
        viewH = W * si + H * co;
    const scale = Math.max(viewW / iw, viewH / ih) * zoom;
    const w = iw * scale,
        h = ih * scale;
    c.save();
    c.translate(W / 2, H / 2);
    c.rotate(angle);
    c.drawImage(img, -w / 2 + Math.min((w - viewW) / 2, 320) * x, -h / 2 + Math.min((h - viewH) / 2, 185) * y, w, h);
    c.restore();
}

// Emit highlights from the actual plate, not a fixed overlay. Cache a small
// colour map per image so preview, timeline scrubbing and export agree.
const emitterCache = new WeakMap<Picture, { u: number; v: number; light: number }[]>();
function plateEmitters(image: Picture) {
    const known = emitterCache.get(image);
    if (known) return known;
    const points: { u: number; v: number; light: number }[] = [];
    emitterCache.set(image, points);
    if (typeof OffscreenCanvas === "undefined") return points;
    const surface = new OffscreenCanvas(192, 108);
    const g = surface.getContext("2d");
    if (!g) return points;
    g.drawImage(image, 0, 0, 192, 108);
    const px = g.getImageData(0, 0, 192, 108).data;
    for (let i = 0; i < 2027; i++) {
        const pos = (i * 11369) % 20736;
        const [r, g, b] = [px[4 * pos], px[4 * pos + 1], px[4 * pos + 2]];
        const value = Math.max(r, g, b);
        if (value < 72 || value - Math.min(r, g, b) < 40) continue;
        points.push({ u: (pos % 192) * 10, v: Math.floor(pos / 192) * 10, light: value / 255 });
    }
    return points;
}
function shimmer(c: Ctx, image: Picture, t: number, color: string, x: number) {
    const points = plateEmitters(image);
    c.save();
    c.globalCompositeOperation = "screen";
    for (const [i, q] of points.entries()) {
        const phase = (i * 0.618 + t * (0.16 + 0.12 * q.light)) % 1;
        const travel = phase * phase * (0.34 + 0.06 * Math.sin(i));
        const k = 1 + travel;
        const u = x + (q.u - x) * k + 38 * Math.sin(phase * 3.14 + i) + 24 * Math.sin(t * 1.7);
        const v = 505 + (q.v - 505) * k - 95 * phase + 28 * Math.sin(t * 1.2 + i);
        const br = Math.sin(phase * Math.PI) * q.light;
        c.globalAlpha = br * 0.9;
        c.fillStyle = i % 5 === 0 ? "#f1ffff" : color;
        c.beginPath();
        c.arc(u, v, 0.5 + br * (i % 11 === 0 ? 4.8 : 2.4), 0, TAU);
        c.fill();
    }
    c.restore();
}

function waves(c: Ctx, t: number, x: number, y: number, color: string, amount: number) {
    if (amount <= 0) return;
    c.save();
    c.translate(x, y);
    c.globalCompositeOperation = "screen";
    c.strokeStyle = color;
    c.rotate(-0.24);
    for (let i = 0; i < 12; i++) {
        const q = (i / 12 + t * 0.28) % 1;
        c.globalAlpha = amount * (1 - q) * 0.38;
        c.lineWidth = 1.5 + q * 2;
        c.beginPath();
        c.ellipse(0, 0, 170 + q * 1150, 65 + q * 260, 0.16 * Math.sin(t * 1.6 + q * 4), 0, TAU);
        c.stroke();
    }
    c.restore();
}

// All particles are indexed by frame time, not by mutable simulation state: seek,
// playback and worker export follow exactly the same trajectories.
const dust = Array.from({ length: 370 }, (_, i) => {
    const f = (salt: number) => {
        const v = Math.sin((i + salt) * 345.312) * 43758.5;
        return v - Math.floor(v);
    };
    const angle = f(13) * TAU;
    return { dx: Math.cos(angle), dy: Math.sin(angle) * 0.68, depth: f(470), phase: f(1055), radius: 0.8 + f(1699) ** 3 * 5.7 };
});
function burst(c: Ctx, t: number, x: number, y: number, color: string, strength: number) {
    c.save();
    c.translate(x, y);
    c.globalCompositeOperation = "screen";
    c.rotate(-0.3 + 0.1 * t);
    c.lineCap = "round";
    for (let i = 0; i < dust.length; i++) {
        const d = dust[i];
        const u = (d.phase + t * 0.22) % 1;
        const explosion = 1 - Math.exp(-5 * t);
        const r = (u * 590 + 175 + d.depth * 540) * explosion;
        const radius = d.radius * (0.42 + 0.58 * d.depth);
        const trail = (4 + radius * 3) * (1 + 10 * Math.exp(-4 * t));
        c.globalAlpha = strength * (0.23 + 0.65 * d.phase) * Math.sin(u * Math.PI) * clamp((r - 180) / 220);
        c.strokeStyle = i % 7 === 0 ? "#effbff" : color;
        c.lineWidth = radius;
        c.beginPath();
        c.moveTo(d.dx * r, d.dy * r);
        c.lineTo(d.dx * (r + trail), d.dy * (r + trail));
        c.stroke();
    }
    c.restore();
}

function concept(c: Ctx, position: number, part: number, x: number, y: number, color: string, earbuds: boolean) {
    const t = position;
    const beat = (0.5 + 0.5 * Math.cos(TAU * t * 2)) ** 6;
    flare(c, x, 500, 1070, 920, color, 0.16 + 0.09 * beat);
    flare(c, x, 870, 760, 85, color, 0.18);
    if (!earbuds) {
        waves(c, t, x, y, color, 1);
        burst(c, t, x, y, color, 0.95);
        return;
    }
    const landing = smooth((t - 10.95) / 1.7),
        turn = smooth((t - 2.2) / 1.2);
    const cx = mix(x, 960, turn * (1 - landing) * (part === 1 ? 0.14 : 1));
    if (part === 1) waves(c, t, cx, 490, color, 0.7);
    c.save();
    if (t < 3) {
        c.translate(x, 505 + 40 * (1 - arrive(t * 0.7)));
        c.rotate(-0.09 * (1 - t / 3));
        const k = 1.2 + 0.41 * (1 - arrive(t * 0.65));
        c.scale(k, k);
    } else if (t < 7) {
        // A deliberately cropped travelling close-up, then a reveal of the pair.
        const z = smooth((t - 3) / 3.9);
        const k = mix(2.62, 1.19, z);
        c.translate(cx + mix(470, 0, z), 510 + 36 * Math.sin(t));
        c.rotate(mix(-0.35, 0.14, z));
        c.scale(k, k);
    } else if (t < 11) {
        c.translate(cx, 477);
        c.rotate(-0.11 + 0.12 * Math.sin(t * 2));
        const k = 1.05 + 0.04 * beat + 0.08 * Math.sin((Math.PI * (t - 7)) / 4);
        c.scale(k, k);
    } else {
        c.translate(cx, (y < 500 ? 380 : 497) + 34 * landing);
        const k = mix(1.56, 1.23, landing);
        c.scale(k, k);
    }
    drawBuds(c, t, color);
    c.restore();
}

function split(c: Ctx, value: string, maxWidth: number, initial: number, min: number, weight: number) {
    const chars = Array.from(value.trim());
    for (let s = initial; ; s -= 2) {
        c.font = font(s, weight);
        if (c.measureText(value).width <= maxWidth) return { size: s, rows: [value] };
        if (s <= initial * 0.79 || s <= min) {
            let cut = Math.ceil(chars.length / 2);
            for (let j = 0; j < chars.length; j++) {
                if (c.measureText(chars.slice(0, j).join("")).width > c.measureText(value).width * 0.5) {
                    cut = j;
                    break;
                }
            }
            const rows = [chars.slice(0, cut).join("").trim(), chars.slice(cut).join("").trim()];
            if (s <= min || rows.every((row) => c.measureText(row).width <= maxWidth)) return { size: s, rows };
        }
    }
}
function lettering(c: Ctx, scene: MotionPlan["scenes"][number], part: number, layout: Layout, p: number, logo: Picture | undefined) {
    const final = part === 2,
        center = layout === "bottom" || layout === "center",
        right = layout === "right";
    const enter = arrive((p - (final ? 0.12 : 0.16)) * (final ? 3.6 : 4.9));
    const exit = final ? 0 : smooth((p - 0.73) / 0.16);
    if (enter <= 0 || exit >= 1) return;
    const x = center ? 960 : right ? 1792 : 128;
    const w = center ? 1540 : 733;
    const head = split(c, scene.title, w, center ? 80 : 106, 48, 650),
        sub = split(c, scene.subtitle, w, center ? 35 : 39, 26, 450);
    const hh = head.size * 1.21 * head.rows.length,
        sh = scene.subtitle ? sub.size * 1.42 * sub.rows.length + 22 : 0;
    const y = center ? (layout === "center" ? 840 : 973) - hh - sh : 540 - (hh + sh) / 2;
    c.save();
    c.globalAlpha = (1 - exit) * enter;
    const scrim = center ? c.createLinearGradient(0, y - 170, 0, 1080) : c.createLinearGradient(right ? 1920 : 0, 0, right ? 866 : 1054, 0);
    scrim.addColorStop(0, center ? "#00040a00" : "#00040ae8");
    scrim.addColorStop(0.58, "#00040a8a");
    scrim.addColorStop(1, center ? "#00040ad9" : "#00040a00");
    c.fillStyle = scrim;
    c.fillRect(0, 0, W, H);
    c.textAlign = center ? "center" : right ? "right" : "left";
    c.textBaseline = "top";
    c.shadowColor = "#00071088";
    c.shadowBlur = (8 * c.canvas.width) / W;
    if (final && ready(logo)) {
        const [iw, ih] = size(logo);
        const k = Math.min(232 / iw, 86 / ih);
        c.drawImage(logo, center ? 110 : right ? 1792 - iw * k : x, center ? 85 : Math.max(60, y - 135), iw * k, ih * k);
    }
    const line = (row: string, top: number, size: number, weight: number, start: number, opacity: number) => {
        const a = arrive((p - start) * 5);
        if (!a || !row) return;
        c.save();
        c.globalAlpha *= a * opacity;
        c.beginPath();
        c.rect(0, top - 8, W, size * 1.27);
        c.clip();
        c.font = font(size, weight);
        c.fillStyle = "#ffffff";
        c.fillText(row, x, top + (1 - a) * size * 0.9 - exit * 14, w);
        c.restore();
    };
    head.rows.forEach((row, i) => line(row, y + i * head.size * 1.21, head.size, 650, (final ? 0.14 : 0.18) + i * 0.055, 1));
    sub.rows.forEach((row, i) => line(row, y + hh + 22 + i * sub.size * 1.42, sub.size, 450, 0.31 + i * 0.04, 0.87));
    c.restore();
}

export function drawCinematic(c: Ctx, plan: MotionPlan, shots: Picture[], logo: Picture | undefined, time: number): void {
    const length = plan.scenes.reduce((sum, s) => sum + s.seconds, 0);
    const t = Math.min(length, Math.max(Number.isFinite(time) ? time : 0, 0));
    let local = t,
        part = 0;
    while (part < 2 && local >= plan.scenes[part].seconds) local -= plan.scenes[part++].seconds;
    const scene = plan.scenes[part] as MotionPlan["scenes"][number] & { shot?: Shot };
    const p = clamp(local / scene.seconds),
        shot = scene.shot ?? defaults[part];
    const color = /^#[a-f0-9]{6}$/i.test(plan.accent) ? plan.accent : "#50ceff";
    const image = ready(shots[part]) ? shots[part] : undefined;
    const earbuds = /air\s*pods|耳机|earbuds/i.test([plan.title, ...plan.scenes.map((s) => s.title + " " + s.subtitle)].join(" "));
    const x = shot.layout === "left" ? 1370 : shot.layout === "right" ? 550 : 960,
        y = shot.layout === "center" || shot.layout === "bottom" ? 455 : 540;
    c.save();
    try {
        c.setTransform(c.canvas.width / W, 0, 0, c.canvas.height / H, 0, 0);
        c.globalAlpha = 1;
        c.globalCompositeOperation = "source-over";
        c.fillStyle = "#03060c";
        c.fillRect(0, 0, W, H);
        if (image) photograph(c, image, shot, part, p);
        else concept(c, [0, 3, 11][part] + p * [3, 8, 4][part], part, x, y, color, earbuds);
        const beat = (0.5 + 0.5 * Math.cos(TAU * t * 2)) ** 5;
        if (shot.effect === "particles") {
            burst(c, local, x, y, color, 0.83);
            if (image) {
                shimmer(c, image, local, color, x);
                waves(c, local, x, y, color, 0.31 + 0.12 * beat);
            }
        }
        if (shot.effect === "pulse") waves(c, local, x, y, color, 0.8 + 0.18 * beat);
        if (shot.effect === "mist" || shot.effect === "glow") {
            c.save();
            c.globalCompositeOperation = "screen";
            flare(c, x + Math.cos(t) * 350, shot.effect === "mist" ? 920 : 180, 780, shot.effect === "mist" ? 250 : 710, color, 0.16 + 0.025 * beat);
            if (shot.effect === "glow") sweep(c, (p - 0.02) * 1.6, color, 0.29);
            c.restore();
        }
        const edge = c.createRadialGradient(960, 520, 356, 960, 520, 1190);
        edge.addColorStop(0, "#02030a00");
        edge.addColorStop(0.65, "#02030a24");
        edge.addColorStop(1, "#000107ab");
        c.fillStyle = edge;
        c.fillRect(0, 0, W, H);
        // Reveal a shot through a travelling diagonal mask rather than a static frame.
        if (part === 0 && local < 0.44) {
            c.save();
            const v = arrive(local / 0.44);
            c.translate(590 + v * 1650, 0);
            c.transform(1, 0, -0.24, 1, 0, 0);
            c.fillStyle = "#020409";
            c.fillRect(0, 0, W, H);
            c.restore();
        }
        if (part > 0 && local < 0.44) {
            const k = 1 - arrive(local / 0.44);
            flare(c, x, y, 1900, 1430, color, 0.81 * k);
            flare(c, x, y, 1450, 74, "#ffffff", k);
            sweep(c, local / 0.42, color, 0.64);
        }
        if (part < 2) sweep(c, (local - scene.seconds + 0.22) / 0.27, color, 0.48);
        if (!image && earbuds && part === 1 && p < 0.39) return;
        const typographyTime = !image && earbuds && part === 1 ? (p - 0.39) / 0.61 : p;
        lettering(c, scene, part, shot.layout, typographyTime, logo);
    } finally {
        c.restore();
    }
}
