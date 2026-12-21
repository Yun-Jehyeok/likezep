// 하네스 센서 실행기 (pnpm check:harness, pnpm check 마지막 단계).
// 센서마다 "이름: 통과" / "이름: 실패" / "이름: 건너뜀: 이유"를 한 줄씩 출력한다.
// 하나가 실패해도 나머지는 끝까지 돌고, 하나라도 실패하면 exit 1.
// 센서 자체 테스트(harness/test/*.test.mjs, node:test)도 함께 돈다. 자체 테스트는 OS 임시 디렉터리만 쓴다.
//
// 환경변수
//   HARNESS_BASE_REF     기준 브랜치(기본: origin/master와 master 중 최근 merge-base)
//   SHADOW_DATABASE_URL  스키마-마이그레이션 shadow DB 비교용 로컬 전용 DB(없으면 그 비교만 건너뜀)
//   HARNESS_PRECOMMIT_QA 커밋 전 훅(.claude/hooks/pre-bash.mjs)이 qa 커밋 직전에만 준다. 인수 테스트 보호 센서가
//                        커밋하지 않은 보호 경로 변경을 보지 않는다(곧 qa 커밋에 들어갈 변경).
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkAcceptanceGuard } from "./sensors/acceptance-guard.mjs";
import { checkReqTrace } from "./sensors/req-trace.mjs";
import { checkSchemaMigrations } from "./sensors/schema-migrations.mjs";
import { checkMigrationGuard } from "./sensors/migration-guard.mjs";
import { checkSchemaDocs } from "./sensors/schema-docs.mjs";
import { fail, statusLine } from "./lib/result.mjs";

const HARNESS_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HARNESS_DIR, "..");
const TEST_DIR = path.join(HARNESS_DIR, "test");

const sensors = [
  { name: "인수 테스트 보호", run: () => checkAcceptanceGuard({ cwd: ROOT }) },
  { name: "요구사항 추적", run: () => checkReqTrace({ cwd: ROOT }) },
  { name: "기존 마이그레이션 보호", run: () => checkMigrationGuard({ cwd: ROOT }) },
  { name: "스키마 드리프트(마이그레이션)", run: () => checkSchemaMigrations({ cwd: ROOT }) },
  { name: "스키마 드리프트(문서)", run: () => checkSchemaDocs({ cwd: ROOT }) },
];

async function runSensor(s) {
  try {
    return await s.run();
  } catch (e) {
    return fail(`센서 오류: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** node --test로 자체 테스트 실행 → 결과 */
function runSelfTests() {
  const files = fs
    .readdirSync(TEST_DIR)
    .filter((f) => f.endsWith(".test.mjs"))
    .sort()
    .map((f) => path.join(TEST_DIR, f));
  if (files.length === 0) return Promise.resolve(fail("자체 테스트 파일이 없음"));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--test", "--test-reporter=tap", ...files], {
      cwd: ROOT,
      windowsHide: true,
    });
    const chunks = [];
    child.stdout.on("data", (d) => chunks.push(d));
    child.stderr.on("data", (d) => chunks.push(d));
    child.on("error", (e) => resolve(fail(`자체 테스트를 실행하지 못함: ${e.message}`)));
    child.on("close", (code) => {
      const out = Buffer.concat(chunks).toString("utf8");
      const num = (k) => Number((out.match(new RegExp(`^# ${k} (\\d+)`, "m")) || [])[1] ?? NaN);
      const total = num("tests");
      const passed = num("pass");
      const skipped = num("skipped");
      const counts = `${passed}/${total}${skipped ? `, 건너뜀 ${skipped}` : ""}`;
      if (code === 0 && passed + (skipped || 0) === total) {
        resolve({ status: "pass", summary: counts, details: [] });
      } else {
        resolve(fail(Number.isNaN(total) ? `exit ${code}` : counts, failedTapBlocks(out)));
      }
    });
  });
}

/** TAP 출력에서 실패한 테스트 블록만 */
function failedTapBlocks(out) {
  const lines = out.split(/\r?\n/);
  const picked = [];
  let on = false;
  for (const line of lines) {
    if (/^\s*not ok \d+/.test(line)) on = true;
    else if (/^\s*(ok \d+|# Subtest:)/.test(line)) on = false;
    if (on) picked.push(line);
  }
  return picked.length ? picked.slice(0, 80) : lines.slice(-40);
}

const started = Date.now();
const [sensorResults, selfTest] = await Promise.all([Promise.all(sensors.map(runSensor)), runSelfTests()]);

console.log("\n[하네스 센서]");
const rows = [...sensors.map((s, i) => [s.name, sensorResults[i]]), ["센서 자체 테스트", selfTest]];
for (const [name, r] of rows) {
  console.log(statusLine(name, r));
  for (const d of r.details) console.log(`    ${d}`);
}
const failed = rows.filter(([, r]) => r.status === "fail").map(([n]) => n);
const secs = ((Date.now() - started) / 1000).toFixed(1);
if (failed.length) {
  console.log(`[하네스 센서] 실패 ${failed.length}개: ${failed.join(", ")} (${secs}s)\n`);
  process.exit(1);
}
console.log(`[하네스 센서] 실패 없음 (${secs}s)\n`);
