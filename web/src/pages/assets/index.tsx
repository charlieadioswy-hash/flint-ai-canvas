import { addLibraryImage } from "@/services/library-image-upload";
import { workspacePath, workspaceTeamId } from "@/lib/workspace-routes";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { uploadImage } from "@/services/image-storage";
import { assetStorageUsageQueryKey, AssetStorageUsage } from "./asset-storage-usage";
import { readFileAsDataUrl, readImageMeta, formatBytes } from "@/lib/image-utils";
import { uploadMediaFile } from "@/services/file-storage";
import { exportAssets, readAssetPackage } from "./asset-transfer";
import { WorkspacePage, CollectionGrid, PaginationBar } from "@/components/layout/workspace-page";
import { Trash2, RotateCcw, Plus, Images, FolderOpen, FileUp, Upload, Download, MoreHorizontal, LayoutGrid, FolderPlus, PencilLine, AlertTriangle, ShieldCheck } from "lucide-react";
import { ListSearchInput } from "@/components/ui/base/list-search-input";
import { Star, Search, ListChecks, ChevronDown } from "lucide-react";
import "./gallery.css";
import { Select } from "@/components/ui/base/select";
import { AssetsBatchBar, AssetDrawer } from "./asset-library-panels";
import { DeleteButton } from "@/components/ui/base/buttons/delete-button";
import { cn } from "@/lib/utils";
import { WorkspaceNoResultsState, WorkspaceState } from "@/components/layout/workspace-state";
import { AssetCard } from "./asset-library-cards";
import { resourceStorageTitle, resourceStorageLabel } from "@/lib/canvas/resource-storage-status";
import { AssetBatchUploadModal } from "./asset-batch-upload-modal";
import { AssetModelDownloadModal } from "./asset-model-download-modal";
import { AssetRenameModal } from "./asset-rename-modal";
import { assetGridCardMinWidth, type AssetGridDensity, assetGridDensityOptions, parseAssetGridDensity } from "./asset-grid-density";
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Form, Popconfirm, Button, Checkbox, Dropdown, Input, Modal, Space, Tag, Typography, Progress } from "antd";
import { createOfficialAssetRecommendation } from "@/services/api/official-asset-recommendations";
import { useNavigate } from "react-router";
import { useTranslation } from "react-i18next";
import { translate } from "@/i18n";
import { ArkCertifyModal } from "./ark-certify-modal";
import { arkPortraitOverviewQueryKey, getArkPortraitOverview } from "@/services/api/ark-portraits";
import { useArkLibraryReconcile } from "@/hooks/use-ark-library-reconcile";
import { useCopyText } from "@/hooks/use-copy-text";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { arkAssetProcessing, arkLibraryProgressMap } from "@/lib/ark-assets";
import { ARK_ASSET_CATEGORY, ASSET_ASSIGNABLE_CATEGORY_OPTIONS, ASSET_CATEGORY_LABELS, ASSET_CATEGORY_OPTIONS, defaultAssetCategoryForKind, normalizeAssetCategory } from "@/lib/asset-category";
import { downloadBrowserMedia } from "@/services/browser-download";
import { flushAssetStorePersistence, useAssetStore, type AssetCategory, type AssetKind, type ImageAsset, type ModelAsset } from "@/stores/use-asset-store";
import {
    loadAssetLibraryPage,
    loadAssetsForUse,
    saveRemoteUserDataNow,
    localSavedRemotePendingMessage,
    deleteAssetsWithRemoteSync,
    deleteAssetWithRemoteSync,
    emptyAssetTrashWithRemoteSync,
    ensureAssetAvailableForRecommendation,
} from "@/services/user-data-sync";
import { useUserStore } from "@/stores/use-user-store";
import { createAssetFolder, deleteAssetFolder, listAssetFolders, listRemoteAssetsPage, updateAssetFolder, type AssetFolder, moveRemoteAssetsToFolder } from "@/services/api/user-data";
import { assetCountMap, assetSearchText, assetKindIcons, type LibraryAsset } from "./asset-library-format";
import { selectAssetIds } from "./asset-library-selection";
import { TeamAssetShareModal } from "@/components/assets/team-asset-share-modal";

export { ASSET_GRID_DENSITY_KEY, type LibraryAsset, assetKindIcons } from "./asset-library-format";

type AssetFormValues = {
    category: AssetCategory;
    folderId?: string;
    title: string;
    coverUrl: string;
    tags: string[];
};

type ImageDraft = ImageAsset["data"] | null;

const kindOptions = [
    {
        get label() {
            return translate("library.assets.kind.all");
        },
        value: "all",
    },
    {
        get label() {
            return translate("library.assets.kind.image");
        },
        value: "image",
    },
    {
        get label() {
            return translate("library.assets.kind.video");
        },
        value: "video",
    },
    {
        get label() {
            return translate("library.assets.kind.audio");
        },
        value: "audio",
    },
    {
        get label() {
            return translate("library.assets.kind.model");
        },
        value: "model",
    },
    {
        get label() {
            return translate("library.assets.kind.entity");
        },
        value: "entity",
    },
];

const categoryOptions = [
    {
        get label() {
            return translate("library.assets.allCategories");
        },
        value: "all",
    },
    ...ASSET_CATEGORY_OPTIONS,
];
// 方舟认证分类只能由认证结果写入：未认证素材从可选分类里排除，已认证素材只展示锁定的方舟认证分类。
const arkLockedCategoryOptions = [{ label: ASSET_CATEGORY_LABELS[ARK_ASSET_CATEGORY], value: ARK_ASSET_CATEGORY }];
const ASSET_LIBRARY_QUERY_KEY = ["asset-library"] as const;
const ASSET_FOLDER_QUERY_KEY = ["asset-folders"] as const;
type AssetFolderFilter = "all" | "uncategorized" | string;

