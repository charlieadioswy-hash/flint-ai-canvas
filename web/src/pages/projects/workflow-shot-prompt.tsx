import { useMemo, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { Tooltip } from "antd";
import { AtSign } from "lucide-react";

import { CanvasResourceMentionTextarea, type CanvasResourceMentionTextareaActions } from "@/components/canvas/canvas-resource-mention-textarea";
import type { CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { listDramaCast, type DramaCast, type DramaShot } from "@/services/api/drama";
import type { DramaShotMediaConfig } from "@/services/api/drama-shot-media";

import { parseList } from "./drama-shared";
import { shotImageMentionIds, shotImageMentionToken } from "./workflow-shot-reference-bindings";

const KIND_LABEL = { character: "角色", scene: "场景", prop: "道具" };
const castLabel = (cast: DramaCast) => `${cast.name}${cast.lookName ? ` · ${cast.lookName}` : ""}`;

type PromptImage = { id: string; subjectId?: string; name?: string };

function buildShotImagePromptReferences(casts: DramaCast[], images: PromptImage[], prompt: string): CanvasResourceReference[] {
    const castsById = new Map(casts.map((cast) => [cast.id, cast]));
    const castByImage = new Map<string, DramaCast | undefined>();
    for (const cast of casts) {
        const id = cast.imageResourceId;
        if (id) castByImage.set(id, castByImage.has(id) ? undefined : cast);
    }
    const inlineLabelCounts = new Map<string, number>();
    const promptImages = images.map(({ id, subjectId, name }, index) => {
        const cast = subjectId ? castsById.get(subjectId) : castByImage.get(id);
        const label = `参考图${index + 1}`;
        const inlineLabel = cast ? castLabel(cast) : undefined;
        const displayLabel = inlineLabel ?? label;
        inlineLabelCounts.set(displayLabel, (inlineLabelCounts.get(displayLabel) ?? 0) + 1);
        const aliases = new Set([label]);
        const contextualAliases: NonNullable<CanvasResourceReference["contextualAliases"]> = [];
        const reference: CanvasResourceReference = {
            id: `shot-ref:${id}`,
            nodeId: "",
            kind: "image",
            label,
            displayLabel: label,
            title: name || cast?.name || label,
            inlineLabel,
            storageKey: `resource:${id}`,
            mentionToken: shotImageMentionToken(id),
            active: true,
        };
        const names = cast ? [cast.name, castLabel(cast), castLabel(cast).replace(" · ", "·"), ...parseList(cast.aliasesJson)].filter(Boolean).sort((a, b) => b.length - a.length) : [];
        return { id, names, reference, aliases, contextualAliases };
    });
    const byId = new Map(promptImages.map((image) => [image.id, image]));
    for (const match of prompt.matchAll(/@\[shot-image:([^\]\s]+)\]|@?参考图[ \t]*(\d+)/g)) {
        const image = match[1] ? byId.get(match[1]) : promptImages[Number(match[2]) - 1];
        if (!image?.names.length) continue;
        const token = match[0];
        if (match[2]) image.aliases.add(token);
        // Keep the name and punctuation editable. The image slot supplies the single named chip.
        const before = prompt.slice(0, match.index);
        const opener = before.match(/[ \t]*([（(])[ \t]*$/);
        if (!opener) continue;
        const closer = prompt.slice(match.index + token.length).match(/^[ \t]*([）)])/);
        if (!closer || (opener[1] === "（" ? "）" : ")") !== closer[1]) continue;
        const text = before.slice(0, -opener[0].length);
        const name = image.names.find((candidate) => text.endsWith(candidate));
        if (name) image.contextualAliases.push({ prefix: name + opener[0], token, suffix: closer[0] });
    }
    return promptImages.map(({ reference, aliases, contextualAliases }) => {
        const { inlineLabel, label, title } = reference;
        const ambiguous = inlineLabel !== undefined && (inlineLabelCounts.get(inlineLabel) ?? 0) > 1;
        return {
            ...reference,
            inlineLabel: ambiguous ? `${inlineLabel} · ${label}` : inlineLabel,
            title: ambiguous ? `${title}（${label}）` : title,
            textAliases: [...aliases],
            contextualAliases,
        };
    });
}

export function buildShotAssetPromptReferences(shots: DramaShot[], casts: DramaCast[], images: PromptImage[], extraAssetIds: Array<string | undefined> = []): (CanvasResourceReference & { castId: string })[] {
    const shotAssets = shots.map((shot) => ({ index: shot.segmentIndex, characters: parseList(shot.castIdsJson), looks: parseList(shot.lookCastIdsJson), scene: shot.sceneCastId, props: parseList(shot.propIdsJson) }));
    const ids = new Set([...shotAssets.flatMap(({ characters, looks, scene, props }) => [scene, ...characters, ...looks, ...props]), ...extraAssetIds]);
    const attached = new Set(images.filter(({ subjectId }) => !subjectId).map(({ id }) => id));
    const subjectImages = new Map<string, string>();
    for (const { id, subjectId } of images) {
        if (subjectId && !subjectImages.has(subjectId)) subjectImages.set(subjectId, id);
    }
    const linked = casts.filter((cast) => ids.has(cast.id) || subjectImages.has(cast.id) || (cast.imageResourceId && attached.has(cast.imageResourceId)));
    const lookParents = new Set(linked.filter((cast) => cast.parentId && (ids.has(cast.id) || subjectImages.has(cast.id))).map((cast) => cast.parentId));
    const standaloneCharacters = new Set<string>();
    if (shots.length > 1) {
        // A look replaces its parent within a segment. A neighboring segment may still use the base character.
        const parentByLook = new Map(linked.map((cast) => [cast.id, cast.parentId]));
        const looksBySegment = new Map<number, Set<string>>();
        for (const { index, looks } of shotAssets) {
            const parents = looksBySegment.get(index) ?? new Set<string>();
            for (const id of looks) {
                const parent = parentByLook.get(id);
                if (parent) parents.add(parent);
            }
            looksBySegment.set(index, parents);
        }
        for (const { index, characters } of shotAssets) {
            for (const id of characters) if (!looksBySegment.get(index)?.has(id)) standaloneCharacters.add(id);
        }
    }
    const subjects = linked.filter((cast) => !lookParents.has(cast.id) || (shots.length > 1 && (standaloneCharacters.has(cast.id) || subjectImages.has(cast.id) || attached.has(cast.imageResourceId || ""))));
    const subjectIds = new Set(subjects.map((cast) => cast.id));
    const aliases = new Map<string, Set<string>>();
    const captions = new Map<string, number>();
    for (const cast of subjects) {
        const caption = castLabel(cast);
        captions.set(caption, (captions.get(caption) || 0) + 1);
        const compactCaption = cast.lookName ? `${cast.name}·${cast.lookName}` : caption;
        for (const raw of [cast.name, caption, compactCaption, ...parseList(cast.aliasesJson)]) {
            const name = raw.trim();
            if (cast.parentId && subjectIds.has(cast.parentId) && name === cast.name.trim()) continue;
            if (Array.from(name).length < 2) continue;
            if (!aliases.has(name)) aliases.set(name, new Set());
            aliases.get(name)!.add(cast.id);
        }
    }
    const ordinals = new Map<string, number>();
    return subjects.map((cast) => {
        const caption = castLabel(cast);
        const ordinal = (ordinals.get(caption) || 0) + 1;
        ordinals.set(caption, ordinal);
        const label = captions.get(caption)! > 1 || (aliases.get(caption)?.size || 0) > 1 ? `${caption}（${KIND_LABEL[cast.kind]} ${ordinal}）` : caption;
        const subjectImageId = subjectImages.get(cast.id);
        const imageId = subjectImageId || cast.imageResourceId;
        const status = !imageId ? "未生成图片" : subjectImageId || attached.has(imageId) ? "已附图" : "未附图，按文字设定";
        return {
            id: `shot-cast:${cast.id}`,
            castId: cast.id,
            nodeId: "",
            kind: cast.kind === "character" ? "character" : "image",
            label,
            displayLabel: label,
            title: `${label} · ${KIND_LABEL[cast.kind]}（${status}）`,
            text: [cast.appearance, cast.description].filter(Boolean).join("；"),
            storageKey: imageId ? `resource:${imageId}` : undefined,
            mentionToken: Array.from(caption).length < 2 || label !== caption ? `@${label}` : label,
            textAliases: [...aliases].filter(([, owners]) => owners.size === 1 && owners.has(cast.id)).map(([name]) => name),
            active: true,
        };
    });
}

/** 资产身份来自镜头关联；图片编号仅来自本次实际绑定，不为缺图资产分配图片编号。 */
export function buildShotPromptReferences(shot: DramaShot, casts: DramaCast[], config: DramaShotMediaConfig, kind: "image" | "video"): CanvasResourceReference[] {
    const frameMode = kind === "video" && config.operation === "image_to_video";
    const imageInfo = (id: string): PromptImage => ({ id, subjectId: config.referenceSubjects?.[id], name: config.referenceNames?.[id] });
    const images = frameMode
        ? [config.firstFrameResourceId, config.lastFrameResourceId].flatMap((id) => (id ? [imageInfo(id)] : []))
        : (config.referenceSlots?.flatMap(({ resourceId, assetId, previousResourceId, name }) => {
              if (!resourceId) return [];
              const image = imageInfo(resourceId);
              return [{ ...image, subjectId: assetId || image.subjectId, name: config.referenceNames?.[previousResourceId || resourceId] || name || image.name }];
          }) ?? config.referenceResourceIds.map(imageInfo));
    const attached = new Set(images.map((image) => image.id));
    const assetReferences = buildShotAssetPromptReferences([shot], casts, images, frameMode ? undefined : config.referenceSlots?.map((slot) => slot.assetId));
    const imageReferences: CanvasResourceReference[] = frameMode
        ? [
              { id: config.firstFrameResourceId, role: "first", label: "首帧" },
              { id: config.lastFrameResourceId, role: "last", label: "尾帧" },
          ]
              .filter((frame) => frame.id)
              .map((frame) => ({
                  id: `shot-frame:${frame.role}`,
                  nodeId: "",
                  kind: "image",
                  label: frame.label,
                  displayLabel: frame.label,
                  title: `${frame.label} · ${config.referenceNames?.[frame.id!] || "本镜图片"}`,
                  storageKey: `resource:${frame.id}`,
                  mentionToken: frame.label,
                  active: true,
              }))
        : buildShotImagePromptReferences(casts, images, config.prompt);
    const missingImages: CanvasResourceReference[] = shotImageMentionIds(config.prompt)
        .filter((id) => frameMode || !attached.has(id))
        .map((id) => ({
            id: `shot-ref:${id}`,
            nodeId: "",
            kind: "image",
            label: "已移除图片",
            displayLabel: "已移除图片",
            title: "引用的图片已移除，请重新选择图片或删除此引用",
            mentionToken: shotImageMentionToken(id),
            active: true,
            mentionMenuHidden: true,
        }));
    return [...assetReferences, ...imageReferences, ...missingImages];
}

export function useDramaShotReferenceCasts(projectId: string, userId: string) {
    return useQuery({
        queryKey: ["drama-shot-reference-cast", userId, projectId],
        queryFn: ({ signal }) => listDramaCast(projectId, signal),
        staleTime: 20_000,
        refetchInterval: (query) => (query.state.data?.cast.some((cast) => ["queued", "running"].includes(cast.imageStatus)) ? 3000 : false),
    });
}

export function WorkflowShotPromptEditor({
    projectId,
    userId,
    shot,
    kind,
    label = "提示词",
    config,
    disabled,
    onChange,
}: {
    projectId: string;
    userId: string;
    shot: DramaShot;
    kind: "image" | "video";
    label?: string;
    config: DramaShotMediaConfig;
    disabled: boolean;
    onChange: (patch: Partial<DramaShotMediaConfig>) => void;
}) {
    const actions = useRef<CanvasResourceMentionTextareaActions | null>(null);
    const casts = useDramaShotReferenceCasts(projectId, userId);
    const references = useMemo(() => buildShotPromptReferences(shot, casts.data?.cast || [], config, kind), [shot, casts.data, config, kind]);
    const missingImages = references.some((reference) => reference.mentionMenuHidden);
    return (
        <section className="drama-shot-media-prompt">
            <div className="drama-shot-prompt-heading">
                <span>{label}</span>
                <Tooltip title="在光标处引用本镜头的资产或参考图" placement="top">
                    <button
                        type="button"
                        aria-label="插入资产或参考图引用"
                        disabled={disabled || !references.some((reference) => !reference.mentionMenuHidden)}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => {
                            actions.current?.insertTextAtSelection("@");
                            actions.current?.focus();
                        }}
                    >
                        <AtSign aria-hidden /> 引用
                    </button>
                </Tooltip>
            </div>
            <CanvasResourceMentionTextarea
                actionsRef={actions}
                value={config.prompt}
                references={references}
                disabled={disabled}
                onChange={(prompt) => onChange({ prompt, promptSourceHash: "" })}
                sendOnEnter={false}
                includeAssetLibrary={false}
                mentionMenuLabels={{ connected: "本镜头资产与参考图", search: "搜索资产或参考图" }}
                containerClassName="drama-shot-prompt-field"
                className="drama-shot-prompt-input thin-scrollbar"
                style={{ color: "var(--foreground)" }}
                aria-label="镜头媒体提示词"
                placeholder={config.prompt ? "" : "输入提示词，输入 @ 引用本镜头的资产或参考图"}
            />
            {missingImages ? <small role="alert">提示词引用的图片已移除，请重新选择图片或删除对应引用。</small> : null}
        </section>
    );
}
