// 훅 판정 함수. 입력 JSON → { code, stdout, stderr }. 훅 스크립트(.claude/hooks/*.mjs)는 이 함수를 부르고
// 결과를 그대로 내보낸다. 테스트(harness/test/hooks.test.mjs)는 같은 함수를 프로세스 안에서 부르고,
// 일부 케이스는 실제 스크립트를 띄워 exit code를 본다.
//
// Claude Code 훅 사양(PreToolUse): exit 2 = 도구 호출을 막고 stderr를 Claude에게 보여 줌.
// exit 0 + stdout JSON {hookSpecificOutput:{permissionDecision:"ask"}} = 사용자 확인. exit 1은 막지 않음.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { makeContext, evaluateShell, evaluateShellRole, prodReadDecision, globalPathReasons, rolePathReasons, relIn, ROLES, PROD_HOST_RE } from "./rules.mjs";

export const ALLOW = Object.freeze({ code: 0, stdout: "", stderr: "" });

/** 막는다(exit 2). 항목마다 이유와 대신 할 일. */
export function denyResult(hook, items) {
  const lines = [`[하네스 훅 ${hook}] 막았습니다.`];
  for (const it of items) {
    lines.push(`- [${it.id}] ${it.why}`);
    if (it.instead) lines.push(`  대신: ${it.instead}`);
  }
  return { code: 2, stdout: "", stderr: `${lines.join("\n")}\n` };
}

/** 사용자 확인(메인 세션의 운영 대상 읽기) */
export function askResult(reason) {
  return {
    code: 0,
    stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: reason } }),
    stderr: "",
  };
}

// ─── Bash|PowerShell (모든 세션) ─────────────────────────────────────

