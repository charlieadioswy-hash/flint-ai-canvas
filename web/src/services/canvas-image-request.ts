import type { AiConfig } from "@/stores/use-config-store";
import type { ReferenceImage } from "@/types/image";

// Shared payload for a single canvas output. Each caller owns task tracking and persistence.
export function canvasImageRequest(config: AiConfig, prompt: string, referenceImages: ReferenceImage[]) {
    return { mode: "image" as const, prompt, config: { ...config, count: "1" as const }, referenceImages };
}
