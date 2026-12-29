import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { http } from "@/services/api/request";
import { selectableModelsByCapability, type AiConfig } from "@/stores/use-config-store";
import { getActiveUserScope } from "@/lib/user-scope";

type Policy = { enabled: boolean; unmanaged?: boolean; allowed?: string[]; default?: string };
export function useCreationAgentModels(config: AiConfig, active: boolean, userId?: string) {
    const enabled = active && !!userId;
    const query = useQuery({
        queryKey: ["creation-agent-models", getActiveUserScope(), userId],
        queryFn: () => http.get<Policy>("/creation-agent/models"),
        enabled,
        retry: 1,
        refetchOnMount: "always",
    });
    const policy = enabled ? query.data : undefined;
    const models = useMemo(() => {
        const available = selectableModelsByCapability(config, "text");
        if (!enabled || policy?.unmanaged) return available;
        return policy?.enabled ? available.filter((m) => policy.allowed?.includes(m)) : [];
    }, [config, enabled, policy]);
    const preferred = [policy?.default, config.textModel, config.model].find((m) => m && models.includes(m)) || models[0] || "";
    const loading = enabled && query.isPending;
    const issue = !enabled ? "" : loading ? "正在加载模型…" : query.isError ? "模型读取失败，请刷新重试" : !policy?.enabled ? "创作 Agent 已关闭" : !models.length ? "暂无可用的思考模型" : "";
    return { models, preferred, issue, loading };
}
