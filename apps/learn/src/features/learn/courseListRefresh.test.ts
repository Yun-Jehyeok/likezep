import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { QueryClient } from "@tanstack/react-query";
import type { CourseListItem } from "@mentoring/ui/query";

// node에서는 TanStack이 서버로 판정해 gc·재시도가 달라진다. 모듈을 불러오기 전에 window를 넣는다
let query: typeof import("@mentoring/ui/query");
let QueryObserver: typeof import("@tanstack/react-query").QueryObserver;
let client: QueryClient;

beforeAll(async () => {
    vi.stubGlobal("window", { addEventListener() {}, removeEventListener() {} });
    query = await import("@mentoring/ui/query");
    ({ QueryObserver } = await import("@tanstack/react-query"));
    client = query.getQueryClient();
});
beforeEach(() => client.clear());
afterAll(() => {
    client.clear();
    vi.unstubAllGlobals();
});

const list = (completedCount: number): CourseListItem[] => [
    { id: 1, category: "CS 기초", title: "강의", description: null, thumbnail: null, lessonCount: 2, completedCount },
];
const tick = () => new Promise((r) => setTimeout(r, 0));

/** 응답을 손으로 내주는 API */
function manualApi() {
    const answers: ((v: CourseListItem[]) => void)[] = [];
    const get = vi.fn(() => new Promise<CourseListItem[]>((r) => answers.push(r)));
    return { api: { get } as unknown as import("@mentoring/ui/query").ApiReader, get, answers };
}

describe("진행률 저장 뒤 강의 목록 갱신", () => {
    test("FR-Q-13 목록을 처음 받는 중이면 저장 전 요청의 응답을 버리고 다시 받는다", async () => {
        const { api, get, answers } = manualApi();
        const observer = new QueryObserver(client, query.courseListOptions(api));
        const stop = observer.subscribe(() => {});
        expect(get).toHaveBeenCalledTimes(1);

        void query.refreshCourseLists(client);
        await tick();
        expect(get).toHaveBeenCalledTimes(2);
        answers[1](list(1));
        await tick();
        answers[0](list(0)); // 저장 전 값이 더 늦게 온다
        await tick();
        expect(observer.getCurrentResult().data).toEqual(list(1));
        stop();
    });

    test("FR-Q-13 목록 화면이 없으면 요청하지 않고, 30초 안이라도 다음 조회 때 새로 받는다", async () => {
        const { api, get, answers } = manualApi();
        const first = client.fetchQuery(query.courseListOptions(api));
        answers[0](list(0));
        await first;

        await query.refreshCourseLists(client);
        expect(get).toHaveBeenCalledTimes(1);

        const again = client.fetchQuery(query.courseListOptions(api));
        answers[1](list(1));
        expect(await again).toEqual(list(1));
    });
});
