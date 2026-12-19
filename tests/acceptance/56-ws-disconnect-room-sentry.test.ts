/**
 * #56 연결 끊김 기록 — room 소스 정적 검사 (docs/requirements.md §15-1 FR-R-03·FR-R-06)
 *
 * 브라우저 시험(tests/acceptance/e2e/56-ws-disconnect.spec.ts)으로는 "room이 SDK를 초기화하지 않는다",
 * "전역 setUser를 하지 않는다"를 직접 보기 어렵다. 그래서 room 소스(apps/room/src)를 읽어 확인한다.
 * - room은 `import("@sentry/react")` 동적 import만 한다(core/webrtc/peerManager.ts 패턴). 정적 import 없음
 * - room에서 Sentry SDK를 초기화하지 않는다(init 호출·dsn 설정 없음)
 * - room에서 Sentry 전역 사용자 설정(setUser)을 하지 않는다
 * 주석은 빼고 본다(apps/room/src/main.tsx에 옛 초기화 코드가 주석으로 남아 있다).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
// @ts-expect-error — 하네스 모듈(.mjs)은 타입 선언이 없다
import { stripComments } from "../../harness/sensors/req-trace.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const ROOM_SRC = path.join(ROOT, "apps/room/src");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(p));
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name)) out.push(p);
  }
  return out;
}

const files = sourceFiles(ROOM_SRC).map((file) => ({
  file: path.relative(ROOT, file).replace(/\\/g, "/"),
  code: (stripComments as (s: string) => string)(fs.readFileSync(file, "utf8")),
}));

function offenders(re: RegExp): string[] {
  return files.filter(({ code }) => re.test(code)).map(({ file }) => file);
}

describe("#56 room의 Sentry 사용 방식", () => {
  test("FR-R-03 검사 대상(room 소스)이 비어 있지 않다", () => {
    expect(files.length).toBeGreaterThan(10);
    expect(files.some((f) => f.file.endsWith("features/room/RoomPage.tsx"))).toBe(true);
  });

  test("FR-R-03 room은 @sentry/*를 정적으로 import하지 않는다(동적 import만)", () => {
    expect(offenders(/^\s*import\s+(?!\()[^;]*?from\s*["']@sentry\//m)).toEqual([]);
    expect(offenders(/^\s*import\s*["']@sentry\//m)).toEqual([]);
    expect(offenders(/^\s*export\s+[^;]*?from\s*["']@sentry\//m)).toEqual([]);
    expect(offenders(/require\(\s*["']@sentry\//)).toEqual([]);
  });

  test("FR-R-03 room은 Sentry SDK를 초기화하지 않는다(init·dsn 없음)", () => {
    expect(offenders(/\bSentry\s*\.\s*init\s*\(/)).toEqual([]);
    // import("@sentry/…").then(({ init }) => …) 처럼 동적 import에서 init을 꺼내는 경우
    expect(offenders(/import\(\s*["']@sentry\/[^"']+["']\s*\)[\s\S]{0,300}?\{[^}]*\binit\b[^}]*\}/)).toEqual([]);
    expect(offenders(/\bdsn\s*:/)).toEqual([]);
    expect(offenders(/VITE_SENTRY_DSN/)).toEqual([]);
  });

  test("FR-R-06 room은 Sentry 전역 사용자 설정(setUser)을 하지 않는다", () => {
    expect(offenders(/\bsetUser\s*\(/)).toEqual([]);
  });
});
