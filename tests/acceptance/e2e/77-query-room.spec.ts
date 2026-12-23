/**
 * #77 서버 데이터 처리 통일 — 룸 화면(방 전환·공부시간 통계) 인수 테스트
 * 대상: 이슈 #77 FR-Q-01·02(room 단독)·17
 *
 * 전제: 로컬 postgres + seed(광장·회의실) + `pnpm dev` + 로컬 `apps/server/.env`에 `E2E_ENABLED=true`
 * 실행: pnpm test:acceptance-e2e 77-query-room
 */
import { test, expect, testLogin, injectAuth, waitForOccupants, BASE_URL, ROOMS } from "./fixtures";
import { ApiLog, Held, apiPath, json, openStandalone, roomRow, sleep } from "./77-query.helpers";
import type { Page } from "@playwright/test";

const ROOM_URL = process.env.ROOM_URL || "http://localhost:5174";
const LIST = "/api/rooms";
const statsPath = (roomId: string) => `/api/rooms/${roomId}/study-stats`;

const mentor = () => testLogin({ email: "e2e-77-room@e2e.local", name: "E2E77 룸 멘토", role: "mentor" });

/** 방 전환 드롭다운 */
const menu = (page: Page) => page.locator("div.w-52");
const switcher = (page: Page) => page.getByRole("button", { name: "방 전환" });
const statsButton = (page: Page) => page.getByTitle("공부 시간 확인하기");

const rooms = (suffix = "") => [roomRow(ROOMS.plaza, `광장${suffix}`), roomRow(ROOMS.meeting, `회의실${suffix}`)];
const stats = (name: string) => ({ users: [{ id: `u-${name}`, name }], logs: [] });

/** 강의 목록 미리 받기는 이 시험의 대상이 아니다 */
test.beforeEach(async ({ page }) => {
  await page.route(apiPath("/api/courses"), (route) => json(route, []));
});

/** 룸 화면이 서버에 입장할 때까지 */
async function entered(page: Page, roomId: string) {
  await expect(page).toHaveURL(new RegExp(`/room/${roomId}$`));
  await page.locator("canvas").waitFor({ state: "visible", timeout: 30_000 });
  await waitForOccupants(page, 1);
}

test("FR-Q-01 로비에서 받은 룸 목록이 '방 전환'을 열 때 응답 전에 바로 보이고, 응답이 오면 갱신된다", async ({ page }) => {
  const held = new Held();
  let inRoom = false;
  await page.route(apiPath(LIST), async (route) => {
    if (!inRoom) return json(route, rooms());
    await held.wait();
    return json(route, rooms(" 새이름"));
  });
  await injectAuth(page, await mentor());
  await page.goto(`${BASE_URL}/lobby`);
  await expect(page.getByRole("button", { name: /회의실/ })).toBeVisible();
  await page.getByRole("button", { name: /광장/ }).click();
  await entered(page, ROOMS.plaza);

  inRoom = true;
  await switcher(page).click();
  await held.caught("방 전환 목록");
  await expect(menu(page).getByText("회의실", { exact: true }), "응답 전").toBeVisible({ timeout: 2_000 });
  held.release();
  await expect(menu(page).getByText("회의실 새이름")).toBeVisible();
});

test("FR-Q-17 '방 전환'은 열 때마다 요청하고 새 목록을 보여 준다", async ({ context, page }) => {
  const log = new ApiLog(context);
  let n = 0;
  await page.route(apiPath(LIST), (route) => json(route, rooms(` ${++n}회차`)));
  await injectAuth(page, await mentor());
  await page.goto(`${BASE_URL}/room/${ROOMS.plaza}`);
  await entered(page, ROOMS.plaza);
  await sleep(300);
  const start = log.count(LIST);
  for (let i = 1; i <= 3; i++) {
    await switcher(page).click();
    await log.reach(LIST, start + i, `${i}번째 열기`);
    await expect(menu(page).getByText(`회의실 ${start + i}회차`)).toBeVisible();
    await log.exactly(LIST, start + i, `${i}번째 열기`, "GET", 300);
    await page.mouse.click(400, 400); // 바깥을 눌러 닫는다
    await expect(menu(page)).toHaveCount(0);
  }
});

