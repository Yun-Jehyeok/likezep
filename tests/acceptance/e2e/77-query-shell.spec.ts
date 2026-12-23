/**
 * #77 서버 데이터 처리 통일 — shell 화면(로비·관리·배정 대기·계정 전환) 인수 테스트
 * 대상: 이슈 #77 FR-Q-03·04·05·06·07·08
 *
 * 전제: 로컬 postgres + `pnpm dev` + 로컬 `apps/server/.env`에 `E2E_ENABLED=true`
 * 실행: pnpm test:acceptance-e2e 77-query-shell
 * 도구와 시계·탭 처리 이유는 77-query.helpers.ts 상단 주석.
 */
import { test, expect, testLogin, injectAuth, BASE_URL, type AuthData } from "./fixtures";
import {
  ApiLog,
  Held,
  advance,
  apiPath,
  card,
  courseRow,
  fetchGaps,
  httpFail,
  installClock,
  json,
  recordFetchTimes,
  roomRow,
  routeFakeGoogleLogin,
  setTab,
  sleep,
  switchAccount,
  type RoomRow,
} from "./77-query.helpers";
import { apiJson, rand } from "./60-progress.helpers";
import type { Page } from "@playwright/test";

const LOBBY_ERROR = "룸 목록을 불러오지 못했습니다.";

const mentor = (n = "a") => testLogin({ email: `e2e-77-mentor-${n}@e2e.local`, name: `E2E77 멘토 ${n}`, role: "mentor" });
const admin = (n = "a") => testLogin({ email: `e2e-77-admin-${n}@e2e.local`, name: `E2E77 관리자 ${n}`, role: "admin" });

// 로비가 강의 목록을 미리 받으면서 썸네일까지 받는다. 로컬 DB에 썸네일이 있는 강의가 있으면 저장소 주소로 요청하려다
// 네트워크 가드에 걸리므로, 강의 목록을 보지 않는 시험은 빈 목록으로 답한다. (나중에 등록한 route가 먼저 쓰인다)
test.beforeEach(async ({ page }) => {
  await page.route(apiPath("/api/courses"), (route) => json(route, []));
});

interface StatusRow {
  id: string;
  name: string;
  type: "public" | "private";
  occupants: { name: string }[];
}
const statusRow = (id: string, name: string): StatusRow => ({ id, name, type: "public", occupants: [] });

// ─── FR-Q-03 ───

