/** 서버 데이터의 queryKey. 앞부분이 같은 키는 한꺼번에 무효화된다 (예: queryKeys.courseLists는 모든 카테고리) */
export const queryKeys = {
    roomList: ["rooms", "list"],
    studyStats: (roomId: string, params: { days: number }) => ["rooms", "study-stats", roomId, params],
    me: ["auth", "me"],
    admin: ["admin"],
    adminStatus: ["admin", "status"],
    adminUsers: ["admin", "users"],
    adminGroups: ["admin", "groups"],
    adminLogs: ["admin", "logs"],
    courseLists: ["courses", "list"],
    courseList: (category: string | null) => ["courses", "list", { category }],
    courseDetail: (courseId: string) => ["courses", "detail", courseId],
    videoUrl: (courseId: string, lessonId: number | null) => ["courses", "video-url", courseId, lessonId],
} as const;
