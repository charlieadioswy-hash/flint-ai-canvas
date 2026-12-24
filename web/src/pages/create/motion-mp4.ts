// 一个视频轨、可选 AAC 音轨，每轨一个连续 chunk 的 ISO BMFF。编码器输出 AVCC（长度前缀），
// constrained baseline 无 B 帧，PTS 与 DTS 一致，时间单位直接取帧。
const ascii = (text: string) => new TextEncoder().encode(text);
const u16 = (n: number) => new Uint8Array([n >>> 8, n]);
const u32 = (n: number) => new Uint8Array([n >>> 24, n >>> 16, n >>> 8, n]);
const zero = (n: number) => new Uint8Array(n);
function join(...parts: Uint8Array[]) {
    const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
    let offset = 0;
    for (const part of parts) {
        bytes.set(part, offset);
        offset += part.byteLength;
    }
    return bytes;
}
function box(tag: string, ...parts: Uint8Array[]) {
    return join(u32(8 + parts.reduce((n, p) => n + p.byteLength, 0)), ascii(tag), ...parts);
}
const full = (tag: string, ...parts: Uint8Array[]) => box(tag, u32(0), ...parts);
const matrix = join(u32(65536), zero(12), u32(65536), zero(12), u32(0x40000000));

export type MotionAudio = {
    packets: Uint8Array<ArrayBuffer>[];
    config: Uint8Array;
    priming: number;
};

// MPEG-4 descriptors use 7-bit continuation lengths. This fixed AAC-LC
// descriptor chain is always shorter than 128 bytes, including the ASC.
function descriptor(tag: number, ...parts: Uint8Array[]) {
    const payload = join(...parts);
    if (payload.length > 127) throw Error("音频配置过长");
    return join(new Uint8Array([tag, payload.length]), payload);
}
function audioTrack(audio: MotionAudio, offset: number, frames: number, fps: number) {
    const { packets, config, priming } = audio;
    const rate = 48000,
        decoded = packets.length * 1024,
        wanted = Math.round((frames * rate) / fps);
    if (config.length < 2 || !Number.isInteger(priming) || priming < 0 || decoded < wanted + priming || packets.some((p) => !p.length)) throw Error("AAC 音轨不完整，无法合成");
    const sizes = packets.map((p) => p.length);
    const avg = Math.round((sizes.reduce((a, b) => a + b, 0) * 8 * rate) / decoded);
    const decoder = descriptor(4, new Uint8Array([0x40, 0x15, 0, 0x20, 0]), u32(Math.max(192000, avg)), u32(avg), descriptor(5, config));
    const esds = full("esds", descriptor(3, u16(2), zero(1), decoder, descriptor(6, new Uint8Array([2]))));
    const entry = box("mp4a", zero(6), u16(1), zero(8), u16(1), u16(16), zero(4), u32(rate * 65536), esds);
    const table = box(
        "stbl",
        full("stsd", u32(1), entry),
        full("stts", u32(1), u32(packets.length), u32(1024)),
        full("stsc", u32(1), u32(1), u32(packets.length), u32(1)),
        full("stsz", zero(4), u32(packets.length), ...sizes.map(u32)),
        full("stco", u32(1), u32(offset)),
    );
    const meta = full("mdhd", zero(8), u32(rate), u32(decoded), u16(0x55c4), zero(2));
    const hdlr = full("hdlr", zero(4), ascii("soun"), zero(12), ascii("SoundHandler\0"));
    const refs = box("dinf", full("dref", u32(1), box("url ", u32(1))));
    const info = box("minf", full("smhd", zero(4)), refs, table);
    const header = box("tkhd", u32(7), zero(8), u32(2), zero(4), u32(frames), zero(12), u16(256), zero(2), matrix, zero(8));
    // movie time in frames, media time in samples: skip encoder delay and trim padding.
    const edit = box("edts", full("elst", u32(1), u32(frames), u32(priming), u32(65536)));
    return box("trak", header, edit, box("mdia", meta, hdlr, info));
}

/** 仅接受固定分辨率、固定帧率且不重排的 H.264 码流。 */
export class MotionMp4 {
    private samples: Uint8Array<ArrayBuffer>[] = [];
    private keys: number[] = [];
    private config?: Uint8Array;
    constructor(
        private width: number,
        private height: number,
        private fps: number,
    ) {}

    add(chunk: EncodedVideoChunk, metadata?: EncodedVideoChunkMetadata) {
        const desc = metadata?.decoderConfig?.description;
        if (desc) {
            const data = ArrayBuffer.isView(desc) ? new Uint8Array(desc.buffer, desc.byteOffset, desc.byteLength) : new Uint8Array(desc);
            if (this.config && (this.config.length !== data.length || data.some((v, i) => v !== this.config![i]))) throw Error("视频编码参数发生变化，请重新导出");
            this.config = data.slice();
        }
        if (Math.round((chunk.timestamp * this.fps) / 1e6) !== this.samples.length) throw Error("当前编码器发生丢帧或帧重排，请换用最新版 Chrome");
        const bytes = zero(chunk.byteLength);
        chunk.copyTo(bytes);
        this.samples.push(bytes);
        if (chunk.type === "key") this.keys.push(this.samples.length);
    }

    finish(frames: number, audio?: MotionAudio): Blob {
        if (!this.config || this.config[0] !== 1 || this.keys[0] !== 1 || this.samples.length !== frames) throw Error("视频帧或 H.264 配置不完整，无法生成 MP4");
        const duration = u32(frames);
        const file = box("ftyp", ascii("isom"), u32(512), ascii("isomiso2avc1mp41"));
        const header = full("mvhd", zero(8), u32(this.fps), duration, u32(65536), u16(256), zero(10), matrix, zero(24), u32(audio ? 3 : 2));
        const track = box("tkhd", u32(7), zero(8), u32(1), zero(4), duration, zero(16), matrix, u32(this.width * 65536), u32(this.height * 65536));
        const media = full("mdhd", zero(8), u32(this.fps), duration, u16(0x55c4), zero(2));
        const handler = full("hdlr", zero(4), ascii("vide"), zero(12), ascii("VideoHandler\0"));
        const references = box("dinf", full("dref", u32(1), box("url ", u32(1))));
        const avc = box("avc1", zero(6), u16(1), zero(16), u16(this.width), u16(this.height), u32(72 << 16), u32(72 << 16), zero(4), u16(1), zero(32), u16(24), u16(65535), box("avcC", this.config));
        const sizes = this.samples.map((s) => s.byteLength);
        const table = box(
            "stbl",
            full("stsd", u32(1), avc),
            full("stts", u32(1), duration, u32(1)),
            full("stss", u32(this.keys.length), ...this.keys.map(u32)),
            full("stsc", u32(1), u32(1), duration, u32(1)),
            full("stsz", zero(4), duration, ...sizes.map(u32)),
            full("stco", u32(1), u32(file.length + 8)),
        );
        const info = box("minf", box("vmhd", u32(1), zero(8)), references, table);
        const videoBytes = sizes.reduce((a, b) => a + b, 0);
        const sound = audio ? audioTrack(audio, file.length + 8 + videoBytes, frames, this.fps) : zero(0);
        const packets = audio?.packets ?? [];
        const movie = box("moov", header, box("trak", track, box("mdia", media, handler, info)), sound);
        const dataHeader = join(u32(8 + videoBytes + packets.reduce((n, p) => n + p.length, 0)), ascii("mdat"));
        return new Blob([file, dataHeader, ...this.samples, ...packets, movie], { type: "video/mp4" });
    }
}
