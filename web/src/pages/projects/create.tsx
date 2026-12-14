import { useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Input, InputNumber, Select } from "antd";
import { AlertTriangle, ArrowLeft, BookOpenText, ClipboardPaste, FileUp, Cpu, Play } from "lucide-react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router";

import { WorkspacePage } from "@/components/layout/workspace-page";
import { WorkspaceErrorState, WorkspaceLoadingState } from "@/components/layout/workspace-state";
import { CanvasStylePickerModal } from "@/components/canvas/canvas-style-picker-modal";
import { defaultDramaStyleForType, findDramaStyle, parseDramaStyleId, type DramaStyle } from "@/lib/drama/drama-styles";
import { DRAMA_STYLE_PROMPT_MAX_LENGTH } from "@/lib/drama/style-limits";
import { withDramaTextThinkingDefaults } from "@/lib/drama/text-thinking";
import { DRAMA_TYPE_OPTIONS, dramaLibraryStyleInstructions, dramaPresetSettings, type DramaStyleSettings } from "./drama-style-selection";
import { readDramaSourceFile as readDocumentSource } from "./drama-source-file";
import { analyzeNovel, DRAMA_REFERENCE_SOURCE_CHARS, EPISODE_GROUP_CHARS, EPISODE_SOURCE_CHARS, MAX_CHAPTER_WORDS, sourceChars, titleFromFileName } from "@/lib/drama/novel-parse";
import { readDramaSourceMarkdown } from "@/lib/drama/source-reference-markdown";
import { analyzeStoryboardImport, readDramaSourceFile } from "@/lib/drama/storyboard-file";
import { groupChapterEpisodes } from "@/lib/drama/chapter-selection";
import { useRecommendedDramaSettingsPreset } from "@/lib/drama/platform-preset";
import { useSkillLibraryAccess } from "@/lib/skill-access";
import { ApiError } from "@/services/api/request";
import { linkCanvasToDrama } from "@/services/drama-canvas";
import { useUserStore } from "@/stores/use-user-store";
import { dramaChoiceKey, dramaResolutionAfterModelChange, dramaVideoOptionFits, dramaVideoRatioIssue, dramaVideoResolutionIssue, dramaVideoResolutionValue } from "@/lib/drama/model-choice";
import { formatVideoResolutionLabel } from "@/lib/video-generation-options";
import type { DramaRecommendedSettingsPreset } from "@/services/api/drama-settings-presets";
import {
    createDrama,
    estimateDrama,
    getDramaDraft,
    saveDramaDraft,
    type DramaAssetSettings,
    type DramaCapability,
    type DramaDraft,
    type DramaSettings,
    type DramaEpisodeMode,
    type DramaMediaMode,
    type DramaNovelDialogueMode,
    type DramaModels,
    type DramaReviewMode,
    type DramaSkillRef,
    type DramaSourceFormat,
    type DramaTextThinking,
    type DramaStoryboardSettings,
    type DramaVideoContinuity,
    type DramaSoundMode,
} from "@/services/api/drama";

import { EpisodeGroupField, formatCount, formatCredits, MEDIA_MODE_LABEL, NovelDialogueField, SOURCE_FORMAT_LABEL, SourceFormatPicker, VIDEO_CONTINUITY_LABEL } from "./drama-shared";
import { AssetSchemePicker, defaultAssetSettings, useAssetSchemes } from "./asset-scheme";
import { DramaModelPicker, useDramaModelCatalog } from "./drama-model-picker";
import { DramaAssetImageModels, DramaTextSteps, VideoResolutionField } from "./step-settings";
import { DramaSoundField, WorldNotesField } from "./drama-shared";
import { episodeDurationLabel } from "@/lib/drama/storyboard";
import { EpisodeDurationInput, StoryboardRules } from "./storyboard-rules";
import { DramaStylePicker } from "./style-picker";
import { useVirtualizer } from "@tanstack/react-virtual";
import "./drama.css";

const MAX_FILE_BYTES = 40 * 1024 * 1024;

/** 从画布“交给短剧自动制作”带来的预填内容；canvasId 是创建后要关联的原画布（已关联项目的画布不带）。 */
type DramaCreatePrefill = { name?: string; sourceFormat?: DramaSourceFormat; text: string; canvasId?: string };
const RATIOS = [
    { value: "9:16", label: "竖屏 9:16", w: 9, h: 16 },
    { value: "16:9", label: "横屏 16:9", w: 16, h: 9 },
    { value: "1:1", label: "方形 1:1", w: 12, h: 12 },
];
const LANGUAGES = ["中文普通话", "粤语", "英语", "日语"];
const PRODUCTION_ROUTES: { media: DramaMediaMode; review: DramaReviewMode; title: string; detail: string; start: string }[] = [
    { media: "manual", review: "every", title: "先做剧本", detail: "先按文本用量计费。看过分镜后，逐集决定何时生成视频。", start: "开始改编剧本与分镜" },
    { media: "auto", review: "sample", title: "先看样片", detail: "先制作第 1 集。确认画风、声音和节奏后，系统接着生成其余集。", start: "开始制作第 1 集样片" },
    { media: "auto", review: "auto", title: "自动制作", detail: "自动生成剧本、参考图和段视频，按实际用量计费。成片在本机剪辑导出。", start: "开始制作" },
];
const REVIEW_LABELS: Record<DramaReviewMode, string> = { every: "逐集审阅", sample: "确认首集样片", auto: "自动通过" };
const CAPABILITY_LABEL: Record<DramaCapability, string> = { text: "默认文本", image: "默认图片", video: "剧情段视频" };
const EPISODE_MODES: Array<{ value: DramaEpisodeMode; title: string; detail: string }> = [
    { value: "chapter", title: "按章分集", detail: "按章节顺序固定分集，默认每章一集，也可以每 2–12 章合成一集；可以只放第 1 集，之后在制作台追加。单章不超过 1.2 万字。" },
    { value: "auto", title: "整本导入，自动分集", detail: "由模型按剧情把章节规划成集（可合并或拆分章节），适合一次导入整本小说；章节多时耗时更长。" },
];

export default function DramaCreatePage() {
    const [searchParams] = useSearchParams();
    const draftId = searchParams.get("draft") || "";
    const userId = useUserStore((state) => state.user?.id);
    // 首次保存只切换草稿地址，保留当前表单和未提交的编辑。
    const [saved, setSaved] = useState<{ userId?: string; projectId: string }>();
    const editingNew = !draftId || (saved?.projectId === draftId && saved.userId === userId);
    const recommendation = useRecommendedDramaSettingsPreset(editingNew);
    const draft = useQuery({ queryKey: ["drama-draft", userId, draftId], queryFn: ({ signal }) => getDramaDraft(draftId, signal), enabled: !editingNew, staleTime: Infinity, gcTime: 0 });
    if (!editingNew && draft.data) return <DramaCreateForm key={`${userId}/draft/${draftId}`} draft={draft.data} />;
    if (editingNew && recommendation.data) return <DramaCreateForm key={`${userId}/new`} recommendation={recommendation.data} onFirstSave={(projectId) => setSaved({ userId, projectId })} />;
    const source = editingNew ? recommendation : draft;
    return (
        <WorkspacePage fluid scroll={false}>
            {source.isError ? (
                <WorkspaceErrorState title={draftId ? "草稿不可用" : "平台推荐方案暂时不可用"} description={source.error.message} actionLabel="重新读取" onRetry={() => void source.refetch()} />
            ) : (
                <WorkspaceLoadingState label={draftId ? "正在打开草稿" : "正在读取平台推荐方案"} />
            )}
        </WorkspacePage>
    );
}

