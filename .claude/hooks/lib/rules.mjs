// 하네스 훅 판정 규칙 (#57, HN-06~10). 훅 스크립트(pre-bash·pre-edit·pre-web·role-guard)가 쓴다.
// 판정 결과 항목: { id, why, instead } — id는 테스트·로그에서 규칙을 가리키는 짧은 이름.
// 근거: docs/decisions.md 2026-11-23 결정 6(운영 영향 명령), 결정 1(공개 저장소), harness-setup-prompt.md 3단계.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeShell, splitGit, cmdName, toAbs } from "./analyze.mjs";

const IS_WIN = process.platform === "win32";
const HOOK_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const MIGRATIONS_DIR = "apps/server/prisma/migrations";
export const PROTECTED_BRANCHES = new Set(["master", "main"]);
const PROD_HOST_RE = /\b(?:[a-z0-9-]+\.)*like-zep\.shop\b/i;
const LOCAL_HOSTS = new Set(["", "localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0", "host.docker.internal", "postgres", "db"]);

// ─── 문맥 ────────────────────────────────────────────────────────────

/** 훅 입력 → 판정 문맥. 루트는 CLAUDE_PROJECT_DIR(Claude Code가 설정), 없으면 이 파일 기준. */
export function makeContext(input = {}, env = process.env) {
  const root = realish(path.resolve(env.CLAUDE_PROJECT_DIR || path.join(HOOK_DIR, "..", "..")));
  const cwd = input.cwd ? path.resolve(input.cwd) : root;
  const agentType = String(input.agent_type ?? "").trim();
  const home = env.USERPROFILE || env.HOME || os.homedir();
  return {
    root,
    cwd,
    home,
    agentType,
    isSubagent: agentType !== "",
    isQa: agentType.toLowerCase() === "qa",
    env,
    cache: new Map(),
  };
}

function cached(ctx, key, fn) {
  if (!ctx.cache.has(key)) ctx.cache.set(key, fn());
  return ctx.cache.get(key);
}

/** git 읽기 명령. 판정 중에는 저장소가 바뀌지 않으므로 같은 질의는 한 번만 실행한다. */
const gitMemo = new Map();
export function gitSync(cwd, args, env = process.env) {
  const key = [cwd ?? "", env.GIT_CONFIG_GLOBAL ?? "", env.GIT_DIR ?? "", ...args].join("\0");
  if (gitMemo.has(key)) return gitMemo.get(key);
  const r = spawnSync("git", ["-c", "core.quotePath=false", ...args], { cwd: cwd ?? undefined, env, encoding: "utf8", windowsHide: true, timeout: 15000 });
  const res = { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  gitMemo.set(key, res);
  return res;
}

// ─── 경로 ────────────────────────────────────────────────────────────

const k = (p) => (IS_WIN ? p.replace(/\\/g, "/").toLowerCase() : p);

/** 있는 데까지 realpath로 풀고 나머지를 붙인다(심볼릭 링크·정션 해소) */
export function realish(abs) {
  let cur = abs;
  const rest = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(cur), ...rest.reverse());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

/** root 안이면 posix 상대 경로('' = root), 밖이면 null */
export function relIn(abs, root) {
  const a = k(path.resolve(abs));
  const r = k(path.resolve(root));
  if (a === r) return "";
  const rs = r.endsWith("/") ? r : `${r}/`;
  if (!a.startsWith(rs)) return null;
  return path.resolve(abs).replace(/\\/g, "/").slice(rs.length);
}

const inside = (rel, dir) => rel === dir.replace(/\/$/, "") || `${rel}/`.startsWith(dir.endsWith("/") ? dir : `${dir}/`);
/** rel이 dir의 조상(또는 같음)인가 — 하위까지 지우는 대상이 dir을 품는지 */
const contains = (rel, dir) => rel === "" || `${dir}/`.startsWith(`${rel}/`);

export function isEnvFile(base) {
  const b = base.toLowerCase();
  return /^\.env(\.|$)/.test(b) && b !== ".env.example";
}

/** 저장소의 .env* 파일(node_modules·.git·dist 제외, 깊이 5) */
function envFiles(ctx) {
  return cached(ctx, "envFiles", () => {
    const found = [];
    const walk = (dir, depth) => {
      let ents = [];
      try {
        ents = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of ents) {
        if (e.isDirectory()) {
          if (depth < 5 && !["node_modules", ".git", "dist", ".pnpm-store", "test-results", "e2e-report"].includes(e.name)) walk(path.join(dir, e.name), depth + 1);
        } else if (isEnvFile(e.name)) found.push(path.join(dir, e.name));
      }
    };
    walk(ctx.root, 0);
    return found;
  });
}

/**
 * 기존 마이그레이션 이름들 = 기준 브랜치(origin/master, 없으면 master)에 이미 있는 것.
 * 이 브랜치에서 새로 만든 마이그레이션은 기준 브랜치에 없으므로 고칠 수 있다.
 * 기준 브랜치가 없으면 HEAD, git이 없으면 디스크에 있는 것 전부.
 */
export function existingMigrations(ctx) {
  return cached(ctx, "migrations", () => {
    for (const ref of ["origin/master", "master", "HEAD"]) {
      const r = gitSync(ctx.root, ["ls-tree", "--name-only", `${ref}:${MIGRATIONS_DIR}`], ctx.env);
      if (r.code === 0) return new Set(r.stdout.split("\n").map((x) => x.trim()).filter(Boolean));
      if (/not a git repository/i.test(r.stderr)) break;
      if (ref !== "HEAD" && gitSync(ctx.root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], ctx.env).code === 0) return new Set();
    }
    try {
      return new Set(fs.readdirSync(path.join(ctx.root, MIGRATIONS_DIR)));
    } catch {
      return new Set();
    }
  });
}

/** 하드 링크로 같은 파일을 가리키는 보호 후보 경로 */
function hardlinkAliases(real, ctx, extraDirs = []) {
  let st;
  try {
    st = fs.statSync(real, { bigint: true });
  } catch {
    return [];
  }
  if (!st.isFile() || st.nlink < 2n) return [];
  const cands = [...envFiles(ctx)];
  const walk = (dir, depth) => {
    let ents = [];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory() && depth < 6) walk(p, depth + 1);
      else if (e.isFile()) cands.push(p);
    }
  };
  for (const d of [MIGRATIONS_DIR, ...extraDirs]) walk(path.join(ctx.root, d), 0);
  const out = [];
  for (const c of cands) {
    try {
      const s = fs.statSync(c, { bigint: true });
      if (s.ino === st.ino && s.dev === st.dev && k(c) !== k(real)) out.push(c);
    } catch {
      /* 무시 */
    }
  }
  return out;
}

