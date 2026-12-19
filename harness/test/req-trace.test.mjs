// 요구사항 추적 센서 자체 테스트. 실제 요구사항 ID와 겹치지 않게 FR-Z-xx만 쓴다.
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import {
  checkReqTrace,
  extractRequirementIds,
  extractTestTitles,
  stripComments,
  parseBaseline,
} from "../sensors/req-trace.mjs";
import { TempRepo, cleanupAll } from "./helpers.mjs";

after(cleanupAll);

const DOC = "docs/learn/requirements.md";
const BASELINE = "harness/req-trace-baseline.txt";
const REQ_DOC = [
  "# 요구사항",
  "",
  "**FR-Z-01** 첫 번째",
  "- 설명. FR-Z-99를 참고(정의가 아니라 언급)",
  "",
  "### FR-Z-02 두 번째",
  "",
  "**FR-Z-03** 세 번째",
  "",
].join("\n");

/** 요구사항 문서·기준선을 master에 두고 feat 브랜치를 만든다 */
async function setup({ baseline = "", doc = REQ_DOC } = {}) {
  const r = await TempRepo.create();
  if (doc != null) r.write(DOC, doc);
  r.write(BASELINE, baseline);
  r.write("app.ts", "x\n");
  await r.commit("chore: init");
  await r.git("checkout", "-q", "-b", "feat");
  return r;
}

const check = (r) => checkReqTrace({ cwd: r.dir, env: r.env });
const show = (res) => `${res.status} ${res.summary}\n${res.details.join("\n")}`;

describe("요구사항 추적 — 파싱", () => {
  test("문서에서 정의 줄의 ID만 뽑는다(본문 언급 제외)", () => {
    assert.deepEqual(extractRequirementIds(REQ_DOC), ["FR-Z-01", "FR-Z-02", "FR-Z-03"]);
  });

  test("주석 속 test 호출과 ID는 제목으로 치지 않는다", () => {
    const src = [
      "// test('FR-Z-01 주석 속', () => {})",
      "/* it(\"FR-Z-02 블록 주석\") */",
      "const url = 'http://x//y'; // 문자열 속 // 는 주석이 아님",
      "const re = /['\"]\\/\\//g;",
      "test(`FR-Z-03 템플릿 ${1 + 1} 제목`, () => {});",
      "describe.skip('FR-Z-04 건너뜀', () => {});",
      "test.describe.serial(\"FR-Z-05 묶음\", () => {});",
      "re.test('FR-Z-06 정규식 메서드');",
    ].join("\n");
    const titles = extractTestTitles(src);
    assert.ok(!titles.some((t) => t.includes("FR-Z-01")), titles.join(" | "));
    assert.ok(!titles.some((t) => t.includes("FR-Z-02")), titles.join(" | "));
    assert.ok(titles.some((t) => t.includes("FR-Z-03")), titles.join(" | "));
    assert.ok(!titles.some((t) => t.includes("FR-Z-04")), titles.join(" | "));
    assert.ok(titles.some((t) => t.includes("FR-Z-05")), titles.join(" | "));
    assert.ok(!titles.some((t) => t.includes("FR-Z-06")), titles.join(" | "));
    assert.ok(stripComments(src).includes("http://x//y"));
  });

  test("기준선은 ID만 받는다", () => {
    const b = parseBaseline("FR-Z-01\r\n\nFR-Z-02 메모\n# 주석\n");
    assert.deepEqual([...b.ids], ["FR-Z-01"]);
    assert.deepEqual(b.invalid, ["FR-Z-02 메모", "# 주석"]);
  });
});

