import type { AssetLibraryPickerItem } from "@/components/assets/asset-library-picker-modal";
import { resourceIdFromStorageKey } from "@/services/api/resources";
import { saveOfficialImageForUser } from "@/services/official-image";

export async function savedDramaPickerImage(item?: AssetLibraryPickerItem) {
    const official = item?.officialAsset;
    if (official?.mediaType === "image") {
        const resource = await saveOfficialImageForUser(official);
        return resource.id;
    }
    const asset = item?.asset;
    const id = asset?.kind === "image" && resourceIdFromStorageKey(asset.data.storageKey);
    if (!id) throw new Error("请选择已保存的图片");
    return id;
}
