export function displayGroupComparator(order: readonly string[]) {
    const ranks = new Map(order.map((name, index) => [name, index]));
    return (left: string, right: string) => (ranks.get(left) ?? order.length) - (ranks.get(right) ?? order.length) || left.localeCompare(right, "zh-CN");
}

export function compareDisplayMembers(leftOrder: number, rightOrder: number, leftId: string, rightId: string) {
    return leftOrder - rightOrder || leftId.localeCompare(rightId, "en");
}

// 服务端存一份全局顺序。按能力筛选后，只替换当前可见名称占用的位置。
export function moveVisibleModelGroup(order: string[], visible: string[], from: number, to: number) {
    if (!visible[from] || !visible[to] || from === to) return order;
    const next = [...visible];
    next.splice(to, 0, ...next.splice(from, 1));
    const filtered = new Set(visible);
    let index = 0;
    return order.map((name) => (filtered.has(name) ? next[index++] : name));
}
