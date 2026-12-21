// 셸 명령 분석: 파싱 결과에서 실제로 실행될 명령(감싸는 명령을 벗긴 것)과
// 파일 쓰기 대상, 인터프리터에 넘어가는 코드, 환경변수 설정을 모은다.
//
// 잡는 쓰기 경로(HN-08)
//   리다이렉트(>, >>, &>, 2>, >|, <>), tee, sed -i, perl -i, cp/mv/rm/…, dd of=, curl -o/wget -O,
//   git rm/mv/checkout <rev> -- 경로/restore --source/clean/apply, patch, find -delete/-exec,
//   PowerShell Set-Content·Out-File·Remove-Item·Copy-Item·… (별칭 포함)
// 따라 들어가는 경로
//   bash/sh -c, eval, source, cmd /c, powershell -Command/-EncodedCommand/-File, Invoke-Expression,
//   $(…)·`…`·<(…), 스크립트 블록, git 별칭, npx/pnpm exec/env/sudo/xargs 등 감싸는 명령,
//   셸·인터프리터에 표준 입력으로 들어가는 heredoc·here-string·파이프(echo/printf/cat 파일)
// 데이터 heredoc(cat > f <<EOF 등) 본문은 명령으로 보지 않는다. 따옴표 없는 구분자의 본문 안 $(…)는 실행되므로 본다.
import fs from "node:fs";
import path from "node:path";
import { parseScript, SUB } from "./parse.mjs";

export { SUB };

const IS_WIN = process.platform === "win32";
const NULL_DEVICES = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty", "nul", "$null", "null"]);

const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "git-bash"]);
const POWERSHELLS = new Set(["powershell", "pwsh"]);
const INTERPRETERS = new Set(["node", "python", "python3", "py", "perl", "ruby", "php", "deno", "bun", "tsx", "ts-node"]);

/** PowerShell 별칭 → cmdlet(소문자). PowerShell 5.1 기본 별칭 기준(curl·wget·rm·cp 등). */
const PS_ALIAS = {
  sc: "set-content",
  ac: "add-content",
  clc: "clear-content",
  ni: "new-item",
  md: "mkdir",
  rm: "remove-item",
  ri: "remove-item",
  del: "remove-item",
  erase: "remove-item",
  rd: "remove-item",
  rmdir: "remove-item",
  cp: "copy-item",
  copy: "copy-item",
  cpi: "copy-item",
  mv: "move-item",
  move: "move-item",
  mi: "move-item",
  ren: "rename-item",
  rni: "rename-item",
  tee: "tee-object",
  iwr: "invoke-webrequest",
  curl: "invoke-webrequest",
  wget: "invoke-webrequest",
  irm: "invoke-restmethod",
  gc: "get-content",
  cat: "get-content",
  type: "get-content",
  echo: "write-output",
  write: "write-output",
  cd: "set-location",
  sl: "set-location",
  chdir: "set-location",
  pushd: "push-location",
  saps: "start-process",
  start: "start-process",
  iex: "invoke-expression",
  epcsv: "export-csv",
  sp: "set-itemproperty",
  si: "set-item",
};

/** 명령 이름: 경로·.exe·대소문자를 뗀다 */
export function cmdName(word, lang) {
  if (!word) return "";
  let b = word.replace(/\\/g, "/").split("/").pop().toLowerCase();
  b = b.replace(/\.(exe|cmd|bat|com)$/, "");
  if (lang === "ps" && PS_ALIAS[b] && !/\.exe$/i.test(word)) return PS_ALIAS[b];
  return b;
}

/**
 * @param {string} src
 * @param {"bash"|"ps"|"cmd"} lang
 * @param {{cwd: string, root: string, home?: string, env?: object, gitAlias?: (cwd: string, name: string) => string|null}} opts
 */
export function analyzeShell(src, lang, opts) {
  const out = {
    cmds: [], // { argv, name, env, cwd, lang, xargs, stdin }
    writes: [], // { abs, recursive, ignored, via }
    unknownWrites: [], // { raw, via }
    codes: [], // { lang, code, via }
    unknownCode: [], // { via }
    envSets: [], // { name, value, via }
    links: [], // { link, target } 같은 명령 안에서 만든 심볼릭 링크(아직 디스크에 없음)
    fileTexts: new Map(), // 같은 명령에서 리다이렉트로 쓴 파일 → 내용(모르면 null). 키는 fileKey(절대 경로)
    texts: [src], // 분석한 모든 스크립트 원문(디코딩한 것 포함)
  };
  const state = {
    cwd: opts.cwd,
    vars: new Map(),
    lists: new Map(), // for 반복 변수 → 값 목록
    opts: { home: opts.home ?? (process.env.HOME || process.env.USERPROFILE || ""), env: opts.env ?? process.env, ...opts },
  };
  analyzeInto(out, src, lang, state, 0);
  return out;
}

function analyzeInto(out, src, lang, state, depth) {
  if (depth > 8 || !src) return;
  if (depth > 0) out.texts.push(src);
  const { commands, subs } = parseScript(src, lang);
  for (const s of subs) {
    analyzeInto(out, s.text, s.lang, { ...state, vars: new Map(state.vars) }, depth + 1);
  }
  for (let k = 0; k < commands.length; k++) {
    const pc = commands[k];
    const prev = pc.pipeIn ? commands[k - 1] : null;
    handleParsed(out, pc, prev, lang, state, depth);
  }
}

// ─── 값 펼치기 ───────────────────────────────────────────────────────

function expandVars(s, state, lang) {
  const env = state.opts.env;
  const lookup = (name) => {
    if (state.vars.has(name)) return state.vars.get(name);
    const up = name.toUpperCase();
    if (up === "PWD") return state.cwd;
    if (up === "HOME" || up === "USERPROFILE") return state.opts.home;
    if (up === "CLAUDE_PROJECT_DIR") return state.opts.root;
    if (["TEMP", "TMP", "TMPDIR", "LOCALAPPDATA", "APPDATA"].includes(up) && env[name] != null) return env[name];
    if (["TEMP", "TMP", "TMPDIR"].includes(up)) return env.TEMP || env.TMP || env.TMPDIR || null;
    return null;
  };
  if (lang === "ps") {
    s = s.replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (m, n) => lookup(n) ?? m);
    s = s.replace(/\$\{?(HOME|PWD|PSScriptRoot)\}?/gi, (m, n) => (n.toUpperCase() === "PSSCRIPTROOT" ? m : lookup(n) ?? m));
    s = s.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, n) => (state.vars.has(n) ? state.vars.get(n) : m));
  } else if (lang === "cmd") {
    s = s.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (m, n) => lookup(n) ?? m);
  } else {
    s = s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, a, b) => lookup(a || b) ?? m);
  }
  if (s === "~" || s.startsWith("~/") || s.startsWith("~\\")) s = state.opts.home + s.slice(1);
  return s;
}

const MARK_RE = /\uE000(\d+)\uE001/g;

function wordValue(tok, state, lang, depth = 0) {
  return wordInfo(tok, state, lang, depth).value;
}

/**
 * 단어 값과 "값을 모름" 여부. 모름은 원래 토큰 기준이다: 풀지 못한 치환·변수가 있으면 true.
 * 풀어 넣은 치환 출력 안의 `$x` 같은 글자는 글자일 뿐이라 모름으로 치지 않는다(heredoc 커밋 메시지 등).
 */
function wordInfo(tok, state, lang, depth = 0) {
  if (lang !== "ps" && tok.sq && tok.q && !tok.raw.includes("$")) return { value: tok.v, unknown: false }; // 작은따옴표만: 펼치지 않음
  if (!tok.subs?.length || !tok.v.includes(SUB)) {
    const value = expandVars(tok.v, state, lang);
    return { value, unknown: isUnknown(value) };
  }
  // 명령 치환 자리: 출력을 글자 그대로 알 수 있으면(echo·printf·cat heredoc·cat 파일) 그 글로 바꾼다. 모르면 SUB로 둔다.
  let i = 0;
  const marked = tok.v.replace(/\u0000/g, () => `\uE000${i++}\uE001`);
  const expanded = expandVars(marked, state, lang);
  let unknown = isUnknown(expanded.replace(MARK_RE, ""));
  const value = expanded.replace(MARK_RE, (m, n) => {
    const s = tok.subs[Number(n)];
    const r = s && !s.block && depth < 4 ? subOutput(s, state, depth + 1) : null;
    if (r == null) unknown = true;
    return r ?? SUB;
  });
  return { value, unknown };
}

