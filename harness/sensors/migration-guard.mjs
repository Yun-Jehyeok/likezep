// 기존 마이그레이션 보호 센서 (#58 HN-13). 문서·DB 없이 돈다(이력만 필요).
//
// 기준 브랜치와의 merge-base에 이미 있던 마이그레이션은 고치지 않는다(운영 DB에 이미 적용된 SQL이다).
// merge-base의 마이그레이션 디렉터리 바로 아래 이름(마이그레이션 디렉터리·migration_lock.toml)을 "기존"으로 보고,
// 지금 작업 트리(커밋하지 않은 변경·새 파일 포함)와 merge-base를 비교해 기존 이름 아래가 바뀌었으면 실패한다.
//   - 기존 마이그레이션 파일 수정·삭제, 기존 마이그레이션 디렉터리에 파일 추가 → 실패
//   - 새 마이그레이션 디렉터리 추가 → 통과(이 브랜치에서 만든 것은 고쳐도 된다)
//   - 최종 내용만 본다. 고쳤다가 되돌려 merge-base와 같아졌으면 통과
// 얕은 clone·기준 브랜치 없음이면 merge-base 대신 HEAD와 비교해 커밋하지 않은 변경만 보고, 없으면 건너뛴다.
// 훅(.claude/hooks/lib/rules.mjs existingMigrations)은 편집 시점의 1차 방어, 이 센서는 CI의 최종 확인이다.
import { git, repoRoot, hasHead, historyBase, listTree, unquotePath, short } from "../lib/git.mjs";
import { pass, fail, skip } from "../lib/result.mjs";
import { MIGRATIONS_DIR } from "./schema-migrations.mjs";

/** rev(작업 트리와 비교)에서 바뀐 경로 [{status, path}] — 추적 파일 + 추적하지 않는 새 파일 */
async function changedSince(root, rev, dir, env) {
  const [diff, untracked] = await Promise.all([
    git(root, ["diff", "--name-status", "--no-renames", "-z", rev, "--", dir], { env }),
    git(root, ["ls-files", "--others", "--exclude-standard", "-z", "--", dir], { env }),
  ]);
  const out = [];
  const parts = diff.stdout.split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    if (!parts[i]) continue;
    out.push({ status: parts[i], path: unquotePath(parts[i + 1]) });
  }
  for (const p of untracked.stdout.split("\0")) if (p) out.push({ status: "A", path: p });
  return out;
}

export async function checkMigrationGuard({ cwd = process.cwd(), env = process.env, baseRefs, migrationsDir = MIGRATIONS_DIR } = {}) {
  const root = await repoRoot(cwd, env);
  if (!root) return skip("git 저장소가 아님");
  if (!(await hasHead(root, env))) return skip("커밋이 없음");

  const base = await historyBase(root, { env, baseRefs });
  const rev = base.ok ? base.mergeBase : "HEAD";
  const existing = new Set(await listTree(root, rev, migrationsDir, env));
  if (existing.size === 0) {
    return base.ok ? pass(`merge-base ${short(rev)}에 기존 마이그레이션 없음`) : skip(`${base.reason} (HEAD에도 기존 마이그레이션 없음)`);
  }

  const prefix = `${migrationsDir}/`;
  const violations = (await changedSince(root, rev, migrationsDir, env)).filter((c) => {
    if (!c.path.startsWith(prefix)) return false;
    return existing.has(c.path.slice(prefix.length).split("/")[0]);
  });
  const details = violations.map((v) => `${v.status} ${v.path}`);
  const where = base.ok ? `${base.baseRef}와의 merge-base ${short(rev)}` : "HEAD";

  if (details.length) {
    return fail(`기존 마이그레이션 변경 ${details.length}건(기준: ${where}) — 기존 마이그레이션은 고치지 말고 새 마이그레이션을 만든다`, details);
  }
  if (!base.ok) return skip(`${base.reason} (커밋하지 않은 기존 마이그레이션 변경은 없음)`);
  return pass(`기준: ${where}, 기존 ${existing.size}개 그대로`);
}
