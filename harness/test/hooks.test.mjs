// 하네스 훅 단위 테스트 (#57, HN-06~10, HN-12).
// 임시 git 저장소를 프로젝트 루트(CLAUDE_PROJECT_DIR)로 두고, 훅에 입력 JSON을 넣어 exit code와 출력을 본다.
// 케이스 표는 hook-cases.mjs. 운영 주소에는 요청하지 않는다(입력 JSON만 쓴다).
//   - 모든 케이스: 판정 함수(.claude/hooks/lib/hooks.mjs)를 프로세스 안에서
//   - 연결된 훅(SPAWN_HOOKS)의 케이스: 실제 스크립트를 띄워서도(node 기동이 느려 프로세스 안 실행과 나눔)
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cleanupAll } from "./helpers.mjs";
import { CASES, spawnCase, makeFixture, runHook, runHookInProcess, verdict, hookInput } from "./hook-cases.mjs";

let fx;
before(async () => {
  fx = await makeFixture();
});
after(cleanupAll);

function check(c, res) {
  const show = `입력 ${JSON.stringify(hookInput(c, fx).tool_input)}\nexit ${res.code}\nstdout ${res.stdout}\nstderr ${res.stderr}`;
  assert.equal(verdict(res), c.expect, show);
  if (c.expect === "deny") {
    if (c.rule) assert.ok(res.stderr.includes(`[${c.rule}]`), `규칙 ${c.rule}이 메시지에 없음\n${show}`);
    assert.match(res.stderr, /대신:/, `대신 할 일이 메시지에 없음\n${show}`);
  }
  if (c.expect === "ask") {
    const j = JSON.parse(res.stdout);
    assert.match(j.hookSpecificOutput.permissionDecisionReason, /운영/, show);
  }
}

const title = (c) => `${c.req} ${c.hook}${c.agent ? `(${c.agent})` : ""}: ${c.name} → ${c.expect}`;
const skipIfMissing = (c, t) => {
  if (c.needs && !fx[c.needs]) {
    t.skip(`이 파일 시스템에서 ${c.needs}를 만들 수 없음`);
    return true;
  }
  return false;
};

describe("하네스 훅 판정", () => {
  for (const c of CASES) {
    test(title(c), async (t) => {
      if (skipIfMissing(c, t)) return;
      check(c, await runHookInProcess(c, fx));
    });
  }
});

describe("하네스 훅 스크립트(실제 프로세스, exit code)", { concurrency: 8 }, () => {
  for (const c of CASES.filter(spawnCase)) {
    test(`스크립트 ${title(c)}`, async (t) => {
      if (skipIfMissing(c, t)) return;
      check(c, await runHook(c, fx));
    });
  }
});

// 연결 확인: settings.json·에이전트 frontmatter가 이 스크립트들을 부르는지(HN-06 PowerShell 포함, HN-09)
describe("하네스 훅 연결", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const scriptOf = (cmd) => cmd.match(/\.claude\/hooks\/([\w-]+\.mjs)/)?.[1];

  test("HN-06 settings.json: Bash|PowerShell·편집 도구·WebFetch/MCP에 훅이 걸려 있고 스크립트가 있다", () => {
    const settings = JSON.parse(fs.readFileSync(path.join(root, ".claude", "settings.json"), "utf8"));
    const pre = settings.hooks.PreToolUse;
    const find = (tool) => pre.filter((h) => new RegExp(`^(?:${h.matcher})$`).test(tool)).flatMap((h) => h.hooks.map((x) => scriptOf(x.command)));
    assert.deepEqual(find("Bash"), ["pre-bash.mjs"]);
    assert.deepEqual(find("PowerShell"), ["pre-bash.mjs"]);
    for (const t of ["Edit", "Write", "MultiEdit", "NotebookEdit"]) assert.deepEqual(find(t), ["pre-edit.mjs"], t);
    assert.deepEqual(find("WebFetch"), ["pre-web.mjs"]);
    assert.deepEqual(find("mcp__playwright__browser_navigate"), ["pre-web.mjs"]);
    for (const h of pre.flatMap((x) => x.hooks)) {
      assert.match(h.command, /"\$\{CLAUDE_PROJECT_DIR\}\//, "작업 디렉터리가 바뀌어도 찾도록 CLAUDE_PROJECT_DIR 기준 경로");
      assert.ok(fs.existsSync(path.join(root, ".claude", "hooks", scriptOf(h.command))), h.command);
    }
  });

  for (const role of ["developer", "qa", "planner"]) {
    test(`HN-09 에이전트 ${role}: frontmatter hooks가 role-guard.mjs ${role}를 편집 도구와 Bash|PowerShell에 건다`, () => {
      const text = fs.readFileSync(path.join(root, ".claude", "agents", `${role}.md`), "utf8");
      const fm = text.split(/^---\s*$/m)[1];
      assert.match(fm, /^hooks:\s*$/m);
      const matcher = fm.match(/matcher:\s*"([^"]+)"/)?.[1];
      assert.ok(matcher, "matcher 없음");
      for (const t of ["Edit", "Write", "MultiEdit", "NotebookEdit", "Bash", "PowerShell"]) assert.ok(new RegExp(`^(?:${matcher})$`).test(t), t);
      assert.match(fm, new RegExp(`command: node "\\$\\{CLAUDE_PROJECT_DIR\\}/\\.claude/hooks/role-guard\\.mjs" ${role}\\s*$`, "m"));
    });
  }
});
