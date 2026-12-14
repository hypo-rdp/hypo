import { useEffect, useState } from 'react';
import {
  AppWindow,
  Clock,
  Hand,
  KeyRound,
  Lock,
  MessageSquare,
  Monitor,
  Network,
  PenTool,
  Pencil,
  ShieldAlert,
  Sparkles,
  X,
} from 'lucide-react';
import { ChatPanel } from './components/ChatPanel';
import { RdpStagePanel } from './components/RdpStagePanel';
import { SettingsModal } from './components/SettingsModal';
import { Sidebar } from './components/Sidebar';
import { SplashScreen } from './components/SplashScreen';
import { TitleBar } from './components/TitleBar';
import { VirtualNetworkPanel } from './components/VirtualNetworkPanel';
import { WhiteboardPanel } from './components/WhiteboardPanel';
import { useI18n } from './i18n/translations';
import { voicePipeline } from './media/voicePipeline';
import { type ActiveTab, useAppStore } from './store/useAppStore';

export function App() {
  const {
    init,
    loaded,
    settings,
    patchSettings,
    connected,
    admissionState,
    waitingRoomTotpAvailable,
    roomId,
    activeTab,
    setActiveTab,
    mobileSidebarOpen,
    setMobileSidebarOpen,
    peers,
    sharingScreen,
    webcamActive,
    approvedWatchPeers,
    dismissedWatchPeers,
    transfers,
    unreadChatCount,
    whiteboardHasActivity,
    whiteboardLastActor,
    exposedPorts,
    localForwards,
    incomingScreenRequest,
    incomingRdpRequest,
    totpRemoteModal,
    totpAuthError,
    totpBusy,
    respondScreenShareRequest,
    approveRdpRequest,
    denyRdpRequest,
    closeTotpRemoteModal,
    submitTotpRemoteAccess,
    submitTotpWaitingRoomJoin,
    leaveRoom,
    toast,
  } = useAppStore();
  const { t, pick } = useI18n();

  const [permMouse, setPermMouse] = useState(true);
  const [permKeyboard, setPermKeyboard] = useState(true);
  const [permClipboard, setPermClipboard] = useState(true);

  const [waitingOtp, setWaitingOtp] = useState('');
  const [waitingAutoRdp, setWaitingAutoRdp] = useState(true);

  const [remoteOtp, setRemoteOtp] = useState('');
  const [remoteMode, setRemoteMode] = useState<'screen' | 'rdp'>('rdp');
  const [firstRunNick, setFirstRunNick] = useState('');
  const [savingFirstRunNick, setSavingFirstRunNick] = useState(false);

  const showFirstRunNicknameModal = loaded && settings.nickname_configured === false;

  const handleFirstRunNickSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = firstRunNick.trim().slice(0, 32);
    if (!clean) return;
    setSavingFirstRunNick(true);
    try {
      await patchSettings({ nickname: clean, nickname_configured: true });
    } finally {
      setSavingFirstRunNick(false);
    }
  };

  useEffect(() => {
    init();
  }, [init]);

  // First-gesture WebAudio unlock for iOS Safari & Android mobile browsers
  useEffect(() => {
    const unlock = () => {
      voicePipeline.unlockAudio();
    };
    window.addEventListener('touchstart', unlock, { passive: true });
    window.addEventListener('pointerdown', unlock, { passive: true });
    return () => {
      window.removeEventListener('touchstart', unlock);
      window.removeEventListener('pointerdown', unlock);
    };
  }, []);

  // Keep mobile screen awake via Web Screen Wake Lock API while connected in a room/RDP
  useEffect(() => {
    if (!connected) return;
    let active = true;
    let sentinel: { release: () => Promise<void> } | null = null;
    const wl = (navigator as Navigator & {
      wakeLock?: { request: (type: 'screen') => Promise<{ release: () => Promise<void> }> };
    }).wakeLock;

    const acquire = async () => {
      if (!active || !wl?.request || document.hidden) return;
      try {
        sentinel = await wl.request('screen');
      } catch {
        // ignore if unsupported or denied
      }
    };
    void acquire();

    const onVis = () => {
      if (!document.hidden && !sentinel) {
        void acquire();
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', onVis);
      if (sentinel) {
        void sentinel.release().catch(() => {});
        sentinel = null;
      }
    };
  }, [connected]);

  useEffect(() => {
    if (totpRemoteModal) {
      setRemoteMode(totpRemoteModal.mode);
      setRemoteOtp('');
    }
  }, [totpRemoteModal]);

  const peerList = Object.values(peers);
  const anyLiveStream = sharingScreen || peerList.some((p) => p.sharingScreen);
  const anyLiveWebcam = webcamActive || peerList.some((p) => p.sharingWebcam || Boolean(p.webcamStream));
  const pendingWatchOffers = peerList.filter(
    (p) => p.sharingScreen && !approvedWatchPeers[p.id] && !dismissedWatchPeers[p.id],
  ).length;
  const pendingChatFiles = transfers.filter(
    (t) => t.direction === 'receive' && t.status === 'offered' && Boolean(t.chatMessageId),
  ).length;
  const chatBadge = unreadChatCount + pendingChatFiles;
  const vnetPortCount = exposedPorts.length + localForwards.length;

  const tabs: Array<{
    id: ActiveTab;
    label: string;
    icon: typeof Monitor;
    badge?: number;
    liveDot?: boolean;
    activityIcon?: boolean;
    activityTitle?: string;
  }> = [
    {
      id: 'chat',
      label: t('tab.chat'),
      icon: MessageSquare,
      badge: chatBadge || undefined,
      liveDot: anyLiveWebcam,
    },
    {
      id: 'stage',
      label: t('tab.stage'),
      icon: Monitor,
      badge: pendingWatchOffers || undefined,
      liveDot: anyLiveStream && pendingWatchOffers === 0,
    },
    {
      id: 'whiteboard',
      label: t('tab.whiteboard'),
      icon: PenTool,
      activityIcon: whiteboardHasActivity,
      activityTitle: whiteboardLastActor
        ? pick(`${whiteboardLastActor} updated the whiteboard`, `${whiteboardLastActor} çalışma tahtasında işlem yaptı`)
        : pick('New activity on whiteboard', 'Çalışma tahtasında yeni işlem var'),
    },
    { id: 'vnet', label: t('tab.vnet'), icon: Network, badge: vnetPortCount || undefined },
  ];

  // On mobile viewports, automatically open the room drawer when not yet connected so users can join immediately!
  useEffect(() => {
    if (typeof window !== 'undefined' && window.innerWidth < 768 && loaded && !connected) {
      setMobileSidebarOpen(true);
    }
  }, [loaded, connected, setMobileSidebarOpen]);

  const isSidebarRight = settings.ui.sidebar_position === 'right';
  const sidebarCollapsed = settings.ui.sidebar_collapsed;
  const isWaitingForAdmission = connected && admissionState !== 'admitted';

  const handleWaitingTotpSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await submitTotpWaitingRoomJoin(waitingOtp, waitingAutoRdp);
  };

  const handleRemoteTotpSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!totpRemoteModal) return;
    await submitTotpRemoteAccess(totpRemoteModal.peerId, remoteOtp, remoteMode);
  };

  return (
    <div className="h-[100dvh] w-screen flex flex-col bg-[#101016] text-[#f6f5fc] overflow-hidden">
      <SplashScreen ready={loaded} />

      <TitleBar />

      <div className={`flex-1 flex min-h-0 relative ${isSidebarRight ? 'flex-row-reverse' : 'flex-row'}`}>
        {/* Desktop inline sidebar */}
        {!sidebarCollapsed && (
          <div className="hidden md:flex shrink-0 min-h-0">
            <Sidebar />
          </div>
        )}

        {/* Mobile slide-over sidebar drawer (keeps 100% viewport for RDP/Stage on phones!) */}
        {mobileSidebarOpen && (
          <div
            data-testid="mobile-sidebar-drawer"
            className="md:hidden fixed inset-0 top-[calc(52px+var(--sat))] sm:top-[calc(58px+var(--sat))] z-40 flex bg-[#05050a]/75 backdrop-blur-xs"
            onClick={() => setMobileSidebarOpen(false)}
          >
            <div
              className="h-full max-w-[84vw] flex shadow-2xl hypo-safe-bottom"
              onClick={(e) => e.stopPropagation()}
            >
              <Sidebar isMobileDrawer onCloseDrawer={() => setMobileSidebarOpen(false)} />
            </div>
          </div>
        )}

        <main className="flex-1 flex flex-col min-w-0 bg-[#101016] relative hypo-safe-bottom">
          {/* Workspace Tabs: Chat | Stage | Whiteboard | Virtual LAN */}
          <nav className="hypo-tabbar" aria-label={pick('Main navigation', 'Ana menü')}>
            {tabs.map(({ id, label, icon: Icon, badge, liveDot, activityIcon, activityTitle }) => {
              const active = activeTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setActiveTab(id)}
                  aria-current={active ? 'page' : undefined}
                  className={`hypo-tabbar__item ${active ? 'is-active' : ''}`}
                >
                  <Icon className="w-4 h-4 shrink-0" />
                  <span>{label}</span>
                  {typeof badge === 'number' && badge > 0 && (
                    <span
                      className="px-1.5 py-0.5 rounded-full text-[10px] font-bold leading-none tabular-nums"
                      style={{
                        backgroundColor: 'var(--purple-dim)',
                        color: 'var(--hypo-accent-text)',
                      }}
                    >
                      {badge}
                    </span>
                  )}
                  {liveDot && (
                    <span
                      className={`w-2 h-2 rounded-full shrink-0 ${
                        id === 'chat' ? 'bg-[#4ad9a0]' : 'bg-[#ff6d85]'
                      }`}
                      title={id === 'chat' ? pick('Video Call Active', 'Görüntülü Görüşme Aktif') : pick('Live', 'Yayında')}
                    />
                  )}
                  {activityIcon && (
                    <span
                      data-testid="whiteboard-activity-icon"
                      title={activityTitle}
                      className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full bg-[#f9be5f]/15 border border-[#f9be5f]/45 text-[#f9be5f]"
                    >
                      <Pencil className="w-2.5 h-2.5" />
                    </span>
                  )}
                </button>
              );
            })}
          </nav>

          {/* Active Panel or Waiting Room Security Gate */}
          <div className="flex-1 min-h-0 overflow-hidden">
            {isWaitingForAdmission ? (
              <div className="h-full flex items-center justify-center p-6">
                <div className="hypo-modal-surface max-w-sm w-full p-6 text-center space-y-4">
                  <div className="w-12 h-12 mx-auto rounded-2xl bg-[#f9be5f]/15 border border-[#f9be5f]/35 flex items-center justify-center">
                    {admissionState === 'pending_approval' ? (
                      <Clock className="w-6 h-6 text-[#f9be5f]" />
                    ) : (
                      <Lock className="w-6 h-6 text-[var(--accent)]" />
                    )}
                  </div>

                  <div className="space-y-1">
                    <h2 className="text-base font-bold text-[#f6f5fc]">
                      {admissionState === 'pending_approval'
                        ? `#${roomId} · ${t('waiting.title')}`
                        : `#${roomId} · ${pick('Verifying...', 'Doğrulanıyor...')}`}
                    </h2>
                    <p className="text-xs text-[#9d9cb0]">{t('waiting.subtitle')}</p>
                  </div>

                  {/* Unattended Google Authenticator Room Entry */}
                  {admissionState === 'pending_approval' && waitingRoomTotpAvailable && (
                    <form
                      onSubmit={handleWaitingTotpSubmit}
                      className="pt-4 border-t border-white/10 space-y-3 text-left"
                    >
                      <div className="text-xs font-semibold text-[#4ad9a0] flex items-center justify-center gap-1.5">
                        <KeyRound className="w-3.5 h-3.5" /> {t('waiting.totpSubmit')}
                      </div>
                      <input
                        aria-label={t('waiting.totpPlaceholder')}
                        value={waitingOtp}
                        onChange={(e) => setWaitingOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                        placeholder="000000"
                        inputMode="numeric"
                        maxLength={6}
                        className="hypo-input w-full h-11 text-center font-mono text-base tracking-[0.35em]"
                      />
                      <label className="flex items-center justify-center gap-2 text-xs text-[#c2c1d1] cursor-pointer">
                        <input
                          type="checkbox"
                          checked={waitingAutoRdp}
                          onChange={(e) => setWaitingAutoRdp(e.target.checked)}
                          className="accent-[#956cfa]"
                        />
                        {t('waiting.totpAutoRdp')}
                      </label>
                      {totpAuthError && (
                        <div className="text-xs text-[#ff8b9c] text-center font-semibold">{totpAuthError}</div>
                      )}
                      <button
                        type="submit"
                        disabled={totpBusy || waitingOtp.length !== 6}
                        className="hypo-btn hypo-btn--primary w-full"
                      >
                        {totpBusy ? pick('Verifying...', 'Doğrulanıyor...') : t('waiting.totpSubmit')}
                      </button>
                    </form>
                  )}

                  <button
                    type="button"
                    onClick={() => leaveRoom()}
                    className="hypo-btn hypo-btn--danger hypo-btn--sm"
                  >
                    {t('waiting.leave')}
                  </button>
                </div>
              </div>
            ) : (
              <>
                {activeTab === 'chat' && <ChatPanel />}
                {activeTab === 'stage' && <RdpStagePanel />}
                {activeTab === 'whiteboard' && <WhiteboardPanel />}
                {activeTab === 'vnet' && <VirtualNetworkPanel />}
              </>
            )}
          </div>
        </main>
      </div>

      {/* Unattended Remote Google Authenticator Modal */}
      {totpRemoteModal && (
        <div className="fixed inset-0 z-50 bg-[#05050a]/80 backdrop-blur-[7px] flex items-center justify-center p-4">
          <div className="hypo-modal-surface w-full max-w-sm p-5 space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="p-2.5 rounded-xl bg-[#4ad9a0]/15 border border-[#4ad9a0]/35">
                  <KeyRound className="w-5 h-5 text-[#4ad9a0]" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-[#f6f5fc]">{totpRemoteModal.peerName}</h3>
                  <div className="text-xs text-[#4ad9a0]">
                    {pick('Google Authenticator Access', 'Google Authenticator Girişi')}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => closeTotpRemoteModal()}
                className="hypo-icon-btn"
                aria-label={pick('Close', 'Kapat')}
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="hypo-segmented w-full">
              <button
                type="button"
                onClick={() => setRemoteMode('screen')}
                className={`hypo-segmented__btn flex-1 flex items-center justify-center gap-1.5 ${
                  remoteMode === 'screen' ? 'is-active' : ''
                }`}
              >
                <Monitor className="w-3.5 h-3.5" /> {t('tab.stage')}
              </button>
              <button
                type="button"
                onClick={() => setRemoteMode('rdp')}
                className={`hypo-segmented__btn flex-1 flex items-center justify-center gap-1.5 ${
                  remoteMode === 'rdp' ? 'is-active' : ''
                }`}
              >
                <Hand className="w-3.5 h-3.5" /> {t('tab.stage')} + RDP
              </button>
            </div>

            <form onSubmit={handleRemoteTotpSubmit} className="space-y-3">
              <input
                aria-label={t('waiting.totpPlaceholder')}
                autoFocus
                value={remoteOtp}
                onChange={(e) => setRemoteOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="000000"
                inputMode="numeric"
                maxLength={6}
                className="hypo-input w-full h-11 text-center font-mono text-lg tracking-[0.35em]"
              />
              {totpAuthError && (
                <div className="text-xs text-[#ff8b9c] text-center font-semibold">{totpAuthError}</div>
              )}
              <button
                type="submit"
                disabled={totpBusy || remoteOtp.length !== 6}
                className="hypo-btn hypo-btn--primary w-full"
              >
                {totpBusy ? pick('Verifying...', 'Doğrulanıyor...') : pick('Connect', 'Bağlan')}
              </button>
            </form>
          </div>
        </div>
      )}

      {/* Global Incoming Screen Share Request Confirmation Popup */}
      {incomingScreenRequest && (
        <div className="fixed inset-0 z-50 bg-[#05050a]/80 backdrop-blur-[7px] flex items-center justify-center p-4">
          <div className="hypo-modal-surface w-full max-w-sm p-5 space-y-4">
            <div className="flex items-center gap-3">
              <div className="p-2.5 rounded-xl bg-[var(--purple-dim)] border border-[var(--accent-border)]">
                <Monitor className="w-5 h-5 text-[var(--accent)]" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-[#f6f5fc]">{t('incoming.screenTitle')}</h3>
                <p className="text-xs text-[#c2c1d1]">{incomingScreenRequest.requesterName}</p>
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <button
                type="button"
                onClick={() => respondScreenShareRequest('all')}
                className="hypo-btn hypo-btn--primary w-full"
              >
                <Sparkles className="w-4 h-4" /> {t('incoming.shareAll')}
              </button>
              <button
                type="button"
                onClick={() => respondScreenShareRequest('pick')}
                className="hypo-btn hypo-btn--outline w-full"
              >
                <AppWindow className="w-4 h-4" /> {t('incoming.pickSource')}
              </button>
              <button
                type="button"
                onClick={() => respondScreenShareRequest('deny')}
                className="hypo-btn hypo-btn--danger w-full"
              >
                {t('incoming.deny')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Global Incoming RDP Control Confirmation Popup */}
      {incomingRdpRequest && (
        <div className="fixed inset-0 z-50 bg-[#05050a]/80 backdrop-blur-[7px] flex items-center justify-center p-4">
          <div className="hypo-modal-surface w-full max-w-sm p-5 space-y-4">
            <div className="flex items-center gap-3">
              <div className="p-2.5 rounded-xl bg-[#f9be5f]/15 border border-[#f9be5f]/35">
                <ShieldAlert className="w-5 h-5 text-[#f9be5f]" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-[#f6f5fc]">{t('incoming.rdpTitle')}</h3>
                <p className="text-xs text-[#c2c1d1]">{incomingRdpRequest.requesterName}</p>
              </div>
            </div>

            <div className="space-y-2.5 p-3.5 rounded-xl bg-[#101016] border border-white/8 text-xs">
              <label className="flex items-center justify-between cursor-pointer">
                <span className="text-[#c2c1d1]">{pick('Mouse & Drag-and-Drop', 'Fare & Sürükle-Bırak')}</span>
                <input
                  type="checkbox"
                  checked={permMouse}
                  onChange={(e) => setPermMouse(e.target.checked)}
                  className="accent-[#956cfa]"
                />
              </label>
              <label className="flex items-center justify-between cursor-pointer">
                <span className="text-[#c2c1d1]">{t('incoming.permKeyboard')}</span>
                <input
                  type="checkbox"
                  checked={permKeyboard}
                  onChange={(e) => setPermKeyboard(e.target.checked)}
                  className="accent-[#956cfa]"
                />
              </label>
              <label className="flex items-center justify-between cursor-pointer">
                <span className="text-[#c2c1d1]">{pick('Auto Clipboard Sync', 'Otomatik Pano')}</span>
                <input
                  type="checkbox"
                  checked={permClipboard}
                  onChange={(e) => setPermClipboard(e.target.checked)}
                  className="accent-[#956cfa]"
                />
              </label>
            </div>

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => denyRdpRequest()}
                className="hypo-btn flex-1"
              >
                {t('incoming.deny')}
              </button>
              <button
                type="button"
                onClick={() =>
                  approveRdpRequest({
                    allow_mouse: permMouse,
                    allow_keyboard: permKeyboard,
                    allow_clipboard: permClipboard,
                  })
                }
                className="hypo-btn hypo-btn--primary flex-1"
              >
                {t('incoming.approve')}
              </button>
            </div>
          </div>
        </div>
      )}

      <SettingsModal />

      {/* First-run Username Setup Modal (shown once on portable .exe if installer didn't pre-set nickname) */}
      {showFirstRunNicknameModal && (
        <div
          data-testid="first-run-nickname-modal"
          className="fixed inset-0 z-50 bg-[#05050a]/85 backdrop-blur-[7px] flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleFirstRunNickSubmit}
            className="hypo-modal-surface w-full max-w-sm p-6 space-y-4"
          >
            <div className="flex items-center gap-3">
              <img src="./hypo.svg" alt="" className="w-9 h-9 shrink-0" />
              <div>
                <h3 className="text-base font-bold text-[#f6f5fc]">{t('welcome.title')}</h3>
                <p className="text-xs text-[#9d9cb0]">
                  {pick('Set your display name', 'Görünen adını belirle')}
                </p>
              </div>
            </div>
            <p className="text-xs text-[#c2c1d1] leading-relaxed">{t('welcome.subtitle')}</p>
            <input
              aria-label={t('welcome.placeholder')}
              autoFocus
              value={firstRunNick}
              onChange={(e) => setFirstRunNick(e.target.value.slice(0, 32))}
              placeholder={t('welcome.placeholder')}
              maxLength={32}
              className="hypo-input w-full h-10 text-sm"
            />
            <button
              type="submit"
              disabled={savingFirstRunNick || !firstRunNick.trim()}
              className="hypo-btn hypo-btn--primary w-full"
            >
              {savingFirstRunNick ? pick('Saving...', 'Kaydediliyor...') : t('welcome.submit')}
            </button>
          </form>
        </div>
      )}

      {toast && (
        <div className="hypo-rise fixed bottom-4 right-4 z-50 px-4 py-2.5 rounded-xl bg-[#1d1d28]/95 border border-[var(--accent-border)] text-xs font-semibold text-[#f6f5fc] shadow-[0_12px_36px_rgba(0,0,0,0.45)] backdrop-blur-md">
          {toast}
        </div>
      )}
    </div>
  );
}

export default App;
