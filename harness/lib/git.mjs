// 센서 공통 git 도우미. 읽기 명령만 쓴다(저장소를 바꾸지 않는다).
// 비동기로 실행한다: Windows에서 git 실행 한 번이 수십 ms라 센서·자체 테스트를 동시에 돌려야 빠르다.
import { spawn } from "node:child_process";

/** git 실행. core.quotePath=false로 한글 경로를 그대로 받는다. */
export function git(cwd, args, { env = process.env, input, allowFail = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-c", "core.quotePath=false", ...args], { cwd, env, windowsHide: true });
    const out = [];
    const err = [];
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("error", (e) => reject(new Error(`git을 실행하지 못함: ${e.message}`)));
    child.on("close", (code) => {
      const stdout = Buffer.concat(out).toString("utf8");
      const stderr = Buffer.concat(err).toString("utf8");
      if (code !== 0 && !allowFail) {
        reject(new Error(`git ${args.join(" ")} 실패(${code}): ${stderr.trim()}`));
      } else {
        resolve({ code, stdout, stderr });
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
  });
}

/** 작업 트리 루트. git 저장소가 아니면 null. */
export async function repoRoot(cwd, env = process.env) {
  const r = await git(cwd, ["rev-parse", "--show-toplevel"], { env, allowFail: true });
  return r.code === 0 ? r.stdout.trim() : null;
}

export async function hasHead(root, env = process.env) {
  return (await git(root, ["rev-parse", "--verify", "--quiet", "HEAD"], { env, allowFail: true })).code === 0;
}

/** 기준 브랜치 후보. HARNESS_BASE_REF가 있으면 그것만 쓴다. */
export function defaultBaseRefs(env = process.env) {
  const custom = (env.HARNESS_BASE_REF || "").trim();
  return custom ? [custom] : ["origin/master", "master"];
}

/**
 * 브랜치 변경을 볼 기준점(HEAD와 기준 브랜치의 merge-base).
 * 후보가 여럿이면 가장 최근 merge-base를 쓴다(로컬 master가 낡아 master merge 변경이 브랜치 변경으로 보이는 것을 막음).
 * @returns {Promise<{ok: true, mergeBase: string, baseRef: string} | {ok: false, reason: string}>}
 */
export async function historyBase(root, { env = process.env, baseRefs } = {}) {
  const refs = baseRefs ?? defaultBaseRefs(env);
  if (!(await hasHead(root, env))) return { ok: false, reason: "커밋이 없음" };
  const shallow = (await git(root, ["rev-parse", "--is-shallow-repository"], { env })).stdout.trim();
  if (shallow === "true") return { ok: false, reason: "얕은 clone이라 커밋 이력이 없음" };

  const candidates = await Promise.all(
    refs.map(async (ref) => {
      const v = await git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { env, allowFail: true });
      if (v.code !== 0) return { ref, exists: false };
      const mb = await git(root, ["merge-base", "HEAD", v.stdout.trim()], { env, allowFail: true });
      return { ref, exists: true, sha: mb.code === 0 ? mb.stdout.trim() : null };
    }),
  );

  let best = null;
  for (const c of candidates) {
    if (!c.sha) continue;
    if (!best) {
      best = c;
    } else if (
      best.sha !== c.sha &&
      (await git(root, ["merge-base", "--is-ancestor", best.sha, c.sha], { env, allowFail: true })).code === 0
    ) {
      best = c;
    }
  }
  if (!best) {
    const found = candidates.filter((c) => c.exists).map((c) => c.ref);
    return found.length === 0
      ? { ok: false, reason: `기준 브랜치(${refs.join(", ")})가 없음` }
      : { ok: false, reason: `HEAD와 ${found.join(", ")}의 공통 조상이 없음` };
  }
  return { ok: true, mergeBase: best.sha, baseRef: best.ref };
}

/** 특정 커밋의 파일 내용. 없으면 null. */
export async function showFile(root, rev, relPath, env = process.env) {
  const r = await git(root, ["show", `${rev}:${relPath}`], { env, allowFail: true });
  return r.code === 0 ? r.stdout : null;
}

/** 특정 커밋의 디렉터리 바로 아래 이름들. 없으면 빈 배열. */
export async function listTree(root, rev, relDir, env = process.env) {
  const r = await git(root, ["ls-tree", "--name-only", `${rev}:${relDir}`], { env, allowFail: true });
  return r.code === 0 ? r.stdout.split("\n").map((s) => unquotePath(s.trim())).filter(Boolean) : [];
}

/** git이 C 스타일로 감싼 경로("…")를 푼다. core.quotePath=false여도 따옴표·역슬래시·제어문자는 감싼다. */
export function unquotePath(p) {
  if (!(p.length >= 2 && p.startsWith('"') && p.endsWith('"'))) return p;
  const body = p.slice(1, -1);
  const bytes = [];
  const simple = { n: 10, t: 9, r: 13, '"': 34, "\\": 92, a: 7, b: 8, f: 12, v: 11 };
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c !== "\\") {
      bytes.push(...Buffer.from(c, "utf8"));
      continue;
    }
    const d = body[i + 1];
    if (/[0-7]/.test(d)) {
      bytes.push(parseInt(body.slice(i + 1, i + 4), 8));
      i += 3;
    } else {
      bytes.push(simple[d] ?? d.charCodeAt(0));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

export const short = (sha) => sha.slice(0, 7);
