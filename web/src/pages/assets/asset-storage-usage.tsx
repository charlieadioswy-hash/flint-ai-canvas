import { Plus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { AntTooltip } from "@/components/ui/base/tooltip/ant-tooltip";
import { useAccountFileStorageUsage } from "@/hooks/use-account-file-storage-usage";
import { accountFileStorageUsageQueryKey, accountStorageMeter, accountStorageStateMessage } from "@/lib/account-storage-usage";
import { openStoragePurchase } from "@/lib/workspace-storage";

export const assetStorageUsageQueryKey = accountFileStorageUsageQueryKey;

export function AssetStorageUsage() {
    const { t } = useTranslation();
    const query = useAccountFileStorageUsage();
    const usage = query.data;
    const meter = accountStorageMeter(usage);
    const stateMessage = accountStorageStateMessage(meter);
    if (!usage)
        return (
            <div className="fg-quota" role="status">
                {query.isError ? (
                    <button onClick={() => void query.refetch()}>
                        {t("library.assets.storage.unavailable")} · {t("common.retry")}
                    </button>
                ) : (
                    t("library.assets.storage.loading")
                )}
            </div>
        );
    const status = meter.state === "read_only" ? t("library.assets.storage.readOnly") : meter.state === "grace" ? t("library.assets.storage.overQuota") : meter.full ? "已满" : "";
    const details = `已用 ${meter.percentLabel}，可用 ${meter.remainingLabel}`;
    return (
        <section className="fg-quota" data-tone={meter.state === "ok" ? meter.tone : "critical"} aria-label={t("library.assets.storage.label")}>
            <AntTooltip
                placement="bottom"
                title={
                    <div>
                        {details}
                        {stateMessage && <div>{stateMessage}</div>}
                    </div>
                }
            >
                <span className="fg-quota-meter" tabIndex={0} aria-label={`${meter.usedLabel} / ${meter.totalLabel}，${details}`}>
                    <svg width="18" height="18" viewBox="0 0 20 20" fill="none" strokeWidth="2.5" aria-hidden="true">
                        <circle cx="10" cy="10" r="8" stroke="#ffffff25" />
                        {meter.percent > 0 && <circle cx="10" cy="10" r="8" pathLength="100" stroke="currentColor" strokeDasharray={`${meter.percent} 100`} strokeLinecap="round" transform="rotate(-90 10 10)" />}
                    </svg>
                    <strong>{meter.usedLabel}</strong>
                    <span>/</span>
                    {meter.totalLabel}
                    {status && <b>{status}</b>}
                </span>
            </AntTooltip>
            <button type="button" onClick={() => openStoragePurchase()} aria-label={t("library.assets.storage.buy")}>
                <Plus size={13} aria-hidden="true" />
                <span>扩容</span>
            </button>
        </section>
    );
}
