/**
 * Playwright 인수 테스트 공용 fixture — 로컬 스택 전용
 *
 * 전제: 로컬 postgres + `pnpm dev`(shell 5173 · room 5174 · learn 5175 · server 2567) + `pnpm db:seed`
 *       + 로컬 `apps/server/.env`에 `E2E_ENABLED=true`
 *
 * 운영 요청 0건 보장 (이 파일의 `test`를 쓰는 테스트 전부):
 * 1) Node 쪽: BASE_URL·API_URL이 localhost/127.0.0.1/[::1]이 아니면 모듈 로드 때 바로 실패한다.
 * 2) 브라우저 DNS 차단: Chromium을 `--host-resolver-rules`로 띄워 localhost 밖 호스트 이름은 아예 풀리지 않는다.
 *    HTTP·WebSocket·WebRTC STUN/TURN 모두 해당한다(운영 도메인 like-zep.shop·api.like-zep.shop 포함).
 * 3) 브라우저 HTTP: 로컬 밖 HTTP 요청은 보내기 전에 막고(abort) 기록한다.
 *    WebSocket은 로컬 밖 주소로 열리면 기록한다(routeWebSocket은 colyseus.js와 충돌해 쓰지 않는다 —
 *    Playwright의 WebSocket 대체 객체가 `protocols[0]: expected string, got object`로 연결을 깨뜨린다).
 * 4) WebRTC ICE(UDP)는 Playwright가 가로챌 수 없으므로, 서버가 내려준 ICE 서버(`/turn-credentials`)와
 *    mediasoup ICE 후보(`/ms/*` 응답의 iceCandidates)를 검사해 로컬 밖 주소가 있으면 실패한다.
 * 허용 목록(ALLOWED_*)에 없는 기록이 1건이라도 있으면 테스트가 실패한다.
 * 테스트가 끝나면 호스트별 요청 수를 `[network-guard]` 한 줄로 출력한다(실행 근거).
 *
 * 첫 테스트 전에 개발 서버의 의존성 묶기를 끝내 둔다(viteReady → vite-ready.ts). 안 그러면 Vite 캐시가 없는
 * 곳(CI)에서 테스트 도중 페이지가 새로 고쳐진다. 그래도 새로 고침이 오면 `[network-guard]` 줄에 "Vite 재로드"로 남는다.
 */
