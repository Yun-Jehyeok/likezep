// 요구사항 추적 센서.
// 요구사항 문서의 ID마다 테스트 제목(describe/it/test의 첫 인자)이나 테스트 파일 이름에 그 ID가 있는지 본다.
// 주석에만 있는 ID는 테스트로 치지 않는다. 건너뛴 테스트(.skip/.todo/.fixme)도 치지 않는다.
//
// - 기준선(harness/req-trace-baseline.txt): 아직 테스트가 없어도 되는 ID. 한 줄에 ID 하나, ID만.
//   줄어들기만 한다: merge-base 때보다 ID가 늘면 실패.
// - 기준선에 없는 ID에 테스트가 없으면 실패.
// - 기준선에 있는 ID에 테스트가 생기면 "기준선에서 빼라"고 알린다(실패 아님).
// - 요구사항 문서가 없으면(CI처럼 docs/가 없을 때) 이 검사를 건너뛴다.
import fs from "node:fs";
import path from "node:path";
import { git, repoRoot, historyBase, showFile, short } from "../lib/git.mjs";
import { pass, fail, skip } from "../lib/result.mjs";

/** 추적 대상 요구사항 문서. 메인 요구사항 문서에 ID가 붙으면 여기에 더한다. */
export const REQUIREMENT_DOCS = ["docs/learn/requirements.md", "docs/requirements.md"];
export const BASELINE_FILE = "harness/req-trace-baseline.txt";
/** 테스트를 찾는 곳. 하네스 자체 테스트(harness/)는 넣지 않는다. */
export const TEST_ROOTS = ["tests", "apps", "packages"];
const TEST_FILE_RE = /\.(test|spec)\.[cm]?[jt]sx?$/;
const ID_SOURCE = "FR-[A-Z]+-\\d+";
const ID_LINE_RE = new RegExp(`^${ID_SOURCE}$`);
/** 문서에서 요구사항을 정의하는 줄: 줄 처음(제목·목록·굵게 허용)에 오는 ID */
const ID_DEF_RE = new RegExp(`^[ \\t]*(?:#{1,6}[ \\t]+)?(?:[-*+][ \\t]+)?(?:\\*\\*|__)?(${ID_SOURCE})(?![0-9A-Za-z])`, "gm");

/** 요구사항 문서에서 정의된 ID 목록(등장 순서, 중복 제거) */
export function extractRequirementIds(markdown) {
  const ids = [];
  for (const m of markdown.matchAll(ID_DEF_RE)) if (!ids.includes(m[1])) ids.push(m[1]);
  return ids;
}

const containsId = (text, id) => new RegExp(`(?<![0-9A-Za-z])${id}(?![0-9])`).test(text);

/**
 * JS/TS 소스에서 주석을 공백으로 바꾼다. 문자열·템플릿 리터럴·정규식 리터럴 안은 그대로 둔다.
 * 테스트 제목을 찾기 전에 주석 속 describe/test 호출이나 ID를 지우려는 용도라 완전한 파서는 아니다.
 */
