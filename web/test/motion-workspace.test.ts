import { expect, test } from "bun:test";
import { isSpatialWorkbenchPath } from "@/lib/workspace-routes";
import { mergeMotionHistory } from "@/pages/create/motion-history";

test("历史对话混排本机成片并按片名、类型筛选", () => {
    const row = { updatedAt: new Date(2000).toISOString() };
    const ad = { id: "a", title: "FLINT 手表", kind: "ad" as const, updated: 3000 };
    const science = { id: "b", title: "潮汐", kind: "science" as const, updated: 1000 };
    const films = [science, ad];
    const time = (iso: string) => iso;
    const all = mergeMotionHistory([row], films, "", time);
    expect(all[1]).toBe(row);
    expect(all[0]).toMatchObject({ film: ad });
    expect(mergeMotionHistory([], films, "flint", time)).toEqual([all[0]]);
    expect(mergeMotionHistory([], films, "知识科普", time)).toEqual([all[2]]);
    expect(mergeMotionHistory([], films, "代码成片", time)).toHaveLength(2);
});

test("代码成片会话和画布编辑器独占窗口，首页与画布列表保留工作台", () => {
    for (const path of ["/motion/old-project", "/motion/new-project/", "/canvas/project", "/admin"]) {
        expect(isSpatialWorkbenchPath(path)).toBe(false);
    }
    for (const path of ["/", "/create", "/canvas", "/motion"]) {
        expect(isSpatialWorkbenchPath(path)).toBe(true);
    }
});
