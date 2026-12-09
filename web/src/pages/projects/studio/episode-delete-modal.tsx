import { useEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { App, Input } from "antd";
import { AlertTriangle } from "lucide-react";

import { AppModal } from "@/components/ui/product/app-modal";
import { deleteDramaEpisode, DRAMA_ERROR_REASON, type DramaEpisodeRow } from "@/services/api/drama";
import { ApiError } from "@/services/api/request";

import { useDramaOperationScope } from "./use-drama-operation-scope";

// 删除一集：生成过分镜视频的集要输入“第 N 集”才能删除，没有视频的集确认一次即可。
// 是否生成过以服务端为准：集列表统计不到重新改编前的旧视频，服务端要求确认时再切到输入确认。

const compact = (value: string) => value.replace(/\s+/g, "");

type EpisodeDeleteProps = {
    projectId: string;
    /** 为 null 时不显示。 */
    episode: DramaEpisodeRow | null;
    blockedReason?: string;
    onClose: () => void;
    onDeleted: (episodeId: string, episodeNumber: number) => void | Promise<void>;
    onBusyChange?: (busy: boolean) => void;
};

export function EpisodeDeleteModal({ episode, ...props }: EpisodeDeleteProps) {
    return episode ? <DeleteEpisodeDialog key={`${props.projectId}:${episode.id}`} {...props} episode={episode} /> : null;
}

function DeleteEpisodeDialog({ projectId, episode, blockedReason, onClose, onDeleted, onBusyChange }: Omit<EpisodeDeleteProps, "episode"> & { episode: DramaEpisodeRow }) {
    const { message } = App.useApp();
    const operation = useDramaOperationScope(projectId);
    const videos = episode.stats.videoGenerated;
    const [confirmText, setConfirmText] = useState<string | null>(videos > 0 || episode.hasShotVideo || episode.finalResourceId ? `第 ${episode.number} 集` : null);
    const [typed, setTyped] = useState("");
    const submitting = useRef(false);
    const matches = confirmText !== null && compact(typed) === compact(confirmText);
    const remove = useMutation({
        mutationFn: ({ ticket, confirm }: { ticket: ReturnType<typeof operation.capture>; confirm?: string }) => {
            if (!operation.isCurrent(ticket)) throw new Error("页面或登录状态已变更，请重新操作");
            return deleteDramaEpisode(projectId, episode.id, confirm);
        },
        onSuccess: async (_, { ticket }) => {
            if (!operation.isCurrent(ticket)) return;
            message.success(`已删除第 ${episode.number} 集`);
            await onDeleted(episode.id, episode.number);
        },
        onError: (error, { ticket }) => {
            if (!operation.isCurrent(ticket)) return;
            if (error instanceof ApiError && error.reason === DRAMA_ERROR_REASON.episodeConfirmRequired) {
                const text = error.details?.confirmText;
                setConfirmText(typeof text === "string" && text ? text : `第 ${episode.number} 集`);
                setTyped("");
                message.warning(error.message);
                return;
            }
            message.error(error instanceof Error ? error.message : "删除失败");
        },
        onSettled: () => {
            submitting.current = false;
        },
    });
    useEffect(() => {
        onBusyChange?.(remove.isPending);
    }, [onBusyChange, remove.isPending]);
    useEffect(() => () => onBusyChange?.(false), [onBusyChange]);
    const canSubmit = !blockedReason && (confirmText === null || matches);
    const submit = () => {
        if (!canSubmit || submitting.current) return;
        submitting.current = true;
        remove.mutate({ ticket: operation.capture(), confirm: confirmText !== null ? typed.trim() : undefined });
    };
    return (
        <AppModal
            open
            centered
            width={480}
            rootClassName="drama-root"
            title={`删除第 ${episode.number} 集？`}
            okText="删除本集"
            cancelText="取消"
            okButtonProps={{ danger: true, disabled: !canSubmit }}
            cancelButtonProps={{ disabled: remove.isPending }}
            confirmLoading={remove.isPending}
            closable={!remove.isPending}
            keyboard={!remove.isPending}
            onOk={submit}
            onCancel={() => {
                if (!submitting.current) onClose();
            }}
        >
            <div className="drama-episode-delete">
                <p>「{episode.title}」的剧本、分镜与剧情段会一并删除，后面各集的集号前移一位。本集原文仍保留在「原著章节」。</p>
                {confirmText !== null ? (
                    <>
                        <div className="drama-episode-delete-warn" role="alert">
                            <AlertTriangle className="size-4 shrink-0" />
                            <span>
                                本集已有{[episode.hasShotVideo && "逐镜视频", videos > 0 && `${videos} 段视频`, episode.finalResourceId && "成片"].filter(Boolean).join("、") || "视频生成记录"}。删除后将无法从本集找回视频和历史版本，已花费的积分不会退回。
                            </span>
                        </div>
                        <label className="drama-episode-delete-field">
                            <span>
                                请输入 <b>{confirmText}</b> 确认删除
                            </span>
                            <Input
                                autoFocus
                                value={typed}
                                placeholder={confirmText}
                                aria-label={`输入“${confirmText}”确认删除`}
                                disabled={Boolean(blockedReason) || remove.isPending}
                                onChange={(event) => setTyped(event.target.value)}
                                onPressEnter={submit}
                            />
                        </label>
                    </>
                ) : null}
                {blockedReason ? (
                    <div className="drama-composer-notice">
                        <AlertTriangle className="size-4 shrink-0" />
                        {blockedReason}
                    </div>
                ) : null}
            </div>
        </AppModal>
    );
}
