import type { DramaCast, DramaCastKind, DramaStatus } from "@/services/api/drama";

// 短剧文案与数字格式：制作台和精修画布共用，避免两边各写一份。

export const DRAMA_CAST_KIND_LABEL: Record<DramaCastKind | "image", string> = { character: "角色", prop: "道具", scene: "场景", image: "图片" };

export const DRAMA_STATUS_LABEL: Record<DramaStatus, string> = { draft: "未开始", running: "制作中", paused: "已暂停", completed: "已完成" };

export function dramaCastDisplayName(cast: Pick<DramaCast, "name" | "lookName">) {
    return cast.lookName ? `${cast.name} · ${cast.lookName}` : cast.name;
}

// 只对比当前集号的常用写法，不解析或改写用户的标题正文。
function matchesEpisodeNumber(raw: string, number: number) {
    const value = raw.normalize("NFKC").replace(/[〇○]/g, "零").replace(/两/g, "二");
    if (/^\d+$/.test(value)) return Number(value) === number;
    const digits = Array.from(String(number), (digit) => "零一二三四五六七八九"[Number(digit)]);
    if (digits.join("") === value) return true;
    const units = ["", "十", "百", "千"];
    if (digits.length > units.length) return false;
    const ordinal = digits
        .map((digit, index) => (digit === "零" ? digit : digit + units[digits.length - index - 1]))
        .join("")
        .replace(/零+/g, "零")
        .replace(/零$/, "")
        .replace(/^一十/, "十");
    return value === ordinal;
}

export function dramaEpisodeSubtitle(number: number, title = "") {
    const text = title.trim();
    // 集号须独立成词，避免误删“第一集团”等标题内容。
    const prefix = /^第\s*([^\s集]+)\s*集(?=$|[\s:：·.、—–（(-])/.exec(text);
    if (!prefix || !matchesEpisodeNumber(prefix[1], number)) return text;
    return text.slice(prefix[0].length).replace(/^\s*(?:[:：·.、]|[-—–]+)?\s*/, "");
}

export function dramaEpisodeLabel(number: number, title?: string) {
    const subtitle = dramaEpisodeSubtitle(number, title);
    return subtitle ? `第${number}集 · ${subtitle}` : `第${number}集`;
}

export function formatDramaCredits(microcredits: number) {
    const credits = microcredits / 1_000_000;
    if (credits >= 10_000) return `${(credits / 10_000).toFixed(credits >= 100_000 ? 0 : 1)}万`;
    return credits.toLocaleString("zh-CN", { maximumFractionDigits: credits >= 100 ? 0 : 2 });
}
