import { useTranslation } from "react-i18next";

export function CanvasImageVersionPicker({ value, options, onChange }: { value: string; options: ReadonlyArray<{ value: string; label: string }>; onChange: (value: string) => void }) {
    const { t } = useTranslation();
    return (
        <label className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
            {t("canvasB.mediaVersion.compareBase")}
            <select
                value={value}
                onChange={(event) => onChange(event.target.value)}
                className="h-7 min-w-20 max-w-48 rounded-[var(--r-sm)] border border-border bg-background px-2 text-xs text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            >
                {options.map((option) => (
                    <option key={option.value} value={option.value}>
                        {option.label}
                    </option>
                ))}
            </select>
        </label>
    );
}
