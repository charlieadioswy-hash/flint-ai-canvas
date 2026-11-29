import { useEffect, useRef, useState, type ReactNode, type SetStateAction } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button, Select } from "antd";
import { Plus, Upload, X } from "lucide-react";

import { dramaKeys } from "@/lib/drama/drama-query-keys";
import { dramaChoiceKey } from "@/lib/drama/model-choice";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { getDrama, getDramaEpisodeStyle, updateDramaCastImageOptions, type DramaCast, type DramaCastImageOptions, type DramaModelOption, type DramaSettings } from "@/services/api/drama";
import { uploadResourceFile } from "@/services/api/resources";
import { useUserStore } from "@/stores/use-user-store";
import { DramaModelPicker, useDramaModelCatalog } from "../drama-model-picker";
import { MediaThumb } from "../drama-shared";
import { CastLibraryPicker } from "./cast-library-picker";
import "./cast-image-options.css";

const referenceGroupLabels = { subject: "主体", style: "风格" } as const;
type ReferenceGroup = keyof typeof referenceGroupLabels;

export function readCastImageOptions(value?: string): DramaCastImageOptions {
    const parsed = value ? JSON.parse(value) : {};
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("图片配置格式错误");
    if (
        (parsed.ratio !== undefined && typeof parsed.ratio !== "string") ||
        (parsed.resolution !== undefined && typeof parsed.resolution !== "string") ||
        (parsed.model !== undefined && (!parsed.model || typeof parsed.model !== "object" || Array.isArray(parsed.model)))
    )
        throw new Error("图片配置格式错误");
    for (const key of ["subjectReferenceIds", "styleReferenceIds"] as const) {
        if (parsed[key] != null && (!Array.isArray(parsed[key]) || parsed[key].some((id: unknown) => typeof id !== "string"))) throw new Error("参考图片配置格式错误");
    }
    return { model: parsed.model || {}, ratio: parsed.ratio || "", resolution: parsed.resolution || "", subjectReferenceIds: parsed.subjectReferenceIds || [], styleReferenceIds: parsed.styleReferenceIds || [] };
}

export type CastImageOptionsDraft = { options: DramaCastImageOptions; corrupt: boolean };
export function castImageOptionsDraft(value?: string): CastImageOptionsDraft {
    try {
        return { options: readCastImageOptions(value), corrupt: false };
    } catch {
        return { options: readCastImageOptions(), corrupt: true };
    }
}

export function mergeCastImageOptions(previous: DramaCastImageOptions, draft: DramaCastImageOptions, current: DramaCastImageOptions): DramaCastImageOptions {
    const modelChanged = dramaChoiceKey(previous.model) !== dramaChoiceKey(draft.model);
    const mergeReferences = (key: "subjectReferenceIds" | "styleReferenceIds") => {
        if (current[key].length === previous[key].length && current[key].every((id, index) => id === previous[key][index])) return [...draft[key]];
        const before = new Set(previous[key]);
        const edited = new Set(draft[key]);
        const retained = current[key].filter((id) => !before.has(id) || edited.has(id));
        const shared = new Set(retained.filter((id) => before.has(id)));
        const draftOrder = draft[key].filter((id) => shared.has(id));
        const previousOrder = previous[key].filter((id) => shared.has(id));
        if (draftOrder.some((id, index) => id !== previousOrder[index])) {
            // Preserve new remote entries in place while moving references reordered locally.
            let index = 0;
            for (let i = 0; i < retained.length; i++) {
                if (shared.has(retained[i])) retained[i] = draftOrder[index++];
            }
        }
        const added = draft[key].filter((id) => !before.has(id));
        return [...new Set([...retained, ...added])];
    };
    return {
        model: modelChanged ? draft.model : current.model,
        ratio: modelChanged || draft.ratio !== previous.ratio ? draft.ratio : current.ratio,
        resolution: modelChanged || draft.resolution !== previous.resolution ? draft.resolution : current.resolution,
        subjectReferenceIds: mergeReferences("subjectReferenceIds"),
        styleReferenceIds: mergeReferences("styleReferenceIds"),
    };
}

