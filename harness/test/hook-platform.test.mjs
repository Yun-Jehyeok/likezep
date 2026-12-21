// 훅 판정이 OS에 따라 달라지지 않는지 (#57, HN-08). CI는 Linux(ubuntu), 개발 PC는 Windows다.
// PowerShell·cmd 명령의 경로 구분자는 백슬래시인데, Linux의 path 모듈은 그것을 구분자로 보지 않는다.
// 그래서 analyze가 PowerShell·cmd 경로를 / 로 정규화했는지, 그리고 정규화한 경로를 POSIX 규칙과 Windows 규칙으로
// 풀었을 때 같은 결과(파일 이름·폴더)가 나오는지 본다. Windows에서 돌려도 Linux에서의 판정을 재현한다.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { analyzeShell } from "../../.claude/hooks/lib/analyze.mjs";
import { CASES } from "./hook-cases.mjs";

const ROOT = path.resolve("harness-platform-fixture-root");
const langOf = (c) => (c.tool === "PowerShell" ? "ps" : "bash");

/** PowerShell 도구 케이스와, Bash에서 cmd /c·powershell -Command로 들어가는 케이스(픽스처 자리표시가 없는 것) */
const SHELL_CASES = CASES.filter((c) => (c.hook === "shell" || c.hook === "role") && c.cmd != null && !c.cmd.includes("{"))
  .filter((c) => c.tool === "PowerShell" || /\b(cmd|powershell|pwsh)(\.exe)?\s/i.test(c.cmd));

describe("HN-08 하네스 훅: PowerShell·cmd 경로 판정이 Linux와 Windows에서 같다", () => {
  test("HN-08 대상 케이스가 있다", () => {
    assert.ok(SHELL_CASES.length >= 10, `PowerShell·cmd 케이스 ${SHELL_CASES.length}개`);
  });

  for (const c of SHELL_CASES) {
    test(`HN-08 ${c.tool}: ${c.name}`, () => {
      const a = analyzeShell(c.cmd, langOf(c), { cwd: ROOT, root: ROOT, home: ROOT, env: {} });
      for (const w of a.writes) {
        assert.ok(!w.raw.includes("\\"), `PowerShell·cmd 경로에 백슬래시가 남음: ${w.raw}`);
        // Linux(posix)와 Windows(win32)의 파일 이름·상위 폴더가 같아야 판정(.env·docs/·마이그레이션)이 같다
        assert.equal(path.posix.basename(w.raw), path.win32.basename(w.raw), w.raw);
        if (!path.win32.isAbsolute(w.raw)) {
          assert.equal(path.posix.normalize(w.raw), path.win32.normalize(w.raw).replace(/\\/g, "/"), w.raw);
        }
      }
    });
  }

  // CI(ubuntu)에서 allow로 나왔던 4건(run 50805596102): 백슬래시 경로의 파일 이름이 .env로 보여야 한다
  for (const cmd of [
    "Set-Content -Path apps\\server\\.env -Value 'X=1'",
    "'X=1' | Out-File apps\\server\\.env",
    "'X=1' >> apps\\server\\.env",
    "Copy-Item apps\\server\\.env.example apps\\server\\.env",
  ]) {
    test(`HN-08 PowerShell 백슬래시 경로의 파일 이름(POSIX 규칙): ${cmd}`, () => {
      const a = analyzeShell(cmd, "ps", { cwd: ROOT, root: ROOT, home: ROOT, env: {} });
      assert.ok(
        a.writes.some((w) => path.posix.basename(w.raw) === ".env" && path.posix.dirname(w.raw) === "apps/server"),
        JSON.stringify(a.writes.map((w) => w.raw)),
      );
    });
  }

  test("HN-08 PowerShell cd·Set-Location 백슬래시 경로도 / 로 풀린다", () => {
    const a = analyzeShell("Set-Location apps\\server; 'X=1' > .env", "ps", { cwd: ROOT, root: ROOT, home: ROOT, env: {} });
    const w = a.writes.find((x) => x.raw === ".env");
    assert.ok(w, JSON.stringify(a.writes));
    assert.equal(path.basename(path.dirname(w.abs)), "server");
  });

  test("HN-08 PowerShell 내용 값(커밋 메시지)의 백슬래시는 바꾸지 않는다", () => {
    const a = analyzeShell("git -C apps\\server commit -m 'a\\nAcceptance: x'", "ps", { cwd: ROOT, root: ROOT, home: ROOT, env: {} });
    const c = a.cmds.find((x) => x.name === "git");
    assert.ok(c.argv.includes("a\\nAcceptance: x"), JSON.stringify(c.argv));
  });

  test("HN-08 Bash 값의 백슬래시는 바꾸지 않는다(Linux에서는 파일 이름 글자)", () => {
    const a = analyzeShell("touch 'a\\b.txt'", "bash", { cwd: ROOT, root: ROOT, home: ROOT, env: {} });
    assert.deepEqual(
      a.writes.map((w) => w.raw),
      ["a\\b.txt"],
    );
  });
});
