import { useEffect } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { createApiClient, useAuthStore, type UserRole } from "@mentoring/ui";
import { queryKeys } from "@mentoring/ui/query";

const api = createApiClient(import.meta.env.VITE_API_URL);

interface Me {
    id: string;
    name: string;
    role: UserRole;
    groupId: string | null;
}

/** 그룹이 배정됐거나 멘토/관리자로 바뀌면 대기 해제 */
const isReleased = (me: Me | undefined) => !!me && (!!me.groupId || me.role !== "mentee");

export function WaitingPage() {
    const { user, updateUser, setToken, clearAuth } = useAuthStore();
    const navigate = useNavigate();

    // 대기가 풀리면 더 묻지 않는다. me가 바뀌지 않아 아래 effect가 한 번만 실행된다
    const { data: me } = useQuery({
        queryKey: queryKeys.me,
        queryFn: () => api.get<Me>("/api/auth/me"),
        refetchInterval: (query) => (isReleased(query.state.data) ? false : 3000),
        refetchOnWindowFocus: (query) => !isReleased(query.state.data),
        retry: 0,
        gcTime: 0, // 다시 대기 화면에 왔을 때 지난번 배정 결과로 이동하지 않게
    });

    useEffect(() => {
        if (!me || !isReleased(me)) return;
        let left = false;
        void (async () => {
            // 로그인 시 받은 토큰에는 groupId=null이 들어 있어 /api/rooms가 그룹 룸을 빼고 준다.
            // DB 최신 값으로 토큰을 다시 받아야 로비에 그룹 룸이 보인다.
            const refreshed = await api
                .post<{ token: string }>("/api/auth/refresh", {})
                // 갱신 실패 시에도 이동은 진행 — 룸 입장 권한은 서버가 DB 기준으로 다시 확인한다
                .catch(() => null);
            if (left) return; // 기다리는 동안 로그아웃했으면 토큰을 되살리지 않는다
            if (refreshed) setToken(refreshed.token);
            updateUser({ groupId: me.groupId, role: me.role });
            navigate("/lobby", { replace: true });
        })();
        return () => {
            left = true;
        };
    }, [me, navigate, updateUser, setToken]);

    function handleLogout() {
        clearAuth();
        navigate("/login");
    }

    return (
        <div className="min-h-screen bg-background flex items-center justify-center px-4">
            <div className="w-full max-w-100">
                <div className="bg-white rounded-2xl shadow-[0_2px_16px_rgba(0,0,0,0.08)] px-8 py-10 flex flex-col items-center text-center gap-6">
                    {/* 아이콘 */}
                    <div className="w-16 h-16 rounded-full bg-primary-light flex items-center justify-center">
                        <svg
                            width="32"
                            height="32"
                            viewBox="0 0 24 24"
                            fill="none"
                        >
                            <circle
                                cx="12"
                                cy="12"
                                r="9"
                                stroke="#0071ff"
                                strokeWidth="1.8"
                            />
                            <path
                                d="M12 7v5l3 3"
                                stroke="#0071ff"
                                strokeWidth="1.8"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                            />
                        </svg>
                    </div>

                    {/* 텍스트 */}
                    <div className="flex flex-col gap-2">
                        <h2 className="text-[18px] font-bold text-text-primary">
                            {user?.name}님, 환영합니다!
                        </h2>
                        <p className="text-sm text-text-secondary leading-relaxed">
                            관리자가 그룹을 배정하면
                            <br />
                            입장할 수 있어요.
                        </p>
                    </div>

                    {/* 배정 확인 중 인디케이터 */}
                    <div className="flex items-center gap-2 text-sm text-text-disabled">
                        <span className="w-3.5 h-3.5 border-2 border-border border-t-[#0071ff] rounded-full animate-spin shrink-0" />
                        배정 확인 중...
                    </div>

                    <button
                        type="button"
                        onClick={handleLogout}
                        className="w-full h-11 rounded-xl text-text-secondary text-sm font-medium hover:bg-background transition-colors cursor-pointer"
                    >
                        로그아웃
                    </button>
                </div>

                <p className="text-center text-[11px] text-text-disabled mt-6">
                    배정이 완료되면 로비 화면으로 자동 이동합니다
                </p>
            </div>
        </div>
    );
}
