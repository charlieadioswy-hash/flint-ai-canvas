import { useState } from "react";

import { AppModal } from "@/components/ui/product/app-modal";
import { VideoPlayer } from "@/components/video-player";

import { useResourceMediaUrl } from "./drama-shared";

export function WorkflowVideoPreviewDialog({ resourceId, title, onClose }: { resourceId: string; title: string; onClose: () => void }) {
    const url = useResourceMediaUrl(resourceId, "playback");
    const [failedUrl, setFailedUrl] = useState("");
    return (
        <AppModal open onCancel={onClose} footer={null} title={title} centered width="min(960px, calc(100vw - 32px))" rootClassName="drama-root">
            {url ? (
                <VideoPlayer key={url} src={url} title={title} className="max-h-[72dvh] w-full overflow-hidden rounded-md" autoPlay showPlaybackControls onError={() => setFailedUrl(url)} />
            ) : (
                <p role="status" className="py-8 text-center text-muted-foreground">
                    正在读取视频…
                </p>
            )}
            {url && failedUrl === url ? <p role="alert">视频暂时无法播放</p> : null}
        </AppModal>
    );
}
