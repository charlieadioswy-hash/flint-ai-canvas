import { useState, useEffect } from "react";
import { App, Button, Alert, InputNumber, Checkbox, Spin } from "antd";
import { Select } from "@/components/ui/base/select";

import { listAdminUserGroups, type UserGroup } from "@/services/api/user-groups";
import { getAdminCreditPolicy, updateAdminCreditPolicy, listAdminAllChannelModels, previewMarginPolicy, type AdminChannelModelListItem, type MarginPolicy, type CreditPolicy, type MarginPreview, type ChannelModelPriceTier } from "@/services/api/wallet";
import { formatModelPrice, modelPriceFields } from "./channel-model-pricing";
import { specificationLabel } from "./channel-model-cost-summary";
import "./margin-settings.css";

const initial: MarginPolicy = { pointsPerYuan: 100, marginBps: 3000, bonusBps: 0, vipPayBps: 9000, vipGroup: "", protectVip: true, modelCostRates: {} };

export function issue(model: AdminChannelModelListItem) {
    const tiers = model.priceTiers?.filter((t) => t.enabled) ?? [];
    if (!tiers.length) return "没有启用规格";
    if (tiers.some((t) => t.tokenPriceRulesEnabled)) return "使用分时计费";
    if (tiers.some((t) => !t.costPricing?.configured)) return "成本未配齐";
    if (tiers.some((t) => !t.priceConfigured)) return "售价未配齐";
    return "";
}

export function priceRows(t: ChannelModelPriceTier, m: AdminChannelModelListItem) {
    if (t.billingMode === "image_usage" && t.imagePricing) {
        return [{ label: "输入图", price: t.imagePricing.inputPriceMicrocredits }, ...t.imagePricing.outputTiers.map((x) => ({ label: x.maxPixels ? "输出 ≤ " + x.maxPixels + " 像素" : "输出最高档", price: x.unitPriceMicrocredits }))];
    }
    return modelPriceFields(t, m.capability, m.referenceVideoBilling).map((f) => ({ label: [f.label, f.unit].filter(Boolean).join(" / "), price: t[f.key] }));
}

