/**
 * RoomPage — 멘토링 룸의 최상위 컴포넌트 (오케스트레이터)
 *
 * 이 컴포넌트는 여러 독립 시스템을 조율한다:
 * ┌─────────────────────────────────────────────────────────┐
 * │ Colyseus (실시간 상태 동기화 + 메시지 라우팅)            │
 * │   ↓                                                     │
 * │ GameApp (PixiJS 렌더링 + 게임 루프)                     │
 * │   ↓                                                     │
 * │ peerManager (WebRTC P2P 연결 — 근접 화상)               │
 * │   ↓                                                     │
 * │ useScreenShare (mediasoup SFU — 화면공유)               │
 * └─────────────────────────────────────────────────────────┘
 *
 * useEffect 생명주기:
 * - 마운트(roomId 변경) → joinRoom() → GameApp.create() → 이벤트 핸들러 연결
 * - 언마운트(방 이탈/탭 닫기) → cleanup 함수 → WebRTC 정리, 스트림 해제, 룸 퇴장
 *
 * cancelled 플래그 패턴:
 * - 비동기 초기화 중 컴포넌트가 언마운트되면 cancelled=true가 되어
 *   이후 setState 호출을 막는다 (unmounted 컴포넌트에 setState하면 경고)
 *
 * pendingPlayers 패턴:
 * - joinRoom() 완료 전에 onPlayerJoin 이벤트가 먼저 오면 GameApp이 아직 없다
 * - pendingPlayers에 쌓아뒀다가 GameApp이 만들어진 후 일괄 처리한다
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useNavigate, useParams, useLocation } from "react-router-dom";
import type { Room } from "colyseus.js";
import { joinRoom, type PlayerInfo } from "../../core/realtime/colyseusClient.js";
import { GameApp } from "../../game/GameApp.js";
import { getIceServers } from "../../core/webrtc/iceServers.js";
import { initPeerAsOfferer, initPeerAsAnswerer, handleAnswer, handleIceCandidate, addTrackToPeer } from "../../core/webrtc/peerManager.js";
import { cleanupPeer, cleanupAllPeers, getPeer, activePeerIds } from "../../core/webrtc/cleanup.js";
import { useScreenShare } from "../screenshare/useScreenShare.js";
import { ScreenShareOverlay } from "./ScreenShareOverlay.js";
import { RoomSwitcher } from "./RoomSwitcher.js";
import { playChatNotification } from "./chatNotificationSound.js";
import { StudyTimerPanel, type PlayerTimer } from "./StudyTimerPanel.js";
import { StudyStatsModal } from "./StudyStatsModal.js";
import { createApiClient, useAuthStore } from "@mentoring/ui";
import { notifyRoomScreenOpen, watchRoomConnection } from "../../core/monitoring/wsDisconnect.js";
import type { RoomConnectionWatch } from "../../core/monitoring/disconnectMonitor.js";

const api = createApiClient(import.meta.env.VITE_API_URL);

const NOTIF_SOUND_STORAGE_KEY = "chat-notif-sound";

interface ChatMessage {
    id?: string;
    userId: string;
    name: string;
    text?: string;
    content?: string;
    timestamp?: string;
    createdAt?: string;
}

interface RemotePeer {
    stream: MediaStream;
    name: string;
}

function formatMessageTime(ts: string | undefined): string {
    if (!ts) return "";
    const d = new Date(ts);
    if (isNaN(d.getTime())) return "";
    const h = d.getHours();
    const m = d.getMinutes();
    const ampm = h < 12 ? "오전" : "오후";
    const h12 = h % 12 || 12;
    return `${ampm} ${h12}:${String(m).padStart(2, "0")}`;
}

export function RoomPage() {
    const { roomId } = useParams<{ roomId: string }>();
    const location = useLocation();
    const { user, token } = useAuthStore();
    const navigate = useNavigate();

    const [chatOpen, setChatOpen] = useState(true);
    const [showStudyStats, setShowStudyStats] = useState(false);
    const [micOn, setMicOn] = useState(false);
    const [camOn, setCamOn] = useState(false);
    const [notifSoundOn, setNotifSoundOn] = useState<boolean>(() => {
        try {
            return localStorage.getItem(NOTIF_SOUND_STORAGE_KEY) !== "off";
        } catch {
            return true;
        }
    });
    const notifSoundOnRef = useRef(notifSoundOn);
    useEffect(() => {
        notifSoundOnRef.current = notifSoundOn;
        try {
            localStorage.setItem(NOTIF_SOUND_STORAGE_KEY, notifSoundOn ? "on" : "off");
        } catch {
            /* localStorage 접근 실패는 무시 */
        }
    }, [notifSoundOn]);
    const [audioOutputId, setAudioOutputId] = useState("");
    const [audioOutputDevices, setAudioOutputDevices] = useState<MediaDeviceInfo[]>([]);
    const [showSpeakerMenu, setShowSpeakerMenu] = useState(false);
    const [chatInput, setChatInput] = useState("");
    const [occupants, setOccupants] = useState(0);
    const [connError, setConnError] = useState<string | null>(null);
    const [messages, setMessages] = useState<ChatMessage[]>([]);
    const [remotePeers, setRemotePeers] = useState<Record<string, RemotePeer>>({});
    const [colyseusRoom, setColyseusRoom] = useState<Room | null>(null);
    const [playerTimers, setPlayerTimers] = useState<Record<string, PlayerTimer>>({});
    const [mySessionId, setMySessionId] = useState<string | null>(null);
    const [wsDisconnected, setWsDisconnected] = useState(false);

    const { isSharing, startShare, stopShare, screenShares } = useScreenShare(colyseusRoom, user?.name ?? "");
    const [selectedShareId, setSelectedShareId] = useState<string | null>(null);

    const canvasRef = useRef<HTMLCanvasElement>(null);
    const roomRef = useRef<Room | null>(null);
    /** 연결 끊김 기록(#56). 스스로 나가기 전에 markSelfLeave()를 불러 기록·배너에서 뺀다 */
    const connWatchRef = useRef<RoomConnectionWatch | null>(null);
    const gameRef = useRef<GameApp | null>(null);
    const localStreamRef = useRef<MediaStream | null>(null);
    const roomSendRef = useRef<(type: string, payload: unknown) => void>(() => {});
    const playerNamesRef = useRef<Map<string, string>>(new Map());
    const pendingPlayers = useRef<[string, PlayerInfo][]>([]);
    const chatEndRef = useRef<HTMLDivElement>(null);
    const chatScrollRef = useRef<HTMLDivElement>(null);
    // prepend 직전 scrollHeight/scrollTop을 저장. 로드 후 scrollTop을 보정해 "보던 위치" 유지.
    const scrollRestoreRef = useRef<{ height: number; top: number } | null>(null);
    const atBottomRef = useRef(true);
    const chatInputRef = useRef<HTMLTextAreaElement>(null);
    const [unreadCount, setUnreadCount] = useState(0);
    const [hasMoreHistory, setHasMoreHistory] = useState(true);
    const [loadingHistory, setLoadingHistory] = useState(false);

    const roomName = (location.state as { roomName?: string } | null)?.roomName ?? roomId;
    const isPresenter = user?.role === "admin" || user?.role === "mentor";

    const screenShareList = Array.from(screenShares.values());
    const activeShare = selectedShareId != null ? (screenShares.get(selectedShareId) ?? null) : null;

    // 과거 메시지 prepend 시엔 scrollTop 보정으로 "보던 위치" 유지, 그 외(초기 로드/새 메시지)엔 하단 자동 스크롤.
    // useLayoutEffect: paint 전 조정으로 flicker 방지.
    useLayoutEffect(() => {
        const el = chatScrollRef.current;
        if (scrollRestoreRef.current && el) {
            const { height, top } = scrollRestoreRef.current;
            el.scrollTop = el.scrollHeight - height + top;
            scrollRestoreRef.current = null;
            return;
        }
        if (atBottomRef.current) {
            chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
            setUnreadCount(0);
        } else {
            setUnreadCount((n) => n + 1);
        }
    }, [messages]);

    useLayoutEffect(() => {
        if (chatOpen) {
            chatEndRef.current?.scrollIntoView({ behavior: "instant" });
            setUnreadCount(0);
            atBottomRef.current = true;
        }
    }, [chatOpen]);

    async function handleChatScroll() {
        const el = chatScrollRef.current;
        if (!el) return;

        const isAtBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 50;
        atBottomRef.current = isAtBottom;
        if (isAtBottom) setUnreadCount(0);

        if (loadingHistory || !hasMoreHistory || !roomId) return;
        if (el.scrollTop > 80) return;
        const firstId = messages[0]?.id;
        if (!firstId) return;

        scrollRestoreRef.current = { height: el.scrollHeight, top: el.scrollTop };
        setLoadingHistory(true);
        try {
            const older = await api.get<ChatMessage[]>(`/api/rooms/${roomId}/chat?before=${firstId}`);
            if (older.length < 50) setHasMoreHistory(false);
            if (older.length > 0) {
                setMessages((prev) => [...older, ...prev]);
            } else {
                scrollRestoreRef.current = null;
            }
        } catch (err) {
            console.error("[chat] load older failed:", err);
            scrollRestoreRef.current = null;
        } finally {
            setLoadingHistory(false);
        }
    }

    // 오디오 출력 장치 목록 — 마운트 시 초기 로드, 기기 연결/해제 시 갱신
    useEffect(() => {
        const enumerate = () => {
            navigator.mediaDevices
                ?.enumerateDevices()
                .then((all) => setAudioOutputDevices(all.filter((d) => d.kind === "audiooutput")))
                .catch(() => {});
        };
        enumerate();
        navigator.mediaDevices?.addEventListener("devicechange", enumerate);
        return () => navigator.mediaDevices?.removeEventListener("devicechange", enumerate);
    }, []);

    // 룸 화면을 열 때 이전에 보내지 못한 연결 끊김 기록을 보낸다(#56 FR-R-04)
    useEffect(() => {
        notifyRoomScreenOpen();
    }, []);

    useEffect(() => {
        if (!roomId || !token || !user || !canvasRef.current) return;

        setOccupants(0);
        setMessages([]);
        setRemotePeers({});
        setPlayerTimers({});
        setMySessionId(null);
        setHasMoreHistory(true);
        setLoadingHistory(false);
        scrollRestoreRef.current = null;

        let cancelled = false;
        const canvas = canvasRef.current;

        const sendSignal = (type: string, payload: object) => roomSendRef.current(type, payload);

        async function ensureLocalStream(): Promise<MediaStream> {
            if (localStreamRef.current) return localStreamRef.current;
            try {
                const s = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
                s.getAudioTracks().forEach((t) => {
                    t.enabled = false;
                });
                localStreamRef.current = s;
                // 권한 획득 후 재열거 — 이제 레이블이 붙어서 돌아온다
                navigator.mediaDevices
                    .enumerateDevices()
                    .then((all) => setAudioOutputDevices(all.filter((d) => d.kind === "audiooutput")))
                    .catch(() => {});
                return s;
            } catch {
                const s = new MediaStream();
                localStreamRef.current = s;
                return s;
            }
        }

        function onRemoteStream(peerId: string, stream: MediaStream) {
            const name = playerNamesRef.current.get(peerId) ?? peerId.slice(0, 6);
            setRemotePeers((prev) => ({ ...prev, [peerId]: { stream, name } }));
        }

        joinRoom(roomId, token, user.name, {
            onPlayerJoin: (sessionId, info) => {
                setOccupants((n) => n + 1);
                playerNamesRef.current.set(sessionId, info.name);
                setPlayerTimers((prev) => ({
                    ...prev,
                    [sessionId]: {
                        name: info.name,
                        status: info.timerStatus,
                        acc: info.timerAccumulatedSec,
                        startedAt: info.timerStartedAt,
                    },
                }));
                if (gameRef.current) {
                    gameRef.current.addPlayer(sessionId, info);
                } else {
                    pendingPlayers.current.push([sessionId, info]);
                }
            },
            onPlayerLeave: (sessionId) => {
                if (!playerNamesRef.current.has(sessionId)) return;
                playerNamesRef.current.delete(sessionId);
                setOccupants((n) => Math.max(0, n - 1));
                gameRef.current?.removePlayer(sessionId);
                cleanupPeer(sessionId);
                setRemotePeers((prev) => {
                    const next = { ...prev };
                    delete next[sessionId];
                    return next;
                });
                setPlayerTimers((prev) => {
                    if (!prev[sessionId]) return prev;
                    const next = { ...prev };
                    delete next[sessionId];
                    return next;
                });
            },
            onPlayerMove: (sessionId, x, y) => {
                gameRef.current?.movePlayer(sessionId, x, y);
            },
            onPlayerTimerChange: (sessionId, status, acc, startedAt) => {
                setPlayerTimers((prev) => {
                    const curr = prev[sessionId];
                    if (!curr) return prev;
                    if (curr.status === status && curr.acc === acc && curr.startedAt === startedAt) return prev;
                    return { ...prev, [sessionId]: { ...curr, status, acc, startedAt } };
                });
            },
            onProximityConnect: async (peerId, isOfferer) => {
                const iceServers = await getIceServers();
                const stream = await ensureLocalStream();
                if (isOfferer) {
                    await initPeerAsOfferer(peerId, stream, iceServers, sendSignal, onRemoteStream);
                } else {
                    // answerer waits for offer via onWebRtcOffer
                    void peerId;
                }
            },
            onProximityDisconnect: (peerId) => {
                cleanupPeer(peerId);
                setRemotePeers((prev) => {
                    const next = { ...prev };
                    delete next[peerId];
                    return next;
                });
            },
            onWebRtcOffer: async (from, sdp) => {
                const existingPc = getPeer(from);
                if (existingPc) {
                    // Renegotiation: reuse existing connection
                    await existingPc.setRemoteDescription(sdp);
                    const answer = await existingPc.createAnswer();
                    await existingPc.setLocalDescription(answer);
                    sendSignal("webrtc-answer", { to: from, sdp: { type: answer.type, sdp: answer.sdp } });
                    return;
                }
                const iceServers = await getIceServers();
                const stream = await ensureLocalStream();
                await initPeerAsAnswerer(from, stream, iceServers, sdp, sendSignal, onRemoteStream);
            },
            onWebRtcAnswer: async (from, sdp) => {
                await handleAnswer(from, sdp);
            },
            onWebRtcIce: async (from, candidate) => {
                await handleIceCandidate(from, candidate);
            },
        })
            .then(async (room) => {
                if (cancelled) {
                    room.leave();
                    return;
                }
                roomRef.current = room;
                roomSendRef.current = (type, payload) => {
                    if (room.connection.isOpen) room.send(type, payload);
                };
                // WebSocket이 예기치 않게 닫히면 "연결 끊김" 배너를 표시하고 끊김 기록을 남긴다(#56).
                // 스스로 나갈 때(나가기 버튼·방 전환·언마운트)는 leave() 전에 markSelfLeave()로 빠진다.
                const conn = watchRoomConnection(room, { roomId, userId: user.id, joinedAt: Date.now() });
                connWatchRef.current = conn;
                room.onLeave((code, reason) => {
                    const unexpected = conn ? conn.handleLeave(code, reason) : true;
                    if (!cancelled && unexpected) setWsDisconnected(true);
                });
                setColyseusRoom(room);
                setMySessionId(room.sessionId);

                // Listen to chat messages
                room.onMessage<ChatMessage>("chat", (msg) => {
                    if (cancelled) return;
                    const msgWithTime = { ...msg, createdAt: msg.createdAt ?? new Date().toISOString() };
                    setMessages((prev) => [...prev, msgWithTime]);
                    if (notifSoundOnRef.current && msg.userId !== user?.id) {
                        playChatNotification();
                    }
                });

                // Load chat history
                api.get<ChatMessage[]>(`/api/rooms/${roomId}/chat`)
                    .then((history) => {
                        if (cancelled) return;
                        setMessages(history);
                        if (history.length < 50) setHasMoreHistory(false);
                    })
                    .catch(console.error);

                // Init PixiJS
                const game = await GameApp.create(canvas, room.sessionId, user.name, room);
                if (cancelled) {
                    game.destroy();
                    return;
                }
                gameRef.current = game;

                for (const [sid, info] of pendingPlayers.current) game.addPlayer(sid, info);
                pendingPlayers.current = [];

                // 룸 입장(사용자 제스처 컨텍스트) 시점에 마이크 권한을 미리 요청해
                // 이후 근접 화상 연결 시 브라우저 권한 팝업이 재등장하지 않도록 한다.
                ensureLocalStream().catch(() => {});
            })
            .catch((err: Error) => {
                console.error("[joinRoom] failed:", err);
                if (!cancelled) setConnError(err?.message ?? "룸 연결에 실패했습니다.");
            });

        return () => {
            cancelled = true;
            setColyseusRoom(null);
            cleanupAllPeers();
            localStreamRef.current?.getTracks().forEach((t) => t.stop());
            localStreamRef.current = null;
            gameRef.current?.destroy();
            gameRef.current = null;
            connWatchRef.current?.markSelfLeave();
            connWatchRef.current = null;
            try {
                roomRef.current?.leave();
            } catch {
                /* WebSocket already closing/closed */
            }
            roomRef.current = null;
        };
    }, [roomId, token, user]);

    function handleLeave() {
        // leave() 응답(4000)이 언마운트보다 먼저 올 수 있어 나가기 전에 표시한다(#56 FR-R-02)
        connWatchRef.current?.markSelfLeave();
        connWatchRef.current = null;
        roomSendRef.current("timer-pause", {});
        setColyseusRoom(null);
        cleanupAllPeers();
        localStreamRef.current?.getTracks().forEach((t) => t.stop());
        localStreamRef.current = null;
        gameRef.current?.destroy();
        gameRef.current = null;
        roomRef.current?.leave();
        roomRef.current = null;
        navigate("/lobby");
    }

    function handleChatFocus() {
        gameRef.current?.setChatFocused(true);
    }
    function handleChatBlur() {
        gameRef.current?.setChatFocused(false);
    }

    function submitChat() {
        const text = chatInput.trim();
        if (!text) return;
        roomSendRef.current("chat", { text });
        setChatInput("");
        if (chatInputRef.current) chatInputRef.current.style.height = "auto";
    }

    async function toggleMic() {
        if (!micOn) {
            try {
                if (!localStreamRef.current) {
                    const s = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
                    localStreamRef.current = s;
                    navigator.mediaDevices
                        .enumerateDevices()
                        .then((all) => setAudioOutputDevices(all.filter((d) => d.kind === "audiooutput")))
                        .catch(() => {});
                }
                localStreamRef.current.getAudioTracks().forEach((t) => {
                    t.enabled = true;
                });
                setMicOn(true);
            } catch {
                /* permission denied */
            }
        } else {
            localStreamRef.current?.getAudioTracks().forEach((t) => {
                t.enabled = false;
            });
            setMicOn(false);
        }
    }

    async function toggleCam() {
        if (!camOn) {
            try {
                let newVideoTrack: MediaStreamTrack | null = null;

                if (!localStreamRef.current) {
                    const s = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
                    localStreamRef.current = s;
                    setMicOn(true);
                    newVideoTrack = s.getVideoTracks()[0] ?? null;
                } else {
                    const videoTracks = localStreamRef.current.getVideoTracks();
                    if (videoTracks.length === 0) {
                        const vs = await navigator.mediaDevices.getUserMedia({ video: true });
                        vs.getVideoTracks().forEach((t) => {
                            localStreamRef.current!.addTrack(t);
                            newVideoTrack = t;
                        });
                    } else {
                        // Track already in peer connections — just re-enable
                        videoTracks.forEach((t) => {
                            t.enabled = true;
                        });
                    }
                }

                // Renegotiate with all active peers to send the new video track
                if (newVideoTrack && localStreamRef.current) {
                    const track = newVideoTrack;
                    const stream = localStreamRef.current;
                    for (const peerId of activePeerIds()) {
                        const offer = await addTrackToPeer(peerId, track, stream);
                        if (offer) {
                            roomSendRef.current("webrtc-offer", { to: peerId, sdp: offer });
                        }
                    }
                }

                setCamOn(true);
            } catch {
                /* permission denied */
            }
        } else {
            localStreamRef.current?.getVideoTracks().forEach((t) => {
                t.enabled = false;
            });
            setCamOn(false);
        }
    }

    const remotePeerList = Object.entries(remotePeers);
    const supportsSinkId = typeof HTMLVideoElement !== "undefined" && "setSinkId" in HTMLVideoElement.prototype;

    if (connError) {
        const isAccessDenied = connError.toLowerCase().includes("access denied") || connError.includes("Access denied");
        return (
            <div className="h-screen flex items-center justify-center bg-[#f4f6f9] font-[Pretendard,sans-serif]">
                <div className="bg-white rounded-2xl shadow-lg p-8 max-w-sm w-full mx-4 text-center">
                    <div className="w-14 h-14 rounded-full bg-[#fff1f0] flex items-center justify-center mx-auto mb-4">
                        <svg width="28" height="28" viewBox="0 0 24 24" fill="none">
                            <path
                                d="M12 9v4M12 17h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"
                                stroke="#e03131"
                                strokeWidth="1.8"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                            />
                        </svg>
                    </div>
                    <h2 className="text-lg font-bold text-[#17171b] mb-2">{isAccessDenied ? "접근 권한 없음" : "연결 실패"}</h2>
                    <p className="text-sm text-[#767676] mb-6 leading-relaxed">
                        {isAccessDenied ? "소속 그룹의 룸과 공용 공간에만 입장할 수 있어요." : (connError || "룸 연결에 실패했습니다. 잠시 후 다시 시도해 주세요.")}
                    </p>
                    <button type="button" onClick={() => navigate("/lobby")} className="w-full h-11 bg-[#0071ff] hover:bg-[#0064e6] text-white text-sm font-semibold rounded-xl transition-colors">
                        확인
                    </button>
                </div>
            </div>
        );
    }

    return (
        <>
        <div className="h-screen flex flex-col font-[Pretendard,sans-serif]">
            {wsDisconnected && (
                <div className="w-full bg-[#e03131] text-white text-xs text-center py-2 shrink-0">
                    서버 연결이 끊어졌습니다.
                    <button type="button" onClick={() => window.location.reload()} className="ml-2 underline font-semibold cursor-pointer">
                        새로고침
                    </button>
                </div>
            )}

            {/* 상단 헤더 */}
            <header className="h-14 bg-white border-b border-[#e4e4e4] flex items-center justify-between px-4 shrink-0">
                <div className="flex items-center gap-3">
                    <button
                        type="button"
                        onClick={handleLeave}
                        title="로비로 돌아가기"
                        className="w-8 h-8 flex items-center justify-center rounded-lg hover:bg-[#f4f6f9] text-[#767676] hover:text-[#17171b] transition-colors cursor-pointer"
                    >
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
                            <path d="M15 19l-7-7 7-7" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                    </button>
                    <div className="w-px h-4 bg-[#e4e4e4]" />
                    <span className="text-[15px] font-semibold text-[#17171b]">{roomName}</span>
                    <div className="flex items-center gap-1.5">
                        <span className="w-1.5 h-1.5 rounded-full bg-[#22c55e]" />
                        <span className="text-sm text-[#767676]">{occupants}명 접속 중</span>
                    </div>
                </div>

                <div className="flex items-center gap-2">
                    <button
                        type="button"
                        onClick={() => setShowStudyStats(true)}
                        title="공부 시간 확인하기"
                        className="h-8 px-3 flex items-center gap-1.5 rounded-lg hover:bg-[#f4f6f9] text-[#767676] hover:text-[#17171b] transition-colors cursor-pointer text-xs font-medium"
                    >
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none">
                            <path d="M12 8v4l2.5 2.5M21 12a9 9 0 11-18 0 9 9 0 0118 0z" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                        공부 시간
                    </button>
                    {isPresenter && roomId && <RoomSwitcher currentRoomId={roomId} />}
                    <button
                        type="button"
                        onClick={() => setChatOpen((o) => !o)}
                        title={chatOpen ? "채팅 닫기" : "채팅 열기"}
                        className={`w-8 h-8 flex items-center justify-center rounded-lg transition-colors cursor-pointer ${chatOpen ? "bg-[#e8f1ff] text-[#0071ff]" : "hover:bg-[#f4f6f9] text-[#767676]"}`}
                    >
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
                            <path
                                d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"
                                stroke="currentColor"
                                strokeWidth="1.8"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                            />
                        </svg>
                    </button>
                </div>
            </header>

            {/* 메인 */}
            <div className="flex flex-1 overflow-hidden">
                {/* 게임 캔버스 */}
                <div className="flex-1 relative">
                    <canvas key={roomId} ref={canvasRef} className="absolute inset-0 w-full h-full" />

                    {/* 오른쪽 타일: 근접 화상 + 화면 공유 썸네일 */}
                    {(remotePeerList.length > 0 || screenShareList.length > 0) && (
                        <div className="absolute top-4 right-4 flex flex-col gap-2">
                            {remotePeerList.map(([peerId, peer]) => (
                                <VideoTile key={peerId} stream={peer.stream} name={peer.name} sinkId={audioOutputId} />
                            ))}
                            {screenShareList.map((entry) => (
                                <ScreenShareTile
                                    key={entry.presenterId}
                                    entry={entry}
                                    isSelected={selectedShareId === entry.presenterId}
                                    onClick={() => setSelectedShareId((prev) => (prev === entry.presenterId ? null : entry.presenterId))}
                                />
                            ))}
                        </div>
                    )}

                    {/* 화면공유 오버레이 */}
                    {activeShare && <ScreenShareOverlay stream={activeShare.stream} presenterName={activeShare.presenterName} onClose={() => setSelectedShareId(null)} />}
                </div>

                {/* 채팅 패널 */}
                {chatOpen && (
                    <div className="w-72 bg-white border-l border-[#e4e4e4] flex flex-col shrink-0">
                        <StudyTimerPanel
                            timers={playerTimers}
                            mySessionId={mySessionId}
                            onStart={() => roomSendRef.current("timer-start", {})}
                            onPause={() => roomSendRef.current("timer-pause", {})}
                        />
                        <div className="h-11 flex items-center px-4 border-b border-[#e4e4e4]">
                            <span className="text-sm font-semibold text-[#17171b]">채팅</span>
                        </div>

                        <div className="flex-1 relative overflow-hidden">
                        <div ref={chatScrollRef} onScroll={handleChatScroll} className="h-full overflow-y-auto p-3 flex flex-col gap-2">
                            {loadingHistory && <p className="text-[#b2b2b2] text-xs text-center py-2">이전 메시지 불러오는 중...</p>}
                            {messages.length === 0 ? (
                                <p className="text-[#b2b2b2] text-xs text-center py-6">아직 메시지가 없어요</p>
                            ) : (
                                messages.map((msg, i) => {
                                    const isMe = msg.userId === user?.id;
                                    const text = msg.text ?? msg.content ?? "";
                                    const timeStr = formatMessageTime(msg.createdAt ?? msg.timestamp);
                                    return (
                                        <div key={msg.id ?? i} className={`flex flex-col gap-0.5 ${isMe ? "items-end" : "items-start"}`}>
                                            {!isMe && <span className="text-[11px] text-[#767676] px-1">{msg.name}</span>}
                                            <div className={`flex items-end gap-1 ${isMe ? "flex-row-reverse" : "flex-row"}`}>
                                                <div
                                                    className={`max-w-[180px] px-3 py-2 rounded-2xl text-sm break-words whitespace-pre-wrap ${
                                                        isMe ? "bg-[#0071ff] text-white rounded-tr-sm" : "bg-[#f4f6f9] text-[#17171b] rounded-tl-sm"
                                                    }`}
                                                >
                                                    {text}
                                                </div>
                                                {timeStr && <span className="text-[10px] text-[#b2b2b2] shrink-0 pb-1">{timeStr}</span>}
                                            </div>
                                        </div>
                                    );
                                })
                            )}
                            <div ref={chatEndRef} />
                        </div>
                        {unreadCount > 0 && (
                            <button
                                type="button"
                                onClick={() => {
                                    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
                                    setUnreadCount(0);
                                    atBottomRef.current = true;
                                }}
                                className="absolute bottom-3 left-1/2 -translate-x-1/2 bg-[#0071ff] text-white text-xs font-medium px-3 py-1.5 rounded-full shadow-md hover:bg-[#0064e6] transition-colors cursor-pointer whitespace-nowrap"
                            >
                                새 메시지 {unreadCount}개 ↓
                            </button>
                        )}
                        </div>

                        <div className="p-3 border-t border-[#e4e4e4]">
                            <div className="flex items-end gap-2 px-3 py-2 rounded-xl border border-[#e4e4e4] focus-within:border-[#0071ff] transition-colors bg-white">
                                <textarea
                                    ref={chatInputRef}
                                    rows={1}
                                    value={chatInput}
                                    onChange={(e) => setChatInput(e.target.value)}
                                    onInput={(e) => {
                                        const el = e.currentTarget;
                                        el.style.height = "auto";
                                        el.style.height = `${el.scrollHeight}px`;
                                    }}
                                    onFocus={handleChatFocus}
                                    onBlur={handleChatBlur}
                                    onKeyDown={(e) => {
                                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                                        if (e.key === "Enter" && !e.shiftKey) {
                                            e.preventDefault();
                                            submitChat();
                                        }
                                    }}
                                    placeholder="메시지 입력..."
                                    className="flex-1 text-sm text-[#17171b] placeholder:text-[#b2b2b2] outline-none bg-transparent resize-none leading-5 max-h-[7.5rem] overflow-y-auto"
                                />
                                <button
                                    type="button"
                                    onClick={submitChat}
                                    disabled={!chatInput.trim()}
                                    title="전송"
                                    className="text-[#0071ff] disabled:text-[#b2b2b2] transition-colors cursor-pointer disabled:cursor-not-allowed"
                                >
                                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
                                        <path d="M22 2L11 13M22 2L15 22l-4-9-9-4 20-7z" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                                    </svg>
                                </button>
                            </div>
                        </div>
                    </div>
                )}
            </div>

            {/* 하단 컨트롤 바 */}
            <div className="h-16 bg-white border-t border-[#e4e4e4] flex items-center justify-center gap-2 shrink-0 px-4">
                <ControlButton
                    active={micOn}
                    onClick={toggleMic}
                    label={micOn ? "마이크 끄기" : "마이크 켜기"}
                    activeColor="bg-[#f4f6f9] text-[#17171b]"
                    inactiveColor="bg-[#fff1f0] text-[#e03131]"
                    icon={micOn ? <MicOnIcon /> : <MicOffIcon />}
                />
                <ControlButton
                    active={camOn}
                    onClick={toggleCam}
                    label={camOn ? "카메라 끄기" : "카메라 켜기"}
                    activeColor="bg-[#f4f6f9] text-[#17171b]"
                    inactiveColor="bg-[#fff1f0] text-[#e03131]"
                    icon={<CamIcon />}
                />
                {supportsSinkId && audioOutputDevices.length > 0 && (
                    <div className="relative">
                        <ControlButton
                            active={showSpeakerMenu}
                            onClick={() => setShowSpeakerMenu((v) => !v)}
                            label="출력 장치 선택"
                            activeColor="bg-[#e8f1ff] text-[#0071ff]"
                            inactiveColor="bg-[#f4f6f9] text-[#17171b]"
                            icon={<SpeakerIcon />}
                        />
                        {showSpeakerMenu && (
                            <>
                                <div className="fixed inset-0 z-40" onClick={() => setShowSpeakerMenu(false)} />
                                <div className="absolute bottom-12 left-1/2 -translate-x-1/2 bg-white rounded-xl shadow-xl border border-[#e4e4e4] py-1.5 z-50 w-56">
                                    <p className="text-[11px] text-[#767676] px-4 py-1.5 font-medium">출력 장치</p>
                                    {audioOutputDevices.map((d) => {
                                        const isSelected = audioOutputId ? audioOutputId === d.deviceId : d.deviceId === "default";
                                        return (
                                            <button
                                                key={d.deviceId}
                                                type="button"
                                                onClick={() => {
                                                    setAudioOutputId(d.deviceId);
                                                    setShowSpeakerMenu(false);
                                                }}
                                                className={`w-full text-left px-3 py-2 text-sm hover:bg-[#f4f6f9] transition-colors flex items-center gap-2 cursor-pointer ${isSelected ? "text-[#0071ff] font-medium" : "text-[#17171b]"}`}
                                            >
                                                <span className="w-3 shrink-0 flex items-center justify-center">
                                                    {isSelected && (
                                                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none">
                                                            <path d="M20 6L9 17l-5-5" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
                                                        </svg>
                                                    )}
                                                </span>
                                                <span className="truncate">{d.label || (d.deviceId === "default" ? "기본 스피커" : "스피커")}</span>
                                            </button>
                                        );
                                    })}
                                </div>
                            </>
                        )}
                    </div>
                )}
                <ControlButton
                    active={notifSoundOn}
                    onClick={() => setNotifSoundOn((v) => !v)}
                    label={notifSoundOn ? "채팅 알림음 끄기" : "채팅 알림음 켜기"}
                    activeColor="bg-[#f4f6f9] text-[#17171b]"
                    inactiveColor="bg-[#fff1f0] text-[#e03131]"
                    icon={notifSoundOn ? <BellOnIcon /> : <BellOffIcon />}
                />
                <ControlButton
                    active={isSharing}
                    onClick={isSharing ? stopShare : startShare}
                    label={isSharing ? "공유 중단" : "화면 공유"}
                    activeColor="bg-[#e03131] text-white"
                    inactiveColor="bg-[#f4f6f9] text-[#17171b]"
                    icon={<ScreenShareIcon />}
                />
                <div className="w-px h-6 bg-[#e4e4e4] mx-1" />
                <button
                    type="button"
                    onClick={handleLeave}
                    className="h-10 px-4 rounded-xl bg-[#fff1f0] hover:bg-[#ffe3e2] text-[#e03131] text-sm font-medium transition-colors flex items-center gap-2 cursor-pointer"
                >
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
                        <path
                            d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1"
                            stroke="currentColor"
                            strokeWidth="1.8"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                        />
                    </svg>
                    나가기
                </button>
            </div>
        </div>
        {showStudyStats && roomId && (
            <StudyStatsModal roomId={roomId} onClose={() => setShowStudyStats(false)} />
        )}
        </>
    );
}

