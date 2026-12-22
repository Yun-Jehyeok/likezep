// 기존 마이그레이션 보호 센서 자체 테스트 (#58 HN-13) — 임시 저장소에서 기존 마이그레이션을 일부러 고쳐 판정을 본다.
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import { checkMigrationGuard } from "../sensors/migration-guard.mjs";
import { TempRepo, cleanupAll } from "./helpers.mjs";

after(cleanupAll);

const MIG = "apps/server/prisma/migrations";
const INIT = `${MIG}/20260101000000_init/migration.sql`;
const LOCK = `${MIG}/migration_lock.toml`;
const NEW = `${MIG}/20260102000000_add_nick/migration.sql`;

/** master에 기존 마이그레이션 하나, 그 위에 feat 브랜치 */
async function setup() {
  const r = await TempRepo.create();
  r.write(INIT, 'CREATE TABLE "users" ("id" SERIAL NOT NULL);\n');
  r.write(LOCK, 'provider = "postgresql"\n');
  r.write("app.ts", "export const a = 1;\n");
  await r.commit("chore: init");
  await r.git("checkout", "-q", "-b", "feat");
  return r;
}

const check = (r, extra = {}) => checkMigrationGuard({ cwd: r.dir, env: r.env, ...extra });
const show = (res) => `${res.status} ${res.summary}\n${res.details.join("\n")}`;

describe("기존 마이그레이션 보호 센서", { concurrency: true }, () => {
  test("HN-13 커밋한 기존 마이그레이션 수정은 실패하고 경로를 출력한다", async () => {
    const r = await setup();
    r.write(INIT, 'CREATE TABLE "users" ("id" SERIAL NOT NULL, "x" TEXT);\n');
    await r.commit("fix: 기존 마이그레이션 손봄");
    const res = await check(r);
    assert.equal(res.status, "fail", show(res));
    assert.ok(res.details.includes(`M ${INIT}`), show(res));
  });

  test("HN-13 커밋하지 않은 기존 마이그레이션 수정도 실패", async () => {
    const r = await setup();
    r.write(INIT, "-- 로컬 수정\n");
    const res = await check(r);
    assert.equal(res.status, "fail", show(res));
  });

  test("HN-13 기존 마이그레이션 삭제·기존 디렉터리에 파일 추가·migration_lock.toml 수정은 실패", async () => {
    const r = await setup();
    r.remove(INIT);
    r.write(`${MIG}/20260101000000_init/extra.sql`, "SELECT 1;\n");
    r.write(LOCK, 'provider = "mysql"\n');
    await r.commit("chore: 정리");
    const res = await check(r);
    assert.equal(res.status, "fail", show(res));
    for (const want of [`D ${INIT}`, `A ${MIG}/20260101000000_init/extra.sql`, `M ${LOCK}`]) {
      assert.ok(res.details.includes(want), `${want}\n${show(res)}`);
    }
  });

  test("HN-13 새 마이그레이션 추가·수정은 통과(커밋 전 새 파일 포함)", async () => {
    const r = await setup();
    r.write(NEW, 'ALTER TABLE "users" ADD COLUMN "nick" TEXT;\n');
    await r.commit("feat: 새 마이그레이션");
    r.write(NEW, 'ALTER TABLE "users" ADD COLUMN "nick" VARCHAR(20);\n');
    r.write(`${MIG}/20260103000000_more/migration.sql`, "SELECT 1;\n");
    const res = await check(r);
    assert.equal(res.status, "pass", show(res));
  });

  test("HN-13 고쳤다가 되돌려 merge-base와 같으면 통과", async () => {
    const r = await setup();
    r.write(INIT, "-- 잠깐 바꿈\n");
    await r.commit("wip");
    r.write(INIT, 'CREATE TABLE "users" ("id" SERIAL NOT NULL);\n');
    await r.commit("revert");
    const res = await check(r);
    assert.equal(res.status, "pass", show(res));
  });

  test("HN-13 master를 merge해 들어온 새 마이그레이션은 기존으로 보고, 그 뒤 고치면 실패", async () => {
    const r = await setup();
    await r.git("checkout", "-q", "master");
    r.write(NEW, "SELECT 1;\n");
    await r.commit("feat: master에 마이그레이션");
    await r.git("checkout", "-q", "feat");
    await r.git("merge", "-q", "--no-edit", "master");
    assert.equal((await check(r)).status, "pass");
    r.write(NEW, "SELECT 2;\n");
    await r.commit("fix: master 마이그레이션 손봄");
    const res = await check(r);
    assert.equal(res.status, "fail", show(res));
    assert.ok(res.details.includes(`M ${NEW}`), show(res));
  });

  test("HN-13 얕은 clone이면 커밋 검사는 건너뛰고 이유를 낸다", async () => {
    const r = await setup();
    r.write(INIT, "-- 커밋한 수정\n");
    await r.commit("fix: 손봄");
    const shallow = await r.shallowClone("feat");
    const res = await checkMigrationGuard({ cwd: shallow, env: r.env });
    assert.equal(res.status, "skip", show(res));
    assert.match(res.summary, /얕은 clone/);
  });

  test("HN-13 기준 브랜치가 HARNESS_BASE_REF로 주어지면 그 브랜치와 비교한다", async () => {
    const r = await setup();
    await r.git("branch", "-q", "-m", "master", "main");
    r.write(INIT, "-- 수정\n");
    await r.commit("fix: 손봄");
    const none = await check(r);
    assert.equal(none.status, "skip", show(none));
    const res = await check(r, { env: { ...r.env, HARNESS_BASE_REF: "main" } });
    assert.equal(res.status, "fail", show(res));
  });
});
