import { Routes, Route } from "react-router-dom";
import { RoomPage } from "./features/room/RoomPage.js";
import { getDisconnectMonitor } from "./core/monitoring/wsDisconnect.js";
import "./index.css";

// 연결 끊김 기록용 탭·네트워크 상태 추적을 room 앱이 로드될 때부터 시작한다(#56, docs/requirements.md §15-1)
getDisconnectMonitor();

export default function RoomApp() {
    return (
        <Routes>
            <Route path=":roomId" element={<RoomPage />} />
        </Routes>
    );
}
