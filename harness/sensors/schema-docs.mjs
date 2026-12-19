// 스키마 드리프트(문서) 센서.
// 스키마 문서(메인·강의실)의 테이블·컬럼 이름이 schema.prisma의 DB 이름(@map·@@map 반영)과 같은지 본다.
// 이름만 비교한다(문서의 타입 표기는 자유 서술이라 비교하지 않는다). 문서가 없으면(CI) 건너뛴다.
//
// 문서 형식
// - "### 테이블명" 절 안의 마크다운 표: 첫 칸 머리가 "컬럼"(또는 column)인 표의 첫 칸
// - "### 테이블명" 절 안의 ```sql 블록: 각 줄의 첫 단어(제약 줄 UNIQUE·PRIMARY 등과 -- 주석 제외)
// 컬럼을 하나도 찾지 못한 절(예: "### 강의실 테이블" 안내)은 테이블 정의로 보지 않는다.
import fs from "node:fs";
import path from "node:path";
import { repoRoot } from "../lib/git.mjs";
import { pass, fail, skip } from "../lib/result.mjs";

export const SCHEMA_FILE = "apps/server/prisma/schema.prisma";
export const SCHEMA_DOCS = ["docs/db-schema.md", "docs/learn/db-schema.md"];

const stripLineComment = (line) => {
  // 따옴표 밖의 // 부터 지운다
  let inStr = false;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"' && line[i - 1] !== "\\") inStr = !inStr;
    if (!inStr && line[i] === "/" && line[i + 1] === "/") return line.slice(0, i);
  }
  return line;
};

/** schema.prisma → Map<테이블, Set<컬럼>> (DB 이름 기준, 관계 필드 제외) */
export function parsePrismaTables(src) {
  const blocks = [];
  let cur = null;
  for (const raw of src.split(/\r?\n/)) {
    const line = stripLineComment(raw).trim();
    if (!cur) {
      const m = line.match(/^(model|enum|type|view|generator|datasource)\s+(\w+)\s*\{/);
      if (m) cur = { kind: m[1], name: m[2], lines: [] };
      continue;
    }
    if (line === "}") {
      blocks.push(cur);
      cur = null;
      continue;
    }
    cur.lines.push(line);
  }
  const models = blocks.filter((b) => b.kind === "model");
  const modelNames = new Set(models.map((m) => m.name));

  const tables = new Map();
  for (const m of models) {
    let table = m.name;
    const cols = new Set();
    for (const line of m.lines) {
      if (!line) continue;
      if (line.startsWith("@@")) {
        const mm = line.match(/^@@map\(\s*(?:name:\s*)?"([^"]+)"/);
        if (mm) table = mm[1];
        continue;
      }
      const f = line.match(/^([A-Za-z_]\w*)\s+([A-Za-z_][\w.]*)/);
      if (!f) continue;
      const [, field, type] = f;
      if (modelNames.has(type)) continue; // 관계 필드
      const mapped = line.match(/(?<!@)@map\(\s*(?:name:\s*)?"([^"]+)"/);
      cols.add(mapped ? mapped[1] : field);
    }
    tables.set(table, cols);
  }
  return tables;
}

const cleanName = (s) => s.replace(/`/g, "").replace(/\*\*/g, "").trim();
const SQL_NOT_COLUMN = new Set(["PRIMARY", "UNIQUE", "FOREIGN", "CONSTRAINT", "CHECK", "INDEX", "KEY", "CREATE", "ALTER", "EXCLUDE"]);

/** 스키마 문서 → Map<테이블, Set<컬럼>> */
export function parseDocTables(markdown) {
  const tables = new Map();
  const lines = markdown.split(/\r?\n/);
  let table = null; // 현재 "### 테이블명" 절
  let inFence = null; // 현재 코드 블록 언어(없으면 null)
  let inColTable = false;

  const add = (col) => {
    if (!table || !col) return;
    if (!tables.has(table)) tables.set(table, new Set());
    tables.get(table).add(col);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^\s*```\s*([\w-]*)/);
    if (fence) {
      inFence = inFence === null ? fence[1].toLowerCase() || "plain" : null;
      inColTable = false;
      continue;
    }
    if (inFence !== null) {
      if (inFence !== "sql" || !table) continue;
      const body = line.replace(/--.*$/, "").trim();
      const m = body.match(/^"?([A-Za-z_][A-Za-z0-9_]*)"?\b/);
      if (!m || SQL_NOT_COLUMN.has(m[1].toUpperCase())) continue;
      add(m[1]);
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      const first = heading[2].trim().split(/\s+/)[0];
      table = heading[1].length >= 2 && /^[a-z][a-z0-9_]*$/.test(cleanName(first)) ? cleanName(first) : null;
      inColTable = false;
      continue;
    }
    if (/^\s*\|/.test(line)) {
      const cells = line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      if (!inColTable) {
        const next = lines[i + 1] ?? "";
        if (/^(컬럼|컬럼명|column|columns)$/i.test(cleanName(cells[0])) && /^\s*\|?\s*:?-{3,}/.test(next)) {
          inColTable = true;
          i++; // 구분 줄 건너뜀
        }
        continue;
      }
      const name = cleanName(cells[0]);
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) add(name);
      continue;
    }
    inColTable = false;
  }
  return tables;
}

/** 두 Map 비교 → { onlyDocs: string[], onlySchema: string[] } ("테이블" 또는 "테이블.컬럼") */
export function compareTables(docTables, schemaTables) {
  const onlyDocs = [];
  const onlySchema = [];
  for (const [t, cols] of docTables) {
    if (!schemaTables.has(t)) {
      onlyDocs.push(`테이블 ${t}`);
      continue;
    }
    for (const c of cols) if (!schemaTables.get(t).has(c)) onlyDocs.push(`컬럼 ${t}.${c}`);
  }
  for (const [t, cols] of schemaTables) {
    if (!docTables.has(t)) {
      onlySchema.push(`테이블 ${t}`);
      continue;
    }
    for (const c of cols) if (!docTables.get(t).has(c)) onlySchema.push(`컬럼 ${t}.${c}`);
  }
  return { onlyDocs, onlySchema };
}

export async function checkSchemaDocs({ cwd = process.cwd(), env = process.env, schemaFile = SCHEMA_FILE, docs = SCHEMA_DOCS } = {}) {
  const root = (await repoRoot(cwd, env)) ?? cwd;
  const missing = docs.filter((d) => !fs.existsSync(path.join(root, d)));
  if (missing.length) return skip(`스키마 문서 없음(${missing.join(", ")})`);
  const schemaPath = path.join(root, schemaFile);
  if (!fs.existsSync(schemaPath)) return fail(`${schemaFile} 없음`);

  const schemaTables = parsePrismaTables(fs.readFileSync(schemaPath, "utf8"));
  const docTables = new Map();
  for (const d of docs) {
    for (const [t, cols] of parseDocTables(fs.readFileSync(path.join(root, d), "utf8"))) {
      if (!docTables.has(t)) docTables.set(t, new Set());
      for (const c of cols) docTables.get(t).add(c);
    }
  }

  const { onlyDocs, onlySchema } = compareTables(docTables, schemaTables);
  const summary = `테이블 ${schemaTables.size}개 비교, 문서 ${docs.join(" + ")}`;
  if (onlyDocs.length || onlySchema.length) {
    const details = [];
    if (onlyDocs.length) details.push(`문서에만 있음: ${onlyDocs.join(", ")}`);
    if (onlySchema.length) details.push(`스키마에만 있음: ${onlySchema.join(", ")}`);
    return fail(summary, details);
  }
  return pass(summary);
}
