/**
 * 연결 끊김 기록 — 형식·저장값 검증·보관 규칙·Sentry 이벤트 모양 (순수 함수)
 *
 * 요구사항: docs/requirements.md §15-1 (FR-R-01~06). 브라우저 연결부는 ./disconnectMonitor.ts.
 * 여기에는 window·document·localStorage·Sentry를 쓰지 않는다(단위 테스트가 node에서 돈다).
 */

/** localStorage 키. 값은 기록 JSON 배열(오래된 것이 앞) */
export const RECORDS_KEY = "ws-disconnect-records";
export const RECORD_VERSION = 1;
/** 보관 상한. 넘으면 가장 오래된 기록부터 버린다 */
export const MAX_RECORDS = 20;
/** 이보다 오래된 기록(closedAt 기준)은 보내지 않고 지운다 */
export const MAX_RECORD_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_CLOSE_REASON_LENGTH = 200;
/** Sentry에서 기록 전부를 이슈 하나로 묶는 fingerprint */
export const SENTRY_FINGERPRINT = "room-ws-disconnect";

export type Visibility = "visible" | "hidden";
/** immediate = 끊긴 그 순간에 보냄 / deferred = online 이벤트·다음 룸 화면에서 보냄 */
export type Delivery = "immediate" | "deferred";

/** 기록 형식 (docs/requirements.md §15-1 FR-R-01 표). 시각은 epoch ms, 이 페이지에서 없던 이벤트는 null */
export type DisconnectRecord = {
    id: string;
    v: typeof RECORD_VERSION;
    userId: string;
    roomId: string;
    closeCode: number;
    closeReason: string;
    closedAt: number;
    joinedAt: number;
    visibility: Visibility;
    lastHiddenAt: number | null;
    lastVisibleAt: number | null;
    online: boolean;
    lastOfflineAt: number | null;
    lastOnlineAt: number | null;
    lastFreezeAt: number | null;
    lastResumeAt: number | null;
    lastServerMessageAt: number | null;
    maxTimerGapMs: number;
    maxTimerGapEndAt: number | null;
};

const NULLABLE_TIME_FIELDS = [
    "lastHiddenAt",
    "lastVisibleAt",
    "lastOfflineAt",
    "lastOnlineAt",
    "lastFreezeAt",
    "lastResumeAt",
    "lastServerMessageAt",
    "maxTimerGapEndAt",
] as const;

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isNumOrNull = (v: unknown) => v === null || isNum(v);

/** 저장값 한 항목이 이 버전의 기록 형식을 모두 갖췄는지 (FR-R-05: 아니면 그 항목을 버린다) */
export function isValidRecord(value: unknown): value is DisconnectRecord {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const r = value as Record<string, unknown>;
    return (
        typeof r.id === "string" &&
        /^[0-9a-f]{32}$/.test(r.id) &&
        r.v === RECORD_VERSION &&
        typeof r.userId === "string" &&
        typeof r.roomId === "string" &&
        isNum(r.closeCode) &&
        typeof r.closeReason === "string" &&
        isNum(r.closedAt) &&
        isNum(r.joinedAt) &&
        (r.visibility === "visible" || r.visibility === "hidden") &&
        typeof r.online === "boolean" &&
        isNum(r.maxTimerGapMs) &&
        NULLABLE_TIME_FIELDS.every((k) => isNumOrNull(r[k]))
    );
}

/**
 * 저장된 문자열 → 기록 배열. 깨진 값은 오류 없이 버린다(FR-R-05).
 * - 없음·JSON 아님·배열 아님 → []
 * - 배열 안의 잘못된 항목 → 그 항목만 버림
 */
export function parseRecords(raw: string | null): DisconnectRecord[] {
    if (raw === null) return [];
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return [];
    }
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isValidRecord);
}

/** 7일 지난 기록을 뺀다 */
export function dropExpired(records: DisconnectRecord[], now: number): DisconnectRecord[] {
    return records.filter((r) => now - r.closedAt <= MAX_RECORD_AGE_MS);
}

/** 맨 뒤에 붙이고 상한을 넘으면 앞(가장 오래된 것)부터 버린다 */
export function appendRecord(records: DisconnectRecord[], record: DisconnectRecord): DisconnectRecord[] {
    return [...records, record].slice(-MAX_RECORDS);
}

/** 저장할 문자열. 비었으면 null(키를 지운다) */
export function serializeRecords(records: DisconnectRecord[]): string | null {
    return records.length ? JSON.stringify(records) : null;
}

