// Local scenario only. Costs use millionths of CNY and charges use hundredths of a point.
export type CreditScenario = {
    points: string;
    margin: string;
    discount: string;
    bonus: string;
    cost: string;
    units: string;
    current: string;
};

function scaled(value: string, digits: number, label: string, maximum: number, allowZero = false) {
    if (!/^\d+(?:\.\d+)?$/.test(value) || value.length > 24) throw new Error(label + "请输入有效数字");
    const [whole, fraction = ""] = value.split(".");
    if (fraction.length > digits) throw new Error(label + (digits ? "最多保留" + digits + "位小数" : "请使用整数"));
    const result = BigInt(whole + fraction.padEnd(digits, "0"));
    if ((!allowZero && !result) || result > BigInt(maximum)) throw new Error(label + "超出范围");
    return result;
}

export function quoteCredits(input: CreditScenario) {
    const points = scaled(input.points, 0, "每元积分", 1000000);
    const goal = scaled(input.margin, 2, "毛利率", 9999, true);
    const paid = scaled(input.discount, 3, "折扣", 10000);
    const bonus = scaled(input.bonus, 2, "赠送比例", 100000, true);
    const cost = scaled(input.cost, 6, "单位成本", 1e12) * scaled(input.units, 0, "用量", 1e7);
    const basis = BigInt(10000);
    const scale = BigInt(1000000);
    const hundred = BigInt(100);
    const rate = points * (basis + bonus);
    const ceil = (n: bigint, d: bigint) => (n + d - BigInt(1)) / d;
    const minimum = ceil(cost * rate * hundred, scale * (basis - goal));
    const protect = ceil(minimum * basis, paid);
    const money = (v: bigint) => {
        if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("单笔金额过大，请缩小试算用量");
        return Number(v);
    };
    const result = (charge: bigint) => {
        const revenue = charge * basis * scale;
        const expense = cost * rate * hundred;
        const profit = revenue - expense;
        return {
            points: money(charge) / 100,
            revenue: Number(revenue) / Number(rate * hundred * scale),
            profit: Number(profit) / Number(rate * hundred * scale),
            margin: revenue ? (Number(profit) / Number(revenue)) * 100 : null,
            meets: profit * basis >= revenue * goal,
            loss: profit < BigInt(0),
        };
    };
    const pair = (price: bigint) => ({ regular: result(price), vip: result(ceil(price * paid, basis)) });
    return {
        cost: money(cost) / 1e6,
        effectiveRate: Number(rate) / 10000,
        regularTarget: pair(minimum),
        vipTarget: pair(protect),
        current: input.current.trim() ? pair(scaled(input.current, 2, "现行总价", 1e14, true)) : null,
    };
}
