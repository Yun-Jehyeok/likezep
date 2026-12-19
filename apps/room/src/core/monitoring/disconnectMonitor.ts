/**
 * 룸 연결 끊김 기록기 — 예기치 않은 종료를 기록하고 Sentry로 보낸다 (docs/requirements.md §15-1, #56)
 *
 * 목적은 "서버 연결이 끊어졌습니다" 배너의 원인 판정 자료다. 끊김을 고치거나 재연결하지 않는다.
 *
 * 흐름
 * 1. 페이지 단위로 탭·네트워크 상태(visibility·online·freeze/resume·pagehide)와 1초 타이머 공백을 계속 잰다.
 * 2. 룸 입장에 성공하면 watchRoom()으로 그 연결을 맡긴다. 스스로 나갈 때는 leave() 전에 markSelfLeave().
 * 3. onLeave가 왔는데 스스로 나가는 중도, 페이지를 떠나는 중(pagehide 뒤)도 아니면 기록을 만들어
 *    localStorage에 먼저 넣고 바로 보낸다(immediate).
 * 4. 남은 기록은 online 이벤트, 룸 화면을 열 때(Sentry 클라이언트가 늦으면 60초 동안 확인) 보낸다(deferred).
 * 5. Sentry가 2xx로 받은 기록만 지운다.
 *
 * Sentry: shell이 초기화한 전역 클라이언트를 쓴다. room은 SDK를 동적 import만 하고 초기화하지 않는다.
 * 클라이언트가 없으면(DSN 없음·아직 로드 전·로드 실패) 보내지 않고 기록을 남긴다.
 *
 * 계측이 실패해도 룸 동작에 영향이 없도록 밖으로 예외를 던지지 않는다(FR-R-07).
 * 브라우저 전역은 env로 받는다(단위 테스트용). 실제 연결은 ./wsDisconnect.ts.
 */
import {
    RECORDS_KEY,
    TIMER_INTERVAL_MS,
    appendRecord,
    buildDisconnectEvent,
    clampCloseReason,
    createTimerGapTracker,
    dropExpired,
    isDisconnectEvent,
    newRecordId,
    parseRecords,
    serializeRecords,
    stripUrlQuery,
    type Delivery,
    type DisconnectEvent,
    type DisconnectRecord,
    type Visibility,
} from "./disconnectRecords.js";

/** 룸 화면을 연 뒤 Sentry 클라이언트를 기다리는 시간 (shell은 늦어도 페이지 로드 15초 뒤 초기화) */
export const CLIENT_WAIT_MS = 60_000;
export const CLIENT_POLL_MS = 2_000;
/**
 * 전송 결과(afterSendEvent)가 이 시간 안에 안 오면 "전송 중" 표시를 푼다. 이벤트가 SDK 안에서 버려진 경우
 * (Dedupe가 같은 페이지 재전송을 직전 이벤트와 같다고 보는 등) 결과가 오지 않기 때문이다. 기록은 남는다.
 */
export const INFLIGHT_TIMEOUT_MS = 30_000;

/** 이벤트 중 계측이 건드리는 부분 (Sentry Event와 호환) */
export interface SentryEventLike {
    event_id?: string;
    fingerprint?: string[];
    breadcrumbs?: unknown;
    request?: { url?: string; headers?: Record<string, string> };
}

/** shell이 만든 Sentry 클라이언트를 감싼 것. 실제 연결은 wsDisconnect.ts */
export interface SentryClientLike {
    /** 같은 클라이언트인지 가르는 값(훅을 한 번만 달기 위해) */
    readonly key: object;
    onAfterSend(cb: (event: SentryEventLike, response: { statusCode?: number }) => void): void;
    onPostprocess(cb: (event: SentryEventLike) => void): void;
    capture(event: DisconnectEvent): void;
}

