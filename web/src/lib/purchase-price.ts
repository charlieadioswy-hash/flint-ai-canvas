import type { MarginPolicy } from "@/services/api/wallet";
export function estimatePurchase(cost: number, fx: number, policy: MarginPolicy, byRequest: boolean, fixed?: number) {
    const b = BigInt;
    const ceil = (x: bigint, y: bigint) => (x + y - b(1)) / y;
    const quantum = b(byRequest ? 10000 : 1);
    const basis = b(10000);
    const base = ceil(b(cost) * b(fx) * b(policy.pointsPerYuan), b(1000000));
    const total = base * b(10000 + policy.bonusBps);
    const minimum = ceil(total, b(10000 - policy.marginBps) * quantum);
    const ordinary = fixed === undefined ? (policy.protectVip ? ceil(minimum * basis, b(policy.vipPayBps)) : minimum) * quantum : b(fixed);
    const vip = policy.vipGroup ? ceil(ordinary * b(policy.vipPayBps), basis * quantum) * quantum : ordinary;
    const margin = (v: bigint) => (v === b(0) ? null : 100 * (1 - Number(total) / Number(v * basis)));
    return { ordinary: Number(ordinary), vip: Number(vip), margin: margin(ordinary), vipMargin: margin(vip), loss: vip * basis < total };
}
