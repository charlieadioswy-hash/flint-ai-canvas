import { test, expect } from "bun:test";
import { packageCredits, packageRate } from "../src/lib/credit-package";
test("按分换算充值金额，不重复计算赠送", () => {
    expect(packageCredits(100, 100, 0)).toBe(100_000_000);
    expect(packageCredits(999, 100, 2000)).toBe(1_198_800_000);
    expect(packageRate(999, 1_198_800_000)).toBeCloseTo(120);
    expect(packageCredits(1, 1, 1)).toBe(10001);
    expect(packageCredits(1e9, 1e6, 1e5)).toBeNull();
    expect(packageRate(0, 100)).toBeNull();
});
