/**
 * #56 연결 끊김 기록(FR-R-01~07) 인수 테스트 공용 도구 — 로컬 스택 전용
 *
 * 블랙박스로 본다: 앱 내부 모듈을 부르지 않고 브라우저에서 보이는 것만 확인한다.
 * - localStorage `ws-disconnect-records` (기록 저장소, docs/requirements.md §15-1 FR-R-01)
 * - 가로챈 Sentry envelope (가짜 로컬 DSN으로 가는 요청을 context.route로 받아 응답을 정한다)
 * - 배너 DOM "서버 연결이 끊어졌습니다."
 *
 * 연결 끊기: `page.routeWebSocket`은 colyseus.js 연결을 깨뜨린다(fixtures.ts 3) 주석).
 * 대신 페이지 스크립트보다 먼저(addInitScript) `window.WebSocket`을 같은 동작의 하위 클래스로 바꿔
 * 생성된 실제 WebSocket 인스턴스를 모아 두고, 원하는 때 그 인스턴스를 `close(code, reason)`으로 닫는다.
 * 브라우저 API 제약으로 code는 1000 또는 3000~4999만 된다(1006은 만들 수 없다 → 4999를 일반 끊김으로 쓴다).
 * 클라이언트가 `room.leave()`를 부르지 않고 닫히므로 앱 입장에서는 예기치 않은 종료다.
 *
 * 오프라인: `context.setOffline(true)` 상태에서는 WebSocket 닫기 핸드셰이크가 끝나지 않아 close 이벤트가
 * 오지 않는다(2026-12-19 확인). 그래서 `navigator.onLine`을 덮어쓰고 `offline`·`online` 이벤트를 직접 보낸다
 * (docs/requirements.md §15-1 "탭 상태" 재현 방법과 같은 방식). 그동안 envelope는 abort로 실패시킨다.
 *
 * Sentry: shell은 `VITE_SENTRY_DSN`이 있을 때만 클라이언트를 만든다(apps/shell/src/sentry.ts).
 * 이 테스트들은 dev 서버를 프로세스 환경변수 `VITE_SENTRY_DSN=http://e2epublickey@localhost:59999/1`
 * (가짜·로컬)로 띄운 상태를 전제로 한다. 호스트가 localhost라 네트워크 가드(fixtures.ts)를 약하게 만들 필요가 없고,
 * 가드보다 먼저 이 파일의 route가 받아 응답하므로 59999 포트로 실제 요청이 나가지도 않는다.
 */
import { randomBytes } from "node:crypto";
import { expect, type BrowserContext, type Page, type Route } from "@playwright/test";
import { API_URL, BASE_URL, type AuthData } from "./fixtures";

export const RECORDS_KEY = "ws-disconnect-records";
export const BANNER_TEXT = "서버 연결이 끊어졌습니다.";
export const SENTRY_FINGERPRINT = "room-ws-disconnect";
export const DAY_MS = 24 * 60 * 60 * 1000;

const API_HOST = new URL(API_URL).host; // localhost:2567
const BASE_ORIGIN = new URL(BASE_URL).origin;

// ─── 기록 형식 (docs/requirements.md §15-1 FR-R-01 표) ───

export interface DisconnectRecord {
  id: string;
  v: 1;
  userId: string;
  roomId: string;
  closeCode: number;
  closeReason: string;
  closedAt: number;
  joinedAt: number;
  visibility: "visible" | "hidden";
  lastHiddenAt: number | null;
  lastVisibleAt: number | null;
  online: boolean;
  lastOfflineAt: number | null;
  lastOnlineAt: number | null;
  lastFreezeAt: number | null;
  lastResumeAt: number | null;
  lastServerMessageAt: number | null;
  maxTimerGapMs: number;
  maxTimerGapEndAt: number | null;
}

export const RECORD_FIELDS: (keyof DisconnectRecord)[] = [
  "id",
  "v",
  "userId",
  "roomId",
  "closeCode",
  "closeReason",
  "closedAt",
  "joinedAt",
  "visibility",
  "lastHiddenAt",
  "lastVisibleAt",
  "online",
  "lastOfflineAt",
  "lastOnlineAt",
  "lastFreezeAt",
  "lastResumeAt",
  "lastServerMessageAt",
  "maxTimerGapMs",
  "maxTimerGapEndAt",
];

export function newRecordId(): string {
  return randomBytes(16).toString("hex");
}

