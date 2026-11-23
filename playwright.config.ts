import { defineConfig, devices } from "@playwright/test";

// 인수 테스트(사용자 흐름)는 로컬 스택 위에서만 돈다: docker postgres·coturn + `pnpm dev` + seed.
// 운영 주소를 기본값으로 두지 않는다. 다른 대상이 필요하면 환경변수로 명시한다.
//   BASE_URL — 웹(shell) 주소. 기본 로컬 Vite(5173)
//   API_URL  — API·실시간 서버 주소. 기본 로컬 서버(2567). 웹과 호스트가 다르다
const BASE_URL = process.env.BASE_URL || "http://localhost:5173";
const API_URL = process.env.API_URL || "http://localhost:2567";

// 테스트 코드(fixtures 등)가 같은 기본값을 읽도록 워커에 넘긴다.
process.env.BASE_URL = BASE_URL;
process.env.API_URL = API_URL;

export default defineConfig({
  // Playwright 인수 테스트: tests/acceptance/e2e/*.spec.ts
  // vitest 인수 테스트(*.test.ts)는 vitest.acceptance.config.mts가 맡는다.
  testDir: "./tests/acceptance/e2e",
  testMatch: "*.spec.ts",
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"], ["html", { open: "never", outputFolder: "e2e-report" }]],
  use: {
    baseURL: BASE_URL,
    trace: "retain-on-failure",
    video: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        launchOptions: {
          args: [
            "--use-fake-ui-for-media-stream",
            "--use-fake-device-for-media-stream",
          ],
        },
        permissions: ["camera", "microphone"],
        viewport: { width: 1280, height: 720 },
      },
    },
  ],
});
