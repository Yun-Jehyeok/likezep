import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
    CLIENT_WAIT_MS,
    INFLIGHT_TIMEOUT_MS,
    createDisconnectMonitor,
    type MonitorEnv,
    type SentryClientLike,
    type SentryEventLike,
} from "./disconnectMonitor.js";
import { MAX_RECORD_AGE_MS, RECORDS_KEY, type DisconnectEvent, type DisconnectRecord } from "./disconnectRecords.js";

/** localStorage 흉내 (throws=true면 모든 접근이 예외) */
class MemoryStorage {
    data = new Map<string, string>();
    throws = false;
    getItem(k: string) {
        if (this.throws) throw new Error("denied");
        return this.data.get(k) ?? null;
    }
    setItem(k: string, v: string) {
        if (this.throws) throw new Error("quota");
        this.data.set(k, v);
    }
    removeItem(k: string) {
        if (this.throws) throw new Error("denied");
        this.data.delete(k);
    }
}

/** Sentry 클라이언트 흉내. capture한 이벤트를 모으고, respond()로 전송 결과를 낸다 */
class FakeClient implements SentryClientLike {
    readonly key = {};
    captured: DisconnectEvent[] = [];
    private after: ((e: SentryEventLike, r: { statusCode?: number }) => void)[] = [];
    private post: ((e: SentryEventLike) => void)[] = [];
    onAfterSend(cb: (e: SentryEventLike, r: { statusCode?: number }) => void) {
        this.after.push(cb);
    }
    onPostprocess(cb: (e: SentryEventLike) => void) {
        this.post.push(cb);
    }
    capture(event: DisconnectEvent) {
        this.captured.push(event);
    }
    /** SDK가 이벤트를 처리하는 것처럼 postprocess 훅을 돌린다 */
    process(event: SentryEventLike) {
        for (const cb of this.post) cb(event);
        return event;
    }
    respond(eventId: string, statusCode?: number) {
        const ev = this.captured.find((e) => e.event_id === eventId)!;
        for (const cb of this.after) cb(ev, statusCode === undefined ? {} : { statusCode });
    }
    get hookCount() {
        return this.after.length;
    }
}

let storage: MemoryStorage;
let client: FakeClient | null;
let online: boolean;
let visibility: "visible" | "hidden";
let bytes = 0;

function makeEnv(): MonitorEnv {
    return {
        now: () => Date.now(),
        storage: () => storage,
        isOnline: () => online,
        visibility: () => visibility,
        randomBytes: (n) => Uint8Array.from({ length: n }, () => bytes++ & 0xff),
        getSentryClient: async () => client,
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
        setInterval: (fn, ms) => setInterval(fn, ms),
        clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
    };
}

const stored = (): DisconnectRecord[] => JSON.parse(storage.data.get(RECORDS_KEY) ?? "[]");
const info = (roomId = "room-1") => ({ roomId, userId: "user-uuid", joinedAt: Date.now() });

beforeEach(() => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    storage = new MemoryStorage();
    client = new FakeClient();
    online = true;
    visibility = "visible";
});
afterEach(() => {
    vi.useRealTimers();
});

describe("FR-R-01 기록 생성", () => {
    test("FR-R-01 예기치 않은 종료에 기록 1건 — 그 순간 상태와 마지막 이벤트 시각", async () => {
        const m = createDisconnectMonitor(makeEnv());
        m.start();
        const w = m.watchRoom(info());
        vi.advanceTimersByTime(3000);
        m.onFreeze();
        const tFreeze = Date.now();
        vi.advanceTimersByTime(500);
        m.onResume();
        w.markServerMessage();
        const tMsg = Date.now();
        visibility = "hidden";
        m.onVisibilityChange();
        const tHidden = Date.now();
        online = false;
        m.onOffline();
        vi.advanceTimersByTime(100);

        expect(w.handleLeave(4999, "bye")).toBe(true);
        const [r] = stored();
        expect(r).toMatchObject({
            v: 1,
            userId: "user-uuid",
            roomId: "room-1",
            closeCode: 4999,
            closeReason: "bye",
            closedAt: Date.now(),
            visibility: "hidden",
            lastHiddenAt: tHidden,
            lastVisibleAt: null,
            online: false,
            lastOfflineAt: tHidden,
            lastOnlineAt: null,
            lastFreezeAt: tFreeze,
            lastResumeAt: tFreeze + 500,
            lastServerMessageAt: tMsg,
        });
        expect(r.id).toMatch(/^[0-9a-f]{32}$/);
        expect(r.maxTimerGapMs).toBeGreaterThanOrEqual(1000);

        // 같은 연결에서 두 번 와도 1건
        w.handleLeave(4999, "again");
        expect(stored()).toHaveLength(1);
    });

    test("FR-R-07 localStorage를 못 써도 예외 없이 끝나고 배너용 결과는 그대로", async () => {
        storage.throws = true;
        const m = createDisconnectMonitor(makeEnv());
        const w = m.watchRoom(info());
        expect(() => w.handleLeave(1006)).not.toThrow();
        expect(w.handleLeave(1006)).toBe(true);
        await vi.runOnlyPendingTimersAsync();
        // 저장은 못 했어도 보내기는 시도한다
        expect(client!.captured).toHaveLength(1);
    });
});

