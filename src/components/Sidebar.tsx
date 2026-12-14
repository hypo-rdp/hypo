import { useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Clock,
  Copy,
  Eye,
  Hand,
  HeadphoneOff,
  Headphones,
  KeyRound,
  Keyboard,
  Lock,
  LogOut,
  Maximize2,
  Mic,
  MicOff,
  Monitor,
  Pencil,
  Radio,
  RefreshCw,
  Settings,
  Shield,
  Sliders,
  SwitchCamera,
  UserCheck,
  Users,
  Video,
  VideoOff,
  Volume2,
  X,
  Zap,
} from 'lucide-react';
import { type HotkeyBinding, type SignalingStrategy, isTauriEnv } from '../bridge/tauri';
import { useI18n } from '../i18n/translations';
import { isLikelyMobileDevice } from '../media/webcamManager';
import { trysteroEngine } from '../net/trysteroEngine';
import { useAppStore } from '../store/useAppStore';
import { assignRoomUserColors } from '../utils/userColor';
import { WebcamFeed } from './WebcamFeed';

const MIN_SIDEBAR_WIDTH = 220;
const MAX_SIDEBAR_WIDTH = 480;
const DEFAULT_SIDEBAR_WIDTH = 268;

function getInitials(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return 'HY';
  const parts = trimmed.split(/\s+/);
  return parts.length >= 2
    ? `${parts[0]?.[0] ?? ''}${parts[1]?.[0] ?? ''}`.toUpperCase()
    : trimmed.slice(0, 2).toUpperCase();
}

function formatKeyShort(binding: HotkeyBinding): string {
  const cleanCode = binding.code.replace(/^(Key|Digit)/, '');
  return [...binding.modifiers, cleanCode].join(' + ');
}