export default function AssetsPage() {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const navigate = useNavigate();
    const [certifyingAsset, setCertifyingAsset] = useState<ImageAsset | null>(null);
    const queryClient = useQueryClient();
    const copyText = useCopyText();
    const [form] = Form.useForm<AssetFormValues>();
    const coverInputRef = useRef<HTMLInputElement>(null);
    const imageInputRef = useRef<HTMLInputElement>(null);
    const assetInputRef = useRef<HTMLInputElement>(null);
    const modelInputRef = useRef<HTMLInputElement>(null);
    const assets = useAssetStore((state) => state.assets);
    const addAsset = useAssetStore((state) => state.addAsset);

    const updateAsset = useAssetStore((state) => state.updateAsset);
    const userId = useUserStore((state) => state.user?.id || "");
    const teamsEnabled = useUserStore((state) => state.features.teamsEnabled) && !workspaceTeamId;
    const retentionDays = useUserStore((state) => (workspaceTeamId ? 0 : (state.runtimeLimits.recycleBinRetentionDays ?? 30)));
    // 方舟审核由服务端定时刷新；有审核中的素材时降频轮询概览，让认证角标跟上结果。
    const arkQuery = useQuery({
        queryKey: arkPortraitOverviewQueryKey,
        queryFn: ({ signal }) => getArkPortraitOverview(signal),
        enabled: Boolean(userId) && !workspaceTeamId,
        staleTime: 60_000,
        refetchInterval: (query) => (query.state.data?.groups.some((group) => group.owned && group.assets.some((asset) => arkAssetProcessing(asset.status))) ? 30_000 : false),
    });
    const arkEnabled = Boolean(arkQuery.data?.enabled);
    const arkProgress = useMemo(() => arkLibraryProgressMap(arkQuery.data), [arkQuery.data]);
    useArkLibraryReconcile(arkQuery.data);
    const [viewMode, setViewMode] = useState<"library" | "trash">("library");
    const [keyword, setKeyword] = useState("");
    const [kindFilter, setKindFilter] = useState<AssetKind | "all">("all");
    const [categoryFilter, setCategoryFilter] = useState<AssetCategory | "all">("all");
    const [folderFilter, setFolderFilter] = useState<AssetFolderFilter>("all");
    const [page, setPage] = useState(1);
    const [pageSize, setPageSize] = useState(40);
    const [gridDensity, setGridDensity] = useState<AssetGridDensity>(8);
    const [editingAsset, setEditingAsset] = useState<LibraryAsset | null>(null);
    const [renamingAsset, setRenamingAsset] = useState<LibraryAsset | null>(null);
    const [isAssetOpen, setIsAssetOpen] = useState(false);
    const [previewAsset, setPreviewAsset] = useState<LibraryAsset | null>(null);
    const [modelDownload, setModelDownload] = useState<{ asset: ModelAsset; ownerId: string } | null>(null);
    const [deletingAsset, setDeletingAsset] = useState<LibraryAsset | null>(null);
    const [archivingAsset, setArchivingAsset] = useState<LibraryAsset | null>(null);
    const [selectedIds, setSelectedIds] = useState<string[]>([]);
    const [teamShareIds, setTeamShareIds] = useState<string[] | null>(null);
    const [selecting, setSelecting] = useState(false);
    const selectionAnchor = useRef<string | undefined>(undefined);
    const [batchWorking, setBatchWorking] = useState(false);
    const [batchDeleteOpen, setBatchDeleteOpen] = useState(false);
    const [batchArchiveOpen, setBatchArchiveOpen] = useState(false);
    const [batchUploadOpen, setBatchUploadOpen] = useState(false);
    const [folderEditor, setFolderEditor] = useState<AssetFolder | "new" | null>(null);
    const [folderName, setFolderName] = useState("");
    const [folderSaving, setFolderSaving] = useState(false);
    const [recommendation, setRecommendation] = useState<{ asset: LibraryAsset; ownerId: string } | null>(null);
    const recommendAsset = recommendation?.ownerId === userId ? recommendation.asset : null;
    const [recommendConsent, setRecommendConsent] = useState(false);
    const [recommendNote, setRecommendNote] = useState("");
    const [recommendSaving, setRecommendSaving] = useState(false);

    const [imageDraft, setImageDraft] = useState<ImageDraft>(null);
    const [imageFile, setImageFile] = useState<File | null>(null);
    const [imageUploading, setImageUploading] = useState(false);
    const [imageUploadProgress, setImageUploadProgress] = useState<{ phase: "uploading" | "confirming"; percent?: number } | null>(null);
    const coverUrl = Form.useWatch("coverUrl", form) || "";
    const debouncedKeyword = useDebouncedValue(keyword.trim(), 250);

    const foldersQuery = useQuery({
        queryKey: ASSET_FOLDER_QUERY_KEY,
        queryFn: () => listAssetFolders(),
        enabled: Boolean(userId),
    });
    const [searching, setSearching] = useState(false);
    const [onlyStars, setOnlyStars] = useState(false);
    const starKey = `flint:asset-stars:${userId}`;
    const [revision, refreshStars] = useState(0);
    const stars = useMemo(() => {
        try {
            return new Set<string>(JSON.parse(localStorage.getItem(starKey) || "[]"));
        } catch {
            return new Set<string>();
        }
    }, [starKey, revision]);
    function toggleStar(id: string) {
        const next = new Set(stars);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        try {
            localStorage.setItem(starKey, JSON.stringify([...next]));
            refreshStars((n) => n + 1);
        } catch {
            message.error("无法保存收藏，请检查浏览器存储权限");
        }
    }
    useEffect(() => {
        if (!onlyStars || !userId) return;
        const known = new Set(useAssetStore.getState().assets.map((asset) => asset.id));
        const missing = [...stars].filter((id) => !known.has(id));
        if (missing.length) void loadAssetsForUse(missing).catch(() => message.error("部分收藏加载失败，请稍后重试"));
    }, [onlyStars, stars, userId]);
    const folders = foldersQuery.data?.folders || [];

    const allLibraryAssets = useMemo(() => assets, [assets]);
    const activeAssets = useMemo(() => allLibraryAssets.filter((asset) => asset.kind !== "text" && asset.status !== "archived" && asset.metadata?.libraryVisibility !== "screen-process"), [allLibraryAssets]);
    const trashAssets = useMemo(() => allLibraryAssets.filter((asset) => asset.status === "archived"), [allLibraryAssets]);
    const validAssets = viewMode === "trash" ? trashAssets : activeAssets;
    const isFilteredTrash = viewMode === "trash" && (Boolean(keyword.trim()) || folderFilter !== "all");
    const filteredAssets = useMemo(() => {
        const query = keyword.trim().toLowerCase();
        return validAssets.filter((asset) => {
            if (onlyStars && !stars.has(asset.id)) return false;
            if (kindFilter !== "all" && asset.kind !== kindFilter) return false;
            if (categoryFilter !== "all" && (asset.category || "other") !== categoryFilter) return false;
            if (folderFilter === "uncategorized" && asset.folderId) return false;
            if (folderFilter !== "all" && folderFilter !== "uncategorized" && asset.folderId !== folderFilter) return false;
            if (!query) return true;
            return assetSearchText(asset).includes(query);
        });
    }, [validAssets, keyword, kindFilter, categoryFilter, folderFilter, onlyStars, stars]);

    const archivedTotalQuery = useQuery({
        queryKey: [...ASSET_LIBRARY_QUERY_KEY, userId, "archived-total"],
        queryFn: ({ signal }) => loadAssetLibraryPage({ page: 1, pageSize: 1, status: "archived", signal }),
        enabled: Boolean(userId),
    });
    const trashCount = archivedTotalQuery.data?.total ?? trashAssets.length;

    const assetPageQuery = useQuery({
        queryKey: [...ASSET_LIBRARY_QUERY_KEY, userId, page, pageSize, viewMode, kindFilter, categoryFilter, folderFilter, debouncedKeyword],
        queryFn: async ({ signal }) => {
            const options = {
                page,
                pageSize,
                status: viewMode === "trash" ? "archived" : "active",
                kind: kindFilter === "all" ? undefined : kindFilter,
                category: categoryFilter === "all" ? undefined : categoryFilter,
                folderId: folderFilter !== "all" && folderFilter !== "uncategorized" ? folderFilter : undefined,
                uncategorized: folderFilter === "uncategorized",
                query: debouncedKeyword || undefined,
                signal,
            };
            if (viewMode === "trash" || kindFilter !== "all") return loadAssetLibraryPage(options);
            // The API supports one kind at a time. Preserve server order and page boundaries for legacy libraries.
            const current = await loadAssetLibraryPage(options);
            if (current.kindCounts && !current.kindCounts.text && !current.assets.some((a) => a.kind === "text")) return current;
            const textCount = await loadAssetLibraryPage({ ...options, page: 1, pageSize: 1, kind: "text" });
            if (!textCount.total) return current;
            const total = Math.max(0, current.total - textCount.total);
            const first = page === 1 ? current : await loadAssetLibraryPage({ ...options, page: 1 });
            const media = first.assets.filter((a) => a.kind !== "text");
            const end = Math.min(page * pageSize, total);
            for (let next = 2; media.length < end && (next - 1) * pageSize < first.total; next++) {
                const chunk = await loadAssetLibraryPage({ ...options, page: next });
                media.push(...chunk.assets.filter((a) => a.kind !== "text"));
            }
            return { ...first, total, assets: media.slice((page - 1) * pageSize, end) };
        },
        enabled: Boolean(userId),
        placeholderData: (previous, previousQuery) => (previousQuery?.queryKey[1] === userId && previousQuery.queryKey[4] === viewMode ? previous : undefined),
    });

    const localVisibleAssets = useMemo(() => {
        const start = (page - 1) * pageSize;
        return filteredAssets.slice(start, start + pageSize);
    }, [filteredAssets, page, pageSize]);
    // 远端成功且本页有可展示素材时用远端。真正的空结果保持空页。
    // 仅在「远端空、本地仍有筛选结果」或「远端总数>0 但本页全是被排除的 entity」时回退本地。
    const remotePageAssets = useMemo(() => assetPageQuery.data?.assets || [], [assetPageQuery.data?.assets]);
    const remoteTotal = assetPageQuery.data?.total ?? 0;
    const remoteReady = assetPageQuery.isSuccess && assetPageQuery.data !== undefined;
    const preferLocalUnsynced = remoteReady && remoteTotal === 0 && localVisibleAssets.length > 0;
    const remoteEntityOnlyPage = remoteReady && remotePageAssets.length === 0 && remoteTotal > 0;
    const useRemotePage = !onlyStars && remoteReady && !preferLocalUnsynced && !remoteEntityOnlyPage && (remotePageAssets.length > 0 || remoteTotal === 0);
    const visibleAssets = useMemo(() => (useRemotePage ? remotePageAssets : localVisibleAssets), [useRemotePage, remotePageAssets, localVisibleAssets]);
    const visibleAssetIds = useMemo(() => visibleAssets.map((asset) => asset.id), [visibleAssets]);
    const allFilteredSelected = visibleAssetIds.length > 0 && visibleAssetIds.every((id) => selectedIds.includes(id));
    const selectionMode = selecting || selectedIds.length > 0;
    const totalAssets = useRemotePage ? remoteTotal : filteredAssets.length;
    // 分类统计由服务端按状态汇总，与当前页是否回退到本地卡片无关。
    const kindCounts = useMemo(() => assetCountMap(kindOptions, assetPageQuery.data?.kindCounts, validAssets, (asset) => asset.kind), [assetPageQuery.data?.kindCounts, validAssets]);
    const categoryCounts = useMemo(() => assetCountMap(categoryOptions, assetPageQuery.data?.categoryCounts, validAssets, (asset) => asset.category || "other"), [assetPageQuery.data?.categoryCounts, validAssets]);
    const folderCounts = assetPageQuery.data?.folderCounts;
    const folderTotal = folderCounts ? Object.values(folderCounts).reduce((sum, count) => sum + count, 0) : validAssets.length;

    useEffect(() => {
        const maxPage = Math.max(1, Math.ceil(totalAssets / pageSize));
        setPage((value) => Math.min(value, maxPage));
    }, [pageSize, totalAssets]);

    useEffect(() => {
        setSelectedIds([]);
        setSelecting(false);
        selectionAnchor.current = undefined;
    }, [userId, viewMode, keyword, kindFilter, categoryFilter, folderFilter, onlyStars]);

    useEffect(() => {
        setModelDownload(null);
        setPreviewAsset(null);
        setRecommendation(null);
    }, [userId]);

    const selectAsset = (id: string, selected: boolean, range = false) => {
        if (batchWorking || assetPageQuery.isFetching) return;
        setSelecting(true);
        const anchorId = range ? selectionAnchor.current : undefined;
        setSelectedIds((current) => selectAssetIds(current, visibleAssetIds, id, selected, anchorId));
        selectionAnchor.current = id;
    };

    const folderSelectOptions = useMemo(() => [{ label: t("library.assets.uncategorized"), value: "" }, ...folders.map((folder) => ({ label: folder.name, value: folder.id }))], [folders, t]);

    const invalidateAssetLibrary = async () => {
        await Promise.all([queryClient.invalidateQueries({ queryKey: ASSET_LIBRARY_QUERY_KEY }), queryClient.invalidateQueries({ queryKey: ASSET_FOLDER_QUERY_KEY })]);
    };

    const saveFolder = async () => {
        const name = folderName.trim();
        if (!name || !folderEditor) return;
        setFolderSaving(true);
        try {
            if (folderEditor === "new") await createAssetFolder(name);
            else await updateAssetFolder(folderEditor.id, name);
            setFolderEditor(null);
            setFolderName("");
            await invalidateAssetLibrary();
            message.success(folderEditor === "new" ? t("library.assets.folder.created") : t("library.assets.folder.renamed"));
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("library.assets.folder.saveFailed"));
        } finally {
            setFolderSaving(false);
        }
    };

    const removeFolder = async (folder: AssetFolder) => {
        try {
            await deleteAssetFolder(folder.id);
            for (const asset of useAssetStore.getState().assets) {
                if (asset.folderId === folder.id) updateAsset(asset.id, { folderId: undefined });
            }
            await flushAssetStorePersistence();
            if (folderFilter === folder.id) setFolderFilter("all");
            setPage(1);
            await invalidateAssetLibrary();
            message.success(t("library.assets.folder.deleted", { name: folder.name }));
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("library.assets.folder.deleteFailed"));
            throw error;
        }
    };

    const moveAssetsToFolder = async (assetIds: string[], folderId: string) => {
        if (!assetIds.length) return;
        try {
            await moveRemoteAssetsToFolder(assetIds, folderId);
            assetIds.forEach((id) => updateAsset(id, { folderId: folderId || undefined }));
            await flushAssetStorePersistence();
            setSelectedIds([]);
            await invalidateAssetLibrary();
            message.success(t("library.assets.moved", { count: assetIds.length }));
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("library.assets.moveFailed"));
        }
    };

    const openCreate = () => {
        setEditingAsset(null);
        setImageDraft(null);
        setImageFile(null);
        setImageUploading(false);
        setImageUploadProgress(null);
        form.setFieldsValue({ category: "other", folderId: folderFilter !== "all" && folderFilter !== "uncategorized" ? folderFilter : "", title: "", coverUrl: "", tags: [] });
        setIsAssetOpen(true);
    };

    const openEdit = async (asset: LibraryAsset) => {
        let editableAsset = useAssetStore.getState().assets.find((item) => item.id === asset.id);
        // 服务端会直接改写素材（方舟认证通过后移入「方舟认证」分类）；列表里的版本更新时先刷新本机副本，避免拿旧版本编辑。
        const remoteNewer = Boolean(editableAsset && Date.parse(asset.updatedAt) > Date.parse(editableAsset.updatedAt));
        if (!editableAsset || remoteNewer) {
            try {
                // 分页卡片是轻量 DTO，编辑前补齐完整记录，避免保存时覆盖远端 metadata。
                await loadAssetsForUse([asset.id], remoteNewer ? { refresh: true } : undefined);
                editableAsset = useAssetStore.getState().assets.find((item) => item.id === asset.id);
            } catch (error) {
                message.error(error instanceof Error ? error.message : t("library.assets.detailFailed"));
                return;
            }
        }
        if (!editableAsset) {
            message.error(t("library.assets.detailFailed"));
            return;
        }
        if (editableAsset.kind !== "image") return;
        setEditingAsset(editableAsset);
        setImageFile(null);
        setImageUploading(false);
        setImageUploadProgress(null);
        setImageDraft(editableAsset.kind === "image" ? editableAsset.data : null);
        form.setFieldsValue({
            category: editableAsset.category || "other",
            folderId: editableAsset.folderId || "",
            title: editableAsset.title,
            coverUrl: editableAsset.coverUrl,
            tags: editableAsset.tags || [],
        });
        setIsAssetOpen(true);
    };

    const ensureAssetsInStore = async (assetIds: string[]) => {
        const missingIds = assetIds.filter((id) => !useAssetStore.getState().assets.some((asset) => asset.id === id));
        if (missingIds.length) await loadAssetsForUse(missingIds);
    };

    const saveAsset = async () => {
        const values = await form.validateFields();
        let imageData = imageDraft;
        if (imageFile) {
            setImageUploading(true);
            setImageUploadProgress({ phase: "uploading", percent: 0 });
            try {
                const image = await uploadImage(imageFile);
                setImageUploadProgress({ phase: "confirming" });
                imageData = { dataUrl: image.url, storageKey: image.storageKey, width: image.width, height: image.height, bytes: image.bytes, mimeType: image.mimeType };
                setImageDraft(imageData);
                setImageFile(null);
                void queryClient.invalidateQueries({ queryKey: assetStorageUsageQueryKey });
            } catch (error) {
                message.error(error instanceof Error ? error.message : t("library.assets.imageUploadFailed"));
                return;
            } finally {
                setImageUploading(false);
                setImageUploadProgress(null);
            }
        }

        // 方舟认证绑定认证时的图片文件：换图后认证失效，恢复认证前的分类，之后可以重新提交认证。
        const certification = editingAsset?.arkCertification;
        const previousStorageKey = editingAsset?.kind === "image" ? editingAsset.data.storageKey : undefined;
        const certificationLost = Boolean(certification && imageData && imageData.storageKey !== previousStorageKey);
        const keptCertification = certification && !certificationLost ? certification : undefined;
        const restoredCategory = normalizeAssetCategory(certification?.previousCategory, defaultAssetCategoryForKind("image"));
        const base = {
            title: values.title.trim(),
            category: certificationLost ? (restoredCategory === ARK_ASSET_CATEGORY ? defaultAssetCategoryForKind("image") : restoredCategory) : keptCertification ? ARK_ASSET_CATEGORY : values.category,
            folderId: values.folderId || undefined,
            status: editingAsset?.status || ("confirmed" as const),
            primaryVersionId: editingAsset?.primaryVersionId,
            coverUrl: values.coverUrl?.trim() || (imageData ? imageData.dataUrl : ""),
            tags: values.tags || [],
            source: editingAsset ? editingAsset.source : "手动添加",
            note: editingAsset?.note,
            arkAssetId: certificationLost ? undefined : editingAsset?.arkAssetId,
            arkCertification: keptCertification,
            metadata: editingAsset?.metadata || { source: "manual" },
        };

        if (!imageData) {
            message.error(t("library.assets.batch.chooseImages"));
            return;
        }
        const asset = { ...base, kind: "image" as const, data: imageData };
        if (editingAsset) updateAsset(editingAsset.id, asset);
        else {
            try {
                if (!(await addLibraryImage(asset))) {
                    message.info("当前目录和分类中已有这张图片，已跳过重复添加");
                    setIsAssetOpen(false);
                    return;
                }
            } catch (error) {
                message.error(error instanceof Error ? error.message : t("library.assets.imageUploadFailed"));
                return;
            }
        }

        await flushAssetStorePersistence();
        try {
            await saveRemoteUserDataNow([]);
            await invalidateAssetLibrary();
            message.success(editingAsset ? t("library.assets.updated") : t("library.assets.saved"));
        } catch (error) {
            message.warning(localSavedRemotePendingMessage(editingAsset ? t("library.assets.updatedLocal") : t("library.assets.savedLocal"), error));
        }
        setIsAssetOpen(false);
    };

    const readCoverFile = async (file?: File) => {
        if (!file) return;
        const dataUrl = await readFileAsDataUrl(file);
        form.setFieldValue("coverUrl", dataUrl);
    };

    const readImageFile = async (file?: File) => {
        if (!file || !file.type.startsWith("image/") || imageUploading) return;
        try {
            const dataUrl = await readFileAsDataUrl(file);
            const meta = await readImageMeta(dataUrl);
            setImageFile(file);
            const draft = { dataUrl, storageKey: "", width: meta.width, height: meta.height, bytes: file.size, mimeType: file.type || meta.mimeType };
            setImageDraft(draft);
            if (!form.getFieldValue("coverUrl")) form.setFieldValue("coverUrl", dataUrl);
            if (!form.getFieldValue("title")) form.setFieldValue("title", file.name);
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("library.assets.imageReadFailed"));
        }
    };

    const readModelFile = async (file?: File) => {
        if (!file || !/\.(glb|gltf)$/i.test(file.name)) return;
        const uploaded = await uploadMediaFile(file, "model");
        void queryClient.invalidateQueries({ queryKey: assetStorageUsageQueryKey });
        addAsset({
            kind: "model",
            title: file.name.replace(/\.(glb|gltf)$/i, ""),
            coverUrl: "",
            tags: ["3D模型"],
            source: "手动上传",
            data: { url: uploaded.url, storageKey: uploaded.storageKey, bytes: uploaded.bytes, mimeType: uploaded.mimeType, fileName: file.name },
            metadata: { source: "manual" },
        });
        // 直传失败时文件只落在本机，云端同步会重传；此时不能说成"已保存"。
        if (uploaded.pendingRemoteUpload) message.warning(uploaded.remoteUploadError ? t("library.assets.modelPendingWithError", { error: uploaded.remoteUploadError }) : t("library.assets.modelPending"));
        else message.success(t("library.assets.modelSaved"));
    };

    const copyAssetText = async (asset: LibraryAsset) => {
        if (asset.kind !== "text") return;
        copyText(asset.data.content, t("library.assets.textCopied"));
    };

    const downloadImage = async (asset: LibraryAsset) => {
        if (asset.kind === "model") {
            setModelDownload({ asset, ownerId: userId });
            return;
        }
        if (asset.kind !== "image" && asset.kind !== "video" && asset.kind !== "audio") return;
        const url = asset.kind === "image" ? asset.data.dataUrl : asset.data.url;
        const extension = asset.data.mimeType.split("/")[1] || "png";
        try {
            await downloadBrowserMedia({ storageKey: asset.data.storageKey, url, fileName: `${asset.title || "asset"}.${extension}` });
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("library.assets.downloadFailed"));
        }
    };

    const collectAllAssetIds = async (status: "active" | "archived") => {
        if (!userId)
            return useAssetStore
                .getState()
                .assets.filter((asset) => (asset.status === "archived") === (status === "archived"))
                .map((asset) => asset.id);
        // 先提交本机待保存素材，再固定完整集合；删除期间不继续翻页，避免页偏移漏项。
        await flushAssetStorePersistence();
        await saveRemoteUserDataNow([]);
        const ids = new Set<string>();
        for (let currentPage = 1; ; currentPage++) {
            if (useUserStore.getState().user?.id !== userId) throw new Error(t("library.assets.accountSwitched"));
            const result = await listRemoteAssetsPage({ page: currentPage, pageSize, status });
            if (useUserStore.getState().user?.id !== userId) throw new Error(t("library.assets.accountSwitched"));
            for (const asset of result.assets) ids.add(asset.id);
            if (!result.hasMore) return [...ids];
        }
    };

    const submitRecommendation = async () => {
        if (!recommendAsset || recommendSaving || !userId || workspaceTeamId) return;
        if (!recommendConsent) {
            message.error("请先确认素材使用授权");
            return;
        }
        setRecommendSaving(true);
        try {
            const session = captureUserSession();
            if (session.userId !== userId) throw new Error(t("library.assets.accountSwitched"));
            try {
                await ensureAssetAvailableForRecommendation(recommendAsset.id);
            } catch (error) {
                throw new Error(`素材尚未同步到云端，推荐未提交：${error instanceof Error ? error.message : "请检查网络后重试"}`);
            }
            assertCurrentUserSession(session);
            const result = await createOfficialAssetRecommendation({ assetId: recommendAsset.id, note: recommendNote.trim() || undefined, consentVersion: "commercial-use-v1" });
            assertCurrentUserSession(session);
            if (result.consentVersion !== "commercial-use-v1" || !result.consentAt) throw new Error("推荐已提交，但服务尚未记录授权；请联系管理员升级服务后退回并重新提交");
            message.success("已提交官方素材推荐，等待管理员审核");
            setRecommendation(null);
            setRecommendNote("");
            void invalidateAssetLibrary();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "提交官方素材推荐失败");
        } finally {
            setRecommendSaving(false);
        }
    };

    const exportAllAssets = async () => {
        if (batchWorking) return;
        setBatchWorking(true);
        try {
            const ids = await collectAllAssetIds(viewMode === "trash" ? "archived" : "active");
            if (!ids.length) {
                message.warning(t("library.assets.nothingToExport"));
                return;
            }
            await loadAssetsForUse(ids);
            const byId = new Map(useAssetStore.getState().assets.map((asset) => [asset.id, asset]));
            await exportAssets(ids.map((id) => byId.get(id)!));
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("library.assets.exportFailed"));
        } finally {
            setBatchWorking(false);
        }
    };

    const importAssetZip = async (file?: File) => {
        if (!file) return;
        try {
            const entries = await readAssetPackage(file);
            const importedAssets = entries.filter((asset) => asset.kind !== "text");
            if (entries.length !== importedAssets.length) message.info("已跳过素材包中的文本素材");
            if (!importedAssets.length) return;
            importedAssets.forEach((asset) => {
                const payload = { ...asset } as Record<string, unknown>;
                delete payload.id;
                delete payload.createdAt;
                delete payload.updatedAt;
                // 方舟认证属于原素材与原账号，导入的副本不带认证：去掉认证记录与平台写入的方舟素材 ID，并恢复认证前的分类。
                if (asset.arkCertification || asset.category === ARK_ASSET_CATEGORY) {
                    const restored = normalizeAssetCategory(asset.arkCertification?.previousCategory, defaultAssetCategoryForKind(asset.kind));
                    payload.category = restored === ARK_ASSET_CATEGORY ? defaultAssetCategoryForKind(asset.kind) : restored;
                    if (asset.arkCertification) delete payload.arkAssetId;
                    delete payload.arkCertification;
                }
                addAsset(payload as Parameters<typeof addAsset>[0]);
            });
            message.success(t("library.assets.imported", { count: importedAssets.length }));
        } catch {
            message.error(t("library.assets.importFailed"));
        } finally {
            if (assetInputRef.current) assetInputRef.current.value = "";
        }
    };

    const changeAssetStatus = async (ids: string[], status: "archived" | "confirmed") => {
        if (!ids.length || batchWorking) return;
        const assetIds = [...ids];
        const archiving = status === "archived";
        let locallyUpdated = false;
        setBatchWorking(true);
        try {
            await ensureAssetsInStore(assetIds);
            for (const id of assetIds) updateAsset(id, { status });
            await flushAssetStorePersistence();
            locallyUpdated = true;
            await saveRemoteUserDataNow([]);
            setSelectedIds((current) => current.filter((id) => !assetIds.includes(id)));
            setArchivingAsset(null);
            setBatchArchiveOpen(false);
            message.success(t(archiving ? "library.assets.status.archived" : "library.assets.status.restored", { count: assetIds.length }));
            void invalidateAssetLibrary();
        } catch (error) {
            if (locallyUpdated) message.warning(localSavedRemotePendingMessage(t(archiving ? "library.assets.status.archivedLocal" : "library.assets.status.restoredLocal"), error));
            else message.error(error instanceof Error ? error.message : t(archiving ? "library.assets.status.archiveFailed" : "library.assets.status.restoreFailed"));
        } finally {
            setBatchWorking(false);
        }
    };

    const emptyTrash = async () => {
        if (batchWorking) return;
        setBatchWorking(true);
        try {
            const count = await emptyAssetTrashWithRemoteSync();
            setSelectedIds([]);
            message.success(t("library.assets.trash.emptied", { count }));
            void invalidateAssetLibrary();
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("library.assets.trash.emptyFailed"));
        } finally {
            setBatchWorking(false);
        }
    };

    const confirmDelete = async () => {
        if (!deletingAsset) return;
        try {
            await deleteAssetWithRemoteSync(deletingAsset.id);
            message.success(t("library.assets.deleted"));
            setDeletingAsset(null);
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("library.assets.deleteFailed"));
        }
    };

    const exportSelectedAssets = async () => {
        if (!selectedIds.length || batchWorking) return;
        const ids = [...selectedIds];
        setBatchWorking(true);
        try {
            await loadAssetsForUse(ids);
            const byId = new Map(useAssetStore.getState().assets.map((asset) => [asset.id, asset]));
            await exportAssets(ids.map((id) => byId.get(id)!));
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("library.assets.exportFailed"));
        } finally {
            setBatchWorking(false);
        }
    };

    const confirmBatchDelete = async () => {
        if (!selectedIds.length || batchWorking) return;
        const ids = [...selectedIds];
        setBatchWorking(true);
        try {
            await deleteAssetsWithRemoteSync(ids);
            message.success(t("library.assets.batchDeleted", { count: ids.length }));
            setSelectedIds([]);
            setBatchDeleteOpen(false);
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("library.assets.batchDeleteFailed"));
        } finally {
            setBatchWorking(false);
        }
    };

    return (
        <>
            <WorkspacePage className="flint-gallery dark">
                <header className="fg-row fg-title">
                    <div className="fg-identity">
                        <h1>资产库</h1>
                        <AssetStorageUsage />
                    </div>
                    <div className="fg-row fg-actions">
                        {arkEnabled ? (
                            <Button icon={<ShieldCheck />} onClick={() => navigate("/settings?section=ark-assets")}>
                                {t("library.assets.page.ark")}
                            </Button>
                        ) : null}
                        {viewMode === "trash" ? (
                            <>
                                {trashCount > 0 ? (
                                    <Popconfirm
                                        title={t("library.assets.trash.confirmTitle")}
                                        description={t("library.assets.trash.confirmDescription")}
                                        onConfirm={() => void emptyTrash()}
                                        disabled={batchWorking}
                                        okText={t("library.assets.trash.confirmOk")}
                                        okButtonProps={{ danger: true }}
                                        cancelText={t("common.cancel")}
                                    >
                                        <Button danger loading={batchWorking} icon={<Trash2 className="size-3.5" />}>
                                            {t("library.assets.trash.empty")}
                                        </Button>
                                    </Popconfirm>
                                ) : null}
                                <Button
                                    icon={<RotateCcw className="size-3.5" />}
                                    onClick={() => {
                                        setViewMode("library");
                                        setPage(1);
                                        setSelectedIds([]);
                                    }}
                                >
                                    {t("library.assets.page.backToLibrary")}
                                </Button>
                            </>
                        ) : (
                            <>
                                <Button type="primary" icon={<Plus />} onClick={openCreate}>
                                    {t("library.assets.page.create")}
                                </Button>
                                <Button icon={<Images />} onClick={() => setBatchUploadOpen(true)}>
                                    {t("library.assets.page.uploadImages")}
                                </Button>
                                <Dropdown
                                    trigger={["click"]}
                                    menu={{
                                        items: [
                                            { key: "eagle", icon: <FolderOpen />, label: t("library.assets.page.eagle"), onClick: () => navigate("/plugins/eagle") },
                                            { key: "package", icon: <FileUp />, label: t("library.assets.page.importPackage"), onClick: () => assetInputRef.current?.click() },
                                            { key: "model", icon: <Upload />, label: t("library.assets.page.uploadModel"), onClick: () => modelInputRef.current?.click() },
                                            { key: "export", icon: <Download />, label: t("library.assets.page.exportAll"), onClick: () => void exportAllAssets() },
                                        ],
                                    }}
                                >
                                    <Button type="text" aria-label={t("library.assets.page.moreActions")} icon={<MoreHorizontal />} />
                                </Dropdown>
                            </>
                        )}
                    </div>
                </header>
                <nav className="fg-navigation" aria-label="资产筛选">
                    <div className="fg-strip fg-tabs" role="group" aria-label={t("library.assets.page.kindFilter")}>
                        {kindOptions.map(({ value, label }) => (
                            <button
                                type="button"
                                key={value}
                                title={`${label} (${kindCounts.get(value) || 0})`}
                                aria-pressed={viewMode === "library" && kindFilter === value}
                                onClick={() => {
                                    setViewMode("library");
                                    setKindFilter(value as AssetKind | "all");
                                    setPage(1);
                                }}
                            >
                                <span>{value === "all" ? "我的资产" : label}</span>
                            </button>
                        ))}
                        <button
                            type="button"
                            aria-pressed={viewMode === "trash"}
                            title={`${t("library.picker.recycleBin")} (${trashCount})`}
                            onClick={() => {
                                setViewMode(viewMode === "trash" ? "library" : "trash");
                                setOnlyStars(false);
                                setKindFilter("all");
                                setCategoryFilter("all");
                                setPage(1);
                                setSelectedIds([]);
                            }}
                        >
                            <span>{t("library.picker.recycleBin")}</span>
                        </button>
                    </div>
                    <div className="fg-secondary">
                        {viewMode === "library" && (
                            <div className="fg-strip fg-categories" role="group" aria-label={t("library.assets.batch.category")}>
                                {categoryOptions.map(({ value, label }) => (
                                    <button
                                        key={value}
                                        type="button"
                                        aria-pressed={categoryFilter === value}
                                        title={`${label} (${categoryCounts.get(value) || 0})`}
                                        onClick={() => {
                                            setCategoryFilter(value as AssetCategory | "all");
                                            setPage(1);
                                        }}
                                    >
                                        <span>{label}</span>
                                    </button>
                                ))}
                            </div>
                        )}
                        <div className="fg-row fg-tools">
                            <button
                                type="button"
                                aria-pressed={selectionMode}
                                disabled={batchWorking}
                                onClick={() => {
                                    setSelecting(!selectionMode);
                                    setSelectedIds([]);
                                    selectionAnchor.current = undefined;
                                }}
                            >
                                <ListChecks size={16} />
                                <span>{selectionMode ? t("library.assets.page.exitSelection") : t("library.assets.page.batchSelect")}</span>
                            </button>
                            <Dropdown
                                trigger={["click"]}
                                placement="bottomRight"
                                menu={{
                                    selectable: true,
                                    selectedKeys: [String(gridDensity)],
                                    onClick: ({ key }) => setGridDensity(parseAssetGridDensity(key)),
                                    items: assetGridDensityOptions.map(({ value, label }) => ({
                                        key: String(value),
                                        label: (
                                            <span className="fg-density-option">
                                                <span>{label}</span>
                                                <small>{value === 6 ? "大图" : value === 8 ? "中图" : "小图"}</small>
                                            </span>
                                        ),
                                    })),
                                }}
                            >
                                <button type="button" className="fg-density" title="调整缩略图大小和每行显示数量" aria-haspopup="menu">
                                    <LayoutGrid size={15} aria-hidden />
                                    <span className="fg-density-label">展示密度</span>
                                    <span>{assetGridDensityOptions.find((item) => item.value === gridDensity)?.label}</span>
                                    <ChevronDown size={14} aria-hidden />
                                </button>
                            </Dropdown>
                            {viewMode === "library" && (
                                <button
                                    aria-label="仅看本机收藏"
                                    title="仅看本机收藏"
                                    aria-pressed={onlyStars}
                                    onClick={() => {
                                        setOnlyStars(!onlyStars);
                                        setPage(1);
                                    }}
                                >
                                    <Star size={16} fill={onlyStars ? "currentColor" : "none"} />
                                </button>
                            )}
                            <button
                                aria-label="搜索资产"
                                aria-expanded={searching}
                                aria-pressed={searching || !!keyword}
                                onClick={() => {
                                    if (searching) {
                                        setKeyword("");
                                        setPage(1);
                                    }
                                    setSearching(!searching);
                                }}
                            >
                                <Search size={16} />
                            </button>
                        </div>
                    </div>
                    <section className="fg-folders" aria-label={t("library.assets.page.myFolders")}>
                        <div className="fg-folder-list">
                            <button
                                type="button"
                                aria-pressed={folderFilter === "all"}
                                className="fg-folder-link"
                                onClick={() => {
                                    setFolderFilter("all");
                                    setPage(1);
                                }}
                            >
                                <span className="fg-folder-name">全部文件夹</span>
                                <span className="fg-count">{folderTotal}</span>
                            </button>
                            <button
                                type="button"
                                aria-pressed={folderFilter === "uncategorized"}
                                className="fg-folder-link"
                                onClick={() => {
                                    setFolderFilter("uncategorized");
                                    setPage(1);
                                }}
                            >
                                <span className="fg-folder-name">{t("library.assets.uncategorized")}</span>
                                <span className="fg-count">{folderCounts ? folderCounts[""] || 0 : validAssets.filter((asset) => !asset.folderId).length}</span>
                            </button>
                            {folders.map((folder) => (
                                <div key={folder.id} className="fg-folder">
                                    <button
                                        type="button"
                                        aria-pressed={folderFilter === folder.id}
                                        className="fg-folder-link"
                                        title={folder.name}
                                        onClick={() => {
                                            setFolderFilter(folder.id);
                                            setPage(1);
                                        }}
                                    >
                                        <span className="fg-folder-name min-w-0 truncate">{folder.name}</span>
                                        <span className="fg-count">{folderCounts ? folderCounts[folder.id] || 0 : validAssets.filter((asset) => asset.folderId === folder.id).length}</span>
                                    </button>
                                    <button
                                        type="button"
                                        className="product-icon-button"
                                        aria-label={t("library.assets.folder.renameLabel", { name: folder.name })}
                                        onClick={() => {
                                            setFolderName(folder.name);
                                            setFolderEditor(folder);
                                        }}
                                    >
                                        <PencilLine size={14} />
                                    </button>
                                    <DeleteButton label={t("library.assets.folder.deleteLabel", { name: folder.name })} description={t("library.assets.folder.deleteDescription")} onConfirm={() => removeFolder(folder)} />
                                </div>
                            ))}
                        </div>
                        <button
                            type="button"
                            className="fg-add-folder"
                            title={t("library.assets.folder.create")}
                            aria-label={t("library.assets.folder.create")}
                            onClick={() => {
                                setFolderName("");
                                setFolderEditor("new");
                            }}
                        >
                            <FolderPlus className="size-3.5" />
                        </button>
                        {(onlyStars || keyword || kindFilter !== "all" || categoryFilter !== "all" || folderFilter !== "all") && (
                            <button
                                type="button"
                                className="fg-reset"
                                onClick={() => {
                                    setOnlyStars(false);
                                    setKeyword("");
                                    setSearching(false);
                                    setKindFilter("all");
                                    setCategoryFilter("all");
                                    setFolderFilter("all");
                                    setPage(1);
                                }}
                            >
                                <RotateCcw size={13} />
                                <span>重置筛选</span>
                            </button>
                        )}
                    </section>
                    {searching && (
                        <div
                            className="fg-search"
                            onKeyDown={(e) => {
                                if (e.key === "Escape") {
                                    setSearching(false);
                                    setKeyword("");
                                    setPage(1);
                                }
                            }}
                        >
                            <ListSearchInput
                                autoFocus
                                aria-label={t("library.assets.page.searchPlaceholder")}
                                value={keyword}
                                placeholder={t("library.assets.page.searchPlaceholder")}
                                onValueChange={(value) => {
                                    setPage(1);
                                    setKeyword(value);
                                }}
                            />
                        </div>
                    )}
                </nav>
                <section className={cn("fg-content", selectionMode && "fg-selecting")}>
                    {viewMode === "trash" ? (
                        <div className="mb-4 flex items-center justify-between gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-600 dark:text-amber-300">
                            <div className="flex items-center gap-2">
                                <AlertTriangle className="size-4 shrink-0 text-amber-500" />
                                <span>{retentionDays > 0 ? t("library.assets.trash.retention", { days: retentionDays }) : t("library.assets.trash.retentionForever")}</span>
                            </div>
                        </div>
                    ) : null}
                    {selectionMode ? (
                        <AssetsBatchBar
                            count={selectedIds.length}
                            isTrash={viewMode === "trash"}
                            allSelected={allFilteredSelected}
                            busy={batchWorking}
                            pageLoading={assetPageQuery.isFetching}
                            onSelectAll={() => setSelectedIds((current) => Array.from(new Set([...current, ...visibleAssetIds])))}
                            onClear={() => {
                                setSelectedIds([]);
                                selectionAnchor.current = undefined;
                            }}
                            onExport={() => void exportSelectedAssets()}
                            onShareTeam={userId && teamsEnabled ? () => setTeamShareIds([...selectedIds]) : undefined}
                            onRestore={() => void changeAssetStatus(selectedIds, "confirmed")}
                            onArchive={() => setBatchArchiveOpen(true)}
                            onDelete={() => setBatchDeleteOpen(true)}
                        />
                    ) : null}
                    {!isFilteredTrash && !onlyStars && !keyword && folderFilter === "all" && totalAssets === 0 && !assetPageQuery.isFetching ? (
                        viewMode === "trash" ? (
                            <WorkspaceState icon="assets" compact title={t("library.picker.recycleBinEmpty")} description={t("library.assets.trash.emptyDescription")} />
                        ) : (
                            <div className="fg-empty">
                                <div>
                                    <h2>创建你的专属资产</h2>
                                    <p>保存角色、场景和道具，随时在画布中复用。</p>
                                    <Dropdown
                                        trigger={["click"]}
                                        menu={{
                                            items: [
                                                { key: "new", label: t("library.assets.page.create"), onClick: openCreate },
                                                { key: "upload", label: t("library.assets.page.uploadImages"), onClick: () => setBatchUploadOpen(true) },
                                                { key: "import", label: t("library.assets.page.importPackage"), onClick: () => assetInputRef.current?.click() },
                                                { key: "canvas", label: "前往画布", onClick: () => navigate(workspacePath("/canvas")) },
                                            ],
                                        }}
                                    >
                                        <button>
                                            <span>开始创建</span>
                                            <ChevronDown size={16} />
                                        </button>
                                    </Dropdown>
                                </div>
                                <div className="fg-art" aria-hidden="true">
                                    {[1, 2, 3].map((n) => (
                                        <img key={n} src={`/short-drama-styles/3d-toon-${n}.jpg`} alt="" />
                                    ))}
                                </div>
                            </div>
                        )
                    ) : (
                        <>
                            {visibleAssets.length === 0 ? (
                                <WorkspaceNoResultsState
                                    icon="assets"
                                    compact
                                    query={keyword}
                                    description={onlyStars ? "没有匹配的本机收藏。点击资产上的星标即可收藏。" : t("library.assets.page.noResults")}
                                    onClear={() => {
                                        setOnlyStars(false);
                                        setKeyword("");
                                        setKindFilter("all");
                                        setCategoryFilter("all");
                                        setFolderFilter("all");
                                        setPage(1);
                                    }}
                                />
                            ) : (
                                <CollectionGrid className={`library-grid assets-library-grid fg-grid-${gridDensity}`} style={{ "--collection-grid-min-width": `${assetGridCardMinWidth[gridDensity]}px` } as React.CSSProperties}>
                                    {visibleAssets.map((asset) => (
                                        <div className="fg-tile" key={asset.id}>
                                            <AssetCard
                                                asset={asset}
                                                selected={selectedIds.includes(asset.id)}
                                                selectionMode={selectionMode}
                                                isTrash={viewMode === "trash"}
                                                retentionDays={retentionDays}
                                                onSelect={(selected, range) => selectAsset(asset.id, selected, range)}
                                                onOpen={() => setPreviewAsset(asset)}
                                                onEdit={() => void openEdit(asset)}
                                                onRename={() => setRenamingAsset(asset)}
                                                onCopy={copyAssetText}
                                                onDownload={downloadImage}
                                                onRestore={() => void changeAssetStatus([asset.id], "confirmed")}
                                                onArchive={() => setArchivingAsset(asset)}
                                                onDelete={() => setDeletingAsset(asset)}
                                                folderOptions={folderSelectOptions}
                                                onMoveToFolder={(folderId) => void moveAssetsToFolder([asset.id], folderId)}
                                                onRecommend={
                                                    workspaceTeamId
                                                        ? undefined
                                                        : (candidate) => {
                                                              setRecommendation({ asset: candidate, ownerId: userId });
                                                              setRecommendNote("");
                                                              setRecommendConsent(false);
                                                          }
                                                }
                                                arkProgress={arkEnabled ? arkProgress.get(asset.id) : undefined}
                                            />
                                            {viewMode === "library" && !selectionMode && (
                                                <button className="fg-star" aria-label={`${stars.has(asset.id) ? "取消收藏" : "收藏"}：${asset.title}`} aria-pressed={stars.has(asset.id)} onClick={() => toggleStar(asset.id)}>
                                                    <Star size={16} fill={stars.has(asset.id) ? "currentColor" : "none"} />
                                                </button>
                                            )}
                                        </div>
                                    ))}
                                </CollectionGrid>
                            )}
                            <PaginationBar
                                current={page}
                                pageSize={pageSize}
                                total={totalAssets}
                                pageSizeOptions={[40, 80, 120]}
                                onChange={(nextPage, nextPageSize) => {
                                    setPage(nextPageSize !== pageSize ? 1 : nextPage);
                                    setPageSize(nextPageSize);
                                }}
                            />
                        </>
                    )}
                </section>
            </WorkspacePage>

            <ArkCertifyModal asset={certifyingAsset} onClose={() => setCertifyingAsset(null)} />
            {renamingAsset ? (
                <AssetRenameModal
                    key={renamingAsset.id}
                    asset={renamingAsset}
                    onClose={() => setRenamingAsset(null)}
                    onSaved={async (id, title) => {
                        setPreviewAsset((current) => (current?.id === id ? { ...current, title } : current));
                        await invalidateAssetLibrary();
                    }}
                />
            ) : null}
            <Modal
                className="workspace-modal fg-editor"
                width={540}
                title={editingAsset ? t("library.assets.form.editTitle") : t("library.assets.page.create")}
                open={isAssetOpen}
                onCancel={() => {
                    if (!imageUploading) setIsAssetOpen(false);
                }}
                onOk={() => void saveAsset()}
                okText={imageUploading ? t("library.assets.form.uploading") : t("common.save")}
                cancelText={t("common.cancel")}
                confirmLoading={imageUploading}
                cancelButtonProps={{ disabled: imageUploading }}
                closable={!imageUploading}
                destroyOnHidden
            >
                <Form form={form} layout="vertical" requiredMark={false} initialValues={{ category: "other", tags: [] }}>
                    <Form.Item hidden name="folderId">
                        <Input />
                    </Form.Item>
                    <div className="fg-editor-types">
                        <Form.Item name="title" label={t("library.assets.form.title")} rules={[{ required: true, message: t("library.assets.form.titleRequired") }]}>
                            <Input placeholder={t("library.assets.form.titlePlaceholder")} />
                        </Form.Item>
                        <Form.Item name="category" label={t("library.assets.batch.category")} extra={editingAsset?.category === ARK_ASSET_CATEGORY ? t("library.assets.form.arkCategoryLocked") : undefined}>
                            <Select disabled={editingAsset?.category === ARK_ASSET_CATEGORY} options={editingAsset?.category === ARK_ASSET_CATEGORY ? arkLockedCategoryOptions : ASSET_ASSIGNABLE_CATEGORY_OPTIONS} />
                        </Form.Item>
                    </div>
                    <Form.Item label={t("library.assets.form.image")} required>
                        <div className="fg-editor-upload">
                            <Button disabled={imageUploading} icon={<Upload className="size-4" />} onClick={() => imageInputRef.current?.click()}>
                                {imageUploading ? t("library.assets.form.imageUploading") : t("library.assets.form.chooseImage")}
                            </Button>
                            {imageFile ? (
                                <Tag color="gold" className="ml-3">
                                    {t("library.assets.form.pendingUpload")}
                                </Tag>
                            ) : null}
                            {imageDraft ? (
                                <Typography.Text type="secondary" className="ml-3 text-xs" title={resourceStorageTitle(imageDraft.storageKey)}>
                                    {imageDraft.width}x{imageDraft.height} · {formatBytes(imageDraft.bytes)} · {resourceStorageLabel(imageDraft.storageKey)}
                                </Typography.Text>
                            ) : (
                                <Typography.Text type="secondary" className="ml-3 text-xs">
                                    {t("library.assets.form.noImage")}
                                </Typography.Text>
                            )}
                        </div>
                    </Form.Item>
                    {(coverUrl || imageDraft?.dataUrl) && (
                        <div className={`asset-preview-uploading ${imageUploading ? "is-uploading" : ""}`}>
                            <img src={(imageFile && imageDraft?.dataUrl) || coverUrl || imageDraft?.dataUrl} alt="" loading="lazy" decoding="async" className="fg-editor-preview" />
                            {imageUploading && imageUploadProgress ? (
                                <div className="asset-preview-uploading-panel">
                                    <div className="asset-preview-uploading-copy">
                                        <span>{imageUploadProgress.phase === "confirming" ? t("library.assets.form.confirming") : t("library.assets.form.uploadingCloud")}</span>
                                        {typeof imageUploadProgress.percent === "number" ? <strong>{imageUploadProgress.percent}%</strong> : null}
                                    </div>
                                    <Progress percent={imageUploadProgress.percent} showInfo={false} size="small" status="active" />
                                </div>
                            ) : null}
                        </div>
                    )}
                    <details className="fg-editor-options">
                        <summary>封面与标签（选填）</summary>
                        <Form.Item label={t("library.assets.form.coverUrl")}>
                            <Space.Compact className="w-full">
                                <Form.Item name="coverUrl" noStyle>
                                    <Input allowClear placeholder={t("library.assets.form.coverUrlPlaceholder")} />
                                </Form.Item>
                                <Button icon={<Upload className="size-3.5" />} onClick={() => coverInputRef.current?.click()}>
                                    {t("library.assets.form.upload")}
                                </Button>
                            </Space.Compact>
                        </Form.Item>
                        <Form.Item name="tags" label={t("library.assets.form.tags")}>
                            <Select mode="tags" tokenSeparators={[",", "，"]} placeholder={t("library.assets.form.tagsPlaceholder")} />
                        </Form.Item>
                    </details>
                </Form>
                <input
                    ref={coverInputRef}
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={(event) => {
                        void readCoverFile(event.target.files?.[0]);
                        event.target.value = "";
                    }}
                />
                <input
                    ref={imageInputRef}
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={(event) => {
                        void readImageFile(event.target.files?.[0]);
                        event.target.value = "";
                    }}
                />
            </Modal>

            <AssetDrawer
                asset={previewAsset}
                onClose={() => setPreviewAsset(null)}
                onCopy={copyAssetText}
                onDownload={downloadImage}
                ark={
                    arkEnabled && previewAsset
                        ? {
                              progress: arkProgress.get(previewAsset.id),
                              onCertify: (asset) => setCertifyingAsset(asset),
                              onManage: () => navigate("/settings?section=ark-assets"),
                          }
                        : undefined
                }
            />

            {modelDownload && modelDownload.ownerId === userId ? (
                <AssetModelDownloadModal key={`${modelDownload.ownerId}:${modelDownload.asset.id}`} asset={modelDownload.asset} ownerId={modelDownload.ownerId} onClose={() => setModelDownload(null)} />
            ) : null}
            <Modal
                className="library-modal library-confirm-modal"
                title="推荐为官方素材"
                open={Boolean(recommendAsset)}
                onCancel={() => {
                    if (!recommendSaving) setRecommendation(null);
                }}
                onOk={() => void submitRecommendation()}
                confirmLoading={recommendSaving}
                okText="提交审核"
                cancelText="取消"
            >
                <Space direction="vertical" className="w-full">
                    <Typography.Text>推荐「{recommendAsset?.title}」后，原个人素材仍保留；管理员审核通过后，官方库会直接引用同一份资源，不会为每个用户复制文件。</Typography.Text>
                    <Checkbox checked={recommendConsent} onChange={(event) => setRecommendConsent(event.target.checked)}>
                        我确认有权授权出彩及其用户使用此素材（包括商业用途）；版权仍归原权利人所有。
                    </Checkbox>
                    <Input.TextArea value={recommendNote} maxLength={2000} showCount rows={4} placeholder="可补充素材用途、来源或合规说明（选填）" onChange={(event) => setRecommendNote(event.target.value)} />
                </Space>
            </Modal>

            <AssetBatchUploadModal
                open={batchUploadOpen}
                defaultFolderId={folderFilter !== "all" && folderFilter !== "uncategorized" ? folderFilter : ""}
                folders={folders}
                onClose={() => setBatchUploadOpen(false)}
                onComplete={async () => {
                    setBatchUploadOpen(false);
                    await invalidateAssetLibrary();
                }}
            />

            <Modal
                className="library-modal library-confirm-modal"
                title={folderEditor === "new" ? t("library.assets.folder.create") : t("library.assets.folder.rename")}
                open={Boolean(folderEditor)}
                confirmLoading={folderSaving}
                onCancel={() => {
                    if (!folderSaving) setFolderEditor(null);
                }}
                onOk={() => void saveFolder()}
                okText={t("common.save")}
                cancelText={t("common.cancel")}
            >
                <Input autoFocus value={folderName} maxLength={40} placeholder={t("library.assets.folder.namePlaceholder")} onChange={(event) => setFolderName(event.target.value)} onPressEnter={() => void saveFolder()} />
            </Modal>

            <input ref={assetInputRef} type="file" accept="application/zip,.zip" className="hidden" onChange={(event) => void importAssetZip(event.target.files?.[0])} />
            <input
                ref={modelInputRef}
                type="file"
                accept=".glb,.gltf,model/gltf-binary,model/gltf+json"
                className="hidden"
                onChange={(event) => {
                    void readModelFile(event.target.files?.[0]);
                    event.currentTarget.value = "";
                }}
            />

            <Modal
                className="library-modal library-confirm-modal"
                title={t("library.assets.archive.title")}
                open={Boolean(archivingAsset)}
                onCancel={() => {
                    if (!batchWorking) setArchivingAsset(null);
                }}
                onOk={() => {
                    if (archivingAsset) {
                        void changeAssetStatus([archivingAsset.id], "archived");
                    }
                }}
                confirmLoading={batchWorking}
                cancelButtonProps={{ disabled: batchWorking }}
                okText={t("library.assets.archive.ok")}
                cancelText={t("common.cancel")}
            >
                {t("library.assets.archive.confirm", { name: archivingAsset?.title })}
            </Modal>
            <Modal
                className="library-modal library-confirm-modal"
                title={t("library.assets.archive.batchTitle")}
                open={batchArchiveOpen}
                onCancel={() => {
                    if (!batchWorking) setBatchArchiveOpen(false);
                }}
                onOk={() => void changeAssetStatus(selectedIds, "archived")}
                confirmLoading={batchWorking}
                cancelButtonProps={{ disabled: batchWorking }}
                okText={t("library.assets.archive.ok")}
                cancelText={t("common.cancel")}
            >
                {t("library.assets.archive.batchConfirm", { count: selectedIds.length })}
            </Modal>
            <Modal
                className="library-modal library-confirm-modal"
                title={t("library.assets.delete.title")}
                open={Boolean(deletingAsset)}
                onCancel={() => setDeletingAsset(null)}
                onOk={() => void confirmDelete()}
                okText={t("library.picker.deletePermanently")}
                okButtonProps={{ danger: true }}
                cancelText={t("common.cancel")}
            >
                {t("library.assets.delete.confirm", { name: deletingAsset?.title })}
            </Modal>
            <Modal
                className="library-modal library-confirm-modal"
                title={t("library.assets.delete.batchTitle")}
                open={batchDeleteOpen}
                onCancel={() => {
                    if (!batchWorking) setBatchDeleteOpen(false);
                }}
                onOk={() => void confirmBatchDelete()}
                confirmLoading={batchWorking}
                cancelButtonProps={{ disabled: batchWorking }}
                okText={t("library.picker.deletePermanently")}
                okButtonProps={{ danger: true }}
                cancelText={t("common.cancel")}
            >
                {t("library.assets.delete.batchConfirm", { count: selectedIds.length })}
            </Modal>
            {teamsEnabled && teamShareIds ? <TeamAssetShareModal key={userId} assetIds={teamShareIds} onClose={() => setTeamShareIds(null)} /> : null}
        </>
    );
}
