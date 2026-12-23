import { QueryClient } from "@tanstack/react-query";

declare global {
    interface Window {
        __likezepQueryClient?: QueryClient;
    }
}

function isClientError(error: unknown): boolean {
    const status = (error as { status?: unknown } | null)?.status;
    return typeof status === "number" && status >= 400 && status < 500;
}

/** 4xx는 다시 보내도 같은 답이라 재요청하지 않는다. 5xx·네트워크 실패는 한 번만 재요청한다 */
export function shouldRetry(failureCount: number, error: unknown): boolean {
    return failureCount < 1 && !isClientError(error);
}

function createQueryClient(): QueryClient {
    return new QueryClient({
        defaultOptions: {
            queries: {
                retry: shouldRetry,
                refetchOnWindowFocus: false,
                // "online"이면 navigator.onLine이 false로 잘못 잡힌 동안 요청이 멈춘다
                networkMode: "always",
                staleTime: 0,
                gcTime: 5 * 60_000,
            },
            mutations: {
                retry: 0,
                // "online"이면 오프라인 중의 변경이 쌓였다가 연결된 뒤 한꺼번에 나간다
                networkMode: "always",
            },
        },
    });
}

/**
 * shell·room·learn이 함께 쓰는 QueryClient.
 * 이 모듈은 앱마다 번들에 복제되므로(MF shared가 아니다) 인스턴스를 window에 하나만 둔다.
 */
export function getQueryClient(): QueryClient {
    return (window.__likezepQueryClient ??= createQueryClient());
}