export interface MonitorEnv {
    now(): number;
    /** localStorage. 없거나 접근할 때 예외가 나도 된다 */
    storage(): Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
    isOnline(): boolean;
    visibility(): Visibility;
    randomBytes(n: number): Uint8Array;
    /** Sentry SDK를 불러 클라이언트를 돌려준다. 없으면 null */
    getSentryClient(): Promise<SentryClientLike | null>;
    setTimeout(fn: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
    setInterval(fn: () => void, ms: number): unknown;
    clearInterval(handle: unknown): void;
}

export interface RoomWatchInfo {
    roomId: string;
    userId: string;
    joinedAt: number;
}

export interface RoomConnectionWatch {
    /** 서버에서 상태 변경·메시지를 받았을 때 */
    markServerMessage(): void;
    /** 스스로 나가기 직전에 부른다(나가기 버튼·방 전환·언마운트). leave() 전에 불러야 한다 */
    markSelfLeave(): void;
    /** room.onLeave에서 부른다. 예기치 않은 종료였으면 기록하고 true */
    handleLeave(code: number, reason?: string): boolean;
}

export interface DisconnectMonitor {
    // 페이지 이벤트 (wsDisconnect.ts가 리스너로 연결)
    onVisibilityChange(): void;
    onOnline(): void;
    onOffline(): void;
    onFreeze(): void;
    onResume(): void;
    onPageHide(): void;
    onPageShow(): void;
    /** 1초 타이머 시작 */
    start(): void;
    watchRoom(info: RoomWatchInfo): RoomConnectionWatch;
    /** 룸 화면(RoomPage)을 열 때. 만료 정리 → 남은 기록 전송(클라이언트가 없으면 60초 동안 확인) */
    onRoomScreenOpen(): void;
}

const swallow = <A extends unknown[]>(fn: (...args: A) => void) => (...args: A) => {
    try {
        fn(...args);
    } catch {
        /* 계측 실패는 룸 동작에 영향을 주지 않는다 */
    }
};

export function createDisconnectMonitor(env: MonitorEnv): DisconnectMonitor {
    const startedAt = env.now();
    const gaps = createTimerGapTracker(startedAt);
    let timer: unknown = null;

    let lastHiddenAt: number | null = null;
    let lastVisibleAt: number | null = null;
    let lastOfflineAt: number | null = null;
    let lastOnlineAt: number | null = null;
    let lastFreezeAt: number | null = null;
    let lastResumeAt: number | null = null;
    /** pagehide 뒤에 닫힌 연결은 페이지를 떠나며 닫힌 것이다(스스로 나감 5번) */
    let pageHiding = false;

    // ─── 저장소 ───

    function readStored(): { raw: string | null; records: DisconnectRecord[] } {
        try {
            const raw = env.storage()?.getItem(RECORDS_KEY) ?? null;
            return { raw, records: parseRecords(raw) };
        } catch {
            return { raw: null, records: [] };
        }
    }

    function writeStored(records: DisconnectRecord[], prevRaw: string | null | undefined = undefined) {
        try {
            const next = serializeRecords(records);
            if (prevRaw !== undefined && next === prevRaw) return;
            const s = env.storage();
            if (!s) return;
            if (next === null) s.removeItem(RECORDS_KEY);
            else s.setItem(RECORDS_KEY, next);
        } catch {
            /* 사용 불가·용량 초과: 이 페이지에서는 기록 없이 보내기만 시도한다 */
        }
    }

    /** 깨진 항목·7일 지난 기록을 버리고 저장값을 정리한 뒤 남은 기록 */
    function loadPending(): DisconnectRecord[] {
        const { raw, records } = readStored();
        const kept = dropExpired(records, env.now());
        writeStored(kept, raw);
        return kept;
    }

    function removeRecord(id: string) {
        const { raw, records } = readStored();
        writeStored(
            records.filter((r) => r.id !== id),
            raw,
        );
    }

    // ─── 전송 ───

    /** 전송 중인 기록 id → 결과 대기 타이머 */
    const inflight = new Map<string, unknown>();
    const hookedClients = new WeakSet<object>();

    function settle(id: string) {
        const t = inflight.get(id);
        if (t !== undefined && t !== null) env.clearTimeout(t);
        inflight.delete(id);
    }

    function hook(client: SentryClientLike) {
        if (hookedClients.has(client.key)) return;
        hookedClients.add(client.key);
        // 이 이벤트에는 다른 화면에서 쌓인 breadcrumb(콘솔 로그·클릭한 요소 등)에 이름·채팅이 섞일 수 있어 뺀다(FR-R-06)
        client.onPostprocess(
            swallow((event) => {
                if (!isDisconnectEvent(event)) return;
                delete event.breadcrumbs;
                if (event.request) {
                    if (event.request.url) event.request.url = stripUrlQuery(event.request.url);
                    if (event.request.headers) {
                        const ua = event.request.headers["User-Agent"];
                        event.request.headers = ua ? { "User-Agent": ua } : {};
                    }
                }
            }),
        );
        client.onAfterSend(
            swallow((event, response) => {
                if (!isDisconnectEvent(event) || !event.event_id) return;
                const id = event.event_id;
                settle(id);
                const status = response?.statusCode;
                if (typeof status === "number" && status >= 200 && status < 300) removeRecord(id);
            }),
        );
    }

    /** 한 건 보내기. 전송 중이거나 오프라인이거나 클라이언트가 없으면 보내지 않는다 */
    async function send(record: DisconnectRecord, delivery: Delivery): Promise<void> {
        if (inflight.has(record.id)) return;
        if (!env.isOnline()) return; // online 이벤트 때 보낸다
        inflight.set(record.id, null); // 동기적으로 먼저 잡아 둔다(SDK를 기다리는 사이 두 번 보내지 않게)
        let client: SentryClientLike | null = null;
        try {
            client = await env.getSentryClient();
        } catch {
            client = null;
        }
        if (!client) {
            inflight.delete(record.id); // 클라이언트 없음: 기록을 남기고 다음 기회에
            return;
        }
        try {
            hook(client);
            inflight.set(
                record.id,
                env.setTimeout(() => inflight.delete(record.id), INFLIGHT_TIMEOUT_MS),
            );
            client.capture(buildDisconnectEvent(record, delivery, env.now()));
        } catch {
            settle(record.id);
        }
    }

    function flushPending() {
        for (const r of loadPending()) void send(r, "deferred");
    }

    let clientPoll: unknown = null;
    function stopClientPoll() {
        if (clientPoll !== null) env.clearInterval(clientPoll);
        clientPoll = null;
    }

    // ─── 페이지 이벤트 ───

    const monitor: DisconnectMonitor = {
        onVisibilityChange: swallow(() => {
            const t = env.now();
            if (env.visibility() === "hidden") lastHiddenAt = t;
            else lastVisibleAt = t;
        }),
        onOnline: swallow(() => {
            lastOnlineAt = env.now();
            flushPending();
        }),
        onOffline: swallow(() => {
            lastOfflineAt = env.now();
        }),
        onFreeze: swallow(() => {
            lastFreezeAt = env.now();
        }),
        onResume: swallow(() => {
            lastResumeAt = env.now();
        }),
        onPageHide: swallow(() => {
            pageHiding = true;
        }),
        onPageShow: swallow(() => {
            pageHiding = false;
        }),

        start: swallow(() => {
            if (timer !== null) return;
            timer = env.setInterval(
                swallow(() => gaps.tick(env.now())),
                TIMER_INTERVAL_MS,
            );
        }),

        watchRoom(info) {
            let selfLeaving = false;
            let lastServerMessageAt: number | null = null;
            let recorded = false;

            return {
                markServerMessage: swallow(() => {
                    lastServerMessageAt = env.now();
                }),
                markSelfLeave: swallow(() => {
                    selfLeaving = true;
                }),
                handleLeave(code, reason) {
                    if (selfLeaving || pageHiding) return false;
                    if (recorded) return true;
                    recorded = true;
                    try {
                        const closedAt = env.now();
                        const gap = gaps.maxGap(closedAt);
                        const record: DisconnectRecord = {
                            id: newRecordId(env.randomBytes),
                            v: 1,
                            userId: info.userId,
                            roomId: info.roomId,
                            closeCode: typeof code === "number" ? code : -1,
                            closeReason: clampCloseReason(reason),
                            closedAt,
                            joinedAt: info.joinedAt,
                            visibility: env.visibility(),
                            lastHiddenAt,
                            lastVisibleAt,
                            online: env.isOnline(),
                            lastOfflineAt,
                            lastOnlineAt,
                            lastFreezeAt,
                            lastResumeAt,
                            lastServerMessageAt,
                            maxTimerGapMs: gap.gapMs,
                            maxTimerGapEndAt: gap.endAt,
                        };
                        // 먼저 저장하고 보낸다(보내다 페이지가 닫혀도 다음에 보낼 수 있게)
                        const { records } = readStored();
                        writeStored(appendRecord(dropExpired(records, closedAt), record));
                        void send(record, "immediate").catch(() => {});
                    } catch {
                        /* 계측 실패 — 배너는 그대로 뜬다 */
                    }
                    return true;
                },
            };
        },

        onRoomScreenOpen: swallow(() => {
            loadPending(); // 만료·깨진 값 정리는 클라이언트가 없어도 한다
            stopClientPoll();
            const deadline = env.now() + CLIENT_WAIT_MS;
            let checking = false;
            const attempt = async () => {
                if (checking) return;
                checking = true;
                try {
                    const client = await env.getSentryClient().catch(() => null);
                    if (client) {
                        stopClientPoll();
                        flushPending();
                    } else if (env.now() >= deadline) {
                        stopClientPoll();
                    }
                } catch {
                    stopClientPoll();
                } finally {
                    checking = false;
                }
            };
            clientPoll = env.setInterval(() => void attempt(), CLIENT_POLL_MS);
            void attempt();
        }),
    };
    return monitor;
}
