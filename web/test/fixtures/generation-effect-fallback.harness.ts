import { expect, test } from "bun:test";
import "fake-indexeddb/auto";

// 在独立进程初始化真实 localforage 驱动，避免共享测试环境中的替身影响事务。
Object.defineProperty(globalThis, "window", { configurable: true, value: { indexedDB, localStorage: { getItem: () => "effect-owner" } } });
Object.defineProperty(globalThis, "document", { configurable: true, value: {} });
Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} });
const { createProviderNeutralGenerationTaskEffectStore } = await import("@/services/provider-neutral-generation-effects");

for (const required of [false, true]) {
    test(`无 Web Locks 时使用 IndexedDB 互斥：requireCrossRealmLock=${required}`, async () => {
        const options = { requireCrossRealmLock: required };
        const first = createProviderNeutralGenerationTaskEffectStore(options);
        const second = createProviderNeutralGenerationTaskEffectStore(options);
        const key = `materialize:task:${required}`;
        const stores = [first, second];
        const claims = await Promise.all(stores.map((store) => store.claim(key, "task")));
        expect(claims.map((claim) => claim.status).sort()).toEqual(["busy", "claimed"]);
        const index = claims.findIndex((claim) => claim.status === "claimed");
        const owner = claims[index];
        if (owner.status !== "claimed") throw new Error("Expected a claimed lease");
        const result = { materializedAssetId: "saved-without-web-locks" };
        await stores[index].complete(key, "task", result, owner.binding);
        await expect(stores[1 - index].claim(key, "task")).resolves.toEqual({ status: "completed", result });
        const reopened = createProviderNeutralGenerationTaskEffectStore(options);
        await expect(reopened.claim(key, "task")).resolves.toEqual({ status: "completed", result });
    });
}
