// Product-space animation. Coordinates are in a fixed 1000 × 900 box; neither the
// preview nor the encoder needs a texture, a second canvas or a wall clock.
type Paint = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
type Ink = CanvasGradient | string;
const tau = Math.PI * 2;
const mix = (a: number, b: number, p: number) => a + (b - a) * p;
function smooth(t: number, a: number, b: number) {
    const u = Math.max(0, Math.min(1, (t - a) / (b - a)));
    return u * u * (3 - 2 * u);
}
function ramp(g: CanvasGradient, colors: string[]) {
    colors.forEach((color, i) => g.addColorStop(i / (colors.length - 1), color));
    return g;
}
function strip(c: Paint, x: number, y: number, w: number, h: number, ...colors: string[]) {
    return ramp(c.createLinearGradient(x, y, x + w, y + h), colors);
}
function oval(c: Paint, x: number, y: number, w: number, h: number, ink: Ink, angle = 0) {
    c.beginPath();
    c.ellipse(x, y, w, h, angle, 0, tau);
    c.fillStyle = ink;
    c.fill();
}
function bloom(c: Paint, x: number, y: number, w: number, h: number, color: string, angle = 0) {
    c.save();
    c.translate(x, y);
    c.rotate(angle);
    c.scale(w, h);
    oval(c, 0, 0, 1, 1, ramp(c.createRadialGradient(0, 0, 0, 0, 0, 1), [color, color.slice(0, 7) + "00"]));
    c.restore();
}
function plate(c: Paint, x: number, y: number, w: number, h: number, radius: number, ink: Ink) {
    c.beginPath();
    c.roundRect(x, y, w, h, radius);
    c.fillStyle = ink;
    c.fill();
}
function path(c: Paint, d: string, ink: Ink) {
    const p = new Path2D(d);
    c.fillStyle = ink;
    c.fill(p);
    return p;
}
function edge(c: Paint, p: Path2D, ink: Ink, width = 1) {
    c.strokeStyle = ink;
    c.lineWidth = width;
    c.stroke(p);
}

// A woven metal grille: two paths reused across all frames and all apertures.
let mesh: Path2D | undefined;
function vent(c: Paint, x: number, y: number, rx: number, ry: number, a: number) {
    if (rx < 0.7 || ry < 0.7) return;
    c.save();
    c.translate(x, y);
    c.rotate(a);
    oval(c, 0, 0, rx + 2, ry + 2, strip(c, 0, -ry, 0, ry * 2, "#707788", "#fcfcff"));
    oval(c, 0, 0, rx, ry, strip(c, 0, -ry, 0, ry * 2, "#050910", "#272d39", "#060b11"));
    c.clip();
    if (!mesh) {
        mesh = new Path2D();
        for (let i = -44; i <= 44; i += 3) {
            mesh.moveTo(i, -44);
            mesh.lineTo(i, 44);
            mesh.moveTo(-44, i);
            mesh.lineTo(44, i);
        }
    }
    c.rotate(0.65);
    edge(c, mesh, "#96a2b95c", 0.65);
    c.restore();
}