function DramaCreateForm({ draft, recommendation, onFirstSave }: { draft: DramaDraft; recommendation?: never; onFirstSave?: never } | { draft?: never; recommendation: DramaRecommendedSettingsPreset; onFirstSave: (projectId: string) => void }) {
    const navigate = useNavigate();
    const { message } = App.useApp();
    const canUseSkills = useSkillLibraryAccess();
    const initial = draft ? draft.settings : recommendation.settings;
    const fileInputRef = useRef<HTMLInputElement>(null);
    const fileReadSequence = useRef(0);
    const fileReaderMounted = useRef(true);
    const [readingFile, setReadingFile] = useState(false);
    useEffect(() => {
        fileReaderMounted.current = true;
        return () => {
            fileReaderMounted.current = false;
        };
    }, []);
    const [dragOver, setDragOver] = useState(false);
    const location = useLocation();
    const [searchParams] = useSearchParams();
    const [pasteMode, setPasteMode] = useState(searchParams.get("paste") === "1");
    const [pasteText, setPasteText] = useState("");
    const draftId = draft?.projectId ?? searchParams.get("draft");
    const [sourceText, setSourceText] = useState(draft?.form.sourceText ?? "");
    const [sourceFormat, setSourceFormat] = useState<DramaSourceFormat>(draft?.sourceFormat ?? "novel");
    const explicitSourceFormat = useRef<DramaSourceFormat>(undefined);
    const chooseSourceFormat = (format: DramaSourceFormat) => {
        explicitSourceFormat.current = format;
        setSourceFormat(format);
    };
    const [passthrough, setPassthrough] = useState(draft ? Boolean(draft.settings.passthrough) : true);
    const strictImport = sourceFormat === "storyboard" && passthrough;
    const chapterLimit = strictImport ? MAX_CHAPTER_WORDS : EPISODE_SOURCE_CHARS;
    const [chapterMode, setChapterMode] = useState<DramaEpisodeMode>(initial.episodeMode ?? "chapter");
    const [novelDialogueMode, setNovelDialogueMode] = useState<DramaNovelDialogueMode>(initial.novelDialogueMode ?? "verbatim");
    const [groupSize, setGroupSize] = useState(initial.chaptersPerEpisode ?? 1);
    const episodeMode: DramaEpisodeMode = sourceFormat === "novel" ? chapterMode : "chapter";
    const perEpisode = episodeMode === "chapter";
    // 剧本与分镜每个标题就是一集；小说按章分集时可每 N 章合成一集。
    const chaptersPerEpisode = sourceFormat === "novel" && perEpisode ? groupSize : 1;
    const analysis = useMemo(
        () =>
            sourceText
                ? (strictImport && readDramaSourceMarkdown(sourceText.trimStart()) === undefined) || sourceText.startsWith('{"storyboardSheets":')
                    ? analyzeStoryboardImport(sourceText)
                    : analyzeNovel(sourceText, { perEpisode, script: sourceFormat === "script", novelReference: sourceFormat !== "script" })
                : null,
        [perEpisode, sourceText, strictImport, sourceFormat],
    );
    const selectedIndexes = useMemo(() => analysis?.chapters.map((_, index) => index) ?? [], [analysis]);
    const selectedWords = useMemo(() => selectedIndexes.reduce((sum, index) => sum + (analysis?.chapters[index]?.words || 0), 0), [analysis, selectedIndexes]);
    const episodeGroups = useMemo(
        () =>
            analysis && perEpisode
                ? groupChapterEpisodes(
                      selectedIndexes.map((index) => ({ position: index, chars: sourceChars(analysis.chapters[index].text) })),
                      chaptersPerEpisode,
                  )
                : [],
        [analysis, chaptersPerEpisode, perEpisode, selectedIndexes],
    );
    const oversizedGroup = !strictImport && episodeGroups.find((group) => group.chars > EPISODE_GROUP_CHARS);
    const longChapterCount = useMemo(() => (analysis && perEpisode ? analysis.chapters.filter((chapter) => sourceChars(chapter.text) > chapterLimit).length : 0), [analysis, perEpisode, chapterLimit]);
    const [name, setName] = useState(draft?.name ?? "");
    const [aspectRatio, setAspectRatio] = useState(draft?.settings.aspectRatio ?? "9:16");
    const [episodeSeconds, setEpisodeSeconds] = useState(initial.episodeSeconds);
    const [dramaType, setDramaType] = useState<DramaSettings["dramaType"]>(draft?.settings.dramaType ?? "comic");
    const [styleSettings, setStyleSettings] = useState<DramaStyleSettings & { styleId?: string }>(() => {
        if (draft) {
            const saved = draft.settings;
            // 旧组合预设沿用同一风格身份，去掉历史文本中随提示词写入的场景和服饰示例。
            const legacy = !saved.styleSelection && draft.form.styleId && parseDramaStyleId(draft.form.styleId) ? findDramaStyle(draft.form.styleId) : undefined;
            if (legacy) return { styleId: legacy.id, styleName: legacy.name, stylePrompt: legacy.prompt };
            return { styleId: saved.styleSelection?.presetId || draft.form.styleId, styleName: saved.styleName, stylePrompt: saved.stylePrompt, styleSelection: saved.styleSelection };
        }
        const preset = defaultDramaStyleForType(dramaType);
        return { ...dramaPresetSettings(preset), styleId: preset.id };
    });
    const [libraryOpen, setLibraryOpen] = useState(false);
    const [customStyle, setCustomStyle] = useState(draft?.settings.styleSelection?.mode === "custom");
    const [language, setLanguage] = useState(draft?.settings.language ?? LANGUAGES[0]);
    const [reviewMode, setReviewMode] = useState<DramaReviewMode>(initial.reviewMode);
    const [mediaMode, setMediaMode] = useState<DramaMediaMode>(initial.mediaMode);
    const [videoContinuity, setVideoContinuity] = useState<DramaVideoContinuity>(initial.videoContinuity ?? "scene_tail");
    const [soundMode, setSoundMode] = useState<DramaSoundMode>(initial.soundMode ?? "as_written");
    const [worldNotes, setWorldNotes] = useState(draft?.settings.worldNotes ?? "");
    const [storyboard, setStoryboard] = useState<DramaStoryboardSettings>(initial.storyboard);
    const [promptSkill, setPromptSkill] = useState<DramaSkillRef | undefined>(canUseSkills ? initial.promptSkill : undefined);
    const [bibleSkill, setBibleSkill] = useState<DramaSkillRef | undefined>(canUseSkills ? initial.bibleSkill : undefined);
    const [planSkill, setPlanSkill] = useState<DramaSkillRef | undefined>(canUseSkills ? draft?.settings.planSkill : undefined);
    const [scriptSkill, setScriptSkill] = useState<DramaSkillRef | undefined>(canUseSkills ? initial.scriptSkill : undefined);
    const [textThinking, setTextThinking] = useState<DramaTextThinking>(draft?.settings.textThinking ?? {});
    const [videoResolution, setVideoResolution] = useState<string | undefined>(draft?.settings.videoResolution);
    const [models, setModels] = useState<Partial<DramaModels>>(draft?.settings.models ?? {});
    const [budgetOverride, setBudgetOverride] = useState<number | null>(draft ? draft.budgetMicrocredits / 1_000_000 : null);
    const assetCatalog = useAssetSchemes();
    const [assetDraft, setAssetDraft] = useState<DramaAssetSettings | undefined>(draft?.settings.assets);
    const assets = assetDraft || defaultAssetSettings(assetCatalog.data);
    const [previewIndex, setPreviewIndex] = useState(0);

    const { styleId, ...styleSnapshot } = styleSettings;
    const selectPreset = (preset: DramaStyle) => {
        setStyleSettings({ ...dramaPresetSettings(preset), styleId: preset.id });
        setCustomStyle(false);
    };
    const selectDramaType = (type: (typeof DRAMA_TYPE_OPTIONS)[number]["value"]) => {
        if (type === dramaType) return;
        setDramaType(type);
        selectPreset(defaultDramaStyleForType(type));
    };
    const catalogQuery = useDramaModelCatalog();
    const resolvedModels = useMemo<DramaModels | undefined>(() => {
        const catalog = catalogQuery.data;
        if (!catalog) return undefined;
        const { defaults } = catalog;
        // 没手动选视频模型时按当前画幅与衔接方式挑：目录默认值给不出就换第一个给得出的，都不行留空并说明原因。
        // 分辨率不参与挑选：先选模型，模型给不出旧分辨率时按模型默认出片。
        const videoOptions = catalog.options.video || [];
        const fitting = videoOptions.filter((option) => dramaVideoOptionFits(option, aspectRatio, videoContinuity));
        const video = models.video || fitting.find((option) => dramaChoiceKey(option.choice) === dramaChoiceKey(defaults.video))?.choice || fitting[0]?.choice || {};
        return { ...models, text: models.text || defaults.text, image: models.image || defaults.image, video };
    }, [aspectRatio, catalogQuery.data, models, videoContinuity]);
    const videoOption = catalogQuery.data?.options.video?.find((option) => dramaChoiceKey(option.choice) === dramaChoiceKey(resolvedModels?.video));
    // 角色参考图用单独指定的模型，没有就用默认图片模型；参考图方案按它检查角色画幅。
    const characterImage = dramaChoiceKey(resolvedModels?.characterImage) ? resolvedModels?.characterImage : resolvedModels?.image;
    const imageOption = catalogQuery.data?.options.image?.find((option) => dramaChoiceKey(option.choice) === dramaChoiceKey(characterImage));
    const videoResolutionProblem = dramaVideoResolutionIssue(videoOption, videoResolution);
    // 目录已加载时把旧项目里模型给不出的分辨率换成模型默认，报价与提交用同一个有效值。
    const effectiveVideoResolution = videoResolution && catalogQuery.data ? dramaVideoResolutionValue(videoOption, videoResolution) || undefined : videoResolution;
    const missingCapabilities = (Object.keys(CAPABILITY_LABEL) as DramaCapability[]).filter((capability) => catalogQuery.data && !dramaChoiceKey(resolvedModels?.[capability]));
    // 目录里有视频模型、但没有一个能按当前画幅与衔接方式出片：说清原因，不笼统说“没有可用模型”。
    const noFittingVideo = missingCapabilities.includes("video") && Boolean(catalogQuery.data?.options.video?.length);
    const unavailableCapabilities = missingCapabilities.filter((capability) => !(capability === "video" && noFittingVideo));
    const videoRatioProblem = dramaVideoRatioIssue(videoOption, aspectRatio);
    // 服务端只在支持图生视频时下发 tailFrameChain，缺省即不支持。
    const tailFrameProblem = videoContinuity !== "parallel" && Boolean(videoOption) && !videoOption?.tailFrameChain;
    const settings = {
        aspectRatio,
        episodeSeconds,
        dramaType,
        ...styleSnapshot,
        language,
        reviewMode,
        mediaMode,
        videoContinuity,
        soundMode,
        worldNotes,
        storyboard,
        promptSkill,
        bibleSkill,
        planSkill,
        scriptSkill,
        novelDialogueMode,
        ...(Object.keys(textThinking).length ? { textThinking } : {}),
        ...(effectiveVideoResolution ? { videoResolution: effectiveVideoResolution } : {}),
        concurrency: draft?.settings.concurrency ?? 4,
        referenceLimit: draft?.settings.referenceLimit ?? 9,
        mediaRetries: draft?.settings.mediaRetries ?? 3,
        confirmBatch: draft?.settings.confirmBatch,
        confirmDelete: draft?.settings.confirmDelete,
        imageConcurrency: draft?.settings.imageConcurrency,
        videoConcurrency: draft?.settings.videoConcurrency,
        passthrough,
        models: resolvedModels,
        episodeMode,
        chaptersPerEpisode,
        ...(assets ? { assets } : {}),
    };
    const queryClient = useQueryClient();
    const estimateInput = { chapterCount: selectedIndexes.length, wordCount: selectedWords, settings, episodeMode };
    const estimateOptions = queryOptions({
        queryKey: ["drama-estimate", estimateInput],
        queryFn: ({ signal }) => estimateDrama(estimateInput, signal),
        staleTime: 30_000,
    });
    const estimateQuery = useQuery({ ...estimateOptions, enabled: Boolean(analysis && resolvedModels && selectedIndexes.length) });
    const estimate = estimateQuery.data;
    const estimateMax = estimate?.maxMicrocredits ?? 0;
    const estimatedBudget = estimateMax > 0 ? Math.ceil(estimateMax / 1_000_000) : null;
    const budgetCredits = budgetOverride ?? estimatedBudget;

    const loadText = (text: string, fileName?: string, preferredFormat?: DramaSourceFormat) => {
        if (!fileName) {
            fileReadSequence.current += 1;
            setReadingFile(false);
        }
        const explicitFormat = preferredFormat || explicitSourceFormat.current;
        const format = explicitFormat || sourceFormat;
        const strict = format === "storyboard" && passthrough;
        const result =
            (strict && readDramaSourceMarkdown(text.trimStart()) === undefined) || /\.(xlsx|csv|tsv|json)$/i.test(fileName || "")
                ? analyzeStoryboardImport(text)
                : analyzeNovel(text, { perEpisode: format !== "novel" || chapterMode === "chapter", script: format === "script", novelReference: format !== "script" });
        if (!result.chapters.length) {
            const issue = result.issues.find(({ kind }) => kind === "invalid_export" || kind === "reference_only");
            if (issue?.kind === "reference_only") {
                setSourceFormat(format);
                setPasteMode(true);
                setPasteText(text);
            }
            message.error(issue?.message || "没有读取到正文，请检查文件内容");
            return;
        }
        setSourceFormat(explicitFormat || result.sourceFormat || format);
        setSourceText(text);
        setBudgetOverride(null);
        if (fileName && !name) setName(titleFromFileName(fileName));
        if (!fileName && !name) setName(result.chapters[0]?.title.slice(0, 20) || "未命名短剧");
    };
    const loadFile = async (file: File) => {
        if (!/\.(txt|md|markdown|docx|xlsx|csv|tsv|json)$/i.test(file.name)) {
            message.warning("支持 TXT、Markdown、DOCX、Excel (.xlsx)、CSV、TSV 或分镜 JSON");
            return;
        }
        if (file.size > MAX_FILE_BYTES) {
            message.warning("文件超过 40MB，请拆分后上传");
            return;
        }
        const sequence = ++fileReadSequence.current;
        const isCurrent = () => fileReaderMounted.current && sequence === fileReadSequence.current;
        setReadingFile(true);
        try {
            const text = await (/\.(xlsx|csv|tsv|json)$/i.test(file.name) ? readDramaSourceFile(file) : readDocumentSource(file));
            if (!isCurrent()) return;
            const structured = /\.(xlsx|csv|tsv|json)$/i.test(file.name);
            if (structured) setPassthrough(true);
            loadText(text, file.name, structured ? "storyboard" : undefined);
        } catch (error) {
            if (isCurrent()) message.error(error instanceof Error ? error.message : "文件读取失败");
        } finally {
            if (isCurrent()) setReadingFile(false);
        }
    };
    const routeState = location.state as { file?: File; prefill?: DramaCreatePrefill } | null;
    const handedFile = routeState?.file;
    const prefill = routeState?.prefill;
    const handedRef = useRef(false);
    // 画布分镜带过来的原画布：作品创建后关联过去，成为它的精修画布。
    const linkCanvasRef = useRef<string | undefined>(undefined);
    useEffect(() => {
        if (handedRef.current || (!handedFile && !prefill?.text)) return;
        handedRef.current = true;
        if (handedFile) void loadFile(handedFile);
        else if (prefill) {
            loadText(prefill.text, undefined, prefill.sourceFormat);
            // loadText 在没有名称时会取首章标题，这里在它之后设置，以画布带来的名称为准。
            if (prefill.name?.trim()) setName(prefill.name.trim().slice(0, 80));
            linkCanvasRef.current = prefill.canvasId;
        }
        // 文件与预填内容只用于首次进入，清掉路由状态避免刷新或返回时重复解析。
        navigate(".", { replace: true, state: null });
    }, [handedFile, prefill]); // eslint-disable-line react-hooks/exhaustive-deps
    const onDrop = (event: DragEvent<HTMLDivElement>) => {
        event.preventDefault();
        setDragOver(false);
        const file = event.dataTransfer.files?.[0];
        if (file) void loadFile(file);
    };

    // start=false 保存为草稿（status=draft），连同原始正文与画风一起保存，之后从作品列表回到这里继续编辑。
    const create = useMutation({
        mutationFn: async (start: boolean) => {
            let budget = budgetOverride;
            if (budget === null) {
                const currentEstimate = await queryClient.fetchQuery(estimateOptions).catch(() => undefined);
                const maxEstimate = currentEstimate?.maxMicrocredits ?? 0;
                if (!Number.isFinite(maxEstimate) || maxEstimate <= 0) {
                    throw new Error("暂时无法自动估算预算，请重试或手动填写预算上限。输入 0 表示不限预算。");
                }
                budget = Math.ceil(maxEstimate / 1_000_000);
            }
            const input = {
                name: name.trim(),
                chapters: analysis!.chapters.map((chapter) => ({ title: chapter.title, text: chapter.text })),
                referenceText: analysis!.referenceText,
                settings: withDramaTextThinkingDefaults({ ...settings, models: resolvedModels }, catalogQuery.data),
                budgetMicrocredits: Math.max(0, Math.round(budget * 1_000_000)),
                start,
                sourceFormat,
                episodeMode,
                ...(start ? {} : { draft: { sourceText, styleId } }),
            };
            return draftId ? saveDramaDraft(draftId, input) : createDrama(input);
        },
        onSuccess: async (summary, start) => {
            const canvasId = linkCanvasRef.current;
            if (canvasId) {
                linkCanvasRef.current = undefined;
                const { warning } = await linkCanvasToDrama(canvasId, summary.project.id);
                if (warning) message.warning(warning);
            }
            if (start) {
                navigate(`/projects/${summary.project.id}`, { replace: true });
                return;
            }
            message.success("已保存为草稿，可在作品列表里继续编辑");
            // 新建的草稿换成草稿地址，再次保存时替换同一个草稿而不是再建一个。
            if (!draftId) {
                onFirstSave?.(summary.project.id);
                navigate(`/projects/new?draft=${encodeURIComponent(summary.project.id)}`, { replace: true });
            }
        },
        onError: (error) => message.error(error instanceof ApiError || error instanceof Error ? error.message : "创建失败"),
    });
    const referenceTooLong = Boolean(analysis?.referenceText && sourceChars(analysis.referenceText) > DRAMA_REFERENCE_SOURCE_CHARS);
    const tooLong = longChapterCount > 0 || referenceTooLong || Boolean(oversizedGroup);
    // 草稿不要求模型齐全（服务端只在开工时检查），但画幅与续接方式仍会被服务端校验；分辨率给不出时按模型默认。
    let styleIssue = "";
    if (styleSettings.styleSelection?.mode === "custom") {
        if (!styleSettings.styleName.trim() || !styleSettings.stylePrompt.trim()) styleIssue = "请填写风格名称与风格说明";
        else if (sourceChars(styleSettings.stylePrompt) > DRAMA_STYLE_PROMPT_MAX_LENGTH) styleIssue = `风格说明最多可输入 ${DRAMA_STYLE_PROMPT_MAX_LENGTH} 字`;
    }
    const canSaveDraft = Boolean(!styleIssue && analysis && selectedIndexes.length && name.trim() && resolvedModels && !videoRatioProblem && !tooLong && !create.isPending);
    const canStart = canSaveDraft && !tailFrameProblem && missingCapabilities.length === 0;
    const productionRoute = PRODUCTION_ROUTES.find((route) => route.media === mediaMode && route.review === reviewMode);
    const issues = useMemo(() => {
        if (!analysis) return [];
        const list: Array<{ key: string; message: string; blocking: boolean }> = analysis.issues.filter((issue) => issue.kind !== "too_long").map((issue) => ({ key: issue.kind, message: issue.message, blocking: false }));
        const limit = `${chapterLimit / 10_000} 万字`;
        if (longChapterCount) list.push({ key: "too_long", message: `有 ${longChapterCount} ${perEpisode && chaptersPerEpisode === 1 ? "集" : "章"}原文超过 ${limit}，请用“第 N 集”标题拆开后重新导入。`, blocking: true });
        return list;
    }, [analysis, chaptersPerEpisode, longChapterCount, perEpisode, chapterLimit]);
    const chapterItems = useMemo(
        () =>
            (analysis?.chapters || []).map((chapter, index) => ({
                key: `${index}-${chapter.title}`,
                title: chapter.title,
                words: chapter.words,
                warn: perEpisode ? sourceChars(chapter.text) > EPISODE_SOURCE_CHARS : chapter.words < 200,
            })),
        [analysis, perEpisode],
    );

    const previewChapter = analysis?.chapters[previewIndex];
    const reset = () => {
        setSourceText("");
        setPasteText("");
        setName("");
        setPreviewIndex(0);
    };

    if (!analysis) {
        return (
            <WorkspacePage fluid scroll={false} className="drama-create-page">
                <div className="drama-root drama-compose-empty">
                    <header className="drama-compose-head">
                        <Link to="/projects">
                            <Button type="text" shape="circle" icon={<ArrowLeft className="size-4" />} aria-label="返回作品列表" />
                        </Link>
                        <h1>新建短剧</h1>
                        {recommendation && <span className="drama-step-note">平台推荐 · {recommendation.name}</span>}
                    </header>
                    <div className="drama-compose-formats">
                        <SourceFormatPicker value={sourceFormat} onChange={chooseSourceFormat} row />
                        {sourceFormat === "storyboard" && (
                            <label className="drama-import-toggle">
                                <input type="checkbox" checked={passthrough} onChange={(event) => setPassthrough(event.target.checked)} />
                                直通保真导入 · 保留镜号、分段、时长和台词
                            </label>
                        )}
                    </div>
                    <div
                        className={`drama-drop ${dragOver ? "is-over" : ""}`}
                        onDragOver={(event) => {
                            event.preventDefault();
                            setDragOver(true);
                        }}
                        onDragLeave={() => setDragOver(false)}
                        onDrop={onDrop}
                    >
                        {pasteMode ? (
                            <div className="grid w-full max-w-[860px] gap-3">
                                <Input.TextArea
                                    autoFocus
                                    value={pasteText}
                                    onChange={(event) => setPasteText(event.target.value)}
                                    placeholder={`${SOURCE_FORMAT_LABEL[sourceFormat].placeholder}\n\n包含“第一章 / 第1集 / Chapter 1”这类标题时会自动拆分；${sourceFormat === "novel" ? "" : "每个标题就是一集，"}也可以只放第 1 集，之后在制作台逐集追加。`}
                                    autoSize={{ minRows: 14, maxRows: 24 }}
                                />
                                <div className="flex justify-end gap-2">
                                    <Button onClick={() => setPasteMode(false)}>取消</Button>
                                    <Button type="primary" disabled={!pasteText.trim()} onClick={() => loadText(pasteText)}>
                                        解析正文
                                    </Button>
                                </div>
                            </div>
                        ) : (
                            <>
                                <span className="drama-drop-icon">
                                    <BookOpenText className="size-7" />
                                </span>
                                <h2>拖入{SOURCE_FORMAT_LABEL[sourceFormat].title}文件，剩下的交给流水线</h2>
                                <p>
                                    {strictImport
                                        ? "支持 Excel (.xlsx)、CSV、TSV、带表头的 TXT / Markdown 和分镜 JSON。每镜填写时长，例如 4.5s。每张工作表对应一集，连续同段号的镜头合成一个视频。"
                                        : `TXT 或 Markdown 支持 GBK / UTF-8 编码，按“第 N 章 / 第 N 集”识别标题。${sourceFormat === "novel" ? "可按原文摘句，也可选择有原文出处的口语化改编。" : "原文台词用于校对。"}`}
                                </p>
                                <Button type="primary" size="large" loading={readingFile} icon={<FileUp className="size-4" />} onClick={() => fileInputRef.current?.click()}>
                                    选择{SOURCE_FORMAT_LABEL[sourceFormat].title}文件
                                </Button>
                                <button type="button" className="drama-link inline-flex items-center gap-1" onClick={() => setPasteMode(true)}>
                                    <ClipboardPaste className="size-3.5" />
                                    没有文件？直接粘贴
                                </button>
                                <div className="drama-drop-steps">
                                    {[
                                        sourceFormat === "storyboard" ? "导入分镜" : "解析分集",
                                        "建立角色、道具与场景",
                                        strictImport ? "采用原表分段与台词" : sourceFormat === "novel" ? "改编剧本与段提示词" : "拆镜与段提示词",
                                        "按剧情段生成视频",
                                        "合成成片",
                                    ].map((step, index) => (
                                        <span key={step}>
                                            <b>{index + 1}</b>
                                            {step}
                                        </span>
                                    ))}
                                </div>
                                <input
                                    ref={fileInputRef}
                                    type="file"
                                    accept=".txt,.md,.markdown,.docx,.csv,.tsv,.xlsx,.json,text/plain,text/markdown"
                                    className="hidden"
                                    onChange={(event) => {
                                        const file = event.target.files?.[0];
                                        if (file) void loadFile(file);
                                        event.target.value = "";
                                    }}
                                />
                            </>
                        )}
                    </div>
                </div>
            </WorkspacePage>
        );
    }

    return (
        <WorkspacePage fluid scroll={false} className="drama-create-page">
            <div className="drama-root drama-compose">
                {/* 左：小说目录 */}
                <aside className="drama-compose-novel">
                    <header className="drama-compose-head">
                        <Link to="/projects">
                            <Button type="text" shape="circle" icon={<ArrowLeft className="size-4" />} aria-label="返回作品列表" />
                        </Link>
                        <h1>{draftId ? "编辑草稿" : "新建短剧"}</h1>
                        <Button size="small" type="text" className="!ml-auto" onClick={reset}>
                            换素材
                        </Button>
                    </header>
                    <div className="drama-stats">
                        <div className="drama-stat">
                            <div className="drama-stat-value">{formatCount(selectedIndexes.length)}</div>
                            <div className="drama-stat-label">{perEpisode ? "原文段落" : "原文章节"}</div>
                        </div>
                        <div className="drama-stat">
                            <div className="drama-stat-value">{formatCount(selectedWords)}</div>
                            <div className="drama-stat-label">字</div>
                        </div>
                        <div className="drama-stat">
                            <div className="drama-stat-value">{estimate && selectedIndexes.length ? `≈${estimate.episodes}` : "—"}</div>
                            <div className="drama-stat-label">集</div>
                        </div>
                    </div>
                    {issues.length ? (
                        <div className="drama-issues">
                            {issues.map((issue) => (
                                <div key={issue.key} className={`drama-issue ${issue.blocking ? "is-blocking" : ""}`} role={issue.blocking ? "alert" : undefined}>
                                    <AlertTriangle className="size-3.5" />
                                    {issue.message}
                                </div>
                            ))}
                        </div>
                    ) : null}
                    {analysis.referenceText && <p className="drama-issue">{referenceTooLong ? "作品参考资料超出字数上限，请缩短后重新导入。" : "已识别作品参考资料，供角色、场景和道具提取。"}</p>}
                    <ChapterDirectory items={chapterItems} previewIndex={previewIndex} onPreview={setPreviewIndex} />
                </aside>

                {/* 中：风格与审阅，下方原文预览 */}
                <main className="drama-compose-main thin-scrollbar">
                    <section aria-label="制作路线">
                        <div className="drama-section-title">
                            <h2>制作路线</h2>
                            {recommendation && <span>起始方案：{recommendation.name}（平台推荐）</span>}
                        </div>
                        <div className="drama-review-modes" role="group" aria-label="选择制作路线">
                            {PRODUCTION_ROUTES.map((route) => (
                                <button
                                    key={route.title}
                                    type="button"
                                    className="drama-review-mode"
                                    aria-pressed={route === productionRoute}
                                    onClick={() => {
                                        setMediaMode(route.media);
                                        setReviewMode(route.review);
                                    }}
                                >
                                    <span className="drama-radio" aria-hidden />
                                    <span>
                                        <strong>{route.title}</strong>
                                        <span>{route.detail}</span>
                                    </span>
                                </button>
                            ))}
                        </div>
                        <details className="drama-route-options">
                            <summary>自定义生成与审阅{!productionRoute && ` · ${REVIEW_LABELS[reviewMode]}`}</summary>
                            <div className="grid gap-2 sm:grid-cols-2">
                                <label>
                                    媒体生成
                                    <Select
                                        className="w-full"
                                        aria-label="媒体生成"
                                        value={mediaMode}
                                        onChange={setMediaMode}
                                        options={(Object.keys(MEDIA_MODE_LABEL) as DramaMediaMode[]).map((value) => ({ value, label: value === "manual" ? "手动放行" : "自动生成" }))}
                                    />
                                </label>
                                <label>
                                    审阅方式
                                    <Select className="w-full" aria-label="审阅方式" value={reviewMode} onChange={setReviewMode} options={(Object.keys(REVIEW_LABELS) as DramaReviewMode[]).map((value) => ({ value, label: REVIEW_LABELS[value] }))} />
                                </label>
                            </div>
                        </details>
                    </section>
                    <section>
                        <div className="drama-section-title">
                            <h2>素材与分集</h2>
                            <span>{sourceFormat === "novel" ? "选择章节组织和对白处理方式" : "剧本与分镜每个标题就是一集，台词逐字保留"}</span>
                        </div>
                        <div className="grid gap-3">
                            <SourceFormatPicker value={sourceFormat} onChange={chooseSourceFormat} row />
                            {sourceFormat === "storyboard" && (
                                <label className="drama-import-toggle">
                                    <input type="checkbox" checked={passthrough} onChange={(event) => setPassthrough(event.target.checked)} />
                                    直通保真导入
                                </label>
                            )}
                            {sourceFormat === "novel" && <NovelDialogueField value={novelDialogueMode} onChange={setNovelDialogueMode} />}
                            {sourceFormat === "novel" ? (
                                <div className="drama-media-modes is-row is-two" role="radiogroup" aria-label="分集方式">
                                    {EPISODE_MODES.map((mode) => (
                                        <button key={mode.value} type="button" role="radio" aria-checked={chapterMode === mode.value} className="drama-media-mode" onClick={() => setChapterMode(mode.value)}>
                                            <span className="drama-radio" />
                                            <span>
                                                <strong>
                                                    {mode.title}
                                                    {mode.value === "chapter" ? <em>推荐</em> : null}
                                                </strong>
                                                <span>{mode.detail}</span>
                                            </span>
                                        </button>
                                    ))}
                                </div>
                            ) : null}
                            {sourceFormat === "novel" && perEpisode ? (
                                <EpisodeGroupField
                                    value={groupSize}
                                    onChange={setGroupSize}
                                    chapterCount={analysis.chapters.length}
                                    error={oversizedGroup ? `${oversizedGroup.label}合计 ${formatCount(oversizedGroup.chars)} 字，每集原文不超过 ${formatCount(EPISODE_GROUP_CHARS)} 字，请减少每集章数` : undefined}
                                />
                            ) : null}
                        </div>
                    </section>
                    <section>
                        <div className="drama-section-title">
                            <h2>剧集类型</h2>
                        </div>
                        <div className="drama-media-modes is-row is-two" role="radiogroup" aria-label="剧集类型">
                            {DRAMA_TYPE_OPTIONS.map(({ value, label, detail }) => (
                                <button key={value} type="button" role="radio" aria-checked={dramaType === value} className="drama-media-mode" disabled={create.isPending} onClick={() => selectDramaType(value)}>
                                    <strong>{label}</strong>
                                    <span>{detail}</span>
                                </button>
                            ))}
                        </div>
                        {dramaType === "narration" ? <p>当前类型为解说漫，可保留或改选。</p> : null}
                    </section>
                    <DramaStylePicker
                        value={styleId || ""}
                        dramaType={dramaType}
                        disabled={create.isPending}
                        onChange={(id) => {
                            const selected = findDramaStyle(id);
                            if (selected) selectPreset(selected);
                        }}
                    />
                    <div className="drama-workflow-style-library-actions flex gap-2">
                        <Button size="small" disabled={create.isPending} onClick={() => setLibraryOpen(true)}>
                            风格库 / 我的风格
                        </Button>
                        <Button size="small" disabled={create.isPending} aria-pressed={customStyle} onClick={() => setCustomStyle((current) => !current)}>
                            自定义风格
                        </Button>
                    </div>
                    {customStyle ? (
                        <div className="grid gap-2">
                            <Input
                                aria-label="风格名称"
                                value={styleSettings.styleName}
                                maxLength={60}
                                disabled={create.isPending}
                                onChange={(event) => setStyleSettings((current) => ({ ...current, styleId: undefined, styleName: event.target.value, styleSelection: { mode: "custom" } }))}
                            />
                            <Input.TextArea
                                aria-label="风格说明"
                                value={styleSettings.stylePrompt}
                                disabled={create.isPending}
                                autoSize={{ minRows: 3, maxRows: 8 }}
                                count={{ max: DRAMA_STYLE_PROMPT_MAX_LENGTH, show: true, strategy: (value) => Array.from(value).length }}
                                onChange={(event) => setStyleSettings((current) => ({ ...current, styleId: undefined, stylePrompt: event.target.value, styleSelection: { mode: "custom" } }))}
                            />
                        </div>
                    ) : null}
                    {styleIssue ? (
                        <p className="drama-cfg-note" role="alert">
                            {styleIssue}
                        </p>
                    ) : null}
                    <CanvasStylePickerModal
                        open={libraryOpen && !create.isPending}
                        onClose={() => setLibraryOpen(false)}
                        onSelect={(preset) => {
                            setStyleSettings({ styleName: preset.title, stylePrompt: dramaLibraryStyleInstructions(preset), styleSelection: { mode: "custom" } });
                            setCustomStyle(true);
                            setLibraryOpen(false);
                        }}
                    />
                    <section>
                        <div className="drama-section-title">
                            <h2>文字步骤</h2>
                            <span>每一步可以单独设置思考意图、文本模型和写作技能；思考档位按实际使用模型归一</span>
                        </div>
                        <DramaTextSteps
                            models={resolvedModels}
                            onModelsChange={(patch) => setModels((current) => ({ ...current, ...patch }))}
                            skills={{ bible: bibleSkill, plan: planSkill, script: scriptSkill, prompt: promptSkill }}
                            onSkillChange={(step, value) => ({ bible: setBibleSkill, plan: setPlanSkill, script: setScriptSkill, prompt: setPromptSkill })[step](value)}
                            onDirectorPreset={(preset) => {
                                setBibleSkill(preset.bible);
                                setPlanSkill(preset.plan);
                                setScriptSkill(preset.script);
                                setPromptSkill(preset.prompt);
                            }}
                            textThinking={textThinking}
                            onThinkingChange={(step, level) => setTextThinking((current) => ({ ...current, [step]: level === "auto" ? undefined : level }))}
                        />
                    </section>
                    <section>
                        <div className="drama-section-title">
                            <h2>参考图</h2>
                            <span>参考图是每个镜头保持人物一致的锚点；角色、道具、场景可以用不同的图片模型与分辨率，开工后也能在设置里改</span>
                        </div>
                        <div className="grid gap-3">
                            <DramaAssetImageModels
                                models={resolvedModels}
                                onModelsChange={(patch) => setModels((current) => ({ ...current, ...patch }))}
                                resolutions={assets ? { resolution: assets.resolution, propResolution: assets.propResolution, sceneResolution: assets.sceneResolution } : undefined}
                                onResolutionChange={(field, value) => {
                                    if (assets) setAssetDraft({ ...assets, [field]: value });
                                }}
                            />
                            <AssetSchemePicker value={assets} onChange={setAssetDraft} sample={{ style: styleSnapshot.stylePrompt, characterName: "主角", sceneName: "主场景" }} layout="compact" imageModel={imageOption} />
                        </div>
                    </section>
                    <section>
                        <div className="drama-section-title">
                            <h2>分镜规则</h2>
                            <span>决定剧情段多长、段内镜头节奏、台词密度、表演与运镜</span>
                        </div>
                        <StoryboardRules
                            value={storyboard}
                            onChange={setStoryboard}
                            episodeSeconds={episodeSeconds}
                            maxVideoSeconds={videoOption?.maxVideoSeconds}
                            videoDuration={videoOption?.videoDuration}
                            videoModelLabel={resolvedModels?.video?.label}
                        />
                    </section>
                    {previewChapter ? (
                        <section className="drama-compose-preview">
                            <div className="drama-section-title">
                                <h2>{previewChapter.title}</h2>
                                <span>原文预览 · {formatCount(previewChapter.words)} 字</span>
                            </div>
                            <div className="drama-compose-text thin-scrollbar">
                                {previewChapter.text.slice(0, 6000)}
                                {previewChapter.text.length > 6000 ? "……" : ""}
                            </div>
                        </section>
                    ) : null}
                </main>

                {/* 右：作品设置与启动 */}
                <aside className="drama-compose-side">
                    <div className="drama-compose-side-scroll thin-scrollbar">
                        <label className="block">
                            <div className="drama-option-label">作品名称</div>
                            <Input size="large" value={name} maxLength={80} onChange={(event) => setName(event.target.value)} placeholder="作品名称" />
                        </label>
                        <div>
                            <div className="drama-option-label">画幅</div>
                            <div className="drama-ratio-group" role="group" aria-label="画幅">
                                {RATIOS.map((ratio) => (
                                    <button key={ratio.value} type="button" className="drama-ratio" aria-pressed={aspectRatio === ratio.value} onClick={() => setAspectRatio(ratio.value)}>
                                        <span className="drama-ratio-shape" style={{ width: ratio.w, height: ratio.h }} />
                                        {ratio.label}
                                    </button>
                                ))}
                            </div>
                        </div>
                        <div className="grid grid-cols-2 gap-3">
                            <div className="block">
                                <div className="drama-option-label">单集时长</div>
                                <EpisodeDurationInput label={episodeDurationLabel(storyboard?.shotCountMode)} value={episodeSeconds} onChange={setEpisodeSeconds} />
                            </div>
                            <label className="block">
                                <div className="drama-option-label">对白语言</div>
                                <Select className="w-full" value={language} onChange={setLanguage} options={LANGUAGES.map((value) => ({ value, label: value }))} />
                            </label>
                        </div>
                        <div>
                            <WorldNotesField value={worldNotes} onChange={setWorldNotes} />
                            <DramaSoundField value={soundMode} onChange={setSoundMode} supported={videoOption?.generateAudio} />
                            <div className="drama-option-label">段落衔接</div>
                            <div className="drama-media-modes" role="radiogroup" aria-label="段落衔接">
                                {(Object.keys(VIDEO_CONTINUITY_LABEL) as DramaVideoContinuity[]).map((mode) => (
                                    <button key={mode} type="button" role="radio" aria-checked={videoContinuity === mode} className="drama-media-mode" onClick={() => setVideoContinuity(mode)}>
                                        <span className="drama-radio" />
                                        <span>
                                            <strong>{VIDEO_CONTINUITY_LABEL[mode].title}</strong>
                                            <span>{VIDEO_CONTINUITY_LABEL[mode].detail}</span>
                                        </span>
                                    </button>
                                ))}
                            </div>
                            {tailFrameProblem ? (
                                <p className="drama-cfg-note" role="alert">
                                    当前视频模型不支持图生视频，无法尾帧续接；请改用并行出片或换模型。
                                </p>
                            ) : null}
                        </div>
                        <section className="drama-compose-models" aria-label="制作模型">
                            <div className="drama-compose-models-head">
                                <Cpu className="size-4 text-[var(--workspace-accent)]" />
                                <strong>制作模型</strong>
                                <span>{catalogQuery.isLoading ? "正在读取可用模型…" : "已自动选好，可按需更换"}</span>
                            </div>
                            {(Object.keys(CAPABILITY_LABEL) as DramaCapability[]).map((capability) => (
                                <div key={capability} className="drama-compose-model-row">
                                    <span>{CAPABILITY_LABEL[capability]}</span>
                                    <DramaModelPicker
                                        capability={capability}
                                        size="sm"
                                        showPrice={false}
                                        aspectRatio={aspectRatio}
                                        value={resolvedModels?.[capability]}
                                        placeholder={`选择${CAPABILITY_LABEL[capability]}模型`}
                                        onChange={(choice) => {
                                            setModels((current) => ({ ...current, [capability]: choice }));
                                            if (capability !== "video" || !catalogQuery.data) return;
                                            const next = catalogQuery.data.options.video?.find((option) => dramaChoiceKey(option.choice) === dramaChoiceKey(choice));
                                            if (!next) return;
                                            // 模型与分辨率一起更新：新模型支持就保留，不支持就回到它的默认档。
                                            setVideoResolution((current) => dramaResolutionAfterModelChange(next, current));
                                        }}
                                    />
                                </div>
                            ))}
                            <div className="drama-compose-model-row">
                                <span>视频分辨率</span>
                                <VideoResolutionField option={videoOption} value={videoResolution} onChange={setVideoResolution} />
                            </div>
                            {videoRatioProblem ? (
                                <p className="drama-cfg-note" role="alert">
                                    当前视频模型{videoRatioProblem}，请换模型或改画幅。
                                </p>
                            ) : null}
                            {videoResolutionProblem ? (
                                <p className="drama-cfg-note">
                                    当前视频模型{videoResolutionProblem}，实际按模型默认{videoOption?.defaultVideoResolution ? ` ${formatVideoResolutionLabel(videoOption.defaultVideoResolution)}` : ""}出片。
                                </p>
                            ) : null}
                            {videoOption?.generateAudio === false ? <p className="drama-cfg-note">当前视频模型不同步生成声音，剧情段视频没有对白与音效。</p> : null}
                        </section>
                        <div className="drama-field">
                            <div className="drama-field-label">
                                <span>预算上限</span>
                                <small>留空或 0 为不限，达到后自动暂停</small>
                            </div>
                            <InputNumber className="!w-full" min={0} precision={0} value={budgetCredits} onChange={setBudgetOverride} suffix="积分" aria-label="预算上限" />
                        </div>
                        {unavailableCapabilities.length ? (
                            <p className="flex items-start gap-2 text-[var(--fs-tiny)] leading-5 text-[var(--status-error)]">
                                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                                还没有可用的{unavailableCapabilities.map((capability) => CAPABILITY_LABEL[capability]).join("、")}模型，请联系管理员在后台开通。
                            </p>
                        ) : null}
                        {noFittingVideo ? (
                            <p className="flex items-start gap-2 text-[var(--fs-tiny)] leading-5 text-[var(--status-error)]">
                                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                                {videoContinuity !== "parallel" ? `没有能按 ${aspectRatio} 尾帧续接出片的视频模型，请换画幅、改用并行出片或联系管理员。` : `没有能按 ${aspectRatio} 出片的视频模型，请换画幅或联系管理员。`}
                            </p>
                        ) : null}
                    </div>
                    <footer className="drama-compose-launch">
                        <div className="drama-compose-estimate">
                            <div>
                                <b>{estimate ? `${estimate.episodes} 集` : "—"}</b>
                                <span>约 {estimate?.durationMinutes ?? "—"} 分钟</span>
                            </div>
                            <div>
                                <b>{estimate ? formatCount(estimate.shots) : "—"}</b>
                                <span>镜头</span>
                            </div>
                            <div title={estimate?.priced ? `预计积分 ${formatCredits(estimate.minMicrocredits)}–${formatCredits(estimate.maxMicrocredits)}` : undefined}>
                                <b className="is-wrap">{estimate?.priced ? `${formatCredits(estimate.minMicrocredits)}–${formatCredits(estimate.maxMicrocredits)}` : "—"}</b>
                                <span>预计积分</span>
                            </div>
                        </div>
                        {mediaMode === "manual" ? (
                            <div className="text-[var(--fs-tiny)] text-foreground/50">开工只消耗文本模型费用；剧本、设定与段提示词确认后，再逐集生成参考图与视频</div>
                        ) : reviewMode === "sample" && estimate?.priced ? (
                            <div className="text-[var(--fs-tiny)] text-foreground/50">先做第 1 集样片，约 {formatCredits(estimate.sampleMicrocredits)} 积分，确认后再跑全剧</div>
                        ) : null}
                        {estimate?.note ? <div className="text-[var(--fs-micro)] text-foreground/40">{estimate.note}</div> : null}
                        {!selectedIndexes.length ? <div className="text-[var(--fs-tiny)] text-[var(--status-error)]">请先导入正文</div> : null}
                        <Button type="primary" size="large" block icon={<Play className="size-4" />} disabled={!canStart} loading={create.isPending && create.variables === true} onClick={() => create.mutate(true)}>
                            {productionRoute?.start ?? (mediaMode === "manual" ? "开始改编剧本与分镜" : "按自定义路线开工")}
                        </Button>
                        <Button size="large" block disabled={!canSaveDraft} loading={create.isPending && create.variables === false} onClick={() => create.mutate(false)}>
                            保存为草稿
                        </Button>
                    </footer>
                </aside>
            </div>
        </WorkspacePage>
    );
}

