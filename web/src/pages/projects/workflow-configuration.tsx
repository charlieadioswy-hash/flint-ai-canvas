import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, ImageIcon, Maximize2, SlidersHorizontal, ChevronLeft, ChevronRight, ChevronDown, Search, Palette, X, Crosshair } from "lucide-react";
import { Button, Input } from "antd";
import { Select } from "@/components/ui/base/select";

import { AppModal } from "@/components/ui/product/app-modal";
import { canvasStylePresets, userStylePreset } from "@/components/canvas/canvas-style-picker-modal";
import { dramaChoiceKey, dramaResolutionAfterModelChange, dramaVideoRatioIssue, dramaVideoResolutionIssue } from "@/lib/drama/model-choice";
import { dramaStyleTagsForType, filterDramaStylePresets, type DramaStyleTag } from "@/lib/drama/drama-styles";
import { DRAMA_STYLE_PROMPT_MAX_LENGTH } from "@/lib/drama/style-limits";
import { episodeDurationLabel } from "@/lib/drama/storyboard";
import type { DramaSettings, DramaSummary } from "@/services/api/drama";
import { listStyleProfiles } from "@/services/api/style-profiles";

import { AssetSchemePicker, useAssetSchemes } from "./asset-scheme";
import { CharacterTemplatePicker } from "./character-template-picker";
import { DramaModelPicker, useDramaModelCatalog } from "./drama-model-picker";
import { dramaLibraryStyleInstructions, dramaPresetSettings, dramaTypeLabel, matchesLegacyLibraryStyle } from "./drama-style-selection";
import { DramaAssetImageModels, DramaTextSteps, VideoResolutionField } from "./step-settings";
import { EpisodeDurationInput, StoryboardRules } from "./storyboard-rules";
import { resolveWorkflowConfigurationStyle, workflowConfigurationSamples } from "./workflow-configuration-preview";
import "./workflow-configuration.css";

const LANGUAGES = ["中文普通话", "粤语", "英语", "日语"];
const RATIOS = [
    { value: "9:16", label: "竖屏 9:16" },
    { value: "16:9", label: "横屏 16:9" },
    { value: "1:1", label: "方形 1:1" },
];

export type WorkflowConfigurationHandle = { focusIssue: () => void };

