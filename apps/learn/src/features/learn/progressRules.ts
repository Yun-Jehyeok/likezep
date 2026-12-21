/**
 * 강의실 진행률 저장 규칙 (docs/learn/requirements.md FR-C-01·FR-C-06, 이슈 #60).
 *
 * React·DOM·import.meta.env를 쓰지 않는 순수 함수만 둔다. 화면(CoursePage)은 여기서 정한 값을
 * 언제 보낼지만 정한다: 5초 주기(timeupdate), 레슨 전환, 화면 이동(언마운트), 문서 이탈(beforeunload).
 */

export interface Progress {
    watchedSeconds: number;
    completed: boolean;
}

/** 주기 저장 간격 (ms, Date.now 기준) */
export const PERIODIC_SAVE_INTERVAL_MS = 5000;

/** 이 비율 이상 보면 완료 (FR-C-01) */
export const COMPLETE_RATIO = 0.9;

/**
 * 재생 위치 → 저장할 진행률.
 * lesson.completed에는 서버 완료와 이 페이지에서 완료한 것을 합친 값을 넘긴다. 한 번 완료면 앞부분으로 옮겨도 완료다.
 */
export function progressAt(
    currentTime: number,
    lesson: { duration: number | null; completed: boolean },
): Progress {
    const watchedSeconds = Math.floor(currentTime);
    const completed =
        lesson.completed ||
        (lesson.duration != null && lesson.duration > 0 && watchedSeconds >= lesson.duration * COMPLETE_RATIO);
    return { watchedSeconds, completed };
}

/** 5초 주기 저장 시점인가. 아직 저장한 적이 없으면(lastSavedAt 0) 바로 저장한다 */
export function isPeriodicSaveDue(now: number, lastSavedAt: number): boolean {
    return lastSavedAt === 0 || now - lastSavedAt >= PERIODIC_SAVE_INTERVAL_MS;
}

/**
 * 나갈 때 보낼 진행률. 보낼 것이 없으면 null.
 * lastSaved = 이 페이지가 서버에 있다고 아는 마지막 값(처음엔 강의 상세 응답, 이후 2xx를 확인한 저장 값).
 */
export function progressToSaveOnExit(pending: Progress | null, lastSaved: Progress | null): Progress | null {
    if (!pending) return null;
    if (!lastSaved) return pending;
    if (pending.watchedSeconds === lastSaved.watchedSeconds && pending.completed === lastSaved.completed) return null;
    return pending;
}

/** 진행률 저장 주소 (docs/learn/api-spec.md §5). apiBaseUrl은 공용 API 클라이언트와 같은 값(VITE_API_URL) */
export function progressUrl(apiBaseUrl: string, courseId: string | number, lessonId: number): string {
    return `${apiBaseUrl}/api/courses/${courseId}/lessons/${lessonId}/progress`;
}

/**
 * 문서가 사라지는 중에도 끝까지 가는 저장 요청(fetch keepalive)의 RequestInit.
 * 토큰은 공용 API 클라이언트와 같은 곳(localStorage auth_token)에서 읽어 넘긴다.
 */
export function keepaliveSaveInit(progress: Progress, token: string | null): RequestInit {
    return {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ watchedSeconds: progress.watchedSeconds, completed: progress.completed }),
        keepalive: true,
    };
}
