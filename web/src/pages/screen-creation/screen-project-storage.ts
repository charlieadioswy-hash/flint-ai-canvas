import { nanoid } from "nanoid";
import { isIrregularScreenScene, screenVersionId } from "@/lib/canvas/irregular-screen-domain";
import {
    emptyScreenWorkflow,
    MAX_SCREEN_REFINEMENT_ROUNDS,
    screenRefinementRoundId,
    screenRefinementRuns,
    type ScreenProjectDraft,
    type ScreenProjectWorkflow,
    type ScreenRefinementRun,
    type ScreenReviewCheck,
} from "@/lib/canvas/irregular-screen-workflow";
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

export function updateScreenProjectRefinement(projectId: string, baseVersionId: string, update: (run: ScreenRefinementRun | undefined) => ScreenRefinementRun) {
    editWorkflow(projectId, (workflow, project) => {
        const base = project.nodes.find((node) => screenVersionId(node) === baseVersionId && node.metadata?.status === "success" && node.metadata.screenVersionSnapshot && node.metadata.storageKey);
        if (!base) throw new Error("精修底图已不可用，请重新选择生成版本");
        const previous = workflow.refinements?.[baseVersionId];
        const run = update(previous);
        if (run.rounds.length > MAX_SCREEN_REFINEMENT_ROUNDS || run.rounds.some((round, index) => round.round !== index + 1)) throw new Error(`精修轮次必须连续，最多 ${MAX_SCREEN_REFINEMENT_ROUNDS} 轮`);
        const refinements = { ...workflow.refinements, [baseVersionId]: run };
        if (!previous || previous.id === run.id) return { ...workflow, refinements };
        if (previous.status === "running") throw new Error("已有精修待完成，请继续现有任务");
        if ((previous.manual || previous.status === "awaiting-prompt") && !previous.rounds.length) return { ...workflow, refinements };
        return { ...workflow, refinements, refinementHistory: { ...workflow.refinementHistory, [baseVersionId]: screenRefinementRuns(workflow, baseVersionId) } };
    });
}

export function setScreenVersionReviewCheck(projectId: string, taskId: string, check: ScreenReviewCheck, checked: boolean) {
    editWorkflow(projectId, (workflow, project) => {
        const isGenerated = project.nodes.some((node) => screenVersionId(node) === taskId && node.metadata?.status === "success" && node.metadata.screenVersionSnapshot);
        const isAcceptedRefinement = Object.keys(workflow.refinements || {}).some((baseId) =>
            screenRefinementRuns(workflow, baseId).some((run) => run.rounds.some((round) => round.outcome === "accepted" && round.image && screenRefinementRoundId(baseId, round.round, run.id) === taskId)),
        );
        if (!isGenerated && !isAcceptedRefinement) {
            throw new Error("此生成版本已不可用，请重新选择版本。");
        }
        const checks = new Set(workflow.reviewChecks?.[taskId]);
        if (checked) checks.add(check);
        else checks.delete(check);
        return { ...workflow, reviewChecks: { ...workflow.reviewChecks, [taskId]: [...checks] } };
    });
}
