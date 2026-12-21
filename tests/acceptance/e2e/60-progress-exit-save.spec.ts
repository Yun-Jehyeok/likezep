/**
 * #60 강의실 이탈 시 마지막 재생 위치 저장 (FR-C-06) + 기존 저장 동작 유지 (FR-C-01) — 로컬 스택 전용 인수 테스트
 *
 * 전제
 * - 로컬 postgres + `pnpm dev`(shell 5173 · learn 5175 · server 2567) + 로컬 `apps/server/.env`에 `E2E_ENABLED=true`
 * - 로컬 `apps/learn/.env`에 `VITE_API_URL=http://localhost:2567` (아니면 "[전제 실패]"로 멈춘다)
 * - 실행: pnpm test:acceptance-e2e 60-progress
 *
 * 데이터·영상·시계 준비와 관찰 한계는 60-progress.helpers.ts 상단 주석.
 * 기준: docs/learn/requirements.md FR-C-01·FR-C-06·§4(이어보기 ±5초), docs/learn/api-spec.md §5, 이슈 #60 완료 조건.
 *
 * 이탈 저장 검사 대상 위치는 주기 저장(첫 timeupdate 한 번)과 멀리 떨어진 곳(100초 이상)으로 옮긴다.
 * 시계를 고정했으므로 그 위치는 이탈 저장이 없으면 서버에 들어가지 않는다.
 */
import { test, expect, injectAuth, BASE_URL, API_URL } from "./fixtures";
import {
  LESSON_SECONDS,
  SaveLog,
  createCourse,
  currentTime,
  deleteCourse,
  enterFromList,
  expectExitSave,
  expectNoSaveSince,
  expectResumedNear,
  expectServerNear,
  freezeClock,
  openCourse,
  pageToken,
  putProgress,
  routeFakeVideo,
  seekTo,
  serverLesson,
  setupLearners,
  startPlaying,
  teardownLearners,
  waitSaved,
  waitVideoReady,
  type Learners,
  type TestCourse,
  type VideoGate,
} from "./60-progress.helpers";
import type { BrowserContext, Page } from "@playwright/test";

let learners: Learners | undefined;
let course: TestCourse | undefined;
let gate: VideoGate | undefined;

test.beforeAll(async () => {
  learners = await setupLearners();
});

test.afterAll(async () => {
  await teardownLearners(learners);
});

test.afterEach(async () => {
  gate?.release();
  gate = undefined;
  if (learners) await deleteCourse(learners.admin, course);
  course = undefined;
});

/** 강의를 만들고 학습자 로그인·가짜 영상·시계·요청 기록을 준비한다 */
async function prepare(context: BrowserContext, page: Page, lessonTitles = ["E2E60 첫째 레슨"]) {
  const l = learners!;
  course = await createCourse(l.admin, lessonTitles);
  const video = await routeFakeVideo(context);
  gate = video;
  const t = await freezeClock(context);
  const log = new SaveLog(context);
  await injectAuth(page, l.mentee);
  return { l, c: course, t, log, token: l.mentee.token, video };
}

const LIST_BUTTON = "강의 목록";
const GNB_BUTTON = "강의실";