export function stripComments(src) {
  let out = "";
  let mode = "code"; // code | sq | dq | tpl | line | block | regex | regexClass
  const tplDepth = []; // 템플릿 ${ } 안의 중괄호 깊이
  let prevSig = ""; // 코드에서 직전 의미 있는 문자(식별자는 "a")
  let prevWord = "";
  let word = "";
  const regexAfterWord = new Set(["return", "typeof", "case", "do", "else", "in", "of", "new", "delete", "void", "throw", "yield", "await", "instanceof"]);

  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    const d = src[i + 1];
    switch (mode) {
      case "code": {
        if (/[A-Za-z0-9_$]/.test(c)) {
          word += c;
          out += c;
          continue;
        }
        if (word) {
          prevSig = "a";
          prevWord = word;
          word = "";
        }
        if (c === "/" && d === "/") {
          mode = "line";
          out += "  ";
          i++;
        } else if (c === "/" && d === "*") {
          mode = "block";
          out += "  ";
          i++;
        } else if (c === "/") {
          const regexOk =
            prevSig === "" || "(,=:[!&|?{};+-*%<>~^".includes(prevSig) || (prevSig === "a" && regexAfterWord.has(prevWord));
          mode = regexOk ? "regex" : "code";
          out += c;
          prevSig = "/";
        } else if (c === "'" || c === '"') {
          mode = c === "'" ? "sq" : "dq";
          out += c;
        } else if (c === "`") {
          mode = "tpl";
          out += c;
        } else if (c === "{") {
          if (tplDepth.length) tplDepth[tplDepth.length - 1]++;
          out += c;
          prevSig = c;
        } else if (c === "}") {
          if (tplDepth.length && tplDepth[tplDepth.length - 1] === 0) {
            tplDepth.pop();
            mode = "tpl";
          } else if (tplDepth.length) {
            tplDepth[tplDepth.length - 1]--;
          }
          out += c;
          prevSig = c;
        } else {
          out += c;
          if (!/\s/.test(c)) prevSig = c;
        }
        break;
      }
      case "sq":
      case "dq": {
        if (c === "\\") {
          out += c + (d ?? "");
          i++;
        } else {
          out += c;
          if ((mode === "sq" && c === "'") || (mode === "dq" && c === '"') || c === "\n") {
            mode = "code";
            prevSig = "a";
            prevWord = "";
          }
        }
        break;
      }
      case "tpl": {
        if (c === "\\") {
          out += c + (d ?? "");
          i++;
        } else if (c === "`") {
          out += c;
          mode = "code";
          prevSig = "a";
          prevWord = "";
        } else if (c === "$" && d === "{") {
          out += "${";
          i++;
          tplDepth.push(0);
          mode = "code";
          prevSig = "{";
        } else {
          out += c;
        }
        break;
      }
      case "line": {
        if (c === "\n") {
          out += "\n";
          mode = "code";
        } else {
          out += " ";
        }
        break;
      }
      case "block": {
        if (c === "*" && d === "/") {
          out += "  ";
          i++;
          mode = "code";
        } else {
          out += c === "\n" ? "\n" : " ";
        }
        break;
      }
      case "regex": {
        if (c === "\\") {
          out += c + (d ?? "");
          i++;
        } else {
          out += c;
          if (c === "[") mode = "regexClass";
          else if (c === "/" || c === "\n") {
            mode = "code";
            prevSig = "a";
            prevWord = "";
          }
        }
        break;
      }
      case "regexClass": {
        if (c === "\\") {
          out += c + (d ?? "");
          i++;
        } else {
          out += c;
          if (c === "]") mode = "regex";
        }
        break;
      }
    }
  }
  return out;
}

// describe / it / test (+ .describe .only .concurrent .sequential .serial .parallel) 의 첫 인자 문자열
const TEST_CALL_RE =
  /(?<![\w$.])(?:describe|it|test)(?:\.(?:describe|only|concurrent|sequential|serial|parallel))*\s*\(\s*(?:"((?:\\.|[^"\\\n])*)"|'((?:\\.|[^'\\\n])*)'|`((?:\\.|[^`\\])*)`)/g;

/** 테스트 소스에서 테스트 제목들(주석 제외) */
export function extractTestTitles(source) {
  const code = stripComments(source);
  return [...code.matchAll(TEST_CALL_RE)].map((m) => m[1] ?? m[2] ?? m[3] ?? "");
}

/** 기준선 파싱. { ids: Set, invalid: string[] } */
export function parseBaseline(text) {
  const ids = new Set();
  const invalid = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (ID_LINE_RE.test(line)) ids.add(line);
    else invalid.push(line);
  }
  return { ids, invalid };
}