test.describe("FR-Q-03 다른 계정으로 로그인하면 이전 사용자의 데이터가 보이지 않는다", () => {
  let a: AuthData;
  let b: AuthData;

  test.beforeAll(async () => {
    [a, b] = await Promise.all([admin("a"), admin("b")]);
  });

  /** 요청의 토큰으로 누구 요청인지 가른다 */
  const isA = (auth: string | undefined) => auth === `Bearer ${a.token}`;

  test("FR-Q-03 룸 목록: 새 계정의 응답이 오기 전에 이전 계정의 룸이 보이지 않는다", async ({ page }) => {
    const heldB = new Held();
    await page.route(apiPath("/api/rooms"), async (route) => {
      if (isA(route.request().headers()["authorization"])) return json(route, [roomRow("room-a", "A만 보는 방")]);
      await heldB.wait();
      return json(route, [roomRow("room-b", "B만 보는 방")]);
    });
    await routeFakeGoogleLogin(page, () => b);
    await injectAuth(page, a);
    await page.goto(`${BASE_URL}/lobby`);
    await expect(page.getByText("A만 보는 방")).toBeVisible();

    await switchAccount(page);
    await heldB.caught("B의 룸 목록");
    await sleep(300);
    await expect(page.getByText("A만 보는 방")).toHaveCount(0);
    heldB.release();
    await expect(page.getByText("B만 보는 방")).toBeVisible();
    await expect(page.getByText("A만 보는 방")).toHaveCount(0);
  });

  test("FR-Q-03 강의 목록: 이전 계정이 미리 받아 둔 목록이 새 계정에게 보이지 않는다", async ({ context, page }) => {
    const log = new ApiLog(context);
    await page.route(apiPath("/api/courses"), (route) =>
      json(route, isA(route.request().headers()["authorization"]) ? [courseRow(1, "A의 강의")] : [courseRow(2, "B의 강의")]),
    );
    await routeFakeGoogleLogin(page, () => b);
    await injectAuth(page, a);
    await page.goto(`${BASE_URL}/lobby`);
    await log.reach("/api/courses", 1, "A의 미리 받기");
    await expect(page.getByRole("link", { name: "강의실" })).toBeVisible();

    await switchAccount(page);
    await page.getByRole("link", { name: "강의실" }).click();
    await expect(card(page, "A의 강의").or(card(page, "B의 강의"))).toBeVisible({ timeout: 30_000 });
    await expect(card(page, "A의 강의")).toHaveCount(0);
    await expect(card(page, "B의 강의")).toBeVisible();
  });

  test("FR-Q-03 로그아웃 전에 보낸 강의 목록 요청이 로그인 뒤에 와도 새 계정에게 보이지 않는다", async ({ context, page }) => {
    const heldA = new Held();
    const log = new ApiLog(context);
    await page.route(apiPath("/api/courses"), async (route) => {
      if (!isA(route.request().headers()["authorization"])) return json(route, [courseRow(2, "B의 강의")]);
      await heldA.wait();
      return json(route, [courseRow(1, "A의 강의")]);
    });
    await routeFakeGoogleLogin(page, () => b);
    await injectAuth(page, a);
    await page.goto(`${BASE_URL}/lobby`);
    await heldA.caught("A의 미리 받기");
    await expect(page.getByRole("link", { name: "강의실" })).toBeVisible();

    await switchAccount(page);
    await sleep(300);
    heldA.release();
    await sleep(500);
    await page.getByRole("link", { name: "강의실" }).click();
    await expect(card(page, "A의 강의").or(card(page, "B의 강의"))).toBeVisible({ timeout: 30_000 });
    await expect(card(page, "A의 강의")).toHaveCount(0);
    await expect(card(page, "B의 강의")).toBeVisible();
    expect(log.list("/api/courses").some((s) => s.auth === `Bearer ${b.token}`), "새 계정의 토큰으로 요청").toBe(true);
  });

  test("FR-Q-03 관리 데이터: 새 관리자의 응답이 오기 전에 이전 관리자가 본 현황이 보이지 않는다", async ({ page }) => {
    const heldB = new Held();
    await page.route(apiPath("/api/admin/status"), async (route) => {
      if (isA(route.request().headers()["authorization"])) return json(route, [statusRow("room-a", "A가 본 현황")]);
      await heldB.wait();
      return json(route, [statusRow("room-b", "B가 본 현황")]);
    });
    await routeFakeGoogleLogin(page, () => b);
    await injectAuth(page, a);
    await page.goto(`${BASE_URL}/admin`);
    await expect(page.getByText("A가 본 현황")).toBeVisible();
    await page.locator("header button").first().click(); // 로비로
    await expect(page.getByRole("button", { name: "로그아웃" })).toBeVisible();

    await switchAccount(page);
    await page.getByRole("button", { name: "관리 대시보드" }).click();
    await heldB.caught("B의 현황");
    await sleep(300);
    await expect(page.getByText("A가 본 현황")).toHaveCount(0);
    heldB.release();
    await expect(page.getByText("B가 본 현황")).toBeVisible();
  });
});

// ─── FR-Q-04·05 폴링 ───

interface PollScreen {
  name: string;
  path: string;
  url: string;
  period: number;
  login: () => Promise<AuthData>;
  /** n번째 응답 */
  body: (n: number) => unknown;
  /** n번째 응답이 보이는지 확인할 글자. 화면에 드러나지 않으면 null */
  shows: ((n: number) => string) | null;
}

