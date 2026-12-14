import assert from "node:assert/strict";
import { test } from "node:test";

import { dramaEpisodeLabel, dramaEpisodeSubtitle } from "./drama-format";

test("集号使用无空格的阿拉伯数字，同一集的编号只展示一次", () => {
    assert.equal(dramaEpisodeLabel(1), "第1集");
    assert.equal(dramaEpisodeLabel(1, "第一集"), "第1集");
    assert.equal(dramaEpisodeLabel(2, "第 02 集：重逢"), "第2集 · 重逢");
    assert.equal(dramaEpisodeLabel(12, "第十二集——雨夜"), "第12集 · 雨夜");
    assert.equal(dramaEpisodeLabel(101, "第一百零一集 （下）"), "第101集 · （下）");
    assert.equal(dramaEpisodeSubtitle(3, "第３集 · Ａ计划"), "Ａ计划");
});

test("保留章节名、不同集号和包含集号的标题正文", () => {
    for (const title of ["第一章 重逢", "第二集：重逢", "第一集团", "第一集的秘密", "追忆第一集", "重逢"]) {
        assert.equal(dramaEpisodeLabel(1, title), `第1集 · ${title}`);
    }
});
