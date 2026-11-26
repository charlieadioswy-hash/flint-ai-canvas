import { expect, test } from "bun:test";
import { buildCanvasAssetCatalog } from "@/lib/canvas/canvas-asset-catalog";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

const timestamp = "2026-11-26T12:00:00Z";
const image = (id: string, metadata: CanvasNodeData["metadata"] = {}): CanvasNodeData => ({
    id,
    type: CanvasNodeType.Image,
    title: id,
    position: { x: 0, y: 0 },
    width: 100,
    height: 100,
    metadata: { storageKey: `resource:${id}`, ...metadata },
});

test("creation image turns keep output order and each image's natural-language revisions separate", () => {
    const first = image("first", { assetId: "asset-1" });
    const second = image("second", { assetId: "asset-2" });
    const third = image("third", { assetId: "asset-3" });
    const latest = image("edit-aa", { versionOfNodeId: first.id, versionLabel: "AA", versionPrimary: true });
    const previous = image("edit-z", { versionOfNodeId: first.id, versionLabel: "Z" });
    const groups = buildCanvasAssetCatalog(
        [third, previous, second, latest, first, image("unrelated")],
        [
            { conversationId: "conversation", messageId: "turn-1", createdAt: timestamp, prompt: "雨天街景", assetIds: ["asset-1", "asset-2"] },
            { conversationId: "conversation", messageId: "turn-2", createdAt: timestamp, prompt: "晴天街景", assetIds: ["asset-3"] },
        ],
    );
    const entries = groups.find(({ kind }) => kind === "image")!.entries;

    expect(entries.map(({ nodeId, creationTurn }) => [nodeId, creationTurn?.round])).toEqual([
        [latest.id, 1],
        [second.id, 1],
        [third.id, 2],
        ["unrelated", undefined],
    ]);
    expect(entries[0].creationTurn).toMatchObject({ messageId: "turn-1", prompt: "雨天街景" });
    expect(entries[0].versions.map(({ nodeId, label, primary }) => [nodeId, label, primary])).toEqual([
        [first.id, "A", false],
        [previous.id, "Z", false],
        [latest.id, "AA", true],
    ]);
    expect(entries[1].versions).toEqual([]);
});

test("creation turn remains attached when the original asset lives in the node's media history", () => {
    const first = image("first", {
        assetId: "replacement",
        currentMediaVersionId: "v2",
        mediaVersions: [
            { id: "v1", number: 1, source: "generate", createdAt: timestamp, media: { assetId: "original", storageKey: "resource:original" } },
            { id: "v2", number: 2, source: "generate", createdAt: timestamp, media: { assetId: "replacement", storageKey: "resource:first" } },
        ],
    });
    const [entry] = buildCanvasAssetCatalog([first], [{ conversationId: "conversation", messageId: "turn-1", createdAt: timestamp, prompt: "", assetIds: ["original"] }]).find(({ kind }) => kind === "image")!.entries;

    expect(entry.creationTurn?.messageId).toBe("turn-1");
    expect(entry.versions.map(({ mediaVersionId, primary }) => [mediaVersionId, primary])).toEqual([
        ["v1", false],
        ["v2", true],
    ]);
});

test("editing a batch root keeps its original and edit together and retains the batch list", () => {
    const batch = image("batch-root", { isBatchRoot: true, batchChildIds: ["first", "second"], primaryImageId: "first", versionOfNodeId: "batch-root", versionLabel: "A" });
    const first = image("first", { batchRootId: batch.id });
    const second = image("second", { batchRootId: batch.id });
    const edit = image("edit", { versionOfNodeId: batch.id, versionLabel: "B", versionPrimary: true });
    const entries = buildCanvasAssetCatalog([edit, batch, first, second]).find(({ kind }) => kind === "image")!.entries;

    expect(entries.find((entry) => entry.key === `batch:${batch.id}`)?.versions.map(({ nodeId }) => nodeId)).toEqual([first.id, second.id]);
    expect(entries.find((entry) => entry.key === `version:image:${batch.id}`)?.versions.map(({ nodeId, primary }) => [nodeId, primary])).toEqual([
        [batch.id, false],
        [edit.id, true],
    ]);
});
