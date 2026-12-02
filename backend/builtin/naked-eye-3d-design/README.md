# 裸眼3D设计 Skill

一套面向 AI Agent 的裸眼3D设计与提示词生成工具包。

## 文件结构

```text
naked-eye-3d-design-skill/
├── SKILL.md
├── README.md
├── references/
│   ├── 01-screen-geometry.md
│   ├── 02-spatial-depth-and-perspective.md
│   ├── 03-material-lighting-style.md
│   ├── 04-prompt-templates.md
│   ├── 05-quality-control.md
│   └── 06-case-patterns.md
└── examples/
    ├── bronze-dragon.md
    ├── folded-screen-white-tiger.md
    └── fixed-camera-video.md
```

## 安装

1. 解压 ZIP，保留 `naked-eye-3d-design-skill` 文件夹结构。
2. 在支持 Agent Skills / 自定义 Skill 的平台中，导入该文件夹或 ZIP。
3. 确认平台识别 `SKILL.md` 中的 `name` 和 `description`。
4. 如平台支持引用文件，保留 `references/` 和 `examples/` 文件夹，不要只上传 `SKILL.md`。
5. 在平台中启用 Skill，使用下方测试指令验证。

不同平台的安装入口、压缩包要求和文件读取机制不同；请按目标平台的导入说明操作。Skill 文档本身不会自动提供图像生成、视频生成或联网工具权限。

## 建议测试指令

- “我有一张L形屏UV图，想做一只沧龙从屏幕里探出来，先分析结构再写提示词。”
- “白玉边框、青铜龙主体，双爪搭在下边框，龙头向镜头探出，帮我写静帧提示词。”
- “红色标注区域是一个瀑布装置，严格保持区域形状，瀑布是一整片连续水幕，三个元宝像岩石一样从水幕中突出。”
- “这是首尾帧，固定镜头，按动作先后写视频提示词，不要改变主体数量和镜头。”
- “把这段提示词压缩成一句话，但保留屏幕结构和出屏关系。”

## 使用建议

- 提供屏幕正视图、侧视图或UV图时，优先让 Skill 分析屏幕结构。
- 如果有指定观看视点、屏幕尺寸、分辨率、像素映射或安全区域，应一并提供。
- 参考图较多时，明确每张图分别参考构图、透视、材质、造型还是动作，避免模型混淆。
- 对视频任务，明确固定镜头/运镜、首尾帧、动作顺序和持续动态。
- 每次生成后，将成功结果和失败问题补充到案例库，持续迭代 Skill。