/** $(…)·`…`·PowerShell ( … )의 출력. 글자 그대로 알 수 있는 단일 명령일 때만. 끝 줄바꿈은 셸처럼 뗀다. */
function subOutput(s, state, depth) {
  let parsed;
  try {
    parsed = parseScript(s.text, s.lang);
  } catch {
    return null;
  }
  if (parsed.commands.length !== 1) return null;
  const t = literalOutput(parsed.commands[0], state, s.lang, depth);
  return t == null ? null : t.replace(/[\r\n]+$/, "");
}

/** 값을 알 수 없는 단어(치환·모르는 변수) */
export function isUnknown(v) {
  return v.includes(SUB) || /\$[A-Za-z_{(]/.test(v) || /%[A-Za-z_]+%/.test(v);
}

// ─── 경로 ────────────────────────────────────────────────────────────

/** 셸 단어 → 절대 경로(정규화 전). Git Bash의 /e/... 를 E:/... 로 */
export function toAbs(p, cwd) {
  let s = p;
  if (IS_WIN) {
    const m = s.match(/^\/([a-zA-Z])(\/|$)/);
    if (m) s = `${m[1].toUpperCase()}:/${s.slice(3)}`;
    else if (/^\/tmp(\/|$)/.test(s)) s = path.join(process.env.TEMP || process.env.TMP || "C:/Windows/Temp", s.slice(4));
  }
  return path.resolve(cwd ?? process.cwd(), s);
}

function isAbsLike(p) {
  return path.isAbsolute(p) || /^\/[a-zA-Z](\/|$)/.test(p) || /^[a-zA-Z]:[\\/]/.test(p);
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function hasGlob(s) {
  return /[*?[]/.test(s);
}

function globToRe(seg) {
  let re = "";
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (c === "*") re += ".*";
    else if (c === "?") re += ".";
    else if (c === "[") {
      const e = seg.indexOf("]", i + 1);
      if (e < 0) re += "\\[";
      else {
        re += `[${seg.slice(i + 1, e).replace(/^!/, "^").replace(/\\/g, "\\\\")}]`;
        i = e;
      }
    } else re += c.replace(/[.+^${}()|\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, IS_WIN ? "i" : "");
}

/** 와일드카드가 있는 절대 경로를 실제 파일 목록으로(최대 200개). 와일드카드 없는 경로는 그대로. */
export function expandGlob(abs) {
  if (!hasGlob(abs)) return [abs];
  const parsed = path.parse(abs);
  const segs = abs.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
  let bases = [parsed.root];
  for (const seg of segs) {
    const next = [];
    for (const b of bases) {
      if (!hasGlob(seg)) {
        next.push(path.join(b, seg));
        continue;
      }
      let names = [];
      try {
        names = fs.readdirSync(b);
      } catch {
        continue;
      }
      const re = globToRe(seg);
      for (const nm of names) if (re.test(nm) && (nm[0] !== "." || seg[0] === ".")) next.push(path.join(b, nm));
    }
    bases = next.slice(0, 200);
    if (!bases.length) break;
  }
  return bases.length ? bases : [abs];
}

// ─── 명령 처리 ───────────────────────────────────────────────────────

/**
 * PowerShell·cmd 경로의 구분자 백슬래시를 / 로 바꾼다. 그 셸에서 백슬래시는 escape가 아니라 구분자다.
 * Linux(CI)의 path 모듈은 백슬래시를 구분자로 보지 않아, 바꾸지 않으면 경로 전체가 파일 이름 하나가 된다.
 * Bash 값은 그대로 둔다(Bash에서 백슬래시는 이미 escape로 풀렸고 Linux에서는 파일 이름 글자다).
 */
export function psPath(v, lang) {
  return (lang === "ps" || lang === "cmd") && typeof v === "string" ? v.replace(/\\/g, "/") : v;
}

function addWrite(out, raw0, cwd, via, flags = {}) {
  const raw = psPath(raw0, out.curLang);
  if (raw == null || raw === "") return;
  const lower = raw.toLowerCase();
  if (NULL_DEVICES.has(lower) || /^\/dev\/fd\//.test(raw)) return;
  if (isUnknown(raw) || (cwd == null && !isAbsLike(raw))) {
    out.unknownWrites.push({ raw: cwd == null && !isUnknown(raw) ? `(모르는 폴더)/${raw}` : raw, via });
    return;
  }
  for (const abs of expandGlob(toAbs(raw, cwd))) {
    // noFollow: 경로가 링크(정션·심볼릭 링크)면 링크 자체만 지운다(rm 링크, rmdir 정션) — 대상 쓰기가 아니다
    out.writes.push({ abs, raw, recursive: !!flags.recursive, ignored: flags.ignored ?? !!flags.recursive, via, noFollow: !!flags.noFollow });
  }
}

function readFileText(p, cwd) {
  try {
    const abs = toAbs(p, cwd);
    const st = fs.statSync(abs);
    if (!st.isFile() || st.size > 512 * 1024) return null;
    return fs.readFileSync(abs, "utf8");
  } catch {
    return null;
  }
}

const ESC = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", f: "\f", v: "\v", e: "\x1b", "\\": "\\", "0": "\0" };
const unescape = (s) => s.replace(/\\([ntrabfve\\0])/g, (m, c) => ESC[c]);

/** printf 형식: %s·%b·%d에 나머지 인자, \n 등 escape를 푼다 */
function printfOutput(args) {
  const fmt = args[0] ?? "";
  const rest = args.slice(1);
  let i = 0;
  const one = () =>
    fmt.replace(/%(%|[-+ #0-9.]*[sbdiqcuxXo])/g, (m, f) => {
      if (f === "%") return "%";
      const v = rest[i++] ?? "";
      return f.endsWith("b") ? unescape(v) : v;
    });
  let out = unescape(one());
  while (i < rest.length && /%[-+ #0-9.]*[sbdiqcuxXo]/.test(fmt)) out += unescape(one());
  return out;
}

/** 따옴표 없는 구분자(<<EOF) heredoc 본문에 치환·변수가 있는가(\$는 글자) */
function heredocDynamic(r) {
  if (r.op !== "<<" && r.op !== "<<-") return false;
  if (r.delimQuoted) return false;
  return /(^|[^\\])(\$[A-Za-z_{(]|`)/.test(r.body ?? "");
}

/** 파이프 앞 명령이 내보내는 글을 알 수 있으면 그 글(echo/printf/cat 파일/heredoc) */
function literalOutput(pc, state, lang, depth = 0) {
  if (!pc) return null;
  const argv = pc.words.map((t) => wordValue(t, state, lang, depth));
  if (argv.some((a) => a.includes(SUB))) return null;
  const name = cmdName(argv[0], lang);
  const heredoc = pc.redirects.find((r) => r.op === "<<" || r.op === "<<-" || r.op === "<<<");
  if (name === "printf" && lang !== "ps") return printfOutput(argv.slice(1).filter((a, i) => i > 0 || a !== "--"));
  if (["echo", "write-output"].includes(name)) {
    const flags = [];
    let k = 1;
    if (name === "echo" && lang !== "ps") while (/^-[neE]+$/.test(argv[k] ?? "")) flags.push(argv[k++]);
    const text = argv.slice(k).join(" ");
    const esc = flags.some((f) => f.includes("e")) && !flags.some((f) => f.includes("E"));
    return `${esc ? unescape(text) : text}${flags.some((f) => f.includes("n")) ? "" : "\n"}`;
  }
  if (["cat", "get-content", "type"].includes(name)) {
    if (heredoc && heredocDynamic(heredoc)) return null; // 따옴표 없는 구분자 본문의 $(…)·`…`·$VAR는 실행·치환된다: 글 모름
    if (heredoc) return heredoc.op === "<<<" ? heredoc.target ?? "" : heredoc.body ?? "";
    const files = argv.slice(1).filter((a) => !a.startsWith("-"));
    if (!files.length) return null;
    const texts = files.map((f) => readFileText(psPath(f, lang), state.cwd));
    return texts.every((t) => t != null) ? texts.join("\n") : null;
  }
  return null;
}

/** 같은 명령에서 앞서 쓴 파일이면 그 내용(모르면 null), 아니면 디스크 내용 */
export function fileTextIn(out, p, cwd) {
  if (cwd != null || isAbsLike(p)) {
    const key = fileKey(toAbs(p, cwd));
    if (out.fileTexts.has(key)) return out.fileTexts.get(key);
  }
  return readFileText(p, cwd);
}

export const fileKey = (abs) => (IS_WIN ? abs.replace(/\\/g, "/").toLowerCase() : abs);

function handleParsed(out, pc, prev, lang, state, depth) {
  // addWrite가 이 명령의 셸 문법(경로 구분자)을 알게 한다. 안쪽 스크립트를 분석하고 돌아오면 되돌린다.
  const outerLang = out.curLang;
  out.curLang = lang;
  try {
    handleParsedIn(out, pc, prev, lang, state, depth);
  } finally {
    out.curLang = outerLang;
  }
}

function handleParsedIn(out, pc, prev, lang, state, depth) {
  // for NAME in WORDS / select NAME in WORDS: 반복 변수 값을 기억한다(본문의 $NAME을 값마다 따로 본다)
  if (lang === "bash" && pc.words[0] && !pc.words[0].q && ["for", "select"].includes(pc.words[0].v)) {
    const name = pc.words[1]?.v;
    if (name && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      if (pc.words[2]?.v === "in") {
        const values = pc.words.slice(3).map((t) => wordValue(t, state, lang));
        state.lists.set(name, values);
        state.vars.set(name, values[0] ?? "");
      } else {
        state.lists.delete(name);
        state.vars.set(name, SUB); // for NAME; do … (위치 인자): 값 모름
      }
    }
    return;
  }
  const raws = [...pc.words, ...pc.assigns.map((a) => a.tok), ...pc.redirects.map((r) => r.targetTok)].filter(Boolean).map((t) => t.raw);
  const listVar = [...state.lists.keys()].find((n) => raws.some((r) => new RegExp(`\\$\\{?${n}(?![A-Za-z0-9_])`).test(r)));
  if (listVar) {
    const saved = state.vars.get(listVar);
    const values = state.lists.get(listVar);
    state.lists.delete(listVar);
    for (const v of values.slice(0, 20)) {
      state.vars.set(listVar, v);
      handleParsed(out, pc, prev, lang, state, depth);
    }
    state.lists.set(listVar, values);
    state.vars.set(listVar, saved);
    return;
  }

  const infos = pc.words.map((t) => wordInfo(t, state, lang));
  const argv = infos.map((x) => x.value);
  const unknown = infos.map((x) => x.unknown);
  const env = {};
  for (const a of pc.assigns) {
    const value = expandVars(a.value, state, lang);
    if (!argv.length) {
      state.vars.set(a.name, value);
      out.envSets.push({ name: a.name, value, via: `${a.name}=`, cwd: state.cwd });
    } else {
      env[a.name] = value;
      out.envSets.push({ name: a.name, value, via: `${a.name}=… ${argv[0]}`, cwd: state.cwd });
    }
  }

  // 표준 입력
  let stdin = { kind: "none" };
  for (const r of pc.redirects) {
    const op = r.op;
    const fd = r.fd;
    if (op === "<<" || op === "<<-") stdin = { kind: "heredoc", text: r.body ?? "", dynamic: heredocDynamic(r) };
    else if (op === "<<<") stdin = { kind: "herestring", text: r.target ?? "" };
    else if (op === "<" && r.target) {
      const p = wordValue(r.targetTok, state, lang);
      stdin = { kind: "file", text: isUnknown(p) ? null : fileTextIn(out, p, state.cwd) };
    } else if (op === "<&") {
      /* fd 복제 */
    } else if (op === ">&") {
      // >&2, 2>&1 은 fd 복제. >& file 은 쓰기
      if (r.target && !/^(\d+|-)$/.test(r.target)) addWrite(out, wordValue(r.targetTok, state, lang), state.cwd, `${op} 리다이렉트`);
    } else if ([">", ">>", ">|", "&>", "&>>", "<>"].includes(op)) {
      if (r.targetTok) {
        const p = wordValue(r.targetTok, state, lang);
        addWrite(out, p, state.cwd, `${fd ?? ""}${op} 리다이렉트`);
        // 같은 명령 뒤쪽(git commit -F 등)에서 읽을 수 있게 쓴 내용을 기억한다. 표준 출력이 아니거나 모르면 null.
        if (!isUnknown(p) && (state.cwd != null || isAbsLike(p)) && !NULL_DEVICES.has(p.toLowerCase())) {
          const key = fileKey(toAbs(p, state.cwd));
          const text = fd == null || fd === "1" || op.startsWith("&") ? literalOutput(pc, state, lang) : null;
          const before = op === ">>" || op === "&>>" ? (out.fileTexts.has(key) ? out.fileTexts.get(key) : readFileText(p, state.cwd) ?? "") : "";
          out.fileTexts.set(key, text == null || before == null ? null : before + text);
        }
      }
    }
  }
  if (stdin.kind === "none" && prev) {
    const text = literalOutput(prev, state, lang);
    stdin = text == null ? { kind: "pipe" } : { kind: "pipe", text };
  }

  if (!argv.length) return;

  // PowerShell 대입: $env:X = v / $x = v
  if (lang === "ps") {
    const m0 = pc.words[0].raw.match(/^\$env:([A-Za-z_][A-Za-z0-9_]*)(=.*)?$/i);
    if (m0 && (m0[2] != null || argv[1] === "=")) {
      const value = m0[2] != null ? expandVars(pc.words[0].v.slice(pc.words[0].v.indexOf("=") + 1), state, lang) : argv.slice(2).join(" ");
      out.envSets.push({ name: m0[1], value, via: `$env:${m0[1]} =`, cwd: state.cwd });
      return;
    }
    // 변수 이름은 펼치기 전 글자로 본다(이미 값이 있는 $m을 다시 대입할 때 값으로 바뀌지 않게)
    const m1 = pc.words[0].raw.match(/^\$([A-Za-z_][A-Za-z0-9_]*)(=.*)?$/);
    if (m1 && (m1[2] != null || argv[1] === "=")) {
      // 오른쪽이 명령이면($null = git push …, $x = Remove-Item …) 그 명령을 분석하고, 변수 값은 모름(SUB)
      // 대입 모양: "$p = v"(세 토큰), "$p= v"(등호가 붙고 값은 다음 토큰), "$p=v"·"$p='v'"(한 토큰)
      const w0 = pc.words[0];
      const afterEqRaw = m1[2] != null ? w0.raw.slice(w0.raw.indexOf("=") + 1) : null;
      const inline = afterEqRaw ? expandVars(w0.v.slice(w0.v.indexOf("=") + 1), state, lang) : null;
      const valueIdx = m1[2] == null ? 2 : afterEqRaw === "" ? 1 : null;
      const rhs = valueIdx == null ? [inline, ...argv.slice(1)] : argv.slice(valueIdx);
      const rhsUnknown = valueIdx == null ? null : unknown.slice(valueIdx);
      // 값의 첫 글자(원문): 따옴표·$·숫자·괄호로 시작하면 식(문자열 값), 글자로 시작하면 명령
      const first = valueIdx == null ? afterEqRaw : pc.words[valueIdx]?.raw ?? "";
      const isCommand = rhs.length > 0 && /^[A-Za-z_&.\\/]/.test(first);
      if (isCommand) {
        state.vars.set(m1[1], SUB);
        handleArgv(out, rhs, env, stdin, lang, state, depth, rhsUnknown);
        return;
      }
      state.vars.set(m1[1], rhs.join(" "));
      return;
    }
    const setEnv = pc.words.map((t) => t.raw).join(" ").match(/SetEnvironmentVariable\s*\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*,\s*['"]([^'"]*)['"]/i);
    if (setEnv) out.envSets.push({ name: setEnv[1], value: setEnv[2], via: "SetEnvironmentVariable" });
  }

  handleArgv(out, argv, env, stdin, lang, state, depth, unknown);
}

function shift(a, n = 1) {
  a.splice(0, n);
}

function handleArgv(out, argvIn, envIn, stdin, lang, state, depth, unknownIn = null) {
  const a = argvIn.slice();
  const env = { ...envIn };
  let xargs = false;
  let cwd = state.cwd;
  const opts = state.opts;
  const recurse = (text, l) => analyzeInto(out, text, l, { ...state, cwd, vars: new Map(state.vars) }, depth + 1);
  const code = (l, text, via) => {
    if (text != null) out.codes.push({ lang: l, code: text, via });
  };

  for (let guard = 0; guard < 20 && a.length; guard++) {
    const name = cmdName(a[0], lang);

    if (lang === "ps" && (a[0] === "&" || a[0] === ".")) {
      if (a[0] === "." && a[1] && /\.ps1$/i.test(a[1])) {
        recurse(readFileText(a[1], cwd), "ps");
        return;
      }
      shift(a);
      continue;
    }
    if (name === "env" && lang !== "ps") {
      shift(a);
      while (a.length) {
        if (a[0] === "-u" || a[0] === "--unset") shift(a, 2);
        else if (a[0] === "-C" || a[0] === "--chdir") {
          cwd = toAbs(a[1] ?? ".", cwd);
          shift(a, 2);
        } else if (a[0] === "-S" || a[0] === "--split-string") {
          a.splice(0, 2, ...(a[1] ?? "").split(/\s+/).filter(Boolean));
        } else if (/^-/.test(a[0])) shift(a);
        else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a[0])) {
          const eq = a[0].indexOf("=");
          env[a[0].slice(0, eq)] = a[0].slice(eq + 1);
          out.envSets.push({ name: a[0].slice(0, eq), value: a[0].slice(eq + 1), via: "env" });
          shift(a);
        } else break;
      }
      continue;
    }
    if (name === "cross-env" || name === "cross-env-shell") {
      shift(a);
      while (a.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(a[0])) {
        const eq = a[0].indexOf("=");
        env[a[0].slice(0, eq)] = a[0].slice(eq + 1);
        out.envSets.push({ name: a[0].slice(0, eq), value: a[0].slice(eq + 1), via: name });
        shift(a);
      }
      continue;
    }
    if (name === "sudo" || name === "doas") {
      shift(a);
      while (a.length && a[0].startsWith("-")) shift(a, ["-u", "-g", "-h", "-p", "-C", "-D", "-r", "-t", "-U"].includes(a[0]) ? 2 : 1);
      continue;
    }
    if (["nohup", "time", "command", "builtin", "exec", "winpty", "chronic", "unbuffer", "stdbuf", "nice", "ionice"].includes(name) && lang !== "ps") {
      shift(a);
      while (a.length && a[0].startsWith("-")) shift(a, ["-n", "-o", "-e", "-i", "-c"].includes(a[0]) ? 2 : 1);
      continue;
    }
    if (name === "timeout" && lang !== "ps") {
      shift(a);
      while (a.length && a[0].startsWith("-")) shift(a, ["-s", "-k", "--signal", "--kill-after"].includes(a[0]) ? 2 : 1);
      shift(a); // 시간
      continue;
    }
    if (name === "xargs") {
      shift(a);
      while (a.length && a[0].startsWith("-")) shift(a, ["-I", "-n", "-L", "-P", "-d", "-a", "-E", "-s"].includes(a[0]) ? 2 : 1);
      xargs = true;
      if (!a.length) return;
      continue;
    }
    if (name === "npx" || name === "bunx" || name === "pnpx") {
      shift(a);
      while (a.length && a[0].startsWith("-")) {
        if (a[0] === "-c" || a[0] === "--call") {
          recurse(a[1] ?? "", "bash");
          return;
        }
        shift(a, ["-p", "--package"].includes(a[0]) ? 2 : 1);
      }
      continue;
    }
    if (name === "pnpm" || name === "yarn" || name === "npm") {
      // 전역 옵션 뒤의 exec/dlx/x 만 벗긴다. run·스크립트는 그대로 둔다.
      let j = 1;
      let dir = null;
      while (j < a.length && a[j].startsWith("-")) {
        if (["-C", "--dir", "--prefix", "--cwd"].includes(a[j])) {
          dir = a[j + 1];
          j += 2;
        } else if (["--filter", "-F", "--workspace"].includes(a[j])) j += 2;
        else j += 1;
      }
      if (dir) cwd = toAbs(dir, cwd);
      if (["exec", "dlx", "x"].includes(a[j])) {
        a.splice(0, j + 1);
        while (a.length && a[0].startsWith("-")) {
          if (a[0] === "-c" || a[0] === "--call") {
            recurse(a[1] ?? "", "bash");
            return;
          }
          if (a[0] === "--") {
            shift(a);
            break;
          }
          shift(a, ["--package", "-p"].includes(a[0]) ? 2 : 1);
        }
        continue;
      }
      break;
    }
    if (SHELLS.has(name)) {
      shift(a);
      let codeArg = null;
      let script = null;
      let readStdin = false;
      while (a.length) {
        const x = a[0];
        if (x === "--") {
          shift(a);
          break;
        }
        if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(x)) {
          codeArg = a[1] ?? "";
          shift(a, 2);
          break;
        }
        if (/^-[a-zA-Z]*s[a-zA-Z]*$/.test(x)) {
          readStdin = true;
          shift(a);
          continue;
        }
        if (x === "-o" || x === "+o" || x === "--rcfile" || x === "--init-file") {
          shift(a, 2);
          continue;
        }
        if (/^[-+]/.test(x)) {
          shift(a);
          continue;
        }
        break;
      }
      if (codeArg != null) recurse(codeArg, "bash");
      else if (!readStdin && a.length) {
        script = a[0];
        const t = readFileText(script, cwd);
        if (t != null) recurse(t, "bash");
      } else stdinCode(out, stdin, "bash", name, recurse);
      return;
    }
    if (name === "cmd") {
      const k = a.findIndex((x, i) => i > 0 && /^\/\/?[ck]$/i.test(x));
      if (k > 0) recurse(a.slice(k + 1).join(" "), "cmd");
      else stdinCode(out, stdin, "cmd", name, recurse);
      return;
    }
    if (POWERSHELLS.has(name)) {
      shift(a);
      let handled = false;
      while (a.length) {
        const x = a[0];
        const lx = x.toLowerCase();
        if (/^-(c|co|com|comm|comma|comman|command)$/.test(lx)) {
          const rest = a.slice(1);
          if (rest.length === 1 && rest[0] === "-") stdinCode(out, stdin, "ps", name, recurse);
          else recurse(rest.join(" "), "ps");
          handled = true;
          break;
        }
        if (/^-(e|ec|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)$/.test(lx)) {
          let decoded = "";
          try {
            decoded = Buffer.from(a[1] ?? "", "base64").toString("utf16le");
          } catch {
            /* 무시 */
          }
          out.texts.push(decoded);
          recurse(decoded, "ps");
          handled = true;
          break;
        }
        if (/^-(f|fi|fil|file)$/.test(lx)) {
          if (a[1] === "-") stdinCode(out, stdin, "ps", name, recurse);
          else recurse(readFileText(a[1] ?? "", cwd), "ps");
          handled = true;
          break;
        }
        if (/^-(executionpolicy|ex|ep|windowstyle|w|inputformat|outputformat|of|if|configurationname|workingdirectory|wd|settingsfile)$/.test(lx)) {
          shift(a, 2);
          continue;
        }
        if (x.startsWith("-")) {
          shift(a);
          continue;
        }
        recurse(a.join(" "), "ps");
        handled = true;
        break;
      }
      if (!handled) stdinCode(out, stdin, "ps", name, recurse);
      return;
    }
    if (name === "eval" && lang !== "ps") {
      recurse(a.slice(1).join(" "), "bash");
      return;
    }
    if (name === "invoke-expression") {
      const rest = a.slice(1).filter((x) => !/^-command$/i.test(x));
      if (rest.length) recurse(rest.join(" "), "ps");
      else stdinCode(out, stdin, "ps", name, recurse);
      return;
    }
    if ((name === "source" || name === ".") && lang !== "ps") {
      recurse(readFileText(a[1] ?? "", cwd), "bash");
      return;
    }
    if (name === "start-process") {
      const p = psParams(a.slice(1), ["filepath", "argumentlist", "workingdirectory", "verb", "windowstyle", "redirectstandardoutput", "redirectstandarderror", "redirectstandardinput"]);
      const file = p.named.filepath ?? p.pos[0];
      const args = p.named.argumentlist ?? p.pos[1] ?? "";
      for (const k of ["redirectstandardoutput", "redirectstandarderror"]) if (p.named[k]) addWrite(out, p.named[k], cwd, `Start-Process -${k}`);
      if (!file) return;
      a.splice(0, a.length, file, ...args.split(/[\s,]+/).filter(Boolean));
      continue;
    }
    if (INTERPRETERS.has(name)) {
      interpreter(out, name, a, stdin, cwd, code);
      out.cmds.push({ argv: a, name, env, cwd, lang, xargs, stdin, unknown: alignUnknown(argvIn, unknownIn, a) });
      return;
    }
    if (name === "git" && opts.gitAlias) {
      const g = splitGit(a);
      if (g.sub && !KNOWN_GIT.has(g.sub)) {
        const alias = opts.gitAlias(g.cwd ? toAbs(g.cwd, cwd) : cwd, g.sub);
        if (alias) {
          if (alias.startsWith("!")) {
            recurse(`${alias.slice(1)} ${g.args.map(shQuote).join(" ")}`, "bash");
            return;
          }
          a.splice(g.subIndex, 1, ...alias.split(/\s+/).filter(Boolean));
          continue;
        }
      }
    }
    break;
  }
  if (!a.length) return;

  const name = cmdName(a[0], lang);
  if ((name === "cd" || name === "set-location" || name === "push-location" || name === "pushd" || name === "chdir") && a.length <= 3) {
    const target = psPath(a.slice(1).find((x) => !x.startsWith("-") || x === "-") ?? (lang === "ps" ? null : opts.home), lang);
    // 값을 모르는 폴더로 옮기면(cd "$U/x") 그 뒤 상대 경로 쓰기는 "대상 모름"으로 둔다
    if (target && target !== "-") state.cwd = isUnknown(target) || (cwd == null && !isAbsLike(target)) ? null : toAbs(target, cwd);
    return;
  }
  if (name === "export" && lang !== "ps") {
    for (const x of a.slice(1)) {
      const eq = x.indexOf("=");
      if (eq > 0) {
        state.vars.set(x.slice(0, eq), x.slice(eq + 1));
        out.envSets.push({ name: x.slice(0, eq), value: x.slice(eq + 1), via: "export", cwd: state.cwd });
      }
    }
    return;
  }
  if (lang === "cmd" && name === "set" && a[1]) {
    const eq = a.slice(1).join(" ").indexOf("=");
    if (eq > 0) {
      const s = a.slice(1).join(" ");
      out.envSets.push({ name: s.slice(0, eq).trim(), value: s.slice(eq + 1), via: "set" });
    }
    return;
  }
  if ((name === "set-item" || name === "new-item") && /^env:/i.test(a[1] ?? "")) {
    out.envSets.push({ name: a[1].slice(4), value: a.slice(2).join(" "), via: name });
    return;
  }

  out.cmds.push({ argv: a, name, env, cwd, lang, xargs, stdin, unknown: alignUnknown(argvIn, unknownIn, a) });
  commandWrites(out, a, name, lang, cwd, stdin);
}

/**
 * 감싸는 명령(env·npx·sudo 등)은 앞쪽만 벗기므로 남은 argv가 원래 argv의 뒷부분이면 그 자리의 "모름"을 그대로 쓴다.
 * 별칭 펼치기처럼 모양이 바뀌면 값 글자로 다시 판정한다.
 */
function alignUnknown(argvIn, unknownIn, a) {
  const off = argvIn.length - a.length;
  if (unknownIn && off >= 0 && a.every((x, i) => x === argvIn[off + i])) return unknownIn.slice(off);
  return a.map((x) => isUnknown(x));
}

function shQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/** 셸·인터프리터가 표준 입력을 코드로 읽을 때 */
function stdinCode(out, stdin, l, via, recurse) {
  if (stdin.kind === "none") return;
  if (stdin.text == null) {
    out.unknownCode.push({ via: `${via} (표준 입력)` });
    return;
  }
  if (l === "bash" || l === "ps" || l === "cmd") recurse(stdin.text, l);
  else out.codes.push({ lang: l, code: stdin.text, via: `${via} (표준 입력)` });
}

function interpreter(out, name, a, stdin, cwd, code) {
  const valueOpts = {
    node: ["-r", "--require", "--import", "--input-type", "--loader", "--experimental-loader", "-C", "--conditions", "--env-file", "--inspect-port", "--title"],
    tsx: ["--tsconfig", "--env-file", "--import", "-r", "--require"],
    python: ["-m", "-W", "-X", "-Q"],
  };
  const rest = a.slice(1);
  const stdinAsCode = () => {
    if (stdin.kind === "none") return;
    if (stdin.text == null) out.unknownCode.push({ via: `${name} (표준 입력)` });
    else code(name, stdin.text, `${name} (표준 입력)`);
  };
  if (name === "perl") {
    let inplace = false;
    let codeIdx = -1;
    for (let k = 0; k < rest.length; k++) {
      const x = rest[k];
      if (!x.startsWith("-") || x === "-" || x === "--") break;
      if (/^-[a-zA-Z]*i/.test(x)) inplace = true;
      if (/^-[a-zA-Z]*[eE]$/.test(x)) {
        codeIdx = k + 1;
        code("perl", rest[k + 1] ?? "", "perl -e");
        k++;
      }
    }
    const files = rest.slice(codeIdx >= 0 ? codeIdx + 1 : 0).filter((x) => !x.startsWith("-"));
    if (inplace) for (const f of codeIdx >= 0 ? files : files.slice(1)) addWrite(out, f, cwd, "perl -i");
    if (codeIdx < 0 && !files.length) stdinAsCode();
    return;
  }
  const evalFlags = {
    node: ["-e", "--eval", "-p", "--print"],
    bun: ["-e", "--eval", "-p", "--print"],
    tsx: ["-e", "--eval", "-p", "--print"],
    "ts-node": ["-e", "--eval", "-p", "--print"],
    python: ["-c"],
    python3: ["-c"],
    py: ["-c"],
    ruby: ["-e"],
    php: ["-r"],
    deno: [],
  }[name] ?? [];
  const vopts = valueOpts[name] ?? (name.startsWith("py") ? valueOpts.python : []);
  for (let k = 0; k < rest.length; k++) {
    const x = rest[k];
    const eqForm = x.match(/^(--[a-z-]+)=(.*)$/s);
    if (eqForm && evalFlags.includes(eqForm[1])) {
      code(name, eqForm[2], `${name} ${eqForm[1]}`);
      return;
    }
    if (evalFlags.includes(x)) {
      code(name, rest[k + 1] ?? "", `${name} ${x}`);
      return;
    }
    if (name.startsWith("py") && /^-[A-Za-z]*c/.test(x) && x.length > 2 && !x.startsWith("--")) {
      const after = x.slice(x.indexOf("c") + 1);
      code(name, after || rest[k + 1] || "", `${name} -c`);
      return;
    }
    if (name === "deno" && x === "eval") {
      code(name, rest[k + 1] ?? "", "deno eval");
      return;
    }
    if (x === "-") {
      stdinAsCode();
      return;
    }
    if (vopts.includes(x)) {
      if (name.startsWith("py") && x === "-m") return; // 모듈 실행
      k++;
      continue;
    }
    if (x.startsWith("-")) continue;
    if (name === "deno" && ["run", "test", "task"].includes(x)) continue;
    return; // 스크립트 파일 실행: 내용은 보지 않는다
  }
  stdinAsCode();
}

// ─── git ─────────────────────────────────────────────────────────────

export const KNOWN_GIT = new Set(
  (
    "add am annotate apply archive bisect blame branch bundle cat-file check-attr check-ignore check-mailmap check-ref-format checkout checkout-index cherry cherry-pick citool clean clone column commit commit-graph commit-tree config count-objects credential describe diff diff-files diff-index diff-tree difftool fetch fetch-pack filter-branch filter-repo for-each-ref format-patch fsck gc get-tar-commit-id grep gui hash-object help init instaweb interpret-trailers log ls-files ls-remote ls-tree mailinfo mailsplit maintenance merge merge-base merge-file merge-tree mergetool mktag mktree mv name-rev notes pack-objects pack-refs prune pull push range-diff read-tree rebase reflog remote repack replace request-pull rerere reset restore rev-list rev-parse revert rm send-email shortlog show show-branch show-ref sparse-checkout stash status stripspace submodule switch symbolic-ref tag update-index update-ref var verify-commit verify-pack verify-tag version whatchanged worktree write-tree lfs"
  ).split(" "),
);

/** git [전역 옵션] sub args → { cwd(-C), configs(-c), sub, subIndex, args } */
export function splitGit(argv) {
  const configs = [];
  let cwd = null;
  let gitDir = null;
  let workTree = null;
  let k = 1;
  while (k < argv.length) {
    const x = argv[k];
    const eqv = x.match(/^--(git-dir|work-tree)=(.*)$/s);
    if (eqv) {
      if (eqv[1] === "git-dir") gitDir = eqv[2];
      else workTree = eqv[2];
      k += 1;
    } else if (x === "--git-dir" || x === "--work-tree") {
      if (x === "--git-dir") gitDir = argv[k + 1] ?? "";
      else workTree = argv[k + 1] ?? "";
      k += 2;
    } else if (x === "-C") {
      cwd = cwd && !isAbsLike(argv[k + 1] ?? "") ? path.join(cwd, argv[k + 1] ?? "") : argv[k + 1];
      k += 2;
    } else if (x === "-c") {
      configs.push(argv[k + 1] ?? "");
      k += 2;
    } else if (x.startsWith("--config-env=")) {
      configs.push(x.slice("--config-env=".length));
      k += 1;
    } else if (x === "--config-env") {
      configs.push(argv[k + 1] ?? "");
      k += 2;
    } else if (["--namespace", "--exec-path", "--super-prefix", "--list-cmds"].includes(x)) {
      k += 2;
    } else if (x.startsWith("-")) {
      k += 1;
    } else break;
  }
  return { cwd, gitDir, workTree, configs, sub: argv[k] ?? null, subIndex: k, args: argv.slice(k + 1) };
}

/** 옵션 파싱 도우미: 값을 받는 옵션 목록을 받아 {opts: Map, pos: []} */
function parseOpts(args, valueOpts = [], { stopAtDashDash = true } = {}) {
  const opts = new Map();
  const pos = [];
  let afterDD = false;
  const after = [];
  for (let k = 0; k < args.length; k++) {
    const x = args[k];
    if (afterDD) {
      after.push(x);
      continue;
    }
    if (x === "--" && stopAtDashDash) {
      afterDD = true;
      continue;
    }
    if (x.startsWith("--")) {
      const eq = x.indexOf("=");
      if (eq > 0) opts.set(x.slice(0, eq), x.slice(eq + 1));
      else if (valueOpts.includes(x)) {
        opts.set(x, args[k + 1]);
        k++;
      } else opts.set(x, true);
      continue;
    }
    if (x.startsWith("-") && x.length > 1) {
      // 짧은 옵션 묶음(-rf). 값을 받는 옵션이 묶음 끝이면 다음 인자, 중간이면 나머지 글자.
      for (let j = 1; j < x.length; j++) {
        const f = `-${x[j]}`;
        if (valueOpts.includes(f)) {
          if (j < x.length - 1) opts.set(f, x.slice(j + 1));
          else {
            opts.set(f, args[k + 1]);
            k++;
          }
          break;
        }
        opts.set(f, true);
      }
      continue;
    }
    pos.push(x);
  }
  return { opts, pos, after, hasDD: afterDD };
}

function isHeadRev(r) {
  return r == null || /^(HEAD|@)$/i.test(r);
}

/** 패치 글에서 바뀌는 파일 경로 */
export function patchPaths(text) {
  const paths = new Set();
  for (const line of (text ?? "").split(/\r?\n/)) {
    const m = line.match(/^(?:\+\+\+|---) (?:[ab]\/)?(.+?)(?:\t.*)?$/);
    if (m && m[1] !== "/dev/null") paths.add(m[1].trim());
    const g = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (g) {
      paths.add(g[1]);
      paths.add(g[2]);
    }
  }
  return [...paths];
}

function gitWrites(out, a, cwd, stdin) {
  const g = splitGit(a);
  const base = g.cwd ? toAbs(g.cwd, cwd) : cwd;
  const via = `git ${g.sub}`;
  const args = g.args;
  switch (g.sub) {
    case "rm": {
      const p = parseOpts(args, ["--pathspec-from-file"]);
      const rec = p.opts.has("-r");
      for (const f of [...p.pos, ...p.after]) addWrite(out, f, base, via, { recursive: rec, ignored: false });
      break;
    }
    case "mv": {
      const p = parseOpts(args, []);
      for (const f of [...p.pos, ...p.after]) addWrite(out, f, base, via, { recursive: true, ignored: false });
      break;
    }
    case "restore": {
      const p = parseOpts(args, ["--source", "-s", "--pathspec-from-file", "--conflict"]);
      const source = p.opts.get("--source") ?? p.opts.get("-s");
      const theirs = p.opts.has("--theirs");
      if ((source != null && !isHeadRev(source)) || theirs) {
        for (const f of [...p.pos, ...p.after]) addWrite(out, f, base, `${via} --source=${source ?? "theirs"}`, { recursive: true, ignored: false });
      }
      break;
    }
    case "checkout": {
      const p = parseOpts(args, ["-b", "-B", "--orphan", "--conflict", "--pathspec-from-file"]);
      if (p.opts.has("-b") || p.opts.has("-B") || p.opts.has("--orphan")) break;
      let rev = null;
      let paths = [];
      if (p.hasDD) {
        rev = p.pos[0] ?? null;
        paths = p.after;
      } else if (p.pos.length >= 2) {
        rev = p.pos[0];
        paths = p.pos.slice(1);
      }
      if (p.opts.has("--theirs")) rev = "theirs";
      if (!isHeadRev(rev)) for (const f of paths) addWrite(out, f, base, `${via} ${rev} --`, { recursive: true, ignored: false });
      break;
    }
    case "clean": {
      const p = parseOpts(args, ["-e", "--exclude"]);
      if (p.opts.has("-n") || p.opts.has("--dry-run")) break;
      const ignored = p.opts.has("-x") || p.opts.has("-X");
      const targets = [...p.pos, ...p.after];
      for (const f of targets.length ? targets : ["."]) addWrite(out, f, base, via, { recursive: true, ignored });
      break;
    }
    case "apply": {
      const p = parseOpts(args, ["-p", "-C", "--directory", "--exclude", "--include", "--whitespace", "--build-fake-ancestor"]);
      if (p.opts.has("--check") || p.opts.has("--stat") || p.opts.has("--numstat") || p.opts.has("--summary")) break;
      if (p.opts.has("--cached") && !p.opts.has("--index")) {
        /* 인덱스만: 커밋하면 바뀌므로 쓰기로 본다 */
      }
      const files = [...p.pos, ...p.after];
      const texts = files.length ? files.map((f) => (f === "-" ? stdin.text : readFileText(f, base))) : [stdin.text];
      for (const t of texts) {
        if (t == null) out.unknownWrites.push({ raw: "(패치 내용 모름)", via });
        else for (const f of patchPaths(t)) addWrite(out, f, base, via);
      }
      break;
    }
    case "config": {
      const p = parseOpts(args, ["--file", "-f", "--blob", "--type"]);
      const file = p.opts.get("--file") ?? p.opts.get("-f");
      if (file && p.pos.length >= 2) addWrite(out, file, base, "git config --file");
      break;
    }
    default:
      break;
  }
}

/** PowerShell 매개변수: 이름 있는 것(접두사 허용)과 위치 인자 */
function psParams(args, names) {
  const named = {};
  const pos = [];
  const switches = new Set();
  for (let k = 0; k < args.length; k++) {
    const x = args[k];
    const m = x.match(/^-([A-Za-z]+)(?::(.*))?$/s);
    if (m) {
      const key = m[1].toLowerCase();
      const full = names.find((n) => n === key) ?? names.find((n) => n.startsWith(key));
      if (full) {
        if (m[2] != null) named[full] = m[2];
        else {
          named[full] = args[k + 1];
          k++;
        }
      } else switches.add(key);
      continue;
    }
    pos.push(x);
  }
  return { named, pos, switches };
}

const splitList = (v) => (v == null ? [] : String(v).split(",").map((s) => s.trim()).filter(Boolean));

function commandWrites(out, a0, name, lang, cwd, stdin) {
  // PowerShell·cmd 인자의 경로 구분자 정규화(링크 기록·path.join이 Linux에서도 같게)
  const a = a0.map((x, i) => (i === 0 ? x : psPath(x, lang)));
  const args = a.slice(1);
  const via = name;

  if (lang === "ps") {
    switch (name) {
      case "set-content":
      case "add-content":
      case "clear-content":
      case "out-file":
      case "tee-object":
      case "export-csv":
      case "export-clixml": {
        const p = psParams(args, ["path", "literalpath", "filepath", "value", "encoding", "variable", "inputobject", "width", "delimiter", "stream", "filter", "include", "exclude", "credential"]);
        const target = p.named.path ?? p.named.literalpath ?? p.named.filepath ?? p.pos[0];
        for (const f of splitList(target)) addWrite(out, f, cwd, name);
        return;
      }
      case "new-item":
      case "mkdir": {
        const p = psParams(args, ["path", "name", "itemtype", "value", "target", "credential"]);
        const base = splitList(p.named.path ?? p.pos[0] ?? ".");
        for (const b of base) addWrite(out, p.named.name ? path.join(b, p.named.name) : b, cwd, name);
        const type = String(p.named.itemtype ?? "").toLowerCase();
        if (type === "hardlink") for (const t of splitList(p.named.target ?? p.named.value)) addWrite(out, t, cwd, "New-Item HardLink 대상");
        if (["symboliclink", "junction"].includes(type) && base[0]) {
          const tg = splitList(p.named.target ?? p.named.value)[0];
          const link = p.named.name ? path.join(base[0], p.named.name) : base[0];
          if (tg) out.links.push({ link: toAbs(link, cwd), target: toAbs(tg, cwd) });
        }
        return;
      }
      case "remove-item": {
        const p = psParams(args, ["path", "literalpath", "filter", "include", "exclude", "stream", "credential"]);
        // -Recurse가 없어도 빈 폴더는 지워지므로 늘 하위까지 본다
        for (const f of splitList(p.named.path ?? p.named.literalpath ?? p.pos.join(","))) addWrite(out, f, cwd, name, { recursive: true });
        return;
      }
      case "copy-item":
      case "move-item": {
        const p = psParams(args, ["path", "literalpath", "destination", "filter", "include", "exclude", "credential", "tosession", "fromsession"]);
        const srcs = splitList(p.named.path ?? p.named.literalpath ?? p.pos[0]);
        const dest = p.named.destination ?? p.pos[1] ?? ".";
        const intoDir = /[\\/]$/.test(dest) || isDir(toAbs(dest, cwd)) || srcs.length > 1;
        if (!intoDir) addWrite(out, dest, cwd, name);
        for (const s of srcs) {
          if (intoDir) addWrite(out, path.join(dest, path.basename(s)), cwd, name);
          if (name === "move-item") addWrite(out, s, cwd, name, { recursive: true });
        }
        return;
      }
      case "rename-item": {
        const p = psParams(args, ["path", "literalpath", "newname", "credential"]);
        const src = p.named.path ?? p.named.literalpath ?? p.pos[0];
        const nn = p.named.newname ?? p.pos[1];
        if (src) addWrite(out, src, cwd, name, { recursive: true });
        if (src && nn) addWrite(out, path.join(path.dirname(src), nn), cwd, name);
        return;
      }
      case "expand-archive": {
        const p = psParams(args, ["path", "literalpath", "destinationpath"]);
        addWrite(out, p.named.destinationpath ?? p.pos[1] ?? ".", cwd, name, { recursive: true });
        return;
      }
      case "invoke-webrequest":
      case "invoke-restmethod": {
        const p = psParams(args, ["uri", "outfile", "method", "body", "infile", "headers", "contenttype", "usebasicparsing", "timeoutsec", "credential", "websession", "sessionvariable", "maximumredirection", "useragent", "proxy"]);
        if (p.named.outfile) addWrite(out, p.named.outfile, cwd, name);
        return;
      }
      default:
        break;
    }
    // PowerShell에서 실행한 기본 명령(git.exe, curl.exe 등)은 아래 공통 처리
  }

  if (lang === "cmd") {
    // cmd 스위치는 /S·/Q·/J·/A:H·/MIR처럼 / 하나 뒤 글자들이다. /tmp/x·/e/repo처럼 / 가 또 나오면 경로다
    // (이전에는 / 로 시작하면 전부 스위치로 봐서 POSIX 절대 경로·백슬래시를 바꾼 \x\y 경로가 빠졌다)
    const isSwitch = (x) => /^\/[a-z?][a-z0-9-]*(:[^/]*)?$/i.test(x);
    const opts = args.filter(isSwitch);
    const pos = args.filter((x) => !isSwitch(x));
    const rec = opts.some((o) => /^\/s$/i.test(o));
    switch (name) {
      case "del":
      case "erase":
        for (const f of pos) addWrite(out, f, cwd, name, { recursive: rec });
        return;
      case "rd":
      case "rmdir":
        // /s 없는 rmdir은 빈 폴더나 정션 자체만 지운다
        for (const f of pos) addWrite(out, f, cwd, name, rec ? { recursive: true } : { noFollow: true });
        return;
      case "copy":
      case "xcopy":
      case "robocopy":
      case "move":
        if (pos.length >= 2) addWrite(out, pos[pos.length - 1], cwd, name, { recursive: name !== "copy" });
        if (name === "move") for (const f of pos.slice(0, -1)) addWrite(out, f, cwd, name);
        return;
      case "ren":
      case "rename":
        if (pos[0]) addWrite(out, pos[0], cwd, name);
        if (pos[0] && pos[1]) addWrite(out, path.join(path.dirname(pos[0]), pos[1]), cwd, name);
        return;
      case "mklink":
        if (pos[0]) addWrite(out, pos[0], cwd, name);
        if (pos[0] && pos[1] && !opts.some((o) => /^\/h$/i.test(o))) out.links.push({ link: toAbs(pos[0], cwd), target: toAbs(pos[1], cwd) });
        if (opts.some((o) => /^\/h$/i.test(o)) && pos[1]) addWrite(out, pos[1], cwd, "mklink /H 대상");
        return;
      case "md":
      case "mkdir":
        for (const f of pos) addWrite(out, f, cwd, name);
        return;
      default:
        break;
    }
  }

  switch (name) {
    case "rm":
    case "unlink":
    case "shred":
    case "rmdir":
    case "touch":
    case "mkdir":
    case "truncate": {
      const valueOpts = {
        touch: ["-r", "--reference", "-d", "--date", "-t"],
        mkdir: ["-m", "--mode"],
        truncate: ["-s", "--size", "-r", "--reference"],
      }[name] ?? [];
      const p = parseOpts(args, valueOpts);
      const rec = name === "rm" && (p.opts.has("-r") || p.opts.has("-R") || p.opts.has("--recursive"));
      // rm(-r 없음)·unlink·rmdir은 링크면 링크 자체만 지운다
      const linkSelf = (name === "rm" && !rec) || name === "unlink" || name === "rmdir";
      for (const f of [...p.pos, ...p.after]) addWrite(out, f, cwd, name, { recursive: rec || name === "rmdir", noFollow: linkSelf });
      return;
    }
    case "chmod":
    case "chown":
    case "chgrp": {
      const p = parseOpts(args, ["--reference"]);
      const rec = p.opts.has("-R") || p.opts.has("--recursive");
      for (const f of p.pos.slice(1).concat(p.after)) addWrite(out, f, cwd, name, { recursive: rec });
      return;
    }
    case "tee": {
      const p = parseOpts(args, []);
      for (const f of [...p.pos, ...p.after]) addWrite(out, f, cwd, name);
      return;
    }
    case "sed": {
      let inplace = false;
      let script = false;
      const files = [];
      for (let k = 0; k < args.length; k++) {
        const x = args[k];
        if (x === "--") {
          files.push(...args.slice(k + 1));
          break;
        }
        if (x === "-e" || x === "--expression" || x === "-f" || x === "--file") {
          script = true;
          k++;
          continue;
        }
        if (/^--expression=|^--file=/.test(x)) {
          script = true;
          continue;
        }
        if (x === "--in-place" || x.startsWith("--in-place=")) {
          inplace = true;
          continue;
        }
        if (/^-[a-zA-Z]+/.test(x) && !x.startsWith("--")) {
          const flags = x.slice(1);
          const ii = flags.indexOf("i");
          const ei = flags.indexOf("e");
          if (ii >= 0 && (ei < 0 || ii < ei)) inplace = true;
          if (ei >= 0 && (ii < 0 || ei < ii)) {
            script = true;
            if (ei === flags.length - 1) k++;
          }
          if (/^[a-zA-Z]*f$/.test(flags) && ii < 0) {
            script = true;
            k++;
          }
          continue;
        }
        if (x.startsWith("--")) continue;
        files.push(x);
      }
      if (!inplace) return;
      for (const f of script ? files : files.slice(1)) addWrite(out, f, cwd, "sed -i");
      return;
    }
    case "cp":
    case "mv":
    case "install":
    case "ln":
    case "rsync": {
      const p = parseOpts(args, ["-t", "--target-directory", "-S", "--suffix", "-m", "--mode", "-o", "--owner", "-g", "--group", "-e", "--rsh", "--exclude", "--include", "--filter", "--backup-dir"]);
      const all = [...p.pos, ...p.after];
      if (name === "rsync" && all.some((x) => /^[^/\\:]{2,}:/.test(x))) return; // 원격 rsync는 규칙에서 막는다
      const tdir = p.opts.get("-t") ?? p.opts.get("--target-directory");
      const dest = tdir ?? (all.length >= 2 ? all[all.length - 1] : null);
      const srcs = tdir ? all : all.slice(0, -1);
      const rec = p.opts.has("-r") || p.opts.has("-R") || p.opts.has("-a") || p.opts.has("--recursive") || p.opts.has("--archive") || name === "mv" || name === "rsync";
      const destIsDir = (d) => /[\\/]$/.test(d) || isDir(toAbs(d, cwd)) || srcs.length > 1 || !!tdir;
      const symbolic = p.opts.has("-s") || p.opts.has("--symbolic");
      if (name === "ln" && all.length === 1) {
        addWrite(out, path.basename(all[0]), cwd, name);
        if (!p.opts.has("-s") && !p.opts.has("--symbolic")) addWrite(out, all[0], cwd, "ln(하드 링크) 원본");
        return;
      }
      if (dest == null) return;
      const intoDir = destIsDir(dest);
      if (!intoDir) addWrite(out, dest, cwd, name, { recursive: rec && name !== "ln" });
      for (const s of srcs) {
        const d = intoDir ? path.join(dest, path.basename(s)) : dest;
        if (intoDir) addWrite(out, d, cwd, name, { recursive: rec && name !== "ln" });
        if (name === "mv") addWrite(out, s, cwd, name, { recursive: true });
        if (name === "ln" && !symbolic) addWrite(out, s, cwd, "ln(하드 링크) 원본");
        if (name === "ln" && symbolic && !isUnknown(s) && !isUnknown(d)) {
          out.links.push({ link: toAbs(d, cwd), target: path.isAbsolute(s) ? toAbs(s, cwd) : toAbs(s, path.dirname(toAbs(d, cwd))) });
        }
      }
      return;
    }
    case "dd":
      for (const x of args) if (x.startsWith("of=")) addWrite(out, x.slice(3), cwd, "dd of=");
      return;
    case "curl": {
      const p = parseOpts(args, ["-o", "--output", "--output-dir", "-X", "--request", "-d", "--data", "-H", "--header", "-u", "--user", "-F", "--form", "-T", "--upload-file", "-A", "--user-agent", "-e", "--referer", "-b", "--cookie", "-c", "--cookie-jar", "-m", "--max-time", "-w", "--write-out", "--data-raw", "--data-binary", "--data-urlencode", "--json", "-x", "--proxy", "--connect-timeout", "-K", "--config"]);
      const dir = p.opts.get("--output-dir") ?? ".";
      const o = p.opts.get("-o") ?? p.opts.get("--output");
      // -o /dev/null·NUL은 널 장치(쓰기 아님). 절대 경로는 --output-dir과 합치지 않는다.
      if (o && o !== "-" && !NULL_DEVICES.has(o.toLowerCase())) addWrite(out, isAbsLike(o) ? o : path.join(dir, o), cwd, "curl -o");
      const jar = p.opts.get("-c") ?? p.opts.get("--cookie-jar");
      if (jar && jar !== "-") addWrite(out, jar, cwd, "curl -c");
      if (p.opts.has("-O") || p.opts.has("--remote-name")) {
        for (const u of p.pos) {
          const b = u.split(/[?#]/)[0].split("/").pop();
          if (b) addWrite(out, path.join(dir, b), cwd, "curl -O");
        }
      }
      return;
    }
    case "wget": {
      const p = parseOpts(args, ["-O", "--output-document", "-P", "--directory-prefix", "-o", "--output-file", "-a", "--append-output", "--post-data", "--post-file", "--method", "--body-data", "--header", "-U", "--user-agent"]);
      const o = p.opts.get("-O") ?? p.opts.get("--output-document");
      if (o && o !== "-") addWrite(out, o, cwd, "wget -O");
      const pdir = p.opts.get("-P") ?? p.opts.get("--directory-prefix");
      if (pdir) addWrite(out, pdir, cwd, "wget -P", { recursive: true });
      for (const k of ["-o", "--output-file", "-a", "--append-output"]) if (p.opts.get(k)) addWrite(out, p.opts.get(k), cwd, `wget ${k}`);
      return;
    }
    case "patch": {
      const p = parseOpts(args, ["-i", "--input", "-p", "-d", "--directory", "-o", "--output", "-r", "--reject-file", "-B", "--prefix", "-D", "-F", "--fuzz", "-V", "-z", "--suffix"]);
      if (p.opts.has("--dry-run")) return;
      const dir = p.opts.get("-d") ?? p.opts.get("--directory") ?? ".";
      const input = p.opts.get("-i") ?? p.opts.get("--input") ?? p.pos[1];
      const text = input ? readFileText(input, cwd) : stdin.text;
      if (p.pos[0]) addWrite(out, p.pos[0], cwd, "patch");
      if (text == null && !p.pos[0]) out.unknownWrites.push({ raw: "(패치 내용 모름)", via: "patch" });
      else for (const f of patchPaths(text)) addWrite(out, path.join(dir, f), cwd, "patch");
      const o = p.opts.get("-o") ?? p.opts.get("--output");
      if (o) addWrite(out, o, cwd, "patch -o");
      return;
    }
    case "find": {
      const idx = args.findIndex((x) => /^[-(!]/.test(x));
      const roots = (idx < 0 ? args : args.slice(0, idx)).filter(Boolean);
      const expr = idx < 0 ? [] : args.slice(idx);
      const writes = expr.includes("-delete") || expr.some((x, i) => ["-exec", "-execdir", "-ok", "-okdir"].includes(x) && /^(rm|mv|cp|sed|tee|truncate|shred|unlink|chmod|perl|dd|ln|install)$/.test(cmdName(expr[i + 1] ?? "", "bash")));
      if (writes) for (const r of roots.length ? roots : ["."]) addWrite(out, r, cwd, "find -delete/-exec", { recursive: true });
      const fp = expr.findIndex((x) => x === "-fprint" || x === "-fprintf" || x === "-fls");
      if (fp >= 0 && expr[fp + 1]) addWrite(out, expr[fp + 1], cwd, `find ${expr[fp]}`);
      return;
    }
    case "git":
      gitWrites(out, a, cwd, stdin);
      return;
    default:
      return;
  }
}
