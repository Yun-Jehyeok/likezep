/**
 * 화면공유 연결의 소유와 수명.
 *
 * 연결은 만든 사람의 룸 세션에 묶인다. 다음 중 하나면 닫고 목록에서 지운다.
 * - 클라이언트가 닫기를 요청 (공유·시청 종료)
 * - 세션이 방을 나감 (ProximityRoom.onLeave)
 * - DTLS가 끝남, 또는 ICE 끊김이 ICE_DISCONNECT_GRACE_MS 넘게 이어짐
 * 방이 비면 router도 닫는다 (ProximityRoom.onDispose).
 */
import type { WebRtcTransport } from "mediasoup/node/lib/types.js";
import { deleteRouter, getOrCreateRouter } from "./router.js";
import { roomSessions, transports, type TransportEntry } from "./state.js";
import { createWebRtcTransport } from "./transport.js";

export const ICE_DISCONNECT_GRACE_MS = 30_000;
/** 세션 하나가 동시에 열 수 있는 연결. 룸 최대 20명이라 정상 사용은 공유 1 + 시청 19를 넘지 않는다 */
export const MAX_TRANSPORTS_PER_SESSION = 40;

/** HTTP 상태 코드로 바꿔 응답할 오류 */
export class MsError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

// ── 룸 세션 (ProximityRoom이 부른다) ─────────────────────────────

export function openSession(roomId: string, sessionId: string, userId: string): void {
  const sessions = roomSessions.get(roomId) ?? new Map<string, string>();
  sessions.set(sessionId, userId);
  roomSessions.set(roomId, sessions);
}

export function closeSession(roomId: string, sessionId: string): void {
  roomSessions.get(roomId)?.delete(sessionId);
  for (const entry of [...transports.values()]) {
    if (entry.roomId === roomId && entry.sessionId === sessionId) entry.transport.close();
  }
}

export function closeRoom(roomId: string): void {
  roomSessions.delete(roomId);
  deleteRouter(roomId);
}

// ── 권한 확인 ───────────────────────────────────────────────────

/** 이 사용자가 지금 그 방에 들어와 있는지. 방 입장 권한은 ProximityRoom.onAuth가 이미 확인했다 */
export function assertInRoom(roomId: string, userId: string): void {
  const sessions = roomSessions.get(roomId);
  if (!sessions) throw new MsError(404, "room not found");
  if (![...sessions.values()].includes(userId)) throw new MsError(403, "not in this room");
}

function assertOwnSession(roomId: string, sessionId: string, userId: string): void {
  assertInRoom(roomId, userId);
  if (roomSessions.get(roomId)?.get(sessionId) !== userId) throw new MsError(403, "not your session");
}

export function getOwnTransport(transportId: string, userId: string): TransportEntry {
  const entry = transports.get(transportId);
  if (!entry) throw new MsError(404, "transport not found");
  if (entry.userId !== userId) throw new MsError(403, "not your transport");
  return entry;
}

// ── 연결 만들기 ─────────────────────────────────────────────────

export async function openTransport(roomId: string, sessionId: string, userId: string): Promise<WebRtcTransport> {
  assertOwnSession(roomId, sessionId, userId);
  const opened = [...transports.values()].filter((t) => t.roomId === roomId && t.sessionId === sessionId).length;
  if (opened >= MAX_TRANSPORTS_PER_SESSION) throw new MsError(429, "too many transports");

  const transport = await createWebRtcTransport(await getOrCreateRouter(roomId));
  try {
    // 만드는 동안 방을 나갔을 수 있다
    assertOwnSession(roomId, sessionId, userId);
  } catch (e) {
    transport.close();
    throw e;
  }

  transports.set(transport.id, { transport, roomId, sessionId, userId });
  let graceTimer: NodeJS.Timeout | undefined;
  // 직접 닫은 경우와 router·worker가 닫힌 경우 모두 여기로 온다
  transport.observer.on("close", () => {
    clearTimeout(graceTimer);
    transports.delete(transport.id);
  });
  transport.on("dtlsstatechange", (state) => {
    if (state === "closed" || state === "failed") transport.close();
  });
  transport.on("icestatechange", (state) => {
    clearTimeout(graceTimer);
    if (state === "disconnected") graceTimer = setTimeout(() => transport.close(), ICE_DISCONNECT_GRACE_MS);
  });
  return transport;
}
