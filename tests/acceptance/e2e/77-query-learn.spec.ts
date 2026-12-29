/**
 * #77 서버 데이터 처리 통일 — 강의실(강의 목록·강의 상세·미리 받기) 인수 테스트
 * 대상: 이슈 #77 FR-Q-02(learn 단독)·04·09·10·11·12·13·14·15·16
 *
 * 전제: 로컬 postgres + `pnpm dev` + 로컬 `apps/server/.env`에 `E2E_ENABLED=true`
 *       + 로컬 shell·learn의 `VITE_API_URL`이 API 주소(비어 있으면 index.html의 선행 요청이 나가지 않는다)
 * 실행: pnpm test:acceptance-e2e 77-query-learn
 * 도구와 시계·탭 처리 이유는 77-query.helpers.ts, 가짜 영상은 60-progress.helpers.ts 상단 주석.
 */
import { test, expect, testLogin, injectAuth, BASE_URL, API_URL } from "./fixtures";
import {
  ApiLog,
  Held,
  WEB_ORIGIN,
  advance,
  advanceTo,
  apiPath,
  card,
  chip,
  courseRow,
  httpFail,
  installClock,
  json,
  openStandalone,
  pageNow,
  recordFetchTimes,
  roomRow,
  setSaveData,
  setTab,
  sleep,
  type CourseRow,
} from "./77-query.helpers";
import {
  createCourse,
  currentTime,
  deleteCourse,
  expectResumedNear,
  putProgress,
  routeFakeVideo,
  seekTo,
  serverLesson,
  setupLearners,
  startPlaying,
  teardownLearners,
  waitVideoReady,
  type Learners,
  type TestCourse,
} from "./60-progress.helpers";
import { fakeOnline } from "./ws-disconnect.helpers";
import type { BrowserContext, Page, Route } from "@playwright/test";

const LEARN_URL = process.env.LEARN_URL || "http://localhost:5175";
const COURSES = "/api/courses";
const PROGRESS = /\/progress$/;
const mentor = () => testLogin({ email: "e2e-77-learn@e2e.local", name: "E2E77 강의실", role: "mentor" });

const learnLink = (page: Page) => page.getByRole("link", { name: "강의실" });
const searchOf = (route: Route) => decodeURIComponent(new URL(route.request().url()).search);

/** 룸 목록만 답해 두고 로그인을 넣는다 */
async function login(page: Page) {
  await page.route(apiPath("/api/rooms"), (route) => json(route, [roomRow("r", "로비 방")]));
  await injectAuth(page, await mentor());
}

// ─── FR-Q-09 ───

