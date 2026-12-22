/**
 * 화면공유(mediasoup) 연결 상태. 다른 모듈을 import하지 않아 어디서든 읽을 수 있다.
 * 바꾸는 것은 registry.ts·router.ts에서만 한다.
 */
import type { Producer, Router, WebRtcTransport } from "mediasoup/node/lib/types.js";

export interface TransportEntry {
  transport: WebRtcTransport;
  /** Colyseus 룸 ID (DB 룸 ID가 아니다) */
  roomId: string;
  sessionId: string;
  userId: string;
}

/** Colyseus 룸 ID → (sessionId → userId). 지금 방에 들어와 있는 세션 */
export const roomSessions = new Map<string, Map<string, string>>();
export const transports = new Map<string, TransportEntry>();
export const producers = new Map<string, { producer: Producer; roomId: string }>();
/** 만드는 중인 것도 담아 같은 룸에 router가 두 개 생기지 않게 한다 */
export const routers = new Map<string, Promise<Router>>();

/** 주기 로그용. 아무도 공유하지 않으면 transports·producers가 0이어야 한다 */
export function connectionCounts() {
  return { transports: transports.size, producers: producers.size, routers: routers.size };
}