test("FR-Q-17 공부시간 통계는 열 때마다 요청한다", async ({ context, page }) => {
  const log = new ApiLog(context);
  let n = 0;
  await page.route(apiPath(statsPath(ROOMS.plaza)), (route) => json(route, stats(`통계 ${++n}회차`)));
  await injectAuth(page, await mentor());
  await page.goto(`${BASE_URL}/room/${ROOMS.plaza}`);
  await entered(page, ROOMS.plaza);
  for (let i = 1; i <= 3; i++) {
    await statsButton(page).click();
    await expect(page.getByText(`통계 ${i}회차`)).toBeVisible();
    await log.exactly(statsPath(ROOMS.plaza), i, `${i}번째 열기`, "GET", 300);
    await page.mouse.click(5, 300); // 바깥(어두운 배경)을 눌러 닫는다
    await expect(page.getByText(`통계 ${i}회차`)).toHaveCount(0);
  }
  expect(log.list(statsPath(ROOMS.plaza))[0].search).toBe("?days=90");
});

test.describe("FR-Q-17 통계를 연 채 방이 바뀌면 이전 방의 데이터를 보여 주지 않는다", () => {
  /**
   * 통계 창이 화면을 덮어 방 전환 버튼을 누를 수 없으므로 브라우저 뒤로·앞으로 가기로 방을 바꾼다.
   * 광장 → 회의실로 옮긴 뒤 뒤로 가서 광장에서 통계를 연다.
   */
  async function openStatsInPlaza(page: Page) {
    await page.route(apiPath(LIST), (route) => json(route, rooms()));
    await injectAuth(page, await mentor());
    await page.goto(`${BASE_URL}/room/${ROOMS.plaza}`);
    await entered(page, ROOMS.plaza);
    await switcher(page).click();
    await menu(page).getByText("회의실").click();
    await entered(page, ROOMS.meeting);
    await page.goBack();
    await entered(page, ROOMS.plaza);
    await statsButton(page).click();
  }

  test("FR-Q-17 새 방의 통계를 기다리는 동안 이전 방의 통계가 보이지 않는다", async ({ page }) => {
    const next = new Held();
    await page.route(apiPath(statsPath(ROOMS.plaza)), (route) => json(route, stats("광장 사람")));
    await page.route(apiPath(statsPath(ROOMS.meeting)), async (route) => {
      await next.wait();
      return json(route, stats("회의실 사람"));
    });
    await openStatsInPlaza(page);
    await expect(page.getByText("광장 사람")).toBeVisible();
    await page.goForward();
    await next.caught("회의실 통계");
    await sleep(300);
    await expect(page.getByText("광장 사람")).toHaveCount(0);
    next.release();
    await expect(page.getByText("회의실 사람")).toBeVisible();
  });

  test("FR-Q-17 이전 방의 통계 응답이 새 방보다 늦게 와도 새 방의 통계가 남는다", async ({ page }) => {
    const old = new Held();
    await page.route(apiPath(statsPath(ROOMS.plaza)), async (route) => {
      await old.wait();
      return json(route, stats("광장 사람"));
    });
    await page.route(apiPath(statsPath(ROOMS.meeting)), (route) => json(route, stats("회의실 사람")));
    await openStatsInPlaza(page);
    await old.caught("광장 통계");
    await page.goForward();
    await expect(page.getByText("회의실 사람")).toBeVisible();
    old.release();
    await sleep(600);
    await expect(page.getByText("회의실 사람")).toBeVisible();
    await expect(page.getByText("광장 사람")).toHaveCount(0);
  });
});

test("FR-Q-02 room을 단독으로 띄워도 룸 화면·방 전환·통계가 오류 없이 그려진다", async ({ page }) => {
  await page.route(apiPath(LIST), (route) => json(route, rooms()));
  await page.route(apiPath(statsPath(ROOMS.plaza)), (route) => json(route, stats("광장 사람")));
  await injectAuth(page, await mentor());
  const errors = await openStandalone(page, `${ROOM_URL}/${ROOMS.plaza}`);
  await page.locator("canvas").waitFor({ state: "visible", timeout: 30_000 });
  await waitForOccupants(page, 1);
  await switcher(page).click();
  await expect(menu(page).getByText("회의실")).toBeVisible();
  await page.mouse.click(400, 400);
  await statsButton(page).click();
  await expect(page.getByText("광장 사람")).toBeVisible();
  expect(errors, "처리 안 된 오류").toEqual([]);
});
