/**
 * #56 연결 끊김 기록 (docs/requirements.md §15-1 FR-R-01~07) — 로컬 스택 전용 인수 테스트
 *
 * 전제
 * - 로컬 postgres + `pnpm db:seed` + 로컬 `apps/server/.env`에 `E2E_ENABLED=true`
 * - dev 서버를 가짜 로컬 Sentry DSN으로 띄운다(.env는 고치지 않는다. 프로세스 환경변수가 우선):
 *     VITE_SENTRY_DSN=http://e2epublickey@localhost:59999/1 pnpm dev
 *   PowerShell: $env:VITE_SENTRY_DSN='http://e2epublickey@localhost:59999/1'; pnpm dev
 *   envelope는 이 테스트의 route가 받아 응답한다(59999 포트에 서버는 없어도 된다. 실제 Sentry로는 나가지 않는다).
 *   DSN 없이 띄우면 전송 시험은 "[전제 실패] shell Sentry 클라이언트가 생기지 않았다"로 실패한다.
 * - 실행: pnpm test:acceptance-e2e 56-ws-disconnect
 *
 * 관찰만 한다(블랙박스): localStorage `ws-disconnect-records`, 가로챈 Sentry envelope, 배너 DOM.
 * 끊기·오프라인·탭 상태를 만드는 방법은 ws-disconnect.helpers.ts 상단 주석.
 *
 * "기록이 없어야 한다"를 보는 시험(FR-R-02)은 같은 페이지에서 마지막에 예기치 않은 종료를 한 번 만들어
 * 기록이 1건 생기는지까지 본다(대조군). 계측이 아예 없어서 통과하는 일을 막는다.
 */
import { randomBytes } from "node:crypto";
import { test, expect, testLogin, injectAuth, waitForOccupants, BASE_URL, API_URL, ROOMS } from "./fixtures";
import {
  BANNER_TEXT,
  DAY_MS,
  RECORD_FIELDS,
  SENTRY_FINGERPRINT,
  SentryInbox,
  blockMainThread,
  blockShellSentry,
  captureProbeMessage,
  collectPageErrors,
  dispatchOnline,
  e2eUser,
  eventMessage,
  expectBanner,
  expectNoRecordsFor,
  expectRecordShape,
  fakeLifecycle,
  fakeOnline,
  fakeVisibility,
  forceCloseRoomSocket,
  holdShellSentry,
  installSocketHandle,
  makeRecord,
  pageNow,
  readRawRecords,
  readRecords,
  roomSocketStates,
  seedStorage,
  sendChat,
  waitForRecords,
  waitForSentryClient,
  type DisconnectRecord,
  type SentryEvent,
} from "./ws-disconnect.helpers";
import type { Page } from "@playwright/test";

const ROOM_URL = (roomId: string) => `${BASE_URL}/room/${roomId}`;
const MESSAGE_RE = /^room ws disconnected \(code (\d+)\) #([0-9a-f]{8})$/;
const rand = () => randomBytes(4).toString("hex");

/** 로그인 정보 주입 + WebSocket 손잡이를 단 뒤 룸에 들어간다 */
async function enterRoom(page: Page, slug: string, roomId = ROOMS.plaza) {
  const auth = await testLogin(e2eUser(slug));
  await installSocketHandle(page);
  await injectAuth(page, auth);
  const gotoAt = Date.now();
  await page.goto(ROOM_URL(roomId));
  await waitForOccupants(page, 1);
  const joinedBy = Date.now();
  return { auth, gotoAt, joinedBy };
}

/** 로비 카드 클릭으로 룸에 들어간다(SPA 이동) */
async function clickRoomCard(page: Page, name = "광장") {
  await page.getByRole("button", { name: new RegExp(name) }).first().click();
  await waitForOccupants(page, 1);
}

function expectBetween(value: number | null, lo: number, hi: number, label: string) {
  expect(value, `${label} 값 있음`).not.toBeNull();
  expect(value!, `${label} ≥ ${lo}`).toBeGreaterThanOrEqual(lo);
  expect(value!, `${label} ≤ ${hi}`).toBeLessThanOrEqual(hi);
}

