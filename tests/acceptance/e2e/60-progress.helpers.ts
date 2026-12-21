/**
 * #60 이탈 시 진행률 저장(FR-C-06)·주기 저장(FR-C-01) 인수 테스트 공용 도구 — 로컬 스택 전용
 *
 * 블랙박스로 본다: 브라우저가 보낸 저장 요청(주소·토큰·본문), 서버 진행률(GET /api/courses/:id), 다시 연 화면의 재생 위치.
 *
 * 데이터: seed에는 강의가 없다. 테스트가 로컬 관리자 API로 강의·레슨을 만들고(발행까지) 끝나면 지운다
 *   (DELETE /api/admin/courses/:id — 레슨·진행률은 CASCADE). 학습자는 관리자 API로 만든 그룹에 배정된 mentee다
 *   (미배정 mentee는 shell RequireAssigned 때문에 /learn에 들어가지 못한다).
 *
 * 영상: 서버의 video-url(S3 서명 URL)은 호출하지 않는다. 브라우저의 video-url 요청을 route로 받아
 *   같은 웹 출처의 가짜 경로(`/__e2e60__/lesson-<id>.wav`)를 돌려주고, 그 경로는 테스트가 메모리에서 만든
 *   무음 WAV(8kHz 8bit mono, 300초, 2.4MB)를 Range(206)로 응답한다. 저장소에 영상 파일을 두지 않는다.
 *   서버가 S3·AWS 자격 증명에 닿지 않고, 모든 요청이 localhost라 네트워크 가드(fixtures.ts)를 약하게 하지 않는다.
 *
 * 시계: context.clock.setFixedTime(T)로 Date.now를 고정한다(타이머·미디어 재생은 그대로 흐른다).
 *   CoursePage의 5초 주기 저장은 Date.now로 간격을 재므로, 고정해 두면 첫 timeupdate 저장 한 번 뒤에는 주기 저장이 없다.
 *   그래서 그 뒤로 옮긴 위치는 이탈 저장으로만 서버에 들어간다(버그가 주기 저장에 가려지지 않는다).
 *   T는 실제 현재 시각으로 둔다(shell의 토큰 만료 확인이 Date.now를 쓴다).
 *
 * 관찰 한계(2026-12-19 스크래치 실험, Chromium 149):
 * - 탭 닫기(page.close runBeforeUnload)로 나간 keepalive 요청은 Playwright request 이벤트에 잡히지 않는다.
 *   그 경우는 서버 값으로만 확인한다. 닫은 직후 컨텍스트를 닫으면 요청이 사라지므로 서버 값을 기다린 뒤 정리한다.
 * - about:blank 이동은 keepalive 요청을 잃고, 127.0.0.1은 fixtures의 DNS 차단에 걸린다.
 *   "다른 사이트로 이동"은 다른 출처인 `${API_URL}/health`로 한다.
 * - 새로고침 때 나간 문서의 keepalive 요청과 새 문서의 이동 요청은 이벤트 순서가 뒤바뀔 수 있다(2026-12-21, 10번 중 1번).
 *   그래서 새로고침 직후 저장 요청을 볼 때는 VideoGate로 새 문서의 영상 주소를 잡아 두어 새 문서가 저장하지 못하게 한다.
 * - shell Vite 개발 서버는 `/api`를 2567로 프록시한다. 상대 경로로 보내도 로컬에서는 저장이 되므로
 *   "API 주소로 나간다"는 요청 URL의 출처로 확인한다.
 */
import { randomBytes } from "node:crypto";
import { expect, type BrowserContext, type Page, type Request } from "@playwright/test";
import { API_URL, BASE_URL, testLogin, type AuthData } from "./fixtures";

export const API_ORIGIN = new URL(API_URL).origin;
export const BASE_ORIGIN = new URL(BASE_URL).origin;

/** 레슨(가짜 영상) 길이. 90% = 270초, 95% = 285초 */
export const LESSON_SECONDS = 300;
/** 이어보기 허용 오차 (docs/learn/requirements.md §4) */
export const RESUME_TOLERANCE = 5;

export const rand = () => randomBytes(4).toString("hex");

// ─── 로컬 API (Node 쪽) ───

