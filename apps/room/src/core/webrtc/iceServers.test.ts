import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const STUN_ONLY = [{ urls: "stun:stun.l.google.com:19302" }];
const fetchMock = vi.fn();
const warn = vi.fn();

/** 모듈이 결과를 캐시하므로 테스트마다 새로 불러온다 */
async function load() {
  vi.resetModules();
  return (await import("./iceServers.js")).getIceServers;
}

beforeEach(() => {
  fetchMock.mockReset();
  warn.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("localStorage", { getItem: () => "token-1" });
  vi.spyOn(console, "warn").mockImplementation(warn);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("getIceServers", () => {
  test("로그인 토큰을 보내고, 받은 목록을 한 번만 요청해 재사용한다", async () => {
    const iceServers = [{ urls: "turn:localhost:3478" }];
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ iceServers }), { status: 200 }));
    const getIceServers = await load();
    expect(await getIceServers()).toEqual(iceServers);
    expect(await getIceServers()).toEqual(iceServers);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].headers).toEqual({ Authorization: "Bearer token-1" });
    expect(warn).not.toHaveBeenCalled();
  });

  test("서버가 오류로 답하면 기본 STUN을 쓰고 경고를 남기며, 다음 연결 때 다시 요청한다", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: "x" }), { status: 401 }));
    const getIceServers = await load();
    expect(await getIceServers()).toEqual(STUN_ONLY);
    expect(warn).toHaveBeenCalledTimes(1);
    await getIceServers();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