export function castImageReferenceError(options: DramaCastImageOptions) {
    const references = [...options.subjectReferenceIds, ...options.styleReferenceIds];
    if (references.length > 8) return "主体和风格参考合计最多 8 张，请移除多余的参考图";
    if (new Set(references).size !== references.length) return "同一张图同时出现在主体和风格参考中，请移除其中一张";
    return "";
}

export function resolveCastImageSpecifications(kind: DramaCast["kind"], options: Pick<DramaCastImageOptions, "model" | "ratio" | "resolution">, settings: DramaSettings | undefined, models: readonly DramaModelOption[] | undefined) {
    const inheritedModel = kind === "character" ? settings?.models.characterImage : kind === "scene" ? settings?.models.sceneImage : settings?.models.propImage;
    const effectiveModel = dramaChoiceKey(options.model) ? options.model : dramaChoiceKey(inheritedModel) ? inheritedModel : settings?.models.image;
    const model = models?.find((item) => dramaChoiceKey(item.choice) === dramaChoiceKey(effectiveModel));
    // 场景和道具采用资产图片的默认画幅。
    const inheritedRatio = settings ? (kind === "character" ? settings.assets?.characterRatio : "16:9") : undefined;
    const inheritedResolution = kind === "character" ? settings?.assets?.resolution : kind === "scene" ? settings?.assets?.sceneResolution : settings?.assets?.propResolution;
    const defaultResolution = inheritedResolution || model?.defaultImageResolution;
    const ratios = [...new Set([...(model?.imageRatios || []), options.ratio].filter(Boolean))];
    const resolutions = [...new Set([...(model?.imageResolutions || []), options.resolution].filter(Boolean))];
    return { effectiveModel, model, inheritedRatio, inheritedResolution, defaultResolution, ratios, resolutions };
}

export function CastImageOptions({
    projectId,
    episodeId,
    cast,
    disabled,
    onChanged,
    onDirtyChange,
    onReferenceUploadPendingChange,
    value,
    onChange,
}: {
    projectId: string;
    episodeId?: string;
    cast: DramaCast;
    disabled: boolean;
    onChanged: () => void;
    onDirtyChange?: (dirty: boolean) => void;
    onReferenceUploadPendingChange?: (pending: boolean) => void;
    value?: CastImageOptionsDraft;
    onChange?: (draft: SetStateAction<CastImageOptionsDraft>) => void;
}) {
    const userId = useUserStore((state) => state.user?.id || "");
    return (
        <CastImageOptionsSession
            key={`${userId}:${projectId}:${episodeId || ""}:${cast.id}:${value ? "controlled" : cast.imageOptionsJson || ""}`}
            {...{ projectId, episodeId, cast, disabled, onChanged, onDirtyChange, onReferenceUploadPendingChange, userId, value, onChange }}
        />
    );
}

