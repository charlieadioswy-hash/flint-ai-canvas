import { captureUserSession } from "@/lib/user-scope";
import type { OfficialAsset } from "./api/official-assets";
import { getResourceBlob, resourceStorageKey, uploadResourceFile } from "./api/resources";

export async function saveOfficialImageForUser(official: OfficialAsset) {
    const session = captureUserSession();
    const blob = await getResourceBlob(resourceStorageKey(official.resourceId));
    if (!blob) throw new Error("无法读取官方原图");
    return uploadResourceFile(blob, "image", {
        width: official.width,
        height: official.height,
        idempotencyKey: `official-image:${official.resourceId}`,
        expectedUserId: session.scope,
        signal: session.signal,
    });
}
