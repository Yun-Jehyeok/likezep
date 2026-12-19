import { describe, expect, test } from "vitest";
import {
    MAX_RECORD_AGE_MS,
    MAX_RECORDS,
    SENTRY_FINGERPRINT,
    appendRecord,
    buildDisconnectEvent,
    clampCloseReason,
    createTimerGapTracker,
    disconnectMessage,
    dropExpired,
    isValidRecord,
    newRecordId,
    parseRecords,
    serializeRecords,
    stripUrlQuery,
    type DisconnectRecord,
} from "./disconnectRecords.js";

let seq = 0;
function record(p: Partial<DisconnectRecord> = {}): DisconnectRecord {
    seq++;
    return {
        id: seq.toString(16).padStart(8, "0").padEnd(32, "a"),
        v: 1,
        userId: "user-uuid",
        roomId: "room-1",
        closeCode: 1006,
        closeReason: "",
        closedAt: 1_000_000,
        joinedAt: 900_000,
        visibility: "visible",
        lastHiddenAt: null,
        lastVisibleAt: null,
        online: true,
        lastOfflineAt: null,
        lastOnlineAt: null,
        lastFreezeAt: null,
        lastResumeAt: null,
        lastServerMessageAt: null,
        maxTimerGapMs: 1000,
        maxTimerGapEndAt: null,
        ...p,
    };
}

describe("FR-R-05 저장값 검증", () => {
    test("FR-R-05 올바른 기록만 남기고 깨진 항목은 버린다", () => {
        const ok = record();
        const missing: Partial<DisconnectRecord> = record();
        delete missing.roomId;
        const wrongV = { ...record(), v: 2 };
        const badId = record({ id: "XYZ" });
        const badNullable = { ...record(), lastFreezeAt: "1" };
        const raw = JSON.stringify([missing, "garbage", null, 42, wrongV, badId, badNullable, ok]);
        expect(parseRecords(raw)).toEqual([ok]);
    });

    test("FR-R-05 없음·JSON 아님·배열 아님은 빈 배열", () => {
        expect(parseRecords(null)).toEqual([]);
        expect(parseRecords("{not json")).toEqual([]);
        expect(parseRecords(JSON.stringify(record()))).toEqual([]);
        expect(parseRecords('"text"')).toEqual([]);
    });

    test("FR-R-05 isValidRecord는 nullable 시각에 null과 숫자를 받는다", () => {
        expect(isValidRecord(record({ lastHiddenAt: 5, maxTimerGapEndAt: 7 }))).toBe(true);
        expect(isValidRecord(record({ visibility: "prerender" as never }))).toBe(false);
        expect(isValidRecord(record({ closedAt: Number.NaN }))).toBe(false);
    });
});

describe("FR-R-05 상한·만료", () => {
    test("FR-R-05 상한을 넘으면 가장 오래된 기록부터 버린다", () => {
        const list = Array.from({ length: MAX_RECORDS }, () => record());
        const added = record();
        const next = appendRecord(list, added);
        expect(next).toHaveLength(MAX_RECORDS);
        expect(next[0]).toBe(list[1]);
        expect(next.at(-1)).toBe(added);
    });

    test("FR-R-05 7일 지난 기록은 뺀다", () => {
        const now = 10 * MAX_RECORD_AGE_MS;
        const old = record({ closedAt: now - MAX_RECORD_AGE_MS - 1 });
        const edge = record({ closedAt: now - MAX_RECORD_AGE_MS });
        const fresh = record({ closedAt: now - 1000 });
        expect(dropExpired([old, edge, fresh], now)).toEqual([edge, fresh]);
    });

    test("FR-R-05 빈 목록은 키를 지운다(null)", () => {
        expect(serializeRecords([])).toBeNull();
        const r = record();
        expect(serializeRecords([r])).toBe(JSON.stringify([r]));
    });
});

