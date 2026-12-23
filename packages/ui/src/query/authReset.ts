import type { QueryClient } from "@tanstack/react-query";

interface AuthState {
    user: { id: string } | null;
}

interface AuthStoreLike {
    subscribe(listener: (state: AuthState, prev: AuthState) => void): () => void;
}

/**
 * 사용자가 바뀌면(로그아웃·다른 계정) 이전 사용자의 캐시와 선행 요청을 버린다. 진행 중인 요청의 응답도 캐시에 남지 않는다.
 * useAuthStore는 앱이 넘긴다: 여기서 import하면 이 모듈과 함께 앱마다 복제돼 서로 다른 스토어가 된다.
 */
export function bindAuthReset(client: QueryClient, authStore: AuthStoreLike): () => void {
    return authStore.subscribe((state, prev) => {
        if (state.user?.id === prev.user?.id) return;
        client.clear();
        delete window.__likezepPrefetch;
    });
}
