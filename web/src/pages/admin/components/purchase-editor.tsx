import { supportsSpecs, selectorsFor, makeTiers } from "./purchase-specs";
import { useState } from "react";
import { Alert, App, Button, InputNumber } from "antd";
import { purchasePrices, type CreditPolicy, type AdminChannelModelListItem as Item, type PurchasePrices, type MarginPreview } from "@/services/api/wallet";
import { estimatePurchase } from "@/lib/purchase-price";
import { AdminModal } from "../ui/overlays";
import { AdminSegmented } from "../ui/controls";
import { modelPriceFields, parseSaleInput, formatModelPrice } from "./channel-model-pricing";
import { specificationLabel } from "./channel-model-cost-summary";

export const canPurchaseEdit = (m: Item) => m.priceTiers.some((t) => t.enabled) && m.priceTiers.every((t) => !t.enabled || (t.priceConfigured && !t.tokenPriceRulesEnabled && t.billingMode !== "image_usage"));
type Mode = "global" | "custom" | "fixed";
const percent = (v: number | null) => (v === null ? "—" : v.toFixed(2) + "%");

type Props = { items: Item[]; policy: CreditPolicy; close: () => void; saved: () => void };
export function PurchaseEditor(props: Props) {
    const m = props.items[0]!;
    const [unit, setUnit] = useState<"per_second" | "fixed_request">(m.capability === "video" && (!m.priceConfigured || m.billingMode === "per_second") ? "per_second" : "fixed_request");
    const [uniform, setUniform] = useState(false);
    if (props.items.length !== 1 || !supportsSpecs(m) || props.policy.margin?.overrides?.[m.id]?.fixed) return <PriceForm {...props} />;
    const all = selectorsFor(m);
    const selectors = uniform ? [{}] : all;
    const tiers = makeTiers(m, selectors, unit);
    return (
        <PriceForm
            {...props}
            items={[{ ...m, priceTiers: tiers }]}
            specs={{ selectors, billingMode: unit, capabilityVersion: m.capabilityVersion ?? 0 }}
            controls={
                <div className="bs-tools">
                    <strong>
                        {m.displayName || m.modelKey} · {m.channelName}
                    </strong>
                    <AdminSegmented
                        ariaLabel="规格模式"
                        value={uniform ? "one" : "many"}
                        options={[
                            { value: "many", label: "按规格 · " + all.length + " 档" },
                            { value: "one", label: "统一价格" },
                        ]}
                        onChange={(v) => setUniform(v === "one")}
                    />
                    {m.capability === "video" && (
                        <AdminSegmented<"per_second" | "fixed_request">
                            ariaLabel="计费单位"
                            value={unit}
                            options={[
                                { value: "per_second", label: "按秒" },
                                { value: "fixed_request", label: "按次" },
                            ]}
                            onChange={setUnit}
                        />
                    )}
                    <small>保存后将替换原有 {m.priceTiers.length} 个价格档，切换模式会重置输入。</small>
                </div>
            }
            key={unit + uniform}
        />
    );
}
function PriceForm({ items, policy, close, saved, specs, controls }: Props & { specs?: PurchasePrices["specs"]; controls?: React.ReactNode }) {
    const { message } = App.useApp();
    const base = policy.margin ?? { pointsPerYuan: 100, marginBps: 3000, vipGroup: "", vipPayBps: 10000, protectVip: false, bonusBps: 0, modelCostRates: {}, overrides: undefined };
    const current = items.length === 1 ? base.overrides?.[items[0]!.id] : undefined;
    const [mode, setMode] = useState<Mode>(current?.fixed ? "fixed" : current?.marginBps !== undefined ? "custom" : "global");
    const [margin, setMargin] = useState<number | null>((current?.marginBps ?? base.marginBps) / 100);
    const [currency, setCurrency] = useState<"CNY" | "USD">("CNY");
    const [fx, setFx] = useState<string | null>(null);
    const [values, setValues] = useState<Record<string, string | null>>({});
    const [fixed, setFixed] = useState<Record<string, string | null>>({});
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [preview, setPreview] = useState<MarginPreview>();
    const [fills, setFills] = useState<Record<string, string | null>>({});
    const tierRows = items.flatMap((m) => m.priceTiers.filter((t) => t.enabled).map((t) => ({ m, t, fields: modelPriceFields(t, m.capability, m.referenceVideoBilling) })));
    const rule: PurchasePrices["rule"] = mode === "custom" ? { marginBps: Math.round((margin ?? 0) * 100) } : mode === "fixed" ? { fixed: {} } : {};
    const keyFor = (id: string, k: string) => id + ":" + k;
    let valid = mode !== "custom" || (margin !== null && margin >= 0 && margin < 100);
    const read = (v: string | null | undefined) => {
        try {
            const x = parseSaleInput(v ?? null);
            if (x > 1e12) valid = false;
            return x;
        } catch {
            valid = false;
            return 0;
        }
    };
    const rate = currency === "CNY" ? 1000000 : read(fx);
    if (!rate || rate > 100000000) valid = false;
    let loss = false;
    const groups = new Map<string, string[]>();
    const rows = tierRows.flatMap(({ m, t, fields }) =>
        fields.map((f) => {
            const key = keyFor(t.id, f.key);
            const unit = [f.label, f.unit].filter(Boolean).join(" / ");
            groups.set(unit, [...(groups.get(unit) ?? []), key]);
            if (specs) {
                const res = t.selector.vquality || t.selector.imageResolution || t.selector.resolution;
                if (res) {
                    const group = res + " · " + unit;
                    groups.set(group, [...(groups.get(group) ?? []), key]);
                }
            }
            const oldRate = base.modelCostRates[m.id];
            const previous = oldRate && t.costPricing?.configured ? String(Number(((t.costPricing[f.key] ?? 0) / 1e6 / oldRate).toFixed(6))) : undefined;
            const raw = key in values ? values[key] : currency === "CNY" ? previous : undefined;
            const cost = read(raw);
            if (!cost && !["cachedTokenPriceMicrocredits", "cacheWriteTokenPriceMicrocredits"].includes(f.key)) valid = false;
            const original = current?.fixed?.[t.id]?.[f.key];
            const price = key in fixed ? fixed[key] : original !== undefined ? String(original / 1e6) : undefined;
            const sale = mode === "fixed" ? read(price) : undefined;
            if (sale !== undefined) {
                (rule.fixed![t.id] ??= {})[f.key] = sale;
                if (cost > 0 && sale === 0) valid = false;
            }
            const quote =
                raw != null && rate > 0 && (mode !== "fixed" || price != null) && Number.isSafeInteger(cost) && Number.isSafeInteger(rate) && (rule.marginBps ?? 0) < 10000
                    ? estimatePurchase(cost, rate, { ...base, marginBps: rule.marginBps ?? base.marginBps }, t.billingMode === "fixed_request", sale)
                    : null;
            if (quote?.loss) loss = true;
            const regular = preview?.regular[m.id]?.find((x) => x.id === t.id)?.[f.key] ?? quote?.ordinary;
            const vip = preview?.vip[m.id]?.find((x) => x.id === t.id)?.[f.key] ?? quote?.vip;
            return { m, t, f, key, unit, cost, raw, price, regular, vip, quote };
        }),
    );
    const input: PurchasePrices = {
        specs,
        revision: policy.revision,
        currency,
        fx: rate,
        rule,
        models: items.map((m) => ({
            modelId: m.id,
            priceVersion: m.priceVersion,
            priceTiers: m.priceTiers.filter((t) => t.enabled).map((t) => ({ id: t.id, priceVersion: t.priceVersion, prices: Object.fromEntries(rows.filter((r) => r.t.id === t.id).map((r) => [r.f.key, r.cost])) })),
        })),
    };
    async function save() {
        if (!valid || busy) return;
        setBusy(true);
        setError("");
        try {
            const result = await purchasePrices({ ...input, previewKey: preview?.key });
            if (preview) {
                message.success("采购成本和售价已保存");
                saved();
                return;
            }
            if (rows.some((r) => result.regular[r.m.id]?.find((x) => x.id === r.t.id)?.[r.f.key] !== r.regular || result.vip[r.m.id]?.find((x) => x.id === r.t.id)?.[r.f.key] !== r.vip)) throw new Error("服务端报价与试算不同，请刷新核对");
            setPreview(result);
        } catch (e) {
            setPreview(undefined);
            setError(e instanceof Error ? e.message : "无法保存，请刷新后重试");
        } finally {
            setBusy(false);
        }
    }
    const locked = busy || !!preview;
    return (
        <AdminModal
            open
            width={1060}
            title={preview ? "确认新订单售价" : specs ? "自动规格定价" : "填写采购价"}
            onCancel={close}
            closable={!busy}
            keyboard={!busy}
            mask={{ closable: false }}
            cancelButtonProps={{ disabled: busy }}
            okText={preview ? (loss ? "确认亏损并保存" : "确认保存") : "核对售价"}
            okButtonProps={{ disabled: !valid || busy || !policy.margin || !rows.length, danger: loss }}
            confirmLoading={busy}
            onOk={() => void save()}
        >
            <div className="bs-editor">
                {!locked && controls}
                {!policy.margin && <Alert type="info" title="当前仅试算，请先保存全局规则后再提交。" />}
                {!rows.length && <Alert type="warning" title="规格超过 256 档，请使用高级配置。" />}
                {preview && specs && <Alert type="warning" title="确认后将用下表替换该模型全部原价格档。" />}
                <div className="bs-tools">
                    {!locked ? (
                        <>
                            <AdminSegmented<"CNY" | "USD">
                                ariaLabel="采购币种"
                                value={currency}
                                onChange={(v) => {
                                    setCurrency(v);
                                    setValues({});
                                    setFills({});
                                }}
                                options={[
                                    { value: "CNY", label: "人民币 ¥" },
                                    { value: "USD", label: "美元 $" },
                                ]}
                            />
                            {currency === "USD" && (
                                <label>
                                    1 美元 = <InputNumber stringMode value={fx} min="0.000001" max="100" onChange={setFx} placeholder="汇率" /> 元
                                </label>
                            )}
                            <AdminSegmented<Mode>
                                ariaLabel="定价方式"
                                value={mode}
                                onChange={setMode}
                                options={[{ value: "global", label: "继承全局" }, { value: "custom", label: "独立毛利率" }, ...(!specs && items.length === 1 ? [{ value: "fixed" as const, label: "固定售价" }] : [])]}
                            />
                            {mode === "custom" && <InputNumber value={margin} onChange={setMargin} precision={2} suffix="%" min={0} max={99.99} />}
                        </>
                    ) : (
                        <>
                            <strong>
                                {items.length} 个模型 · {tierRows.length} 个规格
                            </strong>
                            <Button disabled={busy} onClick={() => setPreview(undefined)}>
                                返回修改
                            </Button>
                        </>
                    )}
                </div>
                <p>
                    1 元 = {base.pointsPerYuan} 积分 · {mode === "fixed" ? "普通价固定，VIP 按折扣计算" : "目标毛利 " + (rule.marginBps ?? base.marginBps) / 100 + "%"} · {base.vipGroup ? "VIP 支付 " + base.vipPayBps / 100 + "%" : "暂无会员折扣"}
                    。采购价按人民币入账，切换币种会清空临时输入。
                </p>
                {!locked && rows.length > 1 && (
                    <div className="bs-fill">
                        {[...groups]
                            .filter(([, keys]) => keys.length > 1)
                            .map(([unit, keys]) => (
                                <div className="bs-tools" key={unit}>
                                    <span>
                                        {unit} × {keys.length}
                                    </span>
                                    <InputNumber stringMode min="0" value={fills[unit]} onChange={(v) => setFills({ ...fills, [unit]: v })} />
                                    <Button disabled={fills[unit] == null} onClick={() => setValues({ ...values, ...Object.fromEntries(keys.map((k) => [k, fills[unit] ?? null])) })}>
                                        统一填入
                                    </Button>
                                </div>
                            ))}
                    </div>
                )}
                <div className="bs-review">
                    <table>
                        <thead>
                            <tr>
                                <th>模型 / 规格</th>
                                <th>单位</th>
                                <th>采购价（{currency}）</th>
                                <th>普通积分</th>
                                <th>VIP 积分</th>
                                <th>毛利率 · 普通 / VIP</th>
                            </tr>
                        </thead>
                        <tbody>
                            {rows.map((r) => (
                                <tr key={r.key}>
                                    <td>
                                        {specs ? specificationLabel(r.t) : r.m.displayName || r.m.modelKey}
                                        <small>{specs ? r.m.modelKey : r.m.channelName + " · " + specificationLabel(r.t)}</small>
                                    </td>
                                    <td>{r.unit}</td>
                                    <td>
                                        <InputNumber
                                            stringMode
                                            disabled={locked}
                                            min="0"
                                            value={r.raw ?? null}
                                            status={specs && !r.cost ? "warning" : undefined}
                                            aria-label={r.m.modelKey + specificationLabel(r.t) + r.unit + "采购价"}
                                            placeholder="填写采购价"
                                            onChange={(v) => setValues({ ...values, [r.key]: v })}
                                        />
                                    </td>
                                    <td>{mode === "fixed" && !locked ? <InputNumber stringMode min="0" placeholder="固定积分" value={r.price ?? null} onChange={(v) => setFixed({ ...fixed, [r.key]: v })} /> : formatModelPrice(r.regular)}</td>
                                    <td>{formatModelPrice(r.vip)}</td>
                                    <td>
                                        {r.quote ? (
                                            <span className={r.quote.loss ? "text-red-500" : ""}>
                                                {percent(r.quote.margin)} / {percent(r.quote.vipMargin)}
                                            </span>
                                        ) : (
                                            "—"
                                        )}
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
                {loss && <Alert type="warning" title="存在低于成本的售价，请确认会员折扣及固定价格。" />}
                {!valid && <small>请填齐采购价和定价项，最多 6 位小数。未收费的缓存项可填 0。</small>}
                {error && <Alert type="error" title={error} />}
            </div>
        </AdminModal>
    );
}