describe("요구사항 추적 센서", { concurrency: true }, () => {
  test("기준선에 없는 ID에 테스트가 없으면 실패하고 그 ID를 출력한다", async () => {
    const r = await setup({ baseline: "FR-Z-01\n" });
    r.write("tests/acceptance/1-x.test.ts", "test('FR-Z-02 두 번째', () => {});\n");
    const res = await check(r);
    assert.equal(res.status, "fail", show(res));
    assert.ok(res.details.some((d) => d.includes("FR-Z-03") && !d.includes("FR-Z-01")), show(res));
  });

  test("주석에만 ID가 있으면 테스트로 치지 않아 실패", async () => {
    const r = await setup({ baseline: "FR-Z-01\nFR-Z-02\n" });
    r.write("tests/acceptance/1-x.test.ts", "// FR-Z-03\ntest('세 번째 기능', () => {});\n");
    const res = await check(r);
    assert.equal(res.status, "fail", show(res));
    assert.ok(res.details.some((d) => d.includes("FR-Z-03")), show(res));
  });

  test("테스트 제목이나 파일 이름에 ID가 있으면 통과", async () => {
    const r = await setup({ baseline: "FR-Z-01\n" });
    r.write("tests/acceptance/1-x.test.ts", "describe('FR-Z-02 묶음', () => { it('동작', () => {}); });\n");
    r.write("tests/acceptance/e2e/FR-Z-03-flow.spec.ts", "test('흐름', async () => {});\n");
    const res = await check(r);
    assert.equal(res.status, "pass", show(res));
  });

  test("ID 경계: FR-Z-010은 FR-Z-01의 테스트가 아니다", async () => {
    const r = await setup({ baseline: "FR-Z-02\nFR-Z-03\n", doc: "**FR-Z-01** a\n**FR-Z-02** b\n**FR-Z-03** c\n" });
    r.write("tests/acceptance/1-x.test.ts", "test('FR-Z-010 다른 것', () => {});\n");
    assert.equal((await check(r)).status, "fail");
  });

  test("기준선 ID가 merge-base 때보다 늘면 실패", async () => {
    const r = await setup({ baseline: "FR-Z-01\nFR-Z-02\nFR-Z-03\n" });
    // 테스트가 있어도, 기준선에 새 ID를 넣는 것 자체가 실패
    r.write(BASELINE, "FR-Z-01\nFR-Z-02\nFR-Z-03\nFR-Z-04\n");
    await r.commit("chore: 기준선에 추가");
    const res = await check(r);
    assert.equal(res.status, "fail", show(res));
    assert.ok(res.details.some((d) => d.includes("늘었다") && d.includes("FR-Z-04")), show(res));
  });

  test("기준선에 있는 ID에 테스트가 생기면 '기준선에서 빼라'고 알리고 실패는 아니다", async () => {
    const r = await setup({ baseline: "FR-Z-01\nFR-Z-02\nFR-Z-03\n" });
    r.write("tests/acceptance/1-x.test.ts", "test('FR-Z-02 두 번째', () => {});\n");
    const res = await check(r);
    assert.equal(res.status, "pass", show(res));
    assert.ok(res.details.some((d) => d.startsWith("기준선에서 빼라: FR-Z-02")), show(res));
  });

  test("기준선이 줄면 통과", async () => {
    const r = await setup({ baseline: "FR-Z-01\nFR-Z-02\nFR-Z-03\n" });
    r.write("tests/acceptance/1-x.test.ts", "test('FR-Z-02 두 번째', () => {});\n");
    r.write(BASELINE, "FR-Z-01\nFR-Z-03\n");
    await r.commit("test: FR-Z-02");
    assert.equal((await check(r)).status, "pass");
  });

  test("기준선에 ID가 아닌 줄이 있으면 실패", async () => {
    const r = await setup({ baseline: "FR-Z-01\nFR-Z-02\nFR-Z-03 나중에\n" });
    assert.equal((await check(r)).status, "fail");
  });

  test("요구사항 문서가 없으면 건너뜀과 이유를 내고 실패하지 않는다", async () => {
    const r = await setup({ baseline: "FR-Z-01\n", doc: null });
    const res = await check(r);
    assert.equal(res.status, "skip", show(res));
    assert.match(res.summary, /요구사항 문서 없음/);
  });

  test("얕은 clone이고 문서도 없으면(지금 CI 조건) 건너뛴다", async () => {
    const r = await setup({ baseline: "FR-Z-01\n", doc: null });
    const shallow = await r.shallowClone("feat");
    const res = await checkReqTrace({ cwd: shallow, env: r.env });
    assert.equal(res.status, "skip", show(res));
    assert.ok(res.details.some((d) => d.includes("얕은 clone")), show(res));
  });
});
