import { ChevronDown, SquarePlus } from "lucide-react";

import "@/lib/plugins/builtin/ai-art-critique";
import { getAddNodeMenuCommands, type AddNodeMenuCommand } from "@/lib/canvas/tool-registry";
import { Switch } from "@/pages/admin/ui/controls";
import type { CanvasAddOptions } from "@/types/canvas";
import { AdminStatusBadge } from "./admin-ui";

type Props = {
    options?: CanvasAddOptions;
    disabled: boolean;
    savingId?: string;
    onChange: (command: AddNodeMenuCommand, enabled: boolean) => void;
};

export function CanvasAddOptionsRow({ options, disabled, savingId, onChange }: Props) {
    if (!options) {
        return (
            <div className="afp-tree afp-row">
                <div className="afp-row-main">
                    <span className="afp-row-icon">
                        <SquarePlus className="size-4" aria-hidden="true" />
                    </span>
                    <div className="afp-row-copy">
                        <div className="afp-row-title">
                            <strong>自由画布 · 添加节点</strong>
                        </div>
                        <p>当前后端未提供节点开关。请更新并重启后端，再点击「刷新状态」。</p>
                    </div>
                </div>
                <AdminStatusBadge label="需更新后端" tone="warning" />
            </div>
        );
    }
    const commands = getAddNodeMenuCommands();
    const enabled = commands.filter(({ id }) => options[id] !== false).length;
    const groups = [
        { title: "创作节点", items: commands.filter(({ section }) => section === "node") },
        { title: "画风、工作流与资源", items: commands.filter(({ section }) => section !== "node") },
    ];

    return (
        <details className="afp-tree afp-canvas-options">
            <summary className="afp-row">
                <span className="afp-row-main">
                    <span className="afp-row-icon">
                        <SquarePlus className="size-4" aria-hidden="true" />
                    </span>
                    <span className="afp-row-copy">
                        <span className="afp-row-title">
                            <strong>自由画布 · 添加节点</strong>
                        </span>
                        <span className="afp-canvas-hint">逐项控制添加菜单、快捷入口和连线创建。关闭后，已有节点仍可使用。</span>
                    </span>
                </span>
                <span className="afp-row-control">
                    <AdminStatusBadge label={`${enabled} / ${commands.length} 项已开放`} tone={enabled === commands.length ? "success" : "neutral"} />
                    <ChevronDown className="afp-canvas-chevron size-4" aria-hidden="true" />
                </span>
            </summary>
            <div className="afp-canvas-content">
                {groups.map(({ title, items }) => (
                    <div key={title} role="group" aria-label={title}>
                        <h3>{title}</h3>
                        <div className="afp-canvas-grid">
                            {items.map((command) => (
                                <div key={command.id} className="afp-canvas-option">
                                    <span aria-hidden="true" className="[&_svg]:size-4">
                                        {command.icon}
                                    </span>
                                    <span>{command.label}</span>
                                    <Switch checked={options[command.id] !== false} disabled={disabled} loading={savingId === command.id} aria-label={`自由画布，${command.label}，切换后立即保存`} onChange={(checked) => onChange(command, checked)} />
                                </div>
                            ))}
                        </div>
                    </div>
                ))}
                <p className="afp-canvas-hint">开启后，用户能看到的选项仍取决于画布模式、所在空间和已启用的插件。</p>
            </div>
        </details>
    );
}
