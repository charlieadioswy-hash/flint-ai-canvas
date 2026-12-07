import { useCallback, useEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router";

import { clearCreationConversationNavigation, publishCreationConversationNavigation } from "@/services/creation-conversation-snapshot";

/** 侧栏和历史抽屉共用首页状态；URL 只携带对话身份，不携带消息。 */
export function useCreationConversationRoute({
    scope,
    ready,
    activeId,
    canSelect,
    isEmpty,
    ids,
    onSelect,
    onNew,
    onHome,
}: {
    scope: string;
    ready: boolean;
    activeId: string;
    canSelect: boolean;
    isEmpty: boolean;
    ids: readonly string[];
    onSelect: (id: string) => void;
    onNew: () => string;
    onHome: () => string;
}) {
    const navigate = useNavigate();
    const { key, pathname, search, hash, state } = useLocation();
    const requested = new URLSearchParams(search).get("conversation");
    const handled = useRef("");
    const latest = useRef({ ids, onSelect, onNew, onHome });
    latest.current = { ids, onSelect, onNew, onHome };
    const selectRoute = useCallback(
        (id: string) => {
            const params = new URLSearchParams(search);
            if (id) params.set("conversation", id);
            else params.delete("conversation");
            void navigate({ pathname, search: params.toString(), hash }, { replace: true, state });
        },
        [navigate, pathname, search, hash, state],
    );

    useEffect(() => {
        publishCreationConversationNavigation(scope, ready ? activeId : "", ready && canSelect, ready && isEmpty);
    }, [scope, ready, activeId, canSelect, isEmpty]);
    useEffect(() => () => clearCreationConversationNavigation(scope), [scope]);

    useEffect(() => {
        if (!ready) return;
        if (!requested) {
            // 记录自动恢复的对话，浏览器后退时才能还原这一条历史。先让灵感等入口消费自己的交接状态。
            if (activeId && !state) selectRoute(activeId);
            return;
        }
        const identity = `${scope}:${key}:${requested}`;
        if (handled.current === identity) return;
        handled.current = identity;
        if (requested === activeId) return;
        // 忙碌时拒绝本次切换，不把它排队到生成结束后偷偷执行。
        if (!canSelect) {
            selectRoute(activeId);
            return;
        }
        if (requested === "home") {
            selectRoute(latest.current.onHome());
        } else if (requested === "new") {
            selectRoute(latest.current.onNew());
        } else if (latest.current.ids.includes(requested)) {
            latest.current.onSelect(requested);
        } else {
            selectRoute(activeId);
        }
    }, [scope, key, requested, ready, activeId, canSelect, state, selectRoute]);

    return selectRoute;
}
