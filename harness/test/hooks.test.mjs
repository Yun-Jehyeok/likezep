// 하네스 훅 단위 테스트 (#57, HN-06~10, HN-12).
// 임시 git 저장소를 프로젝트 루트(CLAUDE_PROJECT_DIR)로 두고, 훅에 입력 JSON을 넣어 exit code와 출력을 본다.
// 케이스 표는 hook-cases.mjs. 운영 주소에는 요청하지 않는다(입력 JSON만 쓴다).
//   - 모든 케이스: 판정 함수(.claude/hooks/lib/hooks.mjs)를 프로세스 안에서
//   - 연결된 훅(SPAWN_HOOKS)의 케이스: 실제 스크립트를 띄워서도(node 기동이 느려 프로세스 안 실행과 나눔)
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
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