/** Sentry 이벤트가 기록과 맞는지 (FR-R-03 이벤트 형태) */
function expectEventMatchesRecord(ev: SentryEvent, r: DisconnectRecord, delivery: "immediate" | "deferred") {
  expect((ev.event_id ?? "").toLowerCase(), "event_id = 기록 id").toBe(r.id);
  expect(ev.level, "level").toBe("warning");
  expect(eventMessage(ev), "message").toBe(`room ws disconnected (code ${r.closeCode}) #${r.id.slice(0, 8)}`);
  expect(ev.fingerprint, "fingerprint").toEqual([SENTRY_FINGERPRINT]);
  expect(typeof ev.timestamp, "timestamp").toBe("number");
  expect(Math.abs(ev.timestamp! * 1000 - r.closedAt), "timestamp = closedAt").toBeLessThan(2);
  expect(ev.user?.id, "user.id = 사용자 UUID").toBe(r.userId);
  const tags = ev.tags ?? {};
  expect(String(tags.ws_close_code), "tag ws_close_code").toBe(String(r.closeCode));
  expect(String(tags.ws_visibility), "tag ws_visibility").toBe(r.visibility);
  expect(String(tags.ws_online), "tag ws_online").toBe(String(r.online));
  expect(String(tags.ws_delivery), "tag ws_delivery").toBe(delivery);
  expect(String(tags.room_id), "tag room_id").toBe(r.roomId);
  const ctx = ev.contexts?.ws_disconnect;
  expect(ctx, "context ws_disconnect").toBeTruthy();
  for (const f of RECORD_FIELDS) expect(ctx![f], `context ws_disconnect.${f}`).toEqual(r[f]);
  expect(typeof ctx!.sentAt, "context ws_disconnect.sentAt").toBe("number");
  expect(ctx!.sentAt as number).toBeGreaterThanOrEqual(r.closedAt);
}