/** 앞선 페이지에서 남았다고 가정하는 올바른 기록 (localStorage에 미리 넣는 용도) */
export function makeRecord(p: { userId: string; roomId: string; closedAt: number } & Partial<DisconnectRecord>): DisconnectRecord {
  const { closedAt } = p;
  return {
    id: newRecordId(),
    v: 1,
    closeCode: 1006,
    closeReason: "",
    joinedAt: closedAt - 30 * 60_000,
    visibility: "hidden",
    lastHiddenAt: closedAt - 5 * 60_000,
    lastVisibleAt: closedAt - 30 * 60_000,
    online: true,
    lastOfflineAt: null,
    lastOnlineAt: null,
    lastFreezeAt: closedAt - 4 * 60_000,
    lastResumeAt: closedAt - 50,
    lastServerMessageAt: closedAt - 4 * 60_000,
    maxTimerGapMs: 61_000,
    maxTimerGapEndAt: closedAt - 50,
    ...p,
  };
}

/** 기록 하나가 FR-R-01 형식(필드·타입)을 모두 갖췄는지 */
export function expectRecordShape(r: DisconnectRecord) {
  const numOrNull = (v: unknown) => v === null || typeof v === "number";
  expect(Object.keys(r).sort(), "기록 필드").toEqual(expect.arrayContaining([...RECORD_FIELDS].sort()));
  expect(r.id).toMatch(/^[0-9a-f]{32}$/);
  expect(r.v).toBe(1);
  expect(typeof r.userId).toBe("string");
  expect(typeof r.roomId).toBe("string");
  expect(typeof r.closeCode).toBe("number");
  expect(typeof r.closeReason).toBe("string");
  expect(r.closeReason.length).toBeLessThanOrEqual(200);
  expect(typeof r.closedAt).toBe("number");
  expect(typeof r.joinedAt).toBe("number");
  expect(["visible", "hidden"]).toContain(r.visibility);
  expect(typeof r.online).toBe("boolean");
  expect(typeof r.maxTimerGapMs).toBe("number");
  for (const k of [
    "lastHiddenAt",
    "lastVisibleAt",
    "lastOfflineAt",
    "lastOnlineAt",
    "lastFreezeAt",
    "lastResumeAt",
    "lastServerMessageAt",
    "maxTimerGapEndAt",
  ] as const) {
    expect(numOrNull(r[k]), `${k}는 number 또는 null`).toBe(true);
  }
}

// ─── 브라우저 준비 ───

/**
 * 페이지 스크립트보다 먼저 실행: WebSocket을 하위 클래스로 바꿔 인스턴스를 `window.__e2eWs`에 모은다.
 * 동작은 그대로다(생성자 인자를 그대로 넘기고, 실패하면 원래처럼 예외가 난다 — colyseus.js의 브라우저 폴백 유지).
 */
export async function installSocketHandle(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __e2eWs?: WebSocket[]; WebSocket: typeof WebSocket };
    if (w.__e2eWs) return;
    const Native = w.WebSocket;
    const sockets: WebSocket[] = [];
    w.__e2eWs = sockets;
    class TrackedWebSocket extends Native {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        sockets.push(this);
      }
    }
    w.WebSocket = TrackedWebSocket;
  });
}

/**
 * localStorage에 값을 넣어 둔다(첫 로드 전에 한 번만. 같은 탭의 새로고침에서는 다시 넣지 않는다).
 * raw는 저장할 문자열 그대로(깨진 값 시험용). 배열은 JSON으로 넣는다.
 */
export async function seedStorage(page: Page, value: string | unknown[]) {
  const raw = typeof value === "string" ? value : JSON.stringify(value);
  await page.addInitScript(
    ({ key, raw, origin }) => {
      if (location.origin !== origin) return;
      const flag = `__e2e_seeded_${key}`;
      if (sessionStorage.getItem(flag)) return;
      sessionStorage.setItem(flag, "1");
      localStorage.setItem(key, raw);
    },
    { key: RECORDS_KEY, raw, origin: BASE_ORIGIN },
  );
}

/** 저장된 기록(배열). 없으면 []. 배열이 아닌 값이면 그대로 돌려준다(테스트가 실패로 보게) */
export async function readRecords(page: Page): Promise<DisconnectRecord[]> {
  const raw = await page.evaluate((key) => localStorage.getItem(key), RECORDS_KEY);
  if (raw === null) return [];
  return JSON.parse(raw) as DisconnectRecord[];
}

