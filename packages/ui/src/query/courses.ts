import { queryOptions, replaceEqualDeep, type QueryClient } from "@tanstack/react-query";
import type { ApiReader } from "./api.js";
import { queryKeys } from "./keys.js";
import { keepThumbnailUrls } from "./thumbnails.js";

/** GET /api/courses 항목 */
export interface CourseListItem {
    id: number;
    category: string;
    title: string;
    description: string | null;
    thumbnail: string | null;
    lessonCount: number;
    completedCount: number;
}

/** index.html 인라인 스크립트가 HTML 단계에서 보낸 요청. 키는 API 경로 */
export interface PrefetchEntry {
    at: number;
    promise: Promise<unknown>;
    failed?: boolean;
}

declare global {
    interface Window {
        __likezepPrefetch?: Record<string, PrefetchEntry>;
    }
}

const COURSES_PATH = "/api/courses";

/** 강의 목록. category가 없으면 전체 */
export function courseListOptions(api: ApiReader, category?: string) {
    const path = category ? `${COURSES_PATH}?category=${encodeURIComponent(category)}` : COURSES_PATH;
    return queryOptions({
        queryKey: queryKeys.courseList(category ?? null),
        queryFn: () => api.get<CourseListItem[]>(path),
        staleTime: 30_000,
        gcTime: 30 * 60_000,
        structuralSharing: (old, next) =>
            replaceEqualDeep(
                old,
                keepThumbnailUrls(old as CourseListItem[] | undefined, next as CourseListItem[], Date.now()),
            ),
    });
}

/**
 * HTML 단계의 선행 요청(전체 목록)으로 캐시를 채운다. shell이 시작할 때 한 번 부른다.
 * 진행 중이면 화면의 조회가 이 요청에 합쳐지고, 실패했으면 직접 요청한다. 선행 요청이 없으면 아무 일도 하지 않는다.
 */
export function seedCourseList(client: QueryClient, api: ApiReader): void {
    let early = window.__likezepPrefetch?.[COURSES_PATH]?.promise as Promise<CourseListItem[]> | undefined;
    if (!early) return;
    void client.prefetchQuery({
        ...courseListOptions(api),
        queryFn: () => {
            const request = early;
            early = undefined; // 다시 불리면(재시도·갱신) 새로 요청한다
            const direct = () => api.get<CourseListItem[]>(COURSES_PATH);
            return request ? request.catch(direct) : direct();
        },
    });
}

/**
 * 진행률이 서버에 저장된 뒤 부른다. 저장 전에 보낸 목록 요청이 진행 중이면 옛 완료 수가 올 수 있어 먼저 취소한다
 * (데이터 없이 처음 받는 중이면 invalidateQueries만으로는 다시 요청하지 않는다).
 */
export async function refreshCourseLists(client: QueryClient): Promise<void> {
    const filter = { queryKey: queryKeys.courseLists };
    await client.cancelQueries(filter);
    await client.invalidateQueries(filter);
}
