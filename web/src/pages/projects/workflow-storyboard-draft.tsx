import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Button, Input, InputNumber } from "antd";

import { AppModal } from "@/components/ui/product/app-modal";
import { applyDramaStoryboardDraft, rescriptDramaEpisode, type DramaEpisodeDetail, type DramaStoryGroup } from "@/services/api/drama";

import { useDramaOperationScope } from "./studio/use-drama-operation-scope";
import "./workflow-storyboard-draft.css";

const MIN_STORY_MS = 10_000;

function splitBoundary(durations: number[], group: DramaStoryGroup, total: number) {
    let elapsed = 0;
    for (let shot = group.firstShot; shot < group.lastShot; shot++) {
        elapsed += durations[shot - 1];
        if (elapsed >= MIN_STORY_MS) return total - elapsed >= MIN_STORY_MS ? shot : undefined;
    }
}

type Props = { projectId: string; detail: DramaEpisodeDetail; onChanged: () => void };

export function WorkflowStoryboardDraft(props: Props) {
    const operation = useDramaOperationScope(props.projectId);
    const [open, setOpen] = useState(false);
    const [applying, setApplying] = useState(false);
    const draft = props.detail.storyboardDraft;
    const preview = props.detail.storyboardPreview;
    const retry = useMutation({
        mutationFn: ({ episodeId, ticket }: { episodeId: string; ticket: ReturnType<typeof operation.capture> }) => {
            if (!operation.isCurrent(ticket)) throw new Error("作品或账号已切换，请重新操作");
            return rescriptDramaEpisode(ticket.projectId, episodeId);
        },
        onSuccess: (_, { ticket }) => {
            if (!operation.isCurrent(ticket)) return;
            setOpen(false);
            props.onChanged();
        },
    });
    const triggerRetry = () => {
        if (applying || retry.isPending) return;
        retry.mutate({ episodeId: props.detail.episode.id, ticket: operation.capture() });
    };
    if (preview?.status === "queued" || preview?.status === "running") {
        return (
            <div className="drama-storyboard-draft-banner" role="status">
                <span>正在编排新稿，当前分镜仍可查看。</span>
            </div>
        );
    }
    if (preview?.status === "failed") {
        return (
            <div className="drama-storyboard-draft-banner is-error" role="alert">
                <div>
                    <strong>分镜新稿生成失败</strong>
                    <p>{preview.error || "分镜新稿未生成"}</p>
                    {retry.error ? <p>{retry.error instanceof Error ? retry.error.message : "重试未能提交"}</p> : null}
                </div>
                <div className="drama-storyboard-draft-actions">
                    <Button loading={retry.isPending} disabled={applying} onClick={triggerRetry}>
                        重新生成新稿
                    </Button>
                </div>
            </div>
        );
    }
    if (!draft) return null;
    const missingDialogue = draft.dialogueCheck?.missingCount || 0;
    const hasIssue = Boolean(draft.error || draft.stale || draft.blocked || missingDialogue > 0);
    return (
        <div className={`drama-storyboard-draft-banner${hasIssue ? " is-error" : ""}`} role={hasIssue ? "alert" : "status"}>
            <div>
                <strong>{draft.stale ? "分镜新稿已过期" : draft.blocked ? "分镜新稿无法应用" : missingDialogue > 0 ? "分镜新稿遗漏原文台词" : "分镜新稿待应用"}</strong>
                {draft.tailCompleted ? <p>已补齐末尾剧情段。</p> : null}
                {draft.error ? <p>{draft.error}</p> : null}
                {retry.error ? <p>{retry.error instanceof Error ? retry.error.message : "重新生成未能提交"}</p> : null}
            </div>
            <div className="drama-storyboard-draft-actions">
                <Button type={draft.tailCompleted ? "primary" : "default"} onClick={() => setOpen(true)}>
                    预览新稿
                </Button>
                <Button loading={retry.isPending} disabled={applying} onClick={triggerRetry}>
                    重新生成新稿
                </Button>
            </div>
            {open ? <DraftDialog key={draft.id} {...props} draft={draft} regenerating={retry.isPending} regenerateError={retry.error} onRegenerate={triggerRetry} onApplyingChange={setApplying} onClose={() => setOpen(false)} /> : null}
        </div>
    );
}

