import { captureUserSession, assertCurrentUserSession } from "@/lib/user-scope";
import { useAssetStore, type Asset, type NewAsset } from "@/stores/use-asset-store";
import { listRemoteAssetsPage } from "@/services/api/user-data";
import { hasRemoteUserDataSyncSession } from "@/services/user-data-sync";

type Upload = Extract<NewAsset, { kind: "image" }>;

// 只复用同目录、同分类的上传项。生成结果、项目过程图、归档记录都保留独立身份。
export function sameUploadedImage(asset: Asset, input: Upload) {
    return (
        input.data.storageKey?.startsWith("resource:") &&
        asset.kind === "image" &&
        asset.status !== "archived" &&
        asset.metadata?.libraryVisibility !== "screen-process" &&
        ["manual", "manual-batch", "canvas-upload"].includes(String(asset.metadata?.source)) &&
        (asset.folderId || "") === (input.folderId || "") &&
        asset.category === input.category &&
        asset.data.storageKey === input.data.storageKey
    );
}

export async function addLibraryImage(input: Upload) {
    const key = input.data.storageKey;
    const localMatch = () => useAssetStore.getState().assets.find((item) => sameUploadedImage(item, input));
    if (localMatch()) return false;
    if (key?.startsWith("resource:") && hasRemoteUserDataSyncSession()) {
        const session = captureUserSession();
        // 素材库分页不会全部载入本地 store。
        const result = await listRemoteAssetsPage({ page: 1, pageSize: 120, query: key, kind: "image", status: "active", category: input.category, folderId: input.folderId, uncategorized: !input.folderId, signal: session.signal });
        assertCurrentUserSession(session);
        if (result.assets.some((item) => sameUploadedImage(item, input)) || localMatch()) return false;
    }
    useAssetStore.getState().addAsset(input);
    return true;
}