function ChapterDirectory({ items, previewIndex, onPreview }: { items: Array<{ key: string; title: string; words: number; warn: boolean }>; previewIndex: number; onPreview: (index: number) => void }) {
    const listRef = useRef<HTMLDivElement>(null);
    const virtualizer = useVirtualizer({ count: items.length, getScrollElement: () => listRef.current, estimateSize: () => 34, overscan: 12 });
    return (
        <nav className="drama-chapter-pick" aria-label="原文章节目录">
            <div ref={listRef} className="drama-chapter-list thin-scrollbar">
                <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
                    {virtualizer.getVirtualItems().map((row) => {
                        const item = items[row.index];
                        return (
                            <button
                                key={item.key}
                                type="button"
                                className={`drama-chapter-row absolute left-0 top-0 ${item.warn ? "is-warn" : ""}`}
                                style={{ height: row.size, transform: `translateY(${row.start}px)` }}
                                aria-current={previewIndex === row.index ? "true" : undefined}
                                onClick={() => onPreview(row.index)}
                            >
                                <span className="is-num">{String(row.index + 1).padStart(3, "0")}</span>
                                <span className="truncate text-left" title={item.title}>
                                    {item.title}
                                </span>
                                <span className="is-count">{formatCount(item.words)}</span>
                            </button>
                        );
                    })}
                </div>
            </div>
        </nav>
    );
}