test.describe("FR-C-06 강의실을 나갈 때 마지막 재생 위치 저장", () => {
  test("FR-C-06 재생하다 탭을 닫았다 다시 열면 닫기 직전 위치 ±5초에서 이어 재생된다", async ({ context, page }) => {
    const { c, log, token } = await prepare(context, page);
    const lessonId = c.lessons[0].id;
    await openCourse(page, log, c.id);
    await startPlaying(page);
    await seekTo(page, 120, true);
    const x = Math.floor(await currentTime(page));

    await page.close({ runBeforeUnload: true });
    // 탭 닫기의 keepalive 요청은 Playwright가 볼 수 없다 → 서버 값으로 확인 (컨텍스트를 닫기 전에 기다린다)
    await expectServerNear(token, c.id, lessonId, x, "탭 닫기");

    const again = await context.newPage();
    await injectAuth(again, learners!.mentee);
    await openCourse(again, log, c.id);
    await expectResumedNear(again, x, "탭 닫기 뒤 다시 열기");
  });

  test("FR-C-06 재생하다 새로고침하면 저장 요청이 API 주소로 토큰을 담아 나가고 ±5초에서 이어 재생된다", async ({ context, page }) => {
    const { c, log, video } = await prepare(context, page);
    const lessonId = c.lessons[0].id;
    await openCourse(page, log, c.id);
    await startPlaying(page);
    await seekTo(page, 130, true);
    const token = await pageToken(page);
    const x = Math.floor(await currentTime(page));
    const mark = log.mark();

    video.hold(); // 새 문서는 이탈 저장 검사가 끝날 때까지 영상을 못 붙여 저장하지 못한다
    await page.reload();
    await expectExitSave(log, { mark, lessonId, x, token, label: "새로고침" });
    video.release();
    await waitVideoReady(page);
    await expectResumedNear(page, x, "새로고침 뒤");
  });

  test("FR-C-06 재생하다 다른 사이트로 이동하면 저장 요청이 API 주소로 토큰을 담아 나가고 돌아오면 ±5초에서 이어 재생된다", async ({ context, page }) => {
    const { c, log, token: loginToken } = await prepare(context, page);
    const lessonId = c.lessons[0].id;
    await openCourse(page, log, c.id);
    await startPlaying(page);
    await seekTo(page, 140, true);
    const token = await pageToken(page);
    const x = Math.floor(await currentTime(page));
    const mark = log.mark();

    // 다른 출처(localhost:2567)로 문서 이동. about:blank·127.0.0.1은 쓸 수 없다(helpers 주석)
    await page.goto(`${API_URL}/health`);
    await expectExitSave(log, { mark, lessonId, x, token, label: "다른 사이트로 이동" });
    await expectServerNear(loginToken, c.id, lessonId, x, "다른 사이트로 이동");

    await openCourse(page, log, c.id);
    await expectResumedNear(page, x, "다른 사이트에서 돌아오기");
  });

  for (const button of [LIST_BUTTON, GNB_BUTTON]) {
    test(`FR-C-06 화면 안 "${button}" 버튼으로 나갔다 다시 들어오면 ±5초에서 이어 재생된다`, async ({ context, page }) => {
      const { c, log } = await prepare(context, page);
      const lessonId = c.lessons[0].id;
      await openCourse(page, log, c.id);
      await startPlaying(page);
      await seekTo(page, 150, true);
      const token = await pageToken(page);
      const x = Math.floor(await currentTime(page));
      const mark = log.mark();

      await page.getByRole("button", { name: button, exact: true }).click();
      await expect(page, "강의 목록으로 이동").toHaveURL(`${BASE_URL}/learn`);
      const s = await expectExitSave(log, { mark, lessonId, x, token, label: `"${button}" 버튼` });
      await waitSaved(log, s, `"${button}" 버튼`);

      await enterFromList(page, c.title);
      await expectResumedNear(page, x, `"${button}" 버튼으로 나갔다 다시 들어오기`);
    });
  }

  test("FR-C-06 재생하지 않고 나가면 저장 요청을 보내지 않는다 (진행 기록 없음)", async ({ context, page }) => {
    const { c, log, video } = await prepare(context, page);
    await openCourse(page, log, c.id);

    let mark = log.mark();
    await page.getByRole("button", { name: LIST_BUTTON, exact: true }).click();
    await expect(page).toHaveURL(`${BASE_URL}/learn`);
    await expectNoSaveSince(log, mark, '재생 없이 "강의 목록" 버튼');

    await enterFromList(page, c.title);
    mark = log.mark();
    video.hold();
    await page.reload();
    await expectNoSaveSince(log, mark, "재생 없이 새로고침");
    video.release();
    await waitVideoReady(page);
  });

  test("FR-C-06 이어보기 위치로 이동만 하고 나가면 서버 값과 같으므로 저장 요청을 보내지 않는다", async ({ context, page }) => {
    const { c, log, token, video } = await prepare(context, page);
    const lessonId = c.lessons[0].id;
    await putProgress(token, c.id, lessonId, { watchedSeconds: 120, completed: false });

    await openCourse(page, log, c.id);
    await expectResumedNear(page, 120, "이어보기 자동 이동");
    // 자동 이동 때의 저장(기존 5초 주기 저장 경로)은 FR-C-01 그대로라 여기서 따지지 않는다. 나가기 시작한 뒤만 본다
    await page.waitForTimeout(800);
    let mark = log.mark();
    await page.getByRole("button", { name: LIST_BUTTON, exact: true }).click();
    await expect(page).toHaveURL(`${BASE_URL}/learn`);
    await expectNoSaveSince(log, mark, '이어보기 이동만 하고 "강의 목록" 버튼');

    await enterFromList(page, c.title);
    await expectResumedNear(page, 120, "다시 들어와 이어보기 자동 이동");
    await page.waitForTimeout(800);
    mark = log.mark();
    // 새 문서도 이어보기 위치로 옮기며 첫 주기 저장(FR-C-01)을 보낸다. 나간 문서의 저장만 보도록 새 문서의 영상을 잡아 둔다
    video.hold();
    await page.reload();
    await expectNoSaveSince(log, mark, "이어보기 이동만 하고 새로고침");
    video.release();
    await waitVideoReady(page);

    const s = await serverLesson(token, c.id, lessonId);
    expect(s, "서버 진행률은 그대로").toMatchObject({ watchedSeconds: 120, completed: false });
  });

  test("FR-C-06 일시정지 상태로 위치만 옮기고 나가면 그 위치를 저장한다", async ({ context, page }) => {
    const { c, log } = await prepare(context, page);
    const lessonId = c.lessons[0].id;
    await openCourse(page, log, c.id);
    // 첫 위치 이동은 기존 주기 저장(첫 timeupdate)으로 저장된다. 그 뒤 고정된 시계 아래에서는 주기 저장이 없다
    await seekTo(page, 10, false);
    await page.waitForTimeout(500);
    const x = await seekTo(page, 160, false);
    const token = await pageToken(page);
    const mark = log.mark();

    await page.getByRole("button", { name: LIST_BUTTON, exact: true }).click();
    const s = await expectExitSave(log, { mark, lessonId, x, token, label: '일시정지 상태로 옮기고 "강의 목록" 버튼' });
    await waitSaved(log, s, "일시정지 이동 저장");
    expect(Number(s.body?.watchedSeconds), "일시정지 상태 위치 그대로").toBe(x);

    await enterFromList(page, c.title);
    await expectResumedNear(page, x, "일시정지 이동 뒤 다시 들어오기");
  });

  test("FR-C-06 이미 완료된 레슨은 이탈 저장 뒤에도 완료로 남는다", async ({ context, page }) => {
    const { c, log, token } = await prepare(context, page);
    const lessonId = c.lessons[0].id;
    await putProgress(token, c.id, lessonId, { watchedSeconds: 290, completed: true });

    await openCourse(page, log, c.id);
    await startPlaying(page);
    await seekTo(page, 100, true);
    const x = Math.floor(await currentTime(page));

    await page.close({ runBeforeUnload: true });
    // 이탈 저장이 실제로 일어났는지(위치 100초)와 완료 유지를 함께 본다
    await expectServerNear(token, c.id, lessonId, x, "완료 레슨 탭 닫기");
    const s = await serverLesson(token, c.id, lessonId);
    expect(s.completed, "완료된 레슨은 이탈 저장 뒤에도 완료").toBe(true);

    const again = await context.newPage();
    await injectAuth(again, learners!.mentee);
    await openCourse(again, log, c.id);
    await expect(again.getByText("1 / 1강 완료"), "다시 연 화면의 완료 수").toBeVisible();

    // 서버는 completed를 true에서 false로 되돌리지 않는다. 그래서 브라우저가 보내는 값도 따로 본다:
    // 완료된 레슨에서 앞부분(90% 미만)으로 옮기고 나가도 completed: true로 보낸다
    await expectResumedNear(again, x, "완료 레슨 다시 열기");
    await again.waitForTimeout(800);
    const y = await seekTo(again, 50, false);
    const againToken = await pageToken(again);
    const mark = log.mark();
    await again.getByRole("button", { name: LIST_BUTTON, exact: true }).click();
    const saved = await expectExitSave(log, { mark, lessonId, x: y, token: againToken, label: "완료 레슨 앞부분에서 나가기" });
    expect(saved.body?.completed, "완료된 레슨의 이탈 저장은 completed: true").toBe(true);
    await waitSaved(log, saved, "완료 레슨 앞부분 저장");
    expect(await serverLesson(token, c.id, lessonId), "완료 레슨 앞부분 저장 뒤 서버").toMatchObject({
      watchedSeconds: y,
      completed: true,
    });
  });

  test("FR-C-06 이탈 저장도 90% 완료 판단을 따른다 (269초 미완료, 270초 완료)", async ({ context, page }) => {
    test.setTimeout(120_000);
    const { c, log, token } = await prepare(context, page);
    const lessonId = c.lessons[0].id;
    expect(LESSON_SECONDS * 0.9, "경계").toBe(270);

    await openCourse(page, log, c.id);
    await seekTo(page, 10, false); // 첫 timeupdate의 주기 저장을 먼저 쓴다
    await page.waitForTimeout(500);
    const pageTok = await pageToken(page);
    let x = await seekTo(page, 269, false);
    let mark = log.mark();
    await page.getByRole("button", { name: LIST_BUTTON, exact: true }).click();
    let s = await expectExitSave(log, { mark, lessonId, x, token: pageTok, label: "269초에서 나가기" });
    await waitSaved(log, s, "269초 저장");
    expect(s.body?.completed, "269초(< 270)는 미완료로 보낸다").toBe(false);
    expect(await serverLesson(token, c.id, lessonId), "269초 저장 뒤 서버").toMatchObject({
      watchedSeconds: 269,
      completed: false,
    });

    await enterFromList(page, c.title);
    await expectResumedNear(page, 269, "269초에서 이어보기");
    await page.waitForTimeout(800);
    x = await seekTo(page, 270, false);
    mark = log.mark();
    await page.getByRole("button", { name: LIST_BUTTON, exact: true }).click();
    s = await expectExitSave(log, { mark, lessonId, x, token: pageTok, label: "270초에서 나가기" });
    await waitSaved(log, s, "270초 저장");
    expect(s.body?.completed, "270초(>= 270)는 완료로 보낸다").toBe(true);
    expect(await serverLesson(token, c.id, lessonId), "270초 저장 뒤 서버").toMatchObject({
      watchedSeconds: 270,
      completed: true,
    });
  });

  // qa 판정 중 보강 (2026-12-21): 한 번 나갈 때 beforeunload 저장과 언마운트 저장이 겹쳐 두 번 나가지 않는지
  test('FR-C-06 한 번 나갈 때 이탈 저장 요청은 한 번만 나간다 ("강의 목록" 버튼·새로고침)', async ({ context, page }) => {
    const { c, log, video } = await prepare(context, page);
    const lessonId = c.lessons[0].id;
    await openCourse(page, log, c.id);
    await startPlaying(page);
    let x = await seekTo(page, 150, true);
    const token = await pageToken(page);
    let mark = log.mark();

    await page.getByRole("button", { name: LIST_BUTTON, exact: true }).click();
    await expect(page).toHaveURL(`${BASE_URL}/learn`);
    const s = await expectExitSave(log, { mark, lessonId, x, token, label: '"강의 목록" 버튼' });
    await waitSaved(log, s, '"강의 목록" 버튼');
    await page.waitForTimeout(1_500);
    expect(log.since(mark).length, '"강의 목록" 버튼으로 한 번 나갈 때 저장 요청 수').toBe(1);

    await enterFromList(page, c.title);
    await startPlaying(page);
    x = await seekTo(page, 200, true);
    await page.waitForTimeout(500);
    mark = log.mark();
    video.hold(); // 새 문서의 첫 주기 저장(FR-C-01)이 섞이지 않게 영상 주소를 잡아 둔다
    await page.reload();
    await expectExitSave(log, { mark, lessonId, x, token, label: "새로고침" });
    await page.waitForTimeout(1_500);
    expect(log.since(mark).length, "새로고침으로 한 번 나갈 때 저장 요청 수").toBe(1);
    video.release();
    await waitVideoReady(page);
  });

  // qa 판정 중 보강 (2026-12-21): 토큰이 없거나 유효하지 않아 저장이 401로 실패해도 화면은 깨지지 않는다
  for (const tokenCase of ["유효하지 않은 토큰", "토큰 없음"] as const) {
    test(`FR-C-06 이탈 저장이 401로 실패해도(${tokenCase}) 화면 이동은 그대로이고 오류가 나지 않는다`, async ({ context, page }) => {
      const { c, log, token } = await prepare(context, page);
      const lessonId = c.lessons[0].id;
      const pageErrors: string[] = [];
      page.on("pageerror", (e) => pageErrors.push(e.message));

      await openCourse(page, log, c.id);
      await startPlaying(page);
      const x = await seekTo(page, 150, true);
      const bad = tokenCase === "유효하지 않은 토큰" ? "e2e60.invalid.token" : null;
      await page.evaluate((t) => {
        if (t) localStorage.setItem("auth_token", t);
        else localStorage.removeItem("auth_token");
      }, bad);
      const mark = log.mark();

      await page.getByRole("button", { name: LIST_BUTTON, exact: true }).click();
      await expect(page, "강의 목록으로 이동").toHaveURL(`${BASE_URL}/learn`);
      await expect(page.getByRole("heading", { name: "강의실", level: 1 }), "강의 목록 화면").toBeVisible();

      const s = await log.waitFor((r) => r.seq > mark && r.lessonId === lessonId);
      expect(s, `${tokenCase}: 이탈 저장 요청은 나간다`).toBeDefined();
      expect(s!.origin, `${tokenCase}: 저장 주소`).toBe(new URL(API_URL).origin);
      expect(s!.auth, `${tokenCase}: 저장 요청 토큰`).toBe(bad ? `Bearer ${bad}` : null);
      expect(Number(s!.body?.watchedSeconds), `${tokenCase}: 저장한 위치`).toBeGreaterThanOrEqual(x);
      await expect.poll(() => s!.status, { message: `${tokenCase}: 저장 응답`, timeout: 5_000 }).toBe(401);

      await page.waitForTimeout(800);
      expect(pageErrors, `${tokenCase}: 페이지 오류(처리 안 된 예외)`).toEqual([]);
      const server = await serverLesson(token, c.id, lessonId);
      expect(server.watchedSeconds, `${tokenCase}: 인증 실패 저장은 서버 값을 바꾸지 않는다`).toBeLessThan(x - 5);
    });
  }
});

