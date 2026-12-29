/**
 * #77 서버 데이터 처리 통일 — 소스 규칙 인수 테스트 (이슈 #77 완료 조건 FR-Q-18, FR-Q-02의 배포 순서 안전 설정)
 *
 * 주석은 지우고 본다(옛 이름을 설명으로 적는 것은 괜찮다).
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { stripComments } from "../../harness/sensors/req-trace.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const APPS = ["shell", "room", "learn"] as const;

function sources(dir: string): { file: string; code: string }[] {
  return readdirSync(join(ROOT, dir), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && /\.[cm]?[jt]sx?$/.test(e.name) && !/\.(test|spec)\./.test(e.name) && !e.name.endsWith(".d.ts"))
    .map((e) => join(e.parentPath, e.name))
    .map((f) => ({ file: relative(ROOT, f).replace(/\\/g, "/"), code: stripComments(readFileSync(f, "utf8")) }));
}

const filesWith = (list: { file: string; code: string }[], re: RegExp) => list.filter((s) => re.test(s.code)).map((s) => s.file);

const viteConfig = (app: string) => stripComments(readFileSync(join(ROOT, `apps/${app}/vite.config.ts`), "utf8"));
const deps = (path: string) => {
  const p = JSON.parse(readFileSync(join(ROOT, path), "utf8"));
  return { ...p.devDependencies, ...p.peerDependencies, ...p.dependencies } as Record<string, string>;
};

describe("FR-Q-18 게임 코드와 옛 로직", () => {
  test("FR-Q-18 apps/room/src/game/은 react-query도 @mentoring/ui/query도 import하지 않는다", () => {
    const game = sources("apps/room/src/game");
    expect(game.length).toBeGreaterThan(0);
    expect(filesWith(game, /@tanstack\/|@mentoring\/ui\/query/)).toEqual([]);
  });

  test("FR-Q-18 직접 만든 중복 방지·만료 로직(DEDUPE_MS·MAX_AGE_MS·takePrefetched)이 코드에 없다", () => {
    const all = [...APPS.flatMap((a) => sources(`apps/${a}/src`)), ...sources("packages/ui/src")];
    expect(filesWith(all, /\b(DEDUPE_MS|MAX_AGE_MS|takePrefetched)\b/)).toEqual([]);
  });

  test("FR-Q-18 learn·room은 선행 요청 저장소(window.__likezepPrefetch)를 직접 읽지 않는다", () => {
    expect(filesWith([...sources("apps/learn/src"), ...sources("apps/room/src")], /__likezepPrefetch/)).toEqual([]);
  });
});

describe("FR-Q-02 앱을 따로 배포해도 열리게 하는 설정", () => {
  for (const app of APPS) {
    test(`FR-Q-02 ${app}: react-query는 MF shared singleton이고 @mentoring/ui/query는 shared에 없다`, () => {
      const config = viteConfig(app);
      expect(/["']@tanstack\/react-query["']\s*:\s*\{[^}]*singleton\s*:\s*true/.test(config), "react-query singleton").toBe(true);
      expect(/@mentoring\/ui\/query["']\s*:/.test(config), "@mentoring/ui/query가 shared에 있음").toBe(false);
    });
  }

  test("FR-Q-02 세 앱의 react-query 메이저 버전이 5로 같다", () => {
    const majors = APPS.map((a) => /(\d+)\./.exec(deps(`apps/${a}/package.json`)["@tanstack/react-query"] ?? "")?.[1]);
    expect(majors).toEqual(["5", "5", "5"]);
  });
});