function CastImageOptionsSession({ projectId, episodeId, cast, disabled: inputDisabled, onChanged, onDirtyChange, onReferenceUploadPendingChange, userId, value, onChange }: Parameters<typeof CastImageOptions>[0] & { userId: string }) {
    const [localCorrupt, setLocalCorrupt] = useState(false);
    const [localOptions, setLocalOptions] = useState<DramaCastImageOptions>(() => {
        try {
            return readCastImageOptions(cast.imageOptionsJson);
        } catch {
            return readCastImageOptions();
        }
    });
    const options = value?.options ?? localOptions;
    const corrupt = value?.corrupt ?? localCorrupt;
    const setCorrupt = (corrupt: boolean) => (value ? onChange?.((current) => ({ ...current, corrupt })) : setLocalCorrupt(corrupt));
    const setOptions = (update: (options: DramaCastImageOptions) => DramaCastImageOptions) => {
        if (value) onChange?.((current) => ({ ...current, options: update(current.options) }));
        else setLocalOptions(update);
    };
    const initial = useRef(JSON.stringify(options));
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState("");
    const attempted = useRef("");
    const castRevision = useRef(cast.revision);
    const savingRef = useRef(false);
    const mounted = useRef(true);
    const fileInputs = { subject: useRef<HTMLInputElement>(null), style: useRef<HTMLInputElement>(null) };
    const uploadController = useRef<AbortController | null>(null);
    const [uploadingGroup, setUploadingGroup] = useState<ReferenceGroup>();
    const [uploadError, setUploadError] = useState<{ group: ReferenceGroup; message: string }>();
    const uploadPendingChange = useRef(onReferenceUploadPendingChange);
    uploadPendingChange.current = onReferenceUploadPendingChange;
    const [picker, setPicker] = useState<ReferenceGroup>();
    const summary = useQuery({ queryKey: dramaKeys.summary(projectId), queryFn: ({ signal }) => getDrama(projectId, signal) });
    const episodeSettings = useQuery({
        queryKey: ["drama-episode-style", userId, projectId, episodeId, summary.data?.production.revision || 0],
        queryFn: ({ signal }) => getDramaEpisodeStyle(projectId, episodeId!, signal),
        enabled: Boolean(episodeId && summary.data),
    });
    const disabled = inputDisabled || Boolean(episodeId && (!episodeSettings.data || episodeSettings.isError));
    const pickerState = useRef({ options, inputDisabled, picker });
    pickerState.current = { options, inputDisabled, picker };
    const catalog = useDramaModelCatalog();
    const current = () => mounted.current && (useUserStore.getState().user?.id || "") === userId;
    useEffect(() => {
        mounted.current = true;
        try {
            readCastImageOptions(cast.imageOptionsJson);
        } catch {
            setLocalCorrupt(true);
        }
        return () => {
            mounted.current = false;
            const pendingUpload = uploadController.current;
            if (pendingUpload) {
                uploadController.current = null;
                pendingUpload.abort();
                uploadPendingChange.current?.(false);
            }
        };
    }, []);
    const dirty = initial.current !== JSON.stringify(options);
    useEffect(() => {
        onDirtyChange?.(dirty || saving);
        return () => onDirtyChange?.(false);
    }, [dirty, saving, onDirtyChange]);
    const settings = episodeId ? episodeSettings.data?.settings : summary.data?.production.settings;
    const configurationScope = episodeId ? "本集" : "作品";
    const { effectiveModel, inheritedRatio, inheritedResolution, defaultResolution, ratios, resolutions } = resolveCastImageSpecifications(cast.kind, options, settings, catalog.data?.options.image);
    const configurationStatus = summary.isError || episodeSettings.isError ? "配置读取失败" : "正在读取…";
    const defaultRatioLabel = inheritedRatio || (settings ? "未配置画幅" : configurationStatus);
    const defaultResolutionLabel = defaultResolution?.toUpperCase() || (!settings ? configurationStatus : catalog.isError ? "模型读取失败" : catalog.isPending ? "正在读取…" : "未提供分辨率");
    const ratioLabel = options.ratio || defaultRatioLabel;
    const resolutionLabel = options.resolution?.toUpperCase() || defaultResolutionLabel;
    const referenceCount = options.subjectReferenceIds.length + options.styleReferenceIds.length;
    const referenceActionsDisabled = disabled || saving || Boolean(uploadingGroup) || referenceCount >= 8;
    const addReference = (id: string, group: ReferenceGroup) => {
        const latest = pickerState.current;
        if (!current() || latest.inputDisabled) throw new Error("当前状态已变化，请重新选择");
        const references = [...latest.options.subjectReferenceIds, ...latest.options.styleReferenceIds];
        if (references.includes(id)) throw new Error("这张图已在参考组中");
        if (references.length >= 8) throw new Error("参考图片最多 8 张");
        const key = group === "subject" ? "subjectReferenceIds" : "styleReferenceIds";
        setOptions((current) => ({ ...current, [key]: [...current[key], id] }));
    };
    const uploadReference = async (file: File, group: ReferenceGroup) => {
        if (!current() || disabled || savingRef.current || uploadController.current || referenceCount >= 8) return;
        setUploadError(undefined);
        const controller = new AbortController();
        let signal = controller.signal;
        try {
            if (file.size === 0) throw new Error("图片文件为空，请重新选择");
            if (file.type && (!file.type.startsWith("image/") || file.type === "image/svg+xml")) throw new Error("请选择图片文件");
            const session = captureUserSession();
            if (session.userId !== userId) throw new Error("账号已切换，请重新选择图片");
            signal = AbortSignal.any([session.signal, controller.signal]);
            uploadController.current = controller;
            setUploadingGroup(group);
            uploadPendingChange.current?.(true);
            const resource = await uploadResourceFile(file, "image", { fileName: file.name, expectedUserId: session.scope, signal });
            if (signal.aborted) return;
            assertCurrentUserSession(session);
            // 浏览器可能没有 MIME 提示，资源接口按文件内容识别类型。
            if (resource.status !== "ready" || resource.kind !== "image") {
                throw new Error("上传的文件不是有效图片，请重新选择");
            }
            if (current()) addReference(resource.id, group);
        } catch (reason) {
            if (current() && !signal.aborted) setUploadError({ group, message: reason instanceof Error ? reason.message : "上传参考图失败" });
        } finally {
            if (uploadController.current === controller) {
                uploadController.current = null;
                setUploadingGroup(undefined);
                uploadPendingChange.current?.(false);
            }
        }
    };
    const save = async () => {
        if (disabled || savingRef.current || !current() || !dirty || corrupt || !summary.data || typeof cast.revision !== "number") return;
        savingRef.current = true;
        setSaving(true);
        try {
            const result = await updateDramaCastImageOptions(projectId, cast.id, summary.data.production.revision, castRevision.current!, options, episodeId);
            if (!current()) return;
            castRevision.current = result.cast.revision;
            initial.current = JSON.stringify(options);
            setError("");
            onDirtyChange?.(false);
            onChanged();
            await summary.refetch();
        } catch (error) {
            if (current()) setError(error instanceof Error ? error.message : "图片配置自动保存失败");
        } finally {
            savingRef.current = false;
            if (current()) setSaving(false);
        }
    };
    const optionsKey = JSON.stringify(options);
    useEffect(() => {
        if (value || disabled || saving || !dirty || corrupt || !summary.data || attempted.current === optionsKey) return;
        const timer = setTimeout(() => {
            attempted.current = optionsKey;
            setError("");
            void save();
        }, 350);
        return () => clearTimeout(timer);
    }, [value, disabled, saving, dirty, corrupt, summary.data, optionsKey]);
    return (
        <section className="drama-cast-image-options" aria-label="图片生成配置">
            <span className="sr-only" role="status">
                {uploadingGroup ? `正在上传${referenceGroupLabels[uploadingGroup]}参考图` : ""}
            </span>
            <div className="drama-cast-image-options-body">
                {episodeId && !episodeSettings.data ? <p role={episodeSettings.isError ? "alert" : "status"}>{episodeSettings.isError ? "本集图片配置读取失败，请重新进入" : "正在读取本集图片配置…"}</p> : null}
                {corrupt ? (
                    <p role="alert">
                        原图片配置无法读取。
                        <Button
                            size="small"
                            disabled={disabled || saving}
                            onClick={() => {
                                setCorrupt(false);
                                initial.current = "invalid";
                            }}
                        >
                            重新配置
                        </Button>
                    </p>
                ) : null}
                <Field label="本资产图片模型" hint={`未单独指定时使用该类资产的${configurationScope}配置`}>
                    <fieldset disabled={disabled || saving}>
                        <DramaModelPicker
                            capability="image"
                            showPrice={false}
                            value={effectiveModel}
                            onChange={(model) => {
                                if (!disabled && !savingRef.current) setOptions((current) => ({ ...current, model, ratio: "", resolution: "" }));
                            }}
                        />
                    </fieldset>
                    <Button size="small" disabled={disabled || saving || !dramaChoiceKey(options.model)} onClick={() => setOptions((current) => ({ ...current, model: {}, ratio: "", resolution: "" }))}>
                        使用{configurationScope}模型
                    </Button>
                </Field>
                <div className="drama-cast-image-options-grid">
                    <Field label="图片画幅">
                        <Select
                            aria-label="资产图片画幅"
                            disabled={disabled || saving}
                            value={options.ratio}
                            labelRender={() => ratioLabel}
                            options={[{ value: "", label: inheritedRatio ? `${inheritedRatio}（${cast.kind === "character" ? `${configurationScope}配置` : "默认画幅"}）` : defaultRatioLabel }, ...ratios.map((value) => ({ value, label: value }))]}
                            onChange={(ratio) => setOptions((current) => ({ ...current, ratio }))}
                        />
                    </Field>
                    <Field label="分辨率">
                        <Select
                            aria-label="资产图片分辨率"
                            disabled={disabled || saving}
                            value={options.resolution}
                            labelRender={() => resolutionLabel}
                            options={[
                                { value: "", label: defaultResolution ? `${defaultResolution.toUpperCase()}（${inheritedResolution ? `${configurationScope}配置` : "模型默认"}）` : defaultResolutionLabel },
                                ...resolutions.map((value) => ({ value, label: value.toUpperCase() })),
                            ]}
                            onChange={(resolution) => setOptions((current) => ({ ...current, resolution }))}
                        />
                    </Field>
                </div>
                {(["subject", "style"] as const).map((group) => {
                    const key = group === "subject" ? "subjectReferenceIds" : "styleReferenceIds";
                    const label = referenceGroupLabels[group];
                    return (
                        <Field key={group} label={`${label}参考`} hint={group === "subject" ? "参考身份、外形与结构；造型仍会先引用角色本体图" : "仅参考画风、材质、光照与色彩"}>
                            <div className="drama-cast-image-reference-row">
                                {options[key].map((id, index) => (
                                    <div key={id} className="drama-cast-image-reference">
                                        <MediaThumb resourceId={id} alt={`${label}参考 ${index + 1}`} />
                                        <Button
                                            type="text"
                                            size="small"
                                            icon={<X className="size-3" />}
                                            aria-label={`移除${label}参考 ${index + 1}`}
                                            disabled={disabled || saving}
                                            onClick={() => setOptions((current) => ({ ...current, [key]: current[key].filter((value) => value !== id) }))}
                                        />
                                    </div>
                                ))}
                                <Button size="small" icon={<Plus className="size-3" />} disabled={referenceActionsDisabled} onClick={() => setPicker(group)}>
                                    从资产库添加
                                </Button>
                                <input
                                    ref={fileInputs[group]}
                                    type="file"
                                    accept="image/*"
                                    hidden
                                    onChange={(event) => {
                                        const file = event.currentTarget.files?.[0];
                                        event.currentTarget.value = "";
                                        if (file) void uploadReference(file, group);
                                    }}
                                />
                                <Button size="small" icon={<Upload className="size-3" />} aria-label={`本地上传${label}参考图`} loading={uploadingGroup === group} disabled={referenceActionsDisabled} onClick={() => fileInputs[group].current?.click()}>
                                    本地上传
                                </Button>
                            </div>
                            {uploadError?.group === group ? <p role="alert">{uploadError.message}</p> : null}
                        </Field>
                    );
                })}
                {summary.isError ? (
                    <p role="alert">
                        无法读取当前配置。
                        <Button size="small" onClick={() => void summary.refetch()}>
                            重试
                        </Button>
                    </p>
                ) : null}
                <p>修改后自动生效，已有图片保留。主体与风格参考合计最多 8 张，实际数量以模型能力为准。</p>
                {!value && saving ? <p role="status">正在自动保存图片配置…</p> : null}
                {!value && error ? <p role="alert">自动保存失败：{error}。修改仍保留，调整配置后会再次保存。</p> : null}
            </div>
            {picker ? (
                <CastLibraryPicker
                    open
                    projectId={projectId}
                    cast={cast}
                    referenceGroup={referenceGroupLabels[picker]}
                    onClose={() => setPicker(undefined)}
                    onPick={async (id) => {
                        if (pickerState.current.picker !== picker) throw new Error("当前状态已变化，请重新选择");
                        addReference(id, picker);
                    }}
                />
            ) : null}
        </section>
    );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
    return (
        <div className="drama-field">
            <div className="drama-field-label">
                <span>{label}</span>
                {hint ? <small>{hint}</small> : null}
            </div>
            {children}
        </div>
    );
}