import { test as base, expect, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { settleViteDeps } from "./vite-ready";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** 운영 주소. 허용 목록과 관계없이 항상 실패로 본다 */
const PRODUCTION_HOST = /(^|\.)like-zep\.shop$/i;

/** localhost 밖 호스트 이름은 DNS 단계에서 실패시킨다 (IP 주소 요청은 3)·4)가 잡는다) */
const HOST_RESOLVER_RULES = "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost";

/**
 * 막지만 실패로 치지 않는 HTTP 호스트.
 * - accounts.google.com: shell 최상위 `GoogleOAuthProvider`(apps/shell/src/main.tsx)가 모든 페이지에서
 *   GSI 스크립트(/gsi/client)를 받는다. 테스트는 Google 로그인을 쓰지 않고(test-login + 주입) 요청은
 *   보내기 전에 abort되므로 실제로 나가지 않는다. 운영 주소도 아니다.
 */
const ALLOWED_BLOCKED_HOSTS = new Set(["accounts.google.com"]);

/**
 * 서버(`apps/server/src/index.ts` `/turn-credentials`)가 TURN 설정 유무와 관계없이 항상 넣는 공개 STUN.
 * 운영 주소가 아니고, 2)의 DNS 차단으로 브라우저가 이 이름을 풀지 못해 실제로 STUN 요청은 나가지 않는다.
 * 로컬 피어끼리는 host 후보로 붙으므로 테스트 결과에 필요하지 않다. 나머지 로컬 밖 ICE 주소는 실패로 본다.
 */
const ALLOWED_ICE_HOSTS = new Set(["stun.l.google.com"]);

function isLocalHost(hostname: string): boolean {
  return LOCAL_HOSTS.has(hostname.toLowerCase());
}

/** 사설·루프백 IP (mediasoup announcedIp 기본값 127.0.0.1, LAN 주소 포함) */
function isLocalOrPrivateIp(ip: string): boolean {
  if (isLocalHost(ip)) return true;
  if (/^127\./.test(ip) || /^10\./.test(ip) || /^192\.168\./.test(ip)) return true;
  const m = ip.match(/^172\.(\d+)\./);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true;
  return /^(fc|fd|fe80)/i.test(ip);
}

function requireLocalUrl(name: string, value: string): string {
  const { hostname } = new URL(value);
  if (!isLocalHost(hostname)) {
    throw new Error(
      `${name}=${value} — 인수 테스트(E2E)는 로컬 스택에서만 돈다. localhost/127.0.0.1 주소만 허용한다.`,
    );
  }
  return value.replace(/\/$/, "");
}

/** 웹(shell) 주소. playwright.config.ts와 같은 기본값 */
export const BASE_URL = requireLocalUrl("BASE_URL", process.env.BASE_URL || "http://localhost:5173");
/** API·실시간 서버 주소. 웹과 호스트(포트)가 다르다 */
export const API_URL = requireLocalUrl("API_URL", process.env.API_URL || "http://localhost:2567");

/** shell이 불러오는 remote 개발 서버 (77-query-room·learn의 단독 실행 테스트와 같은 기본값) */
const REMOTE_URLS = [
  requireLocalUrl("ROOM_URL", process.env.ROOM_URL || "http://localhost:5174"),
  requireLocalUrl("LEARN_URL", process.env.LEARN_URL || "http://localhost:5175"),
];

// seed.ts(apps/server/src/db/seed.ts)에서 고정 ID로 생성한 공용 룸
export const ROOMS = {
  plaza: "00000000-0000-0000-0000-000000000001",
  meeting: "00000000-0000-0000-0000-000000000002",
};

export interface AuthData {
  token: string;
  user: {
    id: string;
    name: string;
    email: string;
    role: "admin" | "mentor" | "mentee";
    groupId: string | null;
  };
}

/**
 * E2E 전용 로그인 — API 서버의 POST /api/internal/test-login
 * 로컬 서버에 E2E_ENABLED=true가 있어야 한다(없으면 404).
 */
export async function testLogin(params: {
  email: string;
  name: string;
  role?: "admin" | "mentor" | "mentee";
  groupId?: string | null;
}): Promise<AuthData> {
  const url = `${API_URL}/api/internal/test-login`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
    });
  } catch (err) {
    throw new Error(`test-login 요청 실패 (${url}): ${String(err)}\n→ 로컬 서버가 떠 있는지 확인: pnpm dev`);
  }
  if (!res.ok) {
    const text = await res.text();
    const hint =
      res.status === 404
        ? "→ 로컬 apps/server/.env에 E2E_ENABLED=true를 넣고 `pnpm dev`(서버)를 다시 띄운다"
        : "→ 로컬 서버 로그 확인";
    throw new Error(`test-login failed (${res.status}) ${url}: ${text}\n${hint}`);
  }
  return res.json() as Promise<AuthData>;
}

/**
 * 페이지가 로드되기 전에 인증 정보를 주입한다. page.goto() 전에 호출한다.
 * 앱이 읽는 곳(packages/ui/src/store/store.ts)과 같게 쓴다:
 *  - localStorage `auth_store`: zustand persist(createJSONStorage) 형식 `{ state: { user, token }, version: 0 }`
 *  - localStorage `auth_token`: API 클라이언트가 Authorization 헤더에 쓰는 토큰
 */
export async function injectAuth(page: Page, auth: AuthData) {
  await page.addInitScript(
    ({ token, user }) => {
      localStorage.setItem("auth_token", token);
      localStorage.setItem("auth_store", JSON.stringify({ state: { user, token }, version: 0 }));
    },
    { token: auth.token, user: auth.user },
  );
}