const POLLS: PollScreen[] = [
  {
    name: "로비 룸 목록",
    path: "/api/rooms",
    url: "/lobby",
    period: 5_000,
    login: () => mentor(),
    body: (n) => [roomRow("room-1", `로비 방 ${n}회차`)],
    shows: (n) => `로비 방 ${n}회차`,
  },
  {
    name: "관리 현황",
    path: "/api/admin/status",
    url: "/admin",
    period: 5_000,
    login: () => admin(),
    body: (n) => [statusRow("room-1", `현황 방 ${n}회차`)],
    shows: (n) => `현황 방 ${n}회차`,
  },
  {
    name: "배정 대기",
    path: "/api/auth/me",
    url: "/waiting",
    period: 3_000,
    login: () => testLogin({ email: "e2e-77-waiting@e2e.local", name: "E2E77 대기", role: "mentee", groupId: null }),
    body: () => ({ id: "u", name: "E2E77 대기", role: "mentee", groupId: null }),
    shows: null,
  },
];

/** 첫 응답까지 받은 상태로 만든다 (첫 요청을 바로 보내든 한 주기 뒤에 보내든 상관없다) */
async function openPolling(page: Page, log: ApiLog, s: PollScreen) {
  await installClock(page);
  await recordFetchTimes(page);
  await injectAuth(page, await s.login());
  await page.goto(`${BASE_URL}${s.url}`);
  await expect(page.locator("#root").getByRole("button").first()).toBeVisible();
  if (s.shows === null) await expect(page.getByText("배정 확인 중...")).toBeVisible();
  if (log.count(s.path) === 0) {
    await sleep(500);
    if (log.count(s.path) === 0) await advance(page, s.period);
  }
  await log.reach(s.path, 1, `${s.name} 첫 조회`);
  await sleep(400); // 응답이 화면에 반영되고 다음 주기가 잡힐 때까지
}

for (const s of POLLS) {
  test.describe(`FR-Q-05 ${s.name} 폴링`, () => {
    test(`FR-Q-05 ${s.name}: ${s.period / 1000}초마다 다시 받아 화면에 반영한다`, async ({ context, page }) => {
      const log = new ApiLog(context);
      let n = 0;
      await page.route(apiPath(s.path), (route) => json(route, s.body(++n)));
      await openPolling(page, log, s);
      for (let round = 0; round < 2; round++) {
        const before = log.count(s.path);
        await advance(page, s.period);
        await log.reach(s.path, before + 1, `${round + 1}번째 주기`);
        if (s.shows) await expect(page.getByText(s.shows(before + 1))).toBeVisible();
        await sleep(200);
      }
      expect(Math.min(...(await fetchGaps(page, s.path))), "요청 사이 간격(ms)").toBeGreaterThanOrEqual(s.period - 100);
    });

    test(`FR-Q-05 ${s.name}: 숨은 탭에서는 멈추고, 돌아오면 바로 한 번 요청한 뒤 주기를 이어 간다`, async ({ context, page }) => {
      const log = new ApiLog(context);
      let n = 0;
      await page.route(apiPath(s.path), (route) => json(route, s.body(++n)));
      await openPolling(page, log, s);

      await setTab(page, "hidden");
      const hidden = log.count(s.path);
      await advance(page, s.period * 4);
      await log.exactly(s.path, hidden, "숨은 탭");

      await setTab(page, "visible");
      await log.reach(s.path, hidden + 1, "탭 복귀");
      await log.exactly(s.path, hidden + 1, "탭 복귀 직후");
      if (s.shows) await expect(page.getByText(s.shows(hidden + 1))).toBeVisible();

      await advance(page, s.period);
      await log.exactly(s.path, hidden + 2, "복귀 뒤 다음 주기");
    });

    test(`FR-Q-04 ${s.name}: 폴링 조회가 5xx로 실패하면 바로 재요청하지 않고 다음 주기에 요청한다`, async ({ context, page }) => {
      const log = new ApiLog(context);
      let n = 0;
      let failing = false;
      await page.route(apiPath(s.path), (route) => (failing ? httpFail(route, 500) : json(route, s.body(++n))));
      await openPolling(page, log, s);

      failing = true;
      const before = log.count(s.path);
      await advance(page, s.period);
      await log.reach(s.path, before + 1, "실패한 조회");
      await sleep(300);
      await advance(page, 1_200); // TanStack 기본 재시도 간격은 1초
      await sleep(300);
      await advance(page, s.period);
      await log.reach(s.path, before + 2, "다음 주기");
      await sleep(300);
      const gaps = (await fetchGaps(page, s.path)).slice(before);
      expect(gaps.length, "[전제 실패] 실패한 조회 뒤의 요청이 기록되지 않았다").toBeGreaterThan(0);
      expect(Math.min(...gaps), "실패한 조회와 다음 조회 사이 간격(ms)").toBeGreaterThanOrEqual(s.period - 100);
    });
  });
}

