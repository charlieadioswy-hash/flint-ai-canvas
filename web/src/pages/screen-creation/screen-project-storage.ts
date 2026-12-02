import { nanoid } from "nanoid";
import { isIrregularScreenScene, screenVersionId } from "@/lib/canvas/irregular-screen-domain";
import { emptyScreenWorkflow, type ScreenProjectDraft, type ScreenProjectWorkflow, type ScreenReviewCheck } from "@/lib/canvas/irregular-screen-workflow";
import { useCanvasStore, type CanvasProject } from "@/stores/canvas/use-canvas-store";

export function createScreenProject(title: string, initialDraft?: ScreenProjectDraft): string {
    const name = title.trim();
    if (!name) throw new Error("请输入项目名称");
    const workflow = emptyScreenWorkflow();
    if (initialDraft) workflow.drafts.main = initialDraft;
    return useCanvasStore.getState().importProject({
        title: name,
        creationScene: {
            kind: "irregular-screen",
            version: 1,
            nodeIds: { controlImage: nanoid(), generation: nanoid() },
            workflow,
        },
    });
}

function editWorkflow(projectId: string, edit: (workflow: ScreenProjectWorkflow, project: CanvasProject) => ScreenProjectWorkflow) {
    const store = useCanvasStore.getState();
    const project = store.openProject(projectId);
    if (!project || !isIrregularScreenScene(project.creationScene)) throw new Error("找不到此异形屏项目，请返回首页重新打开");
    const scene = project.creationScene;
    const workflow = edit(scene.workflow || emptyScreenWorkflow(), project);
    store.updateProject(project.id, { creationScene: { ...scene, workflow } });
}

export function updateScreenProjectDraft(projectId: string, draft: ScreenProjectDraft, draftId?: string) {
    editWorkflow(projectId, (workflow) => {
        const id = draftId ?? workflow.activeDraftId;
        if (!workflow.drafts[id]) throw new Error("当前修改稿不存在，请重新打开项目");
        return { ...workflow, drafts: { ...workflow.drafts, [id]: draft } };
    });
}

export function switchScreenProjectDraft(projectId: string, draftId: string) {
    editWorkflow(projectId, (workflow) => {
        if (!workflow.drafts[draftId]) throw new Error("指定的修改稿不存在");
        return { ...workflow, activeDraftId: draftId };
    });
}

export function forkScreenProjectDraft(projectId: string, taskId: string): string {
    const id = "from-" + taskId;
    editWorkflow(projectId, (workflow, project) => {
        if (workflow.drafts[id]) return { ...workflow, activeDraftId: id };
        const node = project.nodes.find((item) => item.metadata?.status === "success" && screenVersionId(item) === taskId);
        const snapshot = node?.metadata?.screenVersionSnapshot;
        if (!snapshot) throw new Error("此版本未记录生成设置，可从项目草稿继续制作");
        const draft: ScreenProjectDraft = { ...structuredClone(snapshot.draft), sourceVersionId: taskId, selectedVersionId: taskId, step: 3 };
        return { ...workflow, activeDraftId: id, drafts: { ...workflow.drafts, [id]: draft } };
    });
    return id;
}

export function setScreenProjectDelivery(projectId: string, taskId: string) {
    editWorkflow(projectId, (workflow) => ({ ...workflow, deliveryId: taskId }));
}

export function setScreenVersionReviewCheck(projectId: string, taskId: string, check: ScreenReviewCheck, checked: boolean) {
    editWorkflow(projectId, (workflow, project) => {
        if (!project.nodes.some((node) => screenVersionId(node) === taskId && node.metadata?.status === "success" && node.metadata.screenVersionSnapshot)) {
            throw new Error("此生成版本已不可用，请重新选择版本。");
        }
        const checks = new Set(workflow.reviewChecks?.[taskId]);
        if (checked) checks.add(check);
        else checks.delete(check);
        return { ...workflow, reviewChecks: { ...workflow.reviewChecks, [taskId]: [...checks] } };
    });
}
