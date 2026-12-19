// 역할별 차단 (HN-09). 에이전트 정의 frontmatter의 hooks에서 부른다: node role-guard.mjs <developer|qa|planner>
//   developer — docs/·tests/acceptance/·e2e/ 수정 금지 (기존 마이그레이션·.env는 모든 세션 규칙이 막는다)
//   qa        — tests/acceptance/·e2e/ 밖 수정 금지
//   planner   — docs/·work/ 밖 수정 금지
// 저장소 밖(스크래치·임시 디렉터리)은 막지 않는다. 단 사용자 Claude 설정(~/.claude의 settings·hooks·agents 등)은 막는다.
// Edit|Write|MultiEdit|NotebookEdit은 파일 경로, Bash|PowerShell은 명령이 쓰는 경로(lib/analyze.mjs)를 본다.
// 판정은 lib/hooks.mjs roleHook, 규칙은 lib/rules.mjs ROLES.
import { runHookMain } from "./lib/io.mjs";
import { roleHook } from "./lib/hooks.mjs";

await runHookMain("role-guard", (input) => roleHook(process.argv[2], input));