test("FR-Q-05 관리 현황: 다른 탭(그룹 관리)을 보는 동안에는 현황을 요청하지 않는다", async ({ context, page }) => {
  const log = new ApiLog(context);
  await page.route(apiPath("/api/admin/status"), (route) => json(route, [statusRow("r", "현황 방")]));
  await installClock(page);
  await injectAuth(page, await admin());
  await page.goto(`${BASE_URL}/admin`);
  await expect(page.getByText("현황 방")).toBeVisible();
  await page.getByRole("button", { name: "그룹 관리" }).click();
  await expect(page.getByText("전체 유저")).toBeVisible();
  const before = log.count("/api/admin/status");
  await advance(page, 20_000);
  await log.exactly("/api/admin/status", before, "그룹 관리 탭");
});

// ─── FR-Q-06 ───

test.describe("FR-Q-06 로비 조회 실패", () => {
  test("FR-Q-06 첫 조회가 실패하면 오류를 보여 주고 다음 성공 때 목록으로 바뀐다", async ({ page }) => {
    let failing = true;
    await page.route(apiPath("/api/rooms"), (route) => (failing ? httpFail(route, 500) : json(route, [roomRow("r", "살아난 방")])));
    await installClock(page);
    await injectAuth(page, await mentor());
    await page.goto(`${BASE_URL}/lobby`);
    await expect(page.getByText(LOBBY_ERROR)).toBeVisible();
    failing = false;
    await advance(page, 5_000);
    await expect(page.getByText("살아난 방")).toBeVisible();
    await expect(page.getByText(LOBBY_ERROR)).toHaveCount(0);
  });

  test("FR-Q-06 목록이 있으면 갱신이 실패해도 목록을 유지하고, 다음 성공 때 갱신한다", async ({ context, page }) => {
    const log = new ApiLog(context);
    let failing = false;
    let rooms: RoomRow[] = [roomRow("r", "처음 방")];
    await page.route(apiPath("/api/rooms"), (route) => (failing ? httpFail(route, 500) : json(route, rooms)));
    await installClock(page);
    await injectAuth(page, await mentor());
    await page.goto(`${BASE_URL}/lobby`);
    await expect(page.getByText("처음 방")).toBeVisible();

    failing = true;
    const before = log.count("/api/rooms");
    await advance(page, 5_000);
    await log.reach("/api/rooms", before + 1, "실패할 갱신");
    await sleep(500);
    await expect(page.getByText("처음 방")).toBeVisible({ timeout: 1_000 });

    failing = false;
    rooms = [roomRow("r", "바뀐 방")];
    await advance(page, 5_000);
    await expect(page.getByText("바뀐 방")).toBeVisible();
  });
});

// ─── FR-Q-07 ───

