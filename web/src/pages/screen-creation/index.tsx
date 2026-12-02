import { useParams, useSearchParams } from "react-router";
import { PageHeader, WorkspacePage } from "@/components/layout/workspace-page";
import { WorkspaceErrorState, WorkspaceLoadingState } from "@/components/layout/workspace-state";
import { useUserStore } from "@/stores/use-user-store";
import { ScreenCreationWorkspace } from "./screen-creation-workspace";
import { useScreenCreation } from "./use-screen-creation";
import { useScreenCreationReadiness } from "./use-screen-creation-scenes";
import { ScreenHome } from "./screen-home";

export default function ScreenCreationPage() {
    const { canvasId } = useParams();
    const [search] = useSearchParams();
    const userId = useUserStore((state) => state.user?.id);
    if (!canvasId) return <ScreenHome key={userId || "guest"} />;
    return <ScreenEditorEntry key={[userId, canvasId, search.get("draft") || ""].join(":")} />;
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
