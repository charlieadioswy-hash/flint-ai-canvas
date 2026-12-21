import { useState } from "react";
import { App } from "antd";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { CanvasAgentSkillLibraryModal } from "@/components/canvas/canvas-agent-skill-library-modal";
import { curationQuery, useSkillCuration } from "@/components/skills/skill-curation-browser";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { canvasThemes } from "@/lib/canvas-theme";
import { useActiveTheme } from "@/stores/canvas/use-canvas-theme-store";
import { getActiveUserScope } from "@/lib/user-scope";
import { addSkill, listAddedSkills, listSkillLibraryCategories, listSkills, type Skill } from "@/services/api/skills";
import "@/components/canvas/canvas-cloud-agent.css";

export default function CreationAgentSkills({ selected, onChange, onClose }: { selected: Skill[]; onChange: (skills: Skill[]) => void; onClose: () => void }) {
    const { message } = App.useApp();
    const theme = canvasThemes[useActiveTheme()];
    const scope = getActiveUserScope();
    const curationState = useSkillCuration(true);
    const [platform, setPlatform] = useState("");
    const [category, setCategory] = useState("all");
    const [search, setSearch] = useState("");
    const keyword = useDebouncedValue(search.trim());
    const mine = useQuery({ queryKey: ["agent-entry", scope, "installed"], queryFn: () => listAddedSkills(), staleTime: 0 });
    const folders = useQuery({ queryKey: ["agent-entry", scope, "categories"], queryFn: () => listSkillLibraryCategories("mine") });
    const filters = { scope: "public" as const, ...curationQuery(curationState.curation, platform), tag: category === "all" ? undefined : category, search: keyword || undefined, pageSize: 20, sort: "popular" as const };
    const market = useInfiniteQuery({
        queryKey: ["agent-entry", scope, "market", filters, curationState.curation?.revision],
        initialPageParam: 1,
        queryFn: ({ pageParam }) => listSkills({ ...filters, page: pageParam }),
        getNextPageParam: (page) => (page.hasMore ? page.page + 1 : undefined),
    });
    const installed = mine.data?.skills.filter((s) => s.isAdded) ?? [];
    const publicSkills = market.data?.pages.flatMap((p) => p.skills) ?? [];
    return (
        <CanvasAgentSkillLibraryModal
            open
            theme={theme}
            curationState={curationState}
            platformCategory={platform}
            onPlatformCategoryChange={(id) => {
                setPlatform(id);
                setCategory("all");
            }}
            installedSkills={installed}
            marketSkills={publicSkills}
            selectedSkillIds={selected.map((s) => s.skillId)}
            categories={market.data?.pages[0]?.categories ?? []}
            libraryCategories={folders.data?.categories ?? []}
            category={category}
            search={search}
            loading={mine.isLoading || market.isFetching}
            hasMore={market.hasNextPage && !market.isFetchNextPageError}
            onClose={onClose}
            onCategoryChange={setCategory}
            onSearch={setSearch}
            onToggle={(id) => {
                if (selected.some((s) => s.skillId === id)) {
                    onChange(selected.filter((s) => s.skillId !== id));
                    return;
                }
                const item = installed.find((s) => s.skillId === id) ?? publicSkills.find((s) => s.skillId === id);
                if (item) onChange([...selected, item]);
            }}
            onInstall={async (skill) => {
                try {
                    await addSkill(skill.skillId);
                    if (getActiveUserScope() === scope) await Promise.all([mine.refetch(), market.refetch()]);
                } catch (e) {
                    if (getActiveUserScope() === scope) void message.error(e instanceof Error ? e.message : "添加技能失败");
                }
            }}
            onLoadMore={async () => {
                if (!market.isFetching && keyword === search.trim() && market.hasNextPage) await market.fetchNextPage({ cancelRefetch: false });
            }}
        />
    );
}
