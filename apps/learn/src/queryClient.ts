import { useAuthStore } from "@mentoring/ui";
import { bindAuthReset, getQueryClient } from "@mentoring/ui/query";

/**
 * shell에서 열리면 shell과 같은 인스턴스다. 단독 실행이나 react-query가 없는 옛 shell에서는 여기서 만들어지므로
 * 계정 전환 때 비우는 일도 직접 연결한다 (shell과 겹쳐도 한 번 더 비울 뿐이다).
 */
export const queryClient = getQueryClient();
bindAuthReset(queryClient, useAuthStore);
