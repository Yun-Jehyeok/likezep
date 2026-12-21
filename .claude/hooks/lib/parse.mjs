// 셸 명령 문자열 → 명령 목록. 실행하지 않고 글자만 본다.
// 완전한 셸 문법이 아니라 훅 판정(쓰기 대상·실행 명령 찾기)에 필요한 만큼만 푼다.
//
// lang
//   "bash" — Bash 도구(Git Bash·sh). 따옴표·escape·$(…)·`…`·heredoc·리다이렉트
//   "ps"   — PowerShell 도구. 백틱 escape, '' escape, here-string(@'…'@), $(…)·(…)·{…} 안쪽, 리다이렉트
//   "cmd"  — cmd.exe /c 안쪽. ^ escape, " 따옴표만
//
// 결과: { commands, subs }
//   commands[i] = { words: Token[], assigns: [{name, value}], redirects: [...], pipeIn: boolean }
//     pipeIn이 true면 바로 앞 명령의 출력이 이 명령의 표준 입력이다.
//   subs = [{ text, lang }] — 명령 치환·스크립트 블록 등 안쪽 스크립트(따로 분석한다)
//   치환 자리는 단어 값에 SUB(\u0000)로 남긴다(값을 알 수 없음).

export const SUB = "\u0000";

export function parseScript(src, lang = "bash") {
  const lex = lang === "ps" ? lexPs(src) : lexSh(src, lang);
  return { commands: buildCommands(lex.tokens, lang), subs: lex.subs };
}

/** src[open]이 여는 괄호일 때 짝이 되는 닫는 괄호 위치(없으면 src.length). 따옴표 안은 센다지 않는다. */
export function findClose(src, open, o = "(", c = ")", lang = "bash") {
  let depth = 0;
  for (let j = open; j < src.length; j++) {
    const ch = src[j];
    if (lang === "ps" && ch === "`") {
      j++;
      continue;
    }
    if (lang !== "ps" && ch === "\\") {
      j++;
      continue;
    }
    if (ch === "'") {
      const e = src.indexOf("'", j + 1);
      if (e < 0) return src.length;
      j = e;
      continue;
    }
    if (ch === '"') {
      let k = j + 1;
      while (k < src.length && src[k] !== '"') {
        if (src[k] === (lang === "ps" ? "`" : "\\")) k++;
        k++;
      }
      j = k;
      continue;
    }
    if (ch === o) depth++;
    else if (ch === c) {
      depth--;
      if (depth === 0) return j;
    }
  }
  return src.length;
}

function findBacktick(src, j) {
  while (j < src.length && src[j] !== "`") {
    if (src[j] === "\\") j++;
    j++;
  }
  return j;
}

const ANSI = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", v: "\v", "\\": "\\", "'": "'", '"': '"' };

/** heredoc 본문(따옴표 없는 구분자)이나 here-string 안의 $(…)·`…`를 찾아 subs에 넣는다. */
function collectSubsFromText(text, lang, subs) {
  for (let j = 0; j < text.length; j++) {
    const ch = text[j];
    if (ch === "\\") {
      j++;
      continue;
    }
    if (ch === "$" && text[j + 1] === "(") {
      if (text[j + 2] === "(") {
        j = findClose(text, j + 1);
        continue;
      }
      const e = findClose(text, j + 1, "(", ")", lang);
      subs.push({ text: text.slice(j + 2, e), lang });
      j = e;
    } else if (lang !== "ps" && ch === "`") {
      const e = findBacktick(text, j + 1);
      subs.push({ text: text.slice(j + 1, e), lang });
      j = e;
    }
  }
}

// ─── bash / cmd ──────────────────────────────────────────────────────

