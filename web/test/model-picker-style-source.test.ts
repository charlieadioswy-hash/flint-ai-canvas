import { expect, test } from "bun:test";

test("模型行只保留选中高亮，价格使用独立的彩色标签", async () => {
    const [component, styles, workspace] = await Promise.all([
        Bun.file(new URL("../src/components/model-picker.tsx", import.meta.url)).text(),
        Bun.file(new URL("../src/styles/shared/model-picker.css", import.meta.url)).text(),
        Bun.file(new URL("../src/styles/workspace-product.css", import.meta.url)).text(),
    ]);
    expect(component).not.toContain("previewedModel");
    expect(component).not.toContain("onMouseEnter");
    expect(styles).not.toMatch(/canvas-model-picker-(?:brand|option)(?:\[[^\]]*\])?:hover/);
    expect(workspace).not.toContain(".canvas-model-picker-brand.is-active");
    expect(styles).not.toContain(".canvas-model-picker-brand-rail");
    expect(styles).toContain('.canvas-model-picker-option[aria-selected="true"]');
    expect(styles).toContain(".canvas-model-picker-option:focus-visible");
    const price = styles.match(/\.model-picker-price \{([^}]+)\}/)?.[1] || "";
    expect(price).toContain("color: var(--model-price-ink)");
    expect(price).toContain("font-weight: 600");
    expect(price).not.toContain("background:");
    expect(styles).toContain(".dark .model-picker-price");
    const badge = styles.match(/\.canvas-model-picker-option \.model-picker-price \{([^}]+)\}/)?.[1] || "";
    expect(badge).toContain("border-radius: var(--r-sm)");
    expect(badge).toContain("background: color-mix");
    expect(badge).toContain("padding: 2px 4px");
    expect(price).toContain("--model-price-ink: #946900");
    expect(component).toContain('<Coins className="model-picker-price-icon" aria-hidden="true" />');
    expect(styles).toContain("width: min(428px, calc(100vw - 24px))");
});

test("打开后直接展示单层模型列表", async () => {
    const component = await Bun.file(new URL("../src/components/model-picker.tsx", import.meta.url)).text();
    expect(component).toContain('role="listbox"');
    expect(component).not.toContain("activeGroupKey");
    expect(component).not.toContain("canvas-model-picker-search");
});

test("选择模型关闭菜单并将焦点返还触发器，支持通过 Escape 和外部点击关闭", async () => {
    const component = await Bun.file(new URL("../src/components/model-picker.tsx", import.meta.url)).text();
    const selection = Array.from(component.matchAll(/onClick=\{\(\) => \{([\s\S]*?)\}\}/g)).find(([, handler]) => handler.includes("onChange(model)"))?.[1] || "";
    expect(selection).toContain("setOpen(false)");
    expect(selection).toContain("focus()");
    expect(component).toContain('event.key === "Escape"');
    expect(component).toContain('window.addEventListener("pointerdown", closeOnOutsidePointer, true)');
});

test("ModelPicker 样式独立加载，所有入口继承可用高度约束", async () => {
    const [application, globals, pickerStyles, component] = await Promise.all([
        Bun.file(new URL("../src/application.tsx", import.meta.url)).text(),
        Bun.file(new URL("../src/styles/globals.css", import.meta.url)).text(),
        Bun.file(new URL("../src/styles/shared/model-picker.css", import.meta.url)).text(),
        Bun.file(new URL("../src/components/model-picker.tsx", import.meta.url)).text(),
    ]);

    expect(application).toContain('import "./styles/shared/model-picker.css";');
    expect(globals).not.toContain("canvas-model-picker");

    const menu = pickerStyles.match(/\.canvas-model-picker-menu\s*\{([^}]+)\}/)?.[1] || "";
    expect(menu).toMatch(/display:\s*flex\s*;/);
    expect(menu).toMatch(/flex-direction:\s*column\s*;/);
    const maxHeight = menu.match(/max-height:\s*([^;]+);/)?.[1] || "";
    expect(maxHeight).toContain("min(");
    expect(maxHeight).toContain("100dvh");
    expect(maxHeight).toContain("var(--canvas-model-picker-available-height)");
    expect(menu).toMatch(/overflow-y:\s*auto\s*;/);
    expect(component).toContain('"--canvas-model-picker-available-height": `${availableHeight}px`');

    // portal 和工作区覆盖只负责外观，不能重新取消共享菜单的高度或滚动限制。
    const overrides = [...pickerStyles.matchAll(/[^{}]*\.creation-model-picker-menu(?:\.is-(?:brand|model)-list)?\s*\{([^}]+)\}/g)];
    expect(overrides.length).toBeGreaterThan(0);
    for (const [, declarations] of overrides) {
        expect(declarations).not.toMatch(/(?:max-)?height\s*:/);
        expect(declarations).not.toMatch(/overflow(?:-y)?\s*:\s*visible/);
    }
});

test("长列表在菜单内独立滚动", async () => {
    const pickerStyles = await Bun.file(new URL("../src/styles/shared/model-picker.css", import.meta.url)).text();
    const pane = pickerStyles.match(/\.canvas-model-picker-model-pane\s*\{([^}]+)\}/)?.[1] || "";
    expect(pane).toMatch(/min-height:\s*0\s*;/);
    expect(pane).toMatch(/overflow-x:\s*hidden\s*;/);
    expect(pane).toMatch(/overflow-y:\s*auto\s*;/);
    expect(pane).toContain("overscroll-behavior: contain");
});