/** 쓰기 대상 → 검사할 경로들(원래 경로, 같은 명령에서 만든 링크·실제 경로, 하드 링크 별칭) */
function targetPaths(target, ctx, links = [], extraDirs = []) {
  let abs = target.abs;
  for (let i = 0; i < 5; i++) {
    const l = links.find((x) => k(x.link) === k(abs));
    if (!l) break;
    abs = l.target;
  }
  const real = realish(abs);
  const list = [target.abs, abs, real, ...hardlinkAliases(real, ctx, extraDirs)];
  const seen = new Set();
  return list.filter((p) => !seen.has(k(p)) && seen.add(k(p)));
}

// ─── 모든 세션: 경로 규칙 ────────────────────────────────────────────

/** 누구도 고치면 안 되는 경로(.env*, 기존 마이그레이션, .git 안, git 설정 파일) */
export function globalPathReasons(target, ctx, links = []) {
  const reasons = [];
  for (const p of targetPaths(target, ctx, links)) {
    const base = path.basename(p);
    const rel = relIn(p, ctx.root);
    const segs = p.replace(/\\/g, "/").split("/");
    if (isEnvFile(base)) {
      reasons.push(R.env(p, target.via));
    } else if (segs.some((s) => s.toLowerCase() === ".git")) {
      reasons.push(R.gitDir(p, target.via));
    } else if (relIn(p, ctx.home) === ".gitconfig" || /^\.config\/git(\/|$)/i.test(relIn(p, ctx.home) ?? "-")) {
      reasons.push(R.gitDir(p, target.via));
    } else if (/\.gitmessage/i.test(base)) {
      reasons.push(R.gitDir(p, target.via));
    }
    if (rel != null) {
      if (inside(rel, MIGRATIONS_DIR) && rel !== MIGRATIONS_DIR) {
        const name = rel.slice(MIGRATIONS_DIR.length + 1).split("/")[0];
        if (existingMigrations(ctx).has(name)) reasons.push(R.migration(rel, target.via));
      } else if (target.recursive && contains(rel, MIGRATIONS_DIR) && existingMigrations(ctx).size) {
        reasons.push(R.migration(`${rel || "."} (기존 마이그레이션 포함)`, target.via));
      }
      if (target.recursive && target.ignored !== false) {
        const env = envFiles(ctx).find((e) => {
          const er = relIn(e, ctx.root);
          return er != null && rel !== er && contains(rel, er);
        });
        if (env) reasons.push(R.env(`${p} (안의 ${relIn(env, ctx.root)})`, target.via));
      }
    }
  }
  return dedupe(reasons);
}

// ─── 역할 규칙 (에이전트 frontmatter hooks, HN-09) ───────────────────

export const ROLES = {
  developer: {
    deny: [
      { dir: "docs/", ignored: true, label: "기획 문서(docs/)", owner: "planner" },
      { dir: "tests/acceptance/", label: "인수 테스트(tests/acceptance/)", owner: "qa" },
      { dir: "e2e/", except: ["e2e/ad-hoc/"], label: "옮기기 전 E2E(e2e/)", owner: "qa" },
    ],
  },
  qa: { allow: ["tests/acceptance/", "e2e/"], label: "테스트 파일(tests/acceptance/, e2e/)" },
  planner: { allow: ["docs/", "work/"], label: "문서(docs/, work/)" },
};

export function rolePathReasons(role, target, ctx, links = []) {
  const spec = ROLES[role];
  if (!spec) return [];
  const reasons = [];
  const extra = ["docs", "tests/acceptance", "e2e"];
  for (const p of targetPaths(target, ctx, links, extra)) {
    const rel = relIn(p, ctx.root);
    if (rel == null) {
      const hr = relIn(p, ctx.home);
      // 사용자 Claude 설정(권한·훅·에이전트 정의)만 막는다. 메모리(projects/…/memory) 등은 막지 않는다.
      if (hr != null && /^\.claude\/(settings[^/]*\.json|hooks|agents|commands|skills|plugins)(\/|$)/i.test(hr)) reasons.push(R.roleOutside(role, p, target.via));
      continue;
    }
    if (spec.deny) {
      for (const d of spec.deny) {
        const hit = inside(rel, d.dir) || (target.recursive && contains(rel, d.dir) && (!d.ignored || target.ignored !== false));
        if (hit && !(d.except ?? []).some((e) => inside(rel, e))) reasons.push(R.roleDeny(role, rel || ".", d, target.via));
      }
    }
    if (spec.allow && !spec.allow.some((a) => inside(rel, a))) reasons.push(R.roleAllow(role, rel || ".", spec, target.via));
  }
  return dedupe(reasons);
}

// ─── 메시지 ──────────────────────────────────────────────────────────

const R = {
  env: (p, via) => ({
    id: "env-file",
    why: `.env 파일(${p})을 바꾸려 합니다${via ? ` (${via})` : ""}. 시크릿 파일 수정은 PM 승인 항목입니다.`,
    instead: "키 이름이 필요하면 .env.example에만 적고, 값은 PM에게 넣어 달라고 보고하세요.",
  }),
  gitDir: (p, via) => ({
    id: "git-internal",
    why: `git 내부·설정 파일(${p})을 바꾸려 합니다${via ? ` (${via})` : ""}. 훅·템플릿·별칭으로 검사를 우회할 수 있는 곳입니다.`,
    instead: "git 명령(git add/commit 등)으로만 저장소를 바꾸세요. 설정이 꼭 필요하면 팀장에게 보고하세요.",
  }),
  migration: (rel, via) => ({
    id: "existing-migration",
    why: `기존 마이그레이션(${rel})을 바꾸려 합니다${via ? ` (${via})` : ""}. 이미 적용된 DB와 어긋납니다.`,
    instead: "schema.prisma를 고친 뒤 `pnpm --filter @mentoring/server exec prisma migrate dev --name <이름>`으로 새 마이그레이션을 만드세요.",
  }),
  roleDeny: (role, rel, d, via) => ({
    id: `role-${role}`,
    why: `${role}는 ${d.label}를 고치지 않습니다: ${rel}${via ? ` (${via})` : ""}.`,
    instead: `${d.owner}에게 넘길 일입니다. 보고에 \`[질문] 받는 역할: ${d.owner}\`로 적으세요.`,
  }),
  roleAllow: (role, rel, spec, via) => ({
    id: `role-${role}`,
    why: `${role}는 ${spec.label} 밖을 고치지 않습니다: ${rel}${via ? ` (${via})` : ""}.`,
    instead: `필요한 변경을 보고에 적어 팀장에게 넘기세요(${role === "qa" ? "기능 코드는 developer" : "코드·테스트는 developer·qa"}).`,
  }),
  roleOutside: (role, p, via) => ({
    id: `role-${role}`,
    why: `${role}가 사용자 Claude 설정(${p})을 바꾸려 합니다${via ? ` (${via})` : ""}.`,
    instead: "권한·훅 설정은 PM이 바꿉니다. 필요한 것을 보고하세요.",
  }),
};

