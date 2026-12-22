/**
 * 화면공유 서버(mediasoup) REST 요청 — `/ms/*`
 */
import { authHeader } from "../../core/api/authHeader.js";

const SERVER_HTTP_URL =
  ((import.meta as { env?: { VITE_SERVER_URL?: string } }).env?.VITE_SERVER_URL)
    ?.replace("ws://", "http://")
    ?.replace("wss://", "https://") ?? "http://localhost:2567";

async function readJson(res: Response, path: string) {
  if (!res.ok) throw new Error(`${path} ${res.status}: ${await res.text().catch(() => "")}`);
  return res.json();
}

export async function msGet(path: string) {
  return readJson(await fetch(`${SERVER_HTTP_URL}${path}`, { headers: authHeader() }), path);
}

export async function msPost(path: string, body: object) {
  const res = await fetch(`${SERVER_HTTP_URL}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeader() },
    body: JSON.stringify(body),
  });
  return readJson(res, path);
}

/**
 * 다 쓴 연결을 닫아 달라고 서버에 알린다.
 * 이 요청을 지원하지 않는 서버(404)나 네트워크 오류에서도 화면은 그대로 동작해야 하므로 실패는 무시한다.
 */
export function requestTransportClose(transportId: string): void {
  msPost("/ms/transport/close", { transportId }).catch(() => {});
}