export function WorkflowConfiguration({
    summary,
    settings,
    onChange,
    disabled,
    styleOnly = false,
    scope = "project",
    ref,
}: {
    summary: DramaSummary;
    settings: DramaSettings;
    onChange: (settings: DramaSettings) => void;
    disabled: boolean;
    styleOnly?: boolean;
    scope?: "project" | "episode";
    ref?: Ref<WorkflowConfigurationHandle>;
}) {
    const catalog = useDramaModelCatalog();
    const fixedShotCount = settings.storyboard?.shotCountMode === "fixed";
    const durationLabel = episodeDurationLabel(settings.storyboard?.shotCountMode);
    const schemes = useAssetSchemes();
    const [tag, setTag] = useState<"all" | DramaStyleTag>("all");
    const [chosenMode, setChosenMode] = useState<"preset" | "custom">();
    const custom = (chosenMode ?? settings.styleSelection?.mode) === "custom";
    const [previewImage, setPreviewImage] = useState<string>();
    const [unavailableImages, setUnavailableImages] = useState<Set<string>>(() => new Set());
    const [parametersOpen, setParametersOpen] = useState(false);
    const [advancedOpen, setAdvancedOpen] = useState(false);
    const ratioField = useRef<HTMLDivElement>(null);
    const resolutionField = useRef<HTMLDivElement>(null);
    const profiles = useQuery({ queryKey: ["style-profiles"], queryFn: listStyleProfiles });
    const style = resolveWorkflowConfigurationStyle(settings.stylePrompt, settings.styleSelection);
    const libraryStyle =
        [
            ...canvasStylePresets,
            ...(profiles.data?.profiles || []).flatMap((item) => {
                const found = userStylePreset(item);
                return found ? [found] : [];
            }),
        ].find((item) => item.title === settings.styleName && dramaLibraryStyleInstructions(item) === settings.stylePrompt) || canvasStylePresets.find((item) => matchesLegacyLibraryStyle(item, settings.styleName, settings.stylePrompt));
    const image = libraryStyle?.profile ? libraryStyle.profile.coverUrl : libraryStyle?.imageUrl;
    const directImages = [...new Set([image, ...(libraryStyle?.sampleImages || []), ...(libraryStyle?.profile?.assets.flatMap((asset) => asset.referenceUrls || []) || [])].filter((url): url is string => Boolean(url)))];
    const previewImages = directImages.length ? directImages.map((url) => ({ url, label: settings.styleName, illustrative: false })) : workflowConfigurationSamples(style);
    const imageFailed = (url: string) => setUnavailableImages((current) => new Set([...current, url]));
    const typeLabel = dramaTypeLabel(settings.dramaType);
    const tags = dramaStyleTagsForType(settings.dramaType);
    const activeTag = tags.some((item) => item.key === tag) ? tag : "all";
    const [query, setQuery] = useState("");
    const [selectedSample, setSelectedSample] = useState("");
    const [initialStyle] = useState(style?.id);
    const grid = useRef<HTMLDivElement>(null);
    const preview = useRef<HTMLDivElement>(null);
    const styleFields = useRef<HTMLFieldSetElement>(null);
    // 仅初次进入时置顶已保存的风格，点击新卡片不会打乱阅读位置。
    const availableStyles = filterDramaStylePresets(settings.dramaType, activeTag).filter((item) => `${item.name} ${item.description}`.toLowerCase().includes(query.trim().toLowerCase()));
    const initialIndex = availableStyles.findIndex((item) => item.id === initialStyle);
    if (initialIndex > 0) availableStyles.unshift(...availableStyles.splice(initialIndex, 1));
    const samples = previewImages.filter((item) => !unavailableImages.has(item.url));
    const sampleIndex = Math.max(
        0,
        samples.findIndex((item) => item.url === selectedSample),
    );
    const currentSample = samples[sampleIndex];
    const chooseSample = (url: string) => {
        setSelectedSample(url);
        if (previewImage) setPreviewImage(url);
    };
    const moveSample = (delta: number) => {
        if (samples.length) chooseSample(samples[(sampleIndex + delta + samples.length) % samples.length].url);
    };
    const clearFilter = () => {
        setTag("all");
        setQuery("");
    };
    const locateStyle = () => {
        clearFilter();
        setChosenMode(style ? "preset" : "custom");
        requestAnimationFrame(() => {
            const target = styleFields.current?.querySelector<HTMLElement>('.drama-workflow-style-options [aria-pressed="true"],textarea');
            target?.scrollIntoView?.({ block: "nearest" });
            target?.focus({ preventScroll: true });
        });
    };
    useEffect(() => {
        if (grid.current) grid.current.scrollTop = 0;
    }, [activeTag, query]);
    useEffect(() => {
        setSelectedSample("");
        setPreviewImage(undefined);
        if (preview.current) preview.current.scrollTop = 0;
    }, [settings.styleSelection?.mode, style?.id, libraryStyle?.id]);
    useEffect(() => {
        if (!previewImage) return;
        const onKey = (event: KeyboardEvent) => {
            if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                event.preventDefault();
                moveSample(event.key === "ArrowLeft" ? -1 : 1);
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    });
    const videoOption = catalog.data?.options.video.find((item) => dramaChoiceKey(item.choice) === dramaChoiceKey(settings.models.video));
    const imageChoice = dramaChoiceKey(settings.models.characterImage) ? settings.models.characterImage : settings.models.image;
    const imageOption = catalog.data?.options.image.find((item) => dramaChoiceKey(item.choice) === dramaChoiceKey(imageChoice));
    const ratioIssue = dramaVideoRatioIssue(videoOption, settings.aspectRatio);
    const resolutionIssue = dramaVideoResolutionIssue(videoOption, settings.videoResolution);

    useEffect(() => {
        clearFilter();
        setChosenMode(undefined);
    }, [settings.dramaType]);

    useEffect(() => {
        if (styleOnly) return;
        if (ratioIssue || resolutionIssue) setParametersOpen(true);
    }, [styleOnly, ratioIssue, resolutionIssue]);
    const locate = (field: typeof ratioField) => {
        setParametersOpen(true);
        window.requestAnimationFrame(() => {
            field.current?.scrollIntoView?.({ block: "center", behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
            field.current?.querySelector<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex="0"]')?.focus({ preventScroll: true });
        });
    };
    useImperativeHandle(ref, () => ({ focusIssue: () => locate(ratioIssue ? ratioField : resolutionField) }));

    const patch = (change: Partial<DramaSettings>) => {
        if (disabled) return;
        if (styleOnly) {
            onChange({
                ...settings,
                styleName: change.styleName ?? settings.styleName,
                stylePrompt: change.stylePrompt ?? settings.stylePrompt,
                styleSelection: change.styleSelection ?? settings.styleSelection,
                assets: change.assets ?? settings.assets,
                models: { ...settings.models, ...(change.models ? { image: change.models.image, characterImage: change.models.characterImage, sceneImage: change.models.sceneImage } : {}) },
            });
            return;
        }
        onChange({ ...settings, ...change, ...(scope === "project" ? { mediaMode: "manual" } : {}) });
    };

    const selectTemplate = (kind: "character" | "scene", value: string) => {
        const current = settings.assets;
        const next = kind === "character" ? schemes.data?.schemes.find((item) => item.mode === value) : schemes.data?.sceneSchemes?.find((item) => item.id === value);
        if (!next) return;
        const prompt = "characterPrompt" in next ? next.characterPrompt : next.prompt;
        patch({
            assets:
                kind === "character" && "mode" in next
                    ? { ...current, mode: next.mode, characterPrompt: prompt, characterRatio: next.ratio, sourceSkillId: undefined, sourceSkillName: undefined, sourcePath: undefined }
                    : { ...current, scenePrompt: prompt },
        });
    };

    const productionParameters = (
        <details className="drama-workflow-more" open={parametersOpen} onToggle={(event) => setParametersOpen(event.currentTarget.open)}>
            <summary>
                <SlidersHorizontal aria-hidden="true" /> 制作参数
                <ChevronDown className="wf-caret" />
            </summary>
            <fieldset disabled={disabled || styleOnly} inert={disabled || styleOnly}>
                <div ref={ratioField} className="drama-workflow-config-field">
                    <span>画幅</span>
                    <div className="drama-tabs" role="radiogroup" aria-label="画幅">
                        {RATIOS.map((ratio) => (
                            <button key={ratio.value} type="button" role="radio" className="drama-tab" aria-checked={settings.aspectRatio === ratio.value} disabled={disabled || styleOnly} onClick={() => patch({ aspectRatio: ratio.value })}>
                                {ratio.label}
                            </button>
                        ))}
                    </div>
                    {ratioIssue ? (
                        <small role="alert">
                            当前视频模型{ratioIssue}
                            <Button type="link" size="small" onClick={() => locate(ratioField)}>
                                去修改
                            </Button>
                        </small>
                    ) : null}
                </div>
                <div ref={resolutionField} className="drama-workflow-config-field">
                    <span>视频分辨率</span>
                    <VideoResolutionField option={videoOption} value={settings.videoResolution} onChange={(videoResolution) => patch({ videoResolution })} />
                    {resolutionIssue ? (
                        <small role="alert">
                            当前视频模型{resolutionIssue}
                            <Button type="link" size="small" onClick={() => locate(resolutionField)}>
                                去修改
                            </Button>
                        </small>
                    ) : null}
                </div>
                {scope === "project" || fixedShotCount ? (
                    <label>
                        <span>{durationLabel}</span>
                        <EpisodeDurationInput label={durationLabel} value={settings.episodeSeconds} onChange={(episodeSeconds) => patch({ episodeSeconds })} />
                    </label>
                ) : null}
                {(["text", "image", "video"] as const).map((capability) => (
                    <label key={capability}>
                        <span>{capability === "text" ? "文本模型" : capability === "image" ? "图片模型" : "视频模型"}</span>
                        <DramaModelPicker
                            capability={capability}
                            value={settings.models[capability]}
                            aspectRatio={capability === "video" ? settings.aspectRatio : undefined}
                            onChange={(choice) => {
                                const next = capability === "video" ? catalog.data?.options.video.find((item) => dramaChoiceKey(item.choice) === dramaChoiceKey(choice)) : undefined;
                                patch({ models: { ...settings.models, [capability]: choice }, ...(next ? { videoResolution: dramaResolutionAfterModelChange(next, settings.videoResolution) } : {}) });
                            }}
                        />
                    </label>
                ))}
                <details className="drama-workflow-more" open={advancedOpen} onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}>
                    <summary>
                        更多参数
                        <ChevronDown className="wf-caret" />
                    </summary>
                    <DramaTextSteps
                        models={settings.models}
                        onModelsChange={(change) => patch({ models: { ...settings.models, ...change } })}
                        textThinking={settings.textThinking || {}}
                        onThinkingChange={(step, level) => patch({ textThinking: { ...settings.textThinking, [step]: level } })}
                        skills={{ bible: settings.bibleSkill, script: settings.scriptSkill, prompt: settings.promptSkill }}
                        onDirectorPreset={(preset) => patch({ bibleSkill: preset.bible, scriptSkill: preset.script, promptSkill: preset.prompt })}
                        onSkillChange={(step, value) => patch({ [step === "bible" ? "bibleSkill" : step === "script" ? "scriptSkill" : "promptSkill"]: value })}
                    />
                    <StoryboardRules value={settings.storyboard} onChange={(storyboard) => patch({ storyboard })} episodeSeconds={settings.episodeSeconds} maxVideoSeconds={videoOption?.maxVideoSeconds} videoModelLabel={videoOption?.label} />
                    <DramaAssetImageModels
                        models={settings.models}
                        onModelsChange={(change) => patch({ models: { ...settings.models, ...change } })}
                        resolutions={settings.assets}
                        onResolutionChange={(field, value) => patch({ assets: { ...settings.assets, [field]: value } })}
                    />
                </details>
            </fieldset>
        </details>
    );

    const arrows =
        samples.length > 1 ? (
            <div className="wf-arrows">
                <button type="button" aria-label="上一张样图" onClick={() => moveSample(-1)}>
                    <ChevronLeft size={17} />
                </button>
                <span>
                    {sampleIndex + 1} / {samples.length}
                </span>
                <button type="button" aria-label="下一张样图" onClick={() => moveSample(1)}>
                    <ChevronRight size={17} />
                </button>
            </div>
        ) : null;
    return (
        <section className="drama-workflow-configuration" aria-label="风格设置">
            <div className="drama-workflow-config-form drama-workflow-drawing-form thin-scrollbar">
                <header className="wf-heading">
                    <SlidersHorizontal size={17} />
                    <h2>基础设置</h2>
                    <span>{scope === "episode" ? "仅本集" : "作品默认"}</span>
                </header>
                <fieldset disabled={disabled || styleOnly} inert={disabled || styleOnly}>
                    <label>
                        <span>对白语言</span>
                        <Select
                            ariaLabel="对白语言"
                            disabled={disabled || styleOnly}
                            value={settings.language}
                            options={[...new Set([...LANGUAGES, settings.language].filter(Boolean))].map((value) => ({ value, label: value }))}
                            onChange={(language) => patch({ language })}
                        />
                    </label>
                </fieldset>
                <fieldset disabled={disabled} inert={disabled} className="drama-workflow-drawing-fields" aria-label={scope === "episode" ? "本集绘图设置" : "作品绘图设置"}>
                    <label>
                        <span>绘图模型</span>
                        <DramaModelPicker capability="image" value={imageChoice} onChange={(choice) => patch({ models: { ...settings.models, image: choice, characterImage: choice, sceneImage: choice } })} />
                    </label>
                    <label>
                        <span>角色绘图模板</span>
                        <CharacterTemplatePicker value={settings.assets.mode} disabled={disabled || !schemes.data} schemes={schemes.data?.schemes || []} onChange={(value) => selectTemplate("character", value)} />
                    </label>
                    <label>
                        <span>场景绘图模板</span>
                        <Select
                            ariaLabel="场景绘图模板"
                            value={schemes.data?.sceneSchemes?.find((item) => item.prompt.trim() === settings.assets.scenePrompt.trim())?.id || "custom"}
                            disabled={disabled || !schemes.data}
                            options={[...(schemes.data?.sceneSchemes?.map((item) => ({ value: item.id, label: item.name })) || []), { value: "custom", label: "自定义模板", disabled: true }]}
                            onChange={(value) => selectTemplate("scene", value)}
                        />
                    </label>
                    {schemes.isError ? (
                        <Button size="small" onClick={() => void schemes.refetch()}>
                            重新读取绘图模板
                        </Button>
                    ) : null}
                    <details className="drama-workflow-more">
                        <summary>
                            绘图模板提示词与画幅
                            <ChevronDown className="wf-caret" />
                        </summary>
                        <AssetSchemePicker value={settings.assets} imageModel={imageOption} layout="compact" onChange={(assets) => patch({ assets })} />
                    </details>
                </fieldset>
                {productionParameters}
            </div>
            <fieldset ref={styleFields} disabled={disabled} inert={disabled} className="wf-browser" aria-label="绘图风格">
                <header className="wf-heading">
                    <Palette size={18} />
                    <h2>绘图风格</h2>
                    {typeLabel && <span>{typeLabel}</span>}
                </header>
                <div className="drama-workflow-style-modes" role="group" aria-label="风格来源">
                    <button type="button" aria-pressed={!custom} onClick={() => setChosenMode("preset")}>
                        预设风格
                    </button>
                    <button type="button" aria-pressed={custom} onClick={() => setChosenMode("custom")}>
                        自定义风格
                    </button>
                </div>
                {custom ? (
                    <>
                        <label>
                            <span>风格名称</span>
                            <Input value={settings.styleName} maxLength={60} onChange={(event) => patch({ styleName: event.target.value, styleSelection: { mode: "custom" } })} />
                        </label>
                        <label>
                            <span>风格说明</span>
                            <Input.TextArea
                                value={settings.stylePrompt}
                                count={{ max: DRAMA_STYLE_PROMPT_MAX_LENGTH, show: true, strategy: (value) => Array.from(value).length }}
                                autoSize={{ minRows: 5, maxRows: 12 }}
                                onChange={(event) => patch({ stylePrompt: event.target.value, styleSelection: { mode: "custom" } })}
                                placeholder="描述画面质感、色调、光线与服化道"
                            />
                        </label>
                    </>
                ) : (
                    <>
                        <label className="wf-search">
                            <Search size={16} />
                            <input type="search" aria-label="搜索预设风格" placeholder="搜索画风名称或描述" value={query} onChange={(e) => setQuery(e.target.value)} />
                            {query && (
                                <button type="button" aria-label="清空搜索" onClick={() => setQuery("")}>
                                    <X size={15} />
                                </button>
                            )}
                        </label>
                        <div className="drama-workflow-style-categories" role="group" aria-label="风格标签">
                            {tags.map((item) => (
                                <button key={item.key} type="button" aria-pressed={activeTag === item.key} onClick={() => setTag(item.key)}>
                                    {item.label}
                                </button>
                            ))}
                        </div>
                        <div className="wf-results">
                            <span aria-live="polite">共 {availableStyles.length} 种风格</span>
                            {(activeTag !== "all" || query) && (
                                <button type="button" onClick={clearFilter}>
                                    清除筛选
                                </button>
                            )}
                        </div>
                        <div ref={grid} className="drama-workflow-style-options thin-scrollbar" role="group" aria-label="预设风格">
                            {availableStyles.map((item) => (
                                <button key={item.id} type="button" aria-pressed={item.id === style?.id} title={item.description} onClick={() => patch(dramaPresetSettings(item))}>
                                    {item.cover && !unavailableImages.has(item.cover) ? (
                                        <img src={item.cover} alt="" loading="lazy" onError={() => imageFailed(item.cover!)} />
                                    ) : (
                                        <span className="drama-workflow-style-placeholder">
                                            <ImageIcon aria-hidden="true" />
                                            <span>{item.cover ? "样图不可用" : "暂无样图"}</span>
                                        </span>
                                    )}
                                    <strong>{item.name}</strong>
                                    {item.id === style?.id ? <Check className="drama-workflow-style-check" aria-hidden="true" /> : null}
                                </button>
                            ))}
                            {!availableStyles.length && (
                                <div className="wf-no-results">
                                    <Search size={22} />
                                    没有匹配的画风
                                    <Button size="small" onClick={clearFilter}>
                                        查看全部风格
                                    </Button>
                                </div>
                            )}
                        </div>
                    </>
                )}
                <button type="button" className="wf-mobile-preview" onClick={() => preview.current?.scrollIntoView({ block: "start" })}>
                    查看风格预览
                </button>
                <button type="button" className="wf-locate" onClick={locateStyle} title="定位当前选择">
                    <Crosshair size={15} />
                    <span>当前：{settings.styleName || "未选择"}</span>
                    <ChevronRight size={14} />
                </button>
            </fieldset>
            <div ref={preview} className="drama-workflow-style-preview thin-scrollbar">
                <header>
                    <div>
                        <h2>{settings.styleName || "风格预览"}</h2>
                        <p>{style?.description || libraryStyle?.description || (settings.stylePrompt ? "自定义风格" : "选择风格查看效果")}</p>
                    </div>
                    {arrows}
                </header>
                {currentSample && (
                    <button type="button" className="wf-hero" aria-label="放大当前样图" onClick={() => setPreviewImage(currentSample.url)}>
                        <img src={currentSample.url} alt={currentSample.label} onError={() => imageFailed(currentSample.url)} />
                        <span>{currentSample.illustrative ? "同类示意" : "参考样图"}</span>
                        <Maximize2 size={17} />
                    </button>
                )}
                {previewImages.length ? (
                    <div className="drama-workflow-style-gallery">
                        {previewImages.map(({ url, label, illustrative }, index) => (
                            <button
                                key={url}
                                type="button"
                                disabled={unavailableImages.has(url)}
                                aria-pressed={currentSample?.url === url}
                                onClick={() => {
                                    if (currentSample?.url === url) setPreviewImage(url);
                                    else chooseSample(url);
                                }}
                                aria-label={unavailableImages.has(url) ? `${label}参考样图暂不可用` : `预览${label}参考示意 ${index + 1}`}
                                title={currentSample?.url === url ? "点击放大" : illustrative ? `同表现形式与题材示意：${label}` : label}
                            >
                                {unavailableImages.has(url) ? (
                                    <span className="drama-workflow-style-image-error">
                                        <ImageIcon aria-hidden="true" />
                                        样图暂不可用
                                    </span>
                                ) : (
                                    <>
                                        <img src={url} alt={`${label}参考示意 ${index + 1}`} loading={index ? "lazy" : "eager"} onError={() => imageFailed(url)} />
                                    </>
                                )}
                            </button>
                        ))}
                    </div>
                ) : (
                    <div className="drama-workflow-style-empty">
                        <ImageIcon aria-hidden="true" />
                        <p>当前风格暂无参考样图</p>
                        <span>可在自定义风格中补充画面说明</span>
                    </div>
                )}
                <div className="drama-workflow-style-description">
                    {settings.stylePrompt ? (
                        <details>
                            <summary>
                                查看完整风格说明
                                <ChevronDown className="wf-caret" size={16} />
                            </summary>
                            <p>{settings.stylePrompt}</p>
                        </details>
                    ) : null}
                </div>
                <p className="drama-workflow-style-caption">
                    {previewImages.some((item) => item.illustrative) ? "以上为同表现形式与题材的参考示意，不代表本作品的生成结果。" : "样图用于说明风格，生成效果以实际模型结果为准。"}
                    {summary.production.chapterCount ? `已导入 ${summary.production.chapterCount} 章。` : ""}
                </p>
            </div>
            <AppModal open={Boolean(previewImage)} title={`${settings.styleName || "风格"}参考样图`} onCancel={() => setPreviewImage(undefined)} footer={null} width="min(1100px, calc(100vw - 32px))">
                <img className="drama-workflow-style-lightbox" src={previewImage} alt={`${settings.styleName}参考样图`} />
                {arrows}
            </AppModal>
        </section>
    );
}
