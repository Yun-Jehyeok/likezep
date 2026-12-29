/**
 * #77 서버 데이터 처리 통일(FR-Q-01~17) E2E 공용 도구 — 로컬 스택 전용
 *
 * 블랙박스로 본다: 브라우저가 보낸 요청(경로·횟수·시점)과 화면. 구현 이름(queryKey 등)은 보지 않는다.
 *
 * 응답 순서·실패·지연: route가 응답을 만든다. 서버에 이미 보낸 요청이 늦게 오는 상황은 "요청 때의 값을 잡아 두고
 *   나중에 내주는" 방식(Held)으로 만든다. API는 웹과 출처가 달라 응답에 CORS 헤더를 붙인다(preflight는 Playwright가 처리).
 *
 * 시계: installClock은 page.clock.install로 타이머와 Date를 바꾸되 시간은 그대로 흐르게 둔다. 긴 시간은 advance()로 보낸다.
 *   시계를 멈추면(pauseAt) TanStack이 setTimeout(0)으로 하는 화면 알림까지 멈추므로 쓰지 않는다.
 *   시작 시각은 실제 현재로 둔다(shell의 토큰 만료 확인이 Date.now를 쓴다).
 *
 * 숨은 탭: visibilitychange를 bubbles로 보낸다. 실제 이벤트도 document에서 window로 올라가고 TanStack은 window에서 듣는다.
 *   ws-disconnect.helpers의 fakeVisibility는 bubbles가 없어 window에 닿지 않는다.
 */
import { expect, type BrowserContext, type Page, type Request, type Route } from "@playwright/test";
import { API_URL, BASE_URL, type AuthData } from "./fixtures";

export const API_ORIGIN = new URL(API_URL).origin;
export const WEB_ORIGIN = new URL(BASE_URL).origin;

// ─── 응답 만들기 ───

const CORS = { "Access-Control-Allow-Origin": "*" };

export const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: "application/json", headers: CORS, body: JSON.stringify(body) });

export const httpFail = (route: Route, status: number) =>
  json(route, { error: { code: "E2E", message: `E2E ${status}` } }, status);

/** 응답을 잡아 두는 문. release()를 부르면 기다리던 것이 모두 나가고, 그 뒤로는 바로 지나간다 */
export class Held {
  private open!: () => void;
  private readonly gate = new Promise<void>((r) => (this.open = r));
  waiting = 0;

  async wait() {
    this.waiting++;
    await this.gate;
  }

  release() {
    this.open();
  }

  /** 잡힌 요청이 생길 때까지 */
  async caught(label: string, n = 1) {
    await expect.poll(() => this.waiting, { message: `${label}: 요청이 나가지 않았다`, timeout: 15_000 }).toBeGreaterThanOrEqual(n);
  }
}

/** API 경로(쿼리 제외)가 같은 요청인가 */
export const apiPath = (path: string) => (url: URL) => url.origin === API_ORIGIN && url.pathname === path;

// ─── 요청 기록 ───

export interface Sent {
  method: string;
  path: string;
  search: string;
  auth: string | null;
}

/** 컨텍스트가 API로 보낸 요청 기록 (OPTIONS 제외) */
export class ApiLog {
  readonly sent: Sent[] = [];

  constructor(context: BrowserContext) {
    context.on("request", (req: Request) => {
      const u = new URL(req.url());
      if (u.origin !== API_ORIGIN || req.method() === "OPTIONS") return;
      this.sent.push({
        method: req.method(),
        path: u.pathname,
        search: decodeURIComponent(u.search),
        auth: req.headers()["authorization"] ?? null,
      });
    });
  }

  list(path: string | RegExp, method = "GET", search?: string): Sent[] {
    return this.sent.filter(
      (s) =>
        s.method === method &&
        (typeof path === "string" ? s.path === path : path.test(s.path)) &&
        (search === undefined || s.search === search),
    );
  }

  count(path: string | RegExp, method = "GET", search?: string): number {
    return this.list(path, method, search).length;
  }

  /** 요청 수가 n이 될 때까지 기다린다 */
  async reach(path: string | RegExp, n: number, label: string, method = "GET") {
    await expect
      .poll(() => this.count(path, method), { message: `${label}: ${method} ${path} 요청 수`, timeout: 15_000 })
      .toBeGreaterThanOrEqual(n);
  }

