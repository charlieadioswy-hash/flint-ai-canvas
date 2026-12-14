import { Button } from "antd";

import { AppModal } from "@/components/ui/product/app-modal";
import type { DramaEpisodeVideoTake, DramaShot } from "@/services/api/drama";
import { secondsLabel } from "./studio/segment-parts";
import { useEpisodeVideoTakes } from "./use-episode-video-takes";

const statusLabels = { ready: "视频不可用", unavailable: "视频不可用", generating: "生成中", failed: "生成失败" };

export function WorkflowRelatedShotGroups({
    userId,
    shot,
    episodeShots,
    onOpen,
    onPreview,
    onClose,
}: {
    userId: string;
    shot: DramaShot;
    episodeShots: DramaShot[];
    onOpen?: (shots: DramaShot[]) => void;
    onPreview: (resourceId: string, title: string) => void;
    onClose: () => void;
}) {
    const { history, takes } = useEpisodeVideoTakes(userId, shot.projectId, shot.episodeId, { groupMemberShotId: shot.id });
    const groups = new Map<string, DramaEpisodeVideoTake[]>();
    for (const take of takes) {
        const versions = groups.get(take.ownerId);
        if (versions) versions.push(take);
        else groups.set(take.ownerId, [take]);
    }
    return (
        <AppModal open centered title={`第 ${shot.position + 1} 镜 · 关联多镜头`} footer={null} onCancel={onClose}>
            <div className="grid max-h-[65dvh] gap-4 overflow-y-auto">
                {history.isPending && <p role="status">正在读取多镜头记录…</p>}
                {!history.isPending && !history.isError && !groups.size && <p>此镜头暂无关联的多镜头记录。</p>}
                {groups.size > 0 && (
                    <p>
                        {history.hasNextPage ? "已加载" : "共"} {groups.size} 个组合，各组合独立保存版本。
                    </p>
                )}
                {[...groups].map(([ownerId, versions], index) => {
                    const ids = versions[0].shotIds;
                    const first = episodeShots.findIndex((item) => item.id === ids[0]);
                    // 插镜、删镜或重排会产生另一组。原记录仍可播放，只允许进入原有的连续组合。
                    const intact = first >= 0 && ids.length >= 2 && ids.every((id, index) => episodeShots[first + index]?.id === id);
                    const members = intact ? episodeShots.slice(first, first + ids.length) : [];
                    const label = intact ? `第 ${members[0].position + 1}–${members.at(-1)!.position + 1} 镜` : `历史组合 ${index + 1} · ${ids.length} 镜（镜头已变更）`;
                    return (
                        <section className="grid gap-2" key={ownerId} aria-label={label}>
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <strong>{label}</strong>
                                {intact && onOpen && (
                                    <Button size="small" aria-label={`打开组合 · ${label}`} onClick={() => onOpen(members)}>
                                        打开组合
                                    </Button>
                                )}
                            </div>
                            {versions.map((take) => (
                                <div key={take.id} className="flex flex-wrap items-center justify-between gap-2">
                                    <span>{[`版本 ${take.version}`, take.durationMs ? secondsLabel(take.durationMs) : "", take.model].filter(Boolean).join(" · ")}</span>
                                    {take.status === "ready" && take.resourceId ? (
                                        <Button size="small" aria-label={`播放${label} · 版本 ${take.version}`} onClick={() => onPreview(take.resourceId!, `${label} · 版本 ${take.version}`)}>
                                            播放版本 {take.version}
                                        </Button>
                                    ) : (
                                        <span>{statusLabels[take.status]}</span>
                                    )}
                                </div>
                            ))}
                        </section>
                    );
                })}
                {history.isError ? (
                    <p role="alert">
                        {history.error.message}{" "}
                        <Button size="small" onClick={() => void (history.isFetchNextPageError ? history.fetchNextPage() : history.refetch())}>
                            重试读取版本
                        </Button>
                    </p>
                ) : history.hasNextPage ? (
                    <Button size="small" loading={history.isFetchingNextPage} onClick={() => void history.fetchNextPage()}>
                        加载更早版本
                    </Button>
                ) : null}
            </div>
        </AppModal>
    );
}
