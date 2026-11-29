import { useQueryClient } from "@tanstack/react-query";
import { App } from "antd";

import { dramaKeys } from "@/lib/drama/drama-query-keys";
import { setDramaCastImage, type DramaCast } from "@/services/api/drama";
import { ApiError } from "@/services/api/request";

export function useCastImageReplacement(projectId: string, restyleSegments: boolean, onReplaced: (result: Awaited<ReturnType<typeof setDramaCastImage>>) => void) {
    const queryClient = useQueryClient();
    const { message } = App.useApp();
    return async (target: Pick<DramaCast, "id" | "imageVersion">, resourceId: string, isCurrent: () => boolean) => {
        if (!isCurrent()) return;
        let result: Awaited<ReturnType<typeof setDramaCastImage>>;
        try {
            result = await setDramaCastImage(projectId, target.id, resourceId, restyleSegments, { expectedImageVersion: target.imageVersion });
        } catch (error) {
            if (!(error instanceof ApiError) || error.status !== 409) throw error;
            // 结束基于旧版本的确认，重开时从已刷新的资产重新选图。
            if (isCurrent()) {
                message.error(error.message);
                await queryClient.invalidateQueries({ queryKey: dramaKeys.cast(projectId), exact: true });
            }
            return;
        }
        if (isCurrent()) onReplaced(result);
    };
}
