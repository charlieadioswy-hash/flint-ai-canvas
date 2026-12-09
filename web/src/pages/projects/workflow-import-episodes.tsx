import { useId, useState } from "react";
import { Button, Input } from "antd";

import { AppModal } from "@/components/ui/product/app-modal";
import { EPISODE_SOURCE_CHARS, sourceChars } from "@/lib/drama/novel-parse";
import type { CreateDramaInput } from "@/services/api/drama";

type Chapters = CreateDramaInput["chapters"];

export function WorkflowImportEpisodes({ chapters: initial, unit = "episode", onApply, onCancel }: { chapters: Chapters; unit?: "episode" | "chapter"; onApply: (chapters: Chapters) => void; onCancel: () => void }) {
    const id = useId();
    const [chapters, setChapters] = useState(initial);
    const [selected, setSelected] = useState(0);
    const [error, setError] = useState("");
    const chapter = chapters[selected];
    const item = unit === "chapter" ? "章" : "集";
    const group = unit === "chapter" ? "章节" : "分集";

    const update = (patch: Partial<Chapters[number]>) => {
        setChapters((current) => current.map((item, index) => (index === selected ? { ...item, ...patch } : item)));
        setError("");
    };
    const add = () => {
        setChapters((current) => [...current.slice(0, selected + 1), { title: "", text: "" }, ...current.slice(selected + 1)]);
        setSelected(selected + 1);
        setError("");
    };
    const remove = () => {
        setChapters((current) => current.filter((_, index) => index !== selected));
        setSelected(Math.min(selected, chapters.length - 2));
        setError("");
    };
    const apply = () => {
        const invalid = chapters.findIndex(({ text }) => {
            const chars = sourceChars(text);
            return chars === 0 || chars > EPISODE_SOURCE_CHARS;
        });
        if (invalid >= 0) {
            setSelected(invalid);
            setError(chapters[invalid].text.trim() ? `本${item}正文不能超过 1.2 万字。` : `请填写本${item}正文，或移除这一${item}。`);
            return;
        }
        onApply(chapters.map((chapter, index) => ({ ...chapter, title: chapter.title.trim() || `第 ${index + 1} ${item}` })));
    };

    return (
        <AppModal open title={`调整${group}`} aria-label={`调整${group}`} rootClassName="drama-root" width={640} centered footer={null} onCancel={onCancel}>
            <form
                className="flex flex-col gap-3 pt-2 text-sm"
                onSubmit={(event) => {
                    event.preventDefault();
                    apply();
                }}
            >
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <label htmlFor={`${id}-episodes`}>{group}</label>
                    <p role="status">
                        共 {chapters.length} {item}
                    </p>
                </div>
                <select
                    id={`${id}-episodes`}
                    className="w-full rounded-md border border-border bg-background px-3 py-2 text-foreground"
                    value={selected}
                    onChange={(event) => {
                        setSelected(Number(event.target.value));
                        setError("");
                    }}
                >
                    {chapters.map(({ title }, index) => (
                        <option key={index} value={index}>
                            {`${index + 1}. ${title.trim() || `第 ${index + 1} ${item}`}`}
                        </option>
                    ))}
                </select>
                <div className="flex flex-wrap gap-2">
                    <Button onClick={add}>在本{item}后添加</Button>
                    <Button danger disabled={chapters.length === 1} onClick={remove}>
                        移除本{item}
                    </Button>
                </div>
                <label htmlFor={`${id}-title`}>本{item}标题</label>
                <Input id={`${id}-title`} value={chapter.title} maxLength={200} placeholder={`第 ${selected + 1} ${item}`} onChange={(event) => update({ title: event.target.value })} />
                <label htmlFor={`${id}-text`}>本{item}正文</label>
                <Input.TextArea id={`${id}-text`} value={chapter.text} autoSize={{ minRows: 5, maxRows: 12 }} aria-invalid={Boolean(error)} onChange={(event) => update({ text: event.target.value })} />
                {error ? (
                    <p role="alert" className="text-[var(--status-error)]">
                        {error}
                    </p>
                ) : null}
                <div className="mt-2 flex justify-end gap-2">
                    <Button onClick={onCancel}>取消</Button>
                    <Button type="primary" htmlType="submit">
                        应用{group}
                    </Button>
                </div>
            </form>
        </AppModal>
    );
}
