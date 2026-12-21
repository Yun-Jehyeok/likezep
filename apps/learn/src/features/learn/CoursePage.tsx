import { useState, useEffect, useRef, useCallback } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { api, API_BASE_URL, authToken, type CourseDetail, type LessonItem } from "../../api";
import {
    isPeriodicSaveDue,
    keepaliveSaveInit,
    progressAt,
    progressToSaveOnExit,
    progressUrl,
    type Progress,
} from "./progressRules";

type Tab = "description" | "materials";

interface PendingProgress {
    lessonId: number;
    progress: Progress;
}

/** 나갈 때 보낼 레슨·진행률. 서버에 있는 마지막 값과 같거나 보낼 것이 없으면 null (FR-C-06) */
function pickExitSave(pending: PendingProgress | null, lastSaved: Map<number, Progress>): PendingProgress | null {
    if (!pending) return null;
    const progress = progressToSaveOnExit(pending.progress, lastSaved.get(pending.lessonId) ?? null);
    return progress ? { lessonId: pending.lessonId, progress } : null;
}

function formatDuration(seconds: number | null | undefined): string {
    if (!seconds) return "--:--";
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function formatFileSize(bytes: number | null | undefined): string {
    if (!bytes) return "";
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function CoursePage() {
    const { courseId } = useParams<{ courseId: string }>();
    const navigate = useNavigate();
    const [activeTab, setActiveTab] = useState<Tab>("description");
    const [course, setCourse] = useState<CourseDetail | null>(null);
    const [loading, setLoading] = useState(true);
    const [currentLessonId, setCurrentLessonId] = useState<number | null>(null);
    const [videoUrl, setVideoUrl] = useState<string | null>(null);
    // locally-completed lesson IDs not yet reflected in server response
    const [localCompleted, setLocalCompleted] = useState<Set<number>>(new Set());

    const videoRef = useRef<HTMLVideoElement>(null);
    const currentLessonIdRef = useRef<number | null>(null);
    const currentLessonRef = useRef<LessonItem | null>(null);
    const lastSaveTimeRef = useRef<number>(0);
    // 마지막 timeupdate 때의 진행률 (아직 저장 안 했을 수 있다). 레슨 id를 함께 둬 다른 레슨으로 잘못 보내지 않는다
    const pendingProgressRef = useRef<PendingProgress | null>(null);
    // 이 페이지가 서버에 있다고 아는 마지막 값 (레슨별). 처음엔 강의 상세 응답, 이후 2xx를 확인한 저장 값
    const lastSavedRef = useRef<Map<number, Progress>>(new Map());
    const urlRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const localCompletedRef = useRef<Set<number>>(new Set());

    useEffect(() => { currentLessonIdRef.current = currentLessonId; }, [currentLessonId]);
    useEffect(() => { localCompletedRef.current = localCompleted; }, [localCompleted]);

    // Keep currentLessonRef in sync
    useEffect(() => {
        currentLessonRef.current = course?.lessons.find((l) => l.id === currentLessonId) ?? null;
    }, [course, currentLessonId]);

    // Fetch course detail
    useEffect(() => {
        if (!courseId) return;
        api.get<CourseDetail>(`/api/courses/${courseId}`)
            .then((data) => {
                lastSavedRef.current = new Map(
                    data.lessons.map((l) => [l.id, { watchedSeconds: l.watchedSeconds, completed: l.completed }]),
                );
                setCourse(data);
                if (data.lessons.length > 0) {
                    const first = data.lessons.find((l) => !l.completed) ?? data.lessons[0];
                    setCurrentLessonId(first.id);
                }
            })
            .catch(() => navigate(".."))
            .finally(() => setLoading(false));
    }, [courseId, navigate]);

    // Fetch video URL when lesson changes, schedule refresh before expiry
    useEffect(() => {
        if (!courseId || !currentLessonId) return;
        setVideoUrl(null);
        if (urlRefreshTimerRef.current) clearTimeout(urlRefreshTimerRef.current);

        const fetchUrl = (lessonId: number) => {
            api.get<{ url: string; expiresIn: number }>(
                `/api/courses/${courseId}/lessons/${lessonId}/video-url`
            ).then(({ url, expiresIn }) => {
                if (currentLessonIdRef.current !== lessonId) return;
                setVideoUrl(url);
                urlRefreshTimerRef.current = setTimeout(
                    () => { if (currentLessonIdRef.current === lessonId) fetchUrl(lessonId); },
                    (expiresIn - 60) * 1000
                );
            }).catch(() => {});
        };

        fetchUrl(currentLessonId);
        return () => { if (urlRefreshTimerRef.current) clearTimeout(urlRefreshTimerRef.current); };
    }, [courseId, currentLessonId]);

    // 진행률 저장 (공용 API 클라이언트). 2xx면 서버에 있는 값으로 기록하고, 완료면 화면의 완료 표시에 더한다
    const saveProgress = useCallback((lessonId: number, progress: Progress) => {
        if (!courseId) return;
        api.post(`/api/courses/${courseId}/lessons/${lessonId}/progress`, progress)
            .then(() => {
                lastSavedRef.current.set(lessonId, progress);
                if (progress.completed) {
                    setLocalCompleted((prev) => (prev.has(lessonId) ? prev : new Set([...prev, lessonId])));
                }
            })
            .catch(() => {});
    }, [courseId]);

    // FR-C-06 문서 이탈(탭 닫기·새로고침·다른 사이트로 이동): beforeunload에서 fetch keepalive로 보낸다.
    // pagehide에서 보내면 preflight가 필요한 다른 출처 요청이 서버에 닿지 않는다(이슈 #60 qa 실험 0/6).
    // 주소·토큰은 공용 API 클라이언트와 같다(VITE_API_URL, localStorage auth_token).
    useEffect(() => {
        if (!courseId) return;
        const onBeforeUnload = () => {
            const save = pickExitSave(pendingProgressRef.current, lastSavedRef.current);
            if (!save) return;
            fetch(progressUrl(API_BASE_URL, courseId, save.lessonId), keepaliveSaveInit(save.progress, authToken()))
                .then((res) => {
                    // 문서가 남아 있으면(이탈 취소 등) 서버 값으로 기록해 같은 값을 다시 보내지 않는다
                    if (res.ok) lastSavedRef.current.set(save.lessonId, save.progress);
                })
                .catch(() => {});
        };
        window.addEventListener("beforeunload", onBeforeUnload);
        return () => window.removeEventListener("beforeunload", onBeforeUnload);
    }, [courseId]);

    // FR-C-06 화면 안 이동("강의 목록"·"강의실" 버튼 등): 강의실 화면이 내려갈 때 같은 규칙으로 저장한다.
    // 문서는 남아 있으므로 공용 API 클라이언트로 보낸다.
    useEffect(() => {
        return () => {
            const save = pickExitSave(pendingProgressRef.current, lastSavedRef.current);
            pendingProgressRef.current = null;
            if (save) saveProgress(save.lessonId, save.progress);
        };
    }, [saveProgress]);

    const handleTimeUpdate = useCallback(() => {
        const video = videoRef.current;
        const lesson = currentLessonRef.current;
        if (!video || !lesson || !courseId) return;

        const progress = progressAt(video.currentTime, {
            duration: lesson.duration,
            completed: lesson.completed || localCompletedRef.current.has(lesson.id),
        });
        pendingProgressRef.current = { lessonId: lesson.id, progress };

        // FR-C-01 5초 주기 저장 (첫 timeupdate는 바로)
        const now = Date.now();
        if (!isPeriodicSaveDue(now, lastSaveTimeRef.current)) return;
        lastSaveTimeRef.current = now;
        saveProgress(lesson.id, progress);
    }, [courseId, saveProgress]);

    // Seek to last watched position when video metadata loads
    const handleLoadedMetadata = useCallback(() => {
        const video = videoRef.current;
        const lesson = currentLessonRef.current;
        if (!video || !lesson) return;
        if (
            lesson.watchedSeconds > 0 &&
            lesson.duration != null &&
            lesson.watchedSeconds < lesson.duration * 0.95
        ) {
            video.currentTime = lesson.watchedSeconds;
        }
    }, []);

    const selectLesson = useCallback((lessonId: number) => {
        const prev = pendingProgressRef.current;
        const prevId = currentLessonIdRef.current;
        // FR-C-01 레슨을 바꾸면 이전 레슨 위치를 바로 저장한다 (지금과 같이 값 비교 없이 보낸다)
        if (prev && prevId && prevId !== lessonId) {
            saveProgress(prev.lessonId, prev.progress);
            pendingProgressRef.current = null;
            lastSaveTimeRef.current = 0;
        }
        setCurrentLessonId(lessonId);
    }, [saveProgress]);

    const downloadMaterial = useCallback(async (materialId: number) => {
        try {
            const { url } = await api.get<{ url: string; expiresIn: number; filename: string }>(
                `/api/courses/${courseId}/materials/${materialId}/download-url`
            );
            window.open(url, "_blank", "noopener");
        } catch {
            // silently ignore
        }
    }, [courseId]);

    // 로딩 중에도 헤더·레이아웃을 먼저 그리고 데이터 자리만 스켈레톤으로 둔다 (P2. 테두리 스피너는 FCP로 집계되지 않는다)
    if (loading) return <CoursePageSkeleton onBack={() => navigate("..")} />;
    if (!course) return null;

    const currentLesson = course.lessons.find((l) => l.id === currentLessonId);
    const serverCompletedIds = new Set(course.lessons.filter((l) => l.completed).map((l) => l.id));
    const newlyCompleted = [...localCompleted].filter((id) => !serverCompletedIds.has(id));
    const displayCompletedCount = course.completedCount + newlyCompleted.length;
    const progress = course.lessonCount > 0
        ? Math.round((displayCompletedCount / course.lessonCount) * 100)
        : 0;
    const isCompleted = (l: LessonItem) => l.completed || localCompleted.has(l.id);

    return (
        <div className="h-screen flex flex-col bg-background overflow-hidden">
            {/* GNB */}
            <header className="bg-white border-b border-border px-6 h-14 flex items-center justify-between shrink-0">
                <div className="flex items-center gap-2 min-w-0">
                    <div className="w-7 h-7 rounded-lg bg-[#0071ff] flex items-center justify-center shrink-0">
                        <svg width="14" height="14" viewBox="0 0 22 22" fill="none">
                            <path d="M4 5h14M4 11h14M4 17h8" stroke="white" strokeWidth="2.2" strokeLinecap="round" />
                        </svg>
                    </div>
                    <span className="text-[15px] font-bold text-text-primary shrink-0">멘토링 플랫폼</span>
                    <span className="text-text-disabled text-sm mx-0.5 shrink-0">/</span>
                    <button
                        type="button"
                        onClick={() => navigate("..")}
                        className="text-[15px] text-text-secondary hover:text-text-primary transition-colors shrink-0"
                    >
                        강의실
                    </button>
                    <span className="text-text-disabled text-sm mx-0.5 shrink-0">/</span>
                    <span className="text-[15px] text-text-primary truncate">{course.title}</span>
                </div>
                <button
                    type="button"
                    onClick={() => navigate("..")}
                    className="flex items-center gap-1.5 text-sm text-text-secondary hover:text-text-primary transition-colors shrink-0 ml-4"
                >
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
                        <path d="M19 12H5M5 12l7-7M5 12l7 7" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                    강의 목록
                </button>
            </header>

            {/* Body */}
            <div className="flex-1 flex overflow-hidden">
                {/* Left: player + info */}
                <div className="flex-1 flex flex-col overflow-y-auto min-w-0">
                    {/* Video player */}
                    <div className="bg-black w-full" style={{ aspectRatio: "16/9" }}>
                        {videoUrl ? (
                            <video
                                ref={videoRef}
                                key={videoUrl}
                                src={videoUrl}
                                controls
                                crossOrigin="anonymous"
                                className="w-full h-full"
                                onTimeUpdate={handleTimeUpdate}
                                onLoadedMetadata={handleLoadedMetadata}
                            />
                        ) : (
                            <div className="w-full h-full flex items-center justify-center">
                                <div className="w-8 h-8 border-2 border-white/40 border-t-white rounded-full animate-spin" />
                            </div>
                        )}
                    </div>

                    {/* Lesson info + tabs */}
                    <div className="px-8 py-6">
                        <h2 className="text-lg font-semibold text-text-primary mb-5">
                            {currentLesson?.title ?? "강의를 선택하세요"}
                        </h2>

                        <div className="flex border-b border-border mb-6">
                            <TabButton
                                label="강의 설명"
                                active={activeTab === "description"}
                                onClick={() => setActiveTab("description")}
                            />
                            <TabButton
                                label="학습 자료"
                                active={activeTab === "materials"}
                                onClick={() => setActiveTab("materials")}
                            />
                        </div>

                        {activeTab === "description" && (
                            <p className="text-[14px] text-text-secondary leading-relaxed whitespace-pre-line">
                                {course.description ?? "강의 설명이 없습니다."}
                            </p>
                        )}

                        {activeTab === "materials" && (
                            course.materials.length > 0 ? (
                                <div className="flex flex-col gap-3">
                                    {course.materials.map((m) => (
                                        <div
                                            key={m.id}
                                            className="flex items-center justify-between px-4 py-3 rounded-xl border border-border bg-white hover:border-[#0071ff] transition-colors group"
                                        >
                                            <div className="flex items-center gap-3">
                                                <div className="w-9 h-9 rounded-lg bg-[#e8f1ff] flex items-center justify-center shrink-0">
                                                    <FileIcon />
                                                </div>
                                                <div>
                                                    <p className="text-[13px] font-medium text-text-primary">{m.name}</p>
                                                    <p className="text-[11px] text-text-disabled">{formatFileSize(m.fileSize)}</p>
                                                </div>
                                            </div>
                                            <button
                                                type="button"
                                                onClick={() => downloadMaterial(m.id)}
                                                className="flex items-center gap-1.5 text-[13px] font-medium text-[#0071ff] opacity-0 group-hover:opacity-100 transition-opacity"
                                            >
                                                <DownloadIcon />
                                                다운로드
                                            </button>
                                        </div>
                                    ))}
                                </div>
                            ) : (
                                <p className="text-[14px] text-text-disabled">등록된 학습 자료가 없습니다.</p>
                            )
                        )}
                    </div>
                </div>

                {/* Right: lesson list */}
                <div className="w-80 border-l border-border bg-white flex flex-col shrink-0">
                    <div className="px-5 py-4 border-b border-border shrink-0">
                        <h3 className="text-[13px] font-semibold text-text-primary mb-3 leading-snug line-clamp-2">
                            {course.title}
                        </h3>
                        <div className="flex items-center justify-between mb-1.5">
                            <span className="text-[12px] text-text-secondary">
                                {displayCompletedCount} / {course.lessonCount}강 완료
                            </span>
                            <span className="text-[12px] font-semibold text-[#0071ff]">{progress}%</span>
                        </div>
                        <div className="h-1.5 bg-[#f0f0f0] rounded-full overflow-hidden">
                            <div className="h-full bg-[#0071ff] rounded-full transition-all" style={{ width: `${progress}%` }} />
                        </div>
                    </div>

                    <div className="flex-1 overflow-y-auto">
                        {course.lessons.map((lesson, idx) => {
                            const isCurrent = lesson.id === currentLessonId;
                            const done = isCompleted(lesson);
                            return (
                                <button
                                    key={lesson.id}
                                    type="button"
                                    onClick={() => selectLesson(lesson.id)}
                                    className={`w-full flex items-start gap-3 px-5 py-3.5 text-left transition-colors border-b border-border/50 last:border-b-0 ${
                                        isCurrent ? "bg-[#e8f1ff]" : "hover:bg-[#f4f6f9]"
                                    }`}
                                >
                                    {/* Status icon */}
                                    <div className="shrink-0 mt-0.5">
                                        {done ? (
                                            <div className="w-5 h-5 rounded-full bg-[#1a7a3f] flex items-center justify-center">
                                                <svg width="10" height="10" viewBox="0 0 24 24" fill="none">
                                                    <path d="M20 6L9 17l-5-5" stroke="white" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
                                                </svg>
                                            </div>
                                        ) : isCurrent ? (
                                            <div className="w-5 h-5 rounded-full bg-[#0071ff] flex items-center justify-center">
                                                <svg width="7" height="9" viewBox="0 0 8 10" fill="white">
                                                    <path d="M1 1.5l6 3.5-6 3.5V1.5z" />
                                                </svg>
                                            </div>
                                        ) : (
                                            <div className="w-5 h-5 rounded-full border-2 border-border" />
                                        )}
                                    </div>

                                    <div className="flex-1 min-w-0">
                                        <div className="flex items-center gap-1.5 mb-0.5">
                                            <span className="text-[11px] text-text-disabled tabular-nums">
                                                {String(idx + 1).padStart(2, "0")}
                                            </span>
                                            {isCurrent && (
                                                <span className="text-[10px] font-semibold text-[#0071ff] bg-[#0071ff]/10 px-1.5 py-0.5 rounded">
                                                    수강 중
                                                </span>
                                            )}
                                        </div>
                                        <p className={`text-[13px] font-medium leading-snug line-clamp-2 ${
                                            isCurrent ? "text-[#0071ff]"
                                            : done ? "text-text-secondary"
                                            : "text-text-primary"
                                        }`}>
                                            {lesson.title}
                                        </p>
                                        <p className="text-[11px] text-text-disabled mt-0.5 tabular-nums">
                                            {formatDuration(lesson.duration)}
                                        </p>
                                    </div>
                                </button>
                            );
                        })}
                    </div>
                </div>
            </div>
        </div>
    );
}

/** 강의 상세 로딩 화면 — shell index.html의 sk-course와 같은 모양 */
function CoursePageSkeleton({ onBack }: { onBack: () => void }) {
    return (
        <div className="h-screen flex flex-col bg-background overflow-hidden" aria-busy="true">
            <header className="bg-white border-b border-border px-6 h-14 flex items-center justify-between shrink-0">
                <div className="flex items-center gap-2 min-w-0">
                    <div className="w-7 h-7 rounded-lg bg-[#0071ff] flex items-center justify-center shrink-0">
                        <svg width="14" height="14" viewBox="0 0 22 22" fill="none">
                            <path d="M4 5h14M4 11h14M4 17h8" stroke="white" strokeWidth="2.2" strokeLinecap="round" />
                        </svg>
                    </div>
                    <span className="text-[15px] font-bold text-text-primary shrink-0">멘토링 플랫폼</span>
                    <span className="text-text-disabled text-sm mx-0.5 shrink-0">/</span>
                    <button
                        type="button"
                        onClick={onBack}
                        className="text-[15px] text-text-secondary hover:text-text-primary transition-colors shrink-0"
                    >
                        강의실
                    </button>
                </div>
                <button
                    type="button"
                    onClick={onBack}
                    className="flex items-center gap-1.5 text-sm text-text-secondary hover:text-text-primary transition-colors shrink-0 ml-4"
                >
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
                        <path d="M19 12H5M5 12l7-7M5 12l7 7" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                    강의 목록
                </button>
            </header>
            <div className="flex-1 flex overflow-hidden">
                <div className="flex-1 flex flex-col overflow-y-auto min-w-0">
                    <div className="bg-black w-full aspect-video" />
                    <div className="px-8 py-6">
                        <div className="h-7 w-1/2 rounded bg-[#e9ecf1] animate-pulse mb-5" />
                        <div className="flex gap-2 border-b border-border mb-6 pb-2.5">
                            <div className="h-5 w-16 rounded bg-[#f0f2f5]" />
                            <div className="h-5 w-16 rounded bg-[#f0f2f5]" />
                        </div>
                        <div className="h-4 w-3/4 rounded bg-[#f5f6f8] mb-2" />
                        <div className="h-4 w-2/3 rounded bg-[#f5f6f8]" />
                    </div>
                </div>
                <div className="w-80 border-l border-border bg-white flex flex-col shrink-0">
                    <div className="px-5 py-4 border-b border-border shrink-0">
                        <div className="h-[18px] w-2/3 rounded bg-[#f0f2f5] mb-3" />
                        <div className="h-[18px] w-1/3 rounded bg-[#f5f6f8] mb-1.5" />
                        <div className="h-1.5 rounded-full bg-[#f0f0f0]" />
                    </div>
                    {[0, 1, 2].map((i) => (
                        <div key={i} className="px-5 py-3.5 flex gap-3">
                            <div className="w-5 h-5 rounded-full bg-[#f0f2f5] shrink-0" />
                            <div className="flex-1 h-[52px] rounded bg-[#f5f6f8] animate-pulse" />
                        </div>
                    ))}
                </div>
            </div>
        </div>
    );
}

function TabButton({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
    return (
        <button
            type="button"
            onClick={onClick}
            className={`px-4 py-2.5 text-sm font-medium border-b-2 transition-colors -mb-px ${
                active
                    ? "border-[#0071ff] text-[#0071ff]"
                    : "border-transparent text-text-secondary hover:text-text-primary"
            }`}
        >
            {label}
        </button>
    );
}

function FileIcon() {
    return (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
            <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8l-6-6z" stroke="#0071ff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
            <path d="M14 2v6h6" stroke="#0071ff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
    );
}

function DownloadIcon() {
    return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
            <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M7 10l5 5 5-5M12 15V3" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
    );
}