test.describe("FR-C-01 레슨 전환 저장과 5초 주기 저장은 지금과 같다", () => {
  test("FR-C-01 재생 중 진행률은 5초 간격으로 저장된다 (4999ms 저장 안 함, 5000ms 저장)", async ({ context, page }) => {
    const { c, log, t } = await prepare(context, page);
    const lessonId = c.lessons[0].id;
    await openCourse(page, log, c.id);
    const token = await pageToken(page);

    let mark = log.mark();
    await startPlaying(page);
    const first = await log.waitFor((s) => s.seq > mark && s.lessonId === lessonId);
    expect(first, "재생 시작 뒤 첫 저장").toBeDefined();

    await seekTo(page, 60, true);
    await context.clock.setFixedTime(t + 4_999);
    mark = log.mark();
    await expectNoSaveSince(log, mark, "마지막 저장 뒤 4999ms", 1_200);

    await context.clock.setFixedTime(t + 5_000);
    const s = await log.waitFor((r) => r.seq > mark && r.lessonId === lessonId, 3_000);
    expect(s, "마지막 저장 뒤 5000ms에 주기 저장").toBeDefined();
    const now = await currentTime(page);
    expect(s!.origin, "주기 저장 주소").toBe(new URL(API_URL).origin);
    expect(s!.auth, "주기 저장 토큰").toBe(`Bearer ${token}`);
    const ws = Number(s!.body?.watchedSeconds);
    expect(ws, "주기 저장 위치").toBeGreaterThanOrEqual(60);
    expect(ws, "주기 저장 위치").toBeLessThanOrEqual(Math.floor(now));
  });

  test("FR-C-01 레슨을 바꾸면 이전 레슨의 위치를 바로 저장한다", async ({ context, page }) => {
    const { c, log, token } = await prepare(context, page, ["E2E60 첫째 레슨", "E2E60 둘째 레슨"]);
    const [first, second] = c.lessons;
    await openCourse(page, log, c.id);
    await startPlaying(page);
    await seekTo(page, 80, true);
    const x = Math.floor(await currentTime(page));
    const mark = log.mark();

    const videoUrl = page.waitForRequest((r) => r.url().includes(`/lessons/${second.id}/video-url`));
    await page.getByRole("button", { name: new RegExp(second.title) }).click();
    const s = await log.waitFor((r) => r.seq > mark && r.lessonId === first.id, 3_000);
    expect(s, "레슨 전환 때 이전 레슨 저장").toBeDefined();
    const ws = Number(s!.body?.watchedSeconds);
    expect(ws, "레슨 전환 저장 위치").toBeGreaterThanOrEqual(x);
    expect(ws, "레슨 전환 저장 위치").toBeLessThanOrEqual(x + 2);
    await videoUrl;
    await expect(page.locator("video")).toHaveAttribute("src", new RegExp(`lesson-${second.id}\\.wav`));
    await expectServerNear(token, c.id, first.id, x, "레슨 전환");
  });
});
