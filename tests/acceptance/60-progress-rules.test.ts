/**
 * #60 진행률 저장 규칙 — 순수 함수 인수 테스트 (docs/learn/requirements.md FR-C-01·FR-C-06, 이슈 #60 완료 조건)
 *
 * 계약 (developer가 만든다): apps/learn/src/features/learn/progressRules.ts
 *   React·DOM·import.meta.env를 쓰지 않는 순수 함수만 둔다.
 *
 *   export interface Progress { watchedSeconds: number; completed: boolean }
 *
 *   // 재생 위치 → 저장할 진행률. watchedSeconds = floor(currentTime).
 *   // completed = lesson.completed || (duration > 0 && watchedSeconds >= duration * 0.9)
 *   // lesson.completed에는 서버 완료와 이 페이지에서 완료한 것을 합친 값을 넘긴다.
 *   export function progressAt(currentTime: number, lesson: { duration: number | null; completed: boolean }): Progress
 *
 *   // 5초 주기 저장 시점인가: now - lastSavedAt >= 5000 (ms, Date.now 기준)
 *   export function isPeriodicSaveDue(now: number, lastSavedAt: number): boolean
 *
 *   // 나갈 때 보낼 진행률. 보낼 것이 없으면 null.
 *   // lastSaved = 이 페이지가 서버에 있다고 아는 마지막 값(처음엔 강의 상세 응답, 이후 2xx를 확인한 저장 값).
 *   // pending이 없거나(재생·이동 없음) lastSaved와 watchedSeconds·completed가 모두 같으면 null, 하나라도 다르면 pending.
 *   export function progressToSaveOnExit(pending: Progress | null, lastSaved: Progress | null): Progress | null
 *
 * 브라우저 흐름(탭 닫기·새로고침·버튼 이동, 주소·토큰)은 e2e/60-progress-exit-save.spec.ts가 본다.
 */
import { describe, expect, test } from "vitest";
import {
  isPeriodicSaveDue,
  progressAt,
  progressToSaveOnExit,
} from "../../apps/learn/src/features/learn/progressRules";

describe("FR-C-06 이탈 저장 판단 progressToSaveOnExit", () => {
  test("FR-C-06 재생·이동이 없어 보낼 값이 없으면 보내지 않는다", () => {
    expect(progressToSaveOnExit(null, null)).toBeNull();
    expect(progressToSaveOnExit(null, { watchedSeconds: 120, completed: false })).toBeNull();
  });

  test("FR-C-06 서버에 있는 마지막 값과 같으면 보내지 않는다 (이어보기 위치로 이동만 함)", () => {
    expect(progressToSaveOnExit({ watchedSeconds: 120, completed: false }, { watchedSeconds: 120, completed: false })).toBeNull();
    expect(progressToSaveOnExit({ watchedSeconds: 290, completed: true }, { watchedSeconds: 290, completed: true })).toBeNull();
  });

  test("FR-C-06 위치가 다르면 그 값을 보낸다 (재생했거나 일시정지 상태로 옮김)", () => {
    expect(progressToSaveOnExit({ watchedSeconds: 130, completed: false }, { watchedSeconds: 0, completed: false })).toEqual({
      watchedSeconds: 130,
      completed: false,
    });
    expect(progressToSaveOnExit({ watchedSeconds: 10, completed: false }, { watchedSeconds: 160, completed: false })).toEqual({
      watchedSeconds: 10,
      completed: false,
    });
  });

  test("FR-C-06 서버 값을 모르면(null) 보낼 값을 그대로 보낸다", () => {
    expect(progressToSaveOnExit({ watchedSeconds: 41, completed: false }, null)).toEqual({ watchedSeconds: 41, completed: false });
  });

  test("FR-C-06 완료 여부만 달라도 보낸다", () => {
    expect(progressToSaveOnExit({ watchedSeconds: 270, completed: true }, { watchedSeconds: 270, completed: false })).toEqual({
      watchedSeconds: 270,
      completed: true,
    });
  });
});

describe("FR-C-06 완료 레슨 유지 progressAt", () => {
  test("FR-C-06 이미 완료된 레슨은 앞부분 위치여도 완료로 남는다", () => {
    expect(progressAt(3.4, { duration: 300, completed: true })).toEqual({ watchedSeconds: 3, completed: true });
  });

  test("FR-C-06 이미 완료된 레슨은 길이를 몰라도 완료로 남는다", () => {
    expect(progressAt(10, { duration: null, completed: true })).toEqual({ watchedSeconds: 10, completed: true });
  });
});

describe("FR-C-01 위치·완료 계산 progressAt", () => {
  test("FR-C-01 watchedSeconds는 currentTime의 내림이다", () => {
    expect(progressAt(41.9, { duration: 300, completed: false }).watchedSeconds).toBe(41);
    expect(progressAt(0, { duration: 300, completed: false })).toEqual({ watchedSeconds: 0, completed: false });
  });

  test("FR-C-01 duration*0.9 이상이면 완료 (300초 레슨: 269.99초 미완료, 270초 완료)", () => {
    expect(progressAt(269.99, { duration: 300, completed: false })).toEqual({ watchedSeconds: 269, completed: false });
    expect(progressAt(270, { duration: 300, completed: false })).toEqual({ watchedSeconds: 270, completed: true });
    expect(progressAt(299.5, { duration: 300, completed: false })).toEqual({ watchedSeconds: 299, completed: true });
  });

  test("FR-C-01 길이가 없거나 0이면 위치와 관계없이 미완료", () => {
    expect(progressAt(500, { duration: null, completed: false }).completed).toBe(false);
    expect(progressAt(500, { duration: 0, completed: false }).completed).toBe(false);
  });
});

describe("FR-C-01 5초 주기 저장 isPeriodicSaveDue", () => {
  const T = 1_800_000_000_000;

  test("FR-C-01 마지막 저장 뒤 5000ms 미만이면 저장하지 않는다", () => {
    expect(isPeriodicSaveDue(T, T)).toBe(false);
    expect(isPeriodicSaveDue(T, T - 4_999)).toBe(false);
  });

  test("FR-C-01 마지막 저장 뒤 5000ms 이상이면 저장한다", () => {
    expect(isPeriodicSaveDue(T, T - 5_000)).toBe(true);
    expect(isPeriodicSaveDue(T, T - 60_000)).toBe(true);
  });

  test("FR-C-01 아직 저장한 적이 없으면(lastSavedAt 0) 첫 timeupdate에서 저장한다", () => {
    expect(isPeriodicSaveDue(T, 0)).toBe(true);
  });
});
