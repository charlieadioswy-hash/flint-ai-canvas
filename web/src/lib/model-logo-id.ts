// 目录手写 ID 与品牌组件的大小写可能不同；统一解析但不改写已有渠道配置。
export function createModelLogoResolver(ids: string[]) {
    const canonical = new Map(ids.map((id) => [id.toLowerCase(), id]));
    return (value?: string): string | undefined => {
        const id = value?.trim();
        return id ? canonical.get(id.toLowerCase()) : undefined;
    };
}

// 未配置图标时只匹配名称开头的品牌，管理员自选的图标始终优先。
export function systemModelLogo(name: string, icon?: string) {
    if (icon?.trim()) return icon;
    if (/^(kling|可灵)/i.test(name)) return "Kling";
    if (/^(minimax|hailuo|海螺)/i.test(name)) return "Minimax";
    if (/^gemini/i.test(name)) return "Gemini";
    if (/^(gpt-|openai)/i.test(name)) return "OpenAI";
    if (/^(seedance|seedream|豆包)/i.test(name)) return "ByteDance";
    if (/^flux/i.test(name)) return "Flux";
    return "";
}
