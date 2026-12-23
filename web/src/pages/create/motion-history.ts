import { motionLabels } from "./motion-plan";
import type { recentProjects } from "./motion-project";

export function mergeMotionHistory<T extends { updatedAt: string }>(rows: T[], films: Awaited<ReturnType<typeof recentProjects>>, keyword: string, formatTime: (value: string) => string) {
    const query = keyword.trim().toLowerCase();
    const local = films.flatMap((film) => {
        const date = new Date(film.updated);
        if (!Number.isFinite(date.getTime())) return [];
        const updatedAt = date.toISOString();
        if (query && ![film.title, motionLabels[film.kind], "代码成片", formatTime(updatedAt)].join(" ").toLowerCase().includes(query)) return [];
        return [{ film, updatedAt }];
    });
    return [...rows, ...local].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}
