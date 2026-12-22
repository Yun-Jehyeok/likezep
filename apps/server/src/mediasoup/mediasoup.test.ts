/** `/ms/*`를 실제 mediasoup worker와 HTTP로 확인한다. DB는 쓰지 않는다 */
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { afterAll, afterEach, beforeAll, describe, it, expect, vi } from "vitest";
import { issueToken } from "../api/middleware/auth.js";
import { mediasoupRouter } from "./index.js";
import { ICE_DISCONNECT_GRACE_MS, MAX_TRANSPORTS_PER_SESSION, closeRoom, closeSession, openSession } from "./registry.js";
import { connectionCounts, roomSessions, transports } from "./state.js";
import { getWorker } from "./worker.js";

const EMPTY = { transports: 0, producers: 0, routers: 0 };
const DTLS = {
  role: "client",
  fingerprints: [{ algorithm: "sha-256", value: Array(32).fill("AB").join(":") }],
};
const VIDEO = {
  mid: "0",
  codecs: [{ mimeType: "video/VP8", payloadType: 96, clockRate: 90000, parameters: {}, rtcpFeedback: [] }],
  headerExtensions: [],
  encodings: [{ ssrc: 22222222 }],
  rtcp: { cname: "test" },
};

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/ms", mediasoupRouter);
  await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", resolve); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/ms`;
});
afterEach(() => {
  for (const roomId of [...roomSessions.keys()]) closeRoom(roomId);
});
afterAll(async () => {
  server.close();
  const worker = await getWorker();
  worker.close();
});

