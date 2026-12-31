import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";

// 只对原始文件字节做指纹，不读取文件名，也不解码或重新压缩图片。
export async function imageUploadKey(file: Blob, signal?: AbortSignal) {
    const hash = sha256.create();
    const block = 1024 * 1024;
    for (let offset = 0; offset < file.size; offset += block) {
        signal?.throwIfAborted();
        hash.update(new Uint8Array(await file.slice(offset, offset + block).arrayBuffer()));
    }
    signal?.throwIfAborted();
    return "image-sha256:" + bytesToHex(hash.digest());
}
