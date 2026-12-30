import { useState } from "react";
import { App, Alert, Button, Checkbox, InputNumber } from "antd";
import { AdminModal } from "../ui/overlays";
import { updateAdminModelCosts, type AdminChannelModelListItem, type ChannelModelRepriceInput } from "@/services/api/wallet";
import { modelPriceFields, parseSaleInput, saleInputValue, formatModelPrice } from "./channel-model-pricing";
import { specificationLabel } from "./channel-model-cost-summary";

export function BatchCostEditor({ models, automatic, close, saved }: { models: AdminChannelModelListItem[]; automatic: Set<string>; close: () => void; saved: () => void }) {
    const { message } = App.useApp();
    const [draft, setDraft] = useState<Record<string, string | null>>({});
    const [fills, setFills] = useState<Record<string, string | null>>({});
    const [saving, setSaving] = useState(false);
    const [confirmed, confirm] = useState(false);
    const [error, setError] = useState("");
    const [onlyMissing, setOnlyMissing] = useState(true);
    const rows = models.flatMap((m) =>
        m.priceTiers
            .filter((t) => t.enabled && t.billingMode !== "image_usage")
            .flatMap((t) =>
                modelPriceFields(t, m.capability, m.referenceVideoBilling).map((f) => ({
                    m,
                    t,
                    f,
                    id: t.id + ":" + f.key,
                    unit: (f.label ? f.label + " · " : "") + f.unit,
                    old: t.costPricing?.configured ? (t.costPricing[f.key] ?? 0) : undefined,
                })),
            ),
    );
    const units = [...new Set(rows.map((r) => r.unit))];
    const byTier = new Map<string, typeof rows>();
    for (const r of rows) {
        const list = byTier.get(r.t.id) ?? [];
        list.push(r);
        byTier.set(r.t.id, list);
    }
    const changes: ChannelModelRepriceInput[] = [];
    let invalid = false;
    for (const m of models) {
        const priceTiers: ChannelModelRepriceInput["priceTiers"] = [];
        for (const t of m.priceTiers) {
            const fields = byTier.get(t.id) ?? [];
            if (!fields.some((r) => r.id in draft)) continue;
            const prices: ChannelModelRepriceInput["priceTiers"][number]["prices"] = {};
            let changed = false;
            for (const r of fields) {
                try {
                    const value = parseSaleInput(r.id in draft ? (draft[r.id] ?? null) : saleInputValue(r.old));
                    if (value > 1e12) invalid = true;
                    prices[r.f.key] = value;
                    if (value !== r.old) changed = true;
                } catch {
                    invalid = true;
                }
            }
            if (changed) priceTiers.push({ id: t.id, priceVersion: t.priceVersion, prices });
        }
        if (priceTiers.length) changes.push({ modelId: m.id, priceVersion: m.priceVersion, priceTiers });
    }
    const affectsSale = changes.some((m) => automatic.has(m.modelId));
    function edit(patch: typeof draft) {
        setDraft({ ...draft, ...patch });
        confirm(false);
        setError("");
    }
    async function save() {
        if (!changes.length || invalid || saving || !confirmed) return;
        setSaving(true);
        try {
            const result = await updateAdminModelCosts(changes);
            message.success("已更新 " + result.updated + " 个模型成本");
            saved();
        } catch (e) {
            setError(e instanceof Error ? e.message : "保存失败，请刷新后重试");
            setSaving(false);
        }
    }
    return (
        <AdminModal
            open
            title={"批量设置成本 · " + models.length + " 个模型"}
            width={980}
            onCancel={close}
            mask={{ closable: !saving }}
            keyboard={!saving}
            closable={!saving}
            cancelButtonProps={{ disabled: saving }}
            okText={"保存 " + changes.length + " 个模型"}
            confirmLoading={saving}
            okButtonProps={{ disabled: invalid || !confirmed || !changes.length }}
            onOk={() => void save()}
        >
            <div className="bs-editor">
                <p>按原成本积分填写，最多 6 位小数。只保存改过的规格。已配置不同成本换算的模型请分批填写。</p>
                <Checkbox checked={onlyMissing} onChange={(e) => setOnlyMissing(e.target.checked)}>
                    批量填入时跳过已有成本和手填项
                </Checkbox>
                <div className="bs-fill">
                    {units.map((u) => (
                        <div className="bs-tools" key={u}>
                            <span>{u}</span>
                            <InputNumber stringMode min="0" max="1000000" value={fills[u]} aria-label={u + "统一成本"} onChange={(v) => setFills({ ...fills, [u]: v })} placeholder="成本积分" />
                            <Button disabled={fills[u] == null || saving} onClick={() => edit(Object.fromEntries(rows.filter((r) => r.unit === u && (!onlyMissing || (r.old === undefined && !(r.id in draft)))).map((r) => [r.id, fills[u] ?? null])))}>
                                填入
                            </Button>
                        </div>
                    ))}
                </div>
                <div className="bs-review">
                    <table>
                        <thead>
                            <tr>
                                <th>渠道 / 模型</th>
                                <th>规格</th>
                                <th>计费单位</th>
                                <th>原成本</th>
                                <th>新成本（积分）</th>
                            </tr>
                        </thead>
                        <tbody>
                            {rows.map((r) => (
                                <tr key={r.id}>
                                    <td>
                                        {r.m.channelName} / {r.m.displayName || r.m.modelKey}
                                        <small>{r.m.modelKey}</small>
                                    </td>
                                    <td>{specificationLabel(r.t)}</td>
                                    <td>{r.unit}</td>
                                    <td>{formatModelPrice(r.old)}</td>
                                    <td>
                                        <InputNumber
                                            stringMode
                                            aria-label={r.m.modelKey + " " + r.unit + "成本"}
                                            disabled={saving}
                                            min="0"
                                            max="1000000"
                                            value={r.id in draft ? draft[r.id] : saleInputValue(r.old)}
                                            placeholder="待填写"
                                            onChange={(v) => edit({ [r.id]: v })}
                                        />
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
                {models.some((m) => m.priceTiers.some((t) => t.enabled && t.billingMode === "image_usage")) && <Alert type="info" title="独立像素档位不参与统一填价，请在渠道与模型中配置。" />}
                {invalid && <Alert type="warning" title="已修改的规格须填齐全部成本，每项 0 至 100 万积分，最多 6 位小数。" />}
                {error && <Alert type="error" title={error} />}
                <Checkbox checked={confirmed} disabled={invalid || !changes.length || saving} onChange={(e) => confirm(e.target.checked)}>
                    确认修改 {changes.length} 个模型、{changes.reduce((n, m) => n + m.priceTiers.length, 0)} 个规格的成本。{affectsSale ? "其中有自动定价模型，新订单售价将同步变化。" : "手动售价保持不变。"}
                </Checkbox>
            </div>
        </AdminModal>
    );
}