describe("FR-R-02 스스로 나간 종료", () => {
    test("FR-R-02 markSelfLeave 뒤의 종료(4000 포함)는 기록하지 않는다", () => {
        const m = createDisconnectMonitor(makeEnv());
        const w = m.watchRoom(info());
        w.markSelfLeave();
        expect(w.handleLeave(4000)).toBe(false);
        expect(storage.data.has(RECORDS_KEY)).toBe(false);
    });

    test("FR-R-02 pagehide 뒤에 닫힌 연결은 기록하지 않고, pageshow 뒤에는 다시 센다", () => {
        const m = createDisconnectMonitor(makeEnv());
        m.onPageHide();
        expect(m.watchRoom(info()).handleLeave(1001)).toBe(false);
        m.onPageShow();
        expect(m.watchRoom(info()).handleLeave(1006)).toBe(true);
        expect(stored()).toHaveLength(1);
    });

    test("FR-R-02 close code 4000이어도 스스로 나가지 않았으면 기록한다", () => {
        const m = createDisconnectMonitor(makeEnv());
        expect(m.watchRoom(info()).handleLeave(4000)).toBe(true);
        expect(stored()[0].closeCode).toBe(4000);
    });
});

describe("FR-R-03 전송", () => {
    test("FR-R-03 끊긴 순간 immediate로 보내고 2xx 뒤에만 지운다", async () => {
        const m = createDisconnectMonitor(makeEnv());
        m.watchRoom(info()).handleLeave(1006);
        await vi.advanceTimersByTimeAsync(0);
        const [ev] = client!.captured;
        const [r] = stored();
        expect(ev.event_id).toBe(r.id);
        expect(ev.tags.ws_delivery).toBe("immediate");

        client!.respond(r.id, 500);
        expect(stored()).toHaveLength(1);
        client!.respond(r.id); // 네트워크 실패(statusCode 없음)
        expect(stored()).toHaveLength(1);
        client!.respond(r.id, 200);
        expect(storage.data.has(RECORDS_KEY)).toBe(false);
    });

    test("FR-R-03 클라이언트가 없으면 보내지 않고 기록을 남긴다", async () => {
        client = null;
        const m = createDisconnectMonitor(makeEnv());
        m.watchRoom(info()).handleLeave(1006);
        await vi.advanceTimersByTimeAsync(0);
        expect(stored()).toHaveLength(1);
    });

    test("FR-R-06 이 이벤트에서만 breadcrumb·주소 query·User-Agent 외 헤더를 뺀다", async () => {
        const m = createDisconnectMonitor(makeEnv());
        m.watchRoom(info()).handleLeave(1006);
        await vi.advanceTimersByTimeAsync(0);
        const ours = client!.process({
            ...client!.captured[0],
            breadcrumbs: [{ message: "console: 홍길동" }],
            request: { url: "https://x.test/room/1?q=a", headers: { "User-Agent": "UA", Referer: "https://x.test/admin?q=홍길동" } },
        });
        expect(ours.breadcrumbs).toBeUndefined();
        expect(ours.request).toEqual({ url: "https://x.test/room/1", headers: { "User-Agent": "UA" } });

        const other = client!.process({ event_id: "x", breadcrumbs: [1] });
        expect(other.breadcrumbs).toEqual([1]);
    });

    test("FR-R-03 훅은 클라이언트마다 한 번만 단다", async () => {
        const m = createDisconnectMonitor(makeEnv());
        m.watchRoom(info()).handleLeave(1006);
        m.watchRoom(info()).handleLeave(1006);
        await vi.advanceTimersByTimeAsync(0);
        expect(client!.captured).toHaveLength(2);
        expect(client!.hookCount).toBe(1);
    });
});