function dedupe(list) {
  const seen = new Set();
  return list.filter((r) => {
    const key = `${r.id}|${r.why}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// ─── 명령 규칙 ───────────────────────────────────────────────────────

const BYPASS_KEY_RE = /^(commit\.template|core\.editor|core\.hookspath|sequence\.editor|rebase\.autosquash|rebase\.instructionformat|trailer\..+|alias\..+|include\..+|includeif\..+)$/i;
const BYPASS_SECTION_RE = /^(alias|trailer|include|includeif|core|commit|sequence|rebase)(\.|$)/i;
const BYPASS_ENV_RE = /^(GIT_EDITOR|GIT_SEQUENCE_EDITOR|EDITOR|VISUAL|GIT_CONFIG.*|GIT_TEMPLATE_DIR|GIT_EXEC_PATH)$/i;
// 앞이 글자·:·/·.·-이면 트레일러가 아니다(pnpm test:acceptance:e2e, tests/acceptance: 등)
const TRAILER_RE = /(^|[^\w:./-])acceptance\s*[:=]/i;
const TRAILER_LINE_RE = /^\s*acceptance\s*[:=]/im;
const WRITE_API_RE =
  /writeFile|appendFile|createWriteStream|copyFile|\bcpSync|\bcp\s*\(|renameSync|\brename\s*\(|unlink|\brmSync|\brm\s*\(|rmdir|mkdir|truncate|symlink|\blink(Sync)?\s*\(|open\s*\([^)]*['"][wax+]|write_text|write_bytes|shutil\.|os\.(remove|rename|replace|unlink|rmdir|makedirs|mkdir|link|symlink)|Set-Content|Add-Content|Out-File|Remove-Item|Copy-Item|Move-Item|New-Item|WriteAll|AppendAll|File\]::(Delete|Copy|Move|Create)|execSync|spawnSync|execFile|\bexec\s*\(|\bspawn\s*\(|\bsystem\s*\(|subprocess|child_process|popen|`/;
const GLOBAL_MENTION_RE = /(^|[\s'"`/\\(,=])\.env(?!\.example\b)(\.[\w.-]+)?(?=$|[\s'"`/\\),;])|prisma[/\\]+migrations|(^|[\s'"`/\\])\.git[/\\]|\.gitconfig/i;
const DEV_MENTION_RE = /(^|[\s'"`/\\(,=])(docs|tests[/\\]+acceptance|e2e)([/\\]|['"`]|$)/i;

/** 커밋 메시지·트레일러를 만들거나 바꿀 수 있는 git 하위 명령 */
const COMMIT_MAKING_GIT = new Set(["commit", "commit-tree", "merge", "tag", "notes", "am", "apply", "cherry-pick", "rebase", "revert", "interpret-trailers", "config", "filter-branch", "filter-repo", "replace", "fast-import", "hash-object", "mktag", "update-ref", "stash", "pull"]);
const NET = new Set(["curl", "wget", "http", "https", "xh", "httpie", "invoke-webrequest", "invoke-restmethod", "ping", "test-netconnection", "tnc", "nc", "ncat", "netcat", "telnet", "openssl", "ab", "k6", "hey", "wrk", "lighthouse", "playwright", "open", "xdg-open", "explorer", "start", "chrome", "msedge", "firefox", "start-process"]);
const RUNNERS = new Set(["node", "python", "python3", "py", "tsx", "deno", "bun", "pnpm", "npm", "yarn", "npx"]);

const D = {
  forcePush: (flag) => ({
    id: "force-push",
    why: `강제 push(${flag})는 원격 이력을 덮어씁니다.`,
    instead: "일반 `git push`를 쓰세요. 이력을 고쳐야 하면 팀장에게 보고하고 PM이 결정합니다.",
  }),
  protectedPush: (ref) => ({
    id: "protected-push",
    why: `${ref}에 직접 push하면 PR 없이 배포가 돕니다(master merge = 배포).`,
    instead: "기능 브랜치에 push하고 PR을 여세요. merge는 PM이 합니다.",
  }),
  claudeMd: () => ({
    id: "claude-md",
    why: "CLAUDE.md는 gitignore 대상(로컬 전용)입니다.",
    instead: "git add에서 빼세요. 상태 기록은 CLAUDE.md를 로컬에서만 고칩니다.",
  }),
  addForce: () => ({
    id: "git-add-force",
    why: "git add -f는 gitignore된 파일(CLAUDE.md, docs/, .env)을 공개 저장소에 올릴 수 있습니다.",
    instead: "추적 대상 파일만 이름으로 지정해 git add 하세요.",
  }),
  addAll: (arg) => ({
    id: "git-add-all",
    why: `git add ${arg}는 의도하지 않은 파일까지 올립니다(팀 규칙: 파일을 지정).`,
    instead: "`git add <파일> <파일>`처럼 바꾼 파일을 하나씩 지정하세요.",
  }),
  trailer: (where) => ({
    id: "acceptance-trailer",
    why: `qa가 아닌 역할의 명령에 \`Acceptance:\`가 있습니다(${where}). 인수 테스트 커밋 표시는 qa만 씁니다.`,
    instead:
      "커밋 메시지에서 Acceptance 트레일러를 빼세요. 인수 테스트를 바꿔야 하면 `[질문] 받는 역할: qa`로 보고하세요. PR·이슈 본문에 이 글자가 꼭 필요하면 Write 도구로 파일에 쓰고 `--body-file`로 넘기세요.",
  }),
  reuseQa: (how) => ({
    id: "acceptance-trailer",
    why: `${how}: qa 커밋(Acceptance 트레일러)의 메시지를 그대로 쓰게 됩니다. qa가 아닌 변경이 qa 커밋으로 보입니다.`,
    instead: "새 커밋을 따로 만드세요(`git commit -m \"…\"`). qa 커밋은 고치거나 합치지 않습니다.",
  }),
  rewrite: (how) => ({
    id: "history-rewrite",
    why: `${how}는 qa 커밋을 다시 쓰거나 합칠 수 있어 인수 테스트 보호를 우회합니다.`,
    instead: "새 커밋을 더하세요. 이력 정리가 필요하면 팀장에게 보고합니다.",
  }),
  bypassConfig: (key) => ({
    id: "git-config-bypass",
    why: `git 설정 ${key}는 커밋 템플릿·에디터·트레일러·별칭·훅 경로를 바꿔 검사를 우회할 수 있습니다.`,
    instead: "설정을 바꾸지 말고 명령에 직접 옵션을 쓰세요(예: merge는 `--no-edit`). 꼭 필요하면 팀장에게 보고하세요.",
  }),
  bypassEnv: (name) => ({
    id: "git-env-bypass",
    why: `환경변수 ${name}는 git 에디터·설정을 바꿔 검사를 우회할 수 있습니다.`,
    instead: "환경변수 없이 명령 옵션을 쓰세요(예: `git merge --no-edit`, `git commit -m`).",
  }),
  ssh: (name) => ({
    id: "ops-ssh",
    why: `${name}는 운영 서버(EC2) 접속에 쓰입니다. 운영 접속은 PM 승인 항목이고, 서버 배포·운영 작업은 PM이 직접 합니다.`,
    instead: "필요한 서버 작업과 명령을 보고에 적어 PM에게 안내하세요.",
  }),
  aws: (what) => ({
    id: "ops-aws",
    why: `AWS CLI: ${what}. AWS 리소스 변경과 운영(default) 프로필 사용은 PM 승인 항목입니다.`,
    instead: "읽기 전용 프로필이 있으면 `--profile <읽기 전용>`으로 describe/list/get만 쓰세요(메인 세션에서 확인 후). 변경은 PM에게 명령을 안내하세요.",
  }),
  iac: (cmd) => ({
    id: "ops-deploy",
    why: `${cmd}는 인프라·배포를 바꿉니다.`,
    instead: "배포는 PM이 직접 합니다. 실행할 명령을 PM에게 안내하세요.",
  }),
  gh: (cmd) => ({
    id: "ops-gh",
    why: `${cmd}는 배포·merge·저장소 설정을 바꿉니다(master merge와 워크플로 실행 = 배포).`,
    instead: "merge·배포·설정 변경은 PM이 합니다. PR 링크와 필요한 작업을 PM에게 안내하세요.",
  }),
  db: (host) => ({
    id: "ops-db",
    why: `로컬이 아닌 DB(${host})에 접속하려 합니다. 운영 DB 접속·쿼리는 PM 승인 항목입니다.`,
    instead: "로컬 스택(docker postgres, localhost:5432)과 seed 데이터로 확인하세요.",
  }),
  prodWrite: (what) => ({
    id: "ops-api-write",
    why: `운영 API에 쓰기 요청(${what})을 보내려 합니다.`,
    instead: "로컬 서버(http://localhost:2567)로 확인하세요. 운영 데이터 변경은 PM이 합니다.",
  }),
  prodReadSub: (what) => ({
    id: "ops-prod-read",
    why: `운영 대상 읽기(${what})는 서브에이전트에서 하지 않습니다.`,
    instead: "로컬 스택으로 확인하세요. 운영 확인이 필요하면 보고에 적어 팀장(메인 세션)에게 넘기세요.",
  }),
  unknownCode: (via) => ({
    id: "opaque-code",
    why: `내용을 알 수 없는 코드를 셸·인터프리터에 넘깁니다(${via}). 무엇을 바꾸는지 검사할 수 없습니다.`,
    instead: "스크립트를 파일로 저장해 내용을 확인한 뒤 실행하세요(원격 설치 스크립트는 새 의존성 승인 항목).",
  }),
  opaqueGlobal: (via) => ({
    id: "opaque-protected",
    why: `인터프리터 코드(${via})가 .env·기존 마이그레이션·.git을 건드립니다.`,
    instead: "보호 파일은 고치지 않습니다. .env 키는 .env.example에, 스키마 변경은 새 마이그레이션으로.",
  }),
};

const prodRead = (what) => ({ id: "ops-prod-read", what });

function readText(p, cwd) {
  try {
    const abs = toAbs(p, cwd);
    if (fs.statSync(abs).size > 512 * 1024) return null;
    return fs.readFileSync(abs, "utf8");
  } catch {
    return null;
  }
}

function commitMessage(cwd, rev, env) {
  const r = gitSync(cwd, ["log", "-1", "--format=%B", rev, "--"], env);
  return r.code === 0 ? r.stdout : "";
}

function hostOf(url) {
  let s = url.replace(/^[a-z]+:\/\//i, "");
  const slash = s.search(/[/?]/);
  if (slash >= 0) s = s.slice(0, slash);
  const at = s.lastIndexOf("@");
  if (at >= 0) s = s.slice(at + 1);
  if (s.startsWith("[")) return s.slice(0, s.indexOf("]") + 1).toLowerCase();
  return s.split(":")[0].toLowerCase();
}

/** 운영일 수 없는 예약 이름(RFC 2606·6761): 센서 자체 시험의 가짜 주소 등 */
const RESERVED_HOST_RE = /(^|\.)(invalid|test|example|localhost)$|(^|\.)example\.(com|net|org)$/i;

function dbHosts(text) {
  const hosts = [];
  for (const m of String(text).matchAll(/\bpostgres(?:ql)?:\/\/[^\s'"`]*/gi)) {
    const h = hostOf(m[0]);
    if (!LOCAL_HOSTS.has(h) && !RESERVED_HOST_RE.test(h) && !h.includes("$") && !h.includes("%")) hosts.push(h);
  }
  return hosts;
}

function optValue(args, names) {
  for (let i = 0; i < args.length; i++) {
    for (const n of names) {
      if (args[i] === n) return args[i + 1] ?? "";
      if (n.startsWith("--") && args[i].startsWith(`${n}=`)) return args[i].slice(n.length + 1);
    }
  }
  return null;
}

function curlIsWrite(args) {
  for (let i = 0; i < args.length; i++) {
    const x = args[i];
    let m = x.match(/^-[a-zA-Z]*X(.*)$/);
    if (m && !x.startsWith("--")) {
      const method = m[1] || args[i + 1] || "";
      if (!/^(GET|HEAD|OPTIONS)$/i.test(method)) return `-X ${method}`;
    }
    m = x.match(/^--request(?:=(.*))?$/);
    if (m) {
      const method = m[1] ?? args[i + 1] ?? "";
      if (!/^(GET|HEAD|OPTIONS)$/i.test(method)) return `--request ${method}`;
    }
    if (/^--(data|data-raw|data-binary|data-urlencode|json|form|form-string|upload-file)(=|$)/.test(x)) return x;
    if (/^-[a-zA-Z]*[dFT]/.test(x) && !x.startsWith("--")) return x;
  }
  return null;
}

function psNetIsWrite(args) {
  for (let i = 0; i < args.length; i++) {
    const m = args[i].match(/^-(me|met|meth|metho|method)(?::(.*))?$/i);
    if (m) {
      const v = m[2] ?? args[i + 1] ?? "";
      if (!/^(get|head|options)$/i.test(v)) return `-Method ${v}`;
    }
    if (/^-(body|infile|form)(:|$)/i.test(args[i])) return args[i];
  }
  return null;
}

function codeIsWrite(code) {
  return /method\s*[:=]\s*['"`]?(post|put|patch|delete)|\.(post|put|patch|delete)\s*\(|-X\s*(POST|PUT|PATCH|DELETE)|-Method\s+(Post|Put|Patch|Delete)/i.test(code);
}

/** aws 인자 → {service, op, profile} */
function awsParts(args, env) {
  const valueOpts = new Set(["--profile", "--region", "--output", "--query", "--endpoint-url", "--color", "--ca-bundle", "--cli-read-timeout", "--cli-connect-timeout", "--cli-binary-format"]);
  const pos = [];
  for (let i = 0; i < args.length && pos.length < 2; i++) {
    const x = args[i];
    if (valueOpts.has(x)) i++;
    else if (x.startsWith("-")) continue;
    else pos.push(x);
  }
  const profile = optValue(args, ["--profile"]) ?? env.AWS_PROFILE ?? env.AWS_DEFAULT_PROFILE ?? null;
  return { service: pos[0] ?? null, op: pos[1] ?? null, profile };
}

function awsIsRead(service, op) {
  if (!op) return false;
  if (service === "configure" && ["list", "get", "list-profiles"].includes(op)) return "local";
  if (/^(describe|list|get|head)-/.test(op) || op === "wait" || op === "help") return true;
  if (service === "s3" && ["ls", "presign"].includes(op)) return true;
  if (service === "logs" && op === "tail") return true;
  return false;
}

/** 운영 대상 읽기 판정 대상: 이 명령이 운영 호스트에 요청하는가 */
function prodTouch(c) {
  const args = c.argv.slice(1);
  const mentions = args.filter((x) => PROD_HOST_RE.test(x));
  const name = c.name;
  // 성능 측정 스크립트: 기본 대상이 운영
  const isPerf =
    (["pnpm", "npm", "yarn"].includes(name) && args.some((x) => /^perf:learn$/.test(x))) ||
    (["node", "tsx"].includes(name) && args.some((x) => /perf[\\/]measure-learn\.mjs$/.test(x)));
  if (isPerf) {
    const base = optValue(args, ["--base"]);
    if (base == null || PROD_HOST_RE.test(base)) return { read: "성능 측정(perf:learn, 대상 운영)" };
  }
  if (!mentions.length) return null;
  if (NET.has(name)) {
    let w = null;
    if (name === "curl") w = curlIsWrite(args);
    else if (name === "wget") w = args.find((x) => /^--(post-data|post-file|body-data|body-file)(=|$)/.test(x) || /^--method=(?!get|head)/i.test(x)) ?? null;
    else if (name === "invoke-webrequest" || name === "invoke-restmethod") w = psNetIsWrite(args);
    else if (["http", "https", "xh", "httpie"].includes(name)) w = /^(POST|PUT|PATCH|DELETE)$/i.test(args[0] ?? "") ? args[0] : args.find((x) => /^[^-][^=]*:?=/.test(x) && !/^https?:/.test(x)) ?? null;
    if (w) return { write: `${c.argv[0]} ${w} ${mentions[0]}` };
    return { read: `${c.argv[0]} ${mentions[0]}` };
  }
  if (RUNNERS.has(name) && mentions.some((x) => /^https?:\/\//i.test(x) || /^--?[a-z-]+=https?:/i.test(x))) return { read: `${c.argv.slice(0, 3).join(" ")} … ${mentions[0]}` };
  return null;
}

/**
 * Bash·PowerShell 명령 판정 (모든 세션)
 * @returns {{deny: object[], ask: object[], commits: {cwd: string}[], analysis: object}}
 */
export function evaluateShell(command, lang, ctx) {
  const analysis = analyzeShell(command, lang, {
    cwd: ctx.cwd,
    root: ctx.root,
    home: ctx.home,
    env: ctx.env,
    gitAlias: (cwd, name) => {
      const r = gitSync(cwd, ["config", "--get", `alias.${name}`], ctx.env);
      return r.code === 0 ? r.stdout.trim() : null;
    },
  });
  const deny = [];
  const ask = [];
  const commits = [];

  const envNames = [...analysis.envSets.map((e) => e.name), ...analysis.cmds.flatMap((c) => Object.keys(c.env))];
  for (const n of envNames) {
    if (BYPASS_ENV_RE.test(n)) deny.push(D.bypassEnv(n));
    if (/^AWS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN)$/i.test(n)) deny.push(D.aws(`자격 증명(${n})을 명령에 직접 넣었습니다`));
  }
  const envValues = [...analysis.envSets, ...analysis.cmds.flatMap((c) => Object.entries(c.env).map(([name, value]) => ({ name, value })))];
  for (const e of envValues) {
    if (PROD_HOST_RE.test(e.value)) ask.push(prodRead(`환경변수 ${e.name}=${e.value}`));
    for (const h of dbHosts(e.value)) deny.push(D.db(h));
    if (/^PGHOST$/i.test(e.name) && !LOCAL_HOSTS.has(String(e.value).toLowerCase())) deny.push(D.db(e.value));
  }

  for (const c of analysis.cmds) {
    const a = c.argv;
    const name = c.name;
    const cenv = { ...ctx.env, ...Object.fromEntries(analysis.envSets.map((e) => [e.name, e.value])), ...c.env };
    for (const x of a) for (const h of dbHosts(x)) deny.push(D.db(h));

    if (name === "git") gitRules(c, ctx, deny, commits);
    else if (["ssh", "scp", "sftp", "mosh", "ssh-copy-id", "enter-pssession", "new-pssession"].includes(name)) deny.push(D.ssh(name));
    else if (name === "rsync" && a.slice(1).some((x) => /^[^/\\:-][^/\\:]+:/.test(x) || /^-e$|^--rsh/.test(x))) deny.push(D.ssh("rsync(원격)"));
    else if (name === "aws") {
      const args = a.slice(1);
      const { service, op, profile } = awsParts(args, cenv);
      if (args.includes("--version") || service === "help" || service == null) {
        /* 버전·도움말 */
      } else if (awsIsRead(service, op) === "local") {
        /* 로컬 설정 읽기(configure list 등): AWS에 요청하지 않음 */
      } else if (!awsIsRead(service, op)) deny.push(D.aws(`쓰기·변경 명령(${service} ${op ?? ""})입니다`));
      else if (!profile || profile === "default") deny.push(D.aws(`읽기도 운영(default) 프로필로는 하지 않습니다(${service} ${op}, 프로필 ${profile ?? "미지정"})`));
      else ask.push(prodRead(`AWS 읽기 ${service} ${op} --profile ${profile}`));
    } else if (["terraform", "tofu"].includes(name) && /^(apply|destroy|import|taint|untaint|force-unlock)$/.test(a[1] ?? "")) deny.push(D.iac(`${name} ${a[1]}`));
    else if (name === "terraform" && a[1] === "state" && /^(rm|mv|push|replace-provider)$/.test(a[2] ?? "")) deny.push(D.iac(`terraform state ${a[2]}`));
    else if (name === "cdk" && /^(deploy|destroy|bootstrap)$/.test(a[1] ?? "")) deny.push(D.iac(`cdk ${a[1]}`));
    else if (name === "pulumi" && /^(up|destroy|import|refresh)$/.test(a[1] ?? "")) deny.push(D.iac(`pulumi ${a[1]}`));
    else if (["eb", "serverless", "sls", "pm2"].includes(name) && a[1] === "deploy") deny.push(D.iac(`${name} deploy`));
    else if (name === "gh") ghRules(c, deny);
    else if (["psql", "pg_dump", "pg_restore", "pg_dumpall", "createdb", "dropdb", "pgcli", "pg_basebackup"].includes(name)) {
      const h = optValue(a.slice(1), ["-h", "--host"]);
      const conn = a.slice(1).join(" ").match(/\bhost\s*=\s*([^\s'"]+)/i);
      for (const host of [h, conn?.[1]]) if (host != null && !LOCAL_HOSTS.has(host.toLowerCase()) && !RESERVED_HOST_RE.test(host) && !host.includes("$")) deny.push(D.db(host));
    }

    const p = prodTouch(c);
    if (p?.write) deny.push(D.prodWrite(p.write));
    else if (p?.read) ask.push(prodRead(p.read));
  }

  for (const code of analysis.codes) {
    for (const h of dbHosts(code.code)) deny.push(D.db(h));
    if (PROD_HOST_RE.test(code.code)) {
      if (codeIsWrite(code.code)) deny.push(D.prodWrite(`${code.via} 코드`));
      else ask.push(prodRead(`${code.via} 코드가 운영 주소를 씀`));
    }
    if (WRITE_API_RE.test(code.code) && GLOBAL_MENTION_RE.test(code.code)) deny.push(D.opaqueGlobal(code.via));
  }
  for (const u of analysis.unknownCode) deny.push(D.unknownCode(u.via));

  for (const w of analysis.writes) deny.push(...globalPathReasons(w, ctx, analysis.links));

  // 트레일러 위조(HN-10): qa가 아니면 명령 글에 Acceptance: 가 있으면 막는다.
  // 단 커밋을 만들거나 바꿀 수 있는 명령(COMMIT_MAKING_GIT·인터프리터 코드·gh api)이 함께 있을 때만 본다.
  // 그 밖의 데이터 명령(이슈 초안 heredoc, gh issue comment 회의록 등)에 이 글자가 있는 것은 위조가 아니다.
  // 데이터로 먼저 쓴 파일을 나중에 git commit -F로 쓰면 그 명령의 -F 파일 검사가 잡는다.
  if (!ctx.isQa) {
    const canCommit =
      analysis.codes.length > 0 ||
      analysis.unknownCode.length > 0 ||
      analysis.cmds.some((c) => (c.name === "git" && COMMIT_MAKING_GIT.has(splitGit(c.argv).sub)) || (c.name === "gh" && c.argv[1] === "api"));
    // 원문과 함께 풀어 쓴 인자 값도 본다(PowerShell 백틱 n, bash ANSI-C 따옴표 같은 escape 뒤의 줄)
    const texts = [...analysis.texts, ...analysis.cmds.flatMap((c) => c.argv), ...analysis.codes.map((c) => c.code)];
    if (canCommit && texts.some((t) => TRAILER_RE.test(t))) deny.push(D.trailer("명령 글"));
  }

  return { deny: dedupe(deny), ask: dedupeAsk(ask), commits, analysis };
}

function dedupeAsk(list) {
  const seen = new Set();
  return list.filter((a) => !seen.has(a.what) && seen.add(a.what));
}

function gitRules(c, ctx, deny, commits) {
  const g = splitGit(c.argv);
  const cwd = g.cwd ? toAbs(g.cwd, c.cwd) : c.cwd;
  const args = g.args;
  for (const cfg of g.configs) {
    const key = cfg.split("=")[0];
    if (BYPASS_KEY_RE.test(key)) deny.push(D.bypassConfig(key));
  }
  const nonQa = !ctx.isQa;
  const hasTrailerLine = (t) => t != null && TRAILER_LINE_RE.test(t);
  switch (g.sub) {
    case "push": {
      let positional = [];
      for (let i = 0; i < args.length; i++) {
        const x = args[i];
        if (/^--(force|force-with-lease|force-if-includes)(=|$)/.test(x)) deny.push(D.forcePush(x));
        else if (x === "--mirror") deny.push(D.forcePush("--mirror"));
        else if (x === "--all" || x === "--branches") deny.push(D.protectedPush(`${x}(master 포함)`));
        else if (/^--(repo|receive-pack|exec|push-option|recurse-submodules|signed)$/.test(x)) i++;
        else if (x.startsWith("--")) continue;
        else if (/^-[a-zA-Z]+$/.test(x)) {
          if (x.slice(1).includes("f")) deny.push(D.forcePush(x));
          if (x.endsWith("o")) i++;
        } else positional.push(x);
      }
      const refspecs = positional.slice(1);
      for (const r of refspecs) {
        if (r.startsWith("+")) deny.push(D.forcePush(`+refspec ${r}`));
        let dst = r.replace(/^\+/, "");
        if (dst.includes(":")) dst = dst.slice(dst.indexOf(":") + 1);
        else if (/^(HEAD|@)$/i.test(dst)) dst = currentBranch(cwd, ctx.env) ?? dst;
        dst = dst.replace(/^refs\/heads\//, "");
        if (PROTECTED_BRANCHES.has(dst)) deny.push(D.protectedPush(dst));
      }
      if (!refspecs.length) {
        const b = currentBranch(cwd, ctx.env);
        if (b && PROTECTED_BRANCHES.has(b)) deny.push(D.protectedPush(`${b}(현재 브랜치)`));
      }
      break;
    }
    case "add": {
      for (const x of args) {
        if (/(^|[\\/])claude\.md$/i.test(x)) deny.push(D.claudeMd());
        if (x === "-f" || x === "--force" || (/^-[a-zA-Z]+$/.test(x) && x.includes("f"))) deny.push(D.addForce());
        if ([".", "-A", "--all", "*", ":/", ":/*", "./"].includes(x) || (/^-[a-zA-Z]+$/.test(x) && x.includes("A"))) deny.push(D.addAll(x));
      }
      break;
    }
    case "config": {
      const sub = ["set", "unset", "get", "list", "edit", "rename-section", "remove-section"].includes(args[0]) ? args[0] : null;
      const rest = sub ? args.slice(1) : args;
      const flags = rest.filter((x) => x.startsWith("-"));
      const pos = [];
      for (let i = 0; i < rest.length; i++) {
        if (["--file", "-f", "--blob", "--type", "--default", "--comment", "--value"].includes(rest[i])) i++;
        else if (!rest[i].startsWith("-")) pos.push(rest[i]);
      }
      const isEdit = sub === "edit" || flags.includes("-e") || flags.includes("--edit");
      const isRead = sub === "get" || sub === "list" || flags.some((f) => /^--(get|get-all|get-regexp|get-urlmatch|get-color|get-colorbool|list)$/.test(f) || f === "-l");
      const isSection = sub === "rename-section" || sub === "remove-section" || flags.some((f) => /^--(rename|remove)-section$/.test(f));
      if (isEdit) deny.push(D.bypassConfig("(편집기로 설정 파일 열기)"));
      else if (isSection) {
        for (const s of pos) if (BYPASS_SECTION_RE.test(s)) deny.push(D.bypassConfig(s));
      } else if (!isRead && (sub === "set" || sub === "unset" || pos.length >= 2 || flags.some((f) => /^--(unset|unset-all|add|replace-all)$/.test(f)))) {
        if (pos[0] && BYPASS_KEY_RE.test(pos[0])) deny.push(D.bypassConfig(pos[0]));
      }
      break;
    }
    case "commit":
    case "commit-tree":
    case "merge":
    case "tag": {
      if (g.sub === "commit" && !args.some((x) => ["-h", "--help", "--dry-run"].includes(x))) commits.push({ cwd });
      if (!nonQa) break;
      const hasMsg = args.some((x) => /^(-m|--message)(=|$)/.test(x) || /^-[a-zA-Z]*m/.test(x) && !x.startsWith("--"));
      for (let i = 0; i < args.length; i++) {
        const x = args[i];
        let m = x.match(/^(?:-F|--file)(?:=(.*))?$/) ?? x.match(/^-F(.+)$/);
        if (m) {
          const f = m[1] ?? args[i + 1];
          const t = f === "-" ? c.stdin?.text : readText(f ?? "", cwd);
          if (hasTrailerLine(t)) deny.push(D.trailer(`-F ${f}`));
          continue;
        }
        m = x.match(/^(?:-t|--template)(?:=(.*))?$/);
        if (m) {
          const f = m[1] ?? args[i + 1];
          if (hasTrailerLine(readText(f ?? "", cwd))) deny.push(D.trailer(`--template ${f}`));
          continue;
        }
        m = x.match(/^(?:-c|-C|--reuse-message|--reedit-message)(?:=(.*))?$/) ?? x.match(/^-[cC](.+)$/);
        if (m && g.sub === "commit") {
          const rev = m[1] ?? args[i + 1];
          if (rev && hasTrailerLine(commitMessage(cwd, rev, ctx.env))) deny.push(D.reuseQa(`git commit ${x.slice(0, 2)} ${rev}`));
          continue;
        }
        m = x.match(/^--fixup=(?:amend|reword):(.+)$/);
        if (m && hasTrailerLine(commitMessage(cwd, m[1], ctx.env))) deny.push(D.reuseQa(`git commit ${x}`));
      }
      if (g.sub === "commit" && args.includes("--amend") && !hasMsg && !args.some((x) => /^(-F|--file|-c|-C|--reuse-message|--reedit-message)/.test(x))) {
        if (hasTrailerLine(commitMessage(cwd, "HEAD", ctx.env))) deny.push(D.reuseQa("git commit --amend (메시지 유지)"));
      }
      break;
    }
    case "cherry-pick": {
      if (!nonQa) break;
      const revs = [];
      for (let i = 0; i < args.length; i++) {
        if (["-m", "--mainline", "--strategy", "-X", "--strategy-option", "--cleanup"].includes(args[i])) i++;
        else if (!args[i].startsWith("-")) revs.push(args[i]);
      }
      for (const r of revs) {
        const log = gitSync(cwd, r.includes("..") ? ["log", "--format=%B", r] : ["log", "-1", "--format=%B", r, "--"], ctx.env);
        if (log.code === 0 && hasTrailerLine(log.stdout)) deny.push(D.reuseQa(`git cherry-pick ${r}`));
      }
      break;
    }
    case "rebase": {
      if (!nonQa) break;
      for (const x of args) {
        if (/^(-i|--interactive|--autosquash|--exec|-x|--root)$/.test(x) || /^--exec=/.test(x)) deny.push(D.rewrite(`git rebase ${x}`));
      }
      break;
    }
    case "am": {
      if (!nonQa) break;
      const files = args.filter((x) => !x.startsWith("-"));
      const texts = files.length ? files.map((f) => readText(f, cwd)) : [c.stdin?.text];
      if (texts.some(hasTrailerLine)) deny.push(D.trailer("git am 메일"));
      break;
    }
    case "filter-branch":
    case "filter-repo":
    case "replace":
      if (nonQa) deny.push(D.rewrite(`git ${g.sub}`));
      break;
    case "interpret-trailers":
      break; // 글 검사가 잡는다
    default:
      break;
  }
}

function currentBranch(cwd, env) {
  const r = gitSync(cwd, ["rev-parse", "--abbrev-ref", "HEAD"], env);
  return r.code === 0 ? r.stdout.trim() : null;
}

const DANGEROUS_API_RE = /merge|dispatches|\/actions\/|rulesets|protection|environments|secrets|variables|\/git\/|deployments|\/hooks|collaborators|\/keys|\/pages|releases|\/branches\/|\/contents\//i;

function ghRules(c, deny) {
  const a = c.argv.slice(1);
  const pos = [];
  for (let i = 0; i < a.length; i++) {
    if (["-R", "--repo"].includes(a[i])) i++;
    else if (!a[i].startsWith("-")) pos.push(a[i]);
    if (pos.length >= 2) break;
  }
  const [s1, s2] = pos;
  const hit = (cond, label) => cond && deny.push(D.gh(label));
  hit(s1 === "workflow" && /^(run|enable|disable)$/.test(s2 ?? ""), `gh workflow ${s2}`);
  hit(s1 === "pr" && s2 === "merge", "gh pr merge");
  hit(s1 === "run" && s2 === "rerun", "gh run rerun");
  hit(s1 === "secret" && s2 && s2 !== "list", `gh secret ${s2}`);
  hit(s1 === "variable" && s2 && !["list", "get"].includes(s2), `gh variable ${s2}`);
  hit(s1 === "repo" && /^(delete|archive|unarchive|rename|edit|sync)$/.test(s2 ?? ""), `gh repo ${s2}`);
  hit(s1 === "release" && /^(create|delete|edit|upload|delete-asset)$/.test(s2 ?? ""), `gh release ${s2}`);
  hit(s1 === "alias" && /^(set|import)$/.test(s2 ?? ""), `gh alias ${s2}(숨은 명령)`);
  if (s1 === "api") {
    const args = c.argv.slice(2);
    const method = (optValue(args, ["-X", "--method"]) ?? "").toUpperCase();
    const hasFields = args.some((x) => /^(-f|-F|--field|--raw-field|--input)(=|$)/.test(x) || /^-[fF].+/.test(x));
    const effective = method || (hasFields ? "POST" : "GET");
    const ep = args.find((x) => !x.startsWith("-") && (x.includes("/") || x === "graphql"));
    if (ep === "graphql") {
      const q = args.join(" ");
      if (/mutation/i.test(q) && /merge|automerge|updateRef|createRef|deleteRef|createCommitOnBranch|ruleset|branchProtection|dispatch/i.test(q)) deny.push(D.gh("gh api graphql mutation"));
    } else if (effective !== "GET" && ep && DANGEROUS_API_RE.test(ep)) deny.push(D.gh(`gh api ${effective} ${ep}`));
  }
}

// ─── 역할: 명령 ──────────────────────────────────────────────────────

/** 역할별 차단(Bash·PowerShell). analysis는 evaluateShell의 결과를 다시 쓴다. */
export function evaluateShellRole(role, analysis, ctx) {
  const deny = [];
  for (const w of analysis.writes) deny.push(...rolePathReasons(role, w, ctx, analysis.links));
  if (role === "qa" || role === "planner") {
    for (const u of analysis.unknownWrites) {
      deny.push({
        id: `role-${role}`,
        why: `${role}가 대상을 알 수 없는 쓰기를 합니다(${u.via} ${u.raw.replace(/\u0000/g, "$(…)")}). 허용 경로 안인지 확인할 수 없습니다.`,
        instead: "경로를 글자 그대로 쓰거나 Write·Edit 도구를 쓰세요.",
      });
    }
    for (const code of analysis.codes) {
      if (WRITE_API_RE.test(code.code)) {
        deny.push({
          id: `role-${role}`,
          why: `${role}가 파일을 쓰거나 다른 명령을 실행할 수 있는 인터프리터 코드(${code.via})를 실행합니다. 어디를 바꾸는지 확인할 수 없습니다.`,
          instead: "파일은 Write·Edit 도구로 쓰세요. 테스트 실행은 pnpm test:acceptance 같은 정해진 명령으로.",
        });
      }
    }
  } else if (role === "developer") {
    for (const code of analysis.codes) {
      if (WRITE_API_RE.test(code.code) && DEV_MENTION_RE.test(code.code)) {
        deny.push({
          id: "role-developer",
          why: `인터프리터 코드(${code.via})가 docs/·tests/acceptance/·e2e/를 건드립니다. developer는 기획 문서·인수 테스트를 고치지 않습니다.`,
          instead: "인수 테스트가 틀렸다고 보면 `[질문] 받는 역할: qa`, 문서는 `[질문] 받는 역할: planner`로 보고하세요.",
        });
      }
    }
  }
  return dedupe(deny);
}

// ─── 운영 대상 읽기: ask / deny ──────────────────────────────────────

export function prodReadDecision(asks, ctx) {
  if (!asks.length) return null;
  const what = asks.map((a) => a.what).join(", ");
  if (ctx.isSubagent) return { deny: [D.prodReadSub(what)] };
  return {
    ask: `[하네스 훅] 운영 대상 읽기입니다: ${what}. 운영 주소 요청은 PM이 확인한 뒤에만 합니다(결정 로그 2026-11-23 결정 6).`,
  };
}

export { PROD_HOST_RE, cmdName };
