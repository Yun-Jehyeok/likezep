import { describe, it, expect } from "vitest";
import { loadConfig } from "./config.js";

const PRODUCTION = {
  NODE_ENV: "production",
  DATABASE_URL: "postgresql://u:db-password-value@localhost:5432/x",
  JWT_SECRET: "j".repeat(40),
  GOOGLE_CLIENT_ID: "google-id-value",
  GOOGLE_CLIENT_SECRET: "google-secret-value",
  TURN_SECRET: "turn-secret-value",
  TURN_HOST: "turn.example.test",
  MEDIASOUP_ANNOUNCED_IP: "192.0.2.1",
  MONITOR_PASSWORD: "monitor-password-value",
  CORS_ORIGINS: "https://example.test",
  S3_VIDEOS_BUCKET: "bucket-value",
};
const REQUIRED = Object.keys(PRODUCTION).filter((k) => k !== "NODE_ENV");

function failure(env: NodeJS.ProcessEnv): string {
  try {
    loadConfig(env);
  } catch (e) {
    return (e as Error).message;
  }
  return "";
}

describe("OP-01 운영 환경변수 확인", () => {
  it("필수 키가 모두 있으면 통과한다", () => {
    expect(loadConfig(PRODUCTION).NODE_ENV).toBe("production");
  });

  it.each(REQUIRED)("%s가 없거나 비어 있으면 그 키 이름으로 실패한다", (key) => {
    expect(failure({ ...PRODUCTION, [key]: undefined })).toMatch(new RegExp(`- ${key}: `));
    expect(failure({ ...PRODUCTION, [key]: " " })).toMatch(new RegExp(`- ${key}: `));
  });

  it.each([
    ["JWT_SECRET", "dev-secret-change-in-production"],
    ["JWT_SECRET", "change-me-to-a-long-random-secret"],
    ["JWT_SECRET", "j".repeat(31)],
    ["MONITOR_PASSWORD", "changeme"],
    ["CORS_ORIGINS", "*"],
    ["CORS_ORIGINS", "https://example.test, *"],
    ["E2E_ENABLED", "true"],
  ])("%s=%s 이면 실패한다", (key, value) => {
    expect(failure({ ...PRODUCTION, [key]: value })).toMatch(new RegExp(`- ${key}: `));
  });

  it("잘못된 키를 한 번에 모두 알리고 값은 적지 않는다", () => {
    const message = failure({ ...PRODUCTION, JWT_SECRET: "short-secret-value", MONITOR_PASSWORD: "changeme", TURN_HOST: "" });
    expect(message).toContain("JWT_SECRET");
    expect(message).toContain("MONITOR_PASSWORD");
    expect(message).toContain("TURN_HOST");
    for (const value of [...Object.values(PRODUCTION).slice(1), "short-secret-value", "changeme"]) {
      expect(message).not.toContain(value);
    }
  });

  it("형식이 잘못된 값도 키 이름만 알린다", () => {
    const message = failure({ PORT: "not-a-port" });
    expect(message).toContain("PORT");
    expect(message).not.toContain("not-a-port");
  });

  it("개발 모드는 빈 환경에서도 뜨고 E2E 로그인을 켤 수 있다", () => {
    expect(loadConfig({}).NODE_ENV).toBe("development");
    expect(loadConfig({ E2E_ENABLED: "true" }).E2E_ENABLED).toBe(true);
  });

  it("OP-02 버킷 이름에 기본값이 없다", () => {
    expect(loadConfig({}).S3_VIDEOS_BUCKET).toBeUndefined();
  });
});