function ear(c: Paint, yaw: number, light: number, accent: string) {
    const x = Math.cos(yaw),
        z = Math.sin(yaw);
    const shaftX = 29 * x;
    // Lacquered stem and machined contact ring. The stem is anchored behind the shell.
    c.save();
    c.translate(shaftX, 10);
    c.rotate(-0.21 * x);
    const body = path(c, "M-34 0 C-30 50 -25 143 -23 198 Q-22 216 0 217 Q22 216 23 198 L34 0Z", strip(c, -29, 0, 58, 0, "#8b98a9", "#cbd5df", "#fff", "#f3f7fb", "#d9e0eb", "#aeb9c9", "#788298"));
    c.save();
    c.clip(body);
    bloom(c, 0, 43, 55, 79, "#1b2e529c");
    bloom(c, 19, 100, 8, 133, accent + "58");
    plate(c, -17, 47, 3.8, 132, 2, "#ffffffab");
    c.restore();
    const notch = Math.max(0, -z + 0.35);
    if (notch > 0.1) {
        const k = x * 16,
            width = 11 * notch;
        plate(c, k - width / 2, 76, width, 71, width / 2, strip(c, k - width / 2, 0, width, 0, "#8996ac68", "#eef3f6bc", "#ffffffbd"));
    }
    path(c, "M-23.5 192 Q0 202 23.5 192 L23 202 Q20 216 0 216 Q-20 216 -23 202Z", strip(c, -23, 0, 46, 0, "#5c6370", "#dce2e6", "#fff", "#929aa4", "#555f72", "#ecf3fe", "#757d89"));
    oval(c, 0, 202, 23, 7, strip(c, 0, 195, 0, 14, "#abb7c6", "#edf3fa", "#c4ccd5"));
    oval(c, 0, 203, 10, 3.8, "#202935");
    c.restore();
    // Inboard tapered silicone tip. It crosses behind the shell as the bud turns.
    const tip = () => {
        c.save();
        c.translate(-94 * x, 12 + 12 * z);
        c.rotate(-0.31 * x);
        const w = 17 + 23 * Math.abs(z);
        const root = 51 * x,
            mouth = -32 * x;
        const lip = path(
            c,
            `M${root} -35 C${root - 51 * x} -56 ${mouth} -54 ${mouth} -47 A${w} 47 0 0 ${x > 0 ? 0 : 1} ${mouth} 47 C${mouth + 29 * x} 53 ${root} 50 ${root} 32Z`,
            strip(c, 0, -52, 0, 103, "#9caabc", "#f3f7fc", "#ffffff", "#dee6ef", "#93a0b5"),
        );
        edge(c, lip, "#72809c48", 1.2);
        if (z > -0.08) {
            oval(c, mouth, 0, w, 47, strip(c, -w + mouth, -35, w * 2, 70, "#fbffff", "#d1dae4", "#919eaf", "#ebeef4"));
            const hole = Math.max(0.5, z * 26 + 1.5);
            oval(c, mouth, 0, hole + 3, 33, "#85909f");
            vent(c, mouth, 0, hole, 29, 0);
        }
        c.restore();
    };
    tip();
    c.save();
    c.scale(0.94 + 0.06 * Math.abs(x), 1);
    const shell = new Path2D("M -87 -2 C -87 -59 -37 -89 10 -83 C 60 -79 89 -43 88 4 C 86 47 60 80 8 82 C -41 84 -88 53 -87 -2Z");
    const porcelain = c.createRadialGradient(-25 + light * 14, -43, 5, -8, -6, 97);
    for (const [p, color] of [
        [0, "#ffffff"],
        [0.42, "#f8fbff"],
        [0.65, "#e6ebf3"],
        [0.84, "#bbc5d3"],
        [0.95, "#8491a8"],
        [1, "#edf2ff"],
    ] as const)
        porcelain.addColorStop(p, color);
    c.fillStyle = porcelain;
    c.fill(shell);
    edge(c, shell, "#c7d3e79e", 1.3);
    c.clip(shell);
    bloom(c, 64, 29, 28, 89, accent + "60", 0.46);
    bloom(c, -26, 60, 87, 26, "#576b9180", 0.35);
    bloom(c, 10 + light * 28, -58, 62, 17, "#fffffffe", 0.27);
    oval(c, -37 + light * 25, -53, 26, 6, "#ffffffda", -0.5);
    edge(c, new Path2D(`M${-70 * x} -68 Q${-21 * x + z * 42} 27 ${-44 * x} 79`), "#657e9d4a", 1);
    edge(c, new Path2D(`M${-69 * x} -68 Q${-20 * x + z * 42} 27 ${-43 * x} 79`), "#ffffffcc", 1.35);
    // Outer acoustic port rolls across the curved surface, not a flat mirrored image.
    const visible = Math.min(1, Math.max(0, 0.89 - z));
    vent(c, 37 * x - 17 * z, -18, (24 + 9 * visible) * visible, 12 * visible, -0.55 * x);
    vent(c, 19 * x, -70, 19 * (0.3 + 0.7 * Math.abs(x)), 3.6, 0.14 * x);
    if (z < 0.72) vent(c, 23 * x + 12 * z, 49, 6.5, 5.5, 0);
    c.restore();
    if (z > 0.16) {
        c.save();
        c.globalAlpha *= smooth(z, 0.16, 0.8);
        tip();
        c.restore();
    }
}

