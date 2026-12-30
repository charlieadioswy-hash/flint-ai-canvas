import { supportsSpecs, selectorsFor, uncovered } from "./components/purchase-specs";
import { specificationLabel } from "./components/channel-model-cost-summary";
import { ChannelModelEditor } from "./components/channel-model-editor";
import { ChannelModelBatchEditDialog } from "./components/channel-model-batch-edit-dialog";
import { fetchPluginProviderCatalog } from "@/services/api/plugin-catalog";
import { PurchaseEditor, canPurchaseEdit } from "./components/purchase-editor";
import { modelPriceFields } from "./components/channel-model-pricing";
import { useEffect, useState } from "react";
import { Button, Table, Input, Alert } from "antd";
import { Search, RefreshCw } from "lucide-react";
import { Select } from "@/components/ui/base/select";
import { getAdminCreditPolicy, listAdminAllChannelModels, previewMarginPolicy, type AdminChannelModelListItem as Item, type CreditPolicy, type MarginPreview } from "@/services/api/wallet";
import { AdminPageFrame } from "./components/admin-shell";
import { AdminSegmented } from "./ui/controls";
import { ChannelModelRepriceDialog } from "./components/channel-model-reprice-dialog";
import { ChannelModelCostSummary } from "./components/channel-model-cost-summary";
import { BatchCostEditor } from "./components/batch-cost-editor";
import CreditLab from "./components/credit-lab";
import MarginSettings, { issue, priceRows } from "./components/margin-settings";
import { formatModelPrice } from "./components/channel-model-pricing";
import { billingGroups, billingEnabled, type BillingStatusFilter } from "./billing-filter";
import { AdminStatusBadge } from "./components/admin-ui";
import "./billing-settings.css";

