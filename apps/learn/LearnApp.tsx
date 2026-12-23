import { Routes, Route } from "react-router-dom";
import { QueryClientProvider } from "@tanstack/react-query";
import { CourseListPage } from "./src/features/learn/CourseListPage";
import { CoursePage } from "./src/features/learn/CoursePage";
import { queryClient } from "./src/queryClient";
import "./src/index.css";

export default function LearnApp() {
    return (
        <QueryClientProvider client={queryClient}>
            <Routes>
                <Route index element={<CourseListPage />} />
                <Route path=":courseId" element={<CoursePage />} />
            </Routes>
        </QueryClientProvider>
    );
}
