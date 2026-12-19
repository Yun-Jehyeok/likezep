// 인수 테스트 보호 센서.
// 보호 경로(tests/acceptance/)는 qa만 바꾼다. qa 커밋은 git이 트레일러로 읽는 "Acceptance: qa"가 있는 커밋이다
// (`%(trailers:key=Acceptance,valueonly)`로 읽는다. 본문 중간이나 마지막 문단과 떨어진 줄은 git이 트레일러로 보지 않는다).
//
// 판정
// - 브랜치(HEAD와 기준 브랜치의 merge-base 뒤)의 커밋 가운데 qa 커밋이 아닌 것이 보호 경로를 바꾸면 실패.
//   뒤에 qa 커밋이 와도 실패한다(#57 HN-11: 예전에는 "마지막 qa 커밋 뒤"만 봐서, developer가 고친 뒤
//   qa 커밋이 하나라도 이어지면 잡히지 않았다).
//   추가·수정·삭제 모두, 최종 내용이 같아져도(추가했다가 지움) 실패.
//   merge 커밋은 어느 부모와도 다른 부분(충돌 해결 등)만 본다.
//   master를 merge해서 들어온 변경은 merge-base가 앞으로 옮겨지므로 세지 않는다.
// - 커밋하지 않은 수정·새 파일·삭제(스테이징 포함)도 실패.
//   단 qa 커밋 직전 검사(훅이 HARNESS_PRECOMMIT_QA=1을 줌)에서는 커밋하지 않은 변경을 보지 않는다 — 곧 qa 커밋에 들어갈 변경이다.
//   이 환경변수는 훅 프로세스 환경에서만 오고, 그 뒤 커밋이 qa 커밋이 아니면 다음 검사에서 커밋 검사가 잡는다.
// - 얕은 clone·기준 브랜치 없음이면 커밋 검사는 건너뛴다(커밋하지 않은 변경 검사는 한다).
import { git, repoRoot, hasHead, historyBase, unquotePath, short } from "../lib/git.mjs";
import { pass, fail, skip } from "../lib/result.mjs";

export const PROTECTED_DIR = "tests/acceptance/";
const TRAILER_KEY = "Acceptance";
const QA_VALUE = "qa";

/** merge-base 뒤 커밋 가운데 git이 트레일러로 읽은 Acceptance 값이 qa인 커밋(최근 것이 앞) */
export async function findQaCommits(root, mergeBase, env = process.env) {
  const { stdout } = await git(
    root,
    ["log", `--format=%x1e%H%x1f%(trailers:key=${TRAILER_KEY},valueonly)`, "HEAD", `^${mergeBase}`],
    { env },
  );
  const qa = [];
  for (const chunk of stdout.split("\x1e")) {
    if (!chunk.trim()) continue;
    const [sha, values = ""] = chunk.split("\x1f");
    if (values.split("\n").some((v) => v.trim() === QA_VALUE)) qa.push(sha.trim());
  }
  return qa;
}

/** 브랜치의 qa 아닌 커밋이 보호 경로를 바꾼 목록 [{sha, subject, status, path}] */
async function committedViolations(root, mergeBase, qaCommits, protectedDir, env) {
  // HEAD에서 닿고 merge-base에서 닿지 않는 커밋 전부. qa 커밋만 뺀다(앞뒤 순서와 상관없이).
  const qa = new Set(qaCommits);
  const { stdout } = await git(
    root,
    ["log", "--format=%x1e%H%x1f%s", "--name-status", "--no-renames", "--diff-merges=dense-combined", "HEAD", `^${mergeBase}`],
    { env },
  );
  const found = [];
  for (const chunk of stdout.split("\x1e")) {
    if (!chunk.trim()) continue;
    const [head, ...lines] = chunk.split("\n");
    const [sha, subject = ""] = head.split("\x1f");
    if (qa.has(sha.trim())) continue;
    for (const line of lines) {
      const tab = line.indexOf("\t");
      if (tab < 0) continue;
      const status = line.slice(0, tab);
      const path = unquotePath(line.slice(line.lastIndexOf("\t") + 1));
      if (path.startsWith(protectedDir)) found.push({ sha: sha.trim(), subject, status, path });
    }
  }
  return found;
}

/** 커밋하지 않은 보호 경로 변경 [{status, path}] */
async function uncommittedChanges(root, protectedDir, env) {
  const { stdout } = await git(
    root,
    ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--", protectedDir],
    { env },
  );
  return stdout
    .split("\0")
    .filter((e) => e.length > 3)
    .map((e) => ({ status: e.slice(0, 2).trim(), path: e.slice(3) }))
    .filter((e) => e.path.startsWith(protectedDir));
}

export async function checkAcceptanceGuard({
  cwd = process.cwd(),
  env = process.env,
  baseRefs,
  protectedDir = PROTECTED_DIR,
  precommitQa = env.HARNESS_PRECOMMIT_QA === "1",
} = {}) {
  const root = await repoRoot(cwd, env);
  if (!root) return skip("git 저장소가 아님");
  if (!(await hasHead(root, env))) return skip("커밋이 없음");

  const [uncommitted, base] = await Promise.all([
    precommitQa ? [] : uncommittedChanges(root, protectedDir, env),
    historyBase(root, { env, baseRefs }),
  ]);
  const details = uncommitted.map((c) => `커밋하지 않은 변경 ${c.status} ${c.path}`);

  if (!base.ok) {
    if (details.length) return fail(`보호 경로(${protectedDir})에 커밋하지 않은 변경 ${details.length}건`, details);
    return skip(`${base.reason} (커밋하지 않은 변경은 없음)`);
  }

  const qaCommits = await findQaCommits(root, base.mergeBase, env);
  for (const v of await committedViolations(root, base.mergeBase, qaCommits, protectedDir, env)) {
    details.push(`커밋 ${short(v.sha)} "${v.subject}" ${v.status} ${v.path}`);
  }

  const point =
    (qaCommits.length
      ? `qa 커밋 ${qaCommits.length}개, 마지막 qa 커밋 ${short(qaCommits[0])}`
      : `qa 커밋 없음, ${base.baseRef}와의 merge-base ${short(base.mergeBase)}`) +
    (precommitQa ? ", qa 커밋 직전이라 커밋하지 않은 변경은 보지 않음" : "");
  if (details.length) {
    return fail(`보호 경로(${protectedDir}) 변경 ${details.length}건, 기준: ${point}`, details);
  }
  return pass(`기준: ${point}`);
}