function DraftDialog({
    projectId,
    detail,
    draft,
    regenerating,
    regenerateError,
    onRegenerate,
    onApplyingChange,
    onChanged,
    onClose,
}: Props & {
    draft: NonNullable<DramaEpisodeDetail["storyboardDraft"]>;
    regenerating: boolean;
    regenerateError: unknown;
    onRegenerate: () => void;
    onApplyingChange: (pending: boolean) => void;
    onClose: () => void;
}) {
    const operation = useDramaOperationScope(projectId);
    const isStory = draft.story !== false;
    const [allowMissing, setAllowMissing] = useState(false);
    const [groups, setGroups] = useState<DramaStoryGroup[]>(() => {
        if (!isStory || !draft.shots.length) return [];
        const ordered = draft.groups.every((group, index) => group.firstShot === (draft.groups[index - 1]?.lastShot ?? 0) + 1 && group.lastShot >= group.firstShot);
        if (ordered && draft.groups.at(-1)?.lastShot === draft.shots.length) return draft.groups;
        return [{ firstShot: 1, lastShot: draft.shots.length, title: "" }];
    });
    const apply = useMutation({
        mutationFn: ({ episodeId, ticket }: { episodeId: string; ticket: ReturnType<typeof operation.capture> }) => {
            if (!operation.isCurrent(ticket)) throw new Error("作品或账号已切换，请重新操作");
            onApplyingChange(true);
            return applyDramaStoryboardDraft(ticket.projectId, episodeId, draft.id, isStory ? groups : undefined, allowMissing ? { allowMissingDialogue: true } : undefined);
        },
        onSuccess: (_, { ticket }) => {
            if (!operation.isCurrent(ticket)) return;
            onChanged();
            onClose();
        },
        onSettled: () => onApplyingChange(false),
    });
    const lengths = groups.map(({ firstShot, lastShot }) => draft.durations.slice(firstShot - 1, lastShot).reduce((total, value) => total + value, 0));
    const groupsValid =
        !isStory ||
        (groups.length > 0 &&
            groups.at(-1)?.lastShot === draft.shots.length &&
            groups.every(
                (group, index) =>
                    Number.isInteger(group.firstShot) && Number.isInteger(group.lastShot) && group.firstShot === (groups[index - 1]?.lastShot ?? 0) + 1 && group.lastShot >= group.firstShot && lengths[index] >= MIN_STORY_MS && Boolean(group.title.trim()),
            ));
    const blocked = Boolean(draft.blocked || draft.stale);
    const missingLines = draft.dialogueCheck?.missing || [];
    const missingCount = draft.dialogueCheck?.missingCount || 0;
    const missingBlocked = missingCount > 0 && !allowMissing;
    const valid = !blocked && !missingBlocked && draft.shots.length > 0 && groupsValid;
    const adoptedVideos = detail.shotComposition ? detail.shotComposition.ready : detail.segments.filter((item) => item.videoResourceId).length;
    const totalMs = draft.durations.reduce((total, value) => total + value, 0);
    return (
        <AppModal
            open
            title="预览分镜新稿"
            okText="应用新稿"
            cancelText="返回"
            width={680}
            onOk={() => apply.mutate({ episodeId: detail.episode.id, ticket: operation.capture() })}
            onCancel={() => {
                if (!apply.isPending) onClose();
            }}
            closable={!apply.isPending}
            maskClosable={!apply.isPending}
            keyboard={!apply.isPending}
            confirmLoading={apply.isPending}
            cancelButtonProps={{ disabled: apply.isPending }}
            okButtonProps={{ disabled: !valid || regenerating }}
        >
            {detail.shots.length ? (
                <p>
                    当前 {detail.shots.length} 镜，{adoptedVideos} 个已采用视频。应用后可在历史中查看旧视频。
                </p>
            ) : null}
            {draft.error && (blocked || (!groupsValid && missingCount === 0)) ? <p role={blocked ? "alert" : "status"}>{draft.error}</p> : null}
            {missingCount > 0 && !blocked ? (
                <div className="drama-storyboard-draft-missing" role="alert">
                    <strong>新稿遗漏 {missingCount} 句原文台词，应用前请核对</strong>
                    {missingLines.length ? (
                        <ul>
                            {missingLines.map((line, index) => (
                                <li key={index}>「{line}」</li>
                            ))}
                        </ul>
                    ) : null}
                    <label className="drama-storyboard-draft-confirm">
                        <input type="checkbox" checked={allowMissing} disabled={apply.isPending || regenerating} onChange={(event) => setAllowMissing(event.target.checked)} />
                        <span>我已核对缺失台词，仍要应用新稿</span>
                    </label>
                </div>
            ) : null}
            {blocked || missingCount > 0 ? (
                <div className="drama-storyboard-draft-actions">
                    <Button loading={regenerating} disabled={apply.isPending} onClick={onRegenerate}>
                        重新生成新稿
                    </Button>
                </div>
            ) : null}
            {regenerateError ? <p role="alert">{regenerateError instanceof Error ? regenerateError.message : "重新生成未能提交"}</p> : null}
            {apply.error ? <p role="alert">{apply.error instanceof Error ? apply.error.message : "无法应用分镜新稿"}</p> : null}
            {draft.videoDurationWarning ? (
                <p className="drama-storyboard-draft-warning" role="status">
                    {draft.videoDurationWarning}
                </p>
            ) : null}
            {isStory ? (
                groups.map((group, index) => {
                    const boundary = splitBoundary(draft.durations, group, lengths[index]);
                    const maxLast = (groups[index + 1]?.lastShot ?? draft.shots.length + 1) - 1;
                    return (
                        <fieldset key={index} className="drama-storyboard-draft-group">
                            <legend>
                                第 {index + 1} 段 · {lengths[index] / 1000} 秒
                            </legend>
                            <Input
                                aria-label={`第 ${index + 1} 段标题`}
                                value={group.title}
                                maxLength={80}
                                disabled={apply.isPending || blocked}
                                onChange={(event) => setGroups(groups.map((item, i) => (i === index ? { ...item, title: event.target.value } : item)))}
                            />
                            <div className="drama-storyboard-draft-controls">
                                <span>第 {group.firstShot} 镜至第 </span>
                                <InputNumber
                                    aria-label={`第 ${index + 1} 段尾镜`}
                                    min={group.firstShot}
                                    max={maxLast}
                                    step={1}
                                    precision={0}
                                    value={group.lastShot}
                                    disabled={index === groups.length - 1 || apply.isPending || blocked}
                                    onChange={(value) => {
                                        if (typeof value !== "number" || !Number.isInteger(value) || value < group.firstShot || value > maxLast) return;
                                        setGroups(groups.map((item, i) => (i === index ? { ...item, lastShot: value } : i === index + 1 ? { ...item, firstShot: value + 1 } : item)));
                                    }}
                                />
                                <span> 镜</span>
                                {lengths[index] < MIN_STORY_MS ? <small> · 还差 {(MIN_STORY_MS - lengths[index]) / 1000} 秒</small> : null}
                                {boundary !== undefined ? (
                                    <Button
                                        size="small"
                                        disabled={apply.isPending || blocked}
                                        onClick={() => {
                                            setGroups(
                                                groups.flatMap((item, i) =>
                                                    i === index
                                                        ? [
                                                              { ...item, lastShot: boundary },
                                                              { ...item, firstShot: boundary + 1, title: "" },
                                                          ]
                                                        : [item],
                                                ),
                                            );
                                        }}
                                    >
                                        拆分此段
                                    </Button>
                                ) : null}
                                {groups[index + 1] ? (
                                    <Button size="small" disabled={apply.isPending || blocked} onClick={() => setGroups(groups.flatMap((item, i) => (i === index ? [{ ...item, lastShot: groups[index + 1].lastShot }] : i === index + 1 ? [] : [item])))}>
                                        与下一段合并
                                    </Button>
                                ) : null}
                            </div>
                            <details className="drama-storyboard-draft-shots">
                                <summary>展开镜头</summary>
                                {draft.shots.slice(group.firstShot - 1, group.lastShot).map((shot, offset) => (
                                    <p key={offset}>
                                        第 {group.firstShot + offset} 镜（{(draft.durations[group.firstShot + offset - 1] || 0) / 1000} 秒）· {shot.scene} · {shot.action || shot.dialogue}
                                    </p>
                                ))}
                            </details>
                        </fieldset>
                    );
                })
            ) : (
                <fieldset className="drama-storyboard-draft-group">
                    <legend>
                        新稿共 {draft.shots.length} 镜 · {totalMs / 1000} 秒
                    </legend>
                    <div className="drama-storyboard-draft-shots">
                        {draft.shots.map((shot, offset) => (
                            <p key={offset}>
                                第 {offset + 1} 镜（{(draft.durations[offset] || 0) / 1000} 秒）· {shot.scene} · {shot.action || shot.dialogue}
                            </p>
                        ))}
                    </div>
                </fieldset>
            )}
        </AppModal>
    );
}
