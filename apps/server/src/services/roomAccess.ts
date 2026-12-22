/**
 * 룸 접근 권한. 입장(ProximityRoom.onAuth)과 룸 데이터 API(채팅 기록·공부시간)가 같은 규칙을 쓴다.
 * 그룹·역할은 토큰이 아니라 DB의 최신 값으로 본다 (토큰은 그룹 배정 뒤에도 갱신 전까지 옛 값이다).
 */
import type { Room } from "@prisma/client";
import type { Request, Response, NextFunction } from "express";
import { findRoomById } from "../db/roomRepository.js";
import { findUserById } from "../db/userRepository.js";

/** 멘토·관리자는 모든 룸, 멘티는 공용 룸과 자기 그룹 룸 */
export function canAccessRoom(
  room: { type: string; groupId: string | null },
  user: { role: string; groupId: string | null } | null,
): boolean {
  if (!user) return false;
  if (room.type === "public" || user.role !== "mentee") return true;
  return room.groupId !== null && room.groupId === user.groupId;
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export async function checkRoomAccess(dbRoomId: string, userId: string): Promise<Room | "not-found" | "denied"> {
  if (!UUID.test(dbRoomId)) return "not-found";
  const [room, user] = await Promise.all([findRoomById(dbRoomId), findUserById(userId)]);
  if (!room) return "not-found";
  return canAccessRoom(room, user) ? room : "denied";
}

/** `:roomId` 라우트용. requireAuth 다음에 쓴다 */
export async function requireRoomAccess(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await checkRoomAccess(req.params.roomId, req.auth!.userId);
    if (result === "not-found") {
      res.status(404).json({ error: { code: "NOT_FOUND", message: "Room not found" } });
    } else if (result === "denied") {
      res.status(403).json({ error: { code: "FORBIDDEN", message: "Access denied" } });
    } else {
      next();
    }
  } catch (e) {
    next(e);
  }
}
