// 스키마 드리프트(마이그레이션) 센서. 문서 없이 돈다.
//
// 1) 변경 판정(이력 필요, DB 불필요)
//    merge-base의 schema.prisma와 지금(작업 트리) schema.prisma를 `prisma migrate diff`로 DB 기준 비교한다
//    (두 스키마 파일끼리 비교는 DB 없이 된다). DB 구조가 바뀌었는데 merge-base 뒤 새 마이그레이션
//    디렉터리가 없으면(커밋 안 한 것 포함) 실패. 주석·관계 필드 이름처럼 DB에 영향 없는 변경은 통과.
// 2) shadow DB 비교(SHADOW_DATABASE_URL이 있을 때만)
//    `prisma migrate diff --from-migrations … --to-schema-datamodel …`: 마이그레이션을 모두 적용한 결과가
//    schema.prisma와 다르면 실패. Prisma가 이 DB를 비우고 다시 쓰므로 로컬 주소이고 DB 이름에 "shadow"가
//    들어간 URL만 받는다. 접속 정보는 환경변수로만 받고 .env는 읽지 않는다.
//
// Prisma는 실행 위치의 .env를 자동으로 읽으므로, 스키마를 임시 디렉터리에 복사해 그곳에서 실행한다.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { repoRoot, historyBase, showFile, listTree, short } from "../lib/git.mjs";
import { pass, fail, skip } from "../lib/result.mjs";

export const SCHEMA_FILE = "apps/server/prisma/schema.prisma";
export const MIGRATIONS_DIR = "apps/server/prisma/migrations";
const PRISMA_CLI = fileURLToPath(new URL("../../apps/server/node_modules/prisma/build/index.js", import.meta.url));
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** Prisma CLI 실행. exit 0 = 차이 없음, 2 = 차이 있음, 그 밖 = 오류 */
function runPrisma(args, { env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "likezep-harness-prisma-"));
    const files = {};
    // args 안의 {file:이름, content} 를 임시 파일로 바꾼다
    const real = args.map((a) => {
      if (typeof a === "object") {
        const p = path.join(work, a.file);
        fs.writeFileSync(p, a.content);
        files[a.file] = p;
        return p;
      }
      return a;
    });
    const childEnv = { ...env, CHECKPOINT_DISABLE: "1", PRISMA_HIDE_UPDATE_MESSAGE: "1" };
    delete childEnv.DATABASE_URL;
    const child = spawn(process.execPath, [PRISMA_CLI, ...real], { cwd: work, env: childEnv, windowsHide: true });
    const out = [];
    const err = [];
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("error", (e) => {
      fs.rmSync(work, { recursive: true, force: true });
      reject(e);
    });
    child.on("close", (code) => {
      fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
      resolve({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
  });
}

export const prismaAvailable = () => fs.existsSync(PRISMA_CLI);

/** 두 스키마 텍스트를 DB 기준으로 비교. { changed, sql } */
export async function prismaSchemaDiff(fromSchema, toSchema, { env } = {}) {
  const from = fromSchema == null ? ["--from-empty"] : ["--from-schema-datamodel", { file: "from.prisma", content: fromSchema }];
  const r = await runPrisma(
    ["migrate", "diff", ...from, "--to-schema-datamodel", { file: "to.prisma", content: toSchema }, "--script", "--exit-code"],
    { env },
  );
  if (r.code === 0) return { changed: false, sql: "" };
  if (r.code === 2) return { changed: true, sql: r.stdout };
  throw new Error(`prisma migrate diff 오류(${r.code}): ${(r.stderr || r.stdout).trim().split("\n").slice(-3).join(" ")}`);
}

/** 마이그레이션 디렉터리 적용 결과와 스키마를 shadow DB로 비교. { changed, sql } 또는 { unreachable, message } */
export async function prismaMigrationsDiff(migrationsAbs, schemaText, shadowUrl, { env } = {}) {
  const r = await runPrisma(
    [
      "migrate",
      "diff",
      "--from-migrations",
      migrationsAbs,
      "--to-schema-datamodel",
      { file: "schema.prisma", content: schemaText },
      "--shadow-database-url",
      shadowUrl,
      "--script",
      "--exit-code",
    ],
    { env },
  );
  if (r.code === 0) return { changed: false, sql: "" };
  if (r.code === 2) return { changed: true, sql: r.stdout };
  const msg = (r.stderr || r.stdout).trim();
  // 접속 자체가 안 되는 경우만 "건너뜀"(P1000 인증, P1001 접속 불가, P1003 DB 없음, P1010 권한, P1017 연결 끊김).
  // 마이그레이션 SQL이 shadow DB에 적용되지 않는 오류(P3006 등)는 실패다.
  if (/\b(P1000|P1001|P1003|P1010|P1017)\b|Can't reach database server/.test(msg)) {
    return { unreachable: true, message: msg.split("\n").filter(Boolean).slice(-1)[0] };
  }
  throw new Error(`prisma migrate diff 오류(${r.code}): ${msg.split("\n").slice(-3).join(" ")}`);
}

/** SHADOW_DATABASE_URL 안전 확인. 문제가 있으면 이유 문자열 */
export function shadowUrlProblem(url, env = process.env) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return "SHADOW_DATABASE_URL을 URL로 읽을 수 없음";
  }
  if (!/^postgres(ql)?:$/.test(u.protocol)) return "SHADOW_DATABASE_URL이 postgresql:// 주소가 아님";
  if (!LOCAL_HOSTS.has(u.hostname)) return `SHADOW_DATABASE_URL이 로컬 주소가 아님(${u.hostname}) — 로컬 DB만 쓴다`;
  const db = decodeURIComponent(u.pathname.replace(/^\//, ""));
  if (!/shadow/i.test(db)) return `SHADOW_DATABASE_URL의 DB 이름(${db || "없음"})에 "shadow"가 없음 — Prisma가 이 DB를 비우므로 전용 DB를 쓴다`;
  if (env.DATABASE_URL && env.DATABASE_URL.trim() === url.trim()) return "SHADOW_DATABASE_URL이 DATABASE_URL과 같음";
  return null;
}

const sqlHead = (sql, n = 8) =>
  sql
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l && !l.startsWith("--"))
    .slice(0, n)
    .map((l) => `  ${l}`);

