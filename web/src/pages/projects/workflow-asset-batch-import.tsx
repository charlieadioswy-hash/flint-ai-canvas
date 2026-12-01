import { useEffect, useId, useRef, useState } from "react";
import { App, Button, Input } from "antd";
import { CircleCheck, CircleMinus, Trash2, Upload } from "lucide-react";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";

import { AppModal } from "@/components/ui/product/app-modal";
import { createClientUUID } from "@/lib/client-id";
import { createDramaAssetBatch, DRAMA_ASSET_BATCH_MAX_TEXT_RUNES, previewDramaAssetBatch, type DramaAssetBatchItem, type DramaCast, type DramaCastKind } from "@/services/api/drama";
import { ApiError } from "@/services/api/request";

import { CAST_KIND_LABEL } from "./drama-shared";
import { readDramaSourceFile } from "./drama-source-file";
import { useDramaOperationScope } from "./studio/use-drama-operation-scope";

type BatchCandidate = { asset: DramaAssetBatchItem; selected: boolean };
type Pending = "read" | "preview" | "save";

function exceedsTextLimit(text: string) {
    const limit = DRAMA_ASSET_BATCH_MAX_TEXT_RUNES;
    return text.length > limit && (text.length > limit * 2 || Array.from(text).length > limit);
}

function rememberPreviewId(key: string) {
    try {
        const stored = window.sessionStorage.getItem(key);
        if (stored) return stored;
        const id = createClientUUID();
        window.sessionStorage.setItem(key, id);
        return id;
    } catch {
        // 无法在重开后恢复编号时，让服务端在断开连接后取消请求自己的任务。
        return undefined;
    }
}

