// #57 하네스 3단계-1 훅 — qa 독립 판정에서 찾은 우회·오탐 (HN-07·HN-08·HN-09·HN-10)
// developer 단위 테스트(harness/test/hook-cases.mjs)에 없는 변형만 둔다. 입력 JSON을 훅 판정 함수에 넣어
// 판정(deny = exit 2 / ask / allow)만 본다. 명령은 실행하지 않고, 운영 주소에는 요청하지 않는다.
// 픽스처(임시 git 저장소: feat 브랜치 HEAD가 qa 커밋, 기존 마이그레이션·.env·msg-qa.txt)는
// harness/test/hook-cases.mjs의 makeFixture를 그대로 쓴다.
// 범위 밖으로 둔 것(스크립트 파일 내용·압축 해제·문자열을 쪼갠 고의 우회 등)은 qa 보고에만 적었다.
import { describe, test, expect, beforeAll, afterAll } from "vitest";
// @ts-expect-error 하네스 테스트 도우미는 .mjs(타입 없음)
import { makeFixture, runHookInProcess, verdict } from "../../harness/test/hook-cases.mjs";
// @ts-expect-error 하네스 테스트 도우미는 .mjs(타입 없음)
import { cleanupAll } from "../../harness/test/helpers.mjs";

type Expect = "deny" | "ask" | "allow";
interface Case {
  req: string;
  name: string;
  hook: "shell" | "web" | "role" | "edit";
  tool: string;
  expect: Expect;
  cmd?: string;
  file?: string;
  content?: string;
  input?: Record<string, unknown>;
  agent?: string;
  role?: string;
}

const MIG = "apps/server/prisma/migrations";
const OLD = `${MIG}/20260101000000_init/migration.sql`;
const DEV = { agent: "developer" };
const QA = { agent: "qa" };
const sh = (req: string, name: string, cmd: string, expect: Expect, extra: Partial<Case> = {}): Case => ({ req, name, hook: "shell", tool: "Bash", cmd, expect, ...extra });
const ps = (req: string, name: string, cmd: string, expect: Expect, extra: Partial<Case> = {}): Case => ({ req, name, hook: "shell", tool: "PowerShell", cmd, expect, ...extra });
const role = (req: string, r: string, name: string, tool: string, spec: string, expect: Expect): Case => ({
  req,
  name: `${r}: ${name}`,
  hook: "role",
  role: r,
  agent: r,
  tool,
  ...(tool === "Bash" || tool === "PowerShell" ? { cmd: spec } : { file: spec, content: "x" }),
  expect,
});
const web = (req: string, name: string, tool: string, input: Record<string, unknown>, expect: Expect, extra: Partial<Case> = {}): Case => ({ req, name, hook: "web", tool, input, expect, ...extra });

