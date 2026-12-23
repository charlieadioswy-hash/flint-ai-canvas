import { Popover } from "antd";
import { Brain } from "lucide-react";
import { usePopoverAnchorAlign } from "@/hooks/use-popover-anchor-align";
import { THINKING_LEVEL_LABELS, thinkingLevelsFor, type TextThinkingConfig } from "@/lib/text-thinking";
import { ThinkingLevelSlider } from "./thinking-level-slider";
import "./locked-thinking-control.css";

type Props = {
    thinking: TextThinkingConfig;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    disabled?: boolean;
};

export function LockedThinkingControl({ thinking, open, onOpenChange, disabled }: Props) {
    const anchor = usePopoverAnchorAlign(open);
    const levels = thinkingLevelsFor(thinking);
    const minimum = levels[0];
    if (!minimum) return null;
    const label = THINKING_LEVEL_LABELS[minimum];
    return (
        <Popover
            ref={anchor}
            open={open}
            onOpenChange={onOpenChange}
            trigger="click"
            placement="top"
            arrow={false}
            content={
                <div className="agent-thinking-popover">
                    <ThinkingLevelSlider disabled levels={levels} value={minimum} resolvedLevel={minimum} onChange={() => {}} />
                    <div className="mt-2 text-xs text-foreground/60">已固定为最低档，暂不支持调整</div>
                </div>
            }
        >
            <button type="button" disabled={disabled} className="agent-thinking-trigger" aria-label={`推理强度：${label}，已固定`} title="推理强度已固定为最低档" aria-expanded={open} onPointerDown={(event) => event.stopPropagation()}>
                <Brain className="size-3.5" aria-hidden="true" />
                <span className="agent-thinking-label">{label}</span>
            </button>
        </Popover>
    );
}
