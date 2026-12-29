import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { createApiClient } from "@mentoring/ui";
import { roomListOptions } from "@mentoring/ui/query";

const api = createApiClient(import.meta.env.VITE_API_URL);

interface Props {
    currentRoomId: string;
}

export function RoomSwitcher({ currentRoomId }: Props) {
    const [open, setOpen] = useState(false);
    // 로비에서 받은 목록을 바로 보여 주고, 열 때마다 새로 받아 갱신한다
    const { data: rooms = [] } = useQuery({ ...roomListOptions(api), enabled: open });
    const navigate = useNavigate();

    const others = rooms.filter((r) => r.id !== currentRoomId);

    return (
        <div className="relative">
            <button
                type="button"
                onClick={() => setOpen((o) => !o)}
                className="h-8 px-3 text-sm font-medium text-[#767676] border border-[#e4e4e4] rounded-lg hover:border-[#0071ff] hover:text-[#0071ff] transition-colors cursor-pointer"
            >
                방 전환
            </button>

            {open && (
                <>
                    {/* Backdrop */}
                    <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />

                    <div className="absolute top-full right-0 mt-1 w-52 bg-white rounded-xl shadow-[0_4px_20px_rgba(0,0,0,0.12)] border border-[#e4e4e4] py-1 z-50">
                        {others.length === 0 ? (
                            <p className="px-4 py-2.5 text-sm text-[#b2b2b2]">이동 가능한 다른 방이 없어요</p>
                        ) : (
                            others.map((room) => (
                                <button
                                    key={room.id}
                                    type="button"
                                    onClick={() => {
                                        setOpen(false);
                                        navigate(`/room/${room.id}`, { state: { roomName: room.name } });
                                    }}
                                    className="w-full px-4 py-2.5 text-sm text-left text-[#17171b] hover:bg-[#f4f6f9] flex items-center gap-2 transition-colors cursor-pointer"
                                >
                                    <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${room.occupants > 0 ? "bg-[#22c55e]" : "bg-[#b2b2b2]"}`} />
                                    <span className="flex-1 truncate">{room.name}</span>
                                    <span className="text-xs text-[#b2b2b2] shrink-0">{room.occupants}명</span>
                                </button>
                            ))
                        )}
                    </div>
                </>
            )}
        </div>
    );
}