test.describe("FR-Q-09 첫 로드의 강의 목록 요청은 HTML 단계의 한 번뿐이다", () => {
  /** shell 스크립트(main.tsx)를 강의 목록 요청이 나갈 때까지 막는다. 요청이 그 전에 나갔는지 돌려주는 함수를 준다 */
  async function holdMainScript(page: Page) {
    let sentBeforeMain = false;
    let mainReleased = false;
    let sent!: () => void;
    const firstRequest = new Promise<void>((r) => (sent = r));
    page.on("request", (req) => {
      if (req.method() !== "GET" || !apiPath(COURSES)(new URL(req.url()))) return;
      if (!mainReleased) sentBeforeMain = true;
      sent();
    });
    await page.route(
      (u) => u.origin === WEB_ORIGIN && u.pathname === "/src/main.tsx",
      async (route) => {
        await Promise.race([firstRequest, sleep(5_000)]);
        mainReleased = true;
        await route.continue();
      },
    );
    return () => sentBeforeMain;
  }

  test("FR-Q-09 /learn 첫 로드: HTML 단계의 요청 하나로 목록을 그린다", async ({ context, page }) => {
    const log = new ApiLog(context);
    await page.route(apiPath(COURSES), (route) => json(route, [courseRow(1, "선행 강의")]));
    const fromHtml = await holdMainScript(page);
    await login(page);
    await page.goto(`${BASE_URL}/learn`);
    await expect(card(page, "선행 강의")).toBeVisible({ timeout: 30_000 });
    expect(fromHtml(), "앱 스크립트보다 먼저 요청했다 (로컬 shell VITE_API_URL이 비어 있으면 실패한다)").toBe(true);
    await log.exactly(COURSES, 1, "/learn 첫 로드", "GET", 1_500);
  });

  test("FR-Q-09 /lobby 첫 로드 뒤 30초 안에 강의실로 가면 추가 요청이 없다", async ({ context, page }) => {
    const log = new ApiLog(context);
    await page.route(apiPath(COURSES), (route) => json(route, [courseRow(1, "선행 강의")]));
    const fromHtml = await holdMainScript(page);
    await login(page);
    const t0 = await installClock(page);
    await page.goto(`${BASE_URL}/lobby`);
    await expect(page.getByText("로비 방")).toBeVisible();
    await advance(page, 4_000); // 유휴 시간에 learn을 미리 받게 한다
    await sleep(2_000);
    expect(fromHtml(), "앱 스크립트보다 먼저 요청했다").toBe(true);
    await log.exactly(COURSES, 1, "/lobby 첫 로드");

    await advanceTo(page, t0 + 27_000, "로비 27초 체류");
    await learnLink(page).click();
    await expect(card(page, "선행 강의")).toBeVisible({ timeout: 30_000 });
    expect((await pageNow(page)) - t0, "[전제 실패] 강의실이 30초를 넘겨 열렸다").toBeLessThan(30_000);
    await log.exactly(COURSES, 1, "강의실로 이동한 뒤");
  });

  for (const [label, fail] of [
    ["5xx", (r: Route) => httpFail(r, 500)],
    ["4xx", (r: Route) => httpFail(r, 401)],
    ["네트워크 실패", (r: Route) => r.abort("failed")],
  ] as const) {
    test(`FR-Q-09 /learn 선행 요청이 실패하면(${label}) 직접 한 번 요청해 목록을 그린다`, async ({ context, page }) => {
      const log = new ApiLog(context);
      let n = 0;
      await page.route(apiPath(COURSES), (route) => (++n === 1 ? fail(route) : json(route, [courseRow(1, "직접 받은 강의")])));
      const fromHtml = await holdMainScript(page);
      await login(page);
      await page.goto(`${BASE_URL}/learn`);
      await expect(card(page, "직접 받은 강의")).toBeVisible({ timeout: 30_000 });
      expect(fromHtml()).toBe(true);
      await log.exactly(COURSES, 2, "선행 요청 실패 뒤");
    });
  }
});

// ─── FR-Q-10 ───

test.describe("FR-Q-10 로비에서 강의 목록을 미리 받는다", () => {
  /** HTML 단계 선행 요청이 없는 경로(/admin)에서 화면 이동으로 로비에 온다 */
  async function enterLobbyBySpa(page: Page) {
    await page.route(apiPath("/api/admin/status"), (route) => json(route, []));
    await page.route(apiPath("/api/rooms"), (route) => json(route, [roomRow("r", "로비 방")]));
    await injectAuth(page, await testLogin({ email: "e2e-77-admin-a@e2e.local", name: "E2E77 관리자 a", role: "admin" }));
    await page.goto(`${BASE_URL}/admin`);
    await expect(page.getByRole("heading", { name: "관리 대시보드" })).toBeVisible();
    await page.locator("header button").first().click();
    await expect(page.getByText("로비 방")).toBeVisible();
  }

  test("FR-Q-10 로비에 들어오면 미리 받고, 30초 안의 hover·포커스는 다시 요청하지 않으며, 30초가 지나면 hover가 다시 받는다", async ({ context, page }) => {
    const log = new ApiLog(context);
    await page.route(apiPath(COURSES), (route) => json(route, [courseRow(1, "미리 받은 강의")]));
    await installClock(page);
    await recordFetchTimes(page);
    await enterLobbyBySpa(page);
    await log.reach(COURSES, 1, "로비 마운트");
    const sentAt = await page.evaluate(
      (path) => (window as unknown as { __e2eFetches: { path: string; t: number }[] }).__e2eFetches.find((f) => f.path === path)!.t,
      COURSES,
    );

    await advanceTo(page, sentAt + 27_000, "30초 안");
    await learnLink(page).hover();
    await log.exactly(COURSES, 1, "30초 안 hover", "GET", 400);
    await page.mouse.move(640, 700);
    await learnLink(page).focus();
    await log.exactly(COURSES, 1, "30초 안 포커스", "GET", 400);
    await learnLink(page).blur();

    await advanceTo(page, sentAt + 33_000, "30초 뒤");
    await learnLink(page).hover();
    await log.reach(COURSES, 2, "30초 뒤 hover");
    await sleep(200);
    await learnLink(page).focus();
    await log.exactly(COURSES, 2, "다시 받은 직후 포커스", "GET", 400);
  });

  test("FR-Q-10 화면 이동으로 온 로비에서 미리 받은 목록을 강의실이 그대로 쓴다", async ({ context, page }) => {
    const log = new ApiLog(context);
    await page.route(apiPath(COURSES), (route) => json(route, [courseRow(1, "미리 받은 강의")]));
    await enterLobbyBySpa(page);
    await log.reach(COURSES, 1, "로비 마운트");
    await learnLink(page).click();
    await expect(card(page, "미리 받은 강의")).toBeVisible({ timeout: 30_000 });
    await log.exactly(COURSES, 1, "강의실로 이동한 뒤");
  });

  for (const how of ["hover", "포커스"] as const) {
    test(`FR-Q-10 데이터 절약 모드면 로비에 들어올 때는 받지 않고 ${how} 때 받는다`, async ({ context, page }) => {
      const log = new ApiLog(context);
      await page.route(apiPath(COURSES), (route) => json(route, [courseRow(1, "미리 받은 강의")]));
      await setSaveData(page);
      await login(page);
      await page.goto(`${BASE_URL}/lobby`);
      await expect(page.getByText("로비 방")).toBeVisible();
      await log.exactly(COURSES, 0, "데이터 절약 모드 로비", "GET", 1_500);
      if (how === "hover") await learnLink(page).hover();
      else await learnLink(page).focus();
      await log.reach(COURSES, 1, how);
      await log.exactly(COURSES, 1, how);
    });
  }
});

