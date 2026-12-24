import type { MotionAudio } from "./motion-mp4";

export type SoundStyle = "watch" | "buds" | "brand";
const rate = 48000,
    seconds = 15,
    tau = 2 * Math.PI;
const cache = new Map<SoundStyle, Float32Array<ArrayBuffer>>();
const pitch = (midi: number) => 440 * 2 ** ((midi - 69) / 12);

/** 原创电子配乐，按影片时钟合成。返回的缓存仅供读取，预览与导出共享同一乐谱。 */
function baseSoundtrack(style: SoundStyle): Float32Array<ArrayBuffer> {
    const cached = cache.get(style);
    if (cached) return cached;
    const pcm = new Float32Array(rate * seconds);
    const watch = style === "watch",
        buds = style === "buds";
    const transpose = watch ? -2 : buds ? 2 : 0;
    let seed = 9241;
    function noise() {
        seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
        return seed / 2147483648;
    }
    // 所有声部头尾作短淡化，避免切片边缘产生咔哒声。
    function play(start: number, duration: number, level: number, sample: (time: number) => number) {
        const from = Math.round(start * rate),
            count = Math.min(Math.round(duration * rate), pcm.length - from);
        for (let i = 0; i < count; i++) pcm[from + i] += sample(i / rate) * level * Math.min(1, i / 95, (count - i) / 800);
    }
    const { sin, exp } = Math;
    function bell(at: number, note: number, level: number, decay = 3.9) {
        const w = tau * pitch(note + transpose);
        play(at, 1.75, level, (t) => {
            const p = w * t;
            return exp(-decay * t) * (sin(p + 0.7 * exp(-12 * t) * sin(2 * p)) + 0.28 * sin(p * 1.003) + 0.26 * exp(-4 * t) * sin(2.01 * p) + 0.09 * exp(-16 * t) * sin(4.12 * p));
        });
    }
    function pad(at: number, notes: number[], length: number) {
        for (const [k, n] of notes.entries()) {
            const w = tau * pitch(n + transpose);
            play(at + k * 0.028, length + 0.45, 0.053, (t) => {
                const p = t * w;
                return (sin(p) + 0.57 * sin(p * 0.997) + 0.24 * sin(p * 2.006)) * Math.min(1, t / 0.32, (length + 0.45 - t) / 0.65) * (0.86 + 0.14 * sin(4 * t + k));
            });
        }
    }
    function bass(at: number, note: number, level: number, duration = 0.46) {
        const w = tau * pitch(note + transpose);
        play(at, duration, level, (t) => {
            const p = t * w + 0.1 * sin(16 * t);
            return exp(-2.6 * t) * (sin(p) + 0.44 * sin(2 * p) + 0.23 * sin(3 * p) * exp(-3 * t)) * Math.min(1, t / 0.025, (duration - t) / 0.12);
        });
    }
    function kick(at: number, level: number) {
        play(at, 0.42, level, (t) => sin(tau * (49 * t + 2.8 * (1 - exp(-39 * t)))) * exp(-10 * t));
    }
    function air(at: number, length: number, level: number, up: boolean) {
        let a = 0,
            b = 0;
        play(at, length, level, (t) => {
            const u = up ? t / length : 1 - t / length;
            a += (noise() - a) * (0.03 + 0.22 * u);
            b += (a - b) * 0.04;
            return (a - b) * u ** 2;
        });
    }
    function hat(at: number, volume: number, open = false) {
        let prev = 0;
        play(at, open ? 0.2 : 0.09, volume, (t) => {
            const n = noise(),
                v = n - prev;
            prev = n;
            return v * exp(-(open ? 22 : 65) * t);
        });
    }
    function snare(at: number) {
        air(at, 0.19, 0.36, false);
        play(at, 0.18, 0.12, (t) => sin(1150 * t) * exp(-28 * t));
    }
    // 120 BPM。开场留白，第四秒打入节拍，第十一秒落在收尾音标上。
    const chords = [
        [50, 57, 60, 65],
        [46, 53, 57, 62],
        [50, 57, 60, 65],
        [48, 55, 62, 64],
        [46, 53, 57, 62],
        [48, 55, 62, 67],
        [53, 60, 64, 69],
        [50, 57, 62, 65],
    ];
    [0, 2, 4, 6, 8, 10, 11, 13].forEach((at, i) => pad(at, chords[i], i === 5 ? 1 : 2));
    const hook = watch ? [62, 69, 65, 64, 62, 60, 57, 65] : buds ? [81, 76, 77, 72, 74, 77, 81, 84] : [74, 77, 81, 79, 76, 72, 74, 69];
    [0, 0.375, 0.75, 1.5, 2, 2.375, 2.75, 3.5].forEach((at, i) => bell(at, hook[i], i % 2 ? 0.107 : 0.16, 3.15));
    bass(0.12, 38, 0.17, 1.6);
    bass(2, 34, 0.19, 1.25);
    air(2.94, 1.06, 0.32, true);
    air(4, 0.73, 0.27, false);
    for (let i = 0; i < 14; i++) {
        const at = 4 + i * 0.5;
        const root = i < 4 ? 38 : i < 8 ? 36 : i < 12 ? 34 : 36;
        kick(at, i % 4 === 0 ? 0.64 : 0.48);
        if (i % 2 === 1) snare(at);
        hat(at + 0.25, i % 2 === 0 ? 0.036 : 0.055, i % 4 === 3);
        if (watch || i % 4 === 2) hat(at + 0.375, 0.021);
        bass(at + 0.095, root, watch ? 0.35 : 0.28, 0.38);
        if (i % 4 === 2) bass(at + 0.375, root + 12, 0.125, 0.125);
        const melody = [74, 81, 77, 76, 79, 76, 72, 67, 74, 77, 81, 77, 79, 76];
        const n = melody[i] + (watch ? -12 : 0);
        bell(at + (i % 2 ? 0.125 : 0), n, i % 2 ? 0.1 : 0.15);
        if (i % 4 === 0 || i % 4 === 3) bell(at + 0.375, n + (i === 0 ? 3 : 0), 0.075);
    }
    air(6.65, 0.35, 0.2, true);
    air(7, 0.4, 0.19, false);
    air(10.25, 0.75, 0.35, true);
    kick(11, 0.64);
    bass(11.07, 41, 0.29, 1.42);
    air(11, 1, 0.22, false);
    [65, 72, 76, 81].forEach((n, i) => bell(11 + 0.14 * i, n, 0.148, 2.1));
    bass(13, 38, 0.18, 1.2);
    bell(12.625, 77, 0.11);
    bell(13, 74, 0.17, 2.1);
    bell(13.125, 81, 0.1, 2.7);
    // 温和回声和软限幅；保留 AAC 转码的峰值余量。
    const delay = Math.round(rate * 0.375);
    let peak = 0;
    for (let i = 0; i < pcm.length; i++) {
        if (i >= delay) pcm[i] += 0.135 * pcm[i - delay];
        peak = Math.max(peak, Math.abs(pcm[i]));
    }
    for (let i = 0; i < pcm.length; i++) pcm[i] = 0.94 * Math.tanh((1.46 * pcm[i]) / peak) * Math.min(1, (pcm.length - i) / rate / 0.68);
    cache.set(style, pcm);
    return pcm;
}

