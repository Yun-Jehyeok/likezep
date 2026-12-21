// PreToolUse(Edit|Write|MultiEdit|NotebookEdit) — 모든 세션. #57 HN-06·07.
// - .env*(.env.example 제외)·기존 마이그레이션·.git 안·git 설정 파일 → exit 2
// - 아키텍처 규칙(CLAUDE.md 절대 규칙): game/ React 금지, rooms/logic/ Colyseus 금지, db/ 밖 Prisma 금지 → exit 2
// 경로는 realpath로 풀어서(심볼릭 링크·하드 링크) 본다. 판정은 lib/hooks.mjs editHook.
import { runHookMain } from "./lib/io.mjs";
import { editHook } from "./lib/hooks.mjs";

await runHookMain("pre-edit", (input) => editHook(input));
