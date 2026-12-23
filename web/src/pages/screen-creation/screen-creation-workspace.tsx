import { useEffect, useRef } from "react";
import { Select } from "@/components/ui/base/select";
import { screenVersionLabels } from "./screen-version-label";
import { Button } from "antd";
import { Link } from "react-router";
import { ArrowLeft, ArrowRight, Check, Download, History, GitBranch, ListOrdered, MessagesSquare, ScanSearch } from "lucide-react";
import { WorkspacePage, PageHeader } from "@/components/layout/workspace-page";
import { WorkspaceLoadingState } from "@/components/layout/workspace-state";
import { CanvasSyncConflict } from "@/components/canvas/canvas-sync-conflict";
import { CanvasSyncStatus } from "@/pages/canvas/canvas-sync-status";
import { Callout } from "@/components/ui/product/callout";
import { useTaskElapsed } from "@/hooks/use-task-elapsed";
import { screenWizardStepIssue } from "@/lib/canvas/irregular-screen-fields";
import { ScreenAgentPanel } from "./screen-agent-panel";
import { screenProjectSteps, type ScreenProjectStep } from "@/lib/canvas/irregular-screen-workflow";
import type { ScreenStudioProps } from "./screen-creation-types";
import { ScreenVersionReview } from "./screen-version-review";
import { ScreenWizard } from "./screen-wizard";
import "./screen-creation.css";
import "./screen-studio.css";
export type { ScreenCreationWorkspaceProps, ScreenAdvancedSettings } from "./screen-creation-types";
const nextLabels = ["确认结构并继续", "继续描述画面", "确认画面并继续"];
const promptWaitLabels = { optimize: "优化中", translate: "翻译中", shorten: "精简中" };

function PromptElapsed({ startedAt }: { startedAt: string }) {
    const elapsed = useTaskElapsed(startedAt);
    return (
        <span role="timer" aria-live="off">
            {" "}
            · 已等待 {elapsed}
        </span>
    );
}

