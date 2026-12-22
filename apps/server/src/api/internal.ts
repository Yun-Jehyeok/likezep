import * as Sentry from "@sentry/node";
import express, { type Router } from "express";
import type { Role } from "@prisma/client";
import { z } from "zod";
import { config } from "../config.js";
import { upsertTestUser } from "../db/userRepository.js";
import { issueToken, requireAdmin, requireAuth } from "./middleware/auth.js";

export const internalRouter: Router = express.Router();

const MAX_STATS_BYTES = 2048;
/** 계산값이 NaN이면 클라이언트의 JSON에서 null이 된다 */
const stat = z.number().nullable().optional();
/** 로그에 남길 필드만. 여기 없는 필드는 버려진다 (보내는 쪽: apps/room peerManager.ts) */
const webrtcStatsSchema = z.object({
  peerId: z.string().max(64),
  packetsLost: stat,
  packetsSent: stat,
  lossRate: stat,
  jitter: stat,
  roundTripTime: stat,
  availableBitrate: stat,
  iceType: z.enum(["host", "srflx", "relay"]).optional(),
  timestamp: stat,
});

internalRouter.post("/webrtc-stats", requireAuth, (req, res) => {
  if (Buffer.byteLength(JSON.stringify(req.body ?? {})) > MAX_STATS_BYTES) {
    res.status(413).json({ error: "too large" });
    return;
  }
  const parsed = webrtcStatsSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "invalid stats" });
    return;
  }
  console.log(JSON.stringify({ type: "webrtc-stats", ...parsed.data }));
  res.json({ ok: true });
});

internalRouter.get("/sentry-test", requireAuth, requireAdmin, (_req, res) => {
  Sentry.captureMessage("Sentry server test", "info");
  res.json({ ok: true, message: "Sentry event sent" });
});

// E2E 전용 — E2E_ENABLED=true 일 때만 활성화
internalRouter.post("/test-login", async (req, res) => {
  if (!config.E2E_ENABLED) {
    res.status(404).end();
    return;
  }
  const { email, name, role, groupId } = req.body as {
    email?: string;
    name?: string;
    role?: string;
    groupId?: string | null;
  };
  if (!email) {
    res.status(422).json({ error: "email required" });
    return;
  }
  try {
    const user = await upsertTestUser({
      email,
      name: name ?? email,
      role: (role as Role) ?? "mentor",
      groupId: groupId ?? null,
    });
    const token = issueToken({ userId: user.id, role: user.role, groupId: user.groupId });
    res.json({
      token,
      user: { id: user.id, name: user.name, email: user.email, role: user.role, groupId: user.groupId },
    });
  } catch (err) {
    console.error("[test-login]", err);
    res.status(500).json({ error: "Internal error" });
  }
});