export default function MarginSettings({ onClose, selected }: { onClose: () => void; selected: string[] }) {
    const [rate, setRate] = useState<number | null>(null);
    const { message } = App.useApp();
    const [policy, setPolicy] = useState<CreditPolicy>();
    const [groups, setGroups] = useState<UserGroup[]>([]);
    const [models, setModels] = useState<AdminChannelModelListItem[]>([]);
    const [draft, setDraft] = useState(initial);
    const [preview, setPreview] = useState<MarginPreview>();
    const [busy, setBusy] = useState(false);
    const [confirmed, setConfirmed] = useState(false);
    const [error, setError] = useState("");
    useEffect(() => {
        let live = true;
        Promise.all([getAdminCreditPolicy(), listAdminAllChannelModels(), listAdminUserGroups()])
            .then(([a, b, c]) => {
                if (!live) return;
                setPolicy(a.policy);
                setModels(b.models);
                setGroups(c.groups);
                const base = a.policy.margin ?? { ...initial, vipGroup: c.groups.find((g) => g.code === "vip")?.code ?? "" };
                const rates = { ...base.modelCostRates };
                for (const m of b.models) if (selected.includes(m.id) && !issue(m)) rates[m.id] ??= 0;
                setDraft({ ...base, modelCostRates: rates });
            })
            .catch((e) => {
                if (live) setError(e instanceof Error ? e.message : "收费规则加载失败");
            });
        return () => {
            live = false;
        };
    }, [selected]);
    const ids = Object.keys(draft.modelCostRates);
    const byId = new Map(models.map((m) => [m.id, m]));
    const incomplete = models.filter(issue).length;
    const removed = Object.keys(policy?.margin?.modelCostRates ?? {}).filter((id) => !ids.includes(id));
    function edit(change: Partial<MarginPolicy>) {
        const next = { ...draft, ...change };
        if (change.modelCostRates && draft.overrides) next.overrides = Object.fromEntries(Object.entries(draft.overrides).filter(([k]) => k in next.modelCostRates));
        setDraft(next);
        setPreview(undefined);
        setConfirmed(false);
        setError("");
    }
    async function submit() {
        if (!policy || busy) return;
        if (draft.vipPayBps < 10000 && !draft.vipGroup) {
            setError("请先选择会员分组，或将会员折扣设为 10 折");
            return;
        }
        if (ids.some((id) => !draft.modelCostRates[id])) {
            setError("请确认每个已选模型的原成本积分换算比例");
            return;
        }
        setBusy(true);
        setError("");
        try {
            if (!preview) {
                setPreview(await previewMarginPolicy(draft));
                return;
            }
            if (!confirmed) return;
            const result = await updateAdminCreditPolicy({ ...policy, margin: draft, previewKey: preview.key });
            if (!result.policy.margin || result.policy.revision === policy.revision) throw new Error("未收到新版规则，请刷新核对");
            message.success("收费规则已更新，仅影响后续新订单");
            onClose();
        } catch (e) {
            setError(e instanceof Error ? e.message : "请刷新后重新核对");
            setPreview(undefined);
            setConfirmed(false);
        } finally {
            setBusy(false);
        }
    }
    const field = (key: "pointsPerYuan" | "marginBps" | "bonusBps" | "vipPayBps", name: string, scale: number, max: number) => (
        <label>
            {name}
            <InputNumber aria-label={name} disabled={busy} min={key === "pointsPerYuan" ? 1 : 0} max={max} precision={Math.log10(scale)} value={draft[key] / scale} onChange={(v) => edit({ [key]: v === null ? -1 : Math.round(v * scale) })} />
        </label>
    );
    return (
        <div className="margin-settings">
            {!policy && !error && <Spin />}
            {policy && (
                <>
                    <h3>兑换与毛利</h3>
                    <div className="ms-grid">
                        {field("pointsPerYuan", "每元基础积分", 1, 1000000)}
                        {field("bonusBps", "预留赠送比例（%）", 100, 1000)}
                        {field("marginBps", "目标毛利率（%）", 100, 99.99)}
                        {field("vipPayBps", "会员折扣（折）", 1000, 10)}
                    </div>
                    <div className="ms-grid">
                        <label>
                            会员分组
                            <Select
                                disabled={busy}
                                value={draft.vipGroup || undefined}
                                allowClear
                                placeholder="请选择实际会员分组"
                                options={groups.filter((g) => g.code !== "default").map((g) => ({ value: g.code, label: g.name + " · " + g.code }))}
                                onChange={(vipGroup) => edit({ vipGroup: vipGroup || "" })}
                            />
                        </label>
                        <label>
                            定价方式
                            <Select
                                disabled={busy}
                                value={draft.protectVip ? "vip" : "regular"}
                                options={[
                                    { value: "vip", label: "VIP 折后达到目标毛利" },
                                    { value: "regular", label: "普通价达到目标毛利" },
                                ]}
                                onChange={(v) => edit({ protectVip: v === "vip" })}
                            />
                        </label>
                    </div>
                    <p>赠送比例只用于核算折后收入。实际发放由充值套餐决定。改规则不会修改现有套餐、余额或已冻结账单。</p>
                    {!draft.vipGroup && draft.vipPayBps < 10000 && (
                        <Alert
                            type="info"
                            showIcon
                            title={
                                <span>
                                    九折等会员折扣需要选择已有分组。
                                    <a href="/admin/user-groups" target="_blank" rel="noreferrer">
                                        管理分组
                                    </a>
                                    ，或{" "}
                                    <Button type="link" size="small" onClick={() => edit({ vipPayBps: 10000 })} disabled={busy}>
                                        暂不启用会员折扣
                                    </Button>
                                </span>
                            }
                        />
                    )}
                    <details open={selected.length > 0 || (!!preview && ids.length > 0)}>
                        <summary style={{ cursor: "pointer" }}>高级设置 · 旧模型换算与售价明细（{ids.length}）</summary>
                        <h3>纳入自动定价的渠道模型 · {ids.length}</h3>
                        <Select
                            mode="multiple"
                            className="w-full"
                            disabled={busy}
                            placeholder="未选择的模型沿用原价和倍率"
                            value={ids}
                            options={models.map((m) => ({ value: m.id, label: [m.channelName + " / " + (m.displayName || m.modelKey), m.modelKey, issue(m)].filter(Boolean).join(" · "), disabled: Boolean(issue(m)) && !ids.includes(m.id) }))}
                            onChange={(keys: string[]) => edit({ modelCostRates: Object.fromEntries(keys.map((k) => [k, draft.modelCostRates[k] ?? 0])) })}
                        />
                        {incomplete > 0 && <p>{incomplete} 个模型暂不可选，可返回「模型定价」批量补齐成本。分时 Token 档保留原计费方式。</p>}
                        {ids.length > 0 && (
                            <div className="bs-tools">
                                <InputNumber aria-label="统一成本换算" value={rate} min={1} max={1000000} precision={0} disabled={busy} onChange={setRate} placeholder="成本积分 / 元" style={{ width: 170 }} />
                                <Button
                                    disabled={!rate || busy}
                                    onClick={() => {
                                        if (rate) edit({ modelCostRates: Object.fromEntries(ids.map((id) => [id, draft.modelCostRates[id] || rate])) });
                                    }}
                                >
                                    填入所有空白换算比例
                                </Button>
                            </div>
                        )}
                        <p>
                            填写各模型原成本表中 1 元对应多少成本积分。例如实际成本 1 元，成本表填了 100 分，就填 100。选中后按成本自动计算，不再叠加原销售倍率。统一价和分时 Token 规则不参与。原表售价未计旧倍率。按次取至 0.01 积分，用量单价保留 6 位小数。
                        </p>
                        {ids.map((id) => {
                            const m = byId.get(id);
                            if (!m) return <Alert key={id} type="warning" title={"模型已移除，请取消选择 " + id} />;
                            return (
                                <div className="ms-model" key={id}>
                                    <div className="ms-line">
                                        <strong>
                                            {m.channelName} / {m.displayName || m.modelKey}
                                        </strong>
                                        <label>
                                            原成本积分 / 元{" "}
                                            <InputNumber
                                                disabled={busy}
                                                aria-label={m.modelKey + " 原成本积分 / 元"}
                                                placeholder="需确认"
                                                value={draft.modelCostRates[id] || null}
                                                min={1}
                                                max={1000000}
                                                precision={0}
                                                onChange={(n) => edit({ modelCostRates: { ...draft.modelCostRates, [id]: n ?? 0 } })}
                                            />
                                        </label>
                                        <Button
                                            disabled={busy}
                                            type="text"
                                            onClick={() => {
                                                const rates = { ...draft.modelCostRates };
                                                delete rates[id];
                                                edit({ modelCostRates: rates });
                                            }}
                                        >
                                            移除
                                        </Button>
                                    </div>
                                    {preview && (
                                        <table>
                                            <thead>
                                                <tr>
                                                    <th>规格</th>
                                                    <th>计费单位</th>
                                                    <th>原表售价</th>
                                                    <th>普通积分</th>
                                                    <th>VIP 积分</th>
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {preview.regular[id]?.flatMap((t) => {
                                                    const vip = preview.vip[id]?.find((x) => x.id === t.id);
                                                    const vipRows = vip ? priceRows(vip, m) : [];
                                                    const source = m.priceTiers.find((x) => x.id === t.id);
                                                    const originals = source ? priceRows(source, m) : [];
                                                    return priceRows(t, m).map((r, i) => (
                                                        <tr key={t.id + i}>
                                                            <td>{specificationLabel(t)}</td>
                                                            <td>{r.label}</td>
                                                            <td>
                                                                {formatModelPrice(originals.find((o) => o.label === r.label)?.price)} {m.priceCurrency === "USD" ? "美元" : m.priceCurrency === "CNY" ? "元" : "分"}
                                                            </td>
                                                            <td>{formatModelPrice(r.price)}</td>
                                                            <td>{formatModelPrice(vipRows[i]?.price)}</td>
                                                        </tr>
                                                    ));
                                                })}
                                            </tbody>
                                        </table>
                                    )}
                                </div>
                            );
                        })}
                    </details>
                    {removed.length > 0 && <Alert type="warning" title={"将恢复原价及原倍率：" + removed.map((id) => byId.get(id)?.modelKey || id).join("、")} />}
                    {preview && (
                        <Checkbox disabled={busy} checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)}>
                            {!ids.length && !removed.length ? (
                                "仅保存默认规则，现有模型价格不变"
                            ) : (
                                <>
                                    已核对成本单位、套餐及分组，确认对 {ids.length} 个模型自动定价，{removed.length} 个模型恢复原规则
                                </>
                            )}
                        </Checkbox>
                    )}
                </>
            )}
            {error && <Alert type="error" showIcon title={error} />}
            <div className="bs-tools">
                <Button disabled={busy} onClick={onClose}>
                    返回模型定价
                </Button>
                <Button type="primary" loading={busy} disabled={!policy || busy || Boolean(preview && !confirmed)} onClick={() => void submit()}>
                    {!ids.length && !removed.length ? (preview ? "保存全局规则" : "核对全局规则") : preview ? "确认发布" : "预览实际售价"}
                </Button>
            </div>
        </div>
    );
}
