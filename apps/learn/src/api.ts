import { createApiClient } from "@mentoring/ui";

/** API 주소. 공용 API 클라이언트와 직접 보내는 요청(이탈 저장 keepalive)이 같은 값을 쓴다 */
export const API_BASE_URL: string = import.meta.env.VITE_API_URL ?? "";

export const api = createApiClient(API_BASE_URL);

/** 공용 API 클라이언트와 같은 로그인 토큰 (packages/ui createApiClient의 getToken과 같은 곳) */
export function authToken(): string | null {
  return localStorage.getItem("auth_token");
}

export interface CourseListItem {
  id: number;
  category: string;
  title: string;
  description: string | null;
  thumbnail: string | null;
  lessonCount: number;
  completedCount: number;
}

export interface LessonItem {
  id: number;
  title: string;
  duration: number | null;
  order: number;
  completed: boolean;
  watchedSeconds: number;
}

export interface MaterialItem {
  id: number;
  name: string;
  fileSize: number | null;
}

export interface CourseDetail {
  id: number;
  category: string;
  title: string;
  description: string | null;
  lessons: LessonItem[];
  materials: MaterialItem[];
  completedCount: number;
  lessonCount: number;
}