test.describe("FR-Q-07 배정되면 로비로 한 번 이동한다", () => {
  const EMAIL = "e2e-77-assign@e2e.local";
  const NAME = "E2E77 배정";
  let groupId: string;
  let adminToken: string;

  test.beforeAll(async () => {
    adminToken = (await admin()).token;
    const { group } = await apiJson<{ group: { id: string } }>(adminToken, "POST", "/api/admin/groups", { name: `E2E77 배정 ${rand()}` });
    groupId = group.id;
  });

  test.afterAll(async () => {
    if (groupId) await apiJson(adminToken, "DELETE", `/api/admin/groups/${groupId}`).catch(() => {});
  });

  /** auth_token·auth_store 저장과 주소 변경을 일어난 순서대로 적는다 */
  const watchSteps = (page: Page) =>
    page.addInitScript(() => {
      const steps: string[] = [];
      (window as unknown as { __e2eSteps: string[] }).__e2eSteps = steps;
      const setItem = Storage.prototype.setItem;
      let on = false;
      Storage.prototype.setItem = function (k: string, v: string) {
        if (on && k === "auth_token") steps.push("토큰");
        if (on && k === "auth_store") {
          const user = JSON.parse(v).state?.user;
          const key = `${user?.role}/${user?.groupId}`;
          if (key !== last) steps.push("사용자");
          last = key;
        }
        return setItem.call(this, k, v);
      };
      let last = "mentee/null";
      for (const m of ["pushState", "replaceState"] as const) {
        const orig = history[m];
        history[m] = function (this: History, ...args: Parameters<History["pushState"]>) {
          if (on && /\/lobby$/.test(String(args[2]))) steps.push("이동");
          return orig.apply(this, args);
        } as History["pushState"];
      }
      (window as unknown as { __e2eWatch: () => void }).__e2eWatch = () => (on = true);
    });
  const startSteps = (page: Page) => page.evaluate(() => (window as unknown as { __e2eWatch: () => void }).__e2eWatch());
  const steps = (page: Page) => page.evaluate(() => (window as unknown as { __e2eSteps: string[] }).__e2eSteps);

  /** 미배정 멘티로 대기 화면을 열고, 배정 응답이 나가기 직전까지 준비한다 */
  async function openWaiting(page: Page, me: () => { role: string; groupId: string | null }) {
    const before = await testLogin({ email: EMAIL, name: NAME, role: "mentee", groupId: null });
    await page.route(apiPath("/api/auth/me"), (route) => json(route, { id: before.user.id, name: NAME, ...me() }));
    await page.route(apiPath("/api/rooms"), (route) => json(route, [roomRow("r", "배정된 방")]));
    await watchSteps(page);
    await installClock(page);
    await injectAuth(page, before);
    await page.goto(`${BASE_URL}/waiting`);
    await expect(page.getByText("배정 확인 중...")).toBeVisible();
    return before;
  }

  test("FR-Q-07 토큰 갱신 → 사용자 정보 갱신 → 로비 이동이 이 순서로 한 번만 일어난다 (갱신 응답이 늦어도)", async ({ context, page }) => {
    const log = new ApiLog(context);
    const heldRefresh = new Held();
    let assigned = false;
    const before = await openWaiting(page, () => ({ role: "mentee", groupId: assigned ? groupId : null }));
    const after = await testLogin({ email: EMAIL, name: NAME, role: "mentee", groupId });
    expect(after.token, "[전제 실패] 새 토큰이 옛 토큰과 같다").not.toBe(before.token);
    await page.route(apiPath("/api/auth/refresh"), async (route) => {
      await heldRefresh.wait();
      return json(route, { token: after.token });
    });
    await startSteps(page);

    assigned = true;
    await advance(page, 3_000);
    await heldRefresh.caught("토큰 갱신");
    await advance(page, 12_000); // 갱신 응답을 기다리는 동안 폴링 주기가 여러 번 지난다
    await sleep(300);
    await expect(page, "토큰 갱신이 끝나기 전에는 이동하지 않는다").toHaveURL(`${BASE_URL}/waiting`);
    expect(await steps(page), "토큰 갱신이 끝나기 전").toEqual([]);

    heldRefresh.release();
    await expect(page).toHaveURL(`${BASE_URL}/lobby`);
    await expect(page.getByText("배정된 방")).toBeVisible();
    const me = log.count("/api/auth/me");
    await advance(page, 10_000);
    await sleep(500);

    expect(await steps(page)).toEqual(["토큰", "사용자", "이동"]);
    expect(log.count("/api/auth/refresh", "POST"), "토큰 갱신 요청 수").toBe(1);
    expect(log.count("/api/auth/me"), "이동한 뒤에는 배정을 확인하지 않는다").toBe(me);
    const rooms = log.list("/api/rooms");
    expect(rooms[0].auth, "로비는 새 토큰으로 룸을 받는다").toBe(`Bearer ${after.token}`);
  });

  test("FR-Q-07 토큰 갱신이 실패해도 한 번만 시도하고 로비로 이동한다", async ({ context, page }) => {
    const log = new ApiLog(context);
    let assigned = false;
    await openWaiting(page, () => ({ role: "mentee", groupId: assigned ? groupId : null }));
    await page.route(apiPath("/api/auth/refresh"), (route) => httpFail(route, 500));
    await startSteps(page);
    assigned = true;
    await advance(page, 3_000);
    await expect(page).toHaveURL(`${BASE_URL}/lobby`);
    await expect(page.getByText("배정된 방")).toBeVisible();
    await advance(page, 10_000);
    await sleep(300);
    expect(await steps(page)).toEqual(["사용자", "이동"]);
    expect(log.count("/api/auth/refresh", "POST"), "토큰 갱신 요청 수").toBe(1);
  });

  test("FR-Q-07 그룹 없이 멘토로 바뀌어도 로비로 이동한다", async ({ page }) => {
    let role = "mentee";
    await openWaiting(page, () => ({ role, groupId: null }));
    await page.route(apiPath("/api/auth/refresh"), (route) => httpFail(route, 500));
    role = "mentor";
    await advance(page, 3_000);
    await expect(page).toHaveURL(`${BASE_URL}/lobby`);
    await expect(page.getByText("배정된 방")).toBeVisible();
  });
});

