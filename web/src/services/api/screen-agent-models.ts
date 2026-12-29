import { http } from "@/services/api/request";

export type ScreenModelPolicy = { enabled: boolean; default: string; allowed: string[] };

export function getScreenAgentModels() {
    return http.get<ScreenModelPolicy>("/screen-agent/models");
}
