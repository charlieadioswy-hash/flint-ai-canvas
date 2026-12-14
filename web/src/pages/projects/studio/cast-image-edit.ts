import { dramaChoiceKey } from "@/lib/drama/model-choice";
import type { DramaCastImageOptions, DramaCastImageStyle } from "@/services/api/drama";

export type CastImageFieldsValue = DramaCastImageStyle & { imagePrompt?: string };
export const inheritedStyle = { imageStyleId: "", imageStyleName: "", imageStylePrompt: "" };
export const inheritedCastImageFields = { imagePrompt: "", ...inheritedStyle };
export type StyleOptions = Pick<DramaCastImageOptions, "styleReferenceIds" | "styleDraft">;

export function castImageFieldsFrom(value?: CastImageFieldsValue) {
    return { imagePrompt: value?.imagePrompt || "", imageStyleId: value?.imageStyleId || "", imageStyleName: value?.imageStyleName || "", imageStylePrompt: value?.imageStylePrompt || "" };
}

export function castStyleTextChanged(previous: CastImageFieldsValue, draft: CastImageFieldsValue) {
    return (Object.keys(inheritedCastImageFields) as Array<keyof CastImageFieldsValue>).some((key) => (previous[key] || "") !== (draft[key] || ""));
}

// 采用反推提示词只更新生效字段，旧草稿仍可与新提示词同时存在。
export function suspendedCastStyle(fields: CastImageFieldsValue, options: StyleOptions) {
    return options.styleReferenceIds.length || castStyleTextChanged(inheritedCastImageFields, fields) ? undefined : options.styleDraft;
}

function mergeReferences(previous: string[], draft: string[], current: string[]) {
    if (current.length === previous.length && current.every((id, index) => id === previous[index])) return [...draft];
    const before = new Set(previous);
    const edited = new Set(draft);
    const retained = current.filter((id) => !before.has(id) || edited.has(id));
    const shared = new Set(retained.filter((id) => before.has(id)));
    const draftOrder = draft.filter((id) => shared.has(id));
    const previousOrder = previous.filter((id) => shared.has(id));
    if (draftOrder.some((id, index) => id !== previousOrder[index])) {
        // Preserve new remote entries in place while moving references reordered locally.
        let index = 0;
        for (let i = 0; i < retained.length; i++) {
            if (shared.has(retained[i])) retained[i] = draftOrder[index++];
        }
    }
    const added = draft.filter((id) => !before.has(id));
    return [...new Set([...retained, ...added])];
}

type CastStyleEdit = { previous: CastImageFieldsValue; value: CastImageFieldsValue; current: CastImageFieldsValue; rebase?: boolean };

function mergeStyleText(before: CastImageFieldsValue, local: CastImageFieldsValue, latest: CastImageFieldsValue) {
    const merged = { ...inheritedCastImageFields };
    for (const key of Object.keys(merged) as Array<keyof CastImageFieldsValue>) {
        merged[key] = ((local[key] || "") === (before[key] || "") ? latest[key] : local[key]) || "";
    }
    return merged;
}

function mergeCastStyleOptions(
    previous: DramaCastImageOptions,
    draft: DramaCastImageOptions,
    current: DramaCastImageOptions,
    fields?: CastStyleEdit,
): Pick<DramaCastImageOptions, "styleReferenceIds" | "styleDraft"> & { styleFields?: CastImageFieldsValue } {
    const beforeDraft = fields ? suspendedCastStyle(fields.previous, previous) : previous.styleDraft;
    const localDraft = fields ? suspendedCastStyle(fields.value, draft) : draft.styleDraft;
    const remoteDraft = fields ? suspendedCastStyle(fields.current, current) : current.styleDraft;
    const draftChanged = JSON.stringify(previous.styleDraft) !== JSON.stringify(draft.styleDraft);
    const reopening = beforeDraft && !draft.styleDraft;
    let targetDraft = localDraft && (!beforeDraft || draftChanged) ? localDraft : undefined;
    if (fields && remoteDraft && !localDraft && !reopening && (castStyleTextChanged(fields.previous, fields.value) || JSON.stringify(previous.styleReferenceIds) !== JSON.stringify(draft.styleReferenceIds))) {
        if (!fields.rebase) throw new Error("其他页面已关闭独立风格。关闭本页的独立风格开关，可将本页修改保存为草稿");
        // 回执已确认另一页关闭了风格。把等待期间的增删合入该草稿，保持关闭。
        targetDraft = remoteDraft;
    }
    if (reopening || targetDraft) {
        // 开关只改变存放位置。先把本地实际编辑的内容合到最新风格，再写入生效字段或草稿。
        const styleReferenceIds = mergeReferences((beforeDraft ?? previous).styleReferenceIds, (localDraft ?? draft).styleReferenceIds, (remoteDraft ?? current).styleReferenceIds);
        const merged = fields ? mergeStyleText(beforeDraft ?? fields.previous, localDraft ?? fields.value, remoteDraft ?? fields.current) : undefined;
        if (targetDraft) return { styleReferenceIds: [], styleDraft: { ...(merged ?? targetDraft), styleReferenceIds }, styleFields: inheritedCastImageFields };
        return { styleReferenceIds, styleFields: merged };
    }
    const styleDraft = draftChanged ? draft.styleDraft : current.styleDraft;
    const styleFields = fields?.rebase ? mergeStyleText(fields.previous, fields.value, fields.current) : undefined;
    return { styleReferenceIds: mergeReferences(previous.styleReferenceIds, draft.styleReferenceIds, current.styleReferenceIds), ...(styleDraft ? { styleDraft } : {}), styleFields };
}

export function mergeCastImageEdit(previous: DramaCastImageOptions, draft: DramaCastImageOptions, current: DramaCastImageOptions, fields?: CastStyleEdit) {
    const modelChanged = dramaChoiceKey(previous.model) !== dramaChoiceKey(draft.model);
    const { styleFields, ...styleOptions } = mergeCastStyleOptions(previous, draft, current, fields);
    const imageOptions: DramaCastImageOptions = {
        model: modelChanged ? draft.model : current.model,
        ratio: modelChanged || draft.ratio !== previous.ratio ? draft.ratio : current.ratio,
        resolution: modelChanged || draft.resolution !== previous.resolution ? draft.resolution : current.resolution,
        subjectReferenceIds: mergeReferences(previous.subjectReferenceIds, draft.subjectReferenceIds, current.subjectReferenceIds),
        ...styleOptions,
    };
    return { imageOptions, styleFields };
}

export function mergeCastImageOptions(previous: DramaCastImageOptions, draft: DramaCastImageOptions, current: DramaCastImageOptions): DramaCastImageOptions {
    return mergeCastImageEdit(previous, draft, current).imageOptions;
}
