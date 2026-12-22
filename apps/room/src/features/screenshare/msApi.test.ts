import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { msGet, msPost, requestTransportClose } from "./msApi.js";

const fetchMock = vi.fn();
let token: string | null;

beforeEach(() => {
  token = "token-1";
  fetchMock.mockReset();
  // Response 본문은 한 번만 읽을 수 있어 요청마다 새로 만든다
  fetchMock.mockImplementation(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("localStorage", { getItem: (k: string) => (k === "auth_token" ? token : null) });
});
afterEach(() => vi.unstubAllGlobals());

const lastCall = () => fetchMock.mock.calls.at(-1) as [string, RequestInit];

describe("화면공유 서버 요청", () => {
  test("GET·POST 모두 로그인 토큰을 보낸다", async () => {
    await msGet("/ms/rtp-capabilities/r1");
    expect(lastCall()[1].headers).toEqual({ Authorization: "Bearer token-1" });

    await msPost("/ms/transport/create", { roomId: "r1" });
    const [url, init] = lastCall();
    expect(url).toMatch(/\/ms\/transport\/create$/);
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ "Content-Type": "application/json", Authorization: "Bearer token-1" });
    expect(JSON.parse(init.body as string)).toEqual({ roomId: "r1" });
  });

  test("토큰이 갱신되면 다음 요청부터 새 토큰을 보내고, 없으면 헤더를 뺀다", async () => {
    await msGet("/ms/x");
    token = "token-2";
    await msGet("/ms/x");
    expect(lastCall()[1].headers).toEqual({ Authorization: "Bearer token-2" });
    token = null;
    await msGet("/ms/x");
    expect(lastCall()[1].headers).toEqual({});
  });

  test("서버가 오류로 답하면 상태 코드와 함께 실패한다", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: "cannot consume" }), { status: 400 }));
    await expect(msPost("/ms/consume", {})).rejects.toThrow(/\/ms\/consume 400.*cannot consume/);
  });
});

describe("연결 닫기 요청", () => {
  test("연결 ID를 보낸다", () => {
    requestTransportClose("t1");
    const [url, init] = lastCall();
    expect(url).toMatch(/\/ms\/transport\/close$/);
    expect(JSON.parse(init.body as string)).toEqual({ transportId: "t1" });
  });

  test.each([
    ["지원하지 않는 서버(404)", () => fetchMock.mockResolvedValue(new Response("Cannot POST", { status: 404 }))],
    ["네트워크 오류", () => fetchMock.mockRejectedValue(new TypeError("Failed to fetch"))],
  ])("%s여도 예외가 밖으로 나오지 않는다", async (_name, arrange) => {
    arrange();
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    expect(() => requestTransportClose("t1")).not.toThrow();
    await new Promise((r) => setTimeout(r, 20));
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });
});
