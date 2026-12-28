import { useEffect, useState, type ReactNode } from "react";
import { getResourceAccess, resolveResourceAccessURL } from "@/services/api/resources";
import { useResourceMediaUrl } from "./drama-shared";

export function ShotVideoCover({ resourceId, fallback }: { resourceId: string; fallback: ReactNode }) {
    const initialUrl = useResourceMediaUrl(resourceId, "playback");
    const [retry, setRetry] = useState(false);
    const [retryUrl, setRetryUrl] = useState("");
    const [frameReady, setFrameReady] = useState(false);
    useEffect(() => {
        if (!retry) return;
        let active = true;
        void getResourceAccess(`resource:${resourceId}`, "display", "playback", "", { forceRefresh: true }).then(
            (access) => {
                if (active) setRetryUrl(resolveResourceAccessURL(access.url));
            },
            () => {},
        );
        return () => {
            active = false;
        };
    }, [resourceId, retry]);
    const url = retry ? retryUrl : initialUrl;
    return (
        <>
            {frameReady ? null : fallback}
            {url ? (
                <video
                    key={retry ? "retry" : "initial"}
                    src={`${url}#t=0.1`}
                    muted
                    playsInline
                    preload="metadata"
                    tabIndex={-1}
                    aria-hidden
                    data-ready={frameReady ? "" : undefined}
                    onLoadedMetadata={(event) => {
                        const video = event.currentTarget;
                        if (video.currentTime === 0 && video.duration > 0) video.currentTime = Math.min(0.1, video.duration / 2);
                    }}
                    onLoadedData={() => setFrameReady(true)}
                    onError={() => {
                        setFrameReady(false);
                        if (retry) setRetryUrl("");
                        else setRetry(true);
                    }}
                />
            ) : null}
        </>
    );
}
