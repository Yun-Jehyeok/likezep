// 자체 테스트 도우미 회귀 테스트 (#58). 바깥 환경의 하네스 환경변수가 임시 저장소 판정에 새지 않는지 본다.
// process.env를 잠깐 바꾸므로 이 파일의 테스트는 차례로 돈다(node --test는 파일마다 따로 프로세스).
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import { checkAcceptanceGuard } from "../sensors/acceptance-guard.mjs";
import { checkMigrationGuard } from "../sensors/migration-guard.mjs";
import { TempRepo, cleanupAll, isolatedEnv } from "./helpers.mjs";

after(cleanupAll);

const OUTSIDE = {
  HARNESS_PRECOMMIT_QA: "1",
  HARNESS_BASE_REF: "no-such-branch",
  HARNESS_HOOK_CHECK_CMD: "node -e 0",
  SHADOW_DATABASE_URL: "postgresql://x@localhost:1/x_shadow",
  DATABASE_URL: "postgresql://x@localhost:1/x",
};

/** 바깥 환경에 vars가 있는 상태로 fn 실행 */
async function withOutsideEnv(vars, fn) {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("자체 테스트 도우미 isolatedEnv", () => {
  test("HN-13 바깥 환경의 HARNESS_*·DB 주소를 넘기지 않는다", async () => {
    const env = await withOutsideEnv(OUTSIDE, () => isolatedEnv());
    for (const k of Object.keys(OUTSIDE)) assert.equal(env[k], undefined, k);
    assert.equal(isolatedEnv({ HARNESS_PRECOMMIT_QA: "1" }).HARNESS_PRECOMMIT_QA, "1", "extra로 준 값은 그대로");
  });

  test("HN-13 바깥에 HARNESS_PRECOMMIT_QA=1(qa 커밋 전 검사)이 있어도 임시 저장소의 커밋하지 않은 인수 테스트 변경을 잡는다", async () => {
    const res = await withOutsideEnv(OUTSIDE, async () => {
      const r = await TempRepo.create();
      r.write("app.ts", "x\n");
      await r.commit("chore: init");
      await r.git("checkout", "-q", "-b", "feat");
      r.write("tests/acceptance/1.test.ts", "로컬 수정\n");
      const guard = await checkAcceptanceGuard({ cwd: r.dir, env: r.env });
      r.write("apps/server/prisma/migrations/20260101000000_init/migration.sql", "SELECT 1;\n");
      return { guard, mig: await checkMigrationGuard({ cwd: r.dir, env: r.env }) };
    });
    assert.equal(res.guard.status, "fail", `${res.guard.summary}\n${res.guard.details.join("\n")}`);
    // HARNESS_BASE_REF가 새면 기준 브랜치를 못 찾아 "건너뜀"이 된다
    assert.match(res.guard.summary, /master와의 merge-base/);
    assert.equal(res.mig.status, "pass", res.mig.summary);
  });
});