function lexSh(src, lang) {
  const cmd = lang === "cmd";
  const tokens = [];
  const subs = [];
  const n = src.length;
  let w = null;
  let expectDelim = null;
  const pending = [];

  const start = () => {
    if (!w) w = { t: "w", v: "", raw: "", q: false, sq: true };
    return w;
  };
  const end = () => {
    if (!w) return;
    tokens.push(w);
    if (expectDelim) {
      expectDelim.delim = w.v;
      expectDelim.delimQuoted = w.q;
      pending.push(expectDelim);
      expectDelim = null;
    }
    w = null;
  };

  const readBodies = (i) => {
    while (pending.length) {
      const h = pending.shift();
      const lines = [];
      while (i < n) {
        let nl = src.indexOf("\n", i);
        if (nl < 0) nl = n;
        const line = src.slice(i, nl).replace(/\r$/, "");
        i = nl + 1;
        const check = h.strip ? line.replace(/^\t+/, "") : line;
        if (check === h.delim) break;
        lines.push(line);
      }
      h.body = lines.join("\n");
      if (!h.delimQuoted) collectSubsFromText(h.body, "bash", subs);
    }
    return i;
  };

  let i = 0;
  while (i < n) {
    const c = src[i];
    if (c === "\n") {
      end();
      tokens.push({ t: "op", v: "\n" });
      i++;
      if (pending.length) i = readBodies(i);
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      end();
      i++;
      continue;
    }
    if (!cmd && c === "#" && !w) {
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (cmd && c === "^") {
      start();
      w.v += src[i + 1] ?? "";
      w.raw += src.slice(i, i + 2);
      w.q = true;
      i += 2;
      continue;
    }
    if (!cmd && c === "\\") {
      if (src[i + 1] === "\n") {
        i += 2;
        continue;
      }
      start();
      w.v += src[i + 1] ?? "";
      w.raw += src.slice(i, i + 2);
      w.q = true;
      i += 2;
      continue;
    }
    if (!cmd && c === "'") {
      start();
      const j = src.indexOf("'", i + 1);
      const e = j < 0 ? n : j;
      w.v += src.slice(i + 1, e);
      w.raw += src.slice(i, e + 1);
      w.q = true;
      i = e + 1;
      continue;
    }
    if (!cmd && c === "$" && src[i + 1] === "'") {
      start();
      let j = i + 2;
      let s = "";
      while (j < n && src[j] !== "'") {
        if (src[j] === "\\" && j + 1 < n) {
          const d = src[j + 1];
          if (d === "x" && /^[0-9a-fA-F]{1,2}/.test(src.slice(j + 2, j + 4))) {
            const hex = src.slice(j + 2).match(/^[0-9a-fA-F]{1,2}/)[0];
            s += String.fromCharCode(parseInt(hex, 16));
            j += 2 + hex.length;
          } else if (/[0-7]/.test(d)) {
            const oct = src.slice(j + 1).match(/^[0-7]{1,3}/)[0];
            s += String.fromCharCode(parseInt(oct, 8));
            j += 1 + oct.length;
          } else {
            s += ANSI[d] ?? d;
            j += 2;
          }
        } else s += src[j++];
      }
      w.v += s;
      w.raw += src.slice(i, j + 1);
      w.q = true;
      i = j + 1;
      continue;
    }
    if (c === '"') {
      start();
      w.q = true;
      w.sq = false;
      let j = i + 1;
      let s = "";
      while (j < n && src[j] !== '"') {
        const ch = src[j];
        if (!cmd && ch === "\\" && j + 1 < n && '$`"\\\n'.includes(src[j + 1])) {
          if (src[j + 1] !== "\n") s += src[j + 1];
          j += 2;
          continue;
        }
        if (!cmd && ch === "$" && src[j + 1] === "(") {
          if (src[j + 2] === "(") {
            const e = findClose(src, j + 1);
            s += src.slice(j, e + 1);
            j = e + 1;
            continue;
          }
          const e = findClose(src, j + 1);
          const inner = src.slice(j + 2, e);
          if (inner.trim() === "pwd") s += "$PWD";
          else {
            subs.push({ text: inner, lang });
            (w.subs ??= []).push({ text: inner, lang });
            s += SUB;
          }
          j = e + 1;
          continue;
        }
        if (!cmd && ch === "`") {
          const e = findBacktick(src, j + 1);
          subs.push({ text: src.slice(j + 1, e), lang });
          (w.subs ??= []).push({ text: src.slice(j + 1, e), lang });
          s += SUB;
          j = e + 1;
          continue;
        }
        if (!cmd && ch === "$" && src[j + 1] === "{") {
          const e = findClose(src, j + 1, "{", "}");
          s += src.slice(j, e + 1);
          j = e + 1;
          continue;
        }
        s += ch;
        j++;
      }
      w.v += s;
      w.raw += src.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (!cmd && c === "$" && src[i + 1] === "(") {
      start();
      w.sq = false;
      const e = findClose(src, i + 1);
      if (src[i + 2] === "(") {
        w.v += src.slice(i, e + 1);
      } else if (src.slice(i + 2, e).trim() === "pwd") {
        w.v += "$PWD";
        w.sq = false;
      } else {
        subs.push({ text: src.slice(i + 2, e), lang });
        (w.subs ??= []).push({ text: src.slice(i + 2, e), lang });
        w.v += SUB;
      }
      w.raw += src.slice(i, e + 1);
      i = e + 1;
      continue;
    }
    if (!cmd && c === "`") {
      start();
      w.sq = false;
      const e = findBacktick(src, i + 1);
      subs.push({ text: src.slice(i + 1, e), lang });
      (w.subs ??= []).push({ text: src.slice(i + 1, e), lang });
      w.v += SUB;
      w.raw += src.slice(i, e + 1);
      i = e + 1;
      continue;
    }
    if (!cmd && c === "$" && src[i + 1] === "{") {
      start();
      w.sq = false;
      const e = findClose(src, i + 1, "{", "}");
      w.v += src.slice(i, e + 1);
      w.raw += src.slice(i, e + 1);
      i = e + 1;
      continue;
    }
    if (!cmd && (c === "<" || c === ">") && src[i + 1] === "(") {
      end();
      const e = findClose(src, i + 1);
      subs.push({ text: src.slice(i + 2, e), lang });
      tokens.push({ t: "w", v: SUB, raw: src.slice(i, e + 1), q: false, sq: false });
      i = e + 1;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (!cmd && src.startsWith("&>>", i)) {
      end();
      tokens.push({ t: "r", op: "&>>", fd: null });
      i += 3;
      continue;
    }
    if (!cmd && two === "&>") {
      end();
      tokens.push({ t: "r", op: "&>", fd: null });
      i += 2;
      continue;
    }
    if (two === "&&" || two === "||") {
      end();
      tokens.push({ t: "op", v: two });
      i += 2;
      continue;
    }
    if (!cmd && (two === "|&" || two === ";;")) {
      end();
      tokens.push({ t: "op", v: two === "|&" ? "|" : ";" });
      i += 2;
      continue;
    }
    if (c === "|" || c === ";" || c === "&") {
      end();
      tokens.push({ t: "op", v: c === "&" ? ";" : c });
      i++;
      continue;
    }
    if (c === "(" || c === ")") {
      end();
      tokens.push({ t: "op", v: c });
      i++;
      continue;
    }
    if (c === ">" || c === "<") {
      let fd = null;
      if (w && /^\d+$/.test(w.raw)) {
        fd = w.v;
        w = null;
      }
      let op;
      if (!cmd && src.startsWith("<<<", i)) op = "<<<";
      else if (!cmd && src.startsWith("<<-", i)) op = "<<-";
      else if (!cmd && two === "<<") op = "<<";
      else if (two === ">>") op = ">>";
      else if (two === ">|") op = ">|";
      else if (two === ">&") op = ">&";
      else if (two === "<&") op = "<&";
      else if (two === "<>") op = "<>";
      else op = c;
      end();
      const tok = { t: "r", op, fd };
      tokens.push(tok);
      i += op.length;
      if (op === "<<" || op === "<<-") {
        tok.strip = op === "<<-";
        expectDelim = tok;
      }
      continue;
    }
    start();
    w.v += c;
    w.raw += c;
    i++;
  }
  end();
  for (const h of pending) h.body = "";
  return { tokens, subs };
}

// ─── PowerShell ──────────────────────────────────────────────────────

function lexPs(src) {
  const tokens = [];
  const subs = [];
  const n = src.length;
  let w = null;
  const start = () => {
    if (!w) w = { t: "w", v: "", raw: "", q: false, sq: true };
    return w;
  };
  const end = () => {
    if (w) tokens.push(w);
    w = null;
  };
  const PS_ESC = { n: "\n", t: "\t", r: "\r", 0: "\0", a: "\x07", b: "\b", f: "\f", v: "\v" };

  let i = 0;
  while (i < n) {
    const c = src[i];
    if (c === "\n") {
      end();
      tokens.push({ t: "op", v: "\n" });
      i++;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      end();
      i++;
      continue;
    }
    if (c === "<" && src[i + 1] === "#") {
      const e = src.indexOf("#>", i + 2);
      i = e < 0 ? n : e + 2;
      continue;
    }
    if (c === "#" && !w) {
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (c === "`") {
      if (src[i + 1] === "\n" || (src[i + 1] === "\r" && src[i + 2] === "\n")) {
        i += src[i + 1] === "\r" ? 3 : 2;
        continue;
      }
      start();
      const d = src[i + 1] ?? "";
      w.v += PS_ESC[d] ?? d;
      w.raw += src.slice(i, i + 2);
      w.q = true;
      i += 2;
      continue;
    }
    if (c === "-" && src.startsWith("--%", i) && !w) {
      // stop-parsing: 줄 끝까지 공백으로만 나눈다
      let nl = src.indexOf("\n", i);
      if (nl < 0) nl = n;
      for (const part of src.slice(i + 3, nl).split(/\s+/).filter(Boolean)) {
        tokens.push({ t: "w", v: part.replace(/^"(.*)"$/, "$1"), raw: part, q: true, sq: false });
      }
      i = nl;
      continue;
    }
    if (c === "@" && (src[i + 1] === "'" || src[i + 1] === '"') && /^\r?\n/.test(src.slice(i + 2, i + 4))) {
      // here-string
      const qch = src[i + 1];
      const bodyStart = src.indexOf("\n", i) + 1;
      const re = new RegExp(`\\r?\\n${qch}@`, "g");
      re.lastIndex = bodyStart - 1;
      const m = re.exec(src);
      const bodyEnd = m ? m.index : n;
      const body = src.slice(bodyStart, bodyEnd);
      if (qch === '"') collectSubsFromText(body, "ps", subs);
      start();
      w.v += body;
      w.raw += src.slice(i, m ? m.index + m[0].length : n);
      w.q = true;
      w.sq = qch === "'";
      i = m ? m.index + m[0].length : n;
      continue;
    }
    if (c === "'") {
      start();
      let j = i + 1;
      let s = "";
      while (j < n) {
        if (src[j] === "'" && src[j + 1] === "'") {
          s += "'";
          j += 2;
          continue;
        }
        if (src[j] === "'") break;
        s += src[j++];
      }
      w.v += s;
      w.raw += src.slice(i, j + 1);
      w.q = true;
      i = j + 1;
      continue;
    }
    if (c === '"') {
      start();
      w.q = true;
      w.sq = false;
      let j = i + 1;
      let s = "";
      while (j < n) {
        const ch = src[j];
        if (ch === '"' && src[j + 1] === '"') {
          s += '"';
          j += 2;
          continue;
        }
        if (ch === '"') break;
        if (ch === "`" && j + 1 < n) {
          s += PS_ESC[src[j + 1]] ?? src[j + 1];
          j += 2;
          continue;
        }
        if (ch === "$" && src[j + 1] === "(") {
          const e = findClose(src, j + 1, "(", ")", "ps");
          subs.push({ text: src.slice(j + 2, e), lang: "ps" });
          (w.subs ??= []).push({ text: src.slice(j + 2, e), lang: "ps" });
          s += SUB;
          j = e + 1;
          continue;
        }
        s += ch;
        j++;
      }
      w.v += s;
      w.raw += src.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if ((c === "$" || c === "@") && src[i + 1] === "(") {
      start();
      w.sq = false;
      const e = findClose(src, i + 1, "(", ")", "ps");
      subs.push({ text: src.slice(i + 2, e), lang: "ps" });
      (w.subs ??= []).push({ text: src.slice(i + 2, e), lang: "ps" });
      w.v += SUB;
      w.raw += src.slice(i, e + 1);
      i = e + 1;
      continue;
    }
    if (c === "@" && src[i + 1] === "{") {
      // 해시테이블: 값으로만 본다
      start();
      w.sq = false;
      const e = findClose(src, i + 1, "{", "}", "ps");
      (w.subs ??= []).push({ text: "", lang: "ps", block: true });
      w.v += SUB;
      w.raw += src.slice(i, e + 1);
      i = e + 1;
      continue;
    }
    if (c === "(" || c === "{") {
      const close = c === "(" ? ")" : "}";
      const e = findClose(src, i, c, close, "ps");
      subs.push({ text: src.slice(i + 1, e), lang: "ps" });
      start();
      w.sq = false;
      // ( … )는 값(명령 출력)이라 풀 수 있으면 풀고, { … }(스크립트 블록)는 값으로 풀지 않는다
      (w.subs ??= []).push({ text: src.slice(i + 1, e), lang: "ps", block: c === "{" });
      w.v += SUB;
      w.raw += src.slice(i, e + 1);
      i = e + 1;
      continue;
    }
    if (c === "$" && src[i + 1] === "{") {
      start();
      w.sq = false;
      const e = findClose(src, i + 1, "{", "}", "ps");
      w.v += src.slice(i, e + 1);
      w.raw += src.slice(i, e + 1);
      i = e + 1;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      end();
      tokens.push({ t: "op", v: two });
      i += 2;
      continue;
    }
    if (c === "|" || c === ";") {
      end();
      tokens.push({ t: "op", v: c });
      i++;
      continue;
    }
    if (c === "&") {
      // 호출 연산자(& cmd)는 단어로, 끝의 &(백그라운드)는 구분자로
      end();
      const rest = src.slice(i + 1).match(/^[ \t]*(.?)/)[1];
      if (rest && rest !== "\n" && rest !== ";" && rest !== "|") tokens.push({ t: "w", v: "&", raw: "&", q: false, sq: true });
      else tokens.push({ t: "op", v: ";" });
      i++;
      continue;
    }
    if (c === ">" || (c === "<" && !w)) {
      let fd = null;
      if (w && /^(\d+|\*)$/.test(w.raw)) {
        fd = w.v;
        w = null;
      }
      let op;
      if (two === ">>") op = ">>";
      else if (two === ">&") op = ">&";
      else op = c;
      end();
      tokens.push({ t: "r", op, fd });
      i += op.length;
      continue;
    }
    start();
    w.v += c;
    w.raw += c;
    i++;
  }
  end();
  return { tokens, subs };
}

// ─── 명령 조립 ───────────────────────────────────────────────────────

/** 명령 자리에서 건너뛰는 bash 예약어. for·select·case는 남겨 두고 analyze에서 반복 변수만 읽는다. */
const SH_KEYWORDS = new Set(["if", "then", "else", "elif", "fi", "while", "until", "do", "done", "!", "{", "}", "esac", "time", "coproc"]);

function buildCommands(tokens, lang) {
  const cmds = [];
  let cur = newCmd();
  let pipeNext = false;

  function newCmd() {
    return { words: [], assigns: [], redirects: [], pipeIn: false };
  }
  function flush(isPipe) {
    if (cur.words.length || cur.redirects.length || cur.assigns.length) {
      cur.pipeIn = pipeNext;
      cmds.push(cur);
      pipeNext = isPipe;
    } else if (!isPipe) {
      pipeNext = false;
    }
    cur = newCmd();
  }

  let skipName = false;
  for (let k = 0; k < tokens.length; k++) {
    const tk = tokens[k];
    if (tk.t === "op") {
      flush(tk.v === "|");
      continue;
    }
    // bash 예약어: 명령 자리(첫 단어)의 then·do·else·if·while·!·{ 등은 명령 이름이 아니다. 그 뒤 단어가 명령 시작이다.
    // function f { … } / function f() { … } 는 이름까지 건너뛰고 본문을 이어서 읽는다(f() { … }는 ( )가 구분자라 그대로 된다).
    if (lang === "bash" && tk.t === "w" && !tk.q && cur.words.length === 0 && cur.assigns.length === 0 && cur.redirects.length === 0) {
      if (skipName) {
        skipName = false;
        continue;
      }
      if (SH_KEYWORDS.has(tk.v)) continue;
      if (tk.v === "function") {
        skipName = true;
        continue;
      }
    }
    skipName = false;
    if (tk.t === "r") {
      const next = tokens[k + 1];
      let target = null;
      if (next && next.t === "w") {
        target = next;
        k++;
      }
      cur.redirects.push({
        op: tk.op,
        fd: tk.fd,
        target: target ? target.v : null,
        targetTok: target,
        body: tk.body,
        delimQuoted: tk.delimQuoted,
      });
      continue;
    }
    if (lang !== "ps" && cur.words.length === 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tk.raw)) {
      const eq = tk.v.indexOf("=");
      cur.assigns.push({ name: tk.v.slice(0, eq), value: tk.v.slice(eq + 1), tok: tk });
      continue;
    }
    cur.words.push(tk);
  }
  flush(false);
  return cmds;
}
