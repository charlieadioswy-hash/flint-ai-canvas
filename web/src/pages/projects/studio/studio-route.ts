export function isAdvancedDramaStudio(search: URLSearchParams) {
    const mode = search.get("mode");
    if (mode === "simple") return false;
    if (mode === "advanced") return true;
    return ["cast", "inbox", "settings"].includes(search.get("view") || "") || ["script", "final"].includes(search.get("tab") || "");
}

/** 两种制作视图共用集、段及镜头定位；复杂面板参数不能把简易视图再次切回详细视图。 */
export function dramaStudioPath(projectId: string, episodeId: string | undefined, search: URLSearchParams, mode: "simple" | "advanced") {
    const next = new URLSearchParams(search);
    next.set("mode", mode);
    if (mode === "simple") {
        next.delete("view");
        next.delete("tab");
        next.delete("cast");
    }
    const path = `/projects/${encodeURIComponent(projectId)}${episodeId ? `/e/${encodeURIComponent(episodeId)}` : ""}`;
    return `${path}?${next}`;
}

export function advancedBackTarget(projectId: string, episodeId: string, search: URLSearchParams) {
    const next = new URLSearchParams(search);
    if (next.has("segment") || next.has("view") || next.has("tab") || next.has("shot")) {
        const detail = next.has("segment");
        for (const key of ["segment", "shot", "edit", "cast", "assets"]) next.delete(key);
        if (!detail) {
            next.delete("view");
            next.delete("tab");
        }
        next.set("mode", "advanced");
        return { to: `?${next}`, label: detail ? "返回分镜" : "返回制作台" };
    }
    if (next.has("step") || next.has("manage")) return { to: dramaStudioPath(projectId, episodeId, next, "simple"), label: "返回简易制作台" };
    return { to: `/projects/${encodeURIComponent(projectId)}/guide?manage=episodes`, label: "返回分集管理" };
}
