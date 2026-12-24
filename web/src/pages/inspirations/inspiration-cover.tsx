import { useEffect, useRef, useState } from "react";
import { MediaPlaceholder } from "@/components/ui/product/media-placeholder";

export function InspirationCover({ image, defer = false, alt = "" }: { image: string; defer?: boolean; alt?: string }) {
    const imgRef = useRef<HTMLImageElement>(null);
    const [nearViewport, setNearViewport] = useState(false);
    const [failed, setFailed] = useState(false);
    const shouldLoad = !defer || nearViewport || typeof IntersectionObserver === "undefined";

    useEffect(() => {
        const target = imgRef.current;
        if (shouldLoad || !target) return;
        // Assign src near the card so the browser's larger native prefetch window
        // doesn't request distant covers before the user reaches them.
        const observer = new IntersectionObserver(
            (entries) => {
                if (entries.some((entry) => entry.isIntersecting)) {
                    setNearViewport(true);
                    observer.disconnect();
                }
            },
            { rootMargin: "120px 0px" },
        );
        observer.observe(target);
        return () => observer.disconnect();
    }, [shouldLoad]);

    return failed ? <MediaPlaceholder failed /> : <img ref={imgRef} src={shouldLoad ? image : undefined} alt={alt} loading={defer ? "lazy" : "eager"} decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)} />;
}
