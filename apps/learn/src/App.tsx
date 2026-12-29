import { BrowserRouter, Routes, Route } from "react-router-dom";
import { QueryClientProvider } from "@tanstack/react-query";
import { CourseListPage } from "./features/learn/CourseListPage";
import { CoursePage } from "./features/learn/CoursePage";
import { queryClient } from "./queryClient";

export default function App() {
    return (
        <QueryClientProvider client={queryClient}>
            <BrowserRouter>
                <Routes>
                    <Route index element={<CourseListPage />} />
                    <Route path=":courseId" element={<CoursePage />} />
                </Routes>
            </BrowserRouter>
        </QueryClientProvider>
    );
}
