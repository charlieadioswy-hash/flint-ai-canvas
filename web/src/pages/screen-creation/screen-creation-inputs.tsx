import { Button, Input } from "antd";
import { ImagePlus, Scan, Upload, X } from "lucide-react";
import { useId, useRef, useState, type ChangeEvent, type DragEvent } from "react";
import { cn } from "@/lib/utils";
import { ScreenCreationPreviewImage } from "./screen-creation-preview-image";
import type { ScreenCreationImage, ScreenCreationWorkspaceProps } from "./screen-creation-types";

export function WizardText({ label, value, setValue, placeholder, multi = false, required = false }: { label: string; value: string; setValue: (s: string) => void; placeholder?: string; multi?: boolean; required?: boolean }) {
    const id = useId();
    const props = { id, value, placeholder, onChange: (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setValue(e.target.value), "aria-required": required };
    return (
        <div className="screen-creation-field">
            <label htmlFor={id}>
                {label}
                {required && <small className="screen-wizard-required">必填</small>}
            </label>
            {multi ? <Input.TextArea {...props} autoSize={{ minRows: 2, maxRows: 7 }} /> : <Input {...props} />}
        </div>
    );
}

export function ImageUpload({
    label,
    hint,
    value,
    optional = false,
    accept = "image/png,image/jpeg",
    disabled,
    onUpload,
    onClear,
}: {
    label: string;
    hint: string;
    value: ScreenCreationImage | null;
    optional?: boolean;
    accept?: string;
    disabled: boolean;
    onUpload: (file: File) => void | Promise<void>;
    onClear?: () => void;
}) {
    const inputRef = useRef<HTMLInputElement>(null);
    const [dragging, setDragging] = useState(false);
    const upload = (file: File | undefined) => {
        if (file && !disabled) void onUpload(file);
    };
    const onDrop = (event: DragEvent<HTMLDivElement>) => {
        event.preventDefault();
        setDragging(false);
        upload(event.dataTransfer.files[0]);
    };

    return (
        <div className="screen-creation-upload-field">
            <div className="screen-creation-field-label">
                <span>{label}</span>
                {optional ? <small>可选</small> : null}
            </div>
            <div
                className={cn("screen-creation-upload", dragging && "is-dragging", value && "has-image", disabled && "is-disabled")}
                onDragOver={(event) => {
                    event.preventDefault();
                    if (!disabled) setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={onDrop}
            >
                <input
                    ref={inputRef}
                    type="file"
                    accept={accept}
                    aria-label={`上传${label}`}
                    className="sr-only"
                    tabIndex={-1}
                    disabled={disabled}
                    onChange={(event) => {
                        upload(event.target.files?.[0]);
                        event.target.value = "";
                    }}
                />
                <button className="screen-creation-upload-trigger" type="button" disabled={disabled} onClick={() => inputRef.current?.click()} aria-label={value ? `更换${label}` : `上传${label}`}>
                    {value ? (
                        <span className="screen-creation-upload-thumb">
                            <ScreenCreationPreviewImage
                                storageKey={value.storageKey}
                                src={value.url}
                                alt={value.name}
                                fallback={
                                    <span role="img" aria-label={`${label}暂时无法显示`}>
                                        <Scan className="size-5" />
                                    </span>
                                }
                            />
                        </span>
                    ) : (
                        <span className="screen-creation-upload-icon">{optional ? <ImagePlus className="size-5" /> : <Upload className="size-5" />}</span>
                    )}
                    <span className="screen-creation-upload-copy">
                        <strong>{value?.name || `上传${label}`}</strong>
                        <small>{value ? [value.width && value.height ? `${value.width} × ${value.height}` : "", "点击更换"].filter(Boolean).join(" · ") : hint}</small>
                    </span>
                </button>
                {value && onClear ? <Button type="text" size="small" className="screen-creation-upload-remove" icon={<X className="size-3.5" />} aria-label={`移除${label}`} disabled={disabled} onClick={onClear} /> : null}
            </div>
        </div>
    );
}

export function ScreenCreationGenerationMode({
    generationMode,
    setGenerationMode,
    imageToImageUnavailableReason,
    disabled,
    standardReferences = false,
}: Pick<ScreenCreationWorkspaceProps, "generationMode" | "setGenerationMode" | "imageToImageUnavailableReason"> & { disabled: boolean; standardReferences?: boolean }) {
    return (
        <div className="screen-creation-generation-mode">
            <span className="screen-creation-field-label">生成方式</span>
            <div className="screen-creation-mode-options" role="group" aria-label="生成方式">
                <button type="button" aria-pressed={generationMode === "text2img"} disabled={disabled} onClick={() => setGenerationMode("text2img")}>
                    {standardReferences ? "参考图创作" : "文生图"}
                </button>
                <button type="button" aria-pressed={generationMode === "img2img"} disabled={disabled || Boolean(imageToImageUnavailableReason)} onClick={() => setGenerationMode("img2img")}>
                    {standardReferences ? "添加内容原图" : "图生图"}
                </button>
            </div>
            {!standardReferences && <p className="screen-creation-hint">{generationMode === "img2img" ? "在内容原图基础上生成画面，可在高级设置中开启蒙版重绘。" : "按描述创作新画面，使用屏幕蒙版约束形状与显示范围。"}</p>}
            {imageToImageUnavailableReason ? (
                <p className="screen-creation-hint" role="status">
                    {imageToImageUnavailableReason}
                </p>
            ) : null}
        </div>
    );
}
