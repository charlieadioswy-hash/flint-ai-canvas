import { useEffect, useRef, useState, type ReactNode, type SetStateAction } from "react";
import { App, Button, Input, Switch } from "antd";
import { RefreshCw } from "lucide-react";

import { dramaStyleTagsForType, filterDramaStylePresets, findDramaStyle, type DramaStyleTag } from "@/lib/drama/drama-styles";
import { rebuildDramaCastImagePrompt, type DramaCast, type DramaCastImageOptions, type DramaSettings } from "@/services/api/drama";
import { castImageFieldsFrom, castStyleTextChanged, inheritedStyle, inheritedCastImageFields, mergeCastImageEdit, type CastImageFieldsValue, type StyleOptions } from "./cast-image-edit";
import { castImageOptionsDraft, type CastImageOptionsDraft } from "./cast-image-options";
import { useDramaOperationScope } from "./use-drama-operation-scope";

export type { CastImageFieldsValue } from "./cast-image-edit";

export function useCastImageDraft(initial?: DramaCast) {
    const [draft, setImageDraft] = useState<{ imageFields: CastImageFieldsValue; imageOptions: CastImageOptionsDraft }>(() => ({ imageFields: castImageFieldsFrom(initial), imageOptions: castImageOptionsDraft(initial?.imageOptionsJson) }));
    const changeImageFields = (patch: CastImageFieldsValue, style?: StyleOptions) => {
        setImageDraft(({ imageFields, imageOptions }) => ({
            imageFields: { ...imageFields, ...patch },
            imageOptions: style ? { ...imageOptions, options: { ...imageOptions.options, ...style } } : imageOptions,
        }));
    };
    const setImageOptions = (update: SetStateAction<CastImageOptionsDraft>) => {
        setImageDraft((current) => ({ ...current, imageOptions: typeof update === "function" ? update(current.imageOptions) : update }));
    };
    // 开关会同时搬移提示词和参考图，用同一个在途快照区分开关和真正的编辑。
    const rebaseImageDraft = (submitted: CastImageFieldsValue, submittedOptions: DramaCastImageOptions, saved: CastImageFieldsValue, savedOptions: CastImageOptionsDraft) => {
        setImageDraft(({ imageFields, imageOptions }) => {
            if (imageOptions.options === submittedOptions && !castStyleTextChanged(submitted, imageFields)) {
                return { imageFields: castImageFieldsFrom(saved), imageOptions: savedOptions };
            }
            const edit = mergeCastImageEdit(submittedOptions, imageOptions.options, savedOptions.options, { previous: submitted, value: imageFields, current: saved, rebase: true });
            return { imageFields: edit.styleFields ?? imageFields, imageOptions: { options: edit.imageOptions, corrupt: savedOptions.corrupt || imageOptions.corrupt } };
        });
    };
    return { ...draft, setImageDraft, changeImageFields, setImageOptions, rebaseImageDraft };
}

