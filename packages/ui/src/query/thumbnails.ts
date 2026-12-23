/** 남은 유효시간이 이보다 짧은 URL은 새 URL로 바꾼다 (화면을 열어 둔 사이에 만료되지 않게) */
const MIN_REMAINING_MS = 60 * 60_000;

interface SignedUrl {
    file: string;
    /** 서명에 쓴 자격. 자격이 만료되면 X-Amz-Expires가 남아 있어도 URL이 무효가 된다 */
    credential: string;
    expiresAt: number;
}

function parseSignedUrl(raw: string): SignedUrl | null {
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        return null;
    }
    const q = url.searchParams;
    const token = q.get("X-Amz-Security-Token");
    // X-Amz-Credential = 액세스 키 ID/날짜/리전/... 날짜는 매일 바뀌므로 키 ID만 본다
    const keyId = q.get("X-Amz-Credential")?.split("/")[0];
    const credential = token ? `token:${token}` : keyId ? `key:${keyId}` : null;
    const date = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(q.get("X-Amz-Date") ?? "");
    const expiresSec = Number(q.get("X-Amz-Expires") ?? NaN);
    if (!credential || !date || !Number.isFinite(expiresSec)) return null;
    const [y, mo, d, h, mi, s] = date.slice(1).map(Number);
    return {
        file: url.origin + url.pathname,
        credential,
        expiresAt: Date.UTC(y, mo - 1, d, h, mi, s) + expiresSec * 1000,
    };
}

function canKeep(oldUrl: string, nextUrl: string, now: number): boolean {
    const old = parseSignedUrl(oldUrl);
    const next = parseSignedUrl(nextUrl);
    return (
        old !== null &&
        next !== null &&
        old.file === next.file &&
        old.credential === next.credential &&
        old.expiresAt - now >= MIN_REMAINING_MS
    );
}

/**
 * 목록을 다시 받아도 같은 강의·같은 파일이면 옛 썸네일 URL을 유지한다.
 * 서버가 요청마다 새로 서명해 URL 문자열이 바뀌므로, 그대로 쓰면 같은 이미지를 다시 내려받는다.
 */
export function keepThumbnailUrls<T extends { id: number; thumbnail: string | null }>(
    old: readonly T[] | undefined,
    next: T[],
    now: number,
): T[] {
    if (!old) return next;
    const oldThumbnails = new Map(old.map((c) => [c.id, c.thumbnail]));
    return next.map((course) => {
        const kept = oldThumbnails.get(course.id);
        if (!kept || !course.thumbnail || kept === course.thumbnail) return course;
        return canKeep(kept, course.thumbnail, now) ? { ...course, thumbnail: kept } : course;
    });
}