export async function apiJson<T = unknown>(token: string, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${text}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

export interface Learners {
  admin: AuthData;
  mentee: AuthData;
  groupId: string;
}

/** 관리자 + 그룹에 배정된 mentee (파일마다 한 번) */
export async function setupLearners(): Promise<Learners> {
  const admin = await testLogin({ email: "e2e-60-admin@e2e.local", name: "E2E60 관리자", role: "admin" });
  const { group } = await apiJson<{ group: { id: string } }>(admin.token, "POST", "/api/admin/groups", {
    name: `E2E60 그룹 ${rand()}`,
  });
  const mentee = await testLogin({
    email: "e2e-60-mentee@e2e.local",
    name: "E2E60 멘티",
    role: "mentee",
    groupId: group.id,
  });
  return { admin, mentee, groupId: group.id };
}

export async function teardownLearners(l: Learners | undefined) {
  if (!l) return;
  await apiJson(l.admin.token, "DELETE", `/api/admin/groups/${l.groupId}`).catch(() => {});
}

export interface TestCourse {
  id: number;
  title: string;
  lessons: { id: number; title: string }[];
}

/** 발행된 강의 + 발행된 레슨(각 LESSON_SECONDS초)을 만든다 */
export async function createCourse(admin: AuthData, lessonTitles: string[]): Promise<TestCourse> {
  const title = `E2E60 이탈 저장 ${rand()}`;
  const { id } = await apiJson<{ id: number }>(admin.token, "POST", "/api/admin/courses", {
    category: "CS 기초",
    title,
    description: "#60 인수 테스트용 더미 강의",
  });
  await apiJson(admin.token, "PUT", `/api/admin/courses/${id}`, { isPublished: true });
  const lessons: TestCourse["lessons"] = [];
  for (const [i, lessonTitle] of lessonTitles.entries()) {
    const lesson = await apiJson<{ id: number }>(admin.token, "POST", `/api/admin/courses/${id}/lessons`, {
      title: lessonTitle,
      videoKey: `e2e/60/${rand()}.wav`,
      duration: LESSON_SECONDS,
      order: i + 1,
    });
    await apiJson(admin.token, "PUT", `/api/admin/courses/${id}/lessons/${lesson.id}`, { isPublished: true });
    lessons.push({ id: lesson.id, title: lessonTitle });
  }
  return { id, title, lessons };
}

export async function deleteCourse(admin: AuthData, course: TestCourse | undefined) {
  if (!course) return;
  await apiJson(admin.token, "DELETE", `/api/admin/courses/${course.id}`).catch(() => {});
}

/** 테스트 전에 서버에 진행률을 넣어 둔다 (학습자 토큰으로 공개 API 호출) */
export async function putProgress(token: string, courseId: number, lessonId: number, p: { watchedSeconds: number; completed: boolean }) {
  await apiJson(token, "POST", `/api/courses/${courseId}/lessons/${lessonId}/progress`, p);
}

export interface ServerLesson {
  id: number;
  watchedSeconds: number;
  completed: boolean;
}

export async function serverLesson(token: string, courseId: number, lessonId: number): Promise<ServerLesson> {
  const detail = await apiJson<{ lessons: ServerLesson[] }>(token, "GET", `/api/courses/${courseId}`);
  const lesson = detail.lessons.find((l) => l.id === lessonId);
  if (!lesson) throw new Error(`강의 ${courseId}에 레슨 ${lessonId}가 없다`);
  return lesson;
}

/** 서버 진행률이 x ±5초가 될 때까지 기다린다 (탭 닫기처럼 요청을 볼 수 없는 경로) */
export async function expectServerNear(token: string, courseId: number, lessonId: number, x: number, label: string) {
  await expect
    .poll(async () => (await serverLesson(token, courseId, lessonId)).watchedSeconds, {
      message: `${label}: 서버에 저장된 위치가 나가기 직전 위치 ${x}초 ±${RESUME_TOLERANCE}가 아니다`,
      timeout: 8_000,
    })
    .toBeGreaterThanOrEqual(x - RESUME_TOLERANCE);
  const { watchedSeconds } = await serverLesson(token, courseId, lessonId);
  expect(watchedSeconds, `${label}: 서버 위치 ${watchedSeconds}초가 ${x}초 +${RESUME_TOLERANCE}를 넘는다`).toBeLessThanOrEqual(
    x + RESUME_TOLERANCE,
  );
}

// ─── 가짜 영상 ───

function makeWav(seconds: number, rate = 8000): Buffer {
  const n = seconds * rate;
  const b = Buffer.alloc(44 + n, 0x80); // 8bit PCM 무음
  b.write("RIFF", 0);
  b.writeUInt32LE(36 + n, 4);
  b.write("WAVE", 8);
  b.write("fmt ", 12);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); // PCM
  b.writeUInt16LE(1, 22); // mono
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate, 28);
  b.writeUInt16LE(1, 32);
  b.writeUInt16LE(8, 34);
  b.write("data", 36);
  b.writeUInt32LE(n, 40);
  return b;
}

