import { App, Button, Select, Spin, Switch } from "antd";
import { useEffect, useRef, useState } from "react";
import { AdminModal } from "@/pages/admin/ui/overlays";
import { http } from "@/services/api/request";

type Choice = { channelId: string; modelKey: string; label: string };
type Route = Omit<Choice, "label"> & { enabled: boolean };
type Policy = { steps: { key: string; label: string }[]; routes: Record<string, Route> | null; choices: Choice[] };
const endpoint = "/admin/settings/drama-text";
const identity = (c: Omit<Choice, "label">) => JSON.stringify([c.channelId, c.modelKey]);

export function DramaTextDialog({ autoOpen }: { autoOpen: boolean }) {
    const { message } = App.useApp();
    const [open, setOpen] = useState(false);
    const [busy, setBusy] = useState(false);
    const [policy, setPolicy] = useState<Policy>();
    const [routes, setRoutes] = useState<Record<string, Route>>({});
    async function load() {
        setOpen(true);
        setBusy(true);
        setPolicy(undefined);
        try {
            const data = await http.get<Policy>(endpoint);
            setPolicy(data);
            setRoutes(data.routes ?? Object.fromEntries(data.steps.map(({ key }) => [key, { enabled: true, channelId: "", modelKey: "" }])));
        } catch (e) {
            setOpen(false);
            message.error(e instanceof Error ? e.message : "读取短剧配置失败");
        } finally { setBusy(false); }
    }
    const opened = useRef(false);
    useEffect(() => {
        if (autoOpen && !opened.current) void load();
        opened.current = autoOpen;
    }, [autoOpen]);
    async function save() {
        setBusy(true);
        try {
            await http.put<Policy>(endpoint, routes);
            message.success("已保存，新提交的短剧任务将使用此配置");
            setOpen(false);
        } catch (e) {
            message.error(e instanceof Error ? e.message : "保存失败");
        } finally { setBusy(false); }
    }
    const options = policy?.choices.map(c => ({ label: c.label, value: identity(c) })) ?? [];
    function assign(value: string, step?: string) {
        const choice = policy?.choices.find(c => identity(c) === value);
        if (!choice) return;
        setRoutes(Object.fromEntries(Object.entries(routes).map(([key, r]) =>
            [key, !step || key === step ? { ...r, channelId: choice.channelId, modelKey: choice.modelKey } : r])));
    }
    return <>
        <Button onClick={load}>短剧文本模型</Button>
        <AdminModal open={open} width={680} title="短剧文本模型" onCancel={() => !busy && setOpen(false)}
            confirmLoading={busy} okText="保存配置" okButtonProps={{ disabled: !policy }} onOk={save}>
            {!policy ? <Spin /> : <>
                <p className="mb-4 text-sm opacity-70">保存后覆盖新旧项目的文本选择。关闭环节会阻止该步调用，模型不可用时不会切换渠道。</p>
                <Select className="mb-3 w-full" placeholder="统一指定全部环节的模型，保留各开关状态" options={options} value={null} onChange={v => assign(String(v))} />
                <div className="max-h-[52vh] overflow-y-auto">
                    {policy.steps.map(({ key, label }) => {
                        const r = routes[key];
                        const value = r.channelId ? identity(r) : undefined;
                        const missing = value && !options.some(o => o.value === value);
                        return <div key={key} className="flex flex-wrap items-center gap-3 border-b border-current/10 py-2.5">
                            <Switch size="small" aria-label={label} checked={r.enabled} onChange={enabled => setRoutes({ ...routes, [key]: { ...r, enabled } })} />
                            <div className="w-40 text-sm">{label}{key === "image_prompt" && <div className="text-xs opacity-60">需支持图片输入</div>}</div>
                            <Select aria-label={label+"模型"} className="min-w-48 flex-1" disabled={!r.enabled} options={missing ? [...options, { value, label: r.modelKey+"（不可用）", disabled: true }] : options}
                                status={missing && r.enabled ? "error" : undefined} placeholder="请选择文本模型" value={value} onChange={v => assign(v, key)} />
                        </div>;
                    })}
                </div>
            </>}
        </AdminModal>
    </>;
}