type View = "models" | "rules" | "lab";
const labels: Record<string, string> = { text: "文本", image: "图片", video: "视频", audio: "音频" };
const modes: Record<string, string> = { fixed_request: "按次", per_second: "按秒", token: "Token", image_usage: "图片用量" };
const missing = (m: Item) => uncovered(m) || !m.priceConfigured || m.priceTiers.some((t) => t.enabled && !t.costPricing?.configured);
export default function BillingSettingsPage() {
    const [policy, setPolicy] = useState<CreditPolicy>();
    const [purchase, setPurchase] = useState<Item[]>([]);
    const base = policy?.margin;
    const [detail, setDetail] = useState<Item>();
    const [protocols, setProtocols] = useState<Awaited<ReturnType<typeof fetchPluginProviderCatalog>>>([]);
    const [protocolError, setProtocolError] = useState("");
    function loadProtocols() {
        setProtocolError("");
        void fetchPluginProviderCatalog("admin.system-channel")
            .then(setProtocols)
            .catch(() => setProtocolError("协议目录加载失败，请重试"));
    }
    useEffect(loadProtocols, []);
    const [view, setView] = useState<View>("models");
    const [items, setItems] = useState<Item[]>([]);
    const [auto, setAuto] = useState(new Set<string>());
    const [preview, setPreview] = useState<MarginPreview>();
    const [query, setQuery] = useState("");
    const [channel, setChannel] = useState("");
    const [kind, setKind] = useState("");
    const [status, setStatus] = useState<BillingStatusFilter>("all");
    const [filter, setFilter] = useState("all");
    const [selected, setSelected] = useState<string[]>([]);
    const [ruleIds, setRuleIds] = useState<string[]>([]);
    const [dialog, setDialog] = useState<"cost" | "sale" | "tiers" | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");
    const [version, refresh] = useState(0);
    useEffect(() => {
        let live = true;
        setLoading(true);
        setError("");
        setPreview(undefined);
        Promise.all([listAdminAllChannelModels(), getAdminCreditPolicy()])
            .then(async ([models, { policy }]) => {
                if (!live) return;
                setPolicy(policy);
                setItems(models.models);
                const ids = new Set(Object.keys(policy.margin?.modelCostRates ?? {}));
                setAuto(ids);
                setSelected((prev) => prev.filter((id) => models.models.some((m) => m.id === id)));
                if (ids.size && policy.margin) {
                    const next = await previewMarginPolicy(policy.margin);
                    if (live) setPreview(next);
                }
            })
            .catch((e) => {
                if (live) setError(e instanceof Error ? e.message : "读取计费信息失败");
            })
            .finally(() => {
                if (live) setLoading(false);
            });
        return () => {
            live = false;
        };
    }, [version]);
    const chosen = items.filter((m) => selected.includes(m.id));
    const matches = items.filter(
        (m) =>
            (!channel || m.channelId === channel) &&
            (!kind || m.capability === kind) &&
            [m.id, m.channelName, m.displayName, m.modelKey, m.providerModelKey].join(" ").toLowerCase().includes(query.trim().toLowerCase()) &&
            (filter === "all" || (filter === "missing" ? missing(m) : filter === "auto" ? auto.has(m.id) : !auto.has(m.id))),
    );
    const groups = billingGroups(matches);
    const shown = groups[status];
    const reset = () => {
        setQuery("");
        setChannel("");
        setKind("");
        setFilter("all");
        setStatus("all");
        setSelected([]);
    };
    const counts = [
        ["all", "全部模型", items.length],
        ["missing", "待补成本", items.filter(missing).length],
        ["auto", "自动定价", items.filter((m) => auto.has(m.id)).length],
        ["manual", "手动定价", items.filter((m) => !auto.has(m.id)).length],
    ] as const;
    function reload() {
        setDialog(null);
        refresh((v) => v + 1);
    }
    function change(next: View) {
        setRuleIds([]);
        setView(next);
        if (next === "models") reload();
    }
    const hiddenCount = chosen.filter((m) => !shown.some((row) => row.id === m.id)).length;
    const canEdit = chosen.length > 0 && chosen.length <= 100 && !loading && !error;
    return (
        <AdminPageFrame
            title="计费设置"
            scroll
            description="集中维护渠道成本、模型售价和会员折扣"
            actions={
                <AdminSegmented<View>
                    ariaLabel="计费设置视图"
                    options={[
                        { value: "models", label: "模型定价" },
                        { value: "rules", label: "收费规则" },
                        { value: "lab", label: "定价试算" },
                    ]}
                    value={view}
                    onChange={change}
                />
            }
        >
            <div className="billing-hub">
                {view === "lab" ? (
                    <CreditLab />
                ) : view === "rules" ? (
                    <MarginSettings selected={ruleIds} onClose={() => change("models")} />
                ) : (
                    <>
                        <div className="bs-tools">
                            <strong>
                                {base
                                    ? "1 元 = " + base.pointsPerYuan + " 积分 · 目标毛利 " + base.marginBps / 100 + "% · " + (base.vipGroup ? "VIP 支付 " + base.vipPayBps / 100 + "%" : "未启用 VIP")
                                    : loading
                                      ? "读取规则中"
                                      : "首次使用，先设置积分兑换、目标毛利和会员折扣"}
                            </strong>
                            <div className="bs-spacer" />
                            <Button type={base ? "link" : "primary"} onClick={() => change("rules")}>
                                {base ? "修改规则" : "设置全局规则"}
                            </Button>
                        </div>
                        <div className="bs-stats">
                            {counts.map(([key, title, n]) => (
                                <button
                                    type="button"
                                    key={key}
                                    aria-pressed={filter === key}
                                    onClick={() => {
                                        setFilter(key);
                                        setSelected([]);
                                    }}
                                >
                                    <span>{title}</span>
                                    <b>{n}</b>
                                </button>
                            ))}
                        </div>
                        <div className="bs-filters">
                            <AdminSegmented<BillingStatusFilter>
                                ariaLabel="启停状态"
                                value={status}
                                onChange={(v) => {
                                    setStatus(v);
                                    setSelected([]);
                                }}
                                options={[
                                    { value: "all", label: "全部 " + groups.all.length },
                                    { value: "enabled", label: "已启用 " + groups.enabled.length },
                                    { value: "disabled", label: "已停用 " + groups.disabled.length },
                                ]}
                            />
                            <Input
                                prefix={<Search size={15} />}
                                allowClear
                                placeholder="搜索渠道、模型名称或 ID"
                                value={query}
                                onChange={(e) => {
                                    setQuery(e.target.value);
                                    setSelected([]);
                                }}
                                className="bs-search"
                            />
                            <Select
                                value={channel}
                                aria-label="渠道"
                                className="bs-channel"
                                onChange={(v) => {
                                    setChannel(v);
                                    setSelected([]);
                                }}
                                options={[{ value: "", label: "全部渠道" }, ...Array.from(new Map(items.map((m) => [m.channelId, m.channelName])), ([value, label]) => ({ value, label }))]}
                            />
                            <Select
                                value={kind}
                                aria-label="类型"
                                className="bs-kind"
                                onChange={(v) => {
                                    setKind(v);
                                    setSelected([]);
                                }}
                                options={[{ value: "", label: "全部类型" }, ...Object.entries(labels).map(([value, label]) => ({ value, label }))]}
                            />
                            <Button type="text" onClick={reset}>
                                重置
                            </Button>
                            <Button icon={<RefreshCw size={14} />} onClick={reload} disabled={loading}>
                                刷新
                            </Button>
                        </div>
                        <div className="bs-tools bs-actions">
                            <span>
                                当前 {shown.length} 个 · 已选 {chosen.length} 个{hiddenCount > 0 ? "（含筛选外 " + hiddenCount + " 个）" : ""}
                            </span>
                            <Button type="link" size="small" disabled={!shown.length || shown.length > 100} onClick={() => setSelected(shown.map((m) => m.id))}>
                                全选筛选结果
                            </Button>
                            <Button type="text" size="small" disabled={!selected.length} onClick={() => setSelected([])}>
                                清空
                            </Button>
                            <div className="bs-spacer" />
                            <Button type="primary" disabled={!base || !canEdit || !chosen.every(canPurchaseEdit)} onClick={() => setPurchase(chosen)}>
                                批量填写采购价
                            </Button>
                            <details>
                                <summary style={{ cursor: "pointer" }}>高级操作</summary>
                                <Button disabled={!canEdit} onClick={() => setDialog("tiers")}>
                                    批量模板与价格档开关
                                </Button>
                                <Button disabled={!canEdit || !chosen.some((m) => m.priceTiers.some((t) => t.enabled && t.billingMode !== "image_usage"))} onClick={() => setDialog("cost")}>
                                    批量设置成本
                                </Button>
                                <Button disabled={!canEdit || chosen.some((m) => auto.has(m.id) || missing(m) || m.priceTiers.some((t) => t.enabled && t.billingMode === "image_usage"))} onClick={() => setDialog("sale")}>
                                    批量调价
                                </Button>
                                <Button
                                    type="primary"
                                    disabled={!canEdit || chosen.some(issue)}
                                    onClick={() => {
                                        setRuleIds(selected);
                                        setView("rules");
                                    }}
                                >
                                    旧模型换算
                                </Button>
                            </details>
                        </div>
                        {error && <Alert type="error" title={error} />}
                        {chosen.length > 100 ? <Alert type="warning" title="每次最多选择 100 个模型" /> : !chosen.every(canPurchaseEdit) ? <Alert type="info" title="请点击「规格与计费」维护基础售价、图片用量或分时计费。" /> : null}
                        <Table<Item>
                            key={JSON.stringify([query, channel, kind, status, filter])}
                            rowClassName={(m) => (billingEnabled(m) ? "" : "bs-inactive")}
                            size="middle"
                            loading={loading}
                            dataSource={shown}
                            scroll={{ x: 1080 }}
                            rowKey="id"
                            pagination={{ defaultPageSize: 15, showSizeChanger: true, showTotal: (n) => "共 " + n + " 个模型" }}
                            rowSelection={{ selectedRowKeys: selected, preserveSelectedRowKeys: true, onChange: (keys) => setSelected(keys.map(String)) }}
                            columns={[
                                {
                                    title: "模型 / 渠道",
                                    width: 235,
                                    render: (_, m) => (
                                        <div className="bs-name">
                                            <div className="bs-model-title">
                                                <strong>{m.displayName || m.modelKey}</strong>
                                                {billingEnabled(m) ? <AdminStatusBadge label="已启用" tone="success" /> : <AdminStatusBadge label={m.enabled ? "渠道停用" : "已停用"} tone={m.enabled ? "warning" : "neutral"} />}
                                            </div>
                                            <small>
                                                {m.channelName}
                                                {m.displayName && m.displayName !== m.modelKey ? " · " + m.modelKey : ""}
                                            </small>
                                        </div>
                                    ),
                                },
                                { title: "计费方式", width: 125, render: (_, m) => [labels[m.capability], ...new Set(m.priceTiers.filter((t) => t.enabled).map((t) => modes[t.billingMode]))].filter(Boolean).join(" · ") },
                                {
                                    title: "采购成本",
                                    width: 230,
                                    render: (_, m) => {
                                        const rate = base?.modelCostRates[m.id];
                                        return (
                                            <>
                                                {rate
                                                    ? m.priceTiers
                                                          .filter((t) => t.enabled)
                                                          .map((t) =>
                                                              modelPriceFields(t, m.capability, m.referenceVideoBilling).map((f) => (
                                                                  <div key={t.id + f.key}>
                                                                      <small>
                                                                          {specificationLabel(t)} {f.label}
                                                                      </small>{" "}
                                                                      {t.costPricing?.configured ? "¥" + Number(((t.costPricing[f.key] ?? 0) / 1e6 / rate).toFixed(8)) : "待填写"} / {f.unit}
                                                                  </div>
                                                              )),
                                                          )
                                                    : missing(m)
                                                      ? "待填写"
                                                      : "待确认单位"}
                                                <details>
                                                    <summary style={{ cursor: "pointer" }}>原表明细</summary>
                                                    <ChannelModelCostSummary item={m} />
                                                </details>
                                            </>
                                        );
                                    },
                                },
                                {
                                    title: "定价状态",
                                    width: 130,
                                    render: (_, m) => (
                                        <span className="bs-state" data-mode={auto.has(m.id) ? "auto" : missing(m) ? "missing" : "manual"}>
                                            {auto.has(m.id) ? (base?.overrides?.[m.id]?.fixed ? "固定售价" : base?.overrides?.[m.id]?.marginBps != null ? "独立毛利" : "全局毛利") : issue(m) || "手动定价"}
                                        </span>
                                    ),
                                },
                                {
                                    title: "售价 · 普通 / VIP（积分）",
                                    render: (_, m) =>
                                        !auto.has(m.id)
                                            ? "—"
                                            : (preview?.regular[m.id]?.map((t) => {
                                                  const vip = preview.vip[m.id]?.find((x) => x.id === t.id);
                                                  const v = vip ? priceRows(vip, m) : [];
                                                  return priceRows(t, m).map((r, i) => (
                                                      <div key={t.id + i}>
                                                          <small>
                                                              {specificationLabel(t)} {r.label}
                                                          </small>{" "}
                                                          {formatModelPrice(r.price)} / {formatModelPrice(v[i]?.price)}
                                                      </div>
                                                  ));
                                              }) ?? "待核对"),
                                },
                                {
                                    title: "操作",
                                    width: 150,
                                    fixed: "right",
                                    render: (_, m) => (
                                        <div className="flex flex-col items-start gap-1">
                                            {supportsSpecs(m) && !base?.overrides?.[m.id]?.fixed ? (
                                                <Button type="primary" size="small" disabled={!policy || loading} onClick={() => setPurchase([m])}>
                                                    {uncovered(m) ? "待补规格" : "规格定价"} · {selectorsFor(m).length} 档
                                                </Button>
                                            ) : (
                                                canPurchaseEdit(m) && (
                                                    <Button size="small" disabled={loading || !!error} onClick={() => (base ? setPurchase([m]) : change("rules"))}>
                                                        {base ? "填写采购价" : "设置全局规则"}
                                                    </Button>
                                                )
                                            )}
                                            <Button size="small" type={canPurchaseEdit(m) ? "link" : "primary"} onClick={() => setDetail(m)}>
                                                规格与计费
                                            </Button>
                                        </div>
                                    ),
                                },
                            ]}
                        />
                        {policy && purchase.length > 0 && (
                            <PurchaseEditor
                                items={purchase}
                                policy={policy}
                                close={() => setPurchase([])}
                                saved={() => {
                                    setPurchase([]);
                                    setSelected([]);
                                    reload();
                                }}
                            />
                        )}
                        {detail && (
                            <ChannelModelEditor
                                key={detail.id}
                                scope="billing"
                                channel={{ id: detail.channelId, name: detail.channelName }}
                                editing={detail}
                                protocols={protocols}
                                protocolLoading={!protocols.length && !protocolError}
                                protocolError={protocolError}
                                onRetryProtocols={loadProtocols}
                                onClose={() => setDetail(undefined)}
                                onSaved={async () => {
                                    setDetail(undefined);
                                    reload();
                                }}
                            />
                        )}
                        {dialog === "tiers" && (
                            <ChannelModelBatchEditDialog
                                scopeMode="billing"
                                items={chosen}
                                currentItems={items}
                                contextKey={JSON.stringify(selected)}
                                protocols={protocols}
                                protocolLoading={!protocols.length && !protocolError}
                                protocolError={protocolError}
                                onClose={() => setDialog(null)}
                                onSaved={async () => {
                                    setSelected([]);
                                    reload();
                                }}
                            />
                        )}
                        {dialog === "cost" && <BatchCostEditor models={chosen} automatic={auto} close={() => setDialog(null)} saved={reload} />}
                        {dialog === "sale" && <ChannelModelRepriceDialog items={chosen} onClose={() => setDialog(null)} onSaved={async () => reload()} />}
                    </>
                )}
            </div>
        </AdminPageFrame>
    );
}