describe("FR-R-04 보관과 재전송", () => {
    test("FR-R-04 오프라인이면 끊긴 순간 보내지 않고 online 이벤트에 deferred로 보낸다", async () => {
        online = false;
        const m = createDisconnectMonitor(makeEnv());
        m.watchRoom(info()).handleLeave(1006);
        await vi.advanceTimersByTimeAsync(0);
        expect(client!.captured).toHaveLength(0);

        online = true;
        m.onOnline();
        await vi.advanceTimersByTimeAsync(0);
        expect(client!.captured).toHaveLength(1);
        expect(client!.captured[0].tags.ws_delivery).toBe("deferred");
        expect(client!.captured[0].event_id).toBe(stored()[0].id);
    });

    test("FR-R-04 전송 중인 기록은 다시 보내지 않고, 2xx 뒤에는 다시 보내지 않는다", async () => {
        const m = createDisconnectMonitor(makeEnv());
        m.watchRoom(info()).handleLeave(1006);
        m.onOnline();
        m.onOnline();
        await vi.advanceTimersByTimeAsync(0);
        m.onOnline();
        await vi.advanceTimersByTimeAsync(0);
        expect(client!.captured).toHaveLength(1);

        client!.respond(client!.captured[0].event_id, 200);
        m.onOnline();
        await vi.advanceTimersByTimeAsync(0);
        expect(client!.captured).toHaveLength(1);
    });

    test("FR-R-04 결과가 안 오면(SDK가 버림) 일정 시간 뒤 다시 보낼 수 있다", async () => {
        const m = createDisconnectMonitor(makeEnv());
        m.watchRoom(info()).handleLeave(1006);
        await vi.advanceTimersByTimeAsync(INFLIGHT_TIMEOUT_MS + 1);
        m.onOnline();
        await vi.advanceTimersByTimeAsync(0);
        expect(client!.captured).toHaveLength(2);
        expect(client!.captured[1].event_id).toBe(client!.captured[0].event_id);
    });

    test("FR-R-04 룸 화면을 열 때 남은 기록을 같은 event_id로 보낸다", async () => {
        const first = createDisconnectMonitor(makeEnv());
        client = null;
        first.watchRoom(info()).handleLeave(1006);
        await vi.advanceTimersByTimeAsync(0);
        const [r] = stored();

        client = new FakeClient(); // 다음 페이지
        const next = createDisconnectMonitor(makeEnv());
        next.onRoomScreenOpen();
        await vi.advanceTimersByTimeAsync(0);
        expect(client.captured.map((e) => e.event_id)).toEqual([r.id]);
        expect(client.captured[0].tags.ws_delivery).toBe("deferred");
    });

    test("FR-R-04 클라이언트가 늦게 생기면 60초 안에 보내고, 60초가 지나면 그만 본다", async () => {
        storage.setItem(RECORDS_KEY, JSON.stringify([]));
        const first = createDisconnectMonitor(makeEnv());
        client = null;
        first.watchRoom(info()).handleLeave(1006);
        await vi.advanceTimersByTimeAsync(0);

        let calls = 0;
        const late = new FakeClient();
        const env = makeEnv();
        env.getSentryClient = async () => {
            calls++;
            return Date.now() >= start + 20_000 ? late : null;
        };
        const start = Date.now();
        const m = createDisconnectMonitor(env);
        m.onRoomScreenOpen();
        await vi.advanceTimersByTimeAsync(19_000);
        expect(late.captured).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(3_000);
        expect(late.captured).toHaveLength(1);

        // 찾은 뒤에는 더 확인하지 않는다
        const after = calls;
        await vi.advanceTimersByTimeAsync(CLIENT_WAIT_MS);
        expect(calls).toBe(after);
    });

    test("FR-R-04 클라이언트가 끝내 없으면 60초 뒤 확인을 멈춘다", async () => {
        let calls = 0;
        const env = makeEnv();
        env.getSentryClient = async () => {
            calls++;
            return null;
        };
        const m = createDisconnectMonitor(env);
        m.onRoomScreenOpen();
        await vi.advanceTimersByTimeAsync(CLIENT_WAIT_MS + 5_000);
        const settled = calls;
        await vi.advanceTimersByTimeAsync(30_000);
        expect(calls).toBe(settled);
    });
});

describe("FR-R-05 보관 상한·만료·손상", () => {
    test("FR-R-05 룸 화면을 열면 7일 지난 기록·깨진 항목을 지운다(클라이언트가 없어도)", async () => {
        client = null;
        const now = Date.now();
        const m0 = createDisconnectMonitor(makeEnv());
        m0.watchRoom(info()).handleLeave(1006);
        const [fresh] = stored();
        const old = { ...fresh, id: "b".repeat(32), closedAt: now - MAX_RECORD_AGE_MS - 1 };
        storage.setItem(RECORDS_KEY, JSON.stringify([old, "garbage", fresh]));

        createDisconnectMonitor(makeEnv()).onRoomScreenOpen();
        expect(stored().map((r) => r.id)).toEqual([fresh.id]);
    });

    test("FR-R-05 저장값이 JSON이 아니면 버리고 새 기록을 남긴다", () => {
        storage.setItem(RECORDS_KEY, "{not json");
        const m = createDisconnectMonitor(makeEnv());
        client = null;
        m.watchRoom(info()).handleLeave(1006);
        expect(stored()).toHaveLength(1);
    });
});