let wavCache: Buffer | null = null;
const lessonWav = () => (wavCache ??= makeWav(LESSON_SECONDS));

/**
 * 영상 주소 응답을 잠시 잡아 두는 문. hold() 동안 video-url 응답을 내주지 않는다 → 영상이 붙지 않아
 * 이어보기 자동 이동·timeupdate가 없고, 새 문서는 진행률 저장을 보낼 수 없다.
 * 새로고침 직후의 저장 요청이 "나간 문서의 이탈 저장"인지 "새 문서의 첫 주기 저장(FR-C-01)"인지
 * 요청 이벤트 순서로는 가를 수 없어서(2026-12-21 실험: keepalive 요청과 문서 이동 요청의 이벤트 순서가 1ms 차이로 뒤바뀜) 이 방법을 쓴다.
 */
export class VideoGate {
  private gate: Promise<void> | null = null;
  private open: (() => void) | null = null;

  hold() {
    if (this.gate) return;
    this.gate = new Promise((r) => (this.open = r));
  }

  release() {
    this.open?.();
    this.gate = null;
    this.open = null;
  }

  /** route 처리기에서 기다린다 */
  async pass() {
    if (this.gate) await this.gate;
  }
}

/**
 * video-url 응답을 로컬 가짜 영상 주소로 바꾸고, 그 주소에 WAV를 Range로 응답한다.
 * 응답 형식은 서버와 같다: { url, expiresIn }. 서버에는 video-url 요청이 가지 않는다.
 * 돌려준 VideoGate로 영상 주소 응답을 잡아 둘 수 있다.
 */
export async function routeFakeVideo(context: BrowserContext): Promise<VideoGate> {
  const gate = new VideoGate();
  await context.route(`${API_URL}/api/courses/*/lessons/*/video-url`, async (route) => {
    await gate.pass();
    const m = new URL(route.request().url()).pathname.match(/\/lessons\/(\d+)\/video-url$/);
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "Access-Control-Allow-Origin": "*" },
      body: JSON.stringify({ url: `${BASE_ORIGIN}/__e2e60__/lesson-${m?.[1] ?? "x"}.wav`, expiresIn: 3600 }),
    });
  });
  await context.route(`${BASE_ORIGIN}/__e2e60__/**`, async (route) => {
    const wav = lessonWav();
    const total = wav.length;
    const range = /bytes=(\d+)-(\d*)/.exec(route.request().headers()["range"] ?? "");
    if (!range) {
      await route.fulfill({
        status: 200,
        headers: { "Content-Type": "audio/wav", "Accept-Ranges": "bytes", "Content-Length": String(total) },
        body: wav,
      });
      return;
    }
    const start = Number(range[1]);
    const end = range[2] ? Math.min(Number(range[2]), total - 1) : total - 1;
    await route.fulfill({
      status: 206,
      headers: {
        "Content-Type": "audio/wav",
        "Accept-Ranges": "bytes",
        "Content-Range": `bytes ${start}-${end}/${total}`,
        "Content-Length": String(end - start + 1),
      },
      body: wav.subarray(start, end + 1),
    });
  });
  return gate;
}

// ─── 저장 요청 기록 ───

export interface SaveRequest {
  seq: number;
  url: string;
  origin: string;
  courseId: number;
  lessonId: number;
  auth: string | null;
  body: { watchedSeconds?: unknown; completed?: unknown } | null;
  /** 응답 상태. 응답을 못 봤으면 undefined (탭 닫기·새로고침 등) */
  status?: number;
}

const PROGRESS_PATH = /\/api\/courses\/(\d+)\/lessons\/(\d+)\/progress$/;
const DETAIL_PATH = /\/api\/courses\/(\d+)$/;

/** 컨텍스트의 모든 페이지에서 진행률 저장 POST와 강의 상세 GET을 기록한다 */
export class SaveLog {
  readonly saves: SaveRequest[] = [];
  /** 강의 상세 GET이 나간 출처 (learn API 클라이언트의 주소) */
  readonly detailOrigins: string[] = [];
  private byRequest = new Map<Request, SaveRequest>();
  private seq = 0;