function VideoTile({ stream, name, sinkId }: { stream: MediaStream; name: string; sinkId: string }) {
    const videoRef = useRef<HTMLVideoElement>(null);
    const hasVideo = stream.getVideoTracks().some((t) => t.enabled);

    useEffect(() => {
        if (videoRef.current) videoRef.current.srcObject = stream;
    }, [stream]);

    useEffect(() => {
        const el = videoRef.current;
        if (!el || !sinkId) return;
        (el as HTMLVideoElement & { setSinkId?: (id: string) => Promise<void> }).setSinkId?.(sinkId).catch(() => {});
    }, [sinkId]);

    return (
        <div className="w-28 h-20 rounded-xl bg-white/10 border border-white/10 overflow-hidden backdrop-blur-sm">
            {hasVideo ? (
                <video ref={videoRef} autoPlay playsInline className="w-full h-full object-cover" />
            ) : (
                <>
                    <video ref={videoRef} autoPlay playsInline className="hidden" />
                    <div className="flex flex-col items-center justify-center h-full gap-1">
                        <div className="w-8 h-8 rounded-full bg-white/20 flex items-center justify-center">
                            <span className="text-white text-sm font-semibold">{name[0]?.toUpperCase()}</span>
                        </div>
                        <span className="text-white/50 text-[10px]">{name}</span>
                    </div>
                </>
            )}
        </div>
    );
}

