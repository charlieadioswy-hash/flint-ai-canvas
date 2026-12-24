import { useState } from "react";
import { RotateCcw } from "lucide-react";
import type { CreationInspiration } from "@/lib/inspirations/catalog";
import { InspirationCover } from "./inspiration-cover";

export function videoOf(item: CreationInspiration) {
    return item.mode === "video" && item.videoUrl?.startsWith("https://media.goodcase.ai/") && item.videoUrl.endsWith(".mp4") ? item.videoUrl : undefined;
}

export function InspirationVideo({ item, src }: { item: CreationInspiration; src: string }) {
    const [failed, setFailed] = useState(false);
    if (failed)
        return (
            <>
                <InspirationCover image={item.image} alt={item.title} />
                <div className="inspiration-retry" role="status">
                    视频暂时无法播放
                    <button type="button" onClick={() => setFailed(false)}>
                        <RotateCcw size={14} />
                        重试
                    </button>
                </div>
            </>
        );
    return <video className="inspiration-player" aria-label={item.title} src={src} poster={item.image} controls playsInline autoPlay muted loop onError={() => setFailed(true)} />;
}