// ─── FR-Q-08 ───

test.describe("FR-Q-08 그룹·사용자 변경이 새로고침 없이 반영된다", () => {
  const userRow = (page: Page, name: string) => page.getByRole("row").filter({ hasText: name });
  const groupItem = (page: Page, name: string) => page.getByRole("listitem").filter({ hasText: name });

  test("FR-Q-08 그룹 생성·이름 변경·사용자 배정·역할 변경·그룹 삭제가 바로 보이고 다시 열어도 같다 (로컬 서버)", async ({ page }) => {
    const auth = await admin();
    const tag = rand();
    const member = await testLogin({ email: `e2e-77-member-${tag}@e2e.local`, name: `E2E77 대상 ${tag}`, role: "mentee", groupId: null });
    const before = `E2E77 그룹 ${tag}`;
    const after = `E2E77 새이름 ${tag}`;
    page.on("dialog", (d) => d.accept());
    await injectAuth(page, auth);
    await page.goto(`${BASE_URL}/admin`);
    await page.getByRole("button", { name: "그룹 관리" }).click();
    const row = userRow(page, member.user.name);
    await expect(row).toBeVisible();
    await page.evaluate(() => ((window as unknown as { __e2eSameDoc?: boolean }).__e2eSameDoc = true));

    try {
      await page.getByPlaceholder(/그룹 이름/).fill(before);
      await page.getByRole("button", { name: "생성", exact: true }).click();
      await expect(groupItem(page, before)).toBeVisible();
      await expect(page.getByPlaceholder(/그룹 이름/)).toHaveValue("");

      await row.getByRole("combobox").nth(1).selectOption({ label: before });
      await expect(row.getByRole("combobox").nth(1).locator("option:checked")).toHaveText(before);
      await row.getByRole("combobox").first().selectOption("mentor");
      await expect(row.getByRole("combobox").first()).toHaveValue("mentor");

      await groupItem(page, before).getByRole("button", { name: "수정" }).click();
      await page.getByRole("listitem").locator("input").fill(after);
      await page.getByRole("button", { name: "저장" }).click();
      await expect(groupItem(page, after)).toBeVisible();
      await expect(groupItem(page, before)).toHaveCount(0);
      await expect(row.getByRole("combobox").nth(1).locator("option:checked")).toHaveText(after);

      await groupItem(page, after).getByRole("button", { name: "삭제" }).click();
      await expect(groupItem(page, after)).toHaveCount(0);
      await expect(row.getByRole("combobox").nth(1)).toHaveValue("");

      // 다른 탭에 다녀와도 서버 값과 같다
      await page.getByRole("button", { name: "접속 로그" }).click();
      await page.getByRole("button", { name: "그룹 관리" }).click();
      await expect(row.getByRole("combobox").first()).toHaveValue("mentor");
      await expect(row.getByRole("combobox").nth(1)).toHaveValue("");
      await expect(groupItem(page, after)).toHaveCount(0);
      expect(
        await page.evaluate(() => (window as unknown as { __e2eSameDoc?: boolean }).__e2eSameDoc === true),
        "새로고침 없음",
      ).toBe(true);
    } finally {
      const groups = await apiJson<{ id: string; name: string }[]>(auth.token, "GET", "/api/admin/groups");
      for (const g of groups.filter((g) => g.name.includes(tag))) {
        await apiJson(auth.token, "DELETE", `/api/admin/groups/${g.id}`).catch(() => {});
      }
    }
  });

  /** 요청 시점의 값을 답하는 가짜 관리 서버. holdReads()를 부르면 그 뒤 첫 조회 한 묶음을 잡아 둔다 */
  async function fakeAdmin(page: Page) {
    const db = {
      groups: [
        { id: "g1", name: "가 그룹" },
        { id: "g2", name: "나 그룹" },
      ],
      users: [
        {
          id: "u1",
          name: "대상 사용자",
          email: "target@e2e.local",
          role: "mentee",
          groupId: "g1" as string | null,
          groupName: "가 그룹" as string | null,
          lastLoginAt: null,
        },
      ],
    };
    const nameOf = (id: string | null) => db.groups.find((g) => g.id === id)?.name ?? null;
    let held: Held | null = null;
    const read = async (route: Parameters<Parameters<Page["route"]>[1]>[0], snapshot: () => unknown) => {
      const body = structuredClone(snapshot()); // 요청 때의 값
      const h = held;
      if (h) await h.wait();
      return json(route, body);
    };
    await page.route(apiPath("/api/admin/status"), (route) => json(route, []));
    await page.route(apiPath("/api/admin/users"), (route) => read(route, () => db.users));
    await page.route(apiPath("/api/admin/groups"), (route) => {
      if (route.request().method() === "GET") return read(route, () => db.groups);
      held = null; // 변경 뒤의 조회는 잡지 않는다
      const group = { id: "g3", name: (route.request().postDataJSON() as { name: string }).name };
      db.groups.push(group);
      return json(route, { group, room: { id: "r3", name: `${group.name} 룸` } }, 201);
    });
    await page.route((u) => /^\/api\/admin\/groups\/g\d$/.test(u.pathname), (route) => {
      held = null;
      const id = new URL(route.request().url()).pathname.split("/").pop()!;
      if (route.request().method() === "DELETE") {
        db.groups = db.groups.filter((g) => g.id !== id);
        db.users.forEach((u) => u.groupId === id && ((u.groupId = null), (u.groupName = null)));
        return route.fulfill({ status: 204, headers: { "Access-Control-Allow-Origin": "*" } });
      }
      const g = db.groups.find((x) => x.id === id)!;
      g.name = (route.request().postDataJSON() as { name: string }).name;
      db.users.forEach((u) => (u.groupName = nameOf(u.groupId)));
      return json(route, g);
    });
    await page.route(apiPath("/api/admin/users/u1"), (route) => {
      held = null;
      const u = db.users[0];
      Object.assign(u, route.request().postDataJSON());
      u.groupName = nameOf(u.groupId);
      return json(route, { id: u.id, role: u.role, groupId: u.groupId });
    });
    return {
      holdReads: () => (held = new Held()),
    };
  }

  const CASES: { name: string; change: (page: Page) => Promise<unknown>; check: (page: Page) => Promise<unknown> }[] = [
    {
      name: "그룹 생성",
      change: async (page) => {
        await page.getByPlaceholder(/그룹 이름/).fill("다 그룹");
        await page.getByRole("button", { name: "생성", exact: true }).click();
      },
      check: (page) => expect(groupItem(page, "다 그룹")).toBeVisible({ timeout: 3_000 }),
    },
    {
      name: "그룹 이름 변경",
      change: async (page) => {
        await groupItem(page, "가 그룹").getByRole("button", { name: "수정" }).click();
        await page.getByRole("listitem").locator("input").fill("바뀐 그룹");
        await page.getByRole("button", { name: "저장" }).click();
      },
      check: (page) => expect(groupItem(page, "바뀐 그룹")).toBeVisible({ timeout: 3_000 }),
    },
    {
      name: "그룹 삭제",
      change: (page) => groupItem(page, "가 그룹").getByRole("button", { name: "삭제" }).click(),
      check: async (page) => {
        await expect(groupItem(page, "가 그룹")).toHaveCount(0, { timeout: 3_000 });
        await expect(userRow(page, "대상 사용자").getByRole("combobox").nth(1)).toHaveValue("", { timeout: 3_000 });
      },
    },
    {
      name: "사용자 그룹 변경",
      change: (page) => userRow(page, "대상 사용자").getByRole("combobox").nth(1).selectOption("g2"),
      check: (page) => expect(userRow(page, "대상 사용자").getByRole("combobox").nth(1)).toHaveValue("g2", { timeout: 3_000 }),
    },
    {
      name: "사용자 역할 변경",
      change: (page) => userRow(page, "대상 사용자").getByRole("combobox").first().selectOption("mentor"),
      check: (page) => expect(userRow(page, "대상 사용자").getByRole("combobox").first()).toHaveValue("mentor", { timeout: 3_000 }),
    },
  ];

  for (const c of CASES) {
    test(`FR-Q-08 ${c.name}: 변경 전에 보낸 조회가 늦게 와도 옛 값으로 돌아가지 않는다`, async ({ page }) => {
      const server = await fakeAdmin(page);
      page.on("dialog", (d) => d.accept());
      await injectAuth(page, await admin());
      await page.goto(`${BASE_URL}/admin`);
      await page.getByRole("button", { name: "그룹 관리" }).click();
      await expect(userRow(page, "대상 사용자")).toBeVisible();
      await expect(groupItem(page, "가 그룹")).toBeVisible();

      // 탭에 다시 들어오면 이미 받은 목록을 보여 주며 다시 조회한다. 그 조회(옛 값)를 잡아 둔 채 바꾼다
      await page.getByRole("button", { name: "접속 로그" }).click();
      const old = server.holdReads();
      await page.getByRole("button", { name: "그룹 관리" }).click();
      await old.caught("변경 전 조회", 2);
      await expect(userRow(page, "대상 사용자")).toBeVisible();

      await c.change(page);
      await c.check(page);
      old.release();
      await sleep(800);
      await c.check(page);
    });
  }
});