function ScreenShareTile({ entry, isSelected, onClick }: { entry: import("../screenshare/useScreenShare.js").ScreenShareEntry; isSelected: boolean; onClick: () => void }) {
    const videoRef = useRef<HTMLVideoElement>(null);

    useEffect(() => {
        if (videoRef.current) videoRef.current.srcObject = entry.stream;
    }, [entry.stream]);

    return (
        <button
            type="button"
            onClick={onClick}
            className={`w-28 h-20 rounded-xl overflow-hidden border-2 transition-colors relative cursor-pointer ${isSelected ? "border-[#0071ff]" : "border-white/20 hover:border-white/40"}`}
        >
            <video ref={videoRef} autoPlay playsInline muted className="w-full h-full object-cover" />
            <div className="absolute bottom-0 inset-x-0 bg-black/50 px-1.5 py-0.5 flex items-center gap-1">
                <div className="w-1.5 h-1.5 rounded-full bg-red-400 shrink-0" />
                <span className="text-white text-[9px] truncate">{entry.presenterName}</span>
            </div>
        </button>
    );
}

function ControlButton({
    active,
    onClick,
    label,
    activeColor,
    inactiveColor,
    icon,
}: {
    active: boolean;
    onClick: () => void;
    label: string;
    activeColor: string;
    inactiveColor: string;
    icon: React.ReactNode;
}) {
    return (
        <button
            type="button"
            onClick={onClick}
            title={label}
            className={`w-10 h-10 rounded-xl flex items-center justify-center transition-colors cursor-pointer ${active ? activeColor : inactiveColor}`}
        >
            {icon}
        </button>
    );
}