export function ScreenCreationWorkspace(props: ScreenStudioProps) {
    const { step, loading, loadFailed, busy, uploading, fields } = props;
    const promptWait = step === 4 ? props.promptWait : undefined;
    const navRef = useRef<HTMLElement>(null);
    const previousStep = useRef(step);
    useEffect(() => {
        if (previousStep.current === step) return;
        previousStep.current = step;
        const nav = navRef.current;
        if (nav && nav.getBoundingClientRect().top < 64) nav.scrollIntoView?.({ block: "start" });
    }, [step]);
    const disabled = busy || uploading || loading || loadFailed;
    const item = props.results.find((r) => r.id === props.selectedResultId);
    const refinement = step === 5 && props.refinement ? { ...props.refinement, draftKey: JSON.stringify([props.activeDraft, item?.refinementBaseId || item?.id]) } : undefined;
    const baseVersionCount = props.results.filter((result) => !result.refinementBaseId).length;
    const isRefinement = item?.refinementRound !== undefined;
    const canPackage = !!item?.snapshot?.draft.uv && (!isRefinement || item.refinementOutcome === "accepted");
    const chatting = props.agent?.active && !props.resumeDraft;
    const issue = step <= 3 ? screenWizardStepIssue(step, fields, !!props.mask) : undefined;
    const selectedLabel = item && screenVersionLabels(props.results).get(item.id);
    const guidance = ["核对折角和显示范围后，选择制作风格。", "选好风格后，继续填写画面主题。", "下一步可检查提示词、模型和尺寸。", "", "检查精修前后差异，确认后前往交付。", "核对当前版本和显示范围，再导出交付素材。"];
    return (
        <WorkspacePage>
            <div className="screen-creation-page-inner screen-studio" data-step={step}>
                <div className="screen-mode-bar">
                    <Link className="screen-back" to="/screen-creation">
                        <ArrowLeft size={15} />
                        异形屏项目首页
                    </Link>
                    {props.agent && !props.resumeDraft && (
                        <div className="screen-mode-switch" role="group" aria-label="创作方式">
                            <button type="button" aria-pressed={!chatting} onClick={() => props.agent?.setActive(false)}>
                                <ListOrdered size={16} />
                                分步创作
                            </button>
                            <button type="button" aria-pressed={chatting} onClick={() => props.agent?.setActive(true)}>
                                <MessagesSquare size={16} />
                                Agent 对话
                            </button>
                        </div>
                    )}
                </div>
                <PageHeader
                    title={props.sceneName || "异形屏创作"}
                    actions={
                        <div className="screen-review-actions">
                            {props.canvasId && <CanvasSyncStatus projectId={props.canvasId} />}
                            {props.drafts.length > 1 && (
                                <Select
                                    className="screen-draft-picker"
                                    ariaLabel="切换草稿"
                                    prefix={<GitBranch size={15} aria-hidden />}
                                    disabled={disabled}
                                    value={props.activeDraft}
                                    onChange={props.switchDraft}
                                    options={props.drafts.map(({ id, label }) => ({ value: id, label }))}
                                    popupMatchSelectWidth={224}
                                    placement="bottomRight"
                                />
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
                            <Button disabled={busy || !!promptWait || uploading || loading || !props.canvasId} onClick={props.openCanvas}>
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
                                <nav ref={navRef} aria-label="异形屏制作步骤" className="screen-step-nav">
                                    {screenProjectSteps.map((label, index) => {
                                        const number = (index + 1) as ScreenProjectStep;
                                        return (
                                            <button
                                                type="button"
                                                key={label}
                                                data-complete={props.completedSteps.includes(number) && step !== number}
                                                disabled={disabled}
                                                aria-current={step === number ? "step" : undefined}
                                                aria-label={"第 " + number + " 步 " + label}
                                                onClick={() => props.goStep(number)}
                                            >
                                                <span>{props.completedSteps.includes(number) && step !== number ? <Check size={14} /> : number}</span>
                                                {label}
                                            </button>
                                        );
                                    })}
                                </nav>
                                <div className={chatting ? "screen-with-agent" : "screen-step-main"}>
                                    {props.agent && <ScreenAgentPanel key={props.activeDraft} studio={props} agent={props.agent} visible={!!chatting} />}
                                    <div className="screen-step-content">
                                        {step === 5 || step === 6 ? (
                                            <ScreenVersionReview
                                                key={step}
                                                projectId={props.canvasId}
                                                results={props.results}
                                                selected={props.selectedResultId}
                                                onSelect={props.setSelectedResultId}
                                                onEdit={props.editVersion}
                                                onDownload={props.downloadResult}
                                                delivered={props.deliveryId}
                                                busy={disabled}
                                                refinement={refinement}
                                                reviewNotice={
                                                    step === 6 ? (
                                                        <section className="screen-upscale-placeholder" aria-label="扩精度">
                                                            <h3>
                                                                <ScanSearch size={16} />
                                                                AI 扩精度
                                                            </h3>
                                                            <p>扩精度暂未开放。{canPackage ? "可直接交付当前版本，导出不会调用 AI 放大。" : item ? "当前版本仅支持单图下载。" : "生成单帧后，可直接选择版本交付。"}</p>
                                                            <Button disabled>扩精度（暂未开放）</Button>
                                                        </section>
                                                    ) : undefined
                                                }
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
                                    </div>
                                </div>
                                <footer className="screen-step-footer">
                                    <div role="status" aria-live="polite">
                                        <strong>
                                            {promptWait || props.busy || props.statusText === "此版本已选定并导出" ? props.statusText : step === 4 ? props.quoteLabel : `第 ${step} 步 / 共 ${screenProjectSteps.length} 步 · ${screenProjectSteps[step - 1]}`}
                                            {promptWait && <PromptElapsed startedAt={promptWait.startedAt} />}
                                            {step >= 5 && selectedLabel && ` · ${selectedLabel}`}
                                        </strong>
                                        {promptWait ? (
                                            <small>
                                                {promptWait.automatic ? "完成后自动生成一张图片。停止等待将保留原稿，不再生图。" : "完成后可继续编辑，再点「生成单帧」。停止等待将保留原稿。"}
                                                已提交的文字任务仍可能计费。
                                            </small>
                                        ) : step === 4 && props.error ? (
                                            <small className="screen-step-error" role="alert">
                                                {props.error}
                                            </small>
                                        ) : (
                                            <small>
                                                {props.uploading
                                                    ? "正在上传素材…"
                                                    : step === 4
                                                      ? props.disabledReason
                                                      : step >= 5 && item && !canPackage
                                                        ? "此版本可单独下载成图"
                                                        : issue || props.storageNotice || (step >= 5 && !item ? "请先在第 4 步生成单帧。" : guidance[step - 1])}
                                            </small>
                                        )}
                                    </div>
                                    <div className="screen-review-actions">
                                        {step > 1 && (
                                            <Button icon={<ArrowLeft size={14} />} disabled={disabled} onClick={() => props.goStep((step - 1) as ScreenProjectStep)}>
                                                上一步
                                            </Button>
                                        )}

                                        {step < 4 && (
                                            <Button type="primary" disabled={disabled || !!issue} onClick={() => props.advance()}>
                                                {nextLabels[step - 1]}
                                                <ArrowRight size={14} />
                                            </Button>
                                        )}
                                        {step === 4 && item && (
                                            <>
                                                <Button disabled={disabled} onClick={() => props.goStep(6)}>
                                                    跳过精修，直接交付
                                                </Button>
                                                <Button disabled={disabled} onClick={() => props.goStep(5)}>
                                                    进入精修
                                                    <ArrowRight size={14} />
                                                </Button>
                                            </>
                                        )}
                                        {promptWait && <Button onClick={promptWait.stop}>停止等待</Button>}
                                        {step === 4 && (
                                            <Button type="primary" loading={busy || !!promptWait} disabled={disabled || !!promptWait || !props.canGenerate} onClick={props.generate}>
                                                {promptWait ? promptWaitLabels[promptWait.phase] : props.generateLabel || "生成一张"}
                                            </Button>
                                        )}
                                        {step === 5 && item && (
                                            <Button disabled={disabled} onClick={() => props.goStep(6)}>
                                                前往交付
                                                <ArrowRight size={14} />
                                            </Button>
                                        )}
                                        {step === 6 && canPackage && (
                                            <Button disabled={disabled || !props.canvasId} onClick={props.openVersionInCanvas}>
                                                将此版带入画布
                                            </Button>
                                        )}
                                        {step >= 5 && item && (
                                            <Button type="primary" loading={busy} disabled={disabled} icon={<Download size={15} />} onClick={canPackage ? props.exportSelected : () => props.downloadResult(item.id)}>
                                                {canPackage ? "选定此版并导出" : isRefinement ? "下载此轮成图" : "下载历史成图"}
                                            </Button>
                                        )}
                                        {step >= 5 && !item && (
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