export function clampCloseReason(reason: unknown): string {
    return typeof reason === "string" ? reason.slice(0, MAX_CLOSE_REASON_LENGTH) : "";
}

/** 16진수 32자 (Sentry event_id 형식) */
export function newRecordId(randomBytes: (n: number) => Uint8Array): string {
    return Array.from(randomBytes(16), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function disconnectMessage(record: Pick<DisconnectRecord, "id" | "closeCode">): string {
    return `room ws disconnected (code ${record.closeCode}) #${record.id.slice(0, 8)}`;
}

/** Sentry로 보낼 이벤트 (FR-R-03). captureEvent에 그대로 넘긴다 */
export type DisconnectEvent = {
    event_id: string;
    message: string;
    level: "warning";
    fingerprint: string[];
    timestamp: number;
    user: { id: string };
    tags: Record<string, string>;
    contexts: { ws_disconnect: DisconnectRecord & { sentAt: number } };
};

/**
 * - message는 기록마다 다르다(Dedupe 통합이 직전과 같은 message·fingerprint 이벤트를 버리므로)
 * - fingerprint는 고정이라 Sentry 이슈 하나로 묶인다
 * - timestamp는 끊긴 시각이라 늦게 보내도 Sentry에서는 끊긴 때에 보인다
 * - user는 이 이벤트에만 붙인다(전역 사용자 설정 안 함, FR-R-06)
 */
export function buildDisconnectEvent(record: DisconnectRecord, delivery: Delivery, sentAt: number): DisconnectEvent {
    return {
        event_id: record.id,
        message: disconnectMessage(record),
        level: "warning",
        fingerprint: [SENTRY_FINGERPRINT],
        timestamp: record.closedAt / 1000,
        user: { id: record.userId },
        tags: {
            ws_close_code: String(record.closeCode),
            ws_visibility: record.visibility,
            ws_online: String(record.online),
            ws_delivery: delivery,
            room_id: record.roomId,
        },
        contexts: { ws_disconnect: { ...record, sentAt } },
    };
}

export function isDisconnectEvent(event: { fingerprint?: string[] }): boolean {
    return event.fingerprint?.length === 1 && event.fingerprint[0] === SENTRY_FINGERPRINT;
}

/** 페이지 주소에서 query·hash를 뺀다(늦게 보낼 때 다른 화면 주소의 검색어 등이 따라가지 않게) */
export function stripUrlQuery(url: string): string {
    const cut = url.search(/[?#]/);
    return cut === -1 ? url : url.slice(0, cut);
}

// ─── 1초 타이머 공백 (maxTimerGapMs) ───

export const TIMER_INTERVAL_MS = 1000;
/** 끊긴 시각 전 이 시간 동안의 최장 공백을 본다 */
export const TIMER_GAP_WINDOW_MS = 10 * 60 * 1000;

export interface TimerGapTracker {
    /** 1초 타이머가 실행될 때마다 부른다 */
    tick(now: number): void;
    /** at 전 10분(추적 시작이 더 늦으면 그 뒤부터) 동안의 최장 공백. 아직 끝나지 않은 공백(마지막 실행 → at)도 넣는다 */
    maxGap(at: number): { gapMs: number; endAt: number | null };
}

/**
 * 슬라이딩 최댓값(단조 감소 큐). 공백이 같거나 작은 앞선 항목은 다시 최댓값이 될 수 없어 버린다.
 * 보통 큐 길이는 몇 개이고, 최악(공백이 계속 줄어듦)이어도 10분 = 600개다.
 */
export function createTimerGapTracker(startedAt: number): TimerGapTracker {
    let last = startedAt;
    const queue: { gap: number; end: number }[] = [];

    const prune = (at: number) => {
        while (queue.length && queue[0].end < at - TIMER_GAP_WINDOW_MS) queue.shift();
    };

    return {
        tick(now) {
            const gap = now - last;
            last = now;
            if (gap < 0) return; // 시계가 뒤로 감 — 공백으로 치지 않는다
            while (queue.length && queue[queue.length - 1].gap <= gap) queue.pop();
            queue.push({ gap, end: now });
            prune(now);
        },
        maxGap(at) {
            prune(at);
            const head = queue[0];
            const open = at - last;
            if (open > (head?.gap ?? 0)) return { gapMs: open, endAt: at };
            return head ? { gapMs: head.gap, endAt: head.end } : { gapMs: Math.max(0, open), endAt: null };
        },
    };
}
