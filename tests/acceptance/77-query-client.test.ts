/**
 * #77 서버 데이터 처리 통일 — `@mentoring/ui/query` 단위 인수 테스트 (이슈 #77 완료 조건 FR-Q-01~18 중 단위로 보는 것)
 *
 * 계약 (developer가 만든다): packages/ui/src/query/index.ts
 *   getQueryClient(): QueryClient            — window에 하나. 모듈이 두 벌 실행돼도 같은 인스턴스
 *   shouldRetry(failureCount, error): boolean — failureCount는 TanStack과 같다(첫 실패 때 0). HTTP 상태는 error.status
 *   queryKeys                                 — 키 모음. 이 파일은 모양을 정하지 않고 키 앞부분 ["courses","list"]만 본다
 *   courseListOptions(api, category?)         — api는 createApiClient의 반환값(get<T>(path)만 쓴다).
 *                                               category가 없으면 `/api/courses`, 있으면 `/api/courses?category=<인코딩>`
 *   keepThumbnailUrls(old, next, now)         — 강의 목록 배열 둘과 지금 시각(ms). old는 undefined일 수 있다
 *   seedCourseList(client, api)               — window.__likezepPrefetch["/api/courses"]의 promise로 전체 목록 캐시를 채운다.
 *                                               두 번째 인자는 필요 없으면 받지 않아도 된다
 *   bindAuthReset(client, authStore)          — authStore는 zustand 스토어(getState·subscribe)
 *
 * vitest는 node 환경이라 TanStack이 서버로 판정한다(재시도·gcTime 기본값과 타이머가 달라진다).
 * 그래서 모듈을 불러오기 전에 globalThis.window를 넣는다. 시간은 가짜 타이머로 보낸다.
 * 썸네일 URL의 서명 값은 모두 지어낸 값이다.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from "vitest";

/* eslint-disable @typescript-eslint/no-explicit-any */
type QueryModule = Record<string, any>;

const LIST_PREFIX = ["courses", "list"];
const T0 = Date.UTC(2027, 0, 5, 3, 0, 0); // 2027-01-05T03:00:00Z

const hadWindow = "window" in globalThis;

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ now: T0 });
  (globalThis as any).window = { addEventListener() {}, removeEventListener() {} };
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(() => {
  if (!hadWindow) delete (globalThis as any).window;
});

const load = (): Promise<QueryModule> => import("../../packages/ui/src/query/index");

const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });

interface Course {
  id: number;
  category: string;
  title: string;
  description: string | null;
  thumbnail: string | null;
  lessonCount: number;
  completedCount: number;
}

const course = (id: number, thumbnail: string | null, extra: Partial<Course> = {}): Course => ({
  id,
  category: "알고리즘",
  title: `강의 ${id}`,
  description: null,
  thumbnail,
  lessonCount: 4,
  completedCount: 0,
  ...extra,
});

const amzDate = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