// A hinged lid viewed from just above the front lip. Hide the interior until it tilts forward.
function caseBack(c: Paint, open: number, accent: string) {
    const top = -130 - open * 54;
    const shell = path(c, `M-266 -3 L-266 ${top + 100} Q-264 ${top + 1} -151 ${top} L151 ${top} Q264 ${top + 1} 266 ${top + 100} L266 -3Z`, strip(c, -267, 0, 534, 0, "#8996ac", "#d4dfeb", "#fdfefe", "#f2f5fa", "#b4becc", "#818ea6"));
    c.save();
    c.clip(shell);
    bloom(c, -60, top + 11, 357, 107, "#ffffffef");
    bloom(c, 240, top + 36, 120, 183, accent + "4c");
    c.globalAlpha *= open;
    plate(c, -249, top + 14, 498, 177, 90, strip(c, 0, top + 16, 0, 167, "#6e7b91", "#b2bdcd", "#e6edf6", "#f6faff"));
    for (const side of [-1, 1]) {
        oval(c, side * 112, top + 93, 101, 66, strip(c, 0, top + 27, 0, 132, "#65728b", "#c3cbd6", "#f4f7fd"));
        bloom(c, side * 112, top + 71, 114, 61, "#2e405e59");
    }
    plate(c, -139, -53, 278, 30, 8, strip(c, 0, -53, 0, 30, "#59667b", "#f4f8ff", "#606b7c"));
    c.restore();
    c.save();
    c.globalAlpha *= open;
    plate(c, -267, -43, 534, 95, 50, strip(c, 0, -44, 0, 93, "#8899af", "#fff", "#cdd4df"));
    for (const side of [-1, 1]) oval(c, side * 110, 2, 98, 37, strip(c, 0, -34, 0, 73, "#35425e", "#7788a1", "#e8edf5"));
    c.restore();
}
function caseFront(c: Paint, open: number, t: number, accent: string) {
    const y = 42 * open;
    c.save();
    c.translate(0, y);
    c.scale(1, 1 - 0.18 * open);
    const shape = path(c, "M-266 0 Q0 6 266 0 L266 99 C266 194 224 235 127 237 L-127 237 C-224 235 -266 194 -266 99Z", strip(c, -266, 0, 532, 0, "#8895ab", "#d3deea", "#fbfdff", "#f3f6fa", "#c9d4de", "#78889e"));
    c.save();
    c.clip(shape);
    bloom(c, -41, 56, 366, 146, "#ffffffce");
    bloom(c, 0, 254, 398, 90, "#344763a6");
    bloom(c, 237, 100, 56, 199, accent + "49");
    bloom(c, -214, 74, 23, 115, "#ffffff7c");
    bloom(c, -70 + Math.sin(t * 1.7) * 138, 10, 113, 107, "#ffffff94");
    edge(c, new Path2D("M-261 17 L-261 109 Q-263 202 -167 228"), "#ffffff66", 4);
    c.restore();
    edge(c, new Path2D("M-266 -1 Q0 6 266 -1"), "#435069", 4);
    edge(c, new Path2D("M-257 3 Q0 11 257 3"), "#ffffffbc", 3);
    path(c, "M-91 1 L91 1 Q83 15 58 15 L-58 15 Q-83 15 -91 1Z", strip(c, 0, 1, 0, 15, "#475468", "#c0ccda", "#fbfdff"));
    oval(c, 0, 72, 6.7, 6.7, "#778696");
    oval(c, 0, 72, 4.3, 4.3, "#49ffd0");
    bloom(c, 0, 72, 21, 21, "#40fdae62");
    c.restore();
}

export function drawBuds(c: Paint, t: number, accent: string): void {
    if (!Number.isFinite(t)) t = 0;
    t = Math.max(0, Math.min(t, 15));
    const color = /^#[a-f\d]{6}$/i.test(accent) ? accent : "#a6edff";
    const open = smooth(t, 0.16, 1.06) - smooth(t, 13.37, 14.37);
    const visible = 1 - smooth(t, 2, 3.05) + smooth(t, 10.96, 12.22);
    const seam = mix(-54, 122, open) + 36 * (1 - visible);
    const closeUp = smooth(t, 2.55, 3.85) - smooth(t, 6.05, 7.1);
    const dance = smooth(t, 6.65, 7.65) - smooth(t, 10.25, 11.55);
    c.save();
    if (visible > 0) {
        c.save();
        c.globalAlpha *= visible;
        c.translate(0, seam);
        bloom(c, 0, 253, 329, 28, "#080e1d40");
        caseBack(c, open, color);
        c.restore();
    }
    for (const side of [-1, 1]) {
        const delay = side > 0 ? 0.16 : 0;
        const lift = smooth(t, 0.8 + delay, 2.8 + delay) - smooth(t, 11.35 + delay, 13.12 + delay);
        if (open <= 0 || lift < 0) continue;
        const beat = Math.sin((t - 7) * Math.PI * 1.78 + side * 1.3);
        const sway = Math.sin((t - 7) * Math.PI * 0.9);
        const yaw = (0.03 + tau * smooth(t, 3.05 + delay, 6.8 + delay) + dance * (0.84 * beat + 0.5)) * lift;
        const tilt = side * (mix(-0.12, 0.23, lift) + 0.19 * Math.sin(1.9 * t) * lift + closeUp * 0.17 + dance * 0.39 * sway + tau * smooth(t, 7.7 + delay * 4, 9.4 + delay * 4));
        const size = mix(0.9, 1.22, lift) + 0.27 * closeUp + 0.05 * dance * beat;
        const x = side * (mix(107, 193, lift) + closeUp * (37 - 15 * Math.cos(t * 1.7)) + dance * 34 * sway);
        const y = mix(seam + 40, -29 + side * 43 * Math.sin(t * 1.54) + dance * 78 * beat, lift) - 69 * Math.sin(Math.PI * lift);
        c.save();
        if (visible > 0) {
            c.beginPath();
            c.rect(-500, -449, 1000, 449 + seam + 68);
            c.clip();
        }
        c.globalAlpha *= smooth(open, 0.3, 0.93);
        c.translate(x, y);
        c.rotate(tilt);
        c.scale(size * side, size);
        c.translate(-18, -64);
        ear(c, yaw, Math.sin(2.3 * t + side), color);
        c.restore();
    }
    if (visible > 0) {
        c.save();
        c.globalAlpha *= visible;
        c.translate(0, seam);
        caseFront(c, open, t, color);
        c.restore();
    }
    c.restore();
}
