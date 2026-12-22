/**
 * 화면공유 REST API `/ms/*`. 로그인한 룸 참가자가 자기 연결만 다룰 수 있다.
 */
import * as Sentry from "@sentry/node";
import express, { type Request, type Response, type Router as ExpressRouterType } from "express";
import type { RtpCapabilities, RtpParameters, DtlsParameters } from "mediasoup/node/lib/types.js";
import { requireAuth } from "../api/middleware/auth.js";
import { MsError, assertInRoom, getOwnTransport, openTransport } from "./registry.js";
import { getOrCreateRouter } from "./router.js";
import { producers } from "./state.js";

export const mediasoupRouter: ExpressRouterType = express.Router();
mediasoupRouter.use(requireAuth);

/** 핸들러의 반환값을 JSON으로 보내고, 예외를 상태 코드로 바꾼다 */
function handle(fn: (req: Request, userId: string) => Promise<object>) {
  return async (req: Request, res: Response) => {
    try {
      res.json(await fn(req, req.auth!.userId));
    } catch (e) {
      if (e instanceof MsError) {
        res.status(e.status).json({ error: e.message });
        return;
      }
      Sentry.captureException(e);
      console.error("[mediasoup] request failed:", e);
      res.status(500).json({ error: "internal error" });
    }
  };
}

mediasoupRouter.get("/rtp-capabilities/:roomId", handle(async (req, userId) => {
  assertInRoom(req.params.roomId, userId);
  const msRouter = await getOrCreateRouter(req.params.roomId);
  return { rtpCapabilities: msRouter.rtpCapabilities };
}));

mediasoupRouter.post("/transport/create", handle(async (req, userId) => {
  const { roomId, sessionId } = req.body as { roomId: string; sessionId: string };
  const transport = await openTransport(roomId, sessionId, userId);
  return {
    id: transport.id,
    iceParameters: transport.iceParameters,
    iceCandidates: transport.iceCandidates,
    dtlsParameters: transport.dtlsParameters,
  };
}));

mediasoupRouter.post("/transport/connect", handle(async (req, userId) => {
  const { transportId, dtlsParameters } = req.body as { transportId: string; dtlsParameters: DtlsParameters };
  await getOwnTransport(transportId, userId).transport.connect({ dtlsParameters });
  return { ok: true };
}));

mediasoupRouter.post("/transport/close", handle(async (req, userId) => {
  const { transportId } = req.body as { transportId: string };
  getOwnTransport(transportId, userId).transport.close();
  return { ok: true };
}));

mediasoupRouter.post("/produce", handle(async (req, userId) => {
  const { transportId, kind, rtpParameters } = req.body as {
    transportId: string;
    kind: "audio" | "video";
    rtpParameters: RtpParameters;
  };
  const { transport, roomId } = getOwnTransport(transportId, userId);
  const producer = await transport.produce({ kind, rtpParameters });
  producers.set(producer.id, { producer, roomId });
  producer.observer.on("close", () => producers.delete(producer.id));
  return { id: producer.id };
}));

mediasoupRouter.post("/consume", handle(async (req, userId) => {
  const { transportId, producerId, rtpCapabilities } = req.body as {
    transportId: string;
    producerId: string;
    rtpCapabilities: RtpCapabilities;
  };
  const { transport, roomId } = getOwnTransport(transportId, userId);
  // 같은 방의 공유만 받을 수 있다. 다른 방의 것은 있는지도 알리지 않는다
  if (producers.get(producerId)?.roomId !== roomId) throw new MsError(404, "producer not found");
  const msRouter = await getOrCreateRouter(roomId);
  if (!msRouter.canConsume({ producerId, rtpCapabilities })) throw new MsError(400, "cannot consume");

  const consumer = await transport.consume({ producerId, rtpCapabilities, paused: false });
  if (consumer.kind === "video") {
    consumer.requestKeyFrame().catch(() => {});
  }
  console.log(JSON.stringify({ type: "ms-consumer-count", activeProducers: producers.size }));
  return {
    id: consumer.id,
    producerId,
    kind: consumer.kind,
    rtpParameters: consumer.rtpParameters,
  };
}));