export function Sidebar({
  isMobileDrawer = false,
  onCloseDrawer,
}: {
  isMobileDrawer?: boolean;
  onCloseDrawer?: () => void;
} = {}) {
  const {
    loaded,
    settings,
    connected,
    admissionState,
    pendingJoinRequests,
    roomId,
    activeStrategy,
    connectionRoute,
    p2pRetrying,
    lastConnectionDiag,
    selfVirtualIp,
    muted,
    deafened,
    clutch,
    speaking,
    pttActive,
    sharingScreen,
    streamViewers,
    watchingPeerId,
    rdpControllingPeerId,
    rdpControlPendingFor,
    webcamActive,
    webcamBusy,
    webcamFacingMode,
    localWebcamStream,
    videoInputs,
    hiddenSidebarWebcams,
    peers,
    joinRoom,
    retryRoomDiscovery,
    leaveRoom,
    approvePendingJoin,
    rejectPendingJoin,
    toggleMute,
    toggleDeafen,
    toggleClutch,
    toggleWebcam,
    stopWebcam,
    switchWebcamCamera,
    toggleSidebarWebcamHidden,
    setChatVideoCallOpen,
    setChatVideoSpotlightId,
    setPeerMix,
    approveWatchPeer,
    requestRdpControl,
    openTotpRemoteModal,
    setActiveTab,
    setShowSettings,
    patchSettings,
    showToast,
  } = useAppStore();
  const { t, pick } = useI18n();

  const [roomInput, setRoomInput] = useState(settings.last_room || 'hypo-lobby');
  const [passInput, setPassInput] = useState(settings.room_password || '');
  const [stratInput, setStratInput] = useState<SignalingStrategy>(settings.signaling_strategy || 'nostr');
  const [expandedPeer, setExpandedPeer] = useState<string | null>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(() => !isMobileDrawer);
  const syncedSavedFormRef = useRef(false);
  const userEditedFormRef = useRef(false);

  // Sync saved last_room / room_password / signaling_strategy once settings finish loading from disk
  useEffect(() => {
    if (loaded && !syncedSavedFormRef.current && !userEditedFormRef.current) {
      syncedSavedFormRef.current = true;
      setRoomInput(settings.last_room || 'hypo-lobby');
      setPassInput(settings.room_password || '');
      setStratInput(settings.signaling_strategy || 'nostr');
    }
  }, [loaded, settings.last_room, settings.room_password, settings.signaling_strategy]);

  const savedWidth = Math.max(
    MIN_SIDEBAR_WIDTH,
    Math.min(MAX_SIDEBAR_WIDTH, settings.ui.sidebar_width || DEFAULT_SIDEBAR_WIDTH),
  );
  const [width, setWidth] = useState<number>(savedWidth);
  const [resizing, setResizing] = useState(false);
  const prevSavedWidthRef = useRef<number>(savedWidth);
  const dragRef = useRef<{ startX: number; startW: number; latestW: number } | null>(null);

  useEffect(() => {
    if (!resizing && savedWidth !== prevSavedWidthRef.current) {
      prevSavedWidthRef.current = savedWidth;
      setWidth(savedWidth);
    }
  }, [savedWidth, resizing]);

  const isRight = settings.ui.sidebar_position === 'right';

  const handleResizeStart = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    setResizing(true);
    dragRef.current = { startX: e.clientX, startW: width, latestW: width };

    const onMove = (ev: MouseEvent) => {
      if (!dragRef.current) return;
      const dx = isRight ? dragRef.current.startX - ev.clientX : ev.clientX - dragRef.current.startX;
      const next = Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, Math.round(dragRef.current.startW + dx)));
      dragRef.current.latestW = next;
      setWidth(next);
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      const finalW = dragRef.current?.latestW ?? width;
      dragRef.current = null;
      setWidth(finalW);
      setResizing(false);
      patchSettings({ ui: { sidebar_width: finalW } }).catch(() => {});
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const handleResizeReset = () => {
    setWidth(DEFAULT_SIDEBAR_WIDTH);
    patchSettings({ ui: { sidebar_width: DEFAULT_SIDEBAR_WIDTH } }).catch(() => {});
  };

  const peerList = Object.values(peers);
  const pendingList = Object.values(pendingJoinRequests);
  const selfId = trysteroEngine.selfId;
  const roomColors = assignRoomUserColors([selfId, ...peerList.map((p) => p.id)]);
  const selfTheme = roomColors[selfId];
  const participantCount = connected && admissionState === 'admitted' ? peerList.length + 1 : 0;
  const canSwitchCamera = isLikelyMobileDevice() || videoInputs.length > 1;

  const handleCopyInvite = () => {
    const info = `${pick('Room', 'Oda')}: ${roomId}${passInput ? ` | ${pick('Password', 'Şifre')}: ${passInput}` : ''} | ${activeStrategy.toUpperCase()}`;
    navigator.clipboard.writeText(info).then(() => showToast(pick('Copied', 'Kopyalandı')));
  };

  const handleConnectSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void joinRoom(roomInput, passInput, stratInput);
  };

  const toggleVoiceInputMode = () => {
    const nextMode = settings.audio.input_mode === 'ptt' ? 'vad' : 'ptt';
    patchSettings({ audio: { input_mode: nextMode } }).catch(() => {});
  };

  const voiceModeLabel =
    settings.audio.input_mode === 'ptt'
      ? `${t('sidebar.pttHold')} · ${formatKeyShort(settings.hotkeys.ptt)}`
      : pick('Voice activity', 'Otomatik ses algılama');

  return (
    <aside
      data-testid="participants-sidebar"
      style={{ width: isMobileDrawer ? '276px' : `${width}px` }}
      className={`relative shrink-0 flex flex-col bg-[#16161f] h-full ${
        isRight ? 'border-l border-white/[0.075]' : 'border-r border-white/[0.075]'
      } ${resizing ? 'select-none' : ''}`}
    >
      {/* Top Scrollable Area: Room Connection + Participants + Pending Approvals */}
      <div className="flex-1 overflow-y-auto px-3.5 pb-4">
        <div className="hypo-panel-heading">
          <span className="flex items-center gap-2">
            <Volume2 className="w-4 h-4 text-[#9d9cb0]" />
            <span>
              {connected
                ? pick('Voice room', 'Ses odası')
                : pick('Room connection', 'Oda bağlantısı')}
            </span>
          </span>
          <span className="hypo-panel-heading__count">{participantCount}</span>
        </div>

        {/* Room Connection Form OR Active Room Banner */}
        {!connected ? (
          <form onSubmit={handleConnectSubmit} className="space-y-2.5 pt-1">
            <div className="flex flex-col items-center text-center gap-2.5 py-2">
              <div className="channel-symbol">
                <Radio className="w-6 h-6" />
              </div>
              <p className="text-xs text-[#9d9cb0] leading-relaxed max-w-[205px] m-0">
                {pick(
                  'Enter a room name and optional password to connect with your team.',
                  'Ekibinle buluşmak için oda adını ve şifreni girerek bağlan.',
                )}
              </p>
            </div>

            <div className="space-y-2">
              <input
                value={roomInput}
                onChange={(e) => {
                  userEditedFormRef.current = true;
                  setRoomInput(e.target.value);
                }}
                placeholder={t('sidebar.roomName')}
                className="hypo-input w-full h-9 text-xs"
              />
              <input
                type="password"
                value={passInput}
                onChange={(e) => {
                  userEditedFormRef.current = true;
                  setPassInput(e.target.value);
                }}
                placeholder={t('sidebar.roomPassword')}
                className="hypo-input w-full h-9 text-xs"
              />

              <div className="hypo-segmented w-full">
                {(['nostr', 'mqtt', 'torrent'] as SignalingStrategy[]).map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => {
                      userEditedFormRef.current = true;
                      setStratInput(s);
                    }}
                    className={`hypo-segmented__btn flex-1 uppercase text-[10.5px] ${
                      stratInput === s ? 'is-active' : ''
                    }`}
                  >
                    {s}
                  </button>
                ))}
              </div>

              <button type="submit" className="hypo-btn hypo-btn--outline w-full">
                <Zap className="w-3.5 h-3.5" />
                {t('sidebar.connect')}
              </button>
            </div>
          </form>
        ) : (
          <div className="space-y-3">
            {/* Active Room Pill Card */}
            <div className="p-2.5 rounded-[10px] bg-[var(--purple-dim)] border border-[var(--accent-border)] flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div
                  className={`text-[10px] font-bold flex items-center gap-1.5 tracking-wide ${
                    admissionState === 'admitted' ? 'text-[#4ad9a0]' : 'text-[#f9be5f]'
                  }`}
                >
                  {admissionState === 'admitted' ? (
                    <>
                      <span>{activeStrategy.toUpperCase()}</span>
                      {connectionRoute !== 'none' && (
                        <span
                          data-testid="connection-route-badge"
                          className={`px-1.5 py-0.2 rounded text-[9px] font-extrabold border ${
                            connectionRoute === 'lan'
                              ? 'bg-[#4ad9a0]/15 text-[#4ad9a0] border-[#4ad9a0]/35'
                              : connectionRoute === 'p2p'
                                ? 'bg-[var(--purple-dim)] text-[var(--hypo-accent-text)] border-[var(--accent-border)]'
                                : 'bg-[#f9be5f]/15 text-[#f9be5f] border-[#f9be5f]/35'
                          }`}
                          title={
                            connectionRoute === 'lan'
                              ? pick('100% direct local network (LAN) connection', 'Aynı yerel ağ (LAN) üzerinden %100 doğrudan bağlantı')
                              : connectionRoute === 'p2p'
                                ? pick('100% direct internet P2P connection (no TURN)', 'İnternet üzerinden %100 doğrudan P2P bağlantı (TURN yok)')
                                : pick('End-to-end encrypted via custom TURN relay', 'Özel TURN aktarma sunucusu üzerinden uçtan uca şifreli')
                          }
                        >
                          {connectionRoute === 'lan'
                            ? 'LAN'
                            : connectionRoute === 'p2p'
                              ? 'P2P'
                              : 'TURN'}
                        </span>
                      )}
                    </>
                  ) : admissionState === 'pending_approval' ? (
                    <>
                      <Clock className="w-3 h-3" /> {pick('WAITING APPROVAL', 'ONAY BEKLİYOR')}
                    </>
                  ) : (
                    <>
                      <Lock className="w-3 h-3" /> {pick('VERIFYING', 'DOĞRULANIYOR')}
                    </>
                  )}
                </div>
                <div className="text-sm font-bold text-[#f6f5fc] truncate">#{roomId}</div>
                <div className="text-[10.5px] text-[#9d9cb0] font-mono tabular-nums">{selfVirtualIp}</div>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={handleCopyInvite}
                  className="hypo-icon-btn"
                  title={t('sidebar.copyRoom')}
                  aria-label={t('sidebar.copyRoom')}
                >
                  <Copy className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => leaveRoom()}
                  className="hypo-icon-btn !text-[#ff8b9c] hover:!bg-[#ff5775]/20"
                  title={t('sidebar.leave')}
                  aria-label={t('sidebar.leave')}
                >
                  <LogOut className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>

            {/* Participants Header */}
            <div className="flex items-center justify-between px-0.5 pt-1">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-[#9d9cb0] flex items-center gap-1.5">
                <Users className="w-3.5 h-3.5" />
                {t('sidebar.peers')} ({participantCount})
              </span>
            </div>

            {/* Participant Cards */}
            <div className="space-y-1.5">
              {admissionState === 'admitted' && (
                <div
                  className={`px-2.5 py-2 rounded-[10px] bg-[#1d1d28] border transition ${
                    speaking ? 'border-[#4ad9a0]/75' : 'border-white/[0.075]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className={`hypo-avatar hypo-avatar--sm ${speaking && !muted ? 'is-speaking' : ''}`}
                      >
                        {getInitials(settings.nickname)}
                      </span>
                      <div className="min-w-0 flex items-center gap-1.5">
                        <span
                          className="w-2 h-2 rounded-full shrink-0"
                          style={{ backgroundColor: muted ? '#ff6d85' : selfTheme.hex }}
                        />
                        <span className="text-xs font-semibold truncate" style={{ color: selfTheme.text }}>
                          {settings.nickname}
                        </span>
                        <span className="text-[9.5px] font-semibold px-1.5 py-0.5 rounded bg-[var(--purple-dim)] text-[var(--hypo-accent-text)] shrink-0">
                          {t('sidebar.you')}
                        </span>
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {sharingScreen && (
                        <span
                          className="text-[9.5px] font-extrabold px-1.5 py-0.5 rounded bg-[#ff5775]/20 text-[#ffadb9] border border-[#ff6d85]/40 flex items-center gap-1"
                          title={pick('Broadcasting', 'Yayın yapıyorsun')}
                        >
                          <span className="w-1.5 h-1.5 rounded-full bg-[#ff6d85]" />
                          {pick('LIVE', 'CANLI')}
                        </span>
                      )}
                      {!sharingScreen && watchingPeerId && (
                        <span
                          className="text-[9.5px] font-bold px-1.5 py-0.5 rounded bg-[var(--purple-dim)] text-[var(--hypo-accent-text)] border border-[var(--accent-border)] flex items-center gap-0.5"
                          title={pick('Watching stream', 'Yayını izliyorsun')}
                        >
                          <Eye className="w-2.5 h-2.5" /> {pick('Watching', 'İzliyor')}
                        </span>
                      )}
                      {pttActive && (
                        <span className="text-[9.5px] font-bold px-1.5 py-0.5 rounded bg-[#f9be5f]/20 text-[#f9be5f]">
                          PTT
                        </span>
                      )}
                      {webcamActive && hiddenSidebarWebcams[selfId] && (
                        <button
                          type="button"
                          onClick={() => toggleSidebarWebcamHidden(selfId)}
                          data-testid="sidebar-webcam-show-self"
                          className="p-1 rounded-md bg-[#4ad9a0]/18 text-[#4ad9a0] hover:bg-[#4ad9a0]/30 border border-[#4ad9a0]/35 transition"
                          title={pick('Show camera preview', 'Kamera ekranını göster')}
                          aria-label={pick('Show camera preview', 'Kamera ekranını göster')}
                        >
                          <Video className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Self Webcam Screen — exact width of participant card box */}
                  {webcamActive && !hiddenSidebarWebcams[selfId] && (
                    <div
                      data-testid="sidebar-webcam-self"
                      className="mt-2 relative w-full aspect-video rounded-lg overflow-hidden bg-black border border-white/10 group"
                    >
                      <WebcamFeed
                        stream={localWebcamStream}
                        mirror={webcamFacingMode === 'user'}
                        compact
                        label={settings.nickname}
                      />
                      <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded bg-black/65 backdrop-blur-xs text-[9px] font-bold text-[#4ad9a0] flex items-center gap-1 pointer-events-none">
                        <span className="w-1.5 h-1.5 rounded-full bg-[#4ad9a0]" />
                        CAM
                      </span>
                      <div className="absolute top-1.5 right-1.5 flex items-center gap-1">
                        {canSwitchCamera && (
                          <button
                            type="button"
                            disabled={webcamBusy}
                            onClick={() => void switchWebcamCamera()}
                            className="p-1 rounded-md bg-black/65 hover:bg-black/85 text-[#f6f5fc] backdrop-blur-xs transition"
                            title={pick('Switch camera (Front/Rear)', 'Kamerayı Değiştir (Ön/Arka)')}
                            aria-label={pick('Switch camera', 'Kamerayı Değiştir')}
                          >
                            <SwitchCamera className="w-3 h-3" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            setChatVideoCallOpen(true);
                            setChatVideoSpotlightId(selfId);
                            setActiveTab('chat');
                            onCloseDrawer?.();
                          }}
                          className="p-1 rounded-md bg-black/65 hover:bg-black/85 text-[#f6f5fc] backdrop-blur-xs transition"
                          title={pick('Open in Chat video call', 'Sohbet görüntülü görüşmesinde büyüt')}
                          aria-label={pick('Open in Chat video call', 'Sohbet görüntülü görüşmesinde büyüt')}
                        >
                          <Maximize2 className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => toggleSidebarWebcamHidden(selfId)}
                          data-testid="sidebar-webcam-close-self"
                          className="p-1 rounded-md bg-black/65 hover:bg-black/85 text-[#f6f5fc] backdrop-blur-xs transition"
                          title={pick('Close camera preview', 'Kamera ekranını kapat')}
                          aria-label={pick('Close camera preview', 'Kamera ekranını kapat')}
                        >
                          <X className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => stopWebcam()}
                          className="p-1 rounded-md bg-[#ff5775]/80 hover:bg-[#ff5775] text-white backdrop-blur-xs transition"
                          title={pick('Turn off camera', 'Kamerayı kapat')}
                          aria-label={pick('Turn off camera', 'Kamerayı kapat')}
                        >
                          <VideoOff className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {peerList.map((peer) => {
                const pTheme = roomColors[peer.id] ?? roomColors[selfId];
                const isWatchingOurStream = streamViewers.includes(peer.id);
                const isWatchingAnyStream =
                  isWatchingOurStream ||
                  Boolean(peer.watchingPeerId) ||
                  (sharingScreen && peer.watchingPeerId === trysteroEngine.selfId);
                const isRdpActive = rdpControllingPeerId === peer.id;
                const isRdpPending = rdpControlPendingFor === peer.id;
                const isOpen = expandedPeer === peer.id;

                return (
                  <div
                    key={peer.id}
                    className={`px-2.5 py-2 rounded-[10px] bg-[#1d1d28] border transition ${
                      peer.speaking
                        ? 'border-[#4ad9a0]/75'
                        : isOpen
                          ? 'border-[var(--accent-border)]'
                          : isWatchingAnyStream
                            ? 'border-[var(--accent-border)]'
                            : 'border-white/[0.075] hover:border-white/15'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className={`hypo-avatar hypo-avatar--sm ${peer.speaking && !peer.muted ? 'is-speaking' : ''}`}
                        >
                          {getInitials(peer.nickname)}
                        </span>
                        <div className="min-w-0">
                          <div
                            className="text-xs font-medium truncate flex items-center gap-1"
                            style={{ color: pTheme.text }}
                          >
                            <span
                              className="w-1.5 h-1.5 rounded-full shrink-0"
                              style={{ backgroundColor: peer.muted ? '#ff6d85' : pTheme.hex }}
                            />
                            <span className="truncate">{peer.nickname}</span>
                            {peer.sharingScreen && (
                              <span
                                className="text-[9px] font-extrabold px-1 py-0.2 rounded bg-[#ff5775]/20 text-[#ffadb9] border border-[#ff6d85]/40 shrink-0"
                                title={pick('Live screen share', 'Yayın yapıyor')}
                              >
                                {pick('LIVE', 'CANLI')}
                              </span>
                            )}
                            {isWatchingAnyStream && (
                              <span
                                data-testid={`peer-watching-${peer.id}`}
                                className="inline-flex items-center gap-0.5 text-[9px] font-bold px-1.5 py-0.2 rounded-full bg-[var(--purple-dim)] text-[var(--hypo-accent-text)] border border-[var(--accent-border)] shrink-0"
                                title={pick('Watching stream', 'Yayını izliyor')}
                              >
                                <Eye className="w-2.5 h-2.5" />
                                {pick('Watching', 'İzliyor')}
                              </span>
                            )}
                          </div>
                        </div>
                      </div>

                      {/* Right-of-Name Quick Actions: RDP, 2FA, Watch Stream, Audio Mixer */}
                      <div className="flex items-center gap-0.5 shrink-0">
                        <button
                          type="button"
                          disabled={isRdpActive || isRdpPending}
                          onClick={() => {
                            void requestRdpControl(peer.id);
                            setActiveTab('stage');
                            onCloseDrawer?.();
                          }}
                          aria-label={`${t('sidebar.requestRdp')} — ${peer.nickname}`}
                          className={`p-1 rounded-md transition disabled:opacity-70 ${
                            isRdpActive
                              ? 'bg-[#4ad9a0]/20 text-[#4ad9a0] border border-[#4ad9a0]/40'
                              : isRdpPending
                                ? 'bg-[#f9be5f]/20 text-[#f9be5f] border border-[#f9be5f]/40'
                                : 'text-[#b09aff]/85 hover:bg-[var(--purple-dim)] hover:text-[#c7b4ff]'
                          }`}
                          title={
                            isRdpActive
                              ? pick('RDP Active', 'RDP Aktif')
                              : isRdpPending
                                ? pick('Waiting for RDP Approval...', 'RDP Onayı Bekleniyor...')
                                : t('sidebar.requestRdp')
                          }
                        >
                          <Hand className="w-3.5 h-3.5" />
                        </button>

                        {peer.totpEnabled && !isRdpActive && (
                          <button
                            type="button"
                            onClick={() => {
                              openTotpRemoteModal(peer.id, 'rdp');
                              onCloseDrawer?.();
                            }}
                            aria-label={`${t('sidebar.totpAccess')} — ${peer.nickname}`}
                            className="p-1 rounded-md text-[#4ad9a0] hover:bg-[#4ad9a0]/15 transition"
                            title={t('sidebar.totpAccess')}
                          >
                            <KeyRound className="w-3.5 h-3.5" />
                          </button>
                        )}

                        {peer.sharingScreen && (
                          <button
                            type="button"
                            onClick={() => {
                              approveWatchPeer(peer.id);
                              setActiveTab('stage');
                              onCloseDrawer?.();
                            }}
                            aria-label={`${t('sidebar.watch')} — ${peer.nickname}`}
                            className={`p-1 rounded-md transition ${
                              watchingPeerId === peer.id
                                ? 'bg-[var(--purple-dim)] text-[#f6f5fc] border border-[var(--accent-border)]'
                                : 'bg-[var(--purple-dim)] text-[var(--accent)] hover:bg-[var(--accent)]/25'
                            }`}
                            title={t('sidebar.watch')}
                          >
                            <Monitor className="w-3.5 h-3.5" />
                          </button>
                        )}

                        {(peer.sharingWebcam || peer.webcamStream) && hiddenSidebarWebcams[peer.id] && (
                          <button
                            type="button"
                            onClick={() => toggleSidebarWebcamHidden(peer.id)}
                            data-testid={`sidebar-webcam-show-${peer.id}`}
                            className="p-1 rounded-md bg-[#4ad9a0]/18 text-[#4ad9a0] hover:bg-[#4ad9a0]/30 border border-[#4ad9a0]/35 transition"
                            title={pick('Show camera', 'Kamerayı Göster')}
                            aria-label={`${pick('Show camera', 'Kamerayı Göster')} — ${peer.nickname}`}
                          >
                            <Video className="w-3.5 h-3.5" />
                          </button>
                        )}

                        <button
                          type="button"
                          onClick={() => setExpandedPeer(isOpen ? null : peer.id)}
                          className={`p-1 rounded-md transition ${
                            isOpen
                              ? 'bg-[#282835] text-[var(--accent)]'
                              : 'text-[#9d9cb0] hover:bg-[#282835] hover:text-[#f6f5fc]'
                          }`}
                          title={pick('Audio & stereo balance', 'Ses ve stereo dengesi')}
                        >
                          <Sliders className="w-3 h-3" />
                        </button>
                      </div>
                    </div>

                    {/* Remote Peer Webcam Screen — exact width of participant card box */}
                    {(peer.sharingWebcam || peer.webcamStream) && !hiddenSidebarWebcams[peer.id] && (
                      <div
                        data-testid={`sidebar-webcam-${peer.id}`}
                        className="mt-2 relative w-full aspect-video rounded-lg overflow-hidden bg-black border border-white/10 group"
                      >
                        <WebcamFeed
                          stream={peer.webcamStream}
                          compact
                          label={peer.nickname}
                        />
                        <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded bg-black/65 backdrop-blur-xs text-[9px] font-bold text-[#4ad9a0] flex items-center gap-1 pointer-events-none">
                          <span className="w-1.5 h-1.5 rounded-full bg-[#4ad9a0]" />
                          CAM
                        </span>
                        <div className="absolute top-1.5 right-1.5 flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => {
                              setChatVideoCallOpen(true);
                              setChatVideoSpotlightId(peer.id);
                              setActiveTab('chat');
                              onCloseDrawer?.();
                            }}
                            className="p-1 rounded-md bg-black/65 hover:bg-black/85 text-[#f6f5fc] backdrop-blur-xs transition"
                            title={pick('Open in Chat video call', 'Sohbet görüntülü görüşmesinde büyüt')}
                            aria-label={`${pick('Enlarge camera', 'Kamerayı büyüt')} — ${peer.nickname}`}
                          >
                            <Maximize2 className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => toggleSidebarWebcamHidden(peer.id)}
                            data-testid={`sidebar-webcam-close-${peer.id}`}
                            className="p-1 rounded-md bg-black/65 hover:bg-black/85 text-[#f6f5fc] backdrop-blur-xs transition"
                            title={pick('Close camera preview', 'Kamera ekranını kapat')}
                            aria-label={`${pick('Close camera preview', 'Kamera ekranını kapat')} — ${peer.nickname}`}
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </div>
                      </div>
                    )}

                    {isOpen && (
                      <div className="mt-2.5 p-2.5 rounded-lg bg-[#101016] border border-[var(--accent-border)] space-y-2 text-[11px]">
                        <label className="block">
                          <div className="flex justify-between text-[#c2c1d1] mb-1">
                            <span className="flex items-center gap-1">
                              <Volume2 className="w-3 h-3 text-[var(--accent)]" /> {pick('Volume', 'Ses Seviyesi')}
                            </span>
                            <span className="font-semibold tabular-nums">%{Math.round(peer.volume * 100)}</span>
                          </div>
                          <input
                            type="range"
                            min={0}
                            max={2}
                            step={0.05}
                            value={peer.volume}
                            onChange={(e) => setPeerMix(peer.id, parseFloat(e.target.value), peer.pan)}
                            className="w-full accent-[#956cfa]"
                          />
                        </label>
                        <label className="block">
                          <div className="flex justify-between text-[#c2c1d1] mb-1">
                            <span>{pick('Stereo Balance', 'Stereo Dengesi')}</span>
                            <span className="font-semibold tabular-nums">
                              {peer.pan === 0
                                ? pick('Center', 'Merkez')
                                : peer.pan < 0
                                  ? `${pick('L', 'Sol')} %${Math.round(-peer.pan * 100)}`
                                  : `${pick('R', 'Sağ')} %${Math.round(peer.pan * 100)}`}
                            </span>
                          </div>
                          <input
                            type="range"
                            min={-1}
                            max={1}
                            step={0.05}
                            value={peer.pan}
                            onChange={(e) => setPeerMix(peer.id, peer.volume, parseFloat(e.target.value))}
                            className="w-full accent-[#b09aff]"
                          />
                        </label>
                      </div>
                    )}
                  </div>
                );
              })}

              {/* Pending Room Join Approvals — Directly below Participants */}
              {admissionState === 'admitted' && pendingList.length > 0 && (
                <div className="pt-2.5 mt-2 border-t border-[#f9be5f]/25 space-y-1.5">
                  <div className="px-0.5">
                    <span className="text-[10.5px] font-bold uppercase tracking-wider text-[#f9be5f] flex items-center gap-1.5">
                      <UserCheck className="w-3.5 h-3.5" />
                      {t('sidebar.pendingApproval')} ({pendingList.length})
                    </span>
                  </div>

                  {pendingList.map((req) => (
                    <div
                      key={req.peerId}
                      className="p-2 rounded-[10px] bg-[#f9be5f]/10 border border-[#f9be5f]/35 flex items-center justify-between gap-2"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <div
                          className="w-2 h-2 rounded-full shrink-0"
                          style={{ backgroundColor: req.userColor || '#f9be5f' }}
                        />
                        <span className="text-xs font-semibold text-[#f6f5fc] truncate">{req.nickname}</span>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => approvePendingJoin(req.peerId)}
                          className="py-1 px-2 rounded-lg bg-[#4ad9a0] hover:bg-[#6ee7b7] text-[#0c1210] font-bold text-[10.5px] flex items-center gap-0.5"
                        >
                          <Check className="w-3 h-3" /> {t('incoming.approve')}
                        </button>
                        <button
                          type="button"
                          onClick={() => rejectPendingJoin(req.peerId)}
                          className="p-1 rounded-lg bg-[#ff5775]/20 hover:bg-[#ff5775]/35 text-[#ffadb9]"
                          title={t('incoming.deny')}
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {admissionState === 'admitted' && peerList.length === 0 && pendingList.length === 0 && (
                <div className="px-2 py-4 space-y-2.5 text-center">
                  <div className="text-xs text-[#9d9cb0]">
                    {pick('No other participants yet', 'Odada başka katılımcı yok')}
                  </div>
                  <button
                    type="button"
                    disabled={p2pRetrying}
                    onClick={() => retryRoomDiscovery(false)}
                    className="hypo-btn hypo-btn--sm mx-auto"
                  >
                    <RefreshCw className={`w-3 h-3 ${p2pRetrying ? 'animate-spin text-[var(--accent)]' : ''}`} />
                    {p2pRetrying ? pick('Scanning P2P...', 'P2P Aranıyor...') : t('sidebar.retryP2p')}
                  </button>
                  {lastConnectionDiag && (
                    <div
                      data-testid="p2p-diag-banner"
                      className="p-2.5 rounded-xl bg-[#f9be5f]/10 border border-[#f9be5f]/35 text-[10.5px] text-[#fde68a] text-left leading-relaxed space-y-1.5"
                    >
                      <div>{lastConnectionDiag}</div>
                      {lastConnectionDiag.includes('TURN') && (
                        <button
                          type="button"
                          onClick={() => setShowSettings(true, 'network')}
                          className="text-[10.5px] font-bold text-[var(--accent)] hover:underline"
                        >
                          {pick('Settings → Add Custom TURN', 'Ayarlar → Özel TURN Ekle')}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Collapsible Shortcuts List (Desktop) */}
      {isTauriEnv() && (
        <section className="border-t border-white/[0.075] mx-3.5">
          <div className="hypo-panel-heading min-h-[42px]">
            <button
              type="button"
              onClick={() => setShortcutsOpen((v) => !v)}
              aria-expanded={shortcutsOpen}
              className="flex items-center gap-2 text-[#ecebf5] hover:text-[var(--accent)] transition text-[13px] font-semibold"
            >
              <Keyboard className="w-4 h-4 text-[#9d9cb0]" />
              <span>{t('settings.tabHotkeys')}</span>
              <ChevronDown
                className={`w-3.5 h-3.5 text-[#9d9cb0] transition-transform ${shortcutsOpen ? 'rotate-180' : ''}`}
              />
            </button>
            <button
              type="button"
              onClick={() => setShowSettings(true, 'hotkeys')}
              className="hypo-icon-btn w-7 h-7"
              title={pick('Edit shortcuts', 'Kısayolları düzenle')}
              aria-label={pick('Edit shortcuts', 'Kısayolları düzenle')}
            >
              <Pencil className="w-3.5 h-3.5" />
            </button>
          </div>

          {shortcutsOpen && (
            <div className="pb-3 space-y-1">
              {(
                [
                  ['ptt', t('sidebar.pttHold'), Mic],
                  ['toggle_mute', pick('Microphone', 'Mikrofon'), MicOff],
                  ['toggle_clutch', t('sidebar.clutch'), Shield],
                  ['toggle_overlay', pick('In-game overlay', 'Oyun içi panel'), Radio],
                ] as const
              ).map(([key, label, Icon]) => (
                <div key={key} className="flex items-center gap-2 h-7 text-xs text-[#c2c1d1]">
                  <Icon className="w-3.5 h-3.5 text-[#9d9cb0] shrink-0" />
                  <span className="truncate">{label}</span>
                  <kbd className="hypo-kbd ml-auto shrink-0">{formatKeyShort(settings.hotkeys[key])}</kbd>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Bottom Voice Control Dock (HYPO Profile + 4-Button Dock) */}
      <div className="px-3.5 py-3.5 bg-[#191923] border-t border-white/[0.075]">
        <div className="flex items-center gap-2.5">
          <div className={`hypo-avatar ${speaking && !muted && !deafened ? 'is-speaking' : ''}`}>
            {getInitials(settings.nickname)}
            <span
              className={`hypo-avatar__dot ${
                connected
                  ? admissionState === 'admitted'
                    ? 'hypo-avatar__dot--connected'
                    : 'hypo-avatar__dot--pending'
                  : ''
              }`}
              aria-hidden="true"
            />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-[13.5px] font-semibold text-[#f6f5fc] truncate" title={settings.nickname}>
              {settings.nickname || pick('User', 'Kullanıcı')}
            </div>
            <button
              type="button"
              onClick={toggleVoiceInputMode}
              className="block max-w-full text-left text-[11.5px] text-[#9d9cb0] hover:text-[var(--accent)] transition truncate"
              title={
                settings.audio.input_mode === 'ptt'
                  ? pick('Switch to voice activity', 'Otomatik ses algılamaya geç')
                  : pick('Switch to push-to-talk', 'Bas konuş moduna geç')
              }
            >
              {voiceModeLabel}
            </button>
          </div>
        </div>

        <div className="mt-3 grid grid-cols-5 gap-1.5">
          <button
            type="button"
            onClick={toggleMute}
            aria-pressed={muted}
            title={muted ? t('sidebar.unmute') : t('sidebar.mute')}
            aria-label={muted ? t('sidebar.unmute') : t('sidebar.mute')}
            className={`hypo-dock-btn ${muted ? 'is-danger' : ''}`}
          >
            {muted ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
          </button>

          <button
            type="button"
            onClick={() => void toggleWebcam()}
            disabled={webcamBusy}
            aria-pressed={webcamActive}
            data-testid="sidebar-webcam-toggle"
            title={
              webcamActive
                ? pick('Turn off camera', 'Kamerayı Kapat')
                : pick('Start video call (Webcam)', 'Görüntülü Görüşme (Kamera Aç)')
            }
            aria-label={
              webcamActive
                ? pick('Turn off camera', 'Kamerayı Kapat')
                : pick('Start video call (Webcam)', 'Görüntülü Görüşme (Kamera Aç)')
            }
            className={`hypo-dock-btn ${webcamActive ? 'is-video-active' : ''}`}
          >
            {webcamActive ? <Video className="w-4 h-4" /> : <VideoOff className="w-4 h-4" />}
          </button>

          <button
            type="button"
            onClick={toggleDeafen}
            aria-pressed={deafened}
            title={deafened ? t('sidebar.undeafen') : t('sidebar.deafen')}
            aria-label={deafened ? t('sidebar.undeafen') : t('sidebar.deafen')}
            className={`hypo-dock-btn ${deafened ? 'is-danger' : ''}`}
          >
            {deafened ? <HeadphoneOff className="w-4 h-4" /> : <Headphones className="w-4 h-4" />}
          </button>

          <button
            type="button"
            onClick={toggleClutch}
            aria-pressed={clutch}
            title={t('sidebar.clutch')}
            aria-label={t('sidebar.clutch')}
            className={`hypo-dock-btn ${clutch ? 'is-clutch' : ''}`}
          >
            <Shield className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={() => {
              setShowSettings(true, 'audio');
              onCloseDrawer?.();
            }}
            title={t('settings.tabAudio')}
            aria-label={t('settings.tabAudio')}
            className="hypo-dock-btn"
          >
            <Settings className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Resizable Drag Handle (Desktop only) */}
      {!isMobileDrawer && (
        <div
          data-testid="sidebar-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize sidebar"
          onMouseDown={handleResizeStart}
          onDoubleClick={handleResizeReset}
          title={pick('Drag to resize (double-click to reset)', 'Genişletmek / daraltmak için sürükleyin (çift tıkla sıfırla)')}
          className={`absolute top-0 bottom-0 w-1.5 z-20 cursor-col-resize transition-colors ${
            isRight ? '-left-0.5' : '-right-0.5'
          } ${resizing ? 'bg-[var(--accent)]/70' : 'hover:bg-[var(--accent)]/40 bg-transparent'}`}
        />
      )}
    </aside>
  );
}
