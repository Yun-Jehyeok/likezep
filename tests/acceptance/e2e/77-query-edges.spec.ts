/**
 * #77 서버 데이터 처리 통일 — 경계 조건 인수 테스트 (판정 때 추가)
 * 대상: 이슈 #77 FR-Q-03(진행 중 로그아웃)·06(연속 실패)·08(연달아 변경)·14·15(강의 사이 바로 이동, 재진입)
 *
 * 전제: 로컬 postgres + `pnpm dev` + 로컬 `apps/server/.env`에 `E2E_ENABLED=true`
 * 실행: pnpm test:acceptance-e2e 77-query-edges
 * 도구 설명은 77-query.helpers.ts, 가짜 영상은 60-progress.helpers.ts 상단 주석.
 */
import { test, expect, testLogin, injectAuth, BASE_URL, API_URL, type AuthData } from "./fixtures";
import {
  ApiLog,
  Held,
  advance,
  apiPath,
  card,
  courseRow,
  httpFail,
  installClock,
  json,
  roomRow,
  routeFakeGoogleLogin,
  sleep,
  switchAccount,
} from "./77-query.helpers";
import {
  createCourse,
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
import type { Page } from "@playwright/test";

const LOBBY_ERROR = "룸 목록을 불러오지 못했습니다.";
const login = (role: "admin" | "mentor", n: string) =>
  testLogin({ email: `e2e-77-${role}-${n}@e2e.local`, name: `E2E77 ${role} ${n}`, role });

const userRow = (page: Page, name: string) => page.getByRole("row").filter({ hasText: name });
const roleOf = (page: Page, name: string) => userRow(page, name).getByRole("combobox").first();
const groupOf = (page: Page, name: string) => userRow(page, name).getByRole("combobox").nth(1);

interface FakeUser {
  id: string;
  name: string;
  email: string;
  role: string;
  groupId: string | null;
  groupName: string | null;
  lastLoginAt: null;
}
const GROUPS = [
  { id: "g1", name: "가 그룹" },
  { id: "g2", name: "나 그룹" },
  { id: "g3", name: "다 그룹" },
];
const fakeUser = (id: string, name: string): FakeUser => ({
  id,
  name,
  email: `${id}@e2e.local`,
  role: "mentee",
  groupId: "g1",
  groupName: "가 그룹",
  lastLoginAt: null,
});

// ─── FR-Q-06 ───

test("FR-Q-06 첫 조회가 연속으로 실패하면 오류가 깜빡이지 않고 유지되고, 그 뒤 성공하면 목록으로 바뀐다", async ({ context, page }) => {
  const log = new ApiLog(context);
  let failing = true;
  let served = 0;
  await page.route(apiPath("/api/courses"), (route) => json(route, []));
  await page.route(apiPath("/api/rooms"), async (route) => {
    if (served++ > 0) await sleep(400); // 다음 요청을 기다리는 동안의 화면을 본다
    return failing ? httpFail(route, 500) : json(route, [roomRow("r", "살아난 방")]);
  });
  await installClock(page);
  await injectAuth(page, await login("mentor", "a"));
  await page.goto(`${BASE_URL}/lobby`);
  await expect(page.getByText(LOBBY_ERROR)).toBeVisible();

  // 이제부터 화면이 바뀔 때마다 오류가 보이는지 적는다
  await page.evaluate((text) => {
    const w = window as unknown as { __e2eGone: number };
    w.__e2eGone = 0;
    new MutationObserver(() => {
      if (!document.body.innerText.includes(text)) w.__e2eGone++;
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  }, LOBBY_ERROR);
  for (let i = 0; i < 3; i++) {
    const before = log.count("/api/rooms");
    await advance(page, 5_500);
    await log.reach("/api/rooms", before + 1, `연속 실패 ${i + 2}번째`);
    await sleep(700);
    await expect(page.getByText(LOBBY_ERROR)).toBeVisible({ timeout: 1_000 });
  }
  expect(await page.evaluate(() => (window as unknown as { __e2eGone: number }).__e2eGone), "오류가 사라진 횟수").toBe(0);

  failing = false;
  await advance(page, 5_500);
  await expect(page.getByText("살아난 방")).toBeVisible();
  await expect(page.getByText(LOBBY_ERROR)).toHaveCount(0);
});

// ─── FR-Q-08 ───

test.describe("FR-Q-08 사용자를 연달아 바꿔도 최종 값이 서버와 같다", () => {
  /** 서버가 요청을 받은 순서로 처리하는지, 응답을 내주는 순서로 처리하는지(먼저 보낸 요청이 늦게 도착) */
  type Processing = "받은 순서" | "뒤바뀐 순서";

  interface Change {
    user: string;
    pick: (page: Page) => Promise<unknown>;
  }
  const toGroup = (user: string, id: string): Change => ({ user, pick: (page) => groupOf(page, user).selectOption(id) });
  const toRole = (user: string, role: string): Change => ({ user, pick: (page) => roleOf(page, user).selectOption(role) });

  const CASES: { name: string; changes: [Change, Change] }[] = [
    { name: "같은 사용자의 그룹을 두 번", changes: [toGroup("사용자 하나", "g2"), toGroup("사용자 하나", "g3")] },
    { name: "같은 사용자의 역할과 그룹", changes: [toRole("사용자 하나", "mentor"), toGroup("사용자 하나", "g2")] },
    { name: "다른 사용자 둘", changes: [toGroup("사용자 하나", "g2"), toRole("사용자 둘", "mentor")] },
  ];

  for (const c of CASES) {
    for (const processing of ["받은 순서", "뒤바뀐 순서"] as Processing[]) {
      test(`FR-Q-08 ${c.name} 바꾸고 응답이 거꾸로 온다 (서버 처리: ${processing})`, async ({ page }) => {
        const users = [fakeUser("u1", "사용자 하나"), fakeUser("u2", "사용자 둘")];
        const patches: Held[] = [];
        await page.route(apiPath("/api/admin/status"), (route) => json(route, []));
        await page.route(apiPath("/api/admin/groups"), (route) => json(route, GROUPS));
        await page.route(apiPath("/api/admin/users"), async (route) => {
          const body = structuredClone(users); // 요청 때의 값
          await sleep(150);
          return json(route, body);
        });
        await page.route(
          (u) => /^\/api\/admin\/users\/u\d$/.test(u.pathname),
          async (route) => {
            const u = users.find((x) => route.request().url().endsWith(x.id))!;
            const apply = () => {
              Object.assign(u, route.request().postDataJSON());
              u.groupName = GROUPS.find((g) => g.id === u.groupId)?.name ?? null;
              return { id: u.id, role: u.role, groupId: u.groupId };
            };
            const held = new Held();
            patches.push(held);
            const early = processing === "받은 순서" ? apply() : null;
            await held.wait();
            return json(route, early ?? apply());
          },
        );
        await injectAuth(page, await login("admin", "a"));
        await page.goto(`${BASE_URL}/admin`);
        await page.getByRole("button", { name: "그룹 관리" }).click();
        await expect(groupOf(page, "사용자 둘")).toHaveValue("g1");

        for (const [i, change] of c.changes.entries()) {
          await change.pick(page);
          await expect.poll(() => patches.length, { message: `${i + 1}번째 변경 요청` }).toBe(i + 1);
        }
        patches[1].release();
        await sleep(80); // 두 번째 변경 뒤의 목록 조회가 떠 있는 동안
        patches[0].release();

        await sleep(1_000);
        for (const u of users) {
          await expect(roleOf(page, u.name), `${u.name} 역할`).toHaveValue(u.role);
          await expect(groupOf(page, u.name), `${u.name} 그룹`).toHaveValue(u.groupId ?? "");
        }
      });
    }
  }
});

// ─── FR-Q-03 ───

test.describe("FR-Q-03 요청이 진행 중일 때 로그아웃해도 이전 사용자의 데이터가 새 계정에 들어가지 않는다", () => {
  let a: AuthData;
  let b: AuthData;
  test.beforeAll(async () => {
    [a, b] = await Promise.all([login("admin", "a"), login("admin", "b")]);
  });
  const isA = (auth: string | undefined) => auth === `Bearer ${a.token}`;

  test("FR-Q-03 룸 목록 조회 중 로그아웃", async ({ page }) => {
    const heldA = new Held();
    const heldB = new Held();
    await page.route(apiPath("/api/courses"), (route) => json(route, []));
    await page.route(apiPath("/api/rooms"), async (route) => {
      const mine = isA(route.request().headers()["authorization"]);
      await (mine ? heldA : heldB).wait();
      return json(route, [mine ? roomRow("room-a", "A만 보는 방") : roomRow("room-b", "B만 보는 방")]);
    });
    await routeFakeGoogleLogin(page, () => b);
    await injectAuth(page, a);
    await page.goto(`${BASE_URL}/lobby`);
    await heldA.caught("A의 룸 목록");

    await switchAccount(page);
    await heldB.caught("B의 룸 목록");
    heldA.release();
    await sleep(500);
    await expect(page.getByText("A만 보는 방")).toHaveCount(0);
    heldB.release();
    await expect(page.getByText("B만 보는 방")).toBeVisible();
    await expect(page.getByText("A만 보는 방")).toHaveCount(0);
  });

  test("FR-Q-03 사용자 변경 요청 중 로그아웃", async ({ page }) => {
    const patch = new Held();
    const heldB = new Held();
    await page.route(apiPath("/api/courses"), (route) => json(route, []));
    await page.route(apiPath("/api/rooms"), (route) => json(route, []));
    await page.route(apiPath("/api/admin/status"), (route) => json(route, []));
    const byUser = (forA: unknown, forB: unknown) => async (route: Parameters<Parameters<Page["route"]>[1]>[0]) => {
      if (isA(route.request().headers()["authorization"])) return json(route, forA);
      await heldB.wait();
      return json(route, forB);
    };
    await page.route(apiPath("/api/admin/users"), byUser([fakeUser("u1", "A가 본 사용자")], [fakeUser("u9", "B가 본 사용자")]));
    await page.route(apiPath("/api/admin/groups"), byUser(GROUPS, [{ id: "g1", name: "B의 그룹" }]));
    await page.route(apiPath("/api/admin/users/u1"), async (route) => {
      await patch.wait();
      return json(route, { id: "u1", role: "mentor", groupId: "g1" });
    });
    await routeFakeGoogleLogin(page, () => b);
    await injectAuth(page, a);
    await page.goto(`${BASE_URL}/admin`);
    await page.getByRole("button", { name: "그룹 관리" }).click();
    await expect(userRow(page, "A가 본 사용자")).toBeVisible();
    await roleOf(page, "A가 본 사용자").selectOption("mentor");
    await patch.caught("A의 변경");
    await page.locator("header button").first().click(); // 로비로
    await expect(page.getByRole("button", { name: "로그아웃" })).toBeVisible();

    await switchAccount(page);
    await page.getByRole("button", { name: "관리 대시보드" }).click();
    await page.getByRole("button", { name: "그룹 관리" }).click();
    await heldB.caught("B의 목록", 2);
    patch.release(); // A의 변경 응답이 B가 목록을 받는 중에 온다
    await sleep(600);
    await expect(userRow(page, "A가 본 사용자")).toHaveCount(0);
    heldB.release();
    await expect(userRow(page, "B가 본 사용자")).toBeVisible();
    await expect(userRow(page, "A가 본 사용자")).toHaveCount(0);
    await expect(page.getByRole("listitem").filter({ hasText: "B의 그룹" })).toBeVisible();
  });
});

// ─── 강의 (로컬 서버의 강의 + 가짜 영상) ───

test.describe("강의 사이의 이동과 진행 중 로그아웃", () => {
  let learners: Learners | undefined;
  let courses: TestCourse[] = [];
  test.beforeAll(async () => {
    learners = await setupLearners();
  });
  test.afterAll(async () => {
    await teardownLearners(learners);
  });
  test.afterEach(async () => {
    if (learners) for (const c of courses) await deleteCourse(learners.admin, c);
    courses = [];
  });
  const newCourse = async (...lessons: string[]) => {
    const c = await createCourse(learners!.admin, lessons);
    courses.push(c);
    return c;
  };
  const toList = (page: Page) => page.getByRole("button", { name: "강의 목록" }).click();
  const savedOn = (page: Page, lessonId: number) =>
    page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith(`/lessons/${lessonId}/progress`) && r.ok());

  test("FR-Q-14 레슨을 바꿔 가며 보고 나갔다 다시 열면 레슨마다 마지막 위치에서 이어 본다", async ({ context, page }) => {
    const c = await newCourse("E2E77 하나", "E2E77 둘");
    const [first, second] = c.lessons;
    const { token } = learners!.mentee;
    await routeFakeVideo(context);
    await injectAuth(page, learners!.mentee);
    await page.goto(`${BASE_URL}/learn/${c.id}`);
    await waitVideoReady(page);
    await startPlaying(page);
    await seekTo(page, 60, true);
    const saved1 = savedOn(page, first.id);
    await page.getByRole("button", { name: new RegExp(second.title) }).click();
    await saved1;
    await expect(page.locator("video")).toHaveAttribute("src", new RegExp(`lesson-${second.id}\\.wav`));
    await waitVideoReady(page);
    await startPlaying(page);
    await seekTo(page, 150, true);
    const saved2 = savedOn(page, second.id);
    await toList(page);
    await saved2;
    expect((await serverLesson(token, c.id, first.id)).watchedSeconds).toBeGreaterThanOrEqual(58);
    expect((await serverLesson(token, c.id, second.id)).watchedSeconds).toBeGreaterThanOrEqual(148);

    await card(page, c.title).click();
    await waitVideoReady(page);
    await expect(page.locator("video")).toHaveAttribute("src", new RegExp(`lesson-${first.id}\\.wav`));
    await expectResumedNear(page, 60, "다시 열기: 첫째 레슨");
    await page.getByRole("button", { name: new RegExp(second.title) }).click();
    await expect(page.locator("video")).toHaveAttribute("src", new RegExp(`lesson-${second.id}\\.wav`));
    await waitVideoReady(page);
    await expectResumedNear(page, 150, "다시 열기: 둘째 레슨");
  });

  test("FR-Q-15 다른 강의로 바로 이동해도 옛 레슨으로 영상 URL이나 진행률을 요청하지 않는다", async ({ context, page }) => {
    const a = await newCourse("E2E77 A의 레슨", "E2E77 A의 둘째");
    const b = await newCourse("E2E77 B의 레슨", "E2E77 B의 둘째");
    const { token } = learners!.mentee;
    await putProgress(token, a.id, a.lessons[0].id, { watchedSeconds: 100, completed: false });
    await putProgress(token, b.id, b.lessons[1].id, { watchedSeconds: 200, completed: false });
    const log = new ApiLog(context);
    await routeFakeVideo(context);
    await injectAuth(page, learners!.mentee);
    await page.goto(`${BASE_URL}/learn`);
    await card(page, a.title).click({ timeout: 30_000 });
    await waitVideoReady(page);
    await expectResumedNear(page, 100, "A");
    await toList(page);
    await card(page, b.title).click();
    await waitVideoReady(page);
    // 레슨을 직접 고른 상태로 만든다: 그 선택이 다음 강의까지 따라가면 안 된다
    await page.getByRole("button", { name: new RegExp(b.lessons[1].title) }).click();
    await expect(page.locator("video")).toHaveAttribute("src", new RegExp(`lesson-${b.lessons[1].id}\\.wav`));
    await waitVideoReady(page);
    await expectResumedNear(page, 200, "B의 둘째 레슨");

    // 뒤로 가기 목록에서 두 칸 전(A)을 고른 것처럼 강의 화면에서 강의 화면으로 바로 간다
    const videos = log.count(/\/video-url$/);
    await page.evaluate(() => history.go(-2));
    await expect(page).toHaveURL(`${BASE_URL}/learn/${a.id}`);
    await expect(page.locator("video")).toHaveAttribute("src", new RegExp(`lesson-${a.lessons[0].id}\\.wav`));
    await waitVideoReady(page);
    await expectResumedNear(page, 100, "B에서 A로 바로 이동");
    await log.exactly(/\/video-url$/, videos + 1, "바로 이동");

    const lessonsOf = new Map([a, b].map((c) => [String(c.id), c.lessons.map((l) => String(l.id))]));
    const wrong = [...log.list(/\/video-url$/), ...log.list(/\/progress$/, "POST")].filter((s) => {
      const [, courseId, lessonId] = /\/courses\/(\d+)\/lessons\/(\w+)\//.exec(s.path) ?? [];
      return !lessonsOf.get(courseId)?.includes(lessonId);
    });
    expect(wrong.map((s) => `${s.method} ${s.path}`), "강의에 없는 레슨으로 보낸 요청").toEqual([]);
    expect((await serverLesson(token, b.id, b.lessons[1].id)).watchedSeconds, "B의 위치").toBeGreaterThanOrEqual(195);
  });

  test("FR-Q-03 진행률 저장 중 로그아웃: 늦은 저장 응답이 새 계정의 강의 목록을 망가뜨리지 않는다", async ({ context, page }) => {
    const c = await newCourse("E2E77 하나");
    const { mentee } = learners!;
    const next = await login("mentor", "b");
    const save = new Held();
    await routeFakeVideo(context);
    await page.route(apiPath("/api/rooms"), (route) => json(route, []));
    await page.route(apiPath("/api/courses"), (route) =>
      json(route, [
        route.request().headers()["authorization"] === `Bearer ${next.token}`
          ? courseRow(c.id, "B가 보는 강의")
          : courseRow(c.id, "A가 보는 강의"),
      ]),
    );
    await routeFakeGoogleLogin(page, () => next);
    await injectAuth(page, mentee);
    await page.goto(`${BASE_URL}/learn`);
    await card(page, "A가 보는 강의").click({ timeout: 30_000 });
    await waitVideoReady(page);
    await startPlaying(page);
    await context.route(`${API_URL}/api/courses/*/lessons/*/progress`, async (route) => {
      await save.wait();
      await route.continue();
    });
    await seekTo(page, 280, true);
    await toList(page);
    await save.caught("A의 완료 저장");
    await page.locator("header button").first().click(); // 로비로
    await expect(page.getByRole("button", { name: "로그아웃" })).toBeVisible();

    await switchAccount(page);
    await page.getByRole("link", { name: "강의실" }).click();
    await expect(card(page, "B가 보는 강의")).toBeVisible({ timeout: 30_000 });
    const saved = savedOn(page, c.lessons[0].id);
    save.release();
    await saved;
    await sleep(600);
    await expect(card(page, "B가 보는 강의")).toBeVisible();
    await expect(card(page, "A가 보는 강의")).toHaveCount(0);
  });
});