describe("FR-R-01 기록 값", () => {
    test("FR-R-01 id는 16진수 32자", () => {
        const id = newRecordId((n) => Uint8Array.from({ length: n }, (_, i) => i * 17));
        expect(id).toMatch(/^[0-9a-f]{32}$/);
        expect(id.startsWith("00112233")).toBe(true);
    });

    test("FR-R-01 close reason은 200자까지, 문자열이 아니면 빈 문자열", () => {
        expect(clampCloseReason("x".repeat(300))).toHaveLength(200);
        expect(clampCloseReason(undefined)).toBe("");
        expect(clampCloseReason("bye")).toBe("bye");
    });
});

describe("FR-R-03 Sentry 이벤트 모양", () => {
    test("FR-R-03 message·fingerprint·event_id·timestamp·user·tags·context", () => {
        const r = record({ closeCode: 4000, visibility: "hidden", online: false, closedAt: 1_700_000_000_123 });
        const ev = buildDisconnectEvent(r, "deferred", 1_700_000_100_000);
        expect(ev.event_id).toBe(r.id);
        expect(ev.message).toBe(`room ws disconnected (code 4000) #${r.id.slice(0, 8)}`);
        expect(ev.level).toBe("warning");
        expect(ev.fingerprint).toEqual([SENTRY_FINGERPRINT]);
        expect(ev.timestamp * 1000).toBeCloseTo(r.closedAt, 3);
        expect(ev.user).toEqual({ id: "user-uuid" });
        expect(ev.tags).toEqual({
            ws_close_code: "4000",
            ws_visibility: "hidden",
            ws_online: "false",
            ws_delivery: "deferred",
            room_id: "room-1",
        });
        expect(ev.contexts.ws_disconnect).toEqual({ ...r, sentAt: 1_700_000_100_000 });
    });

    test("FR-R-03 기록마다 message가 다르다(Dedupe 회피)", () => {
        expect(disconnectMessage(record())).not.toBe(disconnectMessage(record()));
    });

    test("FR-R-06 이벤트 사용자 정보는 내부 UUID 하나", () => {
        const ev = buildDisconnectEvent(record(), "immediate", 0);
        expect(Object.keys(ev.user)).toEqual(["id"]);
    });

    test("FR-R-06 페이지 주소에서 query·hash를 뺀다", () => {
        expect(stripUrlQuery("https://a.test/admin?q=name#x")).toBe("https://a.test/admin");
        expect(stripUrlQuery("https://a.test/room/1")).toBe("https://a.test/room/1");
    });
});

describe("FR-R-01 1초 타이머 최장 공백", () => {
    test("FR-R-01 최근 10분 안의 가장 긴 공백과 그 끝 시각", () => {
        const g = createTimerGapTracker(0);
        g.tick(1000);
        g.tick(5000); // 4초 공백
        g.tick(6000);
        expect(g.maxGap(6200)).toEqual({ gapMs: 4000, endAt: 5000 });
    });

    test("FR-R-01 10분보다 오래된 공백은 빠진다", () => {
        const g = createTimerGapTracker(0);
        g.tick(61_000); // 61초 공백, 끝 61초
        for (let t = 62_000; t <= 61_000 + 10 * 60_000 + 2000; t += 1000) g.tick(t);
        const at = 61_000 + 10 * 60_000 + 2500;
        expect(g.maxGap(at).gapMs).toBe(1000);
    });

    test("FR-R-01 아직 끝나지 않은 공백(멈췄다 깨어난 직후)도 센다", () => {
        const g = createTimerGapTracker(0);
        g.tick(1000);
        expect(g.maxGap(91_000)).toEqual({ gapMs: 90_000, endAt: 91_000 });
    });

    test("FR-R-01 추적 직후에는 공백 0, 끝 시각 null", () => {
        const g = createTimerGapTracker(500);
        expect(g.maxGap(500)).toEqual({ gapMs: 0, endAt: null });
    });
});
