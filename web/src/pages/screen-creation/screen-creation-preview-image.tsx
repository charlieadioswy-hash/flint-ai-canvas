import { useState, type ImgHTMLAttributes, type ReactNode } from "react";

import { CachedResourceImage } from "@/components/cached-resource-image";
import type { ResourceAccessVariant } from "@/services/api/resources";

type ScreenCreationPreviewImageProps = Omit<ImgHTMLAttributes<HTMLImageElement>, "src"> & {
    src: string;
    storageKey?: string;
    fallback: ReactNode;
    loadingFallback?: ReactNode;
    eager?: boolean;
    variant?: ResourceAccessVariant;
};

// Unsaved files belong to this form's session, while saved images need resource
// authorization and URL refresh through the shared media component.
export function ScreenCreationPreviewImage({ storageKey, src, eager, variant, loadingFallback, ...props }: ScreenCreationPreviewImageProps) {
    if (!storageKey && src.startsWith("blob:")) return <LocalPreviewImage key={src} src={src} {...props} />;
    return <CachedResourceImage storageKey={storageKey} src={src.startsWith("blob:") ? "" : src} eager={eager} variant={variant} loadingFallback={loadingFallback} {...props} />;
}

function LocalPreviewImage({ src, fallback, onError, ...props }: Omit<ScreenCreationPreviewImageProps, "storageKey" | "eager">) {
    const [failed, setFailed] = useState(false);
    if (failed) return <>{fallback}</>;
    return (
        <img
            {...props}
            src={src}
            decoding="async"
            onError={(event) => {
                setFailed(true);
                onError?.(event);
            }}
        />
    );
}