async function listTestFiles(root, testRoots, env) {
  const { stdout } = await git(root, ["ls-files", "-z", "-c", "-o", "--exclude-standard", "--", ...testRoots], { env });
  return [...new Set(stdout.split("\0"))]
    .filter((p) => p && TEST_FILE_RE.test(p) && !/(^|\/)(node_modules|dist)\//.test(p))
    .filter((p) => fs.existsSync(path.join(root, p)));
}

/** ID → 그 ID를 이름이나 테스트 제목에 가진 테스트 파일들 */
export function coverage(ids, files) {
  const map = new Map(ids.map((id) => [id, []]));
  for (const { file, source } of files) {
    const base = path.posix.basename(file);
    const titles = extractTestTitles(source);
    for (const id of ids) {
      if (containsId(base, id) || titles.some((t) => containsId(t, id))) map.get(id).push(file);
    }
  }
  return map;
}

export async function checkReqTrace({
  cwd = process.cwd(),
  env = process.env,
  baseRefs,
  docs = REQUIREMENT_DOCS,
  baselineFile = BASELINE_FILE,
  testRoots = TEST_ROOTS,
} = {}) {
  const root = await repoRoot(cwd, env);
  if (!root) return skip("git 저장소가 아님");

  const failures = [];
  const notes = [];

  // 기준선
  const baselinePath = path.join(root, baselineFile);
  const baselineText = fs.existsSync(baselinePath) ? fs.readFileSync(baselinePath, "utf8") : "";
  const baseline = parseBaseline(baselineText);
  if (!fs.existsSync(baselinePath)) notes.push(`기준선 파일 없음(${baselineFile}) — 빈 기준선으로 본다`);
  for (const line of baseline.invalid) failures.push(`기준선에 ID가 아닌 줄: "${line}" (${baselineFile}에는 ID만 적는다)`);

  // 기준선 증가 검사(문서 없이 이력만으로)
  let growthNote;
  const base = await historyBase(root, { env, baseRefs });
  if (!base.ok) {
    growthNote = `기준선 증가 검사 건너뜀: ${base.reason}`;
  } else {
    const prevText = await showFile(root, base.mergeBase, baselineFile, env);
    if (prevText == null) {
      growthNote = `기준선 증가 검사: merge-base ${short(base.mergeBase)}에 기준선이 없음(처음 도입)`;
    } else {
      const prev = parseBaseline(prevText).ids;
      const added = [...baseline.ids].filter((id) => !prev.has(id));
      if (added.length) {
        failures.push(`기준선 ID가 merge-base ${short(base.mergeBase)} 때보다 늘었다: ${added.join(", ")} (기준선은 줄어들기만 한다. 테스트를 쓴다)`);
      }
    }
  }

  // 요구사항 문서
  const presentDocs = docs.filter((d) => fs.existsSync(path.join(root, d)));
  const missingDocs = docs.filter((d) => !presentDocs.includes(d));
  if (presentDocs.length === 0) {
    const reason = `요구사항 문서 없음(${missingDocs.join(", ")})`;
    const extra = growthNote ? [growthNote] : [];
    if (failures.length) return fail(reason, [...failures, ...extra]);
    return skip(reason, extra);
  }
  if (missingDocs.length) notes.push(`없는 요구사항 문서는 건너뜀: ${missingDocs.join(", ")}`);

  const ids = [];
  for (const d of presentDocs) {
    for (const id of extractRequirementIds(fs.readFileSync(path.join(root, d), "utf8"))) {
      if (!ids.includes(id)) ids.push(id);
    }
  }

  const files = (await listTestFiles(root, testRoots, env)).map((file) => ({
    file,
    source: fs.readFileSync(path.join(root, file), "utf8"),
  }));
  const cov = coverage(ids, files);

  const missing = ids.filter((id) => cov.get(id).length === 0 && !baseline.ids.has(id));
  if (missing.length) {
    failures.push(`테스트가 없는 ID(기준선에도 없음): ${missing.join(", ")} — 테스트 제목이나 파일 이름에 ID를 넣는다`);
  }
  for (const id of ids) {
    if (cov.get(id).length && baseline.ids.has(id)) {
      notes.push(`기준선에서 빼라: ${id} — 테스트가 생겼다(${cov.get(id).join(", ")})`);
    }
  }
  const stale = [...baseline.ids].filter((id) => !ids.includes(id));
  if (stale.length) notes.push(`기준선에서 빼라: ${stale.join(", ")} — 요구사항 문서에 없는 ID`);
  if (growthNote) notes.push(growthNote);

  const covered = ids.filter((id) => cov.get(id).length).length;
  const summary = `요구사항 ID ${ids.length}개, 테스트 있음 ${covered}개, 기준선 ${baseline.ids.size}개`;
  if (failures.length) return fail(summary, [...failures, ...notes]);
  return pass(summary, notes);
}
