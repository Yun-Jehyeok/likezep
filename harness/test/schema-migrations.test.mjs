// 스키마 드리프트(마이그레이션) 센서 자체 테스트.
// 실제 prisma 비교는 두 번만 돌리고(DB 불필요), 나머지는 비교 함수를 바꿔 끼워 판정 흐름만 본다.
// 실제 shadow DB 비교는 HARNESS_TEST_SHADOW_DATABASE_URL이 있을 때만 돈다(로컬 전용 DB).
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import { checkSchemaMigrations, shadowUrlProblem, prismaAvailable } from "../sensors/schema-migrations.mjs";
import { TempRepo, cleanupAll } from "./helpers.mjs";

after(cleanupAll);

const SCHEMA = "apps/server/prisma/schema.prisma";
const MIG = "apps/server/prisma/migrations";
const schema = (extra = "") => `generator client {
  provider = "prisma-client-js"
}

datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}

model User {
  id   Int    @id @default(autoincrement())
  name String${extra}

  @@map("users")
}
`;
const INIT_SQL = `CREATE TABLE "users" ("id" SERIAL NOT NULL, "name" TEXT NOT NULL, CONSTRAINT "users_pkey" PRIMARY KEY ("id"));\n`;

async function setup() {
  const r = await TempRepo.create();
  r.write(SCHEMA, schema());
  r.write(`${MIG}/20260101000000_init/migration.sql`, INIT_SQL);
  r.write(`${MIG}/migration_lock.toml`, 'provider = "postgresql"\n');
  await r.commit("chore: init");
  await r.git("checkout", "-q", "-b", "feat");
  return r;
}

// 비교 함수를 바꿔 끼우는 테스트는 hasPrisma도 함께 준다(설치 여부와 무관하게 같은 결과).
const fakeDiff = (changed) => async () => ({ changed, sql: changed ? 'ALTER TABLE "users" ADD COLUMN "nick" TEXT;\n' : "" });
const noShadow = async () => {
  throw new Error("shadow 비교가 불리면 안 됨");
};
const show = (res) => `${res.status} ${res.summary}\n${res.details.join("\n")}`;

