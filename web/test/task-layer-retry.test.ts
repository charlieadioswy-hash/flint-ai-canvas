import { expect, test } from "bun:test";

import { isTaskBulkRetryable, taskLayerRetryCanvasPath } from "../src/pages/tasks/task-shared";
import type { GenerationTask } from "../src/services/api/task-center";

const failedTask: GenerationTask = { id: "task", projectId: "canvas/with space", type: "canvas_image", status: "failed", prompt: "", attempts: 1, createdAt: "", updatedAt: "" };

test("failed or cancelled new layer tasks link to the original canvas and stay out of bulk retry", () => {
    for (const origin of [{ clientContext: { layerCreation: true } }, { inputJson: JSON.stringify({ metadata: { edit: "layer-create" } }) }]) {
        for (const status of ["failed", "cancelled"] as const) {
            const task = { ...failedTask, ...origin, status };
            expect(taskLayerRetryCanvasPath(task)).toBe("/canvas/canvas%2Fwith%20space");
            expect(isTaskBulkRetryable(task)).toBe(false);
        }
    }
});

test("original media can still be recovered and ordinary image generation remains retryable", () => {
    const layer = { ...failedTask, clientContext: { layerCreation: true } };
    const recovering = { ...layer, canRecoverMedia: true };
    expect(taskLayerRetryCanvasPath(recovering)).toBeUndefined();
    expect(isTaskBulkRetryable(recovering)).toBe(true);
    const succeeded = { ...layer, status: "succeeded" as const };
    expect(taskLayerRetryCanvasPath(succeeded)).toBeUndefined();
    expect(isTaskBulkRetryable(succeeded)).toBe(false);
    expect(isTaskBulkRetryable(failedTask)).toBe(true);
});
