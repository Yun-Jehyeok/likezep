// PreToolUse(Bash|PowerShell) — 모든 세션(메인·서브에이전트). #57 HN-06·07·08·10.
// - 강제 push·master push, .env*·기존 마이그레이션·.git 쓰기, 운영 영향 명령(ssh·aws 쓰기·gh workflow run·gh pr merge·
//   운영 DB·운영 API 쓰기), git 설정 우회, qa가 아닌 역할의 Acceptance: → exit 2(이유·대신 할 일)
// - 운영 대상 읽기(perf:learn·운영 주소 요청·운영 BASE_URL) → 메인 세션은 ask, 서브에이전트는 exit 2
// - CLAUDE.md git add, git add -f/./-A 금지
// - git commit 전 pnpm check(실패하면 exit 2)
// 판정은 lib/hooks.mjs shellHook, 규칙은 lib/rules.mjs, 명령 분석은 lib/analyze.mjs.
import { runHookMain } from "./lib/io.mjs";
import { shellHook } from "./lib/hooks.mjs";

await runHookMain("pre-bash", (input) => shellHook(input));
