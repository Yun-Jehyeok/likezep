/**
 * 화면공유 — 멘토 1명이 공유 시작 후 나머지 5명이 공유를 받아 볼 수 있는지 확인
 *
 * 검증 항목:
 * - 6개 브라우저 컨텍스트 동시 입장
 * - 공유자가 "화면 공유" 버튼 클릭 → mediasoup produce 성공 ("공유 중단"으로 전환)
 * - 나머지 5개 컨텍스트 오른쪽 패널에 공유자 썸네일(ScreenShareTile) 표시
 * - 시청자가 썸네일을 누르면 ScreenShareOverlay("{공유자} 화면 공유 중") 표시
 *
 * 시청 UX: 썸네일을 눌러 선택하고 X로 닫는다. 공유자 수와 관계없이 같다
 * (docs/api-spec.md §2-7, `7099e0c` — 자동 오버레이는 제거됨)
 *
 * --use-fake-ui-for-media-stream 플래그로 getDisplayMedia() 자동 승인
 */
import { test, expect, testLogin, injectAuth, BASE_URL, ROOMS } from "./fixtures";

test.describe("화면공유 6명 동시 시청", () => {
  test("공유자 1명 + 시청자 5명 썸네일 수신·오버레이 시청", async ({ newContext }) => {
    const emails = Array.from({ length: 6 }, (_, i) => `e2e.share${i + 1}@test.local`);
    const auths = await Promise.all(
      emails.map((email, i) => testLogin({ email, name: `E2E 공유${i + 1}`, role: "mentor" })),
    );
    const presenterName = auths[0].user.name;

    const contexts = await Promise.all(
      auths.map(() => newContext({ permissions: ["camera", "microphone"] })),
    );
    const pages = await Promise.all(contexts.map((ctx) => ctx.newPage()));

    // 인증 주입 및 룸 이동
    await Promise.all(auths.map((auth, i) => injectAuth(pages[i], auth)));
    await Promise.all(pages.map((page) => page.goto(`${BASE_URL}/room/${ROOMS.plaza}`)));

    // 전원 캔버스 렌더링 대기
    await Promise.all(
      pages.map((page) => page.locator("canvas").waitFor({ state: "visible", timeout: 25_000 })),
    );

    // 6명 입장 확인 (첫 번째 페이지 기준)
    await expect(pages[0].locator("text=6명 접속 중")).toBeVisible({ timeout: 20_000 });

    // 공유자(pages[0])가 화면 공유 시작 — ControlButton은 title이 접근 가능한 이름
    await pages[0].getByRole("button", { name: "화면 공유" }).click();

    // 공유자 UI가 "공유 중단"으로 전환되는지 확인 (mediasoup produce 성공 기준)
    await expect(pages[0].getByRole("button", { name: "공유 중단" })).toBeVisible({ timeout: 20_000 });

    const viewers = pages.slice(1);

    // 시청자 5명에게 공유자 썸네일(button.w-28.h-20, 이름 표시)이 뜬다
    const tileOf = (page: (typeof pages)[number]) =>
      page.locator("button.w-28.h-20").filter({ hasText: presenterName });
    await Promise.all(viewers.map((page) => expect(tileOf(page)).toBeVisible({ timeout: 30_000 })));

    // 썸네일을 누르면 오버레이로 시청한다
    await Promise.all(viewers.map((page) => tileOf(page).click()));
    await Promise.all(
      viewers.map((page) =>
        expect(page.getByText(`${presenterName} 화면 공유 중`)).toBeVisible({ timeout: 15_000 }),
      ),
    );
  });
});
