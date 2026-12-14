import { Button } from "antd";
import { Link } from "react-router";
import { ArrowLeft, ArrowRight, Check, Download, History } from "lucide-react";
import { WorkspacePage, PageHeader } from "@/components/layout/workspace-page";
import { WorkspaceLoadingState } from "@/components/layout/workspace-state";
import { CanvasSyncConflict } from "@/components/canvas/canvas-sync-conflict";
import { CanvasSyncStatus } from "@/pages/canvas/canvas-sync-status";
import { Callout } from "@/components/ui/product/callout";
import { screenWizardStepIssue } from "@/lib/canvas/irregular-screen-fields";
import type { ScreenProjectStep } from "@/lib/canvas/irregular-screen-workflow";
import type { ScreenStudioProps } from "./screen-creation-types";
import { ScreenVersionReview } from "./screen-version-review";
import { ScreenWizard } from "./screen-wizard";
import "./screen-creation.css";
import "./screen-studio.css";
export type { ScreenCreationWorkspaceProps, ScreenAdvancedSettings } from "./screen-creation-types";
const steps = ["屏幕结构", "场景与边框", "主体与参考", "光影与生成", "校对与交付"] as const;
const nextLabels = ["确认结构并继续", "保存场景并继续", "保存主体并继续"];

export function ScreenCreationWorkspace(props: ScreenStudioProps) {
    const { step, loading, loadFailed, busy, uploading, fields } = props;
    const disabled = busy || uploading || loading || loadFailed;
    const item = props.results.find((r) => r.id === props.selectedResultId);
    const baseVersionCount = props.results.filter((result) => !result.refinementBaseId).length;
    const isRefinement = item?.refinementRound !== undefined;
    const canPackage = !!item?.snapshot?.draft.uv && (!isRefinement || item.refinementOutcome === "accepted");
    const issue = step <= 3 ? screenWizardStepIssue(step, fields, !!props.mask) : undefined;
    return (
        <WorkspacePage>
            <div className="screen-creation-page-inner screen-studio">
                <Link className="screen-back" to="/screen-creation">
                    <ArrowLeft size={15} />
                    异形屏项目首页
                </Link>
                <PageHeader
                    title={props.sceneName || "异形屏创作"}
                    actions={
                        <div className="screen-review-actions">
                            {props.canvasId && <CanvasSyncStatus projectId={props.canvasId} />}
                            {props.drafts.length > 1 && (
                                <select aria-label="切换草稿" disabled={disabled} value={props.activeDraft} onChange={(e) => props.switchDraft(e.target.value)}>
                                    {props.drafts.map((d) => (
                                        <option key={d.id} value={d.id}>
                                            {d.label}
                                        </option>
                                    ))}
                                </select>
                            )}
                            {props.resumeDraft ? (
                                <Button disabled={disabled} icon={<ArrowLeft size={15} />} onClick={props.resumeDraft}>
                                    返回当前草稿
                                </Button>
                            ) : (
                                <Button disabled={disabled} icon={<History size={15} />} onClick={props.openHistory}>
                                    生成历史{baseVersionCount ? " · " + baseVersionCount : ""}
                                </Button>
                            )}
                            <Button disabled={busy || uploading || loading || !props.canvasId} onClick={props.openCanvas}>
                                打开完整画布
                            </Button>
                        </div>
                    }
                />
                {props.canvasId && <CanvasSyncConflict projectId={props.canvasId} />}
                {loading ? (
                    <WorkspaceLoadingState label="正在读取项目" />
                ) : (
                    <>
                        {props.error && (step !== 4 || loadFailed) && (
                            <Callout tone="error" title={loadFailed ? "项目读取失败" : "操作提示"}>
                                {props.error}
                            </Callout>
                        )}
                        {!loadFailed && (
                            <>
                                <nav aria-label="异形屏制作步骤" className="screen-step-nav">
                                    {steps.map((label, index) => {
                                        const number = (index + 1) as ScreenProjectStep;
                                        return (
                                            <button type="button" key={label} disabled={disabled} aria-current={step === number ? "step" : undefined} aria-label={"第 " + number + " 步 " + label} onClick={() => props.goStep(number)}>
                                                <span>{props.completedSteps.includes(number) && step !== number ? <Check size={14} /> : number}</span>
                                                {label}
                                            </button>
                                        );
                                    })}
                                </nav>
                                {step === 5 ? (
                                    <ScreenVersionReview
                                        projectId={props.canvasId}
                                        results={props.results}
                                        selected={props.selectedResultId}
                                        onSelect={props.setSelectedResultId}
                                        onEdit={props.editVersion}
                                        onDownload={props.downloadResult}
                                        delivered={props.deliveryId}
                                        busy={disabled}
                                        refinement={props.refinement}
                                    />
                                ) : (
                                    <ScreenWizard
                                        key={step}
                                        step={step}
                                        fields={fields}
                                        onChange={props.onFieldsChange}
                                        controls={props}
                                        subject={props.subject}
                                        styleReference={props.styleReference}
                                        onUploadStyleReference={props.uploadStyleReference}
                                        onClearStyleReference={props.clearStyleReference}
                                        originalUV={props.originalUV}
                                        maskSource={props.maskSource}
                                        onUploadUV={props.uploadUV}
                                        onUploadDisplayMask={props.uploadDisplayMask}
                                        onClearDisplayMask={props.clearDisplayMask}
                                        onUploadSubject={props.uploadSubject}
                                        onClearSubject={props.clearSubject}
                                        deliveryWidth={props.deliveryWidth}
                                        onDeliveryWidthChange={props.setDeliveryWidth}
                                    />
                                )}
                                <footer className="screen-step-footer">
                                    <div role="status" aria-live="polite">
                                        <strong>{props.busy || props.statusText === "此版本已选定并导出" ? props.statusText : step === 4 ? props.quoteLabel : "第 " + step + " 步 / 共 5 步"}</strong>
                                        {step === 4 && props.error ? (
                                            <small className="screen-step-error" role="alert">
                                                {props.error}
                                            </small>
                                        ) : (
                                            <small>{props.uploading ? "正在上传素材…" : step === 4 ? props.disabledReason : step === 5 && item && !canPackage ? "此历史版本可下载已保存的成图" : issue || props.storageNotice}</small>
                                        )}
                                    </div>
                                    <div className="screen-review-actions">
                                        {step > 1 && (
                                            <Button disabled={disabled} onClick={() => props.goStep((step - 1) as ScreenProjectStep)}>
                                                上一步
                                            </Button>
                                        )}
                                        {step === 3 && (
                                            <Button disabled={disabled} onClick={() => props.advance(true)}>
                                                跳过本步
                                            </Button>
                                        )}
                                        {step < 4 && (
                                            <Button type="primary" disabled={disabled || !!issue} onClick={() => props.advance()}>
                                                {nextLabels[step - 1]}
                                                <ArrowRight size={14} />
                                            </Button>
                                        )}
                                        {step === 4 && (
                                            <Button type="primary" loading={busy} disabled={disabled || !props.canGenerate} onClick={props.generate}>
                                                {props.generateLabel || "生成一张"}
                                            </Button>
                                        )}
                                        {step === 5 && item && (
                                            <Button type="primary" loading={busy} disabled={disabled} icon={<Download size={15} />} onClick={canPackage ? props.exportSelected : () => props.downloadResult(item.id)}>
                                                {canPackage ? "选定此版并导出" : isRefinement ? "下载此轮成图" : "下载历史成图"}
                                            </Button>
                                        )}
                                        {step === 5 && !item && (
                                            <Button type="primary" disabled={disabled} onClick={() => props.goStep(4)}>
                                                继续制作
                                            </Button>
                                        )}
                                    </div>
                                </footer>
                            </>
                        )}
                    </>
                )}
            </div>
        </WorkspacePage>
    );
}
