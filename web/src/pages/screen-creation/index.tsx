import { useParams, useSearchParams } from "react-router";
import { PageHeader, WorkspacePage } from "@/components/layout/workspace-page";
import { WorkspaceErrorState, WorkspaceLoadingState } from "@/components/layout/workspace-state";
import { useUserStore } from "@/stores/use-user-store";
import { ScreenCreationWorkspace } from "./screen-creation-workspace";
import { ScreenRefinementSession } from "./screen-refinement-review";
import { useScreenCreation } from "./use-screen-creation";
import { useScreenCreationReadiness } from "./use-screen-creation-scenes";
import { ScreenHome } from "./screen-home";

export default function ScreenCreationPage() {
    const { canvasId } = useParams();
    const [search] = useSearchParams();
    const userId = useUserStore((state) => state.user?.id);
    if (!canvasId) return <ScreenHome key={userId || "guest"} />;
    // 切换草稿仍要重建编辑器并取消旧请求，未提交的精修输入只跟随当前账号和项目。
    return (
        <ScreenRefinementSession key={JSON.stringify([userId, canvasId])}>
            <ScreenEditorEntry key={search.get("draft") || ""} />
        </ScreenRefinementSession>
    );
}

function ScreenEditorEntry() {
    const library = useScreenCreationReadiness();
    if (library.ready) return <ScreenCreationForm />;
    return (
        <WorkspacePage>
            <PageHeader title="异形屏创作" />
            {library.syncFailed ? <WorkspaceErrorState title="账号同步尚未就绪" onRetry={() => window.location.reload()} /> : <WorkspaceLoadingState label="正在读取项目" />}
        </WorkspacePage>
    );
}
function ScreenCreationForm() {
    return <ScreenCreationWorkspace {...useScreenCreation()} />;
}
