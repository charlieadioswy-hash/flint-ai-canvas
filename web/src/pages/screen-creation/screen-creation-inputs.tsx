import { Button, Input, Popover } from "antd";
import { CircleHelp, ImagePlus, Scan, Upload, X } from "lucide-react";
import { useId, useRef, useState, type ChangeEvent, type DragEvent, type Ref } from "react";
import { cn } from "@/lib/utils";
import { ScreenCreationPreviewImage } from "./screen-creation-preview-image";
import type { ScreenCreationImage } from "./screen-creation-types";

type FieldHelp = { description: string; example: string };

export function WizardFieldHelp({ label, description, example }: FieldHelp & { label: string }) {
    const [open, setOpen] = useState(false);
    return (
        <Popover
            trigger="click"
            placement="bottomLeft"
            open={open}
            onOpenChange={setOpen}
            destroyOnHidden
            content={
                <div className="w-72 max-w-[calc(100vw-48px)] space-y-2 leading-relaxed">
                    <p>{description}</p>
                    <p>例如，{example}</p>
                </div>
            }
        >
            <button
                type="button"
                className="screen-creation-help size-6 shrink-0"
                aria-label={`查看${label}说明`}
                aria-expanded={open}
                onBlur={(event) => {
                    if (event.relatedTarget) setOpen(false);
                }}
                onKeyDown={(event) => {
                    if (open && event.key === "Escape") {
                        event.stopPropagation();
                        setOpen(false);
                    }
                }}
            >
                <CircleHelp aria-hidden="true" />
            </button>
        </Popover>
    );
}

export function WizardText({
    label,
    value,
    setValue,
    placeholder,
    hint,
    help,
    multi = false,
    required = false,
    invalid = false,
}: {
    label: string;
    value: string;
    setValue: (s: string) => void;
    placeholder?: string;
    hint?: string;
    help?: FieldHelp;
    multi?: boolean;
    required?: boolean;
    invalid?: boolean;
}) {
    const id = useId();
    const hintId = hint ? `${id}-hint` : undefined;
    const inputClass = cn(required && "screen-wizard-required-input", invalid && "screen-wizard-invalid-input");
    const props = {
        id,
        value,
        placeholder,
        onChange: (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setValue(e.target.value),
        "aria-required": required,
        "aria-invalid": invalid || undefined,
        "aria-describedby": hintId,
        className: inputClass,
    };
    return (
        <div className="screen-creation-field">
            <div className={cn("screen-creation-setting-label", hint && "screen-creation-setting-label--hint")}>
                <label htmlFor={id}>
                    {label}
                    {required && (
                        <small className="screen-wizard-required" aria-hidden="true">
                            必填
                        </small>
                    )}
                </label>
                {hint && (
                    <span id={hintId} className="screen-wizard-label-hint">
                        {hint}
                    </span>
                )}
                {help && <WizardFieldHelp label={label} {...help} />}
            </div>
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
    triggerRef,
    onUpload,
    onClear,
}: {
    label: string;
    hint: string;
    value: ScreenCreationImage | null;
    optional?: boolean;
    accept?: string;
    disabled: boolean;
    triggerRef?: Ref<HTMLButtonElement>;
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
                <button ref={triggerRef} className="screen-creation-upload-trigger" type="button" disabled={disabled} onClick={() => inputRef.current?.click()} aria-label={value ? `更换${label}` : `上传${label}`}>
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