/** 커밋 전 검사. 테스트는 HARNESS_HOOK_CHECK_CMD로 바꾼다(훅 프로세스 환경이라 명령으로는 못 바꾼다). */
function runCheck(ctx) {
  const cmd = ctx.env.HARNESS_HOOK_CHECK_CMD || "pnpm check";
  const env = { ...ctx.env };
  // qa 커밋은 스테이징한 인수 테스트를 함께 올리므로, 커밋 전 검사에서 "커밋하지 않은 보호 경로 변경"은 보지 않는다.
  if (ctx.isQa) env.HARNESS_PRECOMMIT_QA = "1";
  else delete env.HARNESS_PRECOMMIT_QA;
  const r = spawnSync(cmd, { cwd: ctx.root, shell: true, encoding: "utf8", env, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, output: `${r.stdout ?? ""}${r.stderr ?? ""}`, cmd };
}

export function shellHook(input, env = process.env) {
  const hook = "pre-bash";
  const command = input?.tool_input?.command;
  if (typeof command !== "string" || !command.trim()) return ALLOW;
  const lang = input.tool_name === "PowerShell" ? "ps" : "bash";
  const ctx = makeContext(input, env);

  const res = evaluateShell(command, lang, ctx);
  const decision = prodReadDecision(res.ask, ctx);
  const deny = [...res.deny, ...(decision?.deny ?? [])];
  if (deny.length) return denyResult(hook, deny);

  // 정션·GIT_DIR 등으로 이 저장소를 대상으로 하는 커밋도 검사한다(rules.gitTargetsRepo)
  if (res.commits.some((c) => c.inRepo)) {
    const r = runCheck(ctx);
    if (!r.ok) {
      const tail = r.output.split(/\r?\n/).filter(Boolean).slice(-40).join("\n");
      return denyResult(hook, [
        {
          id: "precommit-check",
          why: `커밋 전 검사(${r.cmd})가 실패했습니다.\n${tail}`,
          instead: "위 오류를 고친 뒤 다시 커밋하세요. 인수 테스트 보호 실패면 tests/acceptance/ 변경을 되돌리거나 qa에게 넘기세요.",
        },
      ]);
    }
  }
  if (decision?.ask) return askResult(decision.ask);
  return ALLOW;
}

// ─── Edit|Write|MultiEdit|NotebookEdit (모든 세션) ───────────────────

function editTarget(input) {
  const ti = input?.tool_input ?? {};
  const file = ti.file_path ?? ti.notebook_path ?? null;
  let content = ti.content ?? ti.new_string ?? ti.new_source ?? "";
  if (Array.isArray(ti.edits)) content = ti.edits.map((e) => e?.new_string ?? "").join("\n");
  return { file, content: String(content) };
}

/** CLAUDE.md 절대 규칙 1·4·5(아키텍처) */
export function architectureReasons(rel, content) {
  const reasons = [];
  if (rel == null) return reasons;
  if (rel.startsWith("apps/room/src/game/")) {
    if (/from\s+['"]react(-dom)?(\/[^'"]*)?['"]/.test(content) || /import\s+React\b/.test(content) || /require\s*\(\s*['"]react(-dom)?['"]/.test(content)) {
      reasons.push({
        id: "arch-game-react",
        why: `apps/room/src/game/ 에서 React를 import할 수 없습니다(${rel}). game/은 PixiJS·순수 로직만 둡니다.`,
        instead: "React 쪽(apps/room/src/components 등)에서 game/을 부르고, 상태는 콜백·이벤트로 넘기세요.",
      });
    }
  }
  if (rel.startsWith("apps/server/src/rooms/logic/")) {
    if (/from\s+['"](@colyseus\/[^'"]+|colyseus)['"]/.test(content) || /require\s*\(\s*['"](@colyseus\/|colyseus)/.test(content)) {
      reasons.push({
        id: "arch-logic-colyseus",
        why: `apps/server/src/rooms/logic/ 에서 Colyseus를 import할 수 없습니다(${rel}). logic/은 순수 함수만 둡니다.`,
        instead: "Colyseus 의존 코드는 rooms/ 의 Room 클래스에 두고, logic/에는 입력·출력만 받는 함수를 두세요.",
      });
    }
  }
  if (rel.startsWith("apps/server/src/") && !rel.startsWith("apps/server/src/db/") && rel !== "apps/server/src/db.ts") {
    if (/from\s+['"]@prisma\/client['"]/.test(content) || /new\s+PrismaClient\s*\(/.test(content) || /require\s*\(\s*['"]@prisma\/client['"]/.test(content)) {
      reasons.push({
        id: "arch-prisma-outside-db",
        why: `@prisma/client를 db/ 밖에서 직접 쓸 수 없습니다(${rel}).`,
        instead: "apps/server/src/db/ 에 리포지토리 함수를 만들고 그것을 부르세요.",
      });
    }
  }
  return reasons;
}

export function editHook(input, env = process.env) {
  const { file, content } = editTarget(input);
  if (!file) return ALLOW;
  const ctx = makeContext(input, env);
  const abs = path.resolve(ctx.cwd, file);
  const reasons = [...globalPathReasons({ abs, recursive: false, via: input.tool_name }, ctx), ...architectureReasons(relIn(abs, ctx.root), content)];
  return reasons.length ? denyResult("pre-edit", reasons) : ALLOW;
}

// ─── WebFetch·MCP 브라우저 (모든 세션) ───────────────────────────────

const URL_KEYS = /^(url|uri|href|link|target_url|page_url)$/i;
// 브라우저·요청 도구는 URL 키 말고 코드·함수 문자열(browser_run_code_unsafe의 code, browser_evaluate의 function 등)로도 운영 주소에 닿는다
const BROWSER_TOOL_RE = /^WebFetch$|playwright|browser|chrome|puppeteer|fetch|http|request|curl/i;

function urls(value, key = "", out = [], all = false) {
  if (typeof value === "string") {
    if (all || URL_KEYS.test(key) || /^https?:\/\//i.test(value)) out.push(value);
  } else if (Array.isArray(value)) value.forEach((v) => urls(v, key, out, all));
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) urls(v, k, out, all);
  return out;
}

export function webHook(input, env = process.env) {
  const all = BROWSER_TOOL_RE.test(String(input?.tool_name ?? ""));
  const hits = urls(input?.tool_input ?? {}, "", [], all).filter((u) => PROD_HOST_RE.test(u));
  if (!hits.length) return ALLOW;
  const ctx = makeContext(input, env);
  const d = prodReadDecision([{ what: `${input.tool_name} ${hits[0].length > 120 ? `${hits[0].slice(0, 120)}…` : hits[0]}` }], ctx);
  if (d?.deny) return denyResult("pre-web", d.deny);
  if (d?.ask) return askResult(d.ask);
  return ALLOW;
}

// ─── 역할별(에이전트 frontmatter) ────────────────────────────────────

export function roleHook(role, input, env = process.env) {
  const r = String(role ?? "").toLowerCase();
  if (!ROLES[r]) return { code: 1, stdout: "", stderr: `[하네스 훅 role-guard] 알 수 없는 역할 "${role}" — 검사하지 않음\n` };
  const ctx = makeContext(input, env);
  const ti = input?.tool_input ?? {};
  let reasons = [];
  if (input.tool_name === "Bash" || input.tool_name === "PowerShell") {
    if (typeof ti.command !== "string") return ALLOW;
    const { analysis } = evaluateShell(ti.command, input.tool_name === "PowerShell" ? "ps" : "bash", ctx);
    reasons = evaluateShellRole(r, analysis, ctx);
  } else {
    const file = ti.file_path ?? ti.notebook_path;
    if (!file) return ALLOW;
    reasons = rolePathReasons(r, { abs: path.resolve(ctx.cwd, file), recursive: false, via: input.tool_name }, ctx);
  }
  return reasons.length ? denyResult("role-guard", reasons) : ALLOW;
}
