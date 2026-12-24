import localforage from "localforage";
import { getActiveUserScope } from "@/lib/user-scope";
import { useUserStore } from "@/stores/use-user-store";
import type { MotionPlan } from "./motion-plan";

export type ShotAsset = { file: File; storageKey?: string; taskId: string };
export type MotionProject = {
    autoDuration?: boolean;
    paired?: boolean;
    shotAttempts?: number[];
    frames?: ShotAsset[];
    review?: string;
    reviewed?: boolean;
    imageModel?: string;
    id: string;
    plan: MotionPlan;
    files: File[];
    messages: { role: "user" | "assistant"; text: string }[];
    updated: number;
    versions: MotionPlan[];
};
export function motionScope() {
    const uid = useUserStore.getState().user?.id;
    return uid ? JSON.stringify([uid, getActiveUserScope()]) : "";
}
const store = localforage.createInstance({ name: "flint-motion-v1", storeName: "projects", driver: localforage.INDEXEDDB });
function key(scope: string, id: string) {
    if (!scope || scope !== motionScope()) throw Error("账号已切换，请重新打开工程");
    return `${scope}:${id}`;
}
export async function loadProject(scope: string, id: string) {
    const item = await store.getItem<MotionProject>(key(scope, id));
    key(scope, id);
    return item;
}
export async function recentProjects(scope: string) {
    const prefix = key(scope, "");
    const items: { id: string; title: string; kind: "ad" | "science"; updated: number }[] = [];
    await store.iterate<MotionProject, void>((v, k) => {
        if (k.startsWith(prefix)) items.push({ id: v.id, title: v.plan.title, kind: v.plan.kind ?? "ad", updated: v.updated });
    });
    key(scope, "");
    return items.sort((a, b) => b.updated - a.updated);
}
export function removeProject(scope: string, id: string) {
    return store.removeItem(key(scope, id));
}
export async function saveProject(scope: string, item: MotionProject) {
    await store.setItem(key(scope, item.id), item);
    key(scope, item.id);
}
// No billable action on a reload, browser back or reopening a saved project.
const pending = new Map<string, { model: string; imageModel: string }>();
export function beginMotion(scope: string, id: string, model: string, imageModel: string) {
    pending.set(key(scope, id), { model, imageModel });
}
export function takeMotion(scope: string, id: string) {
    const k = key(scope, id);
    const model = pending.get(k);
    pending.delete(k);
    return model;
}
