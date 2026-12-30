import { test, expect } from "bun:test";
import { billingGroups } from "../src/pages/admin/billing-filter";
test("计费排序保留同状态内原有顺序，停用渠道不能混入已启用", () => {
    const input = [
        [false, true],
        [true, true],
        [true, false],
        [true, true],
        [false, false],
    ].map(([enabled, channelEnabled], id) => ({ enabled: !!enabled, channelEnabled: !!channelEnabled, id }));
    const groups = billingGroups(input);
    expect(groups.all.map((m) => m.id)).toEqual([1, 3, 0, 2, 4]);
    expect(groups.enabled.map((m) => m.id)).toEqual([1, 3]);
    expect(groups.disabled.map((m) => m.id)).toEqual([0, 2, 4]);
    expect(input[0]?.id).toBe(0);
});
