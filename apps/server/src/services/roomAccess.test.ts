import { beforeEach, describe, it, expect, vi } from "vitest";
import { findRoomById } from "../db/roomRepository.js";
import { findUserById } from "../db/userRepository.js";
import { canAccessRoom, checkRoomAccess } from "./roomAccess.js";

vi.mock("../db/roomRepository.js", () => ({ findRoomById: vi.fn() }));
vi.mock("../db/userRepository.js", () => ({ findUserById: vi.fn() }));

const ROOM_ID = "00000000-0000-0000-0000-000000000001";

describe("룸 접근 규칙", () => {
  const publicRoom = { type: "public", groupId: null };
  const groupRoom = { type: "private", groupId: "g1" };
  const noGroupRoom = { type: "private", groupId: null };

  it.each([
    ["공용 룸, 그룹 없는 멘티", publicRoom, { role: "mentee", groupId: null }, true],
    ["자기 그룹 룸 멘티", groupRoom, { role: "mentee", groupId: "g1" }, true],
    ["다른 그룹 멘티", groupRoom, { role: "mentee", groupId: "g2" }, false],
    ["그룹 없는 멘티", groupRoom, { role: "mentee", groupId: null }, false],
    ["그룹 없는 비공개 룸, 그룹 없는 멘티", noGroupRoom, { role: "mentee", groupId: null }, false],
    ["멘토", groupRoom, { role: "mentor", groupId: null }, true],
    ["관리자", groupRoom, { role: "admin", groupId: null }, true],
    ["없는 사용자, 공용 룸", publicRoom, null, false],
  ])("%s → %s", (_name, room, user, expected) => {
    expect(canAccessRoom(room, user)).toBe(expected);
  });
});

describe("checkRoomAccess", () => {
  beforeEach(() => {
    vi.mocked(findRoomById).mockReset();
    vi.mocked(findUserById).mockReset();
  });

  it("룸 ID 형식이 아니면 DB를 조회하지 않고 not-found", async () => {
    expect(await checkRoomAccess("abc", "u1")).toBe("not-found");
    expect(findRoomById).not.toHaveBeenCalled();
  });

  it("없는 룸은 not-found, 권한이 없으면 denied, 있으면 룸을 돌려준다", async () => {
    const room = { id: ROOM_ID, type: "private", groupId: "g1" };
    vi.mocked(findUserById).mockResolvedValue({ role: "mentee", groupId: "g2" } as never);

    vi.mocked(findRoomById).mockResolvedValue(null);
    expect(await checkRoomAccess(ROOM_ID, "u1")).toBe("not-found");

    vi.mocked(findRoomById).mockResolvedValue(room as never);
    expect(await checkRoomAccess(ROOM_ID, "u1")).toBe("denied");

    vi.mocked(findUserById).mockResolvedValue({ role: "mentee", groupId: "g1" } as never);
    expect(await checkRoomAccess(ROOM_ID, "u1")).toBe(room);
  });
});