function MicOnIcon() {
    return (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
            <path d="M12 1a3 3 0 00-3 3v8a3 3 0 006 0V4a3 3 0 00-3-3z" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
            <path d="M19 10v2a7 7 0 01-14 0v-2M12 19v4M8 23h8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
    );
}

function MicOffIcon() {
    return (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
            <path d="M1 1l22 22M9 9v3a3 3 0 005.12 2.12M15 9.34V4a3 3 0 00-5.94-.6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
            <path d="M17 16.95A7 7 0 015 12v-2m14 0v2a7 7 0 01-.11 1.23M12 19v4M8 23h8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
    );
}

function CamIcon() {
    return (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
            <path
                d="M15 10l4.553-2.069A1 1 0 0121 8.82v6.36a1 1 0 01-1.447.894L15 14M5 18h8a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
            />
        </svg>
    );
}

function SpeakerIcon() {
    return (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
            <path d="M11 5L6 9H2v6h4l5 4V5z" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
            <path d="M15.54 8.46a5 5 0 010 7.07M19.07 4.93a10 10 0 010 14.14" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
    );
}

function ScreenShareIcon() {
    return (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
            <rect x="2" y="3" width="20" height="14" rx="2" stroke="currentColor" strokeWidth="1.8" />
            <path d="M8 21h8M12 17v4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
    );
}

function BellOnIcon() {
    return (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
            <path d="M18 8a6 6 0 10-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.73 21a2 2 0 01-3.46 0" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
    );
}

function BellOffIcon() {
    return (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
            <path
                d="M1 1l22 22M13.73 21a2 2 0 01-3.46 0M18.63 13A17.9 17.9 0 0118 8M6.26 6.26A5.86 5.86 0 006 8c0 7-3 9-3 9h14M18 8a6 6 0 00-9.33-5"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
            />
        </svg>
    );
}
