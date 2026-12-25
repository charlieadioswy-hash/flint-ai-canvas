import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft } from "lucide-react";
import { Link } from "react-router";
import { useWorkspaceTopBarMount } from "@/components/layout/workspace-top-bar-extension";

export function DramaProjectTopbar({
    back = { to: "/projects", label: "返回短剧列表" },
    backDisabled,
    name,
    stage,
    controls,
    inlineControls = false,
    children,
}: {
    back?: { to: string; label: string };
    backDisabled?: boolean;
    name: string;
    stage: string;
    controls?: ReactNode;
    inlineControls?: boolean;
    children?: ReactNode;
}) {
    const mount = useWorkspaceTopBarMount();
    const navigation = controls ? <div className="drama-project-topbar-controls">{controls}</div> : null;
    const identity = (
        <div className="drama-project-topbar-identity">
            <Link
                to={back.to}
                replace={back.to !== "/projects"}
                className="drama-project-back"
                aria-label={back.label}
                title={back.label}
                aria-disabled={backDisabled}
                onClick={(event) => {
                    if (backDisabled) event.preventDefault();
                }}
            >
                <ArrowLeft aria-hidden="true" />
            </Link>
            <h1 title={name}>{name}</h1>
        </div>
    );
    const actions = (
        <div className="drama-project-topbar-actions">
            <span className="drama-project-mode">{stage}</span>
            {children}
        </div>
    );
    const content = (
        <div className={`drama-project-topbar${controls && inlineControls ? " has-inline-controls" : ""}`}>
            {inlineControls ? (
                <div className="drama-project-topbar-main">
                    {identity}
                    {navigation}
                    {actions}
                </div>
            ) : (
                <>
                    <div className="drama-project-topbar-main">
                        {identity}
                        {actions}
                    </div>
                    {navigation}
                </>
            )}
        </div>
    );
    return mount ? createPortal(content, mount) : mount === undefined ? content : null;
}