/** 지어낸 presigned URL */
function signed(
  path: string,
  o: { at: number; expires?: number; token?: string | null; keyId?: string; sig?: string },
): string {
  const date = amzDate(o.at);
  const q = new URLSearchParams({
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${o.keyId ?? "FAKEKEYONE"}/${date.slice(0, 8)}/test-region/s3/aws4_request`,
    "X-Amz-Date": date,
    "X-Amz-Expires": String(o.expires ?? 86_400),
    "X-Amz-SignedHeaders": "host",
    "X-Amz-Signature": o.sig ?? `sig${o.at}`,
  });
  if (o.token !== null && o.token !== undefined) q.set("X-Amz-Security-Token", o.token);
  return `https://thumbs.example.test/${path}?${q.toString()}`;
}

/** get만 있는 가짜 API 클라이언트 */
function fakeApi(handler: (path: string) => unknown) {
  return { get: vi.fn((path: string) => Promise.resolve().then(() => handler(path))) };
}

const HOUR = 3_600_000;

// ─── 인스턴스·기본값 ───

describe("FR-Q-01 앱들이 같은 QueryClient를 쓴다", () => {
  test("FR-Q-01 모듈이 앱마다 따로 실행돼도 getQueryClient는 같은 인스턴스를 준다", async () => {
    const shell = await load();
    const a = shell.getQueryClient();
    expect(shell.getQueryClient()).toBe(a);

    vi.resetModules(); // 다른 앱 번들에 복제된 모듈
    const remote = await load();
    expect(remote.getQueryClient).not.toBe(shell.getQueryClient);
    expect(remote.getQueryClient()).toBe(a);
  });
});

describe("FR-Q-04 재요청 규칙", () => {
  test("FR-Q-04 shouldRetry: 4xx는 재요청하지 않는다 (400·401·403·404·422·429·499)", async () => {
    const { shouldRetry } = await load();
    for (const s of [400, 401, 403, 404, 422, 429, 499]) expect(shouldRetry(0, httpError(s)), String(s)).toBe(false);
  });

  test("FR-Q-04 shouldRetry: 5xx·네트워크 실패는 한 번만 재요청한다", async () => {
    const { shouldRetry } = await load();
    for (const e of [httpError(500), httpError(502), httpError(503), httpError(599), new TypeError("Failed to fetch")]) {
      expect(shouldRetry(0, e), `첫 실패 ${e.message}`).toBe(true);
      expect(shouldRetry(1, e), `두 번째 실패 ${e.message}`).toBe(false);
    }
  });

  for (const [label, error, calls] of [
    ["404", httpError(404), 1],
    ["500", httpError(500), 2],
    ["네트워크 실패", new TypeError("Failed to fetch"), 2],
  ] as const) {
    test(`FR-Q-04 전역 기본값으로 조회가 계속 실패하면 요청 수: ${label} → ${calls}번`, async () => {
      const client = (await load()).getQueryClient();
      const queryFn = vi.fn(() => Promise.reject(error));
      const done = client.fetchQuery({ queryKey: ["t", label], queryFn }).then(
        () => "성공",
        () => "실패",
      );
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await done).toBe("실패");
      expect(queryFn).toHaveBeenCalledTimes(calls);
    });
  }

  test("FR-Q-04 전역 기본값: 창 전환 재요청 없음, networkMode always, staleTime 0, gcTime 5분", async () => {
    const { queries } = (await load()).getQueryClient().getDefaultOptions();
    expect(queries.refetchOnWindowFocus).toBe(false);
    expect(queries.networkMode).toBe("always");
    expect(queries.staleTime ?? 0).toBe(0);
    expect(queries.gcTime ?? 5 * 60_000).toBe(5 * 60_000);
  });
});

describe("FR-Q-16 저장 요청 기본값", () => {
  test("FR-Q-16 mutation은 재시도하지 않고 오프라인에서도 보류하지 않는다 (retry 0, networkMode always)", async () => {
    const { mutations } = (await load()).getQueryClient().getDefaultOptions();
    expect(mutations.networkMode).toBe("always");
    expect([undefined, 0, false]).toContain(mutations.retry);
  });
});

// ─── 계정 전환 ───

interface FakeUser {
  id: string;
  groupId: string | null;
}

/** zustand 스토어와 같은 모양(getState·setState·subscribe(state, prev)) */
function fakeAuthStore(user: FakeUser | null, token: string | null) {
  let state = { user, token };
  const listeners = new Set<(s: typeof state, p: typeof state) => void>();
  return {
    getState: () => state,
    setState(partial: Partial<typeof state>) {
      const prev = state;
      state = { ...state, ...partial };
      listeners.forEach((l) => l(state, prev));
    },
    subscribe(l: (s: typeof state, p: typeof state) => void) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
}

describe("FR-Q-03 계정이 바뀌면 이전 사용자의 데이터를 버린다", () => {
  const userA = { id: "user-a", groupId: null };
  const userB = { id: "user-b", groupId: null };

  async function setup() {
    const { getQueryClient, bindAuthReset } = await load();
    const client = getQueryClient();
    const store = fakeAuthStore(userA, "token-a");
    bindAuthReset(client, store);
    client.setQueryData(["rooms", "list"], [{ id: "a-room" }]);
    client.setQueryData(["admin", "users"], [{ id: "a-user" }]);
    (window as any).__likezepPrefetch = { "/api/courses": { at: T0, promise: Promise.resolve([course(1, null)]) } };
    return { client, store };
  }

  const expectEmpty = (client: any, label: string) => {
    expect(client.getQueryData(["rooms", "list"]), `${label}: 룸 목록`).toBeUndefined();
    expect(client.getQueryData(["admin", "users"]), `${label}: 관리 데이터`).toBeUndefined();
    expect((window as any).__likezepPrefetch?.["/api/courses"], `${label}: 선행 요청`).toBeUndefined();
  };

  test("FR-Q-03 로그아웃하면 캐시와 window.__likezepPrefetch가 비워진다", async () => {
    const { client, store } = await setup();
    store.setState({ user: null, token: null });
    expectEmpty(client, "로그아웃");
  });

  test("FR-Q-03 로그아웃 없이 다른 사용자로 바뀌어도 비워진다", async () => {
    const { client, store } = await setup();
    store.setState({ user: userB, token: "token-b" });
    expectEmpty(client, "사용자 변경");
  });

  test("FR-Q-03 같은 사용자의 토큰 갱신·그룹 배정으로는 비우지 않는다", async () => {
    const { client, store } = await setup();
    store.setState({ token: "token-a2" });
    store.setState({ user: { ...userA, groupId: "g1" } });
    expect(client.getQueryData(["rooms", "list"])).toEqual([{ id: "a-room" }]);
    expect((window as any).__likezepPrefetch?.["/api/courses"]).toBeDefined();
  });

  test("FR-Q-03 로그아웃 전에 보낸 요청이 늦게 끝나도 캐시에 남지 않는다", async () => {
    const { client, store } = await setup();
    let answer!: (v: unknown) => void;
    const late = client
      .fetchQuery({ queryKey: ["admin", "logs"], queryFn: () => new Promise((r) => (answer = r)) })
      .catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    store.setState({ user: null, token: null });
    store.setState({ user: userB, token: "token-b" });
    answer([{ userName: "A의 로그" }]);
    await vi.advanceTimersByTimeAsync(10);
    await Promise.race([late, vi.advanceTimersByTimeAsync(10)]);
    expect(client.getQueryData(["admin", "logs"])).toBeUndefined();
  });

  test("FR-Q-03 로그아웃 전에 채우기 시작한 강의 목록(선행 요청)이 늦게 끝나도 캐시에 남지 않는다", async () => {
    const { getQueryClient, bindAuthReset, seedCourseList } = await load();
    const client = getQueryClient();
    const store = fakeAuthStore(userA, "token-a");
    let answer!: (v: unknown) => void;
    (window as any).__likezepPrefetch = { "/api/courses": { at: T0, promise: new Promise((r) => (answer = r)) } };
    bindAuthReset(client, store);
    seedCourseList(client, fakeApi(() => []));
    await vi.advanceTimersByTimeAsync(0);
    store.setState({ user: null, token: null });
    store.setState({ user: userB, token: "token-b" });
    answer([course(1, null, { title: "A의 강의" })]);
    await vi.advanceTimersByTimeAsync(10);
    const left = client.getQueriesData({ queryKey: LIST_PREFIX }).filter(([, d]: [unknown, unknown]) => d !== undefined);
    expect(left).toEqual([]);
  });
});

// ─── 강의 목록: 선행 요청·신선도 ───

describe("FR-Q-09 HTML 단계의 선행 요청으로 강의 목록 캐시를 채운다", () => {
  const list = [course(1, null), course(2, null)];

  test("FR-Q-09 끝난 선행 요청을 쓰고 30초 안에는 다시 요청하지 않는다, 30초가 지나면 요청한다", async () => {
    const { getQueryClient, seedCourseList, courseListOptions } = await load();
    const client = getQueryClient();
    const api = fakeApi(() => list);
    (window as any).__likezepPrefetch = { "/api/courses": { at: T0, promise: Promise.resolve(list) } };
    seedCourseList(client, api);
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(29_000);
    expect(await client.fetchQuery(courseListOptions(api))).toEqual(list);
    expect(api.get, "29초: 추가 요청 없음").not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2_000);
    await client.fetchQuery(courseListOptions(api));
    expect(api.get, "31초: 새로 요청").toHaveBeenCalledTimes(1);
    expect(api.get).toHaveBeenCalledWith("/api/courses");
  });

  test("FR-Q-09 선행 요청이 진행 중이면 기다렸다 쓰고 따로 요청하지 않는다", async () => {
    const { getQueryClient, seedCourseList, courseListOptions } = await load();
    const client = getQueryClient();
    const api = fakeApi(() => []);
    let answer!: (v: unknown) => void;
    (window as any).__likezepPrefetch = { "/api/courses": { at: T0, promise: new Promise((r) => (answer = r)) } };
    seedCourseList(client, api);
    const got = client.fetchQuery(courseListOptions(api));
    await vi.advanceTimersByTimeAsync(500);
    expect(api.get, "선행 요청 대기 중").not.toHaveBeenCalled();
    answer(list);
    await vi.advanceTimersByTimeAsync(10);
    expect(await got).toEqual(list);
    expect(api.get).not.toHaveBeenCalled();
  });

  test("FR-Q-09 선행 요청이 실패하면 직접 요청한다", async () => {
    const { getQueryClient, seedCourseList, courseListOptions } = await load();
    const client = getQueryClient();
    const api = fakeApi(() => list);
    const failed = Promise.reject(new Error("prefetch 500"));
    failed.catch(() => {}); // index.html도 처리되지 않은 거부를 막아 둔다
    (window as any).__likezepPrefetch = { "/api/courses": { at: T0, promise: failed, failed: true } };
    seedCourseList(client, api);
    const got = client.fetchQuery(courseListOptions(api));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await got).toEqual(list);
    expect(api.get).toHaveBeenCalledTimes(1);
  });

  test("FR-Q-09 선행 요청이 없으면 아무 일도 하지 않는다", async () => {
    const { getQueryClient, seedCourseList, courseListOptions } = await load();
    const client = getQueryClient();
    const api = fakeApi(() => list);
    expect(() => seedCourseList(client, api)).not.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.get).not.toHaveBeenCalled();
    expect(await client.fetchQuery(courseListOptions(api))).toEqual(list);
    expect(api.get).toHaveBeenCalledTimes(1);
  });
});

