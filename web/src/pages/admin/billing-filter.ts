type ModelStatus = { enabled: boolean; channelEnabled: boolean };
export type BillingStatusFilter = "all" | "enabled" | "disabled";
export const billingEnabled = (model: ModelStatus) => model.enabled && model.channelEnabled;
export function billingGroups<T extends ModelStatus>(rows: T[]) {
    const enabled: T[] = [],
        disabled: T[] = [];
    for (const row of rows) (billingEnabled(row) ? enabled : disabled).push(row);
    return { enabled, disabled, all: [...enabled, ...disabled] };
}