  constructor(context: BrowserContext) {
    context.on("request", (req) => {
      const u = new URL(req.url());
      if (req.method() === "GET" && DETAIL_PATH.test(u.pathname)) this.detailOrigins.push(u.origin);
      const m = u.pathname.match(PROGRESS_PATH);
      if (req.method() !== "POST" || !m) return;
      let body: SaveRequest["body"] = null;
      try {
        body = JSON.parse(req.postData() ?? "null");
      } catch {
        body = null;
      }
      const s: SaveRequest = {
        seq: ++this.seq,
        url: `${u.origin}${u.pathname}`,
        origin: u.origin,
        courseId: Number(m[1]),
        lessonId: Number(m[2]),
        auth: req.headers()["authorization"] ?? null,
        body,
      };
      this.saves.push(s);
      this.byRequest.set(req, s);
    });
    context.on("response", (res) => {
      const s = this.byRequest.get(res.request());
      if (s) s.status = res.status();
    });
  }

  /** 지금까지의 마지막 번호. since(mark)로 그 뒤 요청만 본다 */
  mark(): number {
    return this.seq;
  }

  since(mark: number, lessonId?: number): SaveRequest[] {
    return this.saves.filter((s) => s.seq > mark && (lessonId === undefined || s.lessonId === lessonId));
  }