/** 브라우저에서 로컬 밖으로 나가려 한 요청 기록 */
interface NetworkLog {
  /** 호스트별 요청 수(로컬 포함) — 실행 근거로 출력 */
  hosts: Map<string, number>;
  /** 허용 목록에 있어 막기만 하고 실패로 치지 않은 것 */
  allowed: string[];
  /** 로컬 밖 요청·로컬 밖 ICE 주소. 1건이라도 있으면 실패 */
  violations: string[];
  /** Vite 개발 서버가 페이지를 새로 고치라고 보낸 신호 수. 실패로 치지 않고 원인 확인용으로 출력한다 */
  viteReloads: number;
}

function countHost(log: NetworkLog, host: string) {
  log.hosts.set(host, (log.hosts.get(host) ?? 0) + 1);
}

function hostOfIceUrl(url: string): string {
  // stun:host:port, turn:host:port?transport=udp, turns:host:port
  return url.replace(/^(stuns?|turns?):/i, "").split("?")[0].replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
}

async function guardContext(context: BrowserContext, log: NetworkLog) {
  await context.route(
    (url) => !isLocalHost(url.hostname),
    async (route) => {
      const u = new URL(route.request().url());
      const line = `HTTP 차단: ${route.request().method()} ${u.origin}${u.pathname}`;
      countHost(log, `${u.host} (차단)`);
      if (ALLOWED_BLOCKED_HOSTS.has(u.hostname) && !PRODUCTION_HOST.test(u.hostname)) log.allowed.push(line);
      else log.violations.push(line);
      await route.abort("blockedbyclient");
    },
  );

  const watchPage = (page: Page) => {
    page.on("request", (req) => {
      const u = new URL(req.url());
      if (u.protocol === "data:" || u.protocol === "blob:") return;
      if (isLocalHost(u.hostname)) countHost(log, u.host);
    });
    page.on("websocket", (ws) => {
      const u = new URL(ws.url());
      if (isLocalHost(u.hostname)) {
        countHost(log, `${u.host} (ws)`);
        ws.on("framereceived", ({ payload }) => {
          if (typeof payload === "string" && payload.includes('"type":"full-reload"')) log.viteReloads++;
        });
        return;
      }
      // 2) DNS 차단으로 이름은 풀리지 않지만, IP 주소로 여는 경우까지 기록해 실패시킨다
      countHost(log, `${u.host} (ws)`);
      log.violations.push(`로컬 밖 WebSocket: ${u.origin}${u.pathname}`);
    });
    page.on("response", async (res) => {
      const u = new URL(res.url());
      const isTurn = u.pathname === "/turn-credentials";
      const isMs = u.pathname.startsWith("/ms/");
      if (!isTurn && !isMs) return;
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        return;
      }
      if (isTurn) {
        const servers = (body as { iceServers?: { urls: string | string[] }[] }).iceServers ?? [];
        for (const s of servers) {
          for (const url of Array.isArray(s.urls) ? s.urls : [s.urls]) {
            const host = hostOfIceUrl(url);
            countHost(log, `${host} (ice)`);
            if (ALLOWED_ICE_HOSTS.has(host) && !PRODUCTION_HOST.test(host)) {
              log.allowed.push(`ICE 서버(DNS 차단으로 사용 안 됨): ${url}`);
            } else if (!isLocalOrPrivateIp(host)) {
              log.violations.push(`ICE 서버가 로컬 밖: ${url}`);
            }
          }
        }
      }
      if (isMs) {
        const cands = (body as { iceCandidates?: { ip?: string; address?: string }[] }).iceCandidates ?? [];
        for (const c of cands) {
          const ip = c.address ?? c.ip ?? "";
          countHost(log, `${ip} (mediasoup ice)`);
          if (!isLocalOrPrivateIp(ip)) log.violations.push(`mediasoup ICE 후보가 로컬 밖: ${ip}`);
        }
      }
    });
  };
  context.pages().forEach(watchPage);
  context.on("page", watchPage);
}