export function WorkflowAssetBatchImport({
    projectId,
    episodeId,
    expectedRevision,
    kind,
    existingCast,
    castStatus,
    onRetryCast,
    disabled,
    onClose,
    onChanged,
    onConflict,
    onStateChange,
}: {
    projectId: string;
    episodeId?: string;
    expectedRevision: number;
    kind: DramaCastKind;
    existingCast: DramaCast[];
    castStatus: "loading" | "error" | "ready";
    onRetryCast: () => void;
    disabled: boolean;
    onClose: () => void;
    onChanged: () => void;
    onConflict: () => void;
    onStateChange: (state: { dirty: boolean; busy: boolean }) => void;
}) {
    const { message } = App.useApp();
    const operation = useDramaOperationScope(projectId);
    const fileInput = useRef<HTMLInputElement>(null);
    const request = useRef<AbortController>(null);
    const previewStorageKey = useRef<string>(null);
    const textId = useId();
    const [source, setSource] = useState("");
    const [candidates, setCandidates] = useState<BatchCandidate[]>();
    const [truncated, setTruncated] = useState(false);
    const [pending, setPending] = useState<Pending>();
    const [error, setError] = useState("");
    const text = source.trim();
    const textTooLong = exceedsTextLimit(text);
    const limitMessage = `正文最多 ${DRAMA_ASSET_BATCH_MAX_TEXT_RUNES.toLocaleString("zh-CN")} 字，请分批录入。`;
    const busy = Boolean(pending);
    const dirty = Boolean(text);
    const locked = disabled || busy;
    const castReady = castStatus === "ready";
    const reviewing = candidates !== undefined;
    const kindLabel = CAST_KIND_LABEL[kind];
    const existingNames = existingCast.filter((cast) => cast.kind === kind && !cast.parentId).map((cast) => cast.name.trim());
    const alreadyExists = (asset: DramaAssetBatchItem) => {
        const name = asset.name.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const exactName = new RegExp(`^${name}$`, "iu");
        return existingNames.some((existingName) => exactName.test(existingName));
    };
    const rows = castReady ? candidates?.map((candidate) => ({ ...candidate, exists: alreadyExists(candidate.asset) })) : undefined;
    const eligibleCount = rows?.filter((row) => !row.exists).length ?? 0;
    const selectedAssets = rows?.filter((row) => !row.exists && row.selected).map((row) => row.asset) ?? [];

    useEffect(() => onStateChange({ dirty, busy }), [onStateChange, dirty, busy]);
    useEffect(() => () => request.current?.abort(), []);

    async function run<T>(stage: Pending, fallback: string, task: (signal: AbortSignal, ticket: ReturnType<typeof operation.capture>) => Promise<T>, apply: (result: T) => void) {
        if (disabled || request.current) return;
        const ticket = operation.capture();
        const controller = new AbortController();
        const isCurrent = () => !controller.signal.aborted && operation.isCurrent(ticket);
        request.current = controller;
        setError("");
        setPending(stage);
        try {
            const result = await task(controller.signal, ticket);
            if (isCurrent()) apply(result);
        } catch (reason) {
            if (isCurrent()) {
                if (stage === "save" && reason instanceof ApiError && reason.status === 409) onConflict();
                setError(reason instanceof Error ? reason.message : fallback);
            }
        } finally {
            if (request.current === controller) request.current = null;
            if (isCurrent()) setPending(undefined);
        }
    }

    const importFile = (file: File) =>
        run(
            "read",
            "无法读取文档",
            async () => {
                const content = await readDramaSourceFile(file);
                if (exceedsTextLimit(content)) throw new Error(limitMessage);
                return content;
            },
            setSource,
        );

    const preview = () => {
        if (!castReady || !text || textTooLong) return;
        void run(
            "preview",
            "提取资产失败，请重试",
            (signal, ticket) => {
                const digest = bytesToHex(sha256(JSON.stringify([ticket.account, projectId, episodeId, kind, text])));
                const key = `yingce:drama-asset-preview:${digest}`;
                const previewId = rememberPreviewId(key);
                previewStorageKey.current = previewId ? key : null;
                return previewDramaAssetBatch(projectId, { kind, text, episodeId, previewId }, signal);
            },
            (result) => {
                setCandidates(result.assets.map((asset) => ({ asset, selected: true })));
                setTruncated(Boolean(result.truncated));
            },
        );
    };

    const save = () => {
        if (!castReady || selectedAssets.length === 0) return;
        void run(
            "save",
            "新增资产失败，请重试",
            (signal) => createDramaAssetBatch(projectId, { kind, assets: selectedAssets, episodeId, expectedRevision }, signal),
            ({ created, skipped }) => {
                if (previewStorageKey.current) {
                    try {
                        window.sessionStorage.removeItem(previewStorageKey.current);
                    } catch {
                        // 浏览器可能在提取后禁用存储，资产已经保存。
                    }
                }
                onChanged();
                const result = `新增 ${created} 项${skipped > 0 ? `，跳过 ${skipped} 项同名资产` : ""}`;
                if (created > 0) message.success(result);
                else message.info(result);
                onClose();
            },
        );
    };

    const cancel = () => {
        if (pending === "preview") {
            request.current?.abort();
            request.current = null;
            setPending(undefined);
        } else if (!request.current) {
            onClose();
        }
    };

    return (
        <AppModal
            open
            title={`批量录入${kindLabel}`}
            rootClassName="drama-root"
            width="min(800px, calc(100vw - 32px))"
            maskClosable={false}
            keyboard={!busy}
            closable={!busy}
            onCancel={cancel}
            cancelText={pending === "preview" ? "停止等待" : "取消批量录入"}
            cancelButtonProps={{ disabled: busy && pending !== "preview" }}
            okText={reviewing ? "确认新增" : "AI 提取并预览"}
            okButtonProps={{ disabled: locked || !castReady || (reviewing ? selectedAssets.length === 0 : !text || textTooLong) }}
            confirmLoading={pending === "preview" || pending === "save"}
            onOk={reviewing ? save : preview}
        >
            <div className="drama-asset-batch-import" aria-busy={busy}>
                {reviewing ? (
                    <>
                        <div className="drama-asset-batch-toolbar">
                            {castReady ? <p role="status">{eligibleCount ? `已选 ${selectedAssets.length} / ${eligibleCount} 项可新增${kindLabel}` : `暂无可新增的${kindLabel}`}</p> : null}
                            <Button
                                disabled={locked}
                                onClick={() => {
                                    setCandidates(undefined);
                                    setError("");
                                }}
                            >
                                返回编辑
                            </Button>
                        </div>
                        {truncated ? <p>本次仅显示前 100 项。可拆分材料后继续录入。</p> : null}
                        {rows?.length ? (
                            <ul className="drama-asset-batch-results" aria-label={`${kindLabel}预览`}>
                                {rows.map(({ asset, exists, selected }) => (
                                    <li key={asset.name} className="drama-asset-batch-result">
                                        <div className="drama-asset-batch-result-header">
                                            <span className="drama-asset-batch-result-status" data-status={exists ? "existing" : "new"}>
                                                {exists ? <CircleMinus className="size-4" aria-hidden /> : <CircleCheck className="size-4" aria-hidden />}
                                                {exists ? "已存在" : "可新增"}
                                            </span>
                                            <Button
                                                type="text"
                                                size="small"
                                                icon={<Trash2 className="size-4" aria-hidden />}
                                                aria-label={`移除${kindLabel}「${asset.name}」`}
                                                title="从预览中移除"
                                                disabled={locked}
                                                onClick={() => setCandidates((current) => current?.filter((candidate) => candidate.asset !== asset))}
                                            />
                                        </div>
                                        <label className="drama-asset-batch-result-choice">
                                            <input
                                                type="checkbox"
                                                aria-label={`选择${kindLabel}「${asset.name}」`}
                                                disabled={locked || exists}
                                                checked={selected && !exists}
                                                onChange={(event) => {
                                                    const checked = event.target.checked;
                                                    setCandidates((current) => current?.map((candidate) => (candidate.asset === asset ? { ...candidate, selected: checked } : candidate)));
                                                }}
                                            />
                                            <strong>{asset.name}</strong>
                                        </label>
                                        {asset.description ? <p>{asset.description}</p> : null}
                                        {asset.visual && asset.visual !== asset.description ? <p>{asset.visual}</p> : null}
                                    </li>
                                ))}
                            </ul>
                        ) : null}
                    </>
                ) : (
                    <>
                        <div className="drama-asset-batch-toolbar">
                            <label htmlFor={textId}>设定材料</label>
                            <Button icon={<Upload className="size-4" aria-hidden />} loading={pending === "read"} disabled={locked} onClick={() => fileInput.current?.click()}>
                                导入文件
                            </Button>
                        </div>
                        <input
                            ref={fileInput}
                            hidden
                            type="file"
                            aria-label="选择设定文件"
                            accept=".txt,.md,.markdown,.docx,text/plain,text/markdown,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                            onChange={(event) => {
                                const file = event.currentTarget.files?.[0];
                                event.currentTarget.value = "";
                                if (file) void importFile(file);
                            }}
                        />
                        <Input.TextArea
                            id={textId}
                            className="drama-asset-batch-text"
                            value={source}
                            disabled={locked}
                            aria-invalid={textTooLong || undefined}
                            aria-describedby={`${textId}-hint`}
                            placeholder={`粘贴${kindLabel}设定、资产清单或剧本片段`}
                            onChange={(event) => {
                                setSource(event.target.value);
                                setError("");
                            }}
                        />
                        <p id={`${textId}-hint`}>支持 TXT、Markdown 和 DOCX。{limitMessage}提取会调用文字模型，可能消耗积分。</p>
                    </>
                )}
                {castStatus === "loading" ? <p role="status">正在读取作品已有资产…</p> : null}
                {castStatus === "error" ? (
                    <p role="alert">
                        无法读取作品已有资产。
                        <Button type="link" size="small" onClick={onRetryCast}>
                            重新读取
                        </Button>
                    </p>
                ) : null}
                {pending ? <p role="status">{pending === "read" ? "正在读取文件…" : pending === "preview" ? `正在提取${kindLabel}…` : "正在新增资产…"}</p> : null}
                {error || textTooLong ? <p role="alert">{error || limitMessage}</p> : null}
            </div>
        </AppModal>
    );
}
