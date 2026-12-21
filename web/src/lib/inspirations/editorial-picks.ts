import type { CreationInspiration } from "./catalog";

type EditorialPick = Required<Pick<CreationInspiration, "id" | "title" | "mode" | "image" | "category" | "ratio" | "credit" | "description" | "prompt">> & {
    platform: string;
    evidence: string;
    referenceDate: string;
    input: string;
    tip: string;
    links: { label: string; url: string }[];
};

// image 为原案例发布图或视频封面。提示词为独立改写，日期取原帖或案例报道日期。
const picks: EditorialPick[] = [
    {
        id: "flint:campaign-29278-GKNn28h_WVWYPF-L",
        platform: "SocialBeta",
        credit: "COSTA × RITUALS",
        evidence: "品牌发布图",
        referenceDate: "2026-12-20",
        links: [
            {
                label: "查看品牌案例",
                url: "https://socialbeta.com/campaign/29278",
            },
            {
                label: "品牌原帖",
                url: "https://mp.weixin.qq.com/s/d60Wt1BH9cg4KfEQCB4S7g",
            },
        ],
        title: "香氛和咖啡的双人礼盒",
        mode: "image",
        image: "https://socialbeta.oss-cn-hangzhou.aliyuncs.com/upload/198246-GKNn28h_WVWYPF-L.jpg",
        category: "品牌广告",
        ratio: "3:4",
        input: "一张产品正面图和一张饮品图",
        description: "咖啡的香气和护肤的仪式感，共用一束午后光。",
        prompt: "竖版商业静物，浅杏色墙面上落下一道窄窄的窗影。使用上传的红色护理产品和咖啡杯，杯子放在右前方，产品高低错落排在左侧朱红色矮台上。半开的无字礼盒悬在后景，盒盖微倾。暖色主光从画面左上进入，陶瓷与哑光纸盒分别呈现不同反射，给顶部预留两行标题空间。保留原包装比例，不添加商标或多余瓶子。",
        tip: "把杯碟和盒底置于不同高度，避免两件主角相互遮挡。",
    },
    {
        id: "flint:BV1wmCQz5Etm",
        platform: "哔哩哔哩",
        credit: "数字生命卡兹克",
        evidence: "视频封面",
        referenceDate: "2026-12-14",
        links: [
            {
                label: "观看原作",
                url: "https://www.bilibili.com/video/BV1wmCQz5Etm/",
            },
        ],
        title: "走进《清明上河图》",
        mode: "video",
        image: "https://i2.hdslb.com/bfs/archive/c9751d0d1f8cb4569e743434e2db26503be2b64c.jpg@1200w_630h",
        category: "文旅",
        ratio: "16:9",
        input: "一幅有桥梁或街巷的授权古画",
        description: "从河上的一艘小船出发，把画中街市变成能穿行的空间。",
        prompt: "横屏 16:9，8 秒，参考古画中的河道、桥面和摊铺位置。0–2 秒，从船头望向晨雾里的木拱桥，跟随水波轻微起伏。2–5 秒，摄影机平稳接近桥下，桥上两位行人停步向下看，近处缆绳掠过画面。5–8 秒，镜头穿出桥洞，远方铺面开门，蒸笼冒出热气。保持桥体结构与水流方向一致，避免镜头穿过物体。",
        tip: "先定桥洞的消失点，再让行人做少量局部动作。发布时注明艺术重构。",
    },
    {
        id: "flint:eugbass-seedance-2-5-ai-bdd7f220ef37",
        platform: "X",
        credit: "@EugBass",
        evidence: "Seedance 2.5 视频封面",
        referenceDate: "2026-12-16",
        links: [
            {
                label: "创作者原帖",
                url: "https://x.com/EugBass/status/2133177417275453805",
            },
        ],
        title: "雪地白马上的反向骑射",
        mode: "video",
        image: "https://media.goodcase.ai/cases/92b4f5559b78.jpg",
        category: "动作",
        ratio: "9:16",
        input: "雪景与成年角色的服装参考图",
        description: "白雪、红衣和一条弓弦，让观众先看清动作再跟上箭。",
        prompt: "9:16 竖版奇幻动作镜头，时长 6 秒。雪原一匹白马由左向右奔跑，成年女骑手穿红色短披风。0–2 秒，侧向平行跟拍，保持马匹四肢完整入画。2–4 秒，骑手缓缓向后仰身，以夸张的杂技姿态向身后拉弓。4–6 秒，镜头跟随箭的运动切向远处，空中一个粉色气球破裂，细碎彩纸落在雪上。保持风向与红色披风方向连贯。",
        tip: "复杂姿势先做关键帧，射箭和气球破裂分镜生成，避免人物和弓弦错位。",
    },
    {
        id: "flint:campaign-29266-uvnO1sXjLG8-G76C",
        platform: "SocialBeta",
        credit: "FILA",
        evidence: "品牌发布图",
        referenceDate: "2026-12-17",
        links: [
            {
                label: "查看品牌案例",
                url: "https://socialbeta.com/campaign/29266",
            },
            {
                label: "品牌原帖",
                url: "https://weibo.com/1805556960/Rwkv2yXnZ",
            },
        ],
        title: "把列车窗变成杂志封面",
        mode: "image",
        image: "https://socialbeta.oss-cn-hangzhou.aliyuncs.com/upload/210618-uvnO1sXjLG8-G76C.jpg",
        category: "时尚人像",
        ratio: "3:4",
        input: "一张成年模特半身照和服装参考",
        description: "框住车厢里的一瞬间，让人物从报纸里探出头来。",
        prompt: "竖版 3:4 时装摄影，复古列车车厢里有深蓝色丝绒座椅、深红色木饰面与黄铜扶手。使用参考服装，成年模特坐在靠窗位置，举起一张米黄色对开报纸，脸部和一只衣袖从纸上的矩形开口自然探出。车窗光擦过脸颊，报纸有真实折痕与投影。视线看向左上方，保留衣服纹理，报头留空。",
        tip: "先做无字报纸，后期再放自己的刊名，能减少版面上的乱码。",
    },
    {
        id: "flint:marryevan999-seedance-2-5-ai-55049b8db6a9",
        platform: "X",
        credit: "@marryevan999",
        evidence: "Seedance 2.5 视频封面",
        referenceDate: "2026-12-15",
        links: [
            {
                label: "创作者原帖",
                url: "https://x.com/marryevan999/status/2132727858049208355",
            },
        ],
        title: "视频通话另一头的人",
        mode: "video",
        image: "https://media.goodcase.ai/cases/61b2758af4b8.jpg",
        category: "叙事短片",
        ratio: "9:16",
        input: "一张成年角色的定妆照",
        description: "把团聚的线索藏进手机里的一声门铃。",
        prompt: "竖屏 9:16，10 秒，冬夜。0–3 秒，一个穿浅色毛衣的成年女子坐在灯串旁看着手机，嘴角轻轻翘起，背景虚化。3–5 秒，手机里先传出门铃声，随后屋内响起同一声门铃，她抬眼望向门口。5–8 秒，从背后跟随她起身开门，冷蓝的雪光照进暖色客厅。8–10 秒，门外的人收起手中手机，两人相视一笑。无字幕，保持角色发型和衣服一致。",
        tip: "先生成室内和门外两个镜头，再用相同的门铃声连接。",
    },
    {
        id: "flint:campaign-29101-uu5d42ULWvxuB5AI",
        platform: "SocialBeta",
        credit: "B&C × Hunter",
        evidence: "品牌发布图",
        referenceDate: "2026-12-09",
        links: [
            {
                label: "查看品牌案例",
                url: "https://socialbeta.com/campaign/29101",
            },
            {
                label: "品牌原帖",
                url: "https://weibo.com/7549787689/RsSPgbBcQ",
            },
        ],
        title: "红格纹里的冬日烘焙",
        mode: "image",
        image: "https://socialbeta.oss-cn-hangzhou.aliyuncs.com/upload/198246-uu5d42ULWvxuB5AI.jpg",
        category: "品牌广告",
        ratio: "9:4",
        input: "三款甜品图和一张包装图",
        description: "同一组红色，分别拍成餐桌、悬浮和礼物三幅画。",
        prompt: "横向三联画，三个等宽分区，奶油白和蔓越莓红贯穿整组。左侧在红色格纹桌布上摆放草莓蛋糕、杯子和礼盒，中间改用米白背景，盒盖向上弹起，小饼干和丝带停在半空。右侧是一束暖光照亮红色包装和一只甜点盘，背景深红。三张照片的光从同一方向照入，保持包装图案和产品颜色一致，画面之间不要出现粗边框。",
        tip: "分三张竖图制作，再横向拼接，尺寸更可控。",
    },
    {
        id: "flint:seedance-2-5-scene-description-8efb3c582a0a",
        platform: "X",
        credit: "@SadiaMalik182",
        evidence: "Seedance 2.5 视频封面",
        referenceDate: "2026-12-10",
        links: [
            {
                label: "创作者原帖",
                url: "https://x.com/SadiaMalik182/status/2130956583073165475",
            },
        ],
        title: "死神留下来吃了碗面",
        mode: "video",
        image: "https://media.goodcase.ai/cases/139d18d221f9.jpg",
        category: "叙事短片",
        ratio: "9:16",
        input: "可选一张老厨房的场景参考",
        description: "让一个最不该出现在厨房的客人，接住一把擀面杖。",
        prompt: "竖版 9:16，12 秒，意大利乡间老厨房，侧窗自然光。0–3 秒，奶奶正在木桌前揉面，身后安静地出现一个穿深色斗篷的高大访客。3–6 秒，她头也不回地递出一把擀面杖，对方犹豫半拍接过。6–9 秒，访客小心地推平面团，袖口沾了面粉。9–12 秒，切到两人隔桌吃面，奶奶顺手给客人添了一勺汤。朴实写实，无惊吓效果，无台词。",
        tip: "访客动作越笨拙克制，角色反差越鲜明。留半秒空拍给观众反应。",
    },
    {
        id: "flint:campaign-29236-zf8EOpozuEpSzXOA",
        platform: "SocialBeta",
        credit: "IKEA Philippines",
        evidence: "品牌发布图",
        referenceDate: "2026-12-14",
        links: [
            {
                label: "查看品牌案例",
                url: "https://socialbeta.com/campaign/29236",
            },
        ],
        title: "背影里的一个拥抱",
        mode: "image",
        image: "https://socialbeta.oss-cn-hangzhou.aliyuncs.com/upload/210618-zf8EOpozuEpSzXOA.png",
        category: "品牌广告",
        ratio: "3:4",
        input: "两只不同大小的玩偶照片",
        description: "两个背影和一只搭在肩上的手，就能交代它们的关系。",
        prompt: "3:4 竖版公益海报。使用参考图中的两只毛绒玩偶，背向镜头并肩坐在白色无缝台面，大玩偶的手臂从小玩偶身后绕过去，轻轻落在它的远侧肩头。画面下方是柔软绒毛的细节，接触处有轻微压痕，阴影自然。上方留出三分之一纯净白色空间。平视机位，漫射柔光，不加入文字、品牌符号和无关道具。",
        tip: "只借鉴姿态和留白，使用自己的角色与文案。",
    },
    {
        id: "flint:miiarosee7-seedance-2-5-ai-d5a22380b193",
        platform: "X",
        credit: "@miiarosee7",
        evidence: "Seedance 2.5 视频封面",
        referenceDate: "2026-12-17",
        links: [
            {
                label: "创作者原帖",
                url: "https://x.com/miiarosee7/status/2133506354749063636",
            },
        ],
        title: "午夜舞会的最后一拍",
        mode: "video",
        image: "https://media.goodcase.ai/cases/13d5506dd869.jpg",
        category: "叙事短片",
        ratio: "16:9",
        input: "舞会场景与成年角色的面具参考图",
        description: "前景舞伴转身的一瞬间，面具后露出异样的眼神。",
        prompt: "横屏 16:9，8 秒，暖金色枝形吊灯下的冬夜假面舞会。0–3 秒，镜头绕过前景两位旋转的成年舞者，找到远处一位穿暗红色礼服的来宾。3–5 秒，钟声响起，舞者停步，她向镜头转过脸。5–8 秒，推到眼睛近景，金色面具后的一只瞳孔悄悄收成一条细线。保留周围人的正常神态，避免全脸变形和突兀闪烁。",
        tip: "超现实变化只留给最后一秒，镜头前段保持正常社交氛围。",
    },
    {
        id: "flint:campaign-29180-Akr75t4gKMwvxXlw",
        platform: "SocialBeta",
        credit: "全家 × Fantastic Man",
        evidence: "品牌发布图",
        referenceDate: "2026-12-07",
        links: [
            {
                label: "查看品牌案例",
                url: "https://socialbeta.com/campaign/29180",
            },
            {
                label: "品牌原帖",
                url: "https://weibo.com/7925972331/RunnJEyZs",
            },
        ],
        title: "把杂志办成一家便利店",
        mode: "image",
        image: "https://socialbeta.oss-cn-hangzhou.aliyuncs.com/upload/198246-Akr75t4gKMwvxXlw.jpg",
        category: "品牌广告",
        ratio: "9:4",
        input: "一个门店场景和一本自有刊物",
        description: "把报刊亭、食品包装和冷柜做成同一期杂志的三页。",
        prompt: "用三张等宽相邻的竖版纪实照片组成一张横幅。左图用广角拍红色报刊架和成排杂志，中图用微距俯拍一本杂志旁的三明治，右图用略倾斜的视角拍冰柜里的玻璃饮料瓶。每张都让同一种草绿和鲜红形成呼应，保留透明包装的反光、纸张折角和冷柜水珠，轻微机顶闪光感。刊物封面沿用参考图，不生成其他品牌名。",
        tip: "先拍全景，再用颜色和纹理将两张细节图串联。",
    },
    {
        id: "flint:krishnasagrawal-seedance-2-5-ai-83bfab2b6fe6",
        platform: "X",
        credit: "@Krishnasagrawal",
        evidence: "Seedance 2.5 视频封面",
        referenceDate: "2026-12-09",
        links: [
            {
                label: "创作者原帖",
                url: "https://x.com/Krishnasagrawal/status/2130715475055358166",
            },
        ],
        title: "用黏土演一遍货币史",
        mode: "video",
        image: "https://media.goodcase.ai/cases/e0f0380365f1.jpg",
        category: "创意动画",
        ratio: "3:4",
        input: "可选一张手工黏土质感参考图",
        description: "一枚硬币在小人手中经过几个时代，像沿着时间传递。",
        prompt: "3:4 竖版定格动画，9 秒，手工黏土微缩世界，始终平视一张木桌。0–3 秒，两个黏土小人交换贝壳和谷物。3–6 秒，一只手把贝壳推向右侧，下个镜头同一位置变成一叠带压痕的金属圆片。6–9 秒，圆片滚过桌面后摊成纸币，再折成发光的小手机。每次转变都保留物体的朝向和运动速度，表面有指纹与手捏痕迹。",
        tip: "每个时代单独生成一小段，把桌沿和手的位置作为剪辑对齐点。",
    },
    {
        id: "flint:campaign-29266-UHByoUi-kK6Ws7En",
        platform: "SocialBeta",
        credit: "FILA",
        evidence: "品牌发布图",
        referenceDate: "2026-12-17",
        links: [
            {
                label: "查看品牌案例",
                url: "https://socialbeta.com/campaign/29266",
            },
            {
                label: "品牌原帖",
                url: "https://weibo.com/1805556960/Rwkv2yXnZ",
            },
        ],
        title: "回家列车上的针织肖像",
        mode: "image",
        image: "https://socialbeta.oss-cn-hangzhou.aliyuncs.com/upload/210618-UHByoUi-kK6Ws7En.png",
        category: "时尚人像",
        ratio: "3:4",
        input: "成年模特与针织单品的参考图",
        description: "让车窗、木饰和蓝色座椅衬托一件暖色针织衫。",
        prompt: "竖版 3:4 冬季时装肖像。成年模特坐在复古列车的深蓝色丝绒座椅中，穿参考图里的针织上衣，一只手搭在椅背上，放松地看向窗外。背景是深棕木饰、暗红墙面和细窄黄铜线条。窗边暖光只落在半边脸与胸前的织物，远处座椅沉入阴影，保留衣料纤维和皮肤细节。镜头与眼睛等高，人物略偏右，避免平铺式商品白底效果。",
        tip: "把服装作为输入参考，优先固定织纹和配色，模特姿态仅作参考。",
    },
];

