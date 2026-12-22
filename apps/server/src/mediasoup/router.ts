import type { Router, RtpCodecCapability } from "mediasoup/node/lib/types.js";
import { routers } from "./state.js";
import { getWorker } from "./worker.js";

const MEDIA_CODECS = [
  { kind: "video" as const, mimeType: "video/VP8", clockRate: 90000, parameters: {} },
  { kind: "audio" as const, mimeType: "audio/opus", clockRate: 48000, channels: 2, parameters: {} },
] as RtpCodecCapability[];

export function getOrCreateRouter(roomId: string): Promise<Router> {
  const existing = routers.get(roomId);
  if (existing) return existing;
  const created = getWorker().then((worker) => worker.createRouter({ mediaCodecs: MEDIA_CODECS }));
  routers.set(roomId, created);
  // 실패한 결과를 남겨 두면 그 방은 계속 실패한다
  created.catch(() => {
    if (routers.get(roomId) === created) routers.delete(roomId);
  });
  return created;
}

export function deleteRouter(roomId: string): void {
  const router = routers.get(roomId);
  routers.delete(roomId);
  router?.then((r) => r.close()).catch(() => {});
}