describe("FR-Q-11 카테고리마다 캐시가 다르다", () => {
  test("FR-Q-11 카테고리별로 다른 키·다른 요청을 쓴다", async () => {
    const { getQueryClient, courseListOptions } = await load();
    const client = getQueryClient();
    const api = fakeApi((path) => [course(path.includes("category") ? 2 : 1, null)]);
    const all = await client.fetchQuery(courseListOptions(api));
    const algo = await client.fetchQuery(courseListOptions(api, "알고리즘"));
    expect(all[0].id).toBe(1);
    expect(algo[0].id).toBe(2);
    expect(api.get.mock.calls.map((c) => c[0])).toEqual(["/api/courses", `/api/courses?category=${encodeURIComponent("알고리즘")}`]);
    expect(courseListOptions(api).queryKey.slice(0, 2)).toEqual(LIST_PREFIX);
    expect(courseListOptions(api).queryKey).not.toEqual(courseListOptions(api, "알고리즘").queryKey);
  });
});

// ─── 썸네일 ───

describe("FR-Q-12 목록을 다시 받아도 썸네일 URL을 유지한다 (keepThumbnailUrls)", () => {
  const signedAt = T0;
  const now = T0 + 10 * 60_000;
  const oldUrl = signed("thumb/1.webp", { at: signedAt, token: "tok-one" });

  /** 강의 1개짜리 목록 둘을 합친 뒤의 썸네일 */
  async function merged(oldThumb: string | null, nextThumb: string | null, at = now): Promise<string | null> {
    const { keepThumbnailUrls } = await load();
    return keepThumbnailUrls([course(1, oldThumb)], [course(1, nextThumb)], at)[0].thumbnail;
  }

  test("FR-Q-12 같은 강의·같은 파일·같은 서명 자격이면 옛 URL을 유지한다", async () => {
    expect(await merged(oldUrl, signed("thumb/1.webp", { at: now, token: "tok-one" }))).toBe(oldUrl);
  });

  test("FR-Q-12 썸네일 말고 다른 값·순서·강의 구성은 새 목록을 따른다", async () => {
    const { keepThumbnailUrls } = await load();
    const old = [course(1, oldUrl), course(2, null), course(3, null)];
    const nextUrl = signed("thumb/1.webp", { at: now, token: "tok-one" });
    const fresh = signed("thumb/4.webp", { at: now, token: "tok-one" });
    const next = [course(4, fresh), course(1, nextUrl, { completedCount: 3, title: "바뀐 제목" }), course(2, null)];
    const before = structuredClone([old, next]);
    const out = keepThumbnailUrls(old, next, now);
    expect(out).toEqual([course(4, fresh), course(1, oldUrl, { completedCount: 3, title: "바뀐 제목" }), course(2, null)]);
    expect([old, next], "입력을 바꾸지 않는다").toEqual(before);
  });

  test("FR-Q-12 남은 시간 경계: 정확히 1시간이면 유지, 1시간 미만이면 새 URL", async () => {
    const expiresAt = signedAt + 86_400_000;
    const at = (t: number) => signed("thumb/1.webp", { at: t, token: "tok-one" });
    expect(await merged(oldUrl, at(expiresAt - HOUR), expiresAt - HOUR)).toBe(oldUrl);
    const late = expiresAt - HOUR + 1_000;
    expect(await merged(oldUrl, at(late), late)).toBe(at(late));
    expect(await merged(oldUrl, at(expiresAt + 1_000), expiresAt + 1_000), "이미 만료").toBe(at(expiresAt + 1_000));
  });

  test("FR-Q-12 X-Amz-Expires가 짧은 URL도 그 값으로 남은 시간을 잰다", async () => {
    const short = signed("thumb/1.webp", { at: signedAt, expires: 4_200, token: "tok-one" }); // 70분
    const next = (t: number) => signed("thumb/1.webp", { at: t, expires: 4_200, token: "tok-one" });
    expect(await merged(short, next(signedAt + 9 * 60_000), signedAt + 9 * 60_000), "61분 남음").toBe(short);
    expect(await merged(short, next(signedAt + 11 * 60_000), signedAt + 11 * 60_000), "59분 남음").toBe(next(signedAt + 11 * 60_000));
  });

  test("FR-Q-12 파일이 바뀌면 새 URL을 쓴다", async () => {
    const next = signed("thumb/1-v2.webp", { at: now, token: "tok-one" });
    expect(await merged(oldUrl, next)).toBe(next);
  });

  test("FR-Q-12 서명 자격(X-Amz-Security-Token)이 바뀌면 새 URL을 쓴다", async () => {
    const next = signed("thumb/1.webp", { at: now, token: "tok-two" });
    expect(await merged(oldUrl, next)).toBe(next);
  });

  test("FR-Q-12 토큰이 한쪽에만 있으면 새 URL을 쓴다", async () => {
    const noToken = signed("thumb/1.webp", { at: now });
    expect(await merged(oldUrl, noToken)).toBe(noToken);
    const oldNoToken = signed("thumb/1.webp", { at: signedAt });
    const next = signed("thumb/1.webp", { at: now, token: "tok-one" });
    expect(await merged(oldNoToken, next)).toBe(next);
  });

  test("FR-Q-12 토큰이 없으면 액세스 키 ID로 비교한다 (서명 날짜가 달라도 키가 같으면 유지)", async () => {
    const nextDay = Date.UTC(2027, 0, 6, 0, 10, 0); // UTC 날짜가 바뀌어 X-Amz-Credential의 날짜 부분이 다르다
    const old = signed("thumb/1.webp", { at: signedAt, keyId: "FAKEKEYONE" });
    expect(await merged(old, signed("thumb/1.webp", { at: nextDay, keyId: "FAKEKEYONE" }), nextDay)).toBe(old);
    const other = signed("thumb/1.webp", { at: nextDay, keyId: "FAKEKEYTWO" });
    expect(await merged(old, other, nextDay)).toBe(other);
  });

  test("FR-Q-12 썸네일이 없어지거나 새로 생기면 새 목록을 따르고, 옛 목록이 없으면 그대로 쓴다", async () => {
    expect(await merged(oldUrl, null)).toBeNull();
    const next = signed("thumb/1.webp", { at: now, token: "tok-one" });
    expect(await merged(null, next)).toBe(next);
    const { keepThumbnailUrls } = await load();
    expect(keepThumbnailUrls(undefined, [course(1, next)], now)).toEqual([course(1, next)]);
  });

  test("FR-Q-12 서명이 없거나 해석할 수 없는 URL은 새 URL을 쓴다 (오류 없음)", async () => {
    const next = signed("thumb/1.webp", { at: now, token: "tok-one" });
    expect(await merged("https://thumbs.example.test/thumb/1.webp", next)).toBe(next);
    expect(await merged("주소 아님", next)).toBe(next);
    expect(await merged(oldUrl, "https://cdn.example.test/thumb/1.webp")).toBe("https://cdn.example.test/thumb/1.webp");
    expect(await merged(signed("thumb/1.webp", { at: signedAt, token: "tok-one" }).replace(/X-Amz-Date=[^&]+/, "X-Amz-Date=bad"), next)).toBe(next);
  });

  test("FR-Q-12 courseListOptions로 다시 받은 목록에 적용된다", async () => {
    const { getQueryClient, courseListOptions } = await load();
    const client = getQueryClient();
    let n = 0;
    const api = fakeApi(() => {
      n++;
      return [course(1, signed("thumb/1.webp", { at: Date.now(), token: "tok-one", sig: `s${n}` }), { completedCount: n })];
    });
    // fetchQuery의 반환값은 structuralSharing을 거치지 않은 원본이라, 화면이 보는 캐시 값으로 비교한다
    const { queryKey } = courseListOptions(api);
    await client.fetchQuery(courseListOptions(api));
    const first = client.getQueryData(queryKey);
    await vi.advanceTimersByTimeAsync(31_000);
    await client.fetchQuery(courseListOptions(api));
    const second = client.getQueryData(queryKey);
    expect(api.get).toHaveBeenCalledTimes(2);
    expect(second[0].completedCount).toBe(2);
    expect(second[0].thumbnail).toBe(first[0].thumbnail);
  });
});
