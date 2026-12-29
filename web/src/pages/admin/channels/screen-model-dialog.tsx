import { WorkflowThinking } from "./workflow-thinking";
import { App, Button, Checkbox, Radio, Spin, Switch } from "antd";
import { useEffect, useRef, useState } from "react";
import { AdminModal } from "@/pages/admin/ui/overlays";
import { http } from "@/services/api/request";
import type { ScreenModelPolicy } from "@/services/api/screen-agent-models";


type Catalog = { levels: Record<string, string[] | null>; policy: ScreenModelPolicy & { thinking?: Record<string, string> }; choices: Record<string, string> };

export function ScreenModelDialog({ autoOpen, creation=false }: { autoOpen: boolean;creation?:boolean }) {
    const endpoint = creation ? "/admin/settings/creation-agent" : "/admin/settings/screen-agent";
    const name = creation ? "创作 Agent" : "异形屏 Agent";
    const { message } = App.useApp();
    const [data, setData] = useState<Catalog>();
    const [busy, setBusy] = useState(false);
    const opened = useRef(false);
    async function load() {
        setBusy(true);
        try {
            const { policy, choices, levels } = await http.get<Catalog>(endpoint);
            const allowed = (policy.allowed ?? []).filter((k) => choices[k]);
            setData({ choices, levels, policy: { ...policy, allowed, default: allowed.includes(policy.default) ? policy.default : (allowed[0] ?? "") } });
        } catch (e) {
            message.error(e instanceof Error ? e.message : "读取配置失败");
        } finally {
            setBusy(false);
        }
    }
    useEffect(() => {
        if (autoOpen && !opened.current) void load();
        opened.current = autoOpen;
    }, [autoOpen]);
    const policy = data?.policy;
    function change(patch: Partial<Catalog["policy"]>) {
        if (data) setData({ ...data, policy: { ...data.policy, ...patch } });
    }
    async function save() {
        setBusy(true);
        try {
            await http.put<Catalog>(endpoint, policy);
            message.success("已保存"+name+"文本模型");
            setData(undefined);
        } catch (e) {
            message.error(e instanceof Error ? e.message : "保存失败");
        } finally {
            setBusy(false);
        }
    }
    return (
        <>
            <Button onClick={load}>{name} 模型</Button>
            <AdminModal
                open={busy || !!data}
                width={750}
                title={name+" · 文本模型"}
                onCancel={() => !busy && setData(undefined)}
                okText="保存配置"
                onOk={save}
                confirmLoading={busy}
                okButtonProps={{ disabled: !policy || (policy.enabled && !policy.default) }}
            >
                {data && policy ? (
                    <>
                        <div className="mb-4 flex items-center justify-between rounded-xl bg-current/5 p-4">
                            <div>
                                <strong>启用 Agent 对话</strong>
                                <p className="mt-1 text-xs opacity-70">{creation?"控制首页及自由画布 Agent 对话，不影响短剧和异形屏。":"仅控制异形屏对话，不影响分步创作和图片模型。"}</p>
                            </div>
                            <Switch aria-label="启用 Agent 对话" checked={policy.enabled} onChange={(enabled) => change({ enabled })} />
                        </div>
                        <p className="mb-3 text-sm opacity-75">新对话优先使用默认模型。用户可在开放的模型中切换，已有对话保留仍可用的选择。</p>
                        <div className="grid grid-cols-[minmax(0,1fr)_44px_44px_126px] gap-2 px-2 py-2 text-xs opacity-60">
                            <span>渠道与模型</span>
                            <span>开放</span>
                            <span>默认</span>
                            <span>思考强度</span>
                        </div>
                        <div className="max-h-[45vh] overflow-auto">
                            {Object.entries(data.choices).map(([key, name]) => {
                                const active = policy.allowed.includes(key);
                                return (
                                    <div key={key} className="grid grid-cols-[minmax(0,1fr)_44px_44px_126px] items-center gap-2 border-t border-current/10 px-2 py-3">
                                        <span className="break-all text-sm">{name}</span>
                                        <Checkbox
                                            aria-label={"开放 " + name}
                                            checked={active}
                                            onChange={() => {
                                                const allowed = active ? policy.allowed.filter((k) => k !== key) : [...policy.allowed, key];
                                                change({ allowed, default: allowed.includes(policy.default) ? policy.default : (allowed[0] ?? "") });
                                            }}
                                        />
                                        <Radio aria-label={"默认 " + name} checked={policy.default === key} disabled={!active} onChange={() => change({ default: key })} />
                                        <WorkflowThinking label={name} levels={data.levels[key]} value={policy.thinking?.[key]} disabled={!active} onChange={(level) => change({ thinking: { ...policy.thinking, [key]: level } })} />
                                    </div>
                                );
                            })}
                            {!Object.keys(data.choices).length && <p>暂无可用文本模型，请先启用渠道并配置模型价格。</p>}
                        </div>
                    </>
                ) : (
                    <Spin />
                )}
            </AdminModal>
        </>
    );
}
