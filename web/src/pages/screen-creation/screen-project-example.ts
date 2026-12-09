import { getActiveUserScope } from "@/lib/user-scope";
import { emptyScreenWorkflow, type ScreenProjectDraft } from "@/lib/canvas/irregular-screen-workflow";
import type { IrregularScreenImage } from "@/lib/canvas/irregular-screen-domain";
import { resourceStorageKey, uploadResourceFile } from "@/services/api/resources";

const exampleInputs = [
    { role: "uv", src: new URL("./screen-example/music-box-uv.png", import.meta.url).href, name: "八音盒线稿图.png", width: 1280, height: 721 },
    { role: "mask", src: new URL("./screen-example/music-box-mask.png", import.meta.url).href, name: "八音盒显示范围.png", width: 1280, height: 721 },
    { role: "subject", src: new URL("./screen-example/music-box-subject.jpg", import.meta.url).href, name: "双人木雕.jpg", width: 268, height: 304 },
] as const;

export async function prepareScreenProjectExample(operationId: string): Promise<ScreenProjectDraft> {
    const scope = getActiveUserScope();
    const [uv, mask, subject] = await Promise.all(
        exampleInputs.map(async ({ src, name, width, height, role }): Promise<IrregularScreenImage> => {
            const response = await fetch(src);
            if (!response.ok) throw new Error(`读取示例素材「${name}」失败`);
            const blob = await response.blob();
            if (getActiveUserScope() !== scope) throw new Error("账号已切换，请重新选择示例");
            const file = await uploadResourceFile(blob, "image", { fileName: name, width, height, idempotencyKey: `screen-example-${operationId}-${role}` });
            return { storageKey: resourceStorageKey(file.id), width, height, name, bytes: file.size, mimeType: file.mimeType };
        }),
    );
    const draft = emptyScreenWorkflow().drafts.main;
    return {
        ...draft,
        uv,
        originalUV: { ...uv },
        mask,
        subject,
        // Canvas canonicalization traverses the two media fields independently.
        subjectOriginal: { ...subject },
        maskMode: "luminance" as const,
        maskSource: "uploaded",
        fields: {
            ...draft.fields,
            scene: "八音盒内厅",
            frameMaterial: "雕花胡桃木",
            frameShape: "双层雕花边框，转角处连续衔接。",
            space: "两侧内厅沿折角延伸，圆台在前，拱窗位于后墙。",
            subject: "双人木雕",
            position: "圆台中央",
            traits: ["造型", "姿态"],
            foreground: "圆台前沿",
            midground: "双人木雕",
            background: "拱窗与木质内厅",
            lighting: "暖金主光从顶部照亮木雕。",
            finish: "木纹清晰，金属装饰保留适度反射。",
            useSubject: true,
        },
    };
}
