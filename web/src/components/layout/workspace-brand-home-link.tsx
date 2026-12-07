import { App } from "antd";
import { useSyncExternalStore, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link, matchPath, useLocation } from "react-router";

import { getActiveUserScope } from "@/lib/user-scope";
import { CREATION_HOME_PATH, workspacePagePath } from "@/lib/workspace-routes";
import { readCreationConversationNavigation, subscribeCreationConversationSnapshot } from "@/services/creation-conversation-snapshot";

function readNavigation() {
    return readCreationConversationNavigation(getActiveUserScope());
}

export function WorkspaceBrandHomeLink({ children, className, label, onNavigate }: { children: ReactNode; className: string; label?: string; onNavigate?: () => void }) {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const { pathname } = useLocation();
    const navigation = useSyncExternalStore(subscribeCreationConversationSnapshot, readNavigation, readNavigation);
    const page = workspacePagePath(pathname);
    const creationPage = pathname === "/" || Boolean(matchPath("/create", page));
    const blocked = Boolean(creationPage && navigation?.activeId && !navigation.canSelect);
    const unavailable = t("nav.sidebar.switchUnavailable");

    return (
        <Link
            to={CREATION_HOME_PATH}
            replace={creationPage && pathname === page && navigation?.isEmpty ? true : undefined}
            className={className}
            aria-label={label}
            aria-disabled={blocked || undefined}
            title={blocked ? unavailable : undefined}
            onClick={(event) => {
                if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                if (blocked) {
                    event.preventDefault();
                    void message.info(unavailable);
                    return;
                }
                onNavigate?.();
            }}
        >
            {children}
        </Link>
    );
}
