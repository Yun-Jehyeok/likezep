/**
 * 공용 API 클라이언트(packages/ui createApiClient)를 거치지 않는 요청에 붙이는 인증 헤더.
 * 같은 로그인 토큰(localStorage auth_token)을 쓴다. 요청할 때마다 읽어야 갱신된 토큰이 나간다.
 */
export function authHeader(): Record<string, string> {
  const token = localStorage.getItem("auth_token");
  return token ? { Authorization: `Bearer ${token}` } : {};
}