const byId = new Map(picks.map((pick) => [pick.id, pick]));

export function editorialPickOf(item: CreationInspiration) {
    return item.id ? byId.get(item.id) : undefined;
}

// 按原页标注的日历日期计算，收录时间不参与。只有可回溯原作的图像、视频才进入近期列表。
export function recentOriginals(entries: CreationInspiration[], day: string) {
    const start = new Date(day);
    start.setUTCDate(start.getUTCDate() - 29);
    const first = start.toISOString().slice(0, 10);
    return entries
        .filter((item) => {
            const date = item.publishedAt?.slice(0, 10);
            if (!date || date < first || date > day || !Number.isFinite(Date.parse(date))) return false;
            if (item.mode === "text" || !item.image.startsWith("https://")) return false;
            const pick = editorialPickOf(item);
            return pick ? item.image === pick.image : Boolean(item.sourceUrl?.startsWith("https://") && (item.sourceId === "seedance" || item.sourceId === "youmind"));
        })
        .sort((a, b) => b.publishedAt!.localeCompare(a.publishedAt!));
}

export const editorialInspirations: CreationInspiration[] = picks.map(({ id, title, mode, image, category, description, prompt, ratio, referenceDate, credit }) => ({
    id,
    title,
    mode,
    image,
    category,
    description,
    prompt,
    ratio,
    credit,
    addedAt: "2026-12-21T09:00:00Z",
    publishedAt: referenceDate,
}));
