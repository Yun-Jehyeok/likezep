// 자체 테스트 도우미: OS 임시 디렉터리에 git 저장소를 만든다. 이 저장소의 파일은 건드리지 않는다.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const made = [];

export function tmpDir(label = "repo") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `likezep-harness-${label}-`));
  made.push(dir);
  return dir;
}

export function cleanupAll() {
  while (made.length) {
    fs.rmSync(made.pop(), { recursive: true, force: true, maxRetries: 3 });
  }
}

/** 사용자·시스템 git 설정, 바깥 GIT_* 환경변수, 하네스 환경변수에 영향받지 않는 환경 */
export function isolatedEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith("GIT_")) continue;
    // 하네스 환경변수(HARNESS_BASE_REF, 커밋 전 훅이 주는 HARNESS_PRECOMMIT_QA, HARNESS_HOOK_CHECK_CMD 등)는 전부 뺀다.
    // 바깥(qa 커밋 전 pnpm check)에 있으면 임시 저장소 판정이 달라진다(#58: HARNESS_PRECOMMIT_QA로 qa 커밋이 막힘).
    // 자체 테스트가 일부러 읽는 HARNESS_TEST_*는 테스트가 process.env에서 직접 읽는다.
    if (k.startsWith("HARNESS_")) continue;
    if (["SHADOW_DATABASE_URL", "DATABASE_URL"].includes(k)) continue;
    env[k] = v;
  }
  const emptyConfig = path.join(tmpDir("cfg"), "gitconfig");
  fs.writeFileSync(emptyConfig, "");
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: emptyConfig,
    GIT_AUTHOR_NAME: "harness-test",
    GIT_AUTHOR_EMAIL: "harness-test@example.invalid",
    GIT_COMMITTER_NAME: "harness-test",
    GIT_COMMITTER_EMAIL: "harness-test@example.invalid",
    GIT_TERMINAL_PROMPT: "0",
    ...extra,
  };
}

function run(cmd, args, { cwd, env, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env, windowsHide: true });
    const out = [];
    const err = [];
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("error", reject);
    child.on("close", (code) => {
      const stdout = Buffer.concat(out).toString("utf8");
      const stderr = Buffer.concat(err).toString("utf8");
      if (code !== 0) reject(new Error(`${cmd} ${args.join(" ")} 실패(${code}): ${stderr}`));
      else resolve(stdout.trim());
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
  });
}

export class TempRepo {
  /** await TempRepo.create() */
  static async create(env = isolatedEnv()) {
    // 사용자·시스템 설정을 끈 환경이라 commit.gpgsign·core.autocrlf는 기본값(false)이다.
    const r = new TempRepo(env, tmpDir());
    await r.git("init", "-q", "-b", "master");
    return r;
  }

  constructor(env, dir) {
    this.env = env;
    this.dir = dir;
  }

  git(...args) {
    return run("git", args, { cwd: this.dir, env: this.env });
  }

  write(rel, content) {
    const p = path.join(this.dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }

  remove(rel) {
    fs.rmSync(path.join(this.dir, rel), { recursive: true, force: true });
  }

  /** 모든 변경을 스테이징하고 커밋. message는 커밋 메시지 전체(트레일러 포함). */
  async commit(message) {
    await this.git("add", "-A");
    await run("git", ["commit", "-q", "-F", "-"], { cwd: this.dir, env: this.env, input: message });
  }

  head() {
    return this.git("rev-parse", "HEAD");
  }

  /** 이 저장소를 depth 1로 clone한 새 저장소 경로 */
  async shallowClone(branch = "master") {
    const dest = tmpDir("shallow");
    await run("git", ["clone", "-q", "--depth", "1", "--branch", branch, pathToFileURL(this.dir).href, dest], {
      env: this.env,
    });
    return dest;
  }
}

/** qa 커밋 메시지: git이 트레일러로 읽는 형태(마지막 문단에 빈 줄 없이). */
export const qaMessage = (subject) =>
  `${subject}\n\n본문\n\nAcceptance: qa\nCo-Authored-By: t <t@example.invalid>\n`;