  /** 조건에 맞는 저장 요청이 생길 때까지 기다린다. 없으면 undefined */
  async waitFor(pred: (s: SaveRequest) => boolean, timeout = 5_000): Promise<SaveRequest | undefined> {
    const until = Date.now() + timeout;
    for (;;) {
      const hit = this.saves.find(pred);
      if (hit || Date.now() > until) return hit;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

/**
 * 이탈 저장 요청 검사: 웹 주소의 /api로 나간 것이 없고, API 주소로 토큰을 담아 x초(+3까지)를 보냈다.
 * `wait`: 요청이 생길 때까지 기다리는 시간
 */
export async function expectExitSave(
  log: SaveLog,
  o: { mark: number; lessonId: number; x: number; token: string; label: string; wait?: number },
): Promise<SaveRequest> {
  const hit = await log.waitFor((s) => s.seq > o.mark && s.lessonId === o.lessonId, o.wait ?? 5_000);
  const after = log.since(o.mark, o.lessonId);
  expect(
    after.filter((s) => s.origin !== API_ORIGIN).map((s) => s.url),
    `${o.label}: 저장 요청이 API 주소(${API_ORIGIN})가 아닌 곳으로 나갔다(웹 주소의 /api 등)`,
  ).toEqual([]);
  expect(hit, `${o.label}: 이탈 저장 요청이 나가지 않았다`).toBeDefined();
  const s = after[after.length - 1];
  expect(s.auth, `${o.label}: 저장 요청에 로그인 토큰(localStorage auth_token)이 없다`).toBe(`Bearer ${o.token}`);
  const ws = Number(s.body?.watchedSeconds);
  expect(ws, `${o.label}: 저장한 위치 ${ws}초가 나가기 직전 ${o.x}초와 다르다`).toBeGreaterThanOrEqual(o.x);
  expect(ws, `${o.label}: 저장한 위치 ${ws}초가 나가기 직전 ${o.x}초와 다르다`).toBeLessThanOrEqual(o.x + 3);
  return s;
}

/** 저장 응답(2xx)까지 기다린다 — SPA로 나갔다 바로 다시 들어갈 때 경쟁을 없앤다 */
export async function waitSaved(log: SaveLog, s: SaveRequest, label: string) {
  await expect
    .poll(() => s.status, { message: `${label}: 저장 요청 응답이 2xx가 아니다`, timeout: 5_000 })
    .toBeGreaterThanOrEqual(200);
  expect(s.status, `${label}: 저장 요청 응답`).toBeLessThan(300);
}

/**
 * since(mark) 뒤 저장 요청이 없는지 (기다린 뒤 확인).
 * 새로고침처럼 같은 강의실을 다시 여는 경우는 VideoGate로 새 문서의 영상 주소를 잡아 두고 부른다
 * (새 문서가 이어보기 위치로 옮기며 보내는 첫 주기 저장(FR-C-01)을 이탈 저장으로 세지 않도록).
 */
export async function expectNoSaveSince(log: SaveLog, mark: number, label: string, wait = 1_500) {
  await new Promise((r) => setTimeout(r, wait));
  expect(
    log.since(mark).map((s) => `${s.url} ${JSON.stringify(s.body)}`),
    `${label}: 저장 요청이 나가면 안 된다`,
  ).toEqual([]);
}

// ─── 페이지 조작 ───

/** Date.now를 실제 현재 시각으로 고정한다. 고정한 값(T)을 돌려준다 */
export async function freezeClock(context: BrowserContext): Promise<number> {
  const t = Date.now();
  await context.clock.setFixedTime(t);
  return t;
}

/**
 * 강의실을 연다(전체 로드). 영상 메타데이터가 올라올 때까지 기다린다.
 * 전제 확인: learn의 강의 상세 GET이 API 주소로 나가야 한다(그래야 "API 주소로 저장" 검사가 뜻이 있다).
 */
export async function openCourse(page: Page, log: SaveLog, courseId: number) {
  const before = log.detailOrigins.length;
  await page.goto(`${BASE_URL}/learn/${courseId}`);
  await waitVideoReady(page);
  const origins = log.detailOrigins.slice(before);
  if (origins.length > 0 && !origins.includes(API_ORIGIN)) {
    throw new Error(
      `[전제 실패] learn의 강의 상세 요청이 ${origins.join(", ")}로 나갔다(기대 ${API_ORIGIN}). ` +
        `로컬 apps/learn/.env의 VITE_API_URL=${API_ORIGIN}을 확인하고 pnpm dev를 다시 띄운다`,
    );
  }
}

/** 목록에서 강의 카드를 눌러 다시 들어간다(SPA) */
export async function enterFromList(page: Page, courseTitle: string) {
  await page.getByRole("button", { name: new RegExp(courseTitle) }).first().click();
  await waitVideoReady(page);
}

/** 가짜 영상이 붙고 메타데이터(길이)가 올라올 때까지 */
export async function waitVideoReady(page: Page) {
  const video = page.locator("video");
  await expect(video, "영상 플레이어").toHaveAttribute("src", /__e2e60__/, { timeout: 30_000 });
  await video.evaluate(async (v: HTMLVideoElement) => {
    if (v.readyState < 1) await new Promise((r) => v.addEventListener("loadedmetadata", r, { once: true }));
  });
}

export async function currentTime(page: Page): Promise<number> {
  return page.locator("video").evaluate((v: HTMLVideoElement) => v.currentTime);
}

/** 음소거 재생을 시작하고 timeupdate가 몇 번 나게 기다린다 */
export async function startPlaying(page: Page) {
  await page.locator("video").evaluate(async (v: HTMLVideoElement) => {
    v.muted = true;
    await v.play();
    await new Promise((r) => setTimeout(r, 600));
  });
}

/**
 * 위치를 옮긴다. play=true면 재생 중, false면 일시정지 상태로 옮긴다.
 * seeked 뒤 timeupdate가 나도록 잠깐 기다리고, 그때의 floor(currentTime)을 돌려준다.
 */
export async function seekTo(page: Page, seconds: number, play: boolean): Promise<number> {
  return page.locator("video").evaluate(
    async (v: HTMLVideoElement, { seconds, play }) => {
      v.muted = true;
      if (play && v.paused) await v.play();
      if (!play && !v.paused) v.pause();
      if (Math.abs(v.currentTime - seconds) > 0.01) {
        const seeked = new Promise((r) => v.addEventListener("seeked", r, { once: true }));
        v.currentTime = seconds;
        await seeked;
      }
      await new Promise((r) => setTimeout(r, 400));
      return Math.floor(v.currentTime);
    },
    { seconds, play },
  );
}

/** 다시 연 화면이 x초 ±5에서 이어 재생하는지 (자동 이동은 loadedmetadata 때 일어난다) */
export async function expectResumedNear(page: Page, x: number, label: string) {
  await expect
    .poll(() => currentTime(page), {
      message: `${label}: 다시 열었을 때 재생 위치가 나가기 직전 ${x}초 −${RESUME_TOLERANCE}보다 앞이다`,
      timeout: 10_000,
    })
    .toBeGreaterThanOrEqual(x - RESUME_TOLERANCE);
  const t = await currentTime(page);
  expect(t, `${label}: 다시 열었을 때 재생 위치 ${t}초가 ${x}초 +${RESUME_TOLERANCE}를 넘는다`).toBeLessThanOrEqual(
    x + RESUME_TOLERANCE,
  );
}

/** 페이지가 지금 쓰는 로그인 토큰 (API 클라이언트와 같은 곳) */
export async function pageToken(page: Page): Promise<string> {
  const token = await page.evaluate(() => localStorage.getItem("auth_token"));
  if (!token) throw new Error("localStorage auth_token이 비어 있다");
  return token;
}
