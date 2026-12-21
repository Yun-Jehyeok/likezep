/**
 * 연결 끊김 기록기의 브라우저 연결 (페이지에 하나). 동작은 ./disconnectMonitor.ts 상단 주석.
 *
 * - 리스너: visibilitychange·freeze·resume·pagehide·pageshow(document/window), online·offline(window)
 * - 값(document.visibilityState, navigator.onLine)은 쓸 때마다 그때 읽는다.
 * - Sentry: room은 `import("@sentry/react")` 동적 import만 하고 shell이 만든 전역 클라이언트를 쓴다
 *   (core/webrtc/peerManager.ts와 같은 방식. room·shell의 @sentry/react 버전이 같아야 한다 — apps/shell/src/sentry.ts).
 *   room에서 SDK를 초기화하거나 전역 사용자(setUser)를 걸지 않는다.
 */
import type { Room } from "colyseus.js";
import { onServerFrame } from "../realtime/colyseusClient.js";
import {
    createDisconnectMonitor,
    type DisconnectMonitor,
    type RoomConnectionWatch,
    type RoomWatchInfo,
    type SentryClientLike,
} from "./disconnectMonitor.js";

type SentryModule = typeof import("@sentry/react");

let sdk: Promise<SentryModule | null> | null = null;

/** room 번들의 SDK 모듈. 받기 실패면 null(다음에 다시 시도) */
function loadSdk(): Promise<SentryModule | null> {
    sdk ??= import("@sentry/react").catch(() => {
        sdk = null;
        return null;
    });
    return sdk;
}

/** shell이 만든 클라이언트가 있으면 감싸서 돌려준다 */
async function getSentryClient(): Promise<SentryClientLike | null> {
    const S = await loadSdk();
    const client = S?.getClient();
    if (!S || !client) return null;
    return {
        key: client,
        onAfterSend: (cb) => {
            client.on("afterSendEvent", (event, response) => cb(event, response));
        },
        onPostprocess: (cb) => {
            client.on("postprocessEvent", (event) => cb(event));
        },
        capture: (event) => {
            S.captureEvent(event);
        },
    };
}

function randomBytes(n: number): Uint8Array {
    const bytes = new Uint8Array(n);
    crypto.getRandomValues(bytes);
    return bytes;
}

let monitor: DisconnectMonitor | null = null;

/** 페이지에서 처음 부를 때 리스너·1초 타이머를 단다. 여러 번 불러도 하나만 만든다 */
export function getDisconnectMonitor(): DisconnectMonitor {
    if (monitor) return monitor;
    const m = createDisconnectMonitor({
        now: () => Date.now(),
        storage: () => window.localStorage,
        isOnline: () => navigator.onLine !== false,
        visibility: () => (document.visibilityState === "hidden" ? "hidden" : "visible"),
        randomBytes,
        getSentryClient,
        setTimeout: (fn, ms) => window.setTimeout(fn, ms),
        clearTimeout: (h) => window.clearTimeout(h as number),
        setInterval: (fn, ms) => window.setInterval(fn, ms),
        clearInterval: (h) => window.clearInterval(h as number),
    });
    monitor = m;
    try {
        document.addEventListener("visibilitychange", m.onVisibilityChange);
        document.addEventListener("freeze", m.onFreeze);
        document.addEventListener("resume", m.onResume);
        window.addEventListener("online", m.onOnline);
        window.addEventListener("offline", m.onOffline);
        window.addEventListener("pagehide", m.onPageHide);
        window.addEventListener("pageshow", m.onPageShow);
        m.start();
    } catch {
        /* 계측 실패는 룸 동작에 영향을 주지 않는다 */
    }
    return m;
}

/**
 * 입장에 성공한 룸 연결을 맡긴다. room.onLeave에서 handleLeave(code, reason)를, 스스로 나가기 전에 markSelfLeave()를 부른다.
 * 계측을 못 붙이면 null(룸 동작은 그대로).
 */
export function watchRoomConnection(room: Room, info: RoomWatchInfo): RoomConnectionWatch | null {
    try {
        const watch = getDisconnectMonitor().watchRoom(info);
        onServerFrame(room, watch.markServerMessage);
        return watch;
    } catch {
        return null;
    }
}

/** 룸 화면(RoomPage)을 열 때 — 남은 기록을 보낸다 */
export function notifyRoomScreenOpen(): void {
    try {
        getDisconnectMonitor().onRoomScreenOpen();
    } catch {
        /* 계측 실패는 룸 동작에 영향을 주지 않는다 */
    }
}
