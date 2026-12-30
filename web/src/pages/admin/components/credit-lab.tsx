import { useState } from "react";
import { quoteCredits, type CreditScenario } from "../../../lib/credit-quote";
import "./credit-lab.css";

const defaults: CreditScenario = { points: "100", margin: "30", discount: "9", bonus: "0", cost: "1", units: "1", current: "" };
const scenarios = [
    { name: "按次", unit: "次", cost: "1", units: "1" },
    { name: "图片", unit: "张", cost: "0.18", units: "4" },
    { name: "视频", unit: "秒", cost: "0.65", units: "5" },
    { name: "文本", unit: "笔", cost: "0.025", units: "1" },
];
const display = (n: number, digits = 2) => n.toLocaleString("zh-CN", { maximumFractionDigits: digits });
const amount = (n: number) => (n !== 0 && Math.abs(n) < 0.000001 ? (n < 0 ? "−<0.000001" : "<0.000001") : display(n, 6));

export default function CreditLab() {
    const [values, setValues] = useState(defaults);
    const [mode, setMode] = useState(0);
    const preset = scenarios[mode]!;
    let quote, error;
    try {
        quote = quoteCredits(values);
    } catch (e) {
        error = e instanceof Error ? e.message : "请检查输入";
    }
    const field = (key: keyof CreditScenario, title: string, suffix: string) => (
        <label>
            {title}
            <span>
                <input inputMode="decimal" value={values[key]} placeholder={key === "current" ? "选填" : ""} onChange={(e) => setValues({ ...values, [key]: e.target.value.trim() })} />
                {suffix}
            </span>
        </label>
    );
    const plans = quote ? [{ name: "普通价达标", pair: quote.regularTarget }, { name: "VIP 折后达标", pair: quote.vipTarget }, ...(quote.current ? [{ name: "现行价格", pair: quote.current }] : [])] : [];
    return (
        <section className="credit-lab">
            <header>
                <div>
                    <h2>积分定价试算</h2>
                    <p>仅用于模拟。示例成本可编辑，不读取或修改线上价格与余额。</p>
                </div>
                <button
                    type="button"
                    onClick={() => {
                        setValues(defaults);
                        setMode(0);
                    }}
                >
                    恢复示例
                </button>
            </header>
            <div className="cl-fields">
                {field("points", "充值 1 元获得", "积分")}
                {field("margin", "目标毛利率", "%")}
                {field("discount", "VIP 折扣", "折")}
                {field("bonus", "充值额外赠送", "%")}
            </div>
            <div className="cl-modes">
                {scenarios.map((s, i) => (
                    <button
                        type="button"
                        key={s.name}
                        aria-pressed={mode === i}
                        onClick={() => {
                            if (mode !== i) {
                                setMode(i);
                                setValues({ ...values, cost: s.cost, units: s.units, current: "" });
                            }
                        }}
                    >
                        {s.name}
                    </button>
                ))}
            </div>
            {mode === 3 && <p>每笔成本请合计输入、输出、缓存等实际费用。</p>}
            <div className="cl-fields">
                {field("cost", "单位成本", "元 / " + preset.unit)}
                {field("units", "单笔用量", preset.unit)}
                {field("current", "现行普通总价", "积分")}
            </div>
            {quote ? (
                <>
                    <div className="cl-metrics" aria-live="polite">
                        <div>
                            单笔总成本<strong>¥ {amount(quote.cost)}</strong>
                        </div>
                        <div>
                            含赠送每元到账<strong>{display(quote.effectiveRate, 4)} 积分</strong>
                        </div>
                        <div>
                            普通价达标时的 VIP 毛利率<strong>{display(quote.regularTarget.vip.margin!)}%</strong>
                        </div>
                    </div>
                    <div className="cl-table">
                        <table>
                            <thead>
                                <tr>
                                    {["定价方式", "用户", "单笔扣分", "折算收入 / 元", "毛利 / 元", "毛利率", "结果"].map((h) => (
                                        <th key={h}>{h}</th>
                                    ))}
                                </tr>
                            </thead>
                            {plans.map(({ name, pair }) => (
                                <tbody key={name}>
                                    {[pair.regular, pair.vip].map((r, i) => (
                                        <tr key={i}>
                                            {!i && <th rowSpan={2}>{name}</th>}
                                            <td>{i ? "VIP" : "普通"}</td>
                                            <td>
                                                <b>{display(r.points)}</b>
                                            </td>
                                            <td>{amount(r.revenue)}</td>
                                            <td>{amount(r.profit)}</td>
                                            <td>{r.margin === null ? "—" : display(r.margin) + "%"}</td>
                                            <td>
                                                <span data-state={r.loss ? "loss" : r.meets ? "pass" : "low"}>{r.loss ? "亏损" : r.meets ? "达标" : "低于目标"}</span>
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            ))}
                        </table>
                    </div>
                    <p>
                        若 VIP 也要达到目标毛利，建议普通价为 <b>{display(quote.vipTarget.regular.points)} 积分</b>，VIP 扣 <b>{display(quote.vipTarget.vip.points)} 积分</b>。
                    </p>
                </>
            ) : (
                <p role="alert">{error}</p>
            )}
            <footer>目标积分 = 总成本 × 含赠送每元到账积分 ÷（1 − 目标毛利率）。VIP 保毛利时再反推普通价。单笔总价与折后价均向上取至 0.01 积分。模拟收入按同一充值套餐折算，未含税费、支付手续费及其他运营成本。</footer>
        </section>
    );
}