export async function checkSchemaMigrations({
  cwd = process.cwd(),
  env = process.env,
  baseRefs,
  schemaFile = SCHEMA_FILE,
  migrationsDir = MIGRATIONS_DIR,
  schemaDiff = prismaSchemaDiff,
  migrationsDiff = prismaMigrationsDiff,
  hasPrisma = prismaAvailable,
} = {}) {
  const root = (await repoRoot(cwd, env)) ?? cwd;
  const schemaPath = path.join(root, schemaFile);
  if (!fs.existsSync(schemaPath)) return skip(`${schemaFile} 없음`);
  const current = fs.readFileSync(schemaPath, "utf8");
  const migrationsAbs = path.join(root, migrationsDir);

  const parts = []; // { label, status, text, details }

  // 1) 변경 판정
  const base = await historyBase(root, { env, baseRefs });
  if (!base.ok) {
    parts.push({ label: "변경 판정", status: "skip", text: base.reason });
  } else {
    const before = await showFile(root, base.mergeBase, schemaFile, env);
    const norm = (s) => (s == null ? null : s.replace(/\r\n/g, "\n"));
    if (norm(before) === norm(current)) {
      parts.push({ label: "변경 판정", status: "pass", text: `merge-base ${short(base.mergeBase)} 뒤 schema.prisma 변경 없음` });
    } else if (!hasPrisma()) {
      parts.push({ label: "변경 판정", status: "skip", text: "prisma CLI 없음(pnpm install 필요)" });
    } else {
      const diff = await schemaDiff(before, current, { env });
      if (!diff.changed) {
        parts.push({ label: "변경 판정", status: "pass", text: "schema.prisma가 바뀌었지만 DB 구조 변경은 없음" });
      } else {
        const beforeMigs = new Set(await listTree(root, base.mergeBase, migrationsDir, env));
        const nowMigs = fs.existsSync(migrationsAbs)
          ? fs
              .readdirSync(migrationsAbs, { withFileTypes: true })
              .filter((e) => e.isDirectory() && fs.existsSync(path.join(migrationsAbs, e.name, "migration.sql")))
              .map((e) => e.name)
          : [];
        const added = nowMigs.filter((m) => !beforeMigs.has(m));
        if (added.length === 0) {
          parts.push({
            label: "변경 판정",
            status: "fail",
            text: `merge-base ${short(base.mergeBase)} 뒤 schema.prisma의 DB 구조가 바뀌었는데 새 마이그레이션이 없음 — pnpm db:migrate로 만든다`,
            details: ["필요한 변경(일부):", ...sqlHead(diff.sql)],
          });
        } else {
          parts.push({ label: "변경 판정", status: "pass", text: `DB 구조 변경과 새 마이그레이션 ${added.join(", ")}` });
        }
      }
    }
  }

  // 2) shadow DB 비교
  const shadowUrl = (env.SHADOW_DATABASE_URL || "").trim();
  if (!shadowUrl) {
    parts.push({ label: "shadow DB 비교", status: "skip", text: "SHADOW_DATABASE_URL 없음" });
  } else if (shadowUrlProblem(shadowUrl, env)) {
    parts.push({ label: "shadow DB 비교", status: "fail", text: shadowUrlProblem(shadowUrl, env) });
  } else if (!hasPrisma()) {
    parts.push({ label: "shadow DB 비교", status: "skip", text: "prisma CLI 없음(pnpm install 필요)" });
  } else {
    const r = await migrationsDiff(migrationsAbs, current, shadowUrl, { env });
    if (r.unreachable) {
      parts.push({ label: "shadow DB 비교", status: "skip", text: `shadow DB에 접속 못 함: ${r.message}` });
    } else if (r.changed) {
      parts.push({
        label: "shadow DB 비교",
        status: "fail",
        text: "마이그레이션을 모두 적용한 결과가 schema.prisma와 다름",
        details: ["schema.prisma에 맞추려면 필요한 변경(일부):", ...sqlHead(r.sql)],
      });
    } else {
      parts.push({ label: "shadow DB 비교", status: "pass", text: "마이그레이션 적용 결과 = schema.prisma" });
    }
  }

  const failed = parts.filter((p) => p.status === "fail");
  const ran = parts.filter((p) => p.status !== "skip");
  const describe = (p) => `${p.label}: ${p.status === "skip" ? "건너뜀: " : ""}${p.text}`;
  if (failed.length) {
    return fail(
      failed.map((p) => p.label).join(", "),
      parts.flatMap((p) => [describe(p), ...(p.details ?? [])]),
    );
  }
  if (ran.length) return pass(parts.map(describe).join("; "));
  return skip(parts.map((p) => `${p.label}: ${p.text}`).join("; "));
}