  /** 잠시(실제 시간) 기다린 뒤 요청 수가 정확히 n인지 */
  async exactly(path: string | RegExp, n: number, label: string, method = "GET", settle = 700) {
    await sleep(settle);
    expect(this.count(path, method), `${label}: ${method} ${path} 요청 수`).toBe(n);
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ─── 시계·탭 ───

/** 타이머와 Date를 바꾼다. 시간은 실제처럼 흐른다. 시작 시각(ms)을 돌려준다 */
export async function installClock(page: Page): Promise<number> {
  const t = Date.now();
  await page.clock.install({ time: t });
  return t;
}

export const pageNow = (page: Page) => page.evaluate(() => Date.now());

/** 시간을 ms만큼 보낸다. 그 사이의 타이머를 순서대로 모두 실행한다 */
export const advance = (page: Page, ms: number) => page.clock.runFor(ms);

/** 페이지 시각이 t가 될 때까지 보낸다 (이미 지났으면 실패: 시험 전제가 깨진 것) */
export async function advanceTo(page: Page, t: number, label: string) {
  const left = t - (await pageNow(page));
  expect(left, `[전제 실패] ${label}: 준비가 오래 걸려 이미 지난 시각이다`).toBeGreaterThan(0);
  await advance(page, left);
}

/**
 * API 요청을 보낸 페이지 시각을 적는다 (페이지를 열기 전에). 시험 진행에 걸린 실제 시간과 관계없이
 * 요청 사이의 간격을 잴 때 쓴다.
 */
export async function recordFetchTimes(page: Page) {
  await page.addInitScript(() => {
    const log: { path: string; t: number }[] = [];
    (window as unknown as { __e2eFetches: typeof log }).__e2eFetches = log;
    const orig = window.fetch;
    window.fetch = function (input: RequestInfo | URL, init?: RequestInit) {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      log.push({ path: url.pathname, t: Date.now() });
      return orig.call(window, input, init);
    };
  });
}

/** path로 보낸 요청들 사이의 간격(ms, 페이지 시각) */
export async function fetchGaps(page: Page, path: string): Promise<number[]> {
  const times = await page.evaluate(
    (path) =>
      (window as unknown as { __e2eFetches: { path: string; t: number }[] }).__e2eFetches.filter((f) => f.path === path).map((f) => f.t),
    path,
  );
  return times.slice(1).map((t, i) => t - times[i]);
}

/** 탭 숨김·복귀를 흉내 낸다 */
export async function setTab(page: Page, state: "visible" | "hidden") {
  await page.evaluate((state) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => state === "hidden" });
    document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
    window.dispatchEvent(new Event(state === "hidden" ? "blur" : "focus"));
  }, state);
}

/** navigator.connection.saveData를 켠다 (페이지를 열기 전에) */
export async function setSaveData(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, "connection", { configurable: true, get: () => ({ saveData: true }) });
  });
}

// ─── 더미 데이터 ───

export interface RoomRow {
  id: string;
  name: string;
  type: "public" | "private";
  groupId: string | null;
  occupants: number;
}

export const roomRow = (id: string, name: string, occupants = 0): RoomRow => ({ id, name, type: "public", groupId: null, occupants });

export interface CourseRow {
  id: number;
  category: string;
  title: string;
  description: string | null;
  thumbnail: string | null;
  lessonCount: number;
  completedCount: number;
}

export const courseRow = (id: number, title: string, extra: Partial<CourseRow> = {}): CourseRow => ({
  id,
  category: "알고리즘",
  title,
  description: null,
  thumbnail: null,
  lessonCount: 2,
  completedCount: 0,
  ...extra,
});

/** 강의 목록 화면의 카드 */
export const card = (page: Page, title: string) => page.getByRole("button", { name: new RegExp(title) });
/** 카테고리 칩 */
export const chip = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

/**
 * room·learn을 단독으로 띄울 때 쓴다. 단독 실행용 index.html은 폰트 CSS를 외부 CDN에서 받으므로(shell은 자체 호스팅)
 * 빈 CSS로 답해 밖으로 나가지 않게 한다. 맵 이미지 등 정적 에셋은 shell에만 있으므로(CLAUDE.md 절대 규칙) shell에서 받아 준다.
 * 처리 안 된 오류를 모아 돌려준다.
 */
export async function openStandalone(page: Page, url: string): Promise<string[]> {
  const { origin } = new URL(url);
  await page.route("https://cdn.jsdelivr.net/**", (route) => route.fulfill({ contentType: "text/css", headers: CORS, body: "" }));
  await page.route(
    (u) => u.origin === origin && u.pathname.startsWith("/assets/"),
    async (route) => route.fulfill({ response: await route.fetch({ url: route.request().url().replace(origin, WEB_ORIGIN) }) }),
  );
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(url);
  // 개발 서버를 띄운 뒤 첫 방문이면 Vite가 의존성을 묶느라 앱이 시작되지 않을 때가 있다. 그때만 한 번 다시 연다
  const started = () => page.waitForFunction(() => (document.getElementById("root")?.childElementCount ?? 0) > 0, null, { timeout: 15_000 });
  await started().catch(async () => {
    errors.length = 0;
    await page.reload();
    await started();
  });
  return errors;
}

// ─── 같은 문서에서 다른 계정으로 로그인 ───

/**
 * Google 로그인을 로컬에서 흉내 낸다. GSI 스크립트를 가짜로 응답하고(요청은 나가지 않는다),
 * 코드 교환(POST /api/auth/google)에는 test-login으로 받은 로컬 계정을 돌려준다.
 * 문서를 새로 열지 않고 계정을 바꿔야 메모리 캐시가 남는지 볼 수 있다.
 */
export async function routeFakeGoogleLogin(page: Page, next: () => AuthData) {
  await page.route("https://accounts.google.com/gsi/client*", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      headers: CORS,
      body: `window.google = { accounts: {
        id: { initialize() {}, prompt() {}, cancel() {}, renderButton() {} },
        oauth2: { initCodeClient: (c) => ({ requestCode: () => c.callback({ code: "e2e-code", state: c.state }) }) },
      } };`,
    }),
  );
  await page.route(apiPath("/api/auth/google"), (route) => json(route, next()));
}

/** 로비에서 로그아웃하고, 문서를 유지한 채 다음 계정으로 로그인한다 */
export async function switchAccount(page: Page) {
  await page.evaluate(() => ((window as unknown as { __e2eSameDoc?: boolean }).__e2eSameDoc = true));
  await page.getByRole("button", { name: "로그아웃" }).click();
  await page.getByRole("button", { name: /Google로 계속하기/ }).click();
  await expect(page).toHaveURL(`${WEB_ORIGIN}/lobby`);
  expect(
    await page.evaluate(() => (window as unknown as { __e2eSameDoc?: boolean }).__e2eSameDoc === true),
    "[전제 실패] 계정을 바꾸는 동안 문서가 새로 열렸다",
  ).toBe(true);
}
