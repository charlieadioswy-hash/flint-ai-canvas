import { ChevronRight, Coins, Ellipsis, PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router";
import { useTranslation } from "react-i18next";

import { TopbarFeedbackButton } from "@/components/feedback/topbar-feedback-button";
import { SystemAnnouncementCenter } from "@/components/layout/system-announcement-center";
import { WorkspaceAccountMenu } from "@/components/layout/workspace-account-menu";
import { useThemePack } from "@/themes/use-theme-pack";
import { WorkspaceTopBarExtensionSlot } from "@/components/layout/workspace-top-bar-extension";
import { AnimatedThemeToggler } from "@/components/ui/animated-theme-toggler";
import { LanguageMenu } from "@/components/layout/language-menu";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";
import { useAppearanceStore } from "@/stores/use-appearance-store";
import { useMediaQuery } from "@/hooks/use-media-query";
import { useSpaceCreditOverview } from "@/hooks/use-space-credit-overview";
import { workspacePageTitleKey } from "@/lib/workspace-page-title";
import { teamCredits, teamIdFromPath } from "@/lib/team-query-keys";
import { TeamInvitationTrigger } from "./team-invitation-center";
import { openSpaceDirectory } from "./team-space-directory";
import { WorkspaceBrandHomeLink } from "./workspace-brand-home-link";

export function WorkspaceTopBar({ sidebarOpen, onToggleSidebar }: { sidebarOpen: boolean; onToggleSidebar: () => void }) {
    const brandName = useAppearanceStore((state) => state.appearance.brandName);
    const { t } = useTranslation();
    const theme = useThemeStore((state) => state.theme);
    const setTheme = useThemeStore((state) => state.setTheme);
    const user = useUserStore((state) => state.user);
    const creditsEnabled = useUserStore((state) => state.features.creditsEnabled);
    const teamsEnabled = useUserStore((state) => state.features.teamsEnabled);
    const BalanceMark = useThemePack()?.creditMark ?? Coins;
    const { pathname } = useLocation();
    const teamId = teamIdFromPath(pathname);
    const overview = useSpaceCreditOverview();
    const teamCredit = teamId && !overview.isError ? overview.data?.spaces.find((space) => space.teamId === teamId) : undefined;
    const spaceBalance = teamCredit ? teamCredits(teamCredit.availableMicrocredits, 2) : "—";
    const spaceLabel = `本空间积分 ${spaceBalance}，查看各空间额度`;
    const sectionKey = workspacePageTitleKey(pathname);
    const pageTitle = teamId ? teamCredit?.name || "团队空间" : pathname === "/teams" ? "公司与团队" : sectionKey ? t(sectionKey) : brandName;

    // 个人空间隐藏顶栏积分入口，团队空间保留查看额度和切换空间。
    const compact = useMediaQuery("(max-width: 640px)");
    const showTeamWallet = creditsEnabled && teamsEnabled && user && teamId && !compact;
    const [utilitiesOpen, setUtilitiesOpen] = useState(false);
    const utilityRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
        setUtilitiesOpen(false);
    }, [pathname, compact]);
    useEffect(() => {
        if (!utilitiesOpen) return;
        const closeOutside = (event: PointerEvent) => {
            if (!utilityRef.current?.contains(event.target as Node)) setUtilitiesOpen(false);
        };
        const closeOnEscape = (event: KeyboardEvent) => {
            if (event.key !== "Escape" || event.defaultPrevented) return;
            setUtilitiesOpen(false);
            utilityRef.current?.querySelector<HTMLButtonElement>("[aria-expanded]")?.focus();
        };
        document.addEventListener("pointerdown", closeOutside);
        document.addEventListener("keydown", closeOnEscape);
        return () => {
            document.removeEventListener("pointerdown", closeOutside);
            document.removeEventListener("keydown", closeOnEscape);
        };
    }, [utilitiesOpen]);
    const utilities = (
        <div id="workspace-topbar-utilities" hidden={compact && !utilitiesOpen} className={compact ? "workspace-mobile-utilities" : "app-workspace-topbar-utilities"}>
            <LanguageMenu />
            {user ? <TopbarFeedbackButton /> : null}
            {user && teamsEnabled ? <TeamInvitationTrigger userId={user.id} /> : null}
            {user ? <SystemAnnouncementCenter userId={user.id} className="app-workspace-topbar-icon-button" autoOpen /> : null}
            <AnimatedThemeToggler className="app-workspace-topbar-icon-button" theme={theme} onThemeChange={setTheme} aria-label={t("shell.toggleTheme")} />
        </div>
    );

    return (
        <header className="app-workspace-topbar">
            <button type="button" className="app-workspace-mobile-menu app-workspace-topbar-icon-button" aria-expanded={sidebarOpen} aria-label={sidebarOpen ? t("shell.collapseSidebar") : t("shell.expandSidebar")} onClick={onToggleSidebar}>
                {sidebarOpen ? <PanelLeftClose className="size-4" /> : <PanelLeftOpen className="size-4" />}
            </button>
            <nav className="app-workspace-topbar-breadcrumb" aria-label={t("shell.breadcrumb")}>
                <WorkspaceBrandHomeLink className="font-medium text-foreground/65 transition-colors hover:text-foreground">{brandName}</WorkspaceBrandHomeLink>
                <ChevronRight aria-hidden />
                <span className="truncate" aria-current="page">
                    {pageTitle}
                </span>
            </nav>
            <WorkspaceTopBarExtensionSlot />
            <div className="app-workspace-topbar-actions">
                {showTeamWallet && (
                    <div className="app-workspace-topbar-wallet">
                        <button type="button" className="app-workspace-topbar-credit-pill space-credit-pill" aria-haspopup="dialog" aria-label={spaceLabel} title={spaceLabel} onClick={openSpaceDirectory}>
                            <BalanceMark aria-hidden />
                            <span>本空间积分</span>
                            <strong>{spaceBalance}</strong>
                        </button>
                        <Link className="app-workspace-topbar-topup" to={`/teams/${encodeURIComponent(teamId)}/wallet`}>
                            查看额度
                        </Link>
                    </div>
                )}
                <div className="workspace-topbar-secondary-actions">
                    <div ref={utilityRef} className="workspace-topbar-utility-container">
                        {compact ? (
                            <button
                                type="button"
                                className="app-workspace-topbar-icon-button"
                                aria-label={t("shell.account.actions")}
                                aria-expanded={utilitiesOpen}
                                aria-controls="workspace-topbar-utilities"
                                onClick={() => setUtilitiesOpen((open) => !open)}
                            >
                                <Ellipsis aria-hidden />
                            </button>
                        ) : null}
                        {utilities}
                    </div>
                    <WorkspaceAccountMenu showSpaceCredits={compact && creditsEnabled && teamsEnabled} />
                </div>
            </div>
        </header>
    );
}
