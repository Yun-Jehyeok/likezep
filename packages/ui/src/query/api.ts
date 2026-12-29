import type { createApiClient } from "../api/client.js";

/** 조회에 필요한 만큼의 API 클라이언트. 앱이 자기 API 주소로 만든 것을 넘긴다 */
export type ApiReader = Pick<ReturnType<typeof createApiClient>, "get">;