async function call(user: string | null, path: string, body?: object) {
  const res = await fetch(`${base}${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      ...(user && { Authorization: `Bearer ${issueToken({ userId: user, role: "mentee", groupId: null })}` }),
    },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, never> };
}

async function createTransport(user: string, roomId: string, sessionId: string): Promise<string> {
  const res = await call(user, "/transport/create", { roomId, sessionId });
  expect(res.status).toBe(200);
  return res.body.id;
}

async function share(user: string, roomId: string, sessionId: string) {
  const transportId = await createTransport(user, roomId, sessionId);
  const res = await call(user, "/produce", { transportId, kind: "video", rtpParameters: VIDEO });
  expect(res.status).toBe(200);
  return { transportId, producerId: res.body.id as string };
}

describe("화면공유 요청 확인", () => {
  it("로그인하지 않으면 401이고 아무것도 만들지 않는다", async () => {
    openSession("r1", "s1", "alice");
    expect((await call(null, "/rtp-capabilities/r1")).status).toBe(401);
    for (const path of ["/transport/create", "/transport/connect", "/transport/close", "/produce", "/consume"]) {
      expect((await call(null, path, { roomId: "r1", sessionId: "s1" })).status).toBe(401);
    }
    expect(connectionCounts()).toEqual(EMPTY);
  });

  it("없는 룸은 404, 들어가 있지 않은 룸은 403이고 router를 만들지 않는다", async () => {
    openSession("r1", "s1", "alice");
    expect((await call("alice", "/rtp-capabilities/unknown")).status).toBe(404);
    expect((await call("bob", "/rtp-capabilities/r1")).status).toBe(403);
    expect((await call("bob", "/transport/create", { roomId: "r1", sessionId: "s1" })).status).toBe(403);
    expect((await call("alice", "/transport/create", {})).status).toBe(404);
    expect(connectionCounts()).toEqual(EMPTY);
  });

  it("같은 방에 있어도 다른 사람의 세션·연결은 쓸 수 없다", async () => {
    openSession("r1", "s1", "alice");
    openSession("r1", "s2", "bob");
    expect((await call("bob", "/transport/create", { roomId: "r1", sessionId: "s1" })).status).toBe(403);

    const { transportId, producerId } = await share("alice", "r1", "s1");
    const { rtpCapabilities } = (await call("bob", "/rtp-capabilities/r1")).body;
    for (const [path, body] of [
      ["/transport/connect", { dtlsParameters: DTLS }],
      ["/produce", { kind: "video", rtpParameters: VIDEO }],
      ["/consume", { producerId, rtpCapabilities }],
      ["/transport/close", {}],
    ] as const) {
      expect((await call("bob", path, { transportId, ...body })).status, path).toBe(403);
    }
    expect(connectionCounts()).toEqual({ transports: 1, producers: 1, routers: 1 });
  });

  it("같은 방의 공유는 받을 수 있고, 다른 방의 공유는 404다", async () => {
    openSession("r1", "s1", "alice");
    openSession("r1", "s2", "bob");
    openSession("r2", "s3", "carol");
    const { producerId } = await share("alice", "r1", "s1");

    const { rtpCapabilities } = (await call("bob", "/rtp-capabilities/r1")).body;
    const bobTransport = await createTransport("bob", "r1", "s2");
    const ok = await call("bob", "/consume", { transportId: bobTransport, producerId, rtpCapabilities });
    expect(ok.status).toBe(200);
    expect(ok.body.kind).toBe("video");

    const carolTransport = await createTransport("carol", "r2", "s3");
    expect((await call("carol", "/consume", { transportId: carolTransport, producerId, rtpCapabilities })).status).toBe(404);
  });

  it("세션 하나가 열 수 있는 연결 수에 상한이 있다", async () => {
    openSession("r1", "s1", "alice");
    for (let i = 0; i < MAX_TRANSPORTS_PER_SESSION; i++) await createTransport("alice", "r1", "s1");
    expect((await call("alice", "/transport/create", { roomId: "r1", sessionId: "s1" })).status).toBe(429);
  });
});

describe("화면공유 연결 정리", () => {
  it("공유 시작·종료를 20번 해도 연결이 남지 않는다", async () => {
    openSession("r1", "s1", "alice");
    for (let i = 0; i < 20; i++) {
      const { transportId } = await share("alice", "r1", "s1");
      expect((await call("alice", "/transport/close", { transportId })).status).toBe(200);
      expect((await call("alice", "/transport/close", { transportId })).status).toBe(404);
    }
    expect(connectionCounts()).toEqual({ transports: 0, producers: 0, routers: 1 });
  });

  it("방을 나가면 그 세션의 연결만 닫힌다", async () => {
    openSession("r1", "s1", "alice");
    openSession("r1", "s2", "alice"); // 같은 사용자의 다른 탭
    await share("alice", "r1", "s1");
    const other = await share("alice", "r1", "s2");

    closeSession("r1", "s1");
    expect([...transports.keys()]).toEqual([other.transportId]);
    expect(connectionCounts()).toEqual({ transports: 1, producers: 1, routers: 1 });
    expect((await call("alice", "/transport/create", { roomId: "r1", sessionId: "s1" })).status).toBe(403);
  });

  it("방이 비면 router와 남은 연결이 모두 닫힌다", async () => {
    openSession("r1", "s1", "alice");
    await share("alice", "r1", "s1");
    closeRoom("r1");
    await vi.waitFor(() => expect(connectionCounts()).toEqual(EMPTY));
  });

  it("ICE 끊김이 이어지면 닫고, 그 전에 다시 붙으면 닫지 않는다", async () => {
    openSession("r1", "s1", "alice");
    const { transport } = transports.get(await createTransport("alice", "r1", "s1"))!;
    vi.useFakeTimers();
    try {
      transport.emit("icestatechange", "disconnected");
      vi.advanceTimersByTime(ICE_DISCONNECT_GRACE_MS - 1);
      transport.emit("icestatechange", "connected");
      vi.advanceTimersByTime(ICE_DISCONNECT_GRACE_MS * 2);
      expect(transport.closed).toBe(false);

      transport.emit("icestatechange", "disconnected");
      vi.advanceTimersByTime(ICE_DISCONNECT_GRACE_MS);
      expect(transport.closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    expect(connectionCounts().transports).toBe(0);
  });

  it("DTLS가 끝나면 닫는다", async () => {
    openSession("r1", "s1", "alice");
    const { transport } = transports.get(await createTransport("alice", "r1", "s1"))!;
    transport.emit("dtlsstatechange", "closed");
    expect(transport.closed).toBe(true);
    expect(connectionCounts().transports).toBe(0);
  });
});
