/**
 * 테스트 전에 Vite 개발 서버의 의존성 묶기를 끝내 둔다 — fixtures.ts의 worker 범위 fixture가 부른다.
 *
 * 왜: Vite 캐시(node_modules/.vite)가 없는 서버(CI, 새로 받은 저장소)는 앱의 HTML을 처음 내줄 때 새 의존성을 발견한다.
 *   @module-federation/vite가 진입 모듈부터 그래프를 미리 변환하는데, 여기에는 Tailwind가 훑은 파일
 *   (vite.config.ts, eslint.config.js, *.test.ts)도 들어 있어 vite·eslint·vitest 등이 새로 묶인다.
 *   묶기가 끝나면 그 서버에 연결된 모든 페이지가 새로 고쳐진다. shell 페이지는 room·learn 서버에도 연결돼 있어서
 *   다른 테스트가 learn 단독 주소를 처음 연 여파로도 새로 고쳐진다(#77 CI 실패 2건의 원인).
 *
 * 어떻게: 시간을 정해 기다리지 않고 서버의 응답으로 안다. 한 바퀴는 아래 순서다.
 *   1) HTML을 받고 진입 스크립트들을 받는다. federation 진입 스크립트의 응답은 그래프 변환이 끝나야 나온다(= 발견이 끝남).
 *   2) vite.config.ts를 모듈로 받아 그것이 가져오는 묶인 의존성을 받는다. 묶는 중인 의존성의 응답은 묶기가 끝나야 나온다.
 *   두 바퀴 연속으로 의존성 버전(?v=)이 같으면 더 묶을 것이 없다.
 *
 * 브라우저를 쓰지 않고 HTML을 실행하지도 않으므로 외부 요청(CDN 폰트, 썸네일)이 생기지 않는다. 주소는 부르는 쪽에서 localhost로 검사한다.
 */

const MAX_ROUNDS = 8;
/** 응답 하나를 기다리는 한도. 넘으면 준비 실패로 끝낸다(테스트 제한 시간과는 별개) */
const RESPONSE_TIMEOUT = 120_000;

const DEP_URL = /["'](\/node_modules\/\.vite\/deps\/[^"']+)["']/g;

async function get(url: string, accept: string) {
  const res = await fetch(url, { headers: { Accept: accept }, signal: AbortSignal.timeout(RESPONSE_TIMEOUT) });
  return { status: res.status, body: await res.text() };
}

/** 한 바퀴. 의존성 버전 목록을 돌려준다. 묶기가 끼어들어 버전이 낡았으면 null, Vite 개발 서버가 아니면 "" */
async function round(origin: string): Promise<string | null> {
  const html = await get(`${origin}/`, "text/html");
  if (html.status !== 200) throw new Error(`${origin}/ 응답 ${html.status}`);
  if (!html.body.includes("/@vite/client")) return "";

  const scripts = [...html.body.matchAll(/<script\b[^>]*\bsrc="(\/[^"]+)"/g)].map((m) => m[1].replaceAll("&amp;", "&"));
  await Promise.all(scripts.map((src) => get(origin + src, "*/*")));

  const config = await get(`${origin}/vite.config.ts`, "*/*");
  const deps = [...new Set([...config.body.matchAll(DEP_URL)].map((m) => m[1]))].sort();
  if (config.status !== 200 || deps.length === 0) {
    throw new Error(`${origin}/vite.config.ts에서 묶인 의존성을 찾지 못했다(응답 ${config.status}). Vite 동작이 바뀌었는지 확인`);
  }
  const statuses = await Promise.all(deps.map(async (dep) => (await get(origin + dep, "*/*")).status));
  // 504 Outdated Optimize Dep: 기다리는 동안 새로 묶여 버전이 바뀌었다
  return statuses.every((s) => s === 200) ? deps.join("\n") : null;
}

/** origin의 개발 서버가 더 묶을 의존성이 없을 때까지 기다린다. 몇 바퀴 돌았는지 돌려준다 */
export async function settleViteDeps(origin: string): Promise<number> {
  let before: string | null = null;
  for (let n = 1; n <= MAX_ROUNDS; n++) {
    const now = await round(origin);
    if (now === "" || (now !== null && now === before)) return n;
    before = now;
  }
  throw new Error(`${origin}: ${MAX_ROUNDS}바퀴를 돌아도 Vite가 의존성을 계속 새로 묶는다`);
}