export async function readRawRecords(page: Page): Promise<string | null> {
  return page.evaluate((key) => localStorage.getItem(key), RECORDS_KEY);
}

/** 기록이 n건이 될 때까지 기다린 뒤 돌려준다 */
export async function waitForRecords(page: Page, n: number, timeout = 10_000): Promise<DisconnectRecord[]> {
  await expect
    .poll(async () => (await readRecords(page)).length, { timeout, message: `localStorage ${RECORDS_KEY} ${n}건` })
    .toBe(n);
  return readRecords(page);
}

/** 기록이 생기지 않아야 하는 경우: 잠시 기다린 뒤에도 비어 있는지 */
export async function expectNoRecordsFor(page: Page, ms = 2500) {
  await page.waitForTimeout(ms);
  expect(await readRecords(page), `localStorage ${RECORDS_KEY}에 기록이 없어야 한다`).toEqual([]);
}

/** 현재 열린 룸(Colyseus) WebSocket을 클라이언트 쪽에서 닫는다. 앱은 leave()를 부르지 않았다 */
export async function forceCloseRoomSocket(page: Page, code: number, reason = "") {
  return page.evaluate(
    ({ apiHost, code, reason }) => {
      const list = (window as unknown as { __e2eWs?: WebSocket[] }).__e2eWs ?? [];
      const s = [...list].reverse().find((x) => new URL(x.url).host === apiHost && x.readyState === WebSocket.OPEN);
      if (!s) throw new Error(`열린 룸 WebSocket(${apiHost})이 없다 — installSocketHandle()을 goto 전에 불렀는지 확인`);
      const before = Date.now();
      s.close(code, reason);
      return { before, sessionId: new URL(s.url).searchParams.get("sessionId") };
    },
    { apiHost: API_HOST, code, reason },
  );
}

/** 룸 WebSocket이 하나라도 만들어졌다가 닫혔는지 (입장 취소 확인용) */
export async function roomSocketStates(page: Page): Promise<number[]> {
  return page.evaluate((apiHost) => {
    const list = (window as unknown as { __e2eWs?: WebSocket[] }).__e2eWs ?? [];
    return list.filter((x) => new URL(x.url).host === apiHost).map((x) => x.readyState);
  }, API_HOST);
}

export const pageNow = (page: Page) => page.evaluate(() => Date.now());

/** document.visibilityState를 덮어쓰고 visibilitychange를 보낸다. 보내기 직전 시각을 돌려준다 */
export async function fakeVisibility(page: Page, state: "visible" | "hidden") {
  return page.evaluate((state) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => state === "hidden" });
    const t = Date.now();
    document.dispatchEvent(new Event("visibilitychange"));
    return t;
  }, state);
}

/** navigator.onLine을 덮어쓰고 window에 offline/online 이벤트를 보낸다. 보내기 직전 시각 */
export async function fakeOnline(page: Page, online: boolean) {
  return page.evaluate((online) => {
    Object.defineProperty(Navigator.prototype, "onLine", { configurable: true, get: () => online });
    const t = Date.now();
    window.dispatchEvent(new Event(online ? "online" : "offline"));
    return t;
  }, online);
}

/** onLine 값은 그대로 두고 online 이벤트만 한 번 더 보낸다 */
export async function dispatchOnline(page: Page) {
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
}

/** Page Lifecycle freeze/resume(document 이벤트)를 보낸다. 보내기 직전 시각 */
export async function fakeLifecycle(page: Page, type: "freeze" | "resume") {
  return page.evaluate((type) => {
    const t = Date.now();
    document.dispatchEvent(new Event(type));
    return t;
  }, type);
}

/** 메인 스레드를 ms 동안 막는다(1초 타이머 공백 만들기). 끝난 시각 */
export async function blockMainThread(page: Page, ms: number) {
  return page.evaluate((ms) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      /* busy wait */
    }
    return Date.now();
  }, ms);
}

/** 채팅 보내기 → 서버 브로드캐스트(룸 메시지)로 자기 화면에 보일 때까지. 보내기 직전 시각 */
export async function sendChat(page: Page, text: string) {
  const box = page.getByPlaceholder("메시지 입력...");
  await box.fill(text);
  const t = await pageNow(page);
  await box.press("Enter");
  await expect(page.getByText(text, { exact: true }).first()).toBeVisible({ timeout: 10_000 });
  return t;
}

