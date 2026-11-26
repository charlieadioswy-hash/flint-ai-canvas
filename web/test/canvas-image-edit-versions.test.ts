import { describe, expect, test } from "bun:test";
import { commitCanvasGenerationResult } from "@/lib/canvas/canvas-generation-result";
import { findCanvasPromptEditSubmission } from "@/lib/canvas/canvas-generation-task-sync";
import { adoptMediaVersion, appendImageEditVersion, ensureCurrentMediaVersion, imageEditSourceNode } from "@/lib/canvas/canvas-media-versions";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import type { GenerationTask } from "@/services/api/task-center";

function image(id: string, metadata: CanvasNodeData["metadata"] = {}): CanvasNodeData {
    return { id, type: CanvasNodeType.Image, title: id, position: { x: 0, y: 0 }, width: 200, height: 200, metadata };
}

describe("canvas prompt-based image edit versions", () => {
    test("branches from the original and existing descendants in one group", () => {
        const original = image("original", { content: "/original.png", status: "success" });
        const first = appendImageEditVersion([original], "original", image("first", { status: "loading" }));
        const branch = appendImageEditVersion(first, "first", image("second", { status: "loading" }));
        expect(branch.map((node) => [node.id, node.metadata?.versionOfNodeId, node.metadata?.versionLabel, node.metadata?.versionPrimary])).toEqual([
            ["original", "original", "A", true],
            ["first", "original", "B", false],
            ["second", "original", "C", false],
        ]);
        expect(branch[0].metadata?.content).toBe("/original.png");
        const many = Array.from({ length: 30 }, (_, index) => image(`variant-${index}`)).reduce((items, variant) => appendImageEditVersion(items, "original", variant), [original]);
        expect(many).toHaveLength(31);
        expect(many[26].metadata?.versionLabel).toBe("AA");
        expect(new Set(many.map((node) => node.metadata?.versionLabel)).size).toBe(31);
    });

    test("uses the historical storage key, geometry and model without changing the source node", () => {
        const original = ensureCurrentMediaVersion(image("original", { storageKey: "resource:older", naturalWidth: 600, naturalHeight: 1200, model: "older-model" }));
        const version = original.metadata?.mediaVersions?.[0];
        const current = ensureCurrentMediaVersion({
            ...original,
            metadata: { ...original.metadata, content: "/current.png", storageKey: "resource:current", naturalWidth: 1200, naturalHeight: 600, model: "current-model" },
        });
        const source = imageEditSourceNode(current, version);
        expect(source).toMatchObject({ id: current.id, width: 100, height: 200, metadata: { storageKey: "resource:older", naturalWidth: 600, model: "older-model" } });
        expect(source.metadata?.content).toBeUndefined();
        expect(current.metadata?.storageKey).toBe("resource:current");
        const restored = adoptMediaVersion(current, version!.id);
        expect(restored?.metadata?.mediaVersions).toHaveLength(2);
        expect(restored?.metadata?.storageKey).toBe("resource:older");
    });

    test("first success promotes the result and duplicate completion respects a later restore", () => {
        const original = image("original", { content: "/original.png", status: "success" });
        const pending = appendImageEditVersion([original], original.id, image("edit", { taskId: "task-edit", status: "loading" }));
        const completed = { ...pending[1], metadata: { ...pending[1].metadata, status: "success" as const, content: "/edit.png" } };
        const committed = commitCanvasGenerationResult(pending, pending[1], completed, "task-edit");
        expect(committed.map((node) => node.metadata?.versionPrimary)).toEqual([false, true]);
        const restored = committed.map((node) => ({ ...node, metadata: { ...node.metadata, versionPrimary: node.id === original.id } }));
        const replayed = commitCanvasGenerationResult(restored, pending[1], completed, "task-edit");
        expect(replayed.map((node) => node.metadata?.versionPrimary)).toEqual([true, false]);
        expect(replayed.map((node) => node.metadata?.content)).toEqual(["/original.png", "/edit.png"]);
    });

    test("finds an unconfirmed submission by both canvas node and operation, ignoring stale task attempts", () => {
        const node = image("variant", { imagePromptEditSource: { nodeId: "original" }, taskClientOperationId: "canvas-image-edit:variant" });
        const task: GenerationTask = { id: "task", type: "canvas_image", status: "queued", prompt: "edit", attempts: 1, createdAt: "", updatedAt: "" };
        const previous = { ...task, id: "previous", clientContext: { nodeId: node.id, clientOperationId: "previous-attempt" } };
        const other = { ...task, id: "other", clientContext: { nodeId: "different-variant", clientOperationId: node.metadata?.taskClientOperationId } };
        const matching = { ...task, clientContext: { nodeId: node.id, clientOperationId: node.metadata?.taskClientOperationId } };
        expect(findCanvasPromptEditSubmission(node, [previous, other, matching])).toBe(matching);
        expect(findCanvasPromptEditSubmission(node, [previous, other])).toBeUndefined();
    });
});
