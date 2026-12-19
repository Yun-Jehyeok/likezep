// 훅 스크립트 공통 실행: 표준 입력 JSON → 판정 함수 → stdout·stderr·exit code.
// 판정 함수 오류는 막지 않고(exit 1) 알린다 — 훅 버그로 세션 전체가 멈추지 않게.

export async function runHookMain(hook, decide) {
  try {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString("utf8");
    let input;
    try {
      input = JSON.parse(text || "{}");
    } catch {
      process.exit(0);
    }
    const r = decide(input);
    if (r.stdout) process.stdout.write(r.stdout);
    if (r.stderr) process.stderr.write(r.stderr);
    process.exitCode = r.code;
  } catch (e) {
    process.stderr.write(`[하네스 훅 ${hook}] 내부 오류로 검사하지 못했습니다(막지 않음): ${e instanceof Error ? e.stack : String(e)}\n`);
    process.exitCode = 1;
  }
}