export async function expectBanner(page: Page) {
  await expect(page.getByText(BANNER_TEXT), "연결 끊김 배너").toBeVisible({ timeout: 10_000 });
}

// ─── shell Sentry SDK 청크 ───

/** shell이 Sentry SDK를 받는 청크 (dev: /src/sentry.ts, 빌드: /assets/sentry-*.js) */
const SHELL_SENTRY_CHUNK = /\/src\/sentry\.ts(\?|$)|\/assets\/sentry-[^/]*\.js(\?|$)/;

/** shell Sentry 청크 로드를 실패시킨다 → Sentry 클라이언트 없음 = "Sentry 로드 실패" */
export async function blockShellSentry(page: Page) {
  await page.route(SHELL_SENTRY_CHUNK, (route) => route.abort("failed"));
}

/** shell Sentry 청크를 붙잡아 둔다. 돌려준 함수를 부르면 그때 받는다(클라이언트가 늦게 생기는 경우) */
export async function holdShellSentry(page: Page): Promise<() => void> {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  await page.route(SHELL_SENTRY_CHUNK, async (route) => {
    await gate;
    await route.continue().catch(() => {});
  });
  return release;
}

/** blockShellSentry로 생기는 페이지 오류(동적 import 실패)는 계측과 무관하므로 뺀다 */
const IGNORED_PAGE_ERRORS = [/Failed to fetch dynamically imported module: .*(\/src\/sentry\.ts|\/assets\/sentry-)/];

export function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (e) => {
    if (!IGNORED_PAGE_ERRORS.some((re) => re.test(e.message))) errors.push(e.message);
  });
  return errors;
}

/**
 * shell이 초기화한 Sentry 클라이언트가 생길 때까지 기다린다(전송 시험의 전제).
 * SDK 전역 저장소(`window.__SENTRY__[버전]`)의 현재 scope에서 `getClient()`로 본다.
 */
export async function waitForSentryClient(page: Page, timeout = 30_000) {
  try {
    await page.waitForFunction(
      () => {
        const c = (window as unknown as { __SENTRY__?: Record<string, any> }).__SENTRY__;
        return !!c?.[c?.version]?.defaultCurrentScope?.getClient?.();
      },
      null,
      { timeout },
    );
  } catch {
    throw new Error(
      "[전제 실패] shell Sentry 클라이언트가 생기지 않았다. dev 서버(shell)를 가짜 로컬 DSN으로 띄워야 한다:\n" +
        "  VITE_SENTRY_DSN=http://e2epublickey@localhost:59999/1 pnpm dev\n" +
        "(.env 파일은 고치지 않는다. 프로세스 환경변수가 .env보다 우선한다)",
    );
  }
  const host = await page.evaluate(() => {
    const c = (window as unknown as { __SENTRY__?: Record<string, any> }).__SENTRY__!;
    return c[c.version].defaultCurrentScope.getClient().getDsn()?.host as string | undefined;
  });
  if (!host || !["localhost", "127.0.0.1"].includes(host)) {
    throw new Error(`[전제 실패] Sentry DSN 호스트가 로컬이 아니다(${host}). 가짜 로컬 DSN으로 dev 서버를 띄운다.`);
  }
}

/** 테스트 전용: shell 클라이언트로 임의 메시지 이벤트를 하나 보낸다(전역 사용자 설정 확인용) */
export async function captureProbeMessage(page: Page, message: string) {
  await page.evaluate((message) => {
    const c = (window as unknown as { __SENTRY__?: Record<string, any> }).__SENTRY__!;
    c[c.version].defaultCurrentScope.getClient().captureMessage(message);
  }, message);
}

// ─── 가로챈 Sentry envelope ───

export interface SentryEvent {
  event_id?: string;
  message?: string | { formatted?: string; message?: string };
  logentry?: { formatted?: string; message?: string };
  level?: string;
  fingerprint?: string[];
  timestamp?: number;
  user?: Record<string, unknown>;
  tags?: Record<string, unknown>;
  contexts?: Record<string, Record<string, unknown>>;
  [k: string]: unknown;
}

export interface CapturedEnvelope {
  raw: string;
  events: SentryEvent[];
  at: number;
}

export type InboxMode = "ok" | "fail500" | "abort" | "hold";

/** envelope 요청: localhost의 `/api/<project>/envelope/` (가짜 DSN) */
const isEnvelopeUrl = (u: URL) => ["localhost", "127.0.0.1"].includes(u.hostname) && /^\/api\/\d+\/envelope\/?$/.test(u.pathname);