type Fixtures = {
  networkLog: NetworkLog;
  /** 로컬 밖 요청을 막는 새 브라우저 컨텍스트. 테스트가 끝나면 닫힌다 */
  newContext: (options?: Parameters<Browser["newContext"]>[0]) => Promise<BrowserContext>;
};

export const test = base.extend<Fixtures, { viteReady: void }>({
  viteReady: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const start = Date.now();
      const settle = async (url: string, required: boolean) => {
        try {
          return `${url} ${await settleViteDeps(url)}바퀴`;
        } catch (err) {
          // 꺼진 remote는 그것을 쓰는 테스트가 실패로 알린다. remote가 필요 없는 spec만 돌리는 실행은 막지 않는다
          const refused = (err as { cause?: { code?: string } }).cause?.code === "ECONNREFUSED";
          if (refused && !required) return `${url} 꺼져 있음(건너뜀)`;
          throw new Error(`개발 서버 준비 실패 (${url}): ${String(err)}${refused ? "\n→ `pnpm dev`가 떠 있는지 확인" : ""}`);
        }
      };
      const done = await Promise.all([settle(BASE_URL, true), ...REMOTE_URLS.map((url) => settle(url, false))]);
      console.log(`[vite-ready] ${((Date.now() - start) / 1000).toFixed(1)}초 | ${done.join(", ")}`);
      await use();
    },
    { scope: "worker", auto: true, timeout: 300_000 },
  ],
  // 2) DNS 차단: 설정(playwright.config.ts)의 launchOptions에 host-resolver-rules를 더해 띄운다.
  // launch()는 설정의 기본 옵션(trace·video 경로 등)과 합쳐진다.
  browser: [
    async ({ playwright, browserName, launchOptions }, use) => {
      const browser = await playwright[browserName].launch({
        args: [...(launchOptions.args ?? []), HOST_RESOLVER_RULES],
      });
      await use(browser);
      await browser.close();
    },
    { scope: "worker", timeout: 0 },
  ],
  networkLog: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, use, testInfo) => {
      const log: NetworkLog = { hosts: new Map(), allowed: [], violations: [], viteReloads: 0 };
      await use(log);
      // context·newContext가 먼저 정리된 뒤 실행된다(이 fixture에 의존하므로)
      const summary = [...log.hosts.entries()].map(([h, n]) => `${h}=${n}`).join(", ");
      console.log(
        `[network-guard] ${testInfo.title}: 로컬 밖 요청 ${log.violations.length}건` +
          ` (허용 목록 차단 ${log.allowed.length}건)${log.viteReloads ? ` | Vite 재로드 ${log.viteReloads}회` : ""} | ${summary}`,
      );
      await testInfo.attach("network-hosts.json", {
        body: JSON.stringify(
          { hosts: Object.fromEntries(log.hosts), allowed: log.allowed, violations: log.violations },
          null,
          2,
        ),
        contentType: "application/json",
      });
      if (log.violations.length > 0) {
        throw new Error(`로컬 밖으로 나간 요청 ${log.violations.length}건:\n${log.violations.join("\n")}`);
      }
    },
    { auto: true },
  ],
  context: async ({ context, networkLog }, use) => {
    await guardContext(context, networkLog);
    await use(context);
  },
  newContext: async ({ browser, networkLog }, use) => {
    const created: BrowserContext[] = [];
    await use(async (options) => {
      const ctx = await browser.newContext(options);
      await guardContext(ctx, networkLog);
      created.push(ctx);
      return ctx;
    });
    await Promise.all(created.map((c) => c.close().catch(() => {})));
  },
});

export { expect };

/** 상단 바 "N명 접속 중"의 N이 기대값 이상이 될 때까지 기다린다 (Colyseus 입장 확인) */
export async function waitForOccupants(page: Page, atLeast: number, timeout = 30_000) {
  await page.waitForFunction(
    (min) =>
      [...document.querySelectorAll("span")].some((s) => {
        const m = (s.textContent ?? "").match(/(\d+)명 접속 중/);
        return m !== null && parseInt(m[1], 10) >= min;
      }),
    atLeast,
    { timeout },
  );
}