export function soundtrack(style: SoundStyle, duration = 15) {
    const base = baseSoundtrack(style);
    if (duration === 15) return base;
    const pcm = new Float32Array(rate * duration);
    for (let i = 0; i < pcm.length; i++) {
        pcm[i] = base[i % base.length] * Math.min(1, (pcm.length - i) / (rate * 0.45));
    }
    return pcm;
}
// Older DOM type packages omit the audio side of WebCodecs.
type CodecConfig = { codec: string; numberOfChannels: number; sampleRate: number; bitrate: number };
type RawAudio = { close(): void };
type AudioAPI = {
    AudioData?: new (init: { format: "f32-planar"; sampleRate: number; numberOfFrames: number; numberOfChannels: number; timestamp: number; data: Float32Array<ArrayBuffer> }) => RawAudio;
    AudioEncoder?: {
        isConfigSupported(config: CodecConfig): Promise<{ supported: boolean }>;
        new (init: { output: (chunk: { timestamp: number; byteLength: number; copyTo(data: Uint8Array): void }, meta?: { decoderConfig?: { description?: AllowSharedBufferSource } }) => void; error: (error: Error) => void }): {
            state: string;
            configure(c: CodecConfig): void;
            encode(d: RawAudio): void;
            flush(): Promise<void>;
            close(): void;
        };
    };
};
/** AAC-LC 不可用则返回 undefined；取消和编码错误不能伪装成静音成功。 */
export async function encodeSound(style: SoundStyle, signal: AbortSignal, duration = 15): Promise<MotionAudio | undefined> {
    signal.throwIfAborted();
    const { AudioEncoder, AudioData } = globalThis as unknown as AudioAPI;
    if (!AudioEncoder || !AudioData) return;
    const config = { codec: "mp4a.40.2", numberOfChannels: 1, sampleRate: rate, bitrate: 128000 };
    const supported = await AudioEncoder.isConfigSupported(config).catch(() => null);
    signal.throwIfAborted();
    if (!supported?.supported) return;
    const pcm = soundtrack(style, duration);
    const packets: Uint8Array<ArrayBuffer>[] = [];
    // AudioSpecificConfig: AAC-LC, 48 kHz, mono. Prefer the encoder's own ASC.
    let asc = new Uint8Array([0x11, 0x88]);
    let priming = 0;
    let problem: Error | undefined;
    const encoder = new AudioEncoder({
        output(chunk, meta) {
            if (!packets.length) priming = Math.max(0, Math.round((-chunk.timestamp * rate) / 1e6));
            const data = meta?.decoderConfig?.description;
            if (data) {
                const bytes = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
                if (bytes.length) asc = bytes.slice();
            }
            const packet = new Uint8Array(chunk.byteLength);
            chunk.copyTo(packet);
            packets.push(packet);
        },
        error(err) {
            problem = err;
        },
    });
    const close = () => {
        if (encoder.state !== "closed") encoder.close();
    };
    signal.addEventListener("abort", close, { once: true });
    try {
        encoder.configure(config);
        const batch = 8192;
        for (let i = 0; i < pcm.length; i += batch) {
            signal.throwIfAborted();
            if (problem) throw problem;
            const data = pcm.subarray(i, i + batch);
            const frame = new AudioData({ format: "f32-planar", sampleRate: rate, numberOfFrames: data.length, numberOfChannels: 1, timestamp: Math.round((i * 1e6) / rate), data });
            try {
                encoder.encode(frame);
            } finally {
                frame.close();
            }
            if (i % (batch * 12) === 0) await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
        await encoder.flush();
        signal.throwIfAborted();
        if (problem) throw problem;
        if (!packets.length) throw Error("未返回音频数据");
        return { packets, config: asc, priming };
    } catch (err) {
        signal.throwIfAborted();
        if (err instanceof DOMException && err.name === "NotSupportedError") return;
        throw Error(`背景音乐编码失败：${err instanceof Error ? err.message : "请更换浏览器后重试"}`);
    } finally {
        signal.removeEventListener("abort", close);
        close();
    }
}
