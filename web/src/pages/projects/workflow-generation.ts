export type GenerationQuote = { priced: boolean; amountMicrocredits: number };

export function sameGenerationCost(left: GenerationQuote, right: GenerationQuote) {
    return left.priced && right.priced && left.amountMicrocredits === right.amountMicrocredits;
}

// 只改用户看到的提示，预检状态、预算限制和提交令牌仍以服务端为准。
export function generationReason(reason?: string) {
    return reason?.replace(/(?:本批次)?积分不足(?:，(?:请先使用兑换码充值|请充值后重新预检|请充值后重试|请先充值|充值后点击继续制作))?/g, "当前账户生成额度不足，请联系管理员");
}