export function eventMessage(ev: SentryEvent): string {
  if (typeof ev.message === "string") return ev.message;
  return ev.message?.formatted ?? ev.message?.message ?? ev.logentry?.formatted ?? ev.logentry?.message ?? "";
}

/** 연결 끊김 이벤트로 볼 만한 것(형식이 틀려도 "보냈다"는 사실은 잡도록 넓게 본다) */
export function isDisconnectEvent(ev: SentryEvent): boolean {
  return (
    (ev.fingerprint ?? []).includes(SENTRY_FINGERPRINT) ||
    /ws disconnect/i.test(eventMessage(ev)) ||
    !!ev.contexts?.ws_disconnect
  );
}

function parseEnvelope(raw: string): SentryEvent[] {
  const lines = raw.split("\n").filter((l) => l.trim() !== "");
  const events: SentryEvent[] = [];
  // [envelope header, item header, payload, item header, payload, ...]
  for (let i = 1; i + 1 < lines.length; i += 2) {
    try {
      const header = JSON.parse(lines[i]) as { type?: string };
      if (header.type === "event") events.push(JSON.parse(lines[i + 1]) as SentryEvent);
    } catch {
      /* 첨부 등 JSON이 아닌 항목은 무시 */
    }
  }
  return events;
}

/**
 * Sentry envelope를 받는 가짜 수신함. context 단위라 새로고침·새 탭에도 이어진다.
 * mode: ok(200) / fail500 / abort(네트워크 실패) / hold(응답을 붙잡아 둠 → releaseHeld로 200 또는 지정 상태)
 */
export class SentryInbox {
  readonly envelopes: CapturedEnvelope[] = [];
  mode: InboxMode;
  private held: Route[] = [];

  private constructor(mode: InboxMode) {
    this.mode = mode;
  }

  static async install(context: BrowserContext, mode: InboxMode = "ok"): Promise<SentryInbox> {
    const inbox = new SentryInbox(mode);
    await context.route(
      (u) => isEnvelopeUrl(u),
      async (route) => {
        const raw = route.request().postData() ?? "";
        inbox.envelopes.push({ raw, events: parseEnvelope(raw), at: Date.now() });
        const mode = inbox.mode;
        if (mode === "ok") await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
        else if (mode === "fail500") await route.fulfill({ status: 500, contentType: "text/plain", body: "e2e" });
        else if (mode === "abort") await route.abort("internetdisconnected");
        // hold: 응답하지 않고 둔다(요청은 멈춘 상태). releaseHeld()가 나중에 응답한다
        else inbox.held.push(route);
      },
    );
    return inbox;
  }

  /** hold로 붙잡은 요청에 응답한다 */
  async releaseHeld(status = 200) {
    const held = this.held.splice(0);
    for (const route of held) {
      await route.fulfill({ status, contentType: "application/json", body: "{}" }).catch(() => {});
    }
  }

  get heldCount() {
    return this.held.length;
  }

  allEvents(): SentryEvent[] {
    return this.envelopes.flatMap((e) => e.events);
  }

  disconnectEvents(): SentryEvent[] {
    return this.allEvents().filter(isDisconnectEvent);
  }

  eventsWithId(id: string): SentryEvent[] {
    return this.disconnectEvents().filter((e) => (e.event_id ?? "").toLowerCase() === id.toLowerCase());
  }

  /** 연결 끊김 이벤트가 n건 이상 올 때까지 */
  async waitForDisconnectEvents(n: number, timeout = 15_000): Promise<SentryEvent[]> {
    await expect
      .poll(() => this.disconnectEvents().length, { timeout, message: `Sentry 연결 끊김 이벤트 ${n}건 이상` })
      .toBeGreaterThanOrEqual(n);
    return this.disconnectEvents();
  }

  async waitForEventId(id: string, timeout = 15_000): Promise<SentryEvent> {
    await expect
      .poll(() => this.eventsWithId(id).length, { timeout, message: `event_id ${id} 전송` })
      .toBeGreaterThanOrEqual(1);
    return this.eventsWithId(id)[0];
  }
}

// ─── 사용자·룸 ───

export function e2eUser(slug: string) {
  return { email: `e2e.ws56.${slug}@test.local`, name: `E2E 끊김 ${slug}`, role: "mentor" as const };
}

export type { AuthData };
