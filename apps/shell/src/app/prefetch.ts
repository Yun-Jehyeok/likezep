import { createApiClient } from "@mentoring/ui";
import { courseListOptions, getQueryClient, seedCourseList, type CourseListItem } from "@mentoring/ui/query";

/**
 * 강의 목록 선행 요청 (강의실 성능 P3c, docs/plans/learn-performance.md)
 *
 * learn remote를 다 받은 뒤 CourseListPage가 마운트돼야 목록을 요청하면 remote 로딩과 API 왕복이 순차가 된다.
 * shell이 먼저 받아 QueryClient 캐시에 넣어 두고, learn은 같은 키(courseListOptions)로 조회해 그대로 쓴다.
 * 같은 요청의 중복·30초 신선도는 캐시가 맡는다.
 *
 * /learn·/lobby 하드 내비게이션은 index.html <head> 인라인 스크립트가 HTML 단계에서 먼저 요청해
 * window.__likezepPrefetch["/api/courses"] = { at, promise, failed? }에 둔다(§5.1 ①·③). seedLearnList가 그것을 캐시에 넣는다.
 * 요청 모양·썸네일 어림을 바꾸면 인라인 스크립트도 같이 고칠 것.
 */
const api = createApiClient(import.meta.env.VITE_API_URL);

/** HTML 단계의 선행 요청으로 캐시를 채운다. 첫 렌더 전에 한 번 부른다 */
export function seedLearnList(): void {
    seedCourseList(getQueryClient(), api);
}

/**
 * 강의 목록 API와 첫 화면 썸네일을 미리 받는다 (§5.1 ③).
 * 로비 마운트, "강의실"에 마우스 올림·포커스, /learn 진입 때 쓴다. 30초 안에 받은 목록이 있으면 아무것도 하지 않는다.
 */
export function prefetchLearnList(): void {
    if (!localStorage.getItem("auth_token")) return;
    const client = getQueryClient();
    const options = courseListOptions(api);
    const before = client.getQueryState(options.queryKey)?.dataUpdatedAt;
    void client.prefetchQuery(options).then(() => {
        const state = client.getQueryState(options.queryKey);
        // 화면은 캐시 값(다시 받아도 유지한 썸네일 URL)을 그리므로 응답이 아니라 캐시에서 읽는다
        if (state?.data && state.dataUpdatedAt !== before) preloadListThumbnails(state.data);
    });
}

/**
 * 강의 목록 응답이 오면 첫 화면에 보일 썸네일을 바로 받기 시작한다 (P3c 후속).
 *
 * cold에서 API는 약 4.9초에 끝나는데, 썸네일은 learn remote가 그려진 뒤(약 6.8초)에야 요청돼 LCP가 그만큼 늦었다.
 * learn은 같은 응답(같은 presigned URL)으로 <img>를 그리므로, 여기서 받아 둔 이미지를 그대로 쓴다
 * (같은 문서·같은 URL·같은 CORS 모드 → 메모리 캐시).
 *
 * 몇 장 받을지: learn CourseListPage 레이아웃(grid-cols-1 / sm:2 / lg:3)으로 뷰포트에 들어올 카드 수를 어림한다.
 * 실측(2026-11-16): 첫 줄 위치 1280px 폭 234px / 412px 폭 276px(칩이 여러 줄), 줄 간격 311px.
 * 화면 밖 썸네일까지 받으면 첫 화면 썸네일과 회선을 나눠 쓴다.
 * ⚠ CourseListPage 레이아웃을 바꾸면 아래 상수와 index.html 인라인 스크립트의 같은 어림을 함께 맞춘다.
 */
const CARD_ROW_HEIGHT = 311;
const FIRST_ROW_TOP = 240;
/** GC로 요청이 끊기지 않게 잠시 붙잡아 둔다 */
const preloading: HTMLImageElement[] = [];

function firstScreenCardCount(): number {
    const w = window.innerWidth;
    const cols = w >= 1024 ? 3 : w >= 640 ? 2 : 1;
    const rows = Math.max(1, Math.ceil((window.innerHeight - FIRST_ROW_TOP) / CARD_ROW_HEIGHT));
    return cols * rows;
}

function preloadListThumbnails(courses: CourseListItem[]): void {
    const urls = courses
        .slice(0, firstScreenCardCount())
        .map((c) => c.thumbnail)
        .filter((u) => u !== null);
    for (const url of new Set(urls)) {
        const img = new Image();
        img.setAttribute("fetchpriority", "high");
        img.decoding = "async";
        img.src = url;
        preloading.push(img);
    }
    setTimeout(() => preloading.splice(0), 30_000);
}