// ─────────────────────────────────────────────────────────────────────────────
test.describe("#56 연결 끊김 기록 — 생성 (FR-R-01)", () => {
  test("FR-R-01 예기치 않은 종료 1건에 기록 1건 — 모든 필드와 그 순간의 탭·네트워크·타이머 상태", async ({ page, context }) => {
    await SentryInbox.install(context, "fail500"); // 전송이 확인되지 않게 해 기록을 그대로 본다
    const { auth, gotoAt, joinedBy } = await enterRoom(page, "fields");

    const tChat = await sendChat(page, `e2e-chat-${rand()}`); // 서버 룸 메시지(브로드캐스트)
    await fakeVisibility(page, "hidden");
    await page.waitForTimeout(300);
    const tVisible = await fakeVisibility(page, "visible");
    await page.waitForTimeout(300);
    const tBlockEnd = await blockMainThread(page, 3000); // 1초 타이머 공백 약 3초
    await page.waitForTimeout(1500);
    const tFreeze = await fakeLifecycle(page, "freeze");
    await page.waitForTimeout(200);
    const tResume = await fakeLifecycle(page, "resume");
    await page.waitForTimeout(200);
    await fakeOnline(page, false);
    await page.waitForTimeout(200);
    const tOnline = await fakeOnline(page, true);
    await page.waitForTimeout(200);
    const tOffline = await fakeOnline(page, false);
    await page.waitForTimeout(200);
    const tHidden = await fakeVisibility(page, "hidden");
    await page.waitForTimeout(200);

    const { before } = await forceCloseRoomSocket(page, 4999, "e2e-forced");
    await expectBanner(page);
    const after = await pageNow(page);

    const [r] = await waitForRecords(page, 1);
    expectRecordShape(r);
    expect(r.userId).toBe(auth.user.id);
    expect(r.roomId).toBe(ROOMS.plaza);
    expect(r.closeCode).toBe(4999);
    expect(r.closeReason).toBe("e2e-forced");
    expectBetween(r.closedAt, before, after, "closedAt");
    expectBetween(r.joinedAt, gotoAt, joinedBy, "joinedAt");
    expect(r.visibility).toBe("hidden");
    expectBetween(r.lastHiddenAt, tHidden, tHidden + 1000, "lastHiddenAt");
    expectBetween(r.lastVisibleAt, tVisible, tVisible + 1000, "lastVisibleAt");
    expect(r.online).toBe(false);
    expectBetween(r.lastOfflineAt, tOffline, tOffline + 1000, "lastOfflineAt");
    expectBetween(r.lastOnlineAt, tOnline, tOnline + 1000, "lastOnlineAt");
    expectBetween(r.lastFreezeAt, tFreeze, tFreeze + 1000, "lastFreezeAt");
    expectBetween(r.lastResumeAt, tResume, tResume + 1000, "lastResumeAt");
    expectBetween(r.lastServerMessageAt, tChat, r.closedAt, "lastServerMessageAt");
    expect(r.maxTimerGapMs, "maxTimerGapMs ≥ 막은 시간").toBeGreaterThanOrEqual(2900);
    expectBetween(r.maxTimerGapEndAt, tBlockEnd - 5, tBlockEnd + 1500, "maxTimerGapEndAt");

    // 1건마다 1건 — 시간이 지나도 늘지 않는다
    await page.waitForTimeout(2000);
    expect(await readRecords(page)).toHaveLength(1);
  });

  test("FR-R-01 이 페이지에서 없던 이벤트의 시각은 null, 그 순간 visible·online", async ({ page, context }) => {
    await SentryInbox.install(context, "fail500");
    const { auth } = await enterRoom(page, "nulls");
    const { before } = await forceCloseRoomSocket(page, 4999);
    await expectBanner(page);

    const [r] = await waitForRecords(page, 1);
    expectRecordShape(r);
    expect(r.userId).toBe(auth.user.id);
    expect(r.closeReason).toBe("");
    expect(r.visibility).toBe("visible");
    expect(r.online).toBe(true);
    for (const k of ["lastHiddenAt", "lastVisibleAt", "lastOfflineAt", "lastOnlineAt", "lastFreezeAt", "lastResumeAt"] as const) {
      expect(r[k], `${k}: 이벤트가 없었으면 null`).toBeNull();
    }
    expect(r.closedAt).toBeGreaterThanOrEqual(before);
    expect(r.maxTimerGapMs).toBeGreaterThanOrEqual(0);
    if (r.maxTimerGapEndAt !== null) expect(r.maxTimerGapEndAt).toBeLessThanOrEqual(r.closedAt);
    if (r.lastServerMessageAt !== null) expect(r.lastServerMessageAt).toBeLessThanOrEqual(r.closedAt);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
test.describe("#56 스스로 나간 종료는 기록 없음 (FR-R-02)", () => {
  test("FR-R-02 나가기 버튼으로 나가면 기록 없음 (FR-R-07 배너 없음)", async ({ page, context }) => {
    const inbox = await SentryInbox.install(context, "fail500");
    await enterRoom(page, "leave-btn");
    await page.getByTitle("로비로 돌아가기").click();
    await expect(page).toHaveURL(/\/lobby$/);
    await expectNoRecordsFor(page);
    expect(inbox.disconnectEvents()).toHaveLength(0);

    // 대조군: 다시 들어가 예기치 않은 종료 → 1건
    await clickRoomCard(page);
    await forceCloseRoomSocket(page, 4999);
    await expectBanner(page);
    const [r] = await waitForRecords(page, 1);
    expect(r.roomId).toBe(ROOMS.plaza);
  });

  test("FR-R-02 방 전환으로 닫힌 연결은 기록 없음 (FR-R-07 배너 없음)", async ({ page, context }) => {
    const inbox = await SentryInbox.install(context, "fail500");
    await enterRoom(page, "switch");
    await page.locator("button").filter({ hasText: "방 전환" }).click({ force: true });
    await page.locator("button").filter({ hasText: "회의실" }).click();
    await expect(page).toHaveURL(ROOM_URL(ROOMS.meeting));
    await waitForOccupants(page, 1);
    await expectNoRecordsFor(page);
    await expect(page.getByText(BANNER_TEXT)).toHaveCount(0);
    expect(inbox.disconnectEvents()).toHaveLength(0);

    // 대조군: 전환한 방에서 예기치 않은 종료 → 1건(그 방 id)
    await forceCloseRoomSocket(page, 4999);
    await expectBanner(page);
    const [r] = await waitForRecords(page, 1);
    expect(r.roomId).toBe(ROOMS.meeting);
  });

  test("FR-R-02 룸 화면 언마운트(뒤로 가기로 로비 이동)는 기록 없음", async ({ page, context }) => {
    await SentryInbox.install(context, "fail500");
    const auth = await testLogin(e2eUser("unmount"));
    await installSocketHandle(page);
    await injectAuth(page, auth);
    await page.goto(`${BASE_URL}/lobby`);
    await clickRoomCard(page);
    await page.goBack();
    await expect(page).toHaveURL(/\/lobby$/);
    await expect.poll(() => roomSocketStates(page), { message: "룸 WebSocket이 닫힘" }).toContain(3);
    await expectNoRecordsFor(page);

    // 대조군
    await clickRoomCard(page);
    await forceCloseRoomSocket(page, 4999);
    await expectBanner(page);
    await waitForRecords(page, 1);
  });

  test("FR-R-02 입장 완료 전 취소는 기록 없음", async ({ page, context }) => {
    await SentryInbox.install(context, "fail500");
    const auth = await testLogin(e2eUser("cancel"));
    await installSocketHandle(page);
    await injectAuth(page, auth);
    await page.goto(`${BASE_URL}/lobby`);

    // 매치메이킹 응답을 붙잡아 입장이 끝나기 전에 화면을 떠난다 → 입장이 끝나면 앱이 바로 leave()
    let releaseMatchmake!: () => void;
    const gate = new Promise<void>((r) => (releaseMatchmake = r));
    let matchmakeSeen = false;
    await page.route(/\/matchmake\//, async (route) => {
      matchmakeSeen = true;
      await gate;
      await route.continue().catch(() => {});
    });
    await page.getByRole("button", { name: /광장/ }).first().click();
    await expect.poll(() => matchmakeSeen, { message: "매치메이킹 요청" }).toBe(true);
    await page.goBack();
    await expect(page).toHaveURL(/\/lobby$/);
    releaseMatchmake();
    await expect
      .poll(() => roomSocketStates(page), { message: "취소된 입장의 룸 WebSocket이 열렸다 닫힘", timeout: 15_000 })
      .toContain(3);
    await expectNoRecordsFor(page);

    // 대조군
    await page.unroute(/\/matchmake\//);
    await clickRoomCard(page);
    await forceCloseRoomSocket(page, 4999);
    await expectBanner(page);
    await waitForRecords(page, 1);
  });

  test("FR-R-02 새로고침·다른 사이트 이동으로 닫힌 연결은 기록 없음", async ({ page, context }) => {
    const inbox = await SentryInbox.install(context, "fail500");
    await enterRoom(page, "reload");

    await page.reload();
    await waitForOccupants(page, 1);
    await expectNoRecordsFor(page);

    await page.goto(`${API_URL}/health`); // 다른 출처(사이트)로 이동 → pagehide
    await page.goto(`${BASE_URL}/lobby`);
    await expectNoRecordsFor(page);
    expect(inbox.disconnectEvents()).toHaveLength(0);

    // 대조군
    await clickRoomCard(page);
    await forceCloseRoomSocket(page, 4999);
    await expectBanner(page);
    await waitForRecords(page, 1);
  });

  test("FR-R-02 페이지(탭) 닫기로 닫힌 연결은 기록 없음", async ({ page, context }) => {
    const inbox = await SentryInbox.install(context, "fail500");
    const { auth } = await enterRoom(page, "tab-close");
    await page.close({ runBeforeUnload: true });

    const pageB = await context.newPage();
    await installSocketHandle(pageB);
    await injectAuth(pageB, auth);
    await pageB.goto(`${BASE_URL}/lobby`);
    await expectNoRecordsFor(pageB);
    expect(inbox.disconnectEvents()).toHaveLength(0);

    // 대조군
    await clickRoomCard(pageB);
    await forceCloseRoomSocket(pageB, 4999);
    await expectBanner(pageB);
    await waitForRecords(pageB, 1);
  });

  test("FR-R-02 close code 4000이어도 클라이언트가 나가지 않았으면 기록", async ({ page, context }) => {
    await SentryInbox.install(context, "fail500");
    await enterRoom(page, "code4000");
    await forceCloseRoomSocket(page, 4000);
    await expectBanner(page);
    const [r] = await waitForRecords(page, 1);
    expect(r.closeCode).toBe(4000);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
test.describe("#56 Sentry 전송 (FR-R-03)", () => {
  test("FR-R-03 끊긴 페이지에서 shell Sentry 클라이언트로 바로 전송 — 이벤트 형태, 2xx 확인 뒤에만 삭제", async ({ page, context }) => {
    const inbox = await SentryInbox.install(context, "hold");
    const { auth } = await enterRoom(page, "send-now");
    await waitForSentryClient(page);
    await forceCloseRoomSocket(page, 4999, "e2e-forced");
    await expectBanner(page);

    const [ev] = await inbox.waitForDisconnectEvents(1);
    // 응답 전(2xx 미확인)에는 기록이 남아 있다
    const records = await readRecords(page);
    expect(records, "응답 전에는 기록이 남아 있다").toHaveLength(1);
    const r = records[0];
    expect(r.userId).toBe(auth.user.id);
    expectEventMatchesRecord(ev, r, "immediate");

    await inbox.releaseHeld(200);
    await waitForRecords(page, 0);
  });

  for (const [mode, label] of [
    ["fail500", "500"],
    ["abort", "네트워크 실패"],
  ] as const) {
    test(`FR-R-03 전송 응답이 ${label}이면 기록이 남는다`, async ({ page, context }) => {
      const inbox = await SentryInbox.install(context, mode);
      await enterRoom(page, `send-${mode}`);
      await waitForSentryClient(page);
      await forceCloseRoomSocket(page, 4999);
      await expectBanner(page);
      const [ev] = await inbox.waitForDisconnectEvents(1);
      await page.waitForTimeout(3000);
      const records = await readRecords(page);
      expect(records).toHaveLength(1);
      expect(records[0].id).toBe((ev.event_id ?? "").toLowerCase());
    });
  }

  test("FR-R-03 FR-R-07 Sentry 로드 실패(클라이언트 없음)면 보내지 않고 기록을 남기며 배너·룸은 그대로", async ({ page, context }) => {
    const inbox = await SentryInbox.install(context, "ok");
    const errors = collectPageErrors(page);
    let sentryChunkFailed = false;
    page.on("requestfailed", (req) => {
      if (/\/src\/sentry\.ts|\/assets\/sentry-/.test(req.url())) sentryChunkFailed = true;
    });
    await blockShellSentry(page);
    await enterRoom(page, "no-client");
    // shell이 SDK를 받으려다 실패할 때까지(늦어도 페이지 로드 15초 뒤)
    await expect.poll(() => sentryChunkFailed, { timeout: 25_000, message: "shell Sentry 청크 로드 실패" }).toBe(true);
    await sendChat(page, `e2e-chat-${rand()}`); // 룸 동작 그대로

    await forceCloseRoomSocket(page, 4999);
    await expectBanner(page);
    const [r] = await waitForRecords(page, 1);
    expect(r.closeCode).toBe(4999);
    await page.waitForTimeout(3000);
    expect(inbox.disconnectEvents(), "클라이언트가 없으면 보내지 않는다").toHaveLength(0);
    expect(await readRecords(page)).toHaveLength(1);
    expect(errors, "페이지 오류 없음").toEqual([]);
  });

  test("FR-R-03 기록마다 message가 다르고 fingerprint는 같다", async ({ page, context }) => {
    const inbox = await SentryInbox.install(context, "ok");
    await enterRoom(page, "two-msgs");
    await waitForSentryClient(page);
    await forceCloseRoomSocket(page, 4999);
    await expectBanner(page);
    await inbox.waitForDisconnectEvents(1);
    await waitForRecords(page, 0);

    // 배너의 새로고침 → 다시 입장 → 한 번 더 끊김
    await page.getByRole("button", { name: "새로고침" }).click();
    await waitForOccupants(page, 1);
    await waitForSentryClient(page);
    await forceCloseRoomSocket(page, 4999);
    await expectBanner(page);
    const events = await inbox.waitForDisconnectEvents(2);
    await waitForRecords(page, 0);

    const [a, b] = events;
    expect(a.event_id).not.toBe(b.event_id);
    expect(eventMessage(a)).not.toBe(eventMessage(b));
    for (const ev of [a, b]) {
      const m = eventMessage(ev).match(MESSAGE_RE);
      expect(m, `message 형식: ${eventMessage(ev)}`).not.toBeNull();
      expect(m![1]).toBe("4999");
      expect(m![2]).toBe((ev.event_id ?? "").toLowerCase().slice(0, 8));
      expect(ev.fingerprint).toEqual([SENTRY_FINGERPRINT]);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
test.describe("#56 보관과 재전송 (FR-R-04)", () => {
  test("FR-R-04 오프라인에 끊기면 기록이 남고 online 이벤트에 같은 event_id로 보낸다(deferred)", async ({ page, context }) => {
    const inbox = await SentryInbox.install(context, "abort"); // 오프라인 동안 전송은 실패
    await enterRoom(page, "offline");
    await waitForSentryClient(page);
    const tOffline = await fakeOnline(page, false);
    await forceCloseRoomSocket(page, 4999);
    await expectBanner(page);
    const [r] = await waitForRecords(page, 1);
    expect(r.online).toBe(false);
    expect(r.lastOfflineAt).toBeGreaterThanOrEqual(tOffline);
    await page.waitForTimeout(3000);
    expect(await readRecords(page), "오프라인 동안 기록이 남는다").toHaveLength(1);

    inbox.mode = "ok";
    const mark = inbox.envelopes.length;
    await fakeOnline(page, true);
    await expect
      .poll(() => inbox.envelopes.slice(mark).flatMap((e) => e.events).filter((e) => e.event_id === r.id).length, {
        message: "online 이벤트 뒤 전송",
        timeout: 15_000,
      })
      .toBeGreaterThanOrEqual(1);
    const ev = inbox.envelopes.slice(mark).flatMap((e) => e.events).find((e) => e.event_id === r.id)!;
    expectEventMatchesRecord(ev, r, "deferred");
    await waitForRecords(page, 0);
  });

  test("FR-R-04 전송 실패로 남은 기록은 다음에 룸 화면을 열 때 같은 event_id로 보낸다", async ({ page, context }) => {
    const inbox = await SentryInbox.install(context, "fail500");
    await enterRoom(page, "next-page");
    await waitForSentryClient(page);
    await forceCloseRoomSocket(page, 4999);
    await expectBanner(page);
    const [first] = await inbox.waitForDisconnectEvents(1);
    const [r] = await waitForRecords(page, 1);
    expect(first.event_id).toBe(r.id);

    inbox.mode = "ok";
    const mark = inbox.envelopes.length;
    await page.getByRole("button", { name: "새로고침" }).click();
    await waitForOccupants(page, 1);
    await expect
      .poll(() => inbox.envelopes.slice(mark).flatMap((e) => e.events).filter((e) => e.event_id === r.id).length, {
        message: "다음 룸 화면에서 전송",
        timeout: 40_000,
      })
      .toBeGreaterThanOrEqual(1);
    const ev = inbox.envelopes.slice(mark).flatMap((e) => e.events).find((e) => e.event_id === r.id)!;
    expectEventMatchesRecord(ev, r, "deferred");
    await waitForRecords(page, 0);
  });

  test("FR-R-04 바로 전송이 500으로 실패한 뒤 같은 페이지에서 다시 못 보내도 기록은 남고 다음 룸 화면에서 같은 event_id로 보낸다", async ({ page, context }) => {
    // 같은 페이지 재전송은 Sentry 기본 Dedupe(직전 이벤트와 message·fingerprint가 같으면 버림)에 막힐 수 있다.
    // 그래도 기록은 2xx 확인 전까지 지워지지 않고, 다음 룸 화면에서 보내져야 한다.
    const inbox = await SentryInbox.install(context, "fail500");
    await enterRoom(page, "dedupe");
    await waitForSentryClient(page);
    await forceCloseRoomSocket(page, 4999);
    await expectBanner(page);
    const [first] = await inbox.waitForDisconnectEvents(1);
    const [r] = await waitForRecords(page, 1);
    expect(first.event_id).toBe(r.id);

    inbox.mode = "ok";
    await dispatchOnline(page);
    await page.waitForTimeout(3000);
    const sentSamePage = inbox.eventsWithId(r.id).length > 1;
    if (!sentSamePage) {
      expect(await readRecords(page), "같은 페이지에서 못 보냈으면 기록이 남는다").toHaveLength(1);
      const mark = inbox.envelopes.length;
      await page.getByRole("button", { name: "새로고침" }).click();
      await waitForOccupants(page, 1);
      await expect
        .poll(() => inbox.envelopes.slice(mark).flatMap((e) => e.events).filter((e) => e.event_id === r.id).length, {
          message: "다음 룸 화면에서 전송",
          timeout: 40_000,
        })
        .toBeGreaterThanOrEqual(1);
    }
    await waitForRecords(page, 0);
    for (const ev of inbox.eventsWithId(r.id)) expect(ev.event_id).toBe(r.id);
  });

  test("FR-R-04 로비만 열면 보내지 않고, 룸 화면을 열면 보낸다", async ({ page, context }) => {
    test.setTimeout(120_000);
    const inbox = await SentryInbox.install(context, "ok");
    const auth = await testLogin(e2eUser("lobby-only"));
    const pending = makeRecord({ userId: auth.user.id, roomId: ROOMS.plaza, closedAt: Date.now() - 60_000 });
    await seedStorage(page, [pending]);
    await installSocketHandle(page);
    await injectAuth(page, auth);

    await page.goto(`${BASE_URL}/lobby`);
    await waitForSentryClient(page);
    await page.waitForTimeout(5000);
    expect(inbox.eventsWithId(pending.id), "로비에서는 보내지 않는다").toHaveLength(0);
    expect((await readRecords(page)).map((r) => r.id)).toEqual([pending.id]);

    await clickRoomCard(page);
    const ev = await inbox.waitForEventId(pending.id, 30_000);
    expectEventMatchesRecord(ev, pending, "deferred");
    await waitForRecords(page, 0);
  });

  test("FR-R-04 Sentry 클라이언트가 늦게 생기면 룸 화면을 연 뒤 60초 안에 보낸다", async ({ page, context }) => {
    test.setTimeout(150_000);
    const inbox = await SentryInbox.install(context, "ok");
    const auth = await testLogin(e2eUser("late-client"));
    const pending = makeRecord({ userId: auth.user.id, roomId: ROOMS.plaza, closedAt: Date.now() - 120_000 });
    await seedStorage(page, [pending]);
    const releaseSentry = await holdShellSentry(page);
    await installSocketHandle(page);
    await injectAuth(page, auth);

    const openedAt = Date.now();
    await page.goto(ROOM_URL(ROOMS.plaza));
    await waitForOccupants(page, 1);
    await page.waitForTimeout(20_000);
    expect(inbox.eventsWithId(pending.id), "클라이언트가 없는 동안은 보내지 않는다").toHaveLength(0);

    releaseSentry(); // 룸 화면을 연 지 20초 남짓 뒤 클라이언트 생성
    await waitForSentryClient(page);
    const deadline = openedAt + 60_000 + 5_000;
    await inbox.waitForEventId(pending.id, Math.max(1000, deadline - Date.now()));
    await waitForRecords(page, 0);
  });

  test("FR-R-04 한 페이지에서 전송 중인 기록은 다시 보내지 않고, 전송 확인 뒤에는 다시 보내지 않는다", async ({ page, context }) => {
    const inbox = await SentryInbox.install(context, "hold");
    const auth = await testLogin(e2eUser("no-dup"));
    const pending = makeRecord({ userId: auth.user.id, roomId: ROOMS.plaza, closedAt: Date.now() - 60_000 });
    await seedStorage(page, [pending]);
    await installSocketHandle(page);
    await injectAuth(page, auth);
    await page.goto(ROOM_URL(ROOMS.plaza));
    await waitForOccupants(page, 1);
    await waitForSentryClient(page);
    await inbox.waitForEventId(pending.id, 30_000); // 응답을 붙잡아 전송 중으로 둔다

    for (let i = 0; i < 3; i++) {
      await dispatchOnline(page);
      await page.waitForTimeout(300);
    }
    await page.waitForTimeout(3000);
    expect(inbox.eventsWithId(pending.id), "전송 중에는 다시 보내지 않는다").toHaveLength(1);

    inbox.mode = "ok";
    await inbox.releaseHeld(200);
    await waitForRecords(page, 0);
    for (let i = 0; i < 2; i++) {
      await dispatchOnline(page);
      await page.waitForTimeout(300);
    }
    await page.waitForTimeout(3000);
    expect(inbox.eventsWithId(pending.id), "전송 확인 뒤에는 다시 보내지 않는다").toHaveLength(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
test.describe("#56 보관 상한·만료·손상 (FR-R-05)", () => {
  test("FR-R-05 최대 20건 — 넘으면 가장 오래된 기록부터 버린다", async ({ page }) => {
    await blockShellSentry(page); // 보내지 않게 해 저장소만 본다
    const auth = await testLogin(e2eUser("cap"));
    const now = Date.now();
    const seeded = Array.from({ length: 20 }, (_, i) =>
      makeRecord({ userId: auth.user.id, roomId: ROOMS.plaza, closedAt: now - (20 - i) * 60_000 }),
    );
    await seedStorage(page, seeded);
    await installSocketHandle(page);
    await injectAuth(page, auth);
    await page.goto(ROOM_URL(ROOMS.plaza));
    await waitForOccupants(page, 1);

    await forceCloseRoomSocket(page, 4999);
    await expectBanner(page);
    await expect.poll(async () => (await readRecords(page)).at(-1)?.closeCode, { message: "새 기록이 맨 뒤" }).toBe(4999);
    const records = await readRecords(page);
    expect(records).toHaveLength(20);
    expect(records.slice(0, 19).map((r) => r.id), "가장 오래된 1건만 빠진다").toEqual(seeded.slice(1).map((r) => r.id));
  });

  test("FR-R-05 7일 지난 기록은 보내지 않고 지운다", async ({ page, context }) => {
    const inbox = await SentryInbox.install(context, "ok");
    const auth = await testLogin(e2eUser("expire"));
    const now = Date.now();
    const old = makeRecord({ userId: auth.user.id, roomId: ROOMS.plaza, closedAt: now - 8 * DAY_MS });
    const recent = makeRecord({ userId: auth.user.id, roomId: ROOMS.plaza, closedAt: now - 1 * DAY_MS });
    await seedStorage(page, [old, recent]);
    await installSocketHandle(page);
    await injectAuth(page, auth);
    await page.goto(ROOM_URL(ROOMS.plaza));
    await waitForOccupants(page, 1);
    await waitForSentryClient(page);

    const ev = await inbox.waitForEventId(recent.id, 30_000);
    expectEventMatchesRecord(ev, recent, "deferred");
    await waitForRecords(page, 0);
    await page.waitForTimeout(3000);
    expect(inbox.eventsWithId(old.id), "7일 지난 기록은 보내지 않는다").toHaveLength(0);
  });

  const broken: { label: string; build: (userId: string) => { raw: string; valid?: DisconnectRecord; bad: string[] } }[] = [
    { label: "JSON 아님", build: () => ({ raw: "{not json", bad: [] }) },
    {
      label: "배열 아님",
      build: (userId) => {
        const one = makeRecord({ userId, roomId: ROOMS.plaza, closedAt: Date.now() - 60_000 });
        return { raw: JSON.stringify(one), bad: [one.id] };
      },
    },
    {
      label: "일부 항목이 깨진 배열",
      build: (userId) => {
        const closedAt = Date.now() - 60_000;
        const valid = makeRecord({ userId, roomId: ROOMS.plaza, closedAt });
        const missing = makeRecord({ userId, roomId: ROOMS.plaza, closedAt }) as Partial<DisconnectRecord>;
        delete missing.roomId;
        const wrongV = { ...makeRecord({ userId, roomId: ROOMS.plaza, closedAt }), v: 2 };
        return { raw: JSON.stringify([missing, "garbage", null, 42, wrongV, valid]), valid, bad: [missing.id!, wrongV.id] };
      },
    },
  ];
  for (const { label, build } of broken) {
    test(`FR-R-05 깨진 저장값(${label})은 오류 없이 버리고 계속한다`, async ({ page, context }) => {
      const inbox = await SentryInbox.install(context, "ok");
      const errors = collectPageErrors(page);
      const auth = await testLogin(e2eUser(`broken-${rand()}`));
      const { raw, valid, bad } = build(auth.user.id);
      await seedStorage(page, raw);
      await installSocketHandle(page);
      await injectAuth(page, auth);
      await page.goto(ROOM_URL(ROOMS.plaza));
      await waitForOccupants(page, 1);
      await waitForSentryClient(page);
      if (valid) await inbox.waitForEventId(valid.id, 30_000);

      // 계속 동작: 새 끊김이 기록되고 전송·삭제된다
      await forceCloseRoomSocket(page, 4999);
      await expectBanner(page);
      await expect.poll(() => inbox.disconnectEvents().filter((e) => e.tags?.ws_delivery === "immediate").length).toBe(1);
      await expect
        .poll(async () => (await readRawRecords(page)) ?? "(없음)", { message: "깨진 값이 남지 않는다(빈 배열이나 키 없음)" })
        .toMatch(/^(\[\]|\(없음\))$/);
      expect(await readRecords(page)).toEqual([]);
      for (const id of bad) expect(inbox.eventsWithId(id), `깨진 항목 ${id}는 보내지 않는다`).toHaveLength(0);
      expect(errors, "페이지 오류 없음").toEqual([]);
    });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
test.describe("#56 개인정보 (FR-R-06)", () => {
  test("FR-R-06 기록과 이벤트에 이메일·이름·토큰·채팅·sessionId가 없고 전역 사용자 설정이 없다", async ({ page, context }) => {
    const inbox = await SentryInbox.install(context, "hold");
    const { auth } = await enterRoom(page, "privacy");
    const chat = `e2e-secret-chat-${rand()}`;
    await sendChat(page, chat);
    await waitForSentryClient(page);
    const { sessionId } = await forceCloseRoomSocket(page, 4999);
    await expectBanner(page);
    const [ev] = await inbox.waitForDisconnectEvents(1);
    const rawRecords = (await readRawRecords(page)) ?? "";
    expect(rawRecords).not.toBe("");

    const eventJson = JSON.stringify(ev);
    const secrets: [string, string][] = [
      ["이메일", auth.user.email],
      ["이름", auth.user.name],
      ["토큰", auth.token],
      ["채팅", chat],
    ];
    for (const [label, value] of secrets) {
      expect(rawRecords.includes(value), `기록에 ${label} 없음`).toBe(false);
      expect(eventJson.includes(value), `Sentry 이벤트에 ${label} 없음`).toBe(false);
    }
    // Colyseus sessionId는 계측이 넣는 곳(기록·context·tags·user·message)에 없다
    expect(sessionId).toBeTruthy();
    const instrumented = JSON.stringify([ev.contexts?.ws_disconnect, ev.tags, ev.user, eventMessage(ev)]);
    expect(rawRecords.includes(sessionId!), "기록에 sessionId 없음").toBe(false);
    expect(instrumented.includes(sessionId!), "이벤트(계측 필드)에 sessionId 없음").toBe(false);

    // 사용자 식별자는 내부 UUID 하나
    expect(ev.user?.id).toBe(auth.user.id);
    for (const k of ["email", "username", "name"]) expect(ev.user?.[k], `user.${k} 없음`).toBeUndefined();

    // 전역 사용자 설정 없음: 끊김 뒤 다른 이벤트에는 사용자 정보가 붙지 않는다
    const probe = `e2e-probe-after-disconnect-${rand()}`;
    await captureProbeMessage(page, probe);
    await expect.poll(() => inbox.allEvents().filter((e) => eventMessage(e) === probe).length).toBe(1);
    const probeEv = inbox.allEvents().find((e) => eventMessage(e) === probe)!;
    expect(probeEv.user?.id, "다른 이벤트에 user.id가 붙지 않는다(setUser 없음)").toBeUndefined();

    // 끊김 이벤트에서만 breadcrumb을 뺀다 — 다른 이벤트의 breadcrumb은 그대로(계측이 전역 처리를 바꾸지 않는다)
    const crumbs = (e: SentryEvent) => (Array.isArray(e.breadcrumbs) ? e.breadcrumbs.length : 0);
    expect(crumbs(ev), "끊김 이벤트에는 breadcrumb이 없다").toBe(0);
    expect(crumbs(probeEv), "다른 이벤트의 breadcrumb은 그대로 남는다").toBeGreaterThan(0);
    await inbox.releaseHeld(200);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
test.describe("#56 기존 동작 유지 (FR-R-07)", () => {
  test("FR-R-07 예기치 않은 종료에 배너가 뜨고 새로고침 버튼으로 다시 들어간다", async ({ page, context }) => {
    await SentryInbox.install(context, "fail500");
    await enterRoom(page, "banner");
    await expect(page.getByText(BANNER_TEXT)).toHaveCount(0);
    await forceCloseRoomSocket(page, 4999);
    await expectBanner(page);
    await page.getByRole("button", { name: "새로고침" }).click();
    await waitForOccupants(page, 1);
    await expect(page.getByText(BANNER_TEXT)).toHaveCount(0);
  });

  test("FR-R-07 localStorage 사용 불가·용량 초과여도 룸과 배너는 그대로", async ({ page, context }) => {
    await SentryInbox.install(context, "ok");
    const errors = collectPageErrors(page);
    // 기록 키만 막는다(로그인 정보는 같은 localStorage를 쓰므로 전부 막을 수는 없다)
    await page.addInitScript((key) => {
      const proto = Storage.prototype;
      const { getItem, setItem, removeItem } = proto;
      proto.getItem = function (k: string) {
        if (k === key) throw new DOMException("e2e: storage denied", "SecurityError");
        return getItem.call(this, k);
      };
      proto.setItem = function (k: string, v: string) {
        if (k === key) throw new DOMException("e2e: quota exceeded", "QuotaExceededError");
        return setItem.call(this, k, v);
      };
      proto.removeItem = function (k: string) {
        if (k === key) throw new DOMException("e2e: storage denied", "SecurityError");
        return removeItem.call(this, k);
      };
    }, "ws-disconnect-records");
    await enterRoom(page, "no-storage");
    await waitForSentryClient(page);
    await sendChat(page, `e2e-chat-${rand()}`);
    await forceCloseRoomSocket(page, 4999);
    await expectBanner(page);
    await page.waitForTimeout(3000);
    expect(errors, "계측이 예외를 밖으로 던지지 않는다").toEqual([]);
  });
});
