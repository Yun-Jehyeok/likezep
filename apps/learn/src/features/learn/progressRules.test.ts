import { describe, expect, test } from "vitest";
import { isPeriodicSaveDue, keepaliveSaveInit, progressAt, progressToSaveOnExit, progressUrl } from "./progressRules";

// 저장 규칙의 경계값은 인수 테스트(tests/acceptance/60-progress-rules.test.ts)가 본다.
// 여기서는 인수 테스트가 직접 보지 않는 요청 주소·형식과, 함수들을 이어 쓸 때의 결과를 본다.

describe("progressUrl", () => {
    test("API 주소 뒤에 강의·레슨 경로를 붙인다", () => {
        expect(progressUrl("http://localhost:2567", "3", 12)).toBe(
            "http://localhost:2567/api/courses/3/lessons/12/progress",
        );
    });

    test("API 주소가 비어 있으면 같은 출처의 상대 경로가 된다", () => {
        expect(progressUrl("", 3, 12)).toBe("/api/courses/3/lessons/12/progress");
    });
});

describe("keepaliveSaveInit", () => {
    test("문서가 사라져도 이어지는 JSON POST 요청을 만든다", () => {
        const init = keepaliveSaveInit({ watchedSeconds: 41, completed: false }, "token-1");
        expect(init.method).toBe("POST");
        expect(init.keepalive).toBe(true);
        expect(init.headers).toEqual({ "Content-Type": "application/json", Authorization: "Bearer token-1" });
        expect(JSON.parse(init.body as string)).toEqual({ watchedSeconds: 41, completed: false });
    });

    test("토큰이 없으면 Authorization 헤더를 넣지 않는다", () => {
        expect(keepaliveSaveInit({ watchedSeconds: 0, completed: false }, null).headers).toEqual({
            "Content-Type": "application/json",
        });
    });

    test("서버가 받는 두 필드만 보낸다", () => {
        const progress = { watchedSeconds: 41, completed: true, lessonId: 12 };
        expect(JSON.parse(keepaliveSaveInit(progress, null).body as string)).toEqual({
            watchedSeconds: 41,
            completed: true,
        });
    });
});

describe("재생 → 주기 저장 → 이탈", () => {
    const lesson = { duration: 300, completed: false };

    test("주기 저장 뒤 같은 초에 나가면 다시 보내지 않고, 더 재생했으면 새 위치를 보낸다", () => {
        const saved = progressAt(100.2, lesson);
        expect(isPeriodicSaveDue(10_000, 0)).toBe(true);
        expect(progressToSaveOnExit(progressAt(100.9, lesson), saved)).toBeNull();
        expect(progressToSaveOnExit(progressAt(103.5, lesson), saved)).toEqual({ watchedSeconds: 103, completed: false });
    });

    test("주기 저장 사이에 완료 지점을 넘기고 나가면 완료로 보낸다", () => {
        const saved = progressAt(268, lesson);
        expect(progressToSaveOnExit(progressAt(271, lesson), saved)).toEqual({ watchedSeconds: 271, completed: true });
    });
});