// ─── FR-Q-11 · FR-Q-04 ───

test("FR-Q-11 카테고리를 빠르게 바꾸면 늦게 온 응답과 관계없이 마지막에 고른 카테고리의 강의만 보인다", async ({ page }) => {
  const slowFirst = new Held();
  const slowLast = new Held();
  await page.route(apiPath(COURSES), async (route) => {
    const category = new URL(route.request().url()).searchParams.get("category");
    if (category === "알고리즘") {
      await slowFirst.wait();
      return json(route, [courseRow(2, "알고리즘 강의")]);
    }
    if (category === "자료구조") {
      await slowLast.wait();
      return json(route, [courseRow(3, "자료구조 강의", { category: "자료구조" })]);
    }
    return json(route, [courseRow(1, "전체 강의", { category: "CS 기초" })]);
  });
  await login(page);
  await page.goto(`${BASE_URL}/learn`);
  await expect(card(page, "전체 강의")).toBeVisible({ timeout: 30_000 });

  await chip(page, "알고리즘").click();
  await slowFirst.caught("알고리즘");
  await chip(page, "자료구조").click();
  await slowLast.caught("자료구조");

  // 먼저 고른 카테고리의 응답이 마지막 카테고리보다 먼저 온다
  slowFirst.release();
  await sleep(600);
  await expect(card(page, "알고리즘 강의"), "마지막 카테고리의 응답을 기다리는 중").toHaveCount(0);
  await expect(card(page, "전체 강의")).toHaveCount(0);

  slowLast.release();
  await expect(card(page, "자료구조 강의")).toBeVisible();
  await expect(card(page, "알고리즘 강의")).toHaveCount(0);
});

test("FR-Q-11 먼저 고른 카테고리의 응답이 마지막 응답보다 늦게 와도 화면이 바뀌지 않는다", async ({ page }) => {
  const slow = new Held();
  await page.route(apiPath(COURSES), async (route) => {
    const category = new URL(route.request().url()).searchParams.get("category");
    if (category === "알고리즘") {
      await slow.wait();
      return json(route, [courseRow(2, "알고리즘 강의")]);
    }
    return json(route, [courseRow(category ? 3 : 1, category ? "자료구조 강의" : "전체 강의")]);
  });
  await login(page);
  await page.goto(`${BASE_URL}/learn`);
  await expect(card(page, "전체 강의")).toBeVisible({ timeout: 30_000 });
  await chip(page, "알고리즘").click();
  await slow.caught("알고리즘");
  await chip(page, "자료구조").click();
  await expect(card(page, "자료구조 강의")).toBeVisible();
  slow.release();
  await sleep(600);
  await expect(card(page, "자료구조 강의")).toBeVisible();
  await expect(card(page, "알고리즘 강의")).toHaveCount(0);
});