export function CastImageFields({
    projectId,
    episodeId,
    castId,
    dramaType,
    appearance,
    value,
    options,
    children,
    onChange,
    disabled = false,
}: {
    projectId: string;
    episodeId?: string;
    castId?: string;
    dramaType?: DramaSettings["dramaType"];
    appearance: string;
    value: CastImageFieldsValue;
    options?: StyleOptions;
    children?: ReactNode;
    onChange: (patch: CastImageFieldsValue, style?: StyleOptions) => void;
    disabled?: boolean;
}) {
    const { message, modal } = App.useApp();
    const operation = useDramaOperationScope(projectId);
    const [building, setBuilding] = useState(false);
    const [tag, setTag] = useState<"all" | DramaStyleTag>("all");
    const buildingRef = useRef(false);
    const confirmation = useRef<{ destroy: () => void } | undefined>(undefined);
    useEffect(() => () => confirmation.current?.destroy(), []);
    const snapshot = JSON.stringify({ projectId, episodeId, castId, appearance, ...value });
    const latest = useRef(snapshot);
    latest.current = snapshot;
    // 老设定允许只填写提示词或参考图。清空最后一项时仍保留编辑入口。
    const active = Boolean(castStyleTextChanged(inheritedCastImageFields, value) || options?.styleReferenceIds.length);
    const [editingStyle, setEditingStyle] = useState<"empty" | "edited" | undefined>(active ? "edited" : undefined);
    useEffect(() => {
        if (active || options?.styleDraft) setEditingStyle(active ? "edited" : undefined);
    }, [active, options?.styleDraft]);
    const ownStyle = active || Boolean(editingStyle);
    const toggleStyle = (checked: boolean) => {
        setEditingStyle(checked ? "empty" : undefined);
        if (!checked) {
            // 曾经有内容时，空草稿也要表达删除最后一项的操作。
            if (!active && editingStyle !== "edited") return;
            const styleDraft = { ...inheritedCastImageFields, ...value, styleReferenceIds: options?.styleReferenceIds ?? [] };
            onChange(inheritedCastImageFields, { styleDraft, styleReferenceIds: [] });
            return;
        }
        const saved = options?.styleDraft;
        if (!saved) return;
        const { styleReferenceIds, ...fields } = saved;
        onChange(fields, { styleDraft: undefined, styleReferenceIds });
    };
    const tags = dramaStyleTagsForType(dramaType);
    const activeTag = tags.some((item) => item.key === tag) ? tag : "all";
    const presets = filterDramaStylePresets(dramaType, activeTag);
    const selectedStyleId = value.imageStyleId || (value.imageStyleName || value.imageStylePrompt ? "__custom__" : "");
    const selectedPresetVisible = presets.some((style) => style.id === selectedStyleId);
    const chooseStyle = (id: string) => {
        if (!id) return onChange(inheritedStyle);
        const style = findDramaStyle(id);
        if (style) onChange({ imageStyleId: style.id, imageStyleName: style.name, imageStylePrompt: style.prompt });
    };
    const rebuild = async (ticket: ReturnType<typeof operation.capture>, accepted: string) => {
        if (!castId || !operation.isCurrent(ticket) || latest.current !== accepted) return;
        try {
            const result = await rebuildDramaCastImagePrompt(projectId, castId, {
                appearance,
                imageStyleId: value.imageStyleId || "",
                imageStyleName: value.imageStyleName || "",
                imageStylePrompt: value.imageStylePrompt || "",
                ...(episodeId ? { episodeId } : {}),
            });
            if (!operation.isCurrent(ticket)) return;
            if (latest.current === accepted) {
                onChange({ imagePrompt: result.imagePrompt });
                message.success("提示词已重新编排");
            } else message.info("设定已变化，请按最新内容重新编排提示词");
        } catch (error) {
            if (operation.isCurrent(ticket)) message.error(error instanceof Error ? error.message : "编排提示词失败");
        } finally {
            buildingRef.current = false;
            if (operation.isCurrent(ticket)) setBuilding(false);
        }
    };
    const requestRebuild = () => {
        if (!castId || disabled || buildingRef.current || !appearance.trim()) return;
        const ticket = operation.capture();
        const accepted = snapshot;
        buildingRef.current = true;
        setBuilding(true);
        if (!value.imagePrompt?.trim()) return void rebuild(ticket, accepted);
        confirmation.current = modal.confirm({
            title: "重新编排会替换当前提示词",
            content: "确认后重新编排并替换当前提示词，不会生成图片。",
            okText: "确认替换",
            cancelText: "取消",
            centered: true,
            onOk: async () => {
                confirmation.current = undefined;
                if (operation.isCurrent(ticket) && latest.current === accepted) await rebuild(ticket, accepted);
                else {
                    buildingRef.current = false;
                    if (operation.isCurrent(ticket)) {
                        setBuilding(false);
                        message.info("设定已变化，请按最新内容重新编排提示词");
                    }
                }
            },
            onCancel: () => {
                confirmation.current = undefined;
                buildingRef.current = false;
                if (operation.isCurrent(ticket)) setBuilding(false);
            },
        });
    };
    return (
        <div className="drama-cast-image-fields">
            <label className="drama-switch-label">
                <Switch size="small" aria-label="为此设定单独设置风格" checked={ownStyle} disabled={disabled || building} onChange={toggleStyle} />
                为此设定单独设置风格
            </label>
            {ownStyle ? (
                <>
                    <label className="drama-field">
                        <span className="drama-field-label">题材筛选</span>
                        <select aria-label="题材筛选" value={activeTag} disabled={disabled || building} onChange={(event) => setTag(event.target.value as "all" | DramaStyleTag)}>
                            {tags.map(({ key, label }) => (
                                <option key={key} value={key}>
                                    {label}
                                </option>
                            ))}
                        </select>
                    </label>
                    <label className="drama-field">
                        <span className="drama-field-label">参考图风格</span>
                        <select aria-label="参考图风格" value={selectedStyleId} disabled={disabled || building} onChange={(event) => chooseStyle(event.target.value)}>
                            <option value="">沿用{episodeId ? "本集" : "作品"}风格</option>
                            {selectedStyleId && !selectedPresetVisible ? (
                                <option value={selectedStyleId} disabled>
                                    {value.imageStyleName || findDramaStyle(selectedStyleId)?.name || "自定义风格"}
                                </option>
                            ) : null}
                            {presets.map((style) => (
                                <option key={style.id} value={style.id}>
                                    {style.name}
                                </option>
                            ))}
                        </select>
                    </label>
                    {children}
                    <div className="drama-field-label">
                        <span>参考图生成提示词</span>
                        {castId ? (
                            <Button size="small" type="text" icon={<RefreshCw className="size-3.5" />} loading={building} disabled={disabled || !appearance.trim()} onClick={requestRebuild}>
                                重新编排提示词
                            </Button>
                        ) : null}
                    </div>
                    <Input.TextArea
                        aria-label="参考图生成提示词"
                        value={value.imagePrompt || ""}
                        maxLength={12000}
                        autoSize={{ minRows: 3, maxRows: 8 }}
                        disabled={disabled || building}
                        placeholder={`留空使用${episodeId ? "本集" : "作品"}模板；也可填写自己的生图要求`}
                        onChange={(event) => onChange({ imagePrompt: event.target.value })}
                    />
                    <small className="drama-editor-note">留空使用{episodeId ? "本集" : "作品"}模板；切换模板或风格后可重新编排，已有人工提示词不会自动修改。点击生成才开始生图。</small>
                </>
            ) : (
                <small className="drama-editor-note">
                    沿用{episodeId ? "本集" : "作品"}风格和模板。开启后可单独选风格{children ? "、添加风格参考" : ""}或填写提示词。
                </small>
            )}
        </div>
    );
}