describe("스키마 드리프트(마이그레이션) 센서", { concurrency: true }, () => {
  test("schema.prisma에 컬럼을 더하고 마이그레이션을 만들지 않으면 실패 (실제 prisma 비교)", { skip: !prismaAvailable() && "prisma CLI 없음" }, async () => {
    const r = await setup();
    r.write(SCHEMA, schema("\n  nick String?"));
    await r.commit("feat: 스키마만 바꿈");
    const res = await checkSchemaMigrations({ cwd: r.dir, env: r.env });
    assert.equal(res.status, "fail", show(res));
    assert.ok(res.details.some((d) => /새 마이그레이션이 없음/.test(d)), show(res));
    assert.ok(res.details.some((d) => /ALTER TABLE "users" ADD COLUMN\s+"nick"/.test(d)), show(res));
  });

  test("주석만 바꾼 schema.prisma는 DB 구조 변경이 아니라 통과 (실제 prisma 비교)", { skip: !prismaAvailable() && "prisma CLI 없음" }, async () => {
    const r = await setup();
    r.write(SCHEMA, schema("  // 이름 설명만 추가"));
    const res = await checkSchemaMigrations({ cwd: r.dir, env: r.env });
    assert.equal(res.status, "pass", show(res));
    assert.match(res.summary, /DB 구조 변경은 없음/);
  });

  test("커밋하지 않은 schema.prisma 변경도 본다", async () => {
    const r = await setup();
    r.write(SCHEMA, schema("\n  nick String?"));
    const res = await checkSchemaMigrations({ cwd: r.dir, env: r.env, schemaDiff: fakeDiff(true), migrationsDiff: noShadow, hasPrisma: () => true });
    assert.equal(res.status, "fail", show(res));
  });

  test("새 마이그레이션 디렉터리가 있으면(커밋 전이어도) 통과", async () => {
    const r = await setup();
    r.write(SCHEMA, schema("\n  nick String?"));
    r.write(`${MIG}/20260102000000_add_nick/migration.sql`, 'ALTER TABLE "users" ADD COLUMN "nick" TEXT;\n');
    const res = await checkSchemaMigrations({ cwd: r.dir, env: r.env, schemaDiff: fakeDiff(true), migrationsDiff: noShadow, hasPrisma: () => true });
    assert.equal(res.status, "pass", show(res));
    assert.match(res.summary, /20260102000000_add_nick/);
  });

  test("migration.sql 없는 빈 디렉터리는 마이그레이션으로 치지 않는다", async () => {
    const r = await setup();
    r.write(SCHEMA, schema("\n  nick String?"));
    r.write(`${MIG}/20260102000000_empty/README.txt`, "x\n");
    const res = await checkSchemaMigrations({ cwd: r.dir, env: r.env, schemaDiff: fakeDiff(true), migrationsDiff: noShadow, hasPrisma: () => true });
    assert.equal(res.status, "fail", show(res));
  });

  test("schema.prisma가 그대로면 prisma 없이 통과", async () => {
    const r = await setup();
    r.write("app.ts", "x\n");
    await r.commit("feat: 다른 파일");
    const res = await checkSchemaMigrations({
      cwd: r.dir,
      env: r.env,
      schemaDiff: noShadow,
      migrationsDiff: noShadow,
      hasPrisma: () => false,
    });
    assert.equal(res.status, "pass", show(res));
    assert.match(res.summary, /SHADOW_DATABASE_URL 없음/);
  });

  test("얕은 clone이고 SHADOW_DATABASE_URL이 없으면(지금 CI 조건) 건너뛴 이유를 낸다", async () => {
    const r = await setup();
    r.write(SCHEMA, schema("\n  nick String?"));
    await r.commit("feat: 스키마만 바꿈");
    const shallow = await r.shallowClone("feat");
    const res = await checkSchemaMigrations({ cwd: shallow, env: r.env, schemaDiff: noShadow, migrationsDiff: noShadow });
    assert.equal(res.status, "skip", show(res));
    assert.match(res.summary, /얕은 clone/);
    assert.match(res.summary, /SHADOW_DATABASE_URL 없음/);
  });

  test("shadow DB 비교가 차이를 내면 실패", async () => {
    const r = await setup();
    const res = await checkSchemaMigrations({
      cwd: r.dir,
      env: { ...r.env, SHADOW_DATABASE_URL: "postgresql://dev:dev@localhost:5432/mentoring_shadow" },
      hasPrisma: () => true,
      migrationsDiff: async () => ({ changed: true, sql: 'CREATE TABLE "x" ();\n' }),
    });
    assert.equal(res.status, "fail", show(res));
    assert.ok(res.details.some((d) => /마이그레이션을 모두 적용한 결과가 schema.prisma와 다름/.test(d)), show(res));
  });

  test("shadow DB에 접속하지 못하면 그 부분만 건너뛰고 이유를 낸다", async () => {
    const r = await setup();
    const res = await checkSchemaMigrations({
      cwd: r.dir,
      env: { ...r.env, SHADOW_DATABASE_URL: "postgresql://dev:dev@localhost:5432/mentoring_shadow" },
      hasPrisma: () => true,
      migrationsDiff: async () => ({ unreachable: true, message: "Can't reach database server" }),
    });
    assert.equal(res.status, "pass", show(res));
    assert.match(res.summary, /shadow DB에 접속 못 함/);
  });

  test("SHADOW_DATABASE_URL이 로컬이 아니거나 전용 DB가 아니면 실패하고 prisma를 부르지 않는다", async () => {
    const r = await setup();
    for (const url of [
      "postgresql://dev:dev@db.example.com:5432/mentoring_shadow",
      "postgresql://dev:dev@localhost:5432/mentoring",
    ]) {
      const res = await checkSchemaMigrations({
        cwd: r.dir,
        env: { ...r.env, SHADOW_DATABASE_URL: url },
        hasPrisma: () => true,
        migrationsDiff: noShadow,
      });
      assert.equal(res.status, "fail", `${url}\n${show(res)}`);
    }
  });

  test("shadowUrlProblem: 로컬 + shadow 이름 + DATABASE_URL과 다름만 허용", () => {
    assert.equal(shadowUrlProblem("postgresql://dev:dev@localhost:5432/mentoring_shadow", {}), null);
    assert.equal(shadowUrlProblem("postgres://dev:dev@127.0.0.1:5432/shadow", {}), null);
    assert.ok(shadowUrlProblem("mysql://localhost/shadow", {}));
    assert.ok(shadowUrlProblem("not a url", {}));
    const same = "postgresql://dev:dev@localhost:5432/x_shadow";
    assert.ok(shadowUrlProblem(same, { DATABASE_URL: same }));
  });

  const realShadow = process.env.HARNESS_TEST_SHADOW_DATABASE_URL;
  test(
    "실제 shadow DB: 마이그레이션에 없는 컬럼이 스키마에 있으면 실패, 맞으면 통과",
    { skip: !realShadow && "HARNESS_TEST_SHADOW_DATABASE_URL 없음(로컬 shadow DB가 있을 때만)" },
    async () => {
      const r = await setup();
      const env = { ...r.env, SHADOW_DATABASE_URL: realShadow };
      const ok = await checkSchemaMigrations({ cwd: r.dir, env });
      assert.equal(ok.status, "pass", show(ok));
      assert.match(ok.summary, /마이그레이션 적용 결과 = schema.prisma/);
      r.write(SCHEMA, schema("\n  nick String?"));
      r.write(`${MIG}/20260102000000_wrong/migration.sql`, "SELECT 1;\n");
      const bad = await checkSchemaMigrations({ cwd: r.dir, env });
      assert.equal(bad.status, "fail", show(bad));
    },
  );
});
