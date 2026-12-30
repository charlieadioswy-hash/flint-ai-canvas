import { test, expect } from "bun:test";
import { estimatePurchase } from "../src/lib/purchase-price";
const base = { pointsPerYuan: 100, bonusBps: 0, marginBps: 3000, vipGroup: "vip", vipPayBps: 9000, protectVip: true, modelCostRates: {} };
test("VIP discounted margin protected", () => {
    expect(estimatePurchase(1000000, 1000000, base, true)).toMatchObject({ ordinary: 158740000, vip: 142870000, loss: false });
});
test("USD conversion and fixed sale loss", () => {
    expect(estimatePurchase(100000, 7000000, base, true).ordinary).toBe(111120000);
    expect(estimatePurchase(100000, 7000000, base, true, 70000000).loss).toBe(true);
});
