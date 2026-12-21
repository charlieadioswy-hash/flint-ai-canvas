import { expect, test } from "bun:test";
import { catalogIdOf, curatedInspirations } from "../src/lib/inspirations/catalog";
import { editorialInspirations, editorialPickOf, recentOriginals } from "../src/lib/inspirations/editorial-picks";
import { EMPTY_OVERLAY, resolveInspirations } from "../src/lib/inspirations/resolve";

test("recent originals use publication dates, not the date of a bulk import", () => {
    const item = editorialInspirations[0];
    const feed = { ...item, id: "seedance:sample", sourceId: "seedance" as const, sourceUrl: "https://example.org/post", addedAt: "2026-12-21", publishedAt: "2026-11-22T00:00:00Z" };
    expect(recentOriginals([feed, { ...feed, publishedAt: "2026-11-21" }, { ...feed, publishedAt: "2026-12-22" }, { ...feed, sourceUrl: undefined }, { ...feed, publishedAt: undefined }, { ...feed, image: "/fake.svg" }, item], "2026-12-21")).toEqual([
        item,
        feed,
    ]);
    expect(recentOriginals([feed], "2026-12-22")).toEqual([]);
});

test("December picks pair each remote cover with a credited original source", () => {
    const all = [...curatedInspirations, ...editorialInspirations];
    expect(new Set(all.map(catalogIdOf)).size).toBe(all.length);
    for (const mode of ["image", "video"]) expect(editorialInspirations.filter((item) => item.mode === mode)).toHaveLength(6);
    for (const item of editorialInspirations) {
        const pick = editorialPickOf(item)!;
        expect(new URL(item.image).protocol).toBe("https:");
        expect(item.image).toBe(pick.image);
        expect(pick.credit).toBeTruthy();
        expect(pick.links.length).toBeGreaterThan(0);
        for (const link of pick.links) expect(new URL(link.url).protocol).toBe("https:");
    }
});

test("picks retain original credit after editing and respect hidden entries", () => {
    const [first, second] = editorialInspirations;
    const items = resolveInspirations(editorialInspirations, { ...EMPTY_OVERLAY, hidden: [catalogIdOf(first)], overrides: { [catalogIdOf(second)]: { title: "我的改写" } } });
    expect(items[0].title).toBe("我的改写");
    expect(editorialPickOf(items[0])).toBe(editorialPickOf(second));
    expect(items.map(catalogIdOf)).not.toContain(catalogIdOf(first));
});
