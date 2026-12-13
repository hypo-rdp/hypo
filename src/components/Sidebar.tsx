import { useEffect, useRef, useState } from 'react';
import {
  Check,
  Clock,
  Copy,
  Eye,
  Hand,
  HeadphoneOff,
  Headphones,
  KeyRound,
  Lock,
  LogOut,
  Mic,
  MicOff,
  Monitor,
  PlugZap,
  RefreshCw,
  Shield,
  Sliders,
  UserCheck,
  Users,
  Volume2,
  X,
} from 'lucide-react';
import type { SignalingStrategy } from '../bridge/tauri';
import { useI18n } from '../i18n/translations';
import { trysteroEngine } from '../net/trysteroEngine';
import { useAppStore } from '../store/useAppStore';
import { assignRoomUserColors } from '../utils/userColor';

const MIN_SIDEBAR_WIDTH = 200;
const MAX_SIDEBAR_WIDTH = 480;
const DEFAULT_SIDEBAR_WIDTH = 256;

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
    peers,
    joinRoom,
    retryRoomDiscovery,
    leaveRoom,
    approvePendingJoin,
    rejectPendingJoin,
    toggleMute,
    toggleDeafen,
    toggleClutch,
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

  const handleCopyInvite = () => {
    const info = `${pick('Room', 'Oda')}: ${roomId}${passInput ? ` | ${pick('Password', 'Şifre')}: ${passInput}` : ''} | ${activeStrategy.toUpperCase()}`;
    navigator.clipboard.writeText(info).then(() => showToast(pick('Copied', 'Kopyalandı')));
  };

  return (
    <aside
      data-testid="participants-sidebar"
      style={{ width: isMobileDrawer ? '272px' : `${width}px` }}
      className={`relative shrink-0 flex flex-col bg-[#0D111C] h-full ${
        isRight ? 'border-l border-white/8' : 'border-r border-white/8'
      } ${resizing ? 'select-none' : ''}`}
    >
      {/* Connection Card */}
      <div className="p-3 border-b border-white/8">
        {!connected ? (
          <div className="space-y-2">
            <input
              value={roomInput}
              onChange={(e) => {
                userEditedFormRef.current = true;
                setRoomInput(e.target.value);
              }}
              placeholder={t('sidebar.roomName')}
              className="w-full px-3 py-2 text-xs rounded-lg bg-[#090B12] border border-white/10 focus:border-cyan-400/60 focus:outline-none text-white placeholder-slate-500"
            />
            <input
              type="password"
              value={passInput}
              onChange={(e) => {
                userEditedFormRef.current = true;
                setPassInput(e.target.value);
              }}
              placeholder={t('sidebar.roomPassword')}
              className="w-full px-3 py-2 text-xs rounded-lg bg-[#090B12] border border-white/10 focus:border-cyan-400/60 focus:outline-none text-white placeholder-slate-500"
            />

            <div className="flex items-center gap-1">
              {(['nostr', 'mqtt', 'torrent'] as SignalingStrategy[]).map((s) => (
                <button
                  key={s}
                  onClick={() => {
                    userEditedFormRef.current = true;
                    setStratInput(s);
                  }}
                  className={`flex-1 py-1 rounded-md text-[10px] font-bold uppercase transition cursor-pointer ${
                    stratInput === s
                      ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/50'
                      : 'bg-white/5 text-slate-400 border border-transparent hover:bg-white/10'
                  }`}
                >
                  {s}
                </button>
              ))}
            </div>

            <button
              onClick={() => {
                void joinRoom(roomInput, passInput, stratInput);
              }}
              className="w-full py-2 rounded-lg bg-gradient-to-r from-cyan-400 to-violet-500 text-slate-950 font-bold text-xs flex items-center justify-center gap-1.5 hover:brightness-110 transition cursor-pointer"
            >
              <PlugZap className="w-3.5 h-3.5" />
              {t('sidebar.connect')}
            </button>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div
                className={`text-[10px] font-bold flex items-center gap-1 ${
                  admissionState === 'admitted' ? 'text-emerald-400' : 'text-amber-300'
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
                            ? 'bg-emerald-500/15 text-emerald-300 border-emerald-400/35'
                            : connectionRoute === 'p2p'
                              ? 'bg-cyan-500/15 text-cyan-300 border-cyan-400/35'
                              : 'bg-amber-500/15 text-amber-300 border-amber-400/35'
                        }`}
                        title={
                          connectionRoute === 'lan'
                            ? 'Aynı yerel ağ (LAN) üzerinden %100 doğrudan bağlantı'
                            : connectionRoute === 'p2p'
                              ? 'İnternet üzerinden %100 doğrudan P2P bağlantı (TURN yok)'
                              : 'Özel TURN aktarma sunucusu üzerinden uçtan uca şifreli'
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
              <div className="text-sm font-bold text-white truncate">#{roomId}</div>
              <div className="text-[10px] text-slate-500 font-mono">{selfVirtualIp}</div>
            </div>
            <div className="flex gap-1 shrink-0">
              <button
                onClick={handleCopyInvite}
                className="p-1.5 rounded-lg bg-white/5 hover:bg-cyan-500/20 text-slate-300 hover:text-cyan-300 transition cursor-pointer"
                title={t('sidebar.copyRoom')}
              >
                <Copy className="w-3.5 h-3.5" />
              </button>
              <button
                onClick={() => leaveRoom()}
                className="p-1.5 rounded-lg bg-red-500/15 hover:bg-red-500/30 text-red-300 transition cursor-pointer"
                title={t('sidebar.leave')}
              >
                <LogOut className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Peers List + Pending Approvals Below Participants */}
      <div className="flex-1 overflow-y-auto p-2.5 space-y-1.5">
        <div className="flex items-center justify-between px-1 pb-0.5">
          <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
            <Users className="w-3 h-3" />
            {t('sidebar.peers')} ({connected && admissionState === 'admitted' ? peerList.length + 1 : 0})
          </span>
        </div>

        {connected && admissionState === 'admitted' && (
          <div
            className={`px-2.5 py-2 rounded-xl bg-[#141928] border transition ${
              speaking ? 'border-emerald-400/70' : 'border-white/5'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <div
                  className="w-2 h-2 rounded-full shrink-0"
                  style={{ backgroundColor: muted ? '#EF4444' : selfTheme.hex }}
                />
                <span className="text-xs font-semibold truncate" style={{ color: selfTheme.text }}>
                  {settings.nickname}
                </span>
                <span className="text-[9px] px-1.5 py-0.5 rounded bg-cyan-500/15 text-cyan-300 shrink-0">
                  {t('sidebar.you')}
                </span>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                {sharingScreen && (
                  <span
                    className="text-[9px] font-extrabold px-1.5 py-0.5 rounded bg-red-500/20 text-red-300 border border-red-400/40 flex items-center gap-1"
                    title={pick('Broadcasting', 'Yayın yapıyorsun')}
                  >
                    <span className="w-1.5 h-1.5 rounded-full bg-red-400 shadow-[0_0_6px_rgba(248,113,113,0.9)]" />
                    {pick('LIVE', 'CANLI')}
                  </span>
                )}
                {!sharingScreen && watchingPeerId && (
                  <span
                    className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-cyan-500/20 text-cyan-300 border border-cyan-400/40 flex items-center gap-0.5"
                    title={pick('Watching stream', 'Yayını izliyorsun')}
                  >
                    <Eye className="w-2.5 h-2.5" /> {pick('Watching', 'İzliyor')}
                  </span>
                )}
                {pttActive && (
                  <span className="text-[9px] font-bold px-1 py-0.5 rounded bg-amber-500/20 text-amber-300">
                    PTT
                  </span>
                )}
              </div>
            </div>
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

          return (
            <div
              key={peer.id}
              className={`px-2.5 py-2 rounded-xl bg-[#141928] border transition ${
                peer.speaking
                  ? 'border-cyan-400/70'
                  : isWatchingAnyStream
                    ? 'border-cyan-500/35'
                    : 'border-white/5'
              }`}
            >
              <div className="flex items-center justify-between gap-1.5">
                <div className="flex items-center gap-2 min-w-0">
                  <div
                    className={`w-2 h-2 rounded-full shrink-0 ${peer.speaking ? 'ring-2 ring-cyan-400/60' : ''}`}
                    style={{ backgroundColor: peer.muted ? '#EF4444' : pTheme.hex }}
                  />
                  <div className="min-w-0">
                    <div className="text-xs font-medium truncate flex items-center gap-1" style={{ color: pTheme.text }}>
                      <span className="truncate">{peer.nickname}</span>
                      {peer.sharingScreen && (
                        <span
                          className="text-[9px] font-extrabold px-1 py-0.2 rounded bg-red-500/20 text-red-300 border border-red-400/40 shrink-0"
                          title={pick('Live screen share', 'Yayın yapıyor')}
                        >
                          {pick('LIVE', 'CANLI')}
                        </span>
                      )}
                      {isWatchingAnyStream && (
                        <span
                          data-testid={`peer-watching-${peer.id}`}
                          className="inline-flex items-center gap-0.5 text-[9px] font-bold px-1.5 py-0.2 rounded-full bg-cyan-500/20 text-cyan-300 border border-cyan-400/40 shrink-0"
                          title={pick('Watching stream', 'Yayını izliyor')}
                        >
                          <Eye className="w-2.5 h-2.5" />
                          {pick('Watching', 'İzliyor')}
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                {/* Right-of-Name Quick Actions: RDP Icon, 2FA Icon, Watch Stream Icon, Audio Mixer */}
                <div className="flex items-center gap-0.5 shrink-0">
                  <button
                    disabled={isRdpActive || isRdpPending}
                    onClick={() => {
                      void requestRdpControl(peer.id);
                      setActiveTab('stage');
                      onCloseDrawer?.();
                    }}
                    aria-label={`${t('sidebar.requestRdp')} — ${peer.nickname}`}
                    className={`p-1 rounded transition cursor-pointer disabled:opacity-70 ${
                      isRdpActive
                        ? 'bg-emerald-500/25 text-emerald-300 border border-emerald-400/40'
                        : isRdpPending
                          ? 'bg-amber-500/20 text-amber-300 border border-amber-400/40'
                          : 'text-cyan-300/80 hover:bg-cyan-500/20 hover:text-cyan-200'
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
                      onClick={() => {
                        openTotpRemoteModal(peer.id, 'rdp');
                        onCloseDrawer?.();
                      }}
                      aria-label={`${t('sidebar.totpAccess')} — ${peer.nickname}`}
                      className="p-1 rounded text-emerald-400 hover:bg-emerald-500/20 transition cursor-pointer"
                      title={t('sidebar.totpAccess')}
                    >
                      <KeyRound className="w-3.5 h-3.5" />
                    </button>
                  )}

                  {peer.sharingScreen && (
                    <button
                      onClick={() => {
                        approveWatchPeer(peer.id);
                        setActiveTab('stage');
                        onCloseDrawer?.();
                      }}
                      aria-label={`${t('sidebar.watch')} — ${peer.nickname}`}
                      className={`p-1 rounded transition cursor-pointer ${
                        watchingPeerId === peer.id
                          ? 'bg-cyan-500/35 text-cyan-100 border border-cyan-400/50'
                          : 'bg-cyan-500/15 text-cyan-300 hover:bg-cyan-500/30'
                      }`}
                      title={t('sidebar.watch')}
                    >
                      <Monitor className="w-3.5 h-3.5" />
                    </button>
                  )}

                  <button
                    onClick={() => setExpandedPeer(expandedPeer === peer.id ? null : peer.id)}
                    className="p-1 rounded hover:bg-white/10 text-slate-400 hover:text-white cursor-pointer"
                    title={pick('Audio', 'Ses')}
                  >
                    <Sliders className="w-3 h-3" />
                  </button>
                </div>
              </div>

              {expandedPeer === peer.id && (
                <div className="mt-2 pt-2 border-t border-white/10 space-y-2 text-[11px]">
                  <label className="block">
                    <div className="flex justify-between text-slate-400 mb-0.5">
                      <span className="flex items-center gap-1">
                        <Volume2 className="w-3 h-3" /> Ses
                      </span>
                      <span>%{Math.round(peer.volume * 100)}</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={2}
                      step={0.05}
                      value={peer.volume}
                      onChange={(e) => setPeerMix(peer.id, parseFloat(e.target.value), peer.pan)}
                      className="w-full accent-cyan-400"
                    />
                  </label>
                  <label className="block">
                    <div className="flex justify-between text-slate-400 mb-0.5">
                      <span>Stereo</span>
                      <span>
                        {peer.pan === 0
                          ? 'C'
                          : peer.pan < 0
                            ? `L${Math.round(-peer.pan * 100)}`
                            : `R${Math.round(peer.pan * 100)}`}
                      </span>
                    </div>
                    <input
                      type="range"
                      min={-1}
                      max={1}
                      step={0.05}
                      value={peer.pan}
                      onChange={(e) => setPeerMix(peer.id, peer.volume, parseFloat(e.target.value))}
                      className="w-full accent-violet-400"
                    />
                  </label>
                </div>
              )}
            </div>
          );
        })}

        {/* Pending Room Join Approvals — Listed directly below Participants */}
        {connected && admissionState === 'admitted' && pendingList.length > 0 && (
          <div className="pt-2.5 mt-2 border-t border-amber-400/25 space-y-1.5">
            <div className="px-1">
              <span className="text-[10px] font-bold uppercase tracking-wider text-amber-300 flex items-center gap-1.5">
                <UserCheck className="w-3 h-3" />
                {t('sidebar.pendingApproval')} ({pendingList.length})
              </span>
            </div>

            {pendingList.map((req) => (
              <div
                key={req.peerId}
                className="p-2 rounded-xl bg-amber-500/10 border border-amber-400/40 flex items-center justify-between gap-2"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <div
                    className="w-2 h-2 rounded-full shrink-0 shadow-[0_0_6px_rgba(245,158,11,0.85)]"
                    style={{ backgroundColor: req.userColor || '#F59E0B' }}
                  />
                  <span className="text-xs font-bold text-white truncate">{req.nickname}</span>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    onClick={() => approvePendingJoin(req.peerId)}
                    className="py-1 px-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-extrabold text-[10px] flex items-center gap-0.5 cursor-pointer"
                  >
                    <Check className="w-3 h-3" /> {t('incoming.approve')}
                  </button>
                  <button
                    onClick={() => rejectPendingJoin(req.peerId)}
                    className="p-1 rounded-lg bg-red-500/20 hover:bg-red-500/35 text-red-200 cursor-pointer"
                    title={t('incoming.deny')}
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {connected && admissionState === 'admitted' && peerList.length === 0 && pendingList.length === 0 && (
          <div className="px-2 py-4 space-y-2.5 text-center">
            <div className="text-[11px] text-slate-500">{pick('No other participants yet', 'Başka katılımcı yok')}</div>
            <button
              type="button"
              disabled={p2pRetrying}
              onClick={() => retryRoomDiscovery(false)}
              className="mx-auto px-2.5 py-1 rounded-lg bg-white/5 hover:bg-cyan-500/15 border border-white/10 hover:border-cyan-400/40 text-[10px] font-semibold text-slate-300 hover:text-cyan-200 inline-flex items-center gap-1.5 transition cursor-pointer disabled:opacity-60"
            >
              <RefreshCw className={`w-3 h-3 ${p2pRetrying ? 'animate-spin text-cyan-300' : ''}`} />
              {p2pRetrying ? pick('Scanning P2P...', 'P2P Aranıyor...') : t('sidebar.retryP2p')}
            </button>
            {lastConnectionDiag && (
              <div
                data-testid="p2p-diag-banner"
                className="p-2 rounded-xl bg-amber-500/10 border border-amber-400/30 text-[10px] text-amber-200/90 text-left leading-relaxed space-y-1.5"
              >
                <div>{lastConnectionDiag}</div>
                {lastConnectionDiag.includes('TURN') && (
                  <button
                    type="button"
                    onClick={() => setShowSettings(true, 'network')}
                    className="text-[10px] font-bold text-cyan-300 hover:text-cyan-200 underline cursor-pointer"
                  >
                    {pick('Settings → Add Custom TURN', 'Ayarlar → Özel TURN Ekle')}
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Voice Control Dock */}
      <div className="p-2.5 border-t border-white/8 bg-[#0A0D16]">
        <div className="grid grid-cols-3 gap-1.5">
          <button
            onClick={toggleMute}
            className={`py-2 rounded-xl flex flex-col items-center gap-1 text-[10px] font-semibold transition cursor-pointer ${
              muted
                ? 'bg-red-500/20 text-red-300 border border-red-500/40'
                : 'bg-white/5 text-slate-200 hover:bg-white/10 border border-white/5'
            }`}
          >
            {muted ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4 text-emerald-400" />}
            {muted ? t('sidebar.mute') : pick('Mic', 'Mikrofon')}
          </button>

          <button
            onClick={toggleDeafen}
            className={`py-2 rounded-xl flex flex-col items-center gap-1 text-[10px] font-semibold transition cursor-pointer ${
              deafened
                ? 'bg-red-500/20 text-red-300 border border-red-500/40'
                : 'bg-white/5 text-slate-200 hover:bg-white/10 border border-white/5'
            }`}
          >
            {deafened ? <HeadphoneOff className="w-4 h-4" /> : <Headphones className="w-4 h-4 text-cyan-400" />}
            {deafened ? t('sidebar.deafen') : pick('Audio', 'Kulaklık')}
          </button>

          <button
            onClick={toggleClutch}
            className={`py-2 rounded-xl flex flex-col items-center gap-1 text-[10px] font-semibold transition cursor-pointer ${
              clutch
                ? 'bg-amber-500/20 text-amber-300 border border-amber-500/50'
                : 'bg-white/5 text-slate-200 hover:bg-white/10 border border-white/5'
            }`}
          >
            <Shield className="w-4 h-4 text-amber-400" />
            Clutch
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
          } ${resizing ? 'bg-cyan-400/70' : 'hover:bg-cyan-400/45 bg-transparent'}`}
        />
      )}
    </aside>
  );
}
