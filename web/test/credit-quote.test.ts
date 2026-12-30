import { expect, test } from "bun:test";
import { quoteCredits } from "../src/lib/credit-quote";
const standard = { points: "100", margin: "30", discount: "9", bonus: "0", cost: "1", units: "1", current: "" };
test("目标为毛利率，按折后保毛利反推普通价", () => {
    const quote = quoteCredits(standard);
    expect(quote.regularTarget.regular.points).toBe(142.86);
    expect(quote.regularTarget.vip.points).toBe(128.58);
    expect(quote.regularTarget.vip.meets).toBe(false);
    expect(quote.vipTarget.regular.points).toBe(158.74);
    expect(quote.vipTarget.vip.points).toBe(142.87);
    expect(quote.vipTarget.vip.meets).toBe(true);
});
test("赠送积分降低收入，现价不足时提示亏损", () => {
    const quote = quoteCredits({ ...standard, bonus: "20", current: "100" });
    expect(quote.effectiveRate).toBe(120);
    expect(quote.current?.regular.loss).toBe(true);
    expect(quote.current?.regular.revenue).toBeCloseTo(100 / 120);
    expect(quoteCredits({ ...standard, current: "0" }).current?.vip.margin).toBeNull();
});
test("汇总成本后向上取整，正成本不能成为零价", () => {
    const quote = quoteCredits({ ...standard, cost: "0.000001", units: "3" });
    expect(quote.regularTarget.regular.points).toBe(0.01);
    expect(quote.regularTarget.vip.points).toBe(0.01);
});
test("无折扣时两套方案相同，错误配置拒绝计算", () => {
    expect(quoteCredits({ ...standard, discount: "10" }).vipTarget).toEqual(quoteCredits({ ...standard, discount: "10" }).regularTarget);
    for (const bad of [{ points: "0" }, { discount: "10.1" }, { margin: "100" }, { bonus: "-1" }, { cost: "1e3" }, { units: "0.8" }, { current: "0.001" }]) expect(() => quoteCredits({ ...standard, ...bad })).toThrow();
});
