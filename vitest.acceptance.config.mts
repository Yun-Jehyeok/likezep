import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// vitest 인수 테스트(권한 매트릭스·경계값 등): tests/acceptance/**/*.test.ts
// Playwright 인수 테스트(*.spec.ts)는 playwright.config.ts가 맡는다.
// 실행: pnpm test:acceptance  (테스트 파일이 없어도 통과)
export default defineConfig({
  test: {
    // 어디서 실행하든 저장소 루트 기준으로 찾는다.
    root: fileURLToPath(new URL(".", import.meta.url)),
    include: ["tests/acceptance/**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**"],
    passWithNoTests: true,
    env: {
      // API·실시간 서버 주소. 기본 로컬 서버. 운영 주소를 기본값으로 두지 않는다.
      API_URL: process.env.API_URL || "http://localhost:2567",
    },
  },
});