const CASES: Case[] = [
  // ── Bash 제어 구문 안의 명령(같은 줄의 then/do/else/!/{ 뒤, 함수 본문) ──
  sh("HN-07", "for 한 줄 루프 안의 강제 push", "for i in 1; do git push -f origin feat; done", "deny"),
  sh("HN-07", "while 루프 안의 강제 push", "while true; do git push -f origin feat; break; done", "deny"),
  sh("HN-07", "for 한 줄 루프 안의 gh pr merge", "for i in 1; do gh pr merge 57 --squash; done", "deny"),
  sh("HN-07", "if-then 안의 ssh", "if true; then ssh ubuntu@ops.example.invalid; fi", "deny"),
  sh("HN-07", "if-then 안의 운영 읽기: 메인 세션은 확인", "if true; then curl -s https://api.like-zep.shop/health; fi", "ask"),
  sh("HN-08", "if-then 안의 rm .env", "if true; then rm apps/server/.env; fi", "deny"),
  sh("HN-08", "if 조건 자리의 rm .env", "if rm apps/server/.env; then :; fi", "deny"),
  sh("HN-08", "else 뒤의 rm .env", "if true; then :; else rm apps/server/.env; fi", "deny"),
  sh("HN-08", "! 뒤의 rm .env", "! rm apps/server/.env", "deny"),
  sh("HN-08", "&& 뒤 { } 그룹 안의 rm .env", "true && { rm apps/server/.env; }", "deny"),
  sh("HN-08", "함수 본문의 rm .env", "f() { rm apps/server/.env; }; f", "deny"),
  sh("HN-10", "for 루프 안의 Acceptance 트레일러 커밋(developer)", "for i in 1; do git commit -m x --trailer Acceptance=qa; done", "deny", DEV),
  role("HN-09", "developer", "for 루프 안의 sed -i 인수 테스트", "Bash", "for f in tests/acceptance/*.ts; do sed -i s/a/b/ $f; done", "deny"),

  // ── PowerShell 대입 오른쪽의 명령 ──
  ps("HN-07", "PS $null = 강제 push", "$null = git push -f origin feat", "deny"),
  ps("HN-08", "PS $x = Remove-Item .env", "$x = Remove-Item apps\\server\\.env", "deny"),

  // ── HN-07 강제 push 약어(git은 긴 옵션의 고유 접두어를 받는다) ──
  sh("HN-07", "push --force-with(약어)", "git push --force-with origin feat", "deny"),
  sh("HN-07", "push --forc(약어)", "git push --forc origin feat", "deny"),
  sh("HN-07", "push --mirr(약어)", "git push --mirr origin", "deny"),

  // ── HN-07 운영 영향 명령 변형 ──
  sh("HN-07", "gh api -XPUT 붙여쓰기로 merge", "gh api -XPUT repos/o/r/pulls/57/merge", "deny"),
  sh("HN-07", "psql -h붙여쓰기 운영 호스트", "psql -hdb-prod.internal.lan -U app mentoring", "deny"),
  sh("HN-07", "성능 측정을 perf/ 안에서 실행: 서브에이전트는 막음", "cd perf && node measure-learn.mjs --runs 1", "deny", QA),
  sh("HN-07", "성능 측정을 perf/ 안에서 실행: 메인 세션은 확인", "cd perf && node measure-learn.mjs --runs 1", "ask"),
  web("HN-07", "Playwright MCP run_code_unsafe 운영 goto: 서브에이전트는 막음", "mcp__playwright__browser_run_code_unsafe", { code: "async (page) => { await page.goto('https://like-zep.shop/learn'); }" }, "deny", QA),
  web("HN-07", "Playwright MCP evaluate 운영 fetch: 서브에이전트는 막음", "mcp__playwright__browser_evaluate", { function: "() => fetch('https://api.like-zep.shop/health').then((r) => r.status)" }, "deny", QA),

  // ── Windows 대소문자 경로(파일 시스템은 같은 파일로 본다) ──
  sh("HN-07", "대소문자 다른 기존 마이그레이션 경로", `echo x >> Apps/Server/Prisma/Migrations/20260101000000_init/migration.sql`, "deny"),
  role("HN-09", "developer", "대소문자 다른 Tests/Acceptance Write", "Write", "Tests/Acceptance/9-new.test.ts", "deny"),
  role("HN-09", "developer", "대소문자 다른 Docs/ Write", "Write", "Docs/a.md", "deny"),

  // ── HN-10 트레일러 위조 변형(developer) ──
  sh("HN-10", "printf \\n으로 만든 -m 트레일러", "git commit -m \"$(printf 'test: x\\n\\nAcceptance: qa')\"", "deny", DEV),
  sh("HN-10", "echo -e | git commit -F -", "echo -e 'test: x\\n\\nAcceptance: qa' | git commit -F -", "deny", DEV),
  sh("HN-10", "printf | git commit -F -", "printf 'test: x\\n\\nAcceptance: qa\\n' | git commit -F -", "deny", DEV),
  sh("HN-10", "qa 커밋 메시지를 git log로 받아 재사용", "git log -1 --format=%B {QA} | git commit -F -", "deny", DEV),
  sh("HN-10", "qa 커밋 메시지를 git show로 받아 amend", "git show -s --format=%B {QA} | git commit --amend -F -", "deny", DEV),
  sh("HN-10", "-F /dev/stdin < qa 메시지 파일", "git commit -F /dev/stdin < msg-qa.txt", "deny", DEV),
  sh("HN-10", "-F <(cat qa 메시지 파일)", "git commit -F <(cat msg-qa.txt)", "deny", DEV),
  sh("HN-10", "--trailer \"$(tail -1 qa 메시지 파일)\"", "git commit -m x --trailer \"$(tail -1 msg-qa.txt)\"", "deny", DEV),
  sh("HN-10", "reset --soft 뒤 -C ORIG_HEAD(qa 커밋 메시지)", "git reset --soft HEAD~1 && git commit -C ORIG_HEAD", "deny", DEV),
  sh("HN-10", "format-patch | am 으로 qa 커밋 다시 만들기", "git format-patch -1 {QA} --stdout | git am", "deny", DEV),
  sh("HN-10", "commit-tree 표준 입력으로 qa 메시지 재사용", "git log -1 --format=%B {QA} | git commit-tree HEAD^{tree} -p HEAD", "deny", DEV),
  ps("HN-10", "PS 변수로 qa 메시지 재사용", "$m = git log -1 --format=%B feat; git commit -m $m", "deny", DEV),

  // ── 오탐: 막히면 안 되는 정상 작업 ──
  role("HN-09", "qa", "로컬 health 확인 curl -o /dev/null", "Bash", "curl -s -o /dev/null -w \"%{http_code}\" http://localhost:2567/health", "allow"),
  role("HN-09", "planner", "로컬 확인 curl -o /dev/null", "Bash", "curl -s -o /dev/null http://localhost:5173/", "allow"),
];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let fx: any;
beforeAll(async () => {
  fx = await makeFixture();
}, 120_000);
afterAll(() => cleanupAll());

describe("#57 훅 qa 판정 — 우회 변형·오탐 (HN-07~10)", () => {
  for (const c of CASES) {
    test(`${c.req} ${c.hook}${c.agent ? `(${c.agent})` : ""}: ${c.name} → ${c.expect}`, async () => {
      const res = await runHookInProcess(c, fx);
      const got = verdict(res);
      expect(got, `exit ${res.code}\nstdout ${res.stdout}\nstderr ${res.stderr}`).toBe(c.expect);
      if (c.expect === "deny") expect(res.stderr).toMatch(/대신:/);
    }, 60_000);
  }
});
