// PreToolUse(WebFetch, MCP 도구) — 모든 세션. HN-07 운영 대상 읽기.
// 운영 주소(like-zep.shop)로 가는 요청은 메인 세션에서는 매번 확인(ask), 서브에이전트에서는 막는다(exit 2).
// 판정은 lib/hooks.mjs webHook.
import { runHookMain } from "./lib/io.mjs";
import { webHook } from "./lib/hooks.mjs";

await runHookMain("pre-web", (input) => webHook(input));
