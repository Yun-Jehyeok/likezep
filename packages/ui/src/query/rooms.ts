import { queryOptions } from "@tanstack/react-query";
import type { ApiReader } from "./api.js";
import { queryKeys } from "./keys.js";

/** GET /api/rooms 항목. 로비와 룸 화면 "방 전환"이 같은 캐시를 쓴다 */
export interface RoomCard {
    id: string;
    name: string;
    type: "public" | "private";
    groupId: string | null;
    occupants: number;
}

export function roomListOptions(api: ApiReader) {
    return queryOptions({
        queryKey: queryKeys.roomList,
        queryFn: () => api.get<RoomCard[]>("/api/rooms"),
    });
}