test.describe("FR-Q-04 화면 조회의 재요청 (강의 목록 카테고리)", () => {
  const SEARCH = "?category=알고리즘";

  for (const [label, fail, times] of [
    ["404", (r: Route) => httpFail(r, 404), 1],
    ["403", (r: Route) => httpFail(r, 403), 1],
    ["500", (r: Route) => httpFail(r, 500), 2],
    ["네트워크 실패", (r: Route) => r.abort("failed"), 2],
  ] as const) {
    test(`FR-Q-04 ${label}가 계속되면 요청은 모두 ${times}번이다`, async ({ context, page }) => {
      const log = new ApiLog(context);
      await page.route(apiPath(COURSES), (route) => (searchOf(route) === SEARCH ? fail(route) : json(route, [courseRow(1, "전체 강의")])));
      await installClock(page);
      await login(page);
      await page.goto(`${BASE_URL}/learn`);
      await expect(card(page, "전체 강의")).toBeVisible({ timeout: 30_000 });
      await chip(page, "알고리즘").click();
      for (let i = 0; i < 3; i++) {
        await sleep(300);
        await advance(page, 5_000);
      }
      await sleep(300);
      expect(log.count(COURSES, "GET", SEARCH)).toBe(times);
    });
  }

  test("FR-Q-04 한 번 실패(500)하고 다음이 성공하면 사용자가 다시 누르지 않아도 목록이 보인다", async ({ page }) => {
    let n = 0;
    await page.route(apiPath(COURSES), (route) => {
      if (searchOf(route) !== SEARCH) return json(route, [courseRow(1, "전체 강의")]);
      return ++n === 1 ? httpFail(route, 500) : json(route, [courseRow(2, "되살아난 강의")]);
    });
    await login(page);
    await page.goto(`${BASE_URL}/learn`);
    await expect(card(page, "전체 강의")).toBeVisible({ timeout: 30_000 });
    await chip(page, "알고리즘").click();
    await expect(card(page, "되살아난 강의")).toBeVisible({ timeout: 8_000 });
  });
});

// ─── FR-Q-12 ───

test("FR-Q-12 목록을 다시 받아도 같은 파일의 썸네일은 URL과 이미지 요청이 그대로이고, 파일이 바뀌었거나 곧 만료되면 새 URL을 쓴다", async ({ page }) => {
  const HOUR = 3_600_000;
  const amz = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  let issued = 0;
  /** 지어낸 서명을 붙인 로컬 이미지 주소. 부를 때마다 서명이 다르다 */
  const thumb = (file: string, signedAt: number) =>
    `${WEB_ORIGIN}/__e2e77__/${file}?` +
    new URLSearchParams({
      "X-Amz-Credential": "FAKEKEYONE/20270101/test-region/s3/aws4_request",
      "X-Amz-Date": amz(signedAt),
      "X-Amz-Expires": "86400",
      "X-Amz-Security-Token": "fake-token",
      "X-Amz-Signature": `fake${++issued}`,
    });
  const images: string[] = [];
  page.on("request", (req) => {
    if (req.url().includes("/__e2e77__/")) images.push(req.url());
  });
  await page.route(
    (u) => u.origin === WEB_ORIGIN && u.pathname.startsWith("/__e2e77__/"),
    (route) =>
      route.fulfill({
        contentType: "image/svg+xml",
        headers: { "Cache-Control": "max-age=3600" },
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="#888"/></svg>',
      }),
  );

  const t0 = await installClock(page);
  let round = 0;
  const held = new Held();
  await page.route(apiPath(COURSES), async (route) => {
    if (searchOf(route)) return json(route, []);
    const again = ++round > 1;
    const now = t0 + (again ? 35_000 : 0);
    const list: CourseRow[] = [
      courseRow(1, "같은 파일", { thumbnail: thumb("same.svg", now), completedCount: again ? 1 : 0 }),
      courseRow(2, "바뀐 파일", { thumbnail: thumb(again ? "changed-v2.svg" : "changed.svg", now) }),
      courseRow(3, "곧 만료", { thumbnail: thumb("expiring.svg", again ? now : t0 - 23.5 * HOUR) }),
    ];
    if (again) await held.wait();
    return json(route, list);
  });
  await login(page);
  await page.goto(`${BASE_URL}/learn`);
  const img = (title: string) => card(page, title).locator("img");
  await expect(img("같은 파일")).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => img("같은 파일").evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);
  const first = {
    same: await img("같은 파일").getAttribute("src"),
    changed: await img("바뀐 파일").getAttribute("src"),
    expiring: await img("곧 만료").getAttribute("src"),
  };

  // 30초가 지난 뒤 전체로 돌아오면 목록을 다시 받는다. 응답을 잡아 두고 그 전후의 이미지 요청을 본다
  await chip(page, "자료구조").click();
  await expect(page.getByText("준비 중인 강의입니다")).toBeVisible();
  await advance(page, 35_000);
  await chip(page, "전체").click();
  await held.caught("목록 다시 받기");
  await sleep(500);
  const before = images.length;
  held.release();
  await expect(card(page, "같은 파일").getByText("1 / 2강")).toBeVisible();
  await sleep(500);

  expect(await img("같은 파일").getAttribute("src"), "같은 파일").toBe(first.same);
  expect(images.slice(before).filter((u) => u.includes("/same.svg")), "다시 받은 뒤 같은 파일의 이미지 요청").toEqual([]);
  expect(await img("바뀐 파일").getAttribute("src")).toContain("/changed-v2.svg");
  expect(await img("곧 만료").getAttribute("src"), "남은 시간이 1시간 미만").not.toBe(first.expiring);
});

