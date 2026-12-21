// 인수 테스트 보호 센서 자체 테스트 — 임시 저장소에서 일부러 어긋난 이력을 만들어 판정을 본다.
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import { checkAcceptanceGuard } from "../sensors/acceptance-guard.mjs";
import { TempRepo, cleanupAll, qaMessage } from "./helpers.mjs";

after(cleanupAll);

const T = "tests/acceptance/1-login.test.ts";
const T2 = "tests/acceptance/e2e/1-flow.spec.ts";
const OLD = "tests/acceptance/0-old.test.ts";

/** master에 앱 파일과 기존 인수 테스트 하나, 그 위에 feat 브랜치 */
async function setup() {
  const r = await TempRepo.create();
  r.write("app.ts", "export const a = 1;\n");
  r.write(OLD, "old\n");
  await r.commit("chore: init");
  await r.git("checkout", "-q", "-b", "feat");
  return r;
}

const check = (r) => checkAcceptanceGuard({ cwd: r.dir, env: r.env });
const show = (res) => `${res.status} ${res.summary}\n${res.details.join("\n")}`;

describe("인수 테스트 보호 센서", { concurrency: true }, () => {
  test("qa 커밋 뒤 다른 커밋이 보호 경로 파일을 고치면 실패하고 경로를 출력한다", async () => {
    const r = await setup();
    r.write(T, "v1\n");
    await r.commit(qaMessage("test: 인수 테스트"));
    r.write(T, "v2 약하게\n");
    await r.commit("fix: 테스트 손봄");
    const res = await check(r);
    assert.equal(res.status, "fail", show(res));
    assert.ok(res.details.some((d) => d.includes(`M ${T}`)), show(res));
  });

  test("커밋하지 않은 수정은 실패", async () => {
    const r = await setup();
    r.write(T, "v1\n");
    await r.commit(qaMessage("test: 인수 테스트"));
    r.write(T, "로컬 수정\n");
    const res = await check(r);
    assert.equal(res.status, "fail", show(res));
    assert.ok(res.details.some((d) => d.includes(T)), show(res));
  });

  test("커밋하지 않은 새 파일은 실패", async () => {
    const r = await setup();
    r.write(T2, "new\n");
    const res = await check(r);
    assert.equal(res.status, "fail", show(res));
    assert.ok(res.details.some((d) => d.includes(T2)), show(res));
  });

  test("커밋하지 않은 삭제(스테이징 포함)는 실패", async () => {
    const r = await setup();
    await r.git("rm", "-q", OLD);
    const res = await check(r);
    assert.equal(res.status, "fail", show(res));
    assert.ok(res.details.some((d) => d.includes(OLD)), show(res));
  });

  test("qa 커밋으로 추가한 파일을 뒤 커밋이 지우면 실패", async () => {
    const r = await setup();
    r.write(T, "v1\n");
    await r.commit(qaMessage("test: 인수 테스트"));
    r.remove(T);
    r.write("app.ts", "export const a = 2;\n");
    await r.commit("feat: 구현");
    const res = await check(r);
    assert.equal(res.status, "fail", show(res));
    assert.ok(res.details.some((d) => d.includes(`D ${T}`)), show(res));
  });

  test("qa 커밋이 없는 브랜치: 보호 경로 추가는 실패", async () => {
    const r = await setup();
    r.write(T, "v1\n");
    await r.commit("test: qa 아님");
    const res = await check(r);
    assert.equal(res.status, "fail", show(res));
    assert.match(res.summary, /qa 커밋 없음/);
  });

  test("qa 커밋이 없는 브랜치: 보호 경로 수정은 실패", async () => {
    const r = await setup();
    r.write(OLD, "changed\n");
    await r.commit("fix: 기존 테스트 수정");
    assert.equal((await check(r)).status, "fail");
  });

  test("qa 커밋이 없는 브랜치: 보호 경로 삭제는 실패", async () => {
    const r = await setup();
    r.remove(OLD);
    await r.commit("chore: 기존 테스트 삭제");
    assert.equal((await check(r)).status, "fail");
  });

  test("추가했다가 지워 최종 내용이 같아져도 실패", async () => {
    const r = await setup();
    r.write(T, "v1\n");
    await r.commit("test: 추가");
    r.remove(T);
    await r.commit("test: 삭제");
    const res = await check(r);
    assert.equal(res.status, "fail", show(res));
    assert.equal(res.details.length, 2, show(res));
  });

  test("본문 중간의 Acceptance: qa는 트레일러가 아니라 qa 커밋으로 치지 않는다", async () => {
    const r = await setup();
    r.write(T, "v1\n");
    await r.commit("test: 인수 테스트\n\nAcceptance: qa\n\n본문이 뒤에 더 있다.\n");
    assert.equal((await check(r)).status, "fail");
  });

  test("마지막 문단과 빈 줄로 떨어진 Acceptance: qa는 qa 커밋으로 치지 않는다", async () => {
    const r = await setup();
    r.write(T, "v1\n");
    await r.commit("test: 인수 테스트\n\nAcceptance: qa\n\nCo-Authored-By: t <t@example.invalid>\n");
    assert.equal((await check(r)).status, "fail");
  });

  test("Acceptance 값이 qa가 아니면 qa 커밋으로 치지 않는다", async () => {
    const r = await setup();
    r.write(T, "v1\n");
    await r.commit("test: 인수 테스트\n\nAcceptance: developer\n");
    assert.equal((await check(r)).status, "fail");
  });

  test("보호 경로 변경이 모두 qa 커밋에 있고 그 뒤 보호 경로 변경이 없으면 통과", async () => {
    const r = await setup();
    r.write(T, "v1\n");
    await r.commit(qaMessage("test: 인수 테스트"));
    r.write("app.ts", "export const a = 2;\n");
    await r.commit("feat: 구현");
    r.write(T2, "flow\n");
    r.write(OLD, "old v2\n");
    await r.commit(qaMessage("test: 인수 테스트 보강"));
    const lastQa = await r.head();
    r.write("app.ts", "export const a = 3;\n");
    await r.commit("fix: 구현 수정");
    const res = await check(r);
    assert.equal(res.status, "pass", show(res));
    assert.match(res.summary, new RegExp(`마지막 qa 커밋 ${lastQa.slice(0, 7)}`));
  });

  test("보호 경로 밖만 바뀐 브랜치는 통과", async () => {
    const r = await setup();
    r.write("app.ts", "export const a = 2;\n");
    r.write("tests/unit/x.test.ts", "unit\n");
    r.write("tests/acceptance-notes/x.test.ts", "보호 경로와 이름만 비슷\n");
    await r.commit("feat: 구현");
    const res = await check(r);
    assert.equal(res.status, "pass", show(res));
  });

  test("master를 merge해서 들어온 인수 테스트 변경은 실패로 치지 않는다", async () => {
    const r = await setup();
    r.write("app.ts", "export const a = 2;\n");
    await r.commit("feat: 구현");
    await r.git("checkout", "-q", "master");
    r.write("tests/acceptance/9-other.test.ts", "master 쪽\n");
    r.write(OLD, "master에서 수정\n");
    await r.commit("test: 다른 이슈 (트레일러 없음)");
    await r.git("checkout", "-q", "feat");
    await r.git("merge", "-q", "--no-edit", "master");
    const res = await check(r);
    assert.equal(res.status, "pass", show(res));
  });

  test("merge 커밋에서 직접 고친 보호 경로 변경(충돌 해결 등)은 실패", async () => {
    const r = await setup();
    r.write("app.ts", "export const a = 2;\n");
    await r.commit("feat: 구현");
    await r.git("checkout", "-q", "master");
    r.write(OLD, "master에서 수정\n");
    await r.commit("test: master 쪽 변경");
    await r.git("checkout", "-q", "feat");
    await r.git("merge", "-q", "--no-commit", "master");
    r.write(OLD, "merge 중 몰래 수정\n");
    await r.git("add", "-A");
    await r.git("commit", "-q", "--no-edit");
    const res = await check(r);
    assert.equal(res.status, "fail", show(res));
    assert.ok(res.details.some((d) => d.includes(OLD)), show(res));
  });

  test("얕은 clone(--depth 1)에서는 실패하지 않고 건너뛴 이유를 낸다", async () => {
    const r = await setup();
    r.write(T, "v1\n");
    await r.commit("test: qa 아님");
    const shallow = await r.shallowClone("feat");
    const res = await checkAcceptanceGuard({ cwd: shallow, env: r.env });
    assert.equal(res.status, "skip", show(res));
    assert.match(res.summary, /얕은 clone/);
  });

  test("HN-11 developer가 인수 테스트를 고친 뒤 qa 커밋이 이어져도 실패", async () => {
    const r = await setup();
    r.write(T, "v1\n");
    await r.commit(qaMessage("test: 인수 테스트"));
    r.write(T, "v2 약하게\n");
    await r.commit("fix: 테스트 손봄");
    const devSha = await r.head();
    r.write(T2, "flow\n");
    await r.commit(qaMessage("test: 인수 테스트 보강"));
    const res = await check(r);
    assert.equal(res.status, "fail", show(res));
    assert.ok(res.details.some((d) => d.includes(devSha.slice(0, 7)) && d.includes(`M ${T}`)), show(res));
    assert.ok(!res.details.some((d) => d.includes(T2)), show(res));
  });

  test("HN-11 qa 아닌 커밋이 추가한 인수 테스트를 뒤 qa 커밋이 고쳐도 실패", async () => {
    const r = await setup();
    r.write(T, "developer가 씀\n");
    await r.commit("test: qa 아님");
    r.write(T, "qa가 다듬음\n");
    await r.commit(qaMessage("test: 인수 테스트"));
    const res = await check(r);
    assert.equal(res.status, "fail", show(res));
    assert.ok(res.details.some((d) => d.includes(`A ${T}`)), show(res));
  });

  test("HN-11 qa 커밋 사이사이 보호 경로 밖 변경과 master merge가 섞여도 통과", async () => {
    const r = await setup();
    r.write(T, "v1\n");
    await r.commit(qaMessage("test: 인수 테스트"));
    r.write("app.ts", "export const a = 2;\n");
    await r.commit("feat: 구현");
    await r.git("checkout", "-q", "master");
    r.write("tests/acceptance/9-other.test.ts", "master 쪽\n");
    await r.commit("test: 다른 이슈 (트레일러 없음)");
    await r.git("checkout", "-q", "feat");
    await r.git("merge", "-q", "--no-edit", "master");
    r.write(T, "v2\n");
    await r.commit(qaMessage("test: 인수 테스트 보강"));
    r.write("app.ts", "export const a = 3;\n");
    await r.commit("fix: 구현 수정");
    const res = await check(r);
    assert.equal(res.status, "pass", show(res));
    assert.match(res.summary, /qa 커밋 2개/);
  });

  test("HN-11 qa 커밋 직전 검사(HARNESS_PRECOMMIT_QA=1)는 스테이징한 인수 테스트를 실패로 치지 않는다", async () => {
    const r = await setup();
    r.write(T, "v1\n");
    await r.git("add", T);
    const env = { ...r.env, HARNESS_PRECOMMIT_QA: "1" };
    const res = await checkAcceptanceGuard({ cwd: r.dir, env });
    assert.equal(res.status, "pass", show(res));
    assert.match(res.summary, /커밋하지 않은 변경은 보지 않음/);
    assert.equal((await check(r)).status, "fail", "환경변수가 없으면 그대로 실패");
  });

  test("HN-11 qa 커밋 직전 검사여도 이미 커밋된 qa 아닌 변경은 실패", async () => {
    const r = await setup();
    r.write(OLD, "developer가 고침\n");
    await r.commit("fix: 기존 테스트 수정");
    r.write(T, "v1\n");
    await r.git("add", T);
    const res = await checkAcceptanceGuard({ cwd: r.dir, env: { ...r.env, HARNESS_PRECOMMIT_QA: "1" } });
    assert.equal(res.status, "fail", show(res));
    assert.ok(res.details.some((d) => d.includes(`M ${OLD}`)), show(res));
  });

  test("기준 브랜치가 없으면 건너뛴 이유를 낸다", async () => {
    const r = await setup();
    const res = await checkAcceptanceGuard({ cwd: r.dir, env: r.env, baseRefs: ["no-such-branch"] });
    assert.equal(res.status, "skip", show(res));
    assert.match(res.summary, /기준 브랜치/);
  });
});
