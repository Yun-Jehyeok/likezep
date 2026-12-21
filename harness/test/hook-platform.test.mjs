// 훅 판정이 OS에 따라 달라지지 않는지 (#57, HN-08). CI는 Linux(ubuntu), 개발 PC는 Windows다.
// PowerShell·cmd 명령의 경로 구분자는 백슬래시인데, Linux의 path 모듈은 그것을 구분자로 보지 않는다.
// 그래서 analyze가 PowerShell·cmd 경로를 / 로 정규화했는지, 그리고 정규화한 경로를 POSIX 규칙과 Windows 규칙으로
// 풀었을 때 같은 결과(파일 이름·폴더)가 나오는지 본다. Windows에서 돌려도 Linux에서의 판정을 재현한다.
import { describe, test, before, after } from "node:test";
import os from "node:os";
import assert from "node:assert/strict";
import path from "node:path";
import { analyzeShell } from "../../.claude/hooks/lib/analyze.mjs";
import { CASES, makeFixture, runHookInProcess, verdict } from "./hook-cases.mjs";
import { cleanupAll } from "./helpers.mjs";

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

  test("HN-08 cmd 스위치(/S·/J·/A:H)와 / 로 시작하는 경로(/tmp/x)를 구분한다", () => {
    const rd = analyzeShell("rmdir /s /q /tmp/x/jx", "cmd", { cwd: ROOT, root: ROOT, home: ROOT, env: {} });
    assert.deepEqual(
      rd.writes.map((w) => [w.raw, w.recursive]),
      [["/tmp/x/jx", true]],
    );
    const del = analyzeShell("del /a:h /q /tmp/x/.env", "cmd", { cwd: ROOT, root: ROOT, home: ROOT, env: {} });
    assert.deepEqual(
      del.writes.map((w) => w.raw),
      ["/tmp/x/.env"],
    );
    const mk = analyzeShell("mklink /J /tmp/x/j9 /tmp/repo/apps/server", "cmd", { cwd: ROOT, root: ROOT, home: ROOT, env: {} });
    assert.equal(mk.links.length, 1, JSON.stringify(mk.links));
  });

  test("HN-08 Bash 값의 백슬래시는 바꾸지 않는다(Linux에서는 파일 이름 글자)", () => {
    const a = analyzeShell("touch 'a\\b.txt'", "bash", { cwd: ROOT, root: ROOT, home: ROOT, env: {} });
    assert.deepEqual(
      a.writes.map((w) => w.raw),
      ["a\\b.txt"],
    );
  });
});

// Linux CI에서는 픽스처 경로가 /tmp/likezep-harness-… 꼴이다. Windows에서도 훅은 /tmp를 임시 폴더(TEMP)로 풀므로,
// Bash 케이스의 {ROOT}·{SCRATCH}를 /tmp/… 꼴로 넣어 같은 판정이 나오는지 본다(CI run 50806976752의 cmd /c 2건 재현).
describe("HN-08 하네스 훅: 픽스처 경로를 Linux 꼴(/tmp/…)로 넣어도 판정이 같다", () => {
  let fx;
  let toPosix = null;
  before(async () => {
    fx = await makeFixture();
    const tmp = path.resolve(os.tmpdir());
    const form = (d) => {
      const abs = path.resolve(d);
      if (process.platform !== "win32" || !abs.toLowerCase().startsWith(`${tmp.toLowerCase()}${path.sep}`)) return null;
      return `/tmp/${abs.slice(tmp.length + 1).replace(/\\/g, "/")}`;
    };
    const root = form(fx.dir);
    const scratch = form(fx.scratch);
    if (root && scratch) toPosix = (s) => s.replaceAll("{ROOT}", root).replaceAll("{SCRATCH}", scratch);
  });
  after(cleanupAll);

  const posixCases = CASES.filter((c) => c.tool === "Bash" && c.cmd != null && /\{(ROOT|SCRATCH)\}/.test(c.cmd));
  for (const c of posixCases) {
    test(`HN-08 ${c.hook}${c.agent ? `(${c.agent})` : ""} /tmp 꼴: ${c.name} → ${c.expect}`, async (t) => {
      // Linux에서는 픽스처가 이미 /tmp/… 라 본 테스트(hooks.test.mjs)가 같은 것을 본다
      if (!toPosix) return t.skip("Windows에서 픽스처가 임시 폴더 아래일 때만 뜻이 있다");
      if (c.needs && !fx[c.needs]) return t.skip(`이 파일 시스템에서 ${c.needs}를 만들 수 없음`);
      const res = await runHookInProcess({ ...c, cmd: toPosix(c.cmd) }, fx);
      assert.equal(verdict(res), c.expect, `입력 ${toPosix(c.cmd)}\nexit ${res.code}\nstderr ${res.stderr}`);
    });
  }
});