// ─── 강의 상세 (로컬 서버의 강의 + 가짜 영상) ───

test.describe("강의 상세와 진행률", () => {
  let learners: Learners | undefined;
  let course: TestCourse | undefined;

  test.beforeAll(async () => {
    learners = await setupLearners();
  });
  test.afterAll(async () => {
    await teardownLearners(learners);
  });
  test.afterEach(async () => {
    if (learners) await deleteCourse(learners.admin, course);
    course = undefined;
  });

  async function prepare(context: BrowserContext, page: Page) {
    const l = learners!;
    course = await createCourse(l.admin, ["E2E77 첫째 레슨", "E2E77 둘째 레슨"]);
    await routeFakeVideo(context);
    await injectAuth(page, l.mentee);
    return { c: course, token: l.mentee.token, log: new ApiLog(context) };
  }

  const toList = (page: Page) => page.getByRole("button", { name: "강의 목록" }).click();
  const isCompletedSave = (route: Route) => (route.request().postDataJSON() as { completed?: boolean })?.completed === true;

  test("FR-Q-13 목록을 본 적이 있을 때: 저장 응답이 늦어도 목록의 최종 완료 수가 맞다", async ({ context, page }) => {
    const { c, token } = await prepare(context, page);
    const save = new Held();
    await context.route(`${API_URL}/api/courses/*/lessons/*/progress`, async (route) => {
      if (isCompletedSave(route)) await save.wait();
      await route.continue();
    });
    await page.goto(`${BASE_URL}/learn`);
    await expect(card(page, c.title).getByText("0 / 2강")).toBeVisible({ timeout: 30_000 });
    await card(page, c.title).click();
    await waitVideoReady(page);
    await startPlaying(page);
    await seekTo(page, 280, true);
    await toList(page);
    await save.caught("완료 저장");
    await expect(card(page, c.title)).toBeVisible();
    await sleep(500);
    save.release();
    await expect(card(page, c.title).getByText("1 / 2강")).toBeVisible();
    expect((await serverLesson(token, c.id, c.lessons[0].id)).completed).toBe(true);
  });

  test("FR-Q-13 목록을 처음 받는 중일 때: 저장 전에 보낸 목록 응답이 늦게 와도 최종 완료 수가 맞다", async ({ context, page }) => {
    const { c, log } = await prepare(context, page);
    const save = new Held();
    const oldList = new Held();
    await context.route(`${API_URL}/api/courses/*/lessons/*/progress`, async (route) => {
      if (isCompletedSave(route)) await save.wait();
      await route.continue();
    });
    let lists = 0;
    await page.route(apiPath(COURSES), async (route) => {
      if (++lists > 1) return route.continue();
      const response = await route.fetch(); // 저장 전의 서버 값
      await oldList.wait();
      return route.fulfill({ response });
    });
    await page.goto(`${BASE_URL}/learn/${c.id}`);
    await waitVideoReady(page);
    await startPlaying(page);
    await seekTo(page, 280, true);
    await toList(page);
    await save.caught("완료 저장");
    await oldList.caught("저장 전 목록");

    const saved = page.waitForResponse((r) => PROGRESS.test(new URL(r.url()).pathname) && r.request().method() === "POST" && r.ok());
    save.release();
    await saved;
    await sleep(500);
    oldList.release();
    await sleep(500);
    await expect(card(page, c.title).getByText("1 / 2강")).toBeVisible();
    await sleep(500);
    await expect(card(page, c.title).getByText("1 / 2강")).toBeVisible();
    expect(log.count(COURSES)).toBeGreaterThanOrEqual(2);
  });

  test("FR-Q-13 재생 중 저장은 강의 목록을 다시 요청하지 않는다 (완료 저장 포함)", async ({ context, page }) => {
    const { c, log } = await prepare(context, page);
    const t = Date.now();
    await context.clock.setFixedTime(t);
    await page.goto(`${BASE_URL}/learn`);
    await card(page, c.title).click({ timeout: 30_000 });
    await waitVideoReady(page);
    const lists = log.count(COURSES);
    await startPlaying(page);
    for (const [i, at] of [50, 100, 280, 285].entries()) {
      const saves = log.count(PROGRESS, "POST");
      await context.clock.setFixedTime(t + (i + 1) * 5_000);
      await seekTo(page, at, true);
      await log.reach(PROGRESS, saves + 1, `${at}초 저장`, "POST");
    }
    await log.exactly(COURSES, lists, "재생 중");
  });

  test("FR-Q-14 강의를 다시 열면 그사이 바뀐 서버의 최신 위치에서 이어 본다", async ({ context, page }) => {
    const { c, token, log } = await prepare(context, page);
    await putProgress(token, c.id, c.lessons[0].id, { watchedSeconds: 100, completed: false });
    await page.goto(`${BASE_URL}/learn/${c.id}`);
    await waitVideoReady(page);
    await expectResumedNear(page, 100, "처음 열기");
    await sleep(700); // 자동 이동으로 생긴 저장이 끝나게
    await toList(page);
    await expect(card(page, c.title)).toBeVisible();
    await putProgress(token, c.id, c.lessons[0].id, { watchedSeconds: 200, completed: false }); // 다른 기기에서 더 봄

    const detail = log.count(`/api/courses/${c.id}`);
    await card(page, c.title).click();
    await waitVideoReady(page);
    await expectResumedNear(page, 200, "다시 열기");
    expect(log.count(`/api/courses/${c.id}`)).toBe(detail + 1);
  });

  test("FR-Q-14 창 전환이나 재연결로 강의 상세·영상 URL을 다시 받지 않는다", async ({ context, page }) => {
    const { c, log } = await prepare(context, page);
    await page.goto(`${BASE_URL}/learn/${c.id}`);
    await waitVideoReady(page);
    await startPlaying(page);
    const detail = log.count(`/api/courses/${c.id}`);
    const video = log.count(/\/video-url$/);
    const at = await currentTime(page);
    for (let i = 0; i < 2; i++) {
      await setTab(page, "hidden");
      await sleep(200);
      await setTab(page, "visible");
      await fakeOnline(page, false);
      await sleep(200);
      await fakeOnline(page, true);
      await sleep(200);
    }
    await log.exactly(`/api/courses/${c.id}`, detail, "강의 상세");
    await log.exactly(/\/video-url$/, video, "영상 URL");
    expect(await currentTime(page), "재생이 이어진다").toBeGreaterThan(at);
  });

  /** 요청마다 다른 영상 주소를 준다 */
  async function countVideoUrls(page: Page, expiresIn: number) {
    let n = 0;
    await page.route(
      (u) => u.origin === new URL(API_URL).origin && /\/video-url$/.test(u.pathname),
      (route) => {
        const lesson = /\/lessons\/(\d+)\//.exec(new URL(route.request().url()).pathname)![1];
        return json(route, { url: `${WEB_ORIGIN}/__e2e60__/lesson-${lesson}.wav?n=${++n}`, expiresIn });
      },
    );
  }

  test("FR-Q-15 레슨을 고를 때마다 영상 URL을 새로 받아 쓴다 (같은 레슨으로 돌아와도)", async ({ context, page }) => {
    const { c, log } = await prepare(context, page);
    await countVideoUrls(page, 3_600);
    await page.goto(`${BASE_URL}/learn/${c.id}`);
    const video = page.locator("video");
    const [first, second] = c.lessons;
    await expect(video).toHaveAttribute("src", new RegExp(`lesson-${first.id}\\.wav\\?n=1$`), { timeout: 30_000 });
    await page.getByRole("button", { name: new RegExp(second.title) }).click();
    await expect(video).toHaveAttribute("src", new RegExp(`lesson-${second.id}\\.wav\\?n=2$`));
    await page.getByRole("button", { name: new RegExp(first.title) }).click();
    await expect(video).toHaveAttribute("src", new RegExp(`lesson-${first.id}\\.wav\\?n=3$`));
    await log.exactly(/\/video-url$/, 3, "레슨 선택 3번");
  });

  test("FR-Q-15 탭이 숨어 있어도 영상 URL을 만료 60초 전마다 갱신한다", async ({ context, page }) => {
    const { c, log } = await prepare(context, page);
    await countVideoUrls(page, 180); // 120초마다 갱신
    await installClock(page);
    await page.goto(`${BASE_URL}/learn/${c.id}`);
    const video = page.locator("video");
    await expect(video).toHaveAttribute("src", /\?n=1$/, { timeout: 30_000 });
    const got = await pageNow(page); // 첫 응답을 받은 직후
    await setTab(page, "hidden");

    await advanceTo(page, got + 110_000, "갱신 전");
    await log.exactly(/\/video-url$/, 1, "갱신 전", "GET", 300);
    await advanceTo(page, got + 122_000, "갱신");
    await log.reach(/\/video-url$/, 2, "숨은 탭에서 첫 갱신");
    await expect(video).toHaveAttribute("src", /\?n=2$/);
    await advance(page, 122_000);
    await log.reach(/\/video-url$/, 3, "숨은 탭에서 두 번째 갱신");
    await expect(video).toHaveAttribute("src", /\?n=3$/);
  });

  test("FR-Q-16 오프라인 중 실패한 진행률 저장은 연결된 뒤 한꺼번에 재전송되지 않고, 다음 저장은 정상으로 나간다", async ({ context, page }) => {
    const { c, token, log } = await prepare(context, page);
    let offline = false;
    await context.route(`${API_URL}/api/courses/*/lessons/*/progress`, (route) =>
      offline ? route.abort("internetdisconnected") : route.continue(),
    );
    const t = Date.now();
    await context.clock.setFixedTime(t);
    await page.goto(`${BASE_URL}/learn/${c.id}`);
    await waitVideoReady(page);
    await startPlaying(page);
    await log.reach(PROGRESS, 1, "연결 중 첫 저장", "POST");

    offline = true;
    await fakeOnline(page, false);
    for (const [i, at] of [40, 60, 80].entries()) {
      const before = log.count(PROGRESS, "POST");
      await context.clock.setFixedTime(t + (i + 1) * 5_000);
      await seekTo(page, at, true);
      await log.reach(PROGRESS, before + 1, `오프라인 ${at}초 저장 시도`, "POST");
    }
    await page.locator("video").evaluate((v: HTMLVideoElement) => v.pause());
    await sleep(1_500); // 재시도가 있다면 나갈 시간
    const failed = log.count(PROGRESS, "POST");
    expect(failed, "오프라인 중 저장 시도(재시도 없음)").toBe(4);

    offline = false;
    await fakeOnline(page, true);
    await log.exactly(PROGRESS, failed, "연결된 뒤", "POST", 2_500);
    expect((await serverLesson(token, c.id, c.lessons[0].id)).watchedSeconds, "밀린 저장이 서버에 가지 않았다").toBeLessThan(40);

    await context.clock.setFixedTime(t + 20_000);
    await seekTo(page, 120, true);
    await log.reach(PROGRESS, failed + 1, "연결된 뒤 다음 저장", "POST");
    await expect.poll(async () => (await serverLesson(token, c.id, c.lessons[0].id)).watchedSeconds).toBeGreaterThanOrEqual(115);
  });

  test("FR-Q-02 learn을 단독으로 띄워도 목록과 강의 상세가 오류 없이 그려진다", async ({ context, page }) => {
    const { c } = await prepare(context, page);
    const errors = await openStandalone(page, LEARN_URL);
    await expect(card(page, c.title)).toBeVisible({ timeout: 30_000 });
    await card(page, c.title).click();
    await expect(page.getByRole("heading", { name: c.lessons[0].title })).toBeVisible();
    await expect(page.locator("video")).toHaveAttribute("src", /__e2e60__/);
    await toList(page);
    await expect(card(page, c.title)).toBeVisible();
    expect(errors, "처리 안 된 오류").toEqual([]);
  });
});
