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
import { TitleBar } from './components/TitleBar';
import { VirtualNetworkPanel } from './components/VirtualNetworkPanel';
import { WhiteboardPanel } from './components/WhiteboardPanel';
import { useI18n } from './i18n/translations';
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

  useEffect(() => {
    if (totpRemoteModal) {
      setRemoteMode(totpRemoteModal.mode);
      setRemoteOtp('');
    }
  }, [totpRemoteModal]);

  const pendingWatchOffers = Object.values(peers).filter(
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
    activityIcon?: boolean;
    activityTitle?: string;
  }> = [
    { id: 'chat', label: t('tab.chat'), icon: MessageSquare, badge: chatBadge || undefined },
    { id: 'stage', label: t('tab.stage'), icon: Monitor, badge: pendingWatchOffers || undefined },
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
    <div className="h-screen w-screen flex flex-col bg-[#090B12] text-slate-100 overflow-hidden">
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
            className="md:hidden fixed inset-0 top-11 z-40 flex bg-black/65 backdrop-blur-xs"
            onClick={() => setMobileSidebarOpen(false)}
          >
            <div
              className="h-full max-w-[84vw] flex shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <Sidebar isMobileDrawer onCloseDrawer={() => setMobileSidebarOpen(false)} />
            </div>
          </div>
        )}

        <main className="flex-1 flex flex-col min-w-0 bg-[#0A0D16] relative">
          {/* Workspace Tabs */}
          <nav className="h-9 sm:h-10 shrink-0 px-2 sm:px-3.5 flex items-center gap-1 sm:gap-1.5 border-b border-white/8 bg-[#0C101B] overflow-x-auto no-scrollbar">
            {tabs.map(({ id, label, icon: Icon, badge, activityIcon, activityTitle }) => (
              <button
                key={id}
                onClick={() => setActiveTab(id)}
                className={`px-2.5 sm:px-3 py-1 rounded-lg text-[11px] sm:text-xs font-semibold flex items-center gap-1.5 shrink-0 transition cursor-pointer ${
                  activeTab === id
                    ? 'border'
                    : 'text-slate-400 hover:bg-white/5 hover:text-slate-200 border border-transparent'
                }`}
                style={
                  activeTab === id
                    ? {
                        backgroundColor: 'var(--hypo-accent-soft)',
                        borderColor: 'var(--hypo-accent-border)',
                        color: 'var(--hypo-accent-text)',
                      }
                    : undefined
                }
              >
                <Icon className="w-3.5 h-3.5" />
                {label}
                {typeof badge === 'number' && badge > 0 && (
                  <span
                    className="px-1.5 rounded-full text-[10px] font-bold"
                    style={{
                      backgroundColor: 'var(--hypo-accent-soft)',
                      color: 'var(--hypo-accent-text)',
                    }}
                  >
                    {badge}
                  </span>
                )}
                {activityIcon && (
                  <span
                    data-testid="whiteboard-activity-icon"
                    title={activityTitle}
                    className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full bg-amber-500/20 border border-amber-400/50 text-amber-300 animate-pulse"
                  >
                    <Pencil className="w-2.5 h-2.5" />
                  </span>
                )}
              </button>
            ))}
          </nav>

          {/* Active Panel or Waiting Room Security Gate */}
          <div className="flex-1 min-h-0 overflow-hidden">
            {isWaitingForAdmission ? (
              <div className="h-full flex items-center justify-center p-6">
                <div className="max-w-sm w-full p-5 rounded-2xl bg-[#111625] border border-amber-400/40 text-center space-y-4 shadow-2xl">
                  <div className="w-12 h-12 mx-auto rounded-2xl bg-amber-500/15 border border-amber-400/40 flex items-center justify-center">
                    {admissionState === 'pending_approval' ? (
                      <Clock className="w-6 h-6 text-amber-300 animate-pulse" />
                    ) : (
                      <Lock className="w-6 h-6 text-cyan-300 animate-pulse" />
                    )}
                  </div>

                  <div className="space-y-1">
                    <h2 className="text-sm font-bold text-white">
                      {admissionState === 'pending_approval'
                        ? `#${roomId} · ${t('waiting.title')}`
                        : `#${roomId} · ${pick('Verifying...', 'Doğrulanıyor...')}`}
                    </h2>
                  </div>

                  {/* Unattended Google Authenticator Room Entry */}
                  {admissionState === 'pending_approval' && waitingRoomTotpAvailable && (
                    <form
                      onSubmit={handleWaitingTotpSubmit}
                      className="pt-3 border-t border-white/10 space-y-2.5 text-left"
                    >
                      <div className="text-xs font-bold text-emerald-300 flex items-center justify-center gap-1.5">
                        <KeyRound className="w-3.5 h-3.5" /> {t('waiting.totpSubmit')}
                      </div>
                      <input
                        aria-label={t('waiting.totpPlaceholder')}
                        value={waitingOtp}
                        onChange={(e) => setWaitingOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                        placeholder="000000"
                        inputMode="numeric"
                        maxLength={6}
                        className="w-full px-3 py-2 rounded-lg bg-[#090B12] border border-white/15 text-center font-mono text-base tracking-[0.35em] text-white focus:outline-none focus:border-emerald-400"
                      />
                      <label className="flex items-center justify-center gap-2 text-xs text-slate-300 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={waitingAutoRdp}
                          onChange={(e) => setWaitingAutoRdp(e.target.checked)}
                          className="accent-emerald-400"
                        />
                        {t('waiting.totpAutoRdp')}
                      </label>
                      {totpAuthError && (
                        <div className="text-xs text-red-300 text-center font-semibold">{totpAuthError}</div>
                      )}
                      <button
                        type="submit"
                        disabled={totpBusy || waitingOtp.length !== 6}
                        className="w-full py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-extrabold text-xs disabled:opacity-40 cursor-pointer"
                      >
                        {totpBusy ? pick('Verifying...', 'Doğrulanıyor...') : t('waiting.totpSubmit')}
                      </button>
                    </form>
                  )}

                  <button
                    onClick={() => leaveRoom()}
                    className="px-4 py-1.5 rounded-xl bg-red-500/20 hover:bg-red-500/35 border border-red-500/40 text-red-200 text-xs font-bold cursor-pointer"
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
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-sm rounded-2xl bg-[#121726] border border-emerald-400/50 p-5 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="p-2 rounded-xl bg-emerald-500/15 border border-emerald-400/40">
                  <KeyRound className="w-5 h-5 text-emerald-300" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-white">{totpRemoteModal.peerName}</h3>
                  <div className="text-[11px] text-emerald-300">
                    {pick('Google Authenticator Access', 'Google Authenticator Girişi')}
                  </div>
                </div>
              </div>
              <button
                onClick={() => closeTotpRemoteModal()}
                className="p-1 rounded-lg hover:bg-white/10 text-slate-400 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setRemoteMode('screen')}
                className={`flex-1 py-1.5 rounded-lg text-xs font-bold flex items-center justify-center gap-1 cursor-pointer ${
                  remoteMode === 'screen'
                    ? 'bg-violet-500/25 text-violet-200 border border-violet-400/50'
                    : 'bg-white/5 text-slate-400'
                }`}
              >
                <Monitor className="w-3.5 h-3.5" /> {t('tab.stage')}
              </button>
              <button
                type="button"
                onClick={() => setRemoteMode('rdp')}
                className={`flex-1 py-1.5 rounded-lg text-xs font-bold flex items-center justify-center gap-1 cursor-pointer ${
                  remoteMode === 'rdp'
                    ? 'bg-cyan-500/25 text-cyan-200 border border-cyan-400/50'
                    : 'bg-white/5 text-slate-400'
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
                className="w-full px-3 py-2.5 rounded-xl bg-[#090B12] border border-white/15 text-center font-mono text-lg tracking-[0.35em] text-white focus:outline-none focus:border-emerald-400"
              />
              {totpAuthError && (
                <div className="text-xs text-red-300 text-center font-semibold">{totpAuthError}</div>
              )}
              <button
                type="submit"
                disabled={totpBusy || remoteOtp.length !== 6}
                className="w-full py-2.5 rounded-xl bg-gradient-to-r from-emerald-400 to-cyan-400 text-slate-950 font-extrabold text-xs disabled:opacity-40 cursor-pointer hover:brightness-110"
              >
                {totpBusy ? pick('Verifying...', 'Doğrulanıyor...') : pick('Connect', 'Bağlan')}
              </button>
            </form>
          </div>
        </div>
      )}

      {/* Global Incoming Screen Share Request Confirmation Popup */}
      {incomingScreenRequest && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-sm rounded-2xl bg-[#121726] border border-violet-400/50 p-5 space-y-4 shadow-2xl">
            <div className="flex items-center gap-3">
              <div className="p-2 rounded-xl bg-violet-500/20 border border-violet-400/40">
                <Monitor className="w-5 h-5 text-violet-300" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-white">{t('incoming.screenTitle')}</h3>
                <p className="text-xs text-slate-300">{incomingScreenRequest.requesterName}</p>
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <button
                onClick={() => respondScreenShareRequest('all')}
                className="w-full py-2 rounded-xl bg-gradient-to-r from-emerald-400 to-cyan-400 text-slate-950 font-extrabold text-xs flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Sparkles className="w-4 h-4" /> {t('incoming.shareAll')}
              </button>
              <button
                onClick={() => respondScreenShareRequest('pick')}
                className="w-full py-2 rounded-xl bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-400/50 text-cyan-200 font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <AppWindow className="w-4 h-4" /> {t('incoming.pickSource')}
              </button>
              <button
                onClick={() => respondScreenShareRequest('deny')}
                className="w-full py-2 rounded-xl bg-white/5 hover:bg-red-500/20 text-slate-300 hover:text-red-200 font-semibold text-xs cursor-pointer"
              >
                {t('incoming.deny')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Global Incoming RDP Control Confirmation Popup */}
      {incomingRdpRequest && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-sm rounded-2xl bg-[#121726] border border-cyan-400/50 p-5 space-y-4 shadow-2xl">
            <div className="flex items-center gap-3">
              <div className="p-2 rounded-xl bg-amber-500/15 border border-amber-500/40">
                <ShieldAlert className="w-5 h-5 text-amber-400" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-white">{t('incoming.rdpTitle')}</h3>
                <p className="text-xs text-slate-300">{incomingRdpRequest.requesterName}</p>
              </div>
            </div>

            <div className="space-y-2 p-3 rounded-xl bg-[#090B12] border border-white/10 text-xs">
              <label className="flex items-center justify-between cursor-pointer">
                <span className="text-slate-200">{pick('Mouse & Drag-and-Drop', 'Fare & Sürükle-Bırak')}</span>
                <input
                  type="checkbox"
                  checked={permMouse}
                  onChange={(e) => setPermMouse(e.target.checked)}
                  className="accent-cyan-400"
                />
              </label>
              <label className="flex items-center justify-between cursor-pointer">
                <span className="text-slate-200">{t('incoming.permKeyboard')}</span>
                <input
                  type="checkbox"
                  checked={permKeyboard}
                  onChange={(e) => setPermKeyboard(e.target.checked)}
                  className="accent-cyan-400"
                />
              </label>
              <label className="flex items-center justify-between cursor-pointer">
                <span className="text-slate-200">{pick('Auto Clipboard Sync', 'Otomatik Pano')}</span>
                <input
                  type="checkbox"
                  checked={permClipboard}
                  onChange={(e) => setPermClipboard(e.target.checked)}
                  className="accent-cyan-400"
                />
              </label>
            </div>

            <div className="flex gap-2">
              <button
                onClick={() => denyRdpRequest()}
                className="flex-1 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-slate-200 text-xs font-semibold cursor-pointer"
              >
                {t('incoming.deny')}
              </button>
              <button
                onClick={() =>
                  approveRdpRequest({
                    allow_mouse: permMouse,
                    allow_keyboard: permKeyboard,
                    allow_clipboard: permClipboard,
                  })
                }
                className="flex-1 py-2 rounded-xl bg-gradient-to-r from-cyan-400 to-violet-500 text-slate-950 text-xs font-bold cursor-pointer hover:brightness-110"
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
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleFirstRunNickSubmit}
            className="w-full max-w-sm rounded-2xl bg-[#121726] border border-cyan-400/50 p-5 space-y-4 shadow-2xl"
          >
            <div className="space-y-1">
              <h3 className="text-base font-extrabold text-white">{t('welcome.title')}</h3>
              <p className="text-xs text-slate-300">{t('welcome.subtitle')}</p>
            </div>
            <input
              aria-label={t('welcome.placeholder')}
              autoFocus
              value={firstRunNick}
              onChange={(e) => setFirstRunNick(e.target.value.slice(0, 32))}
              placeholder={t('welcome.placeholder')}
              maxLength={32}
              className="w-full px-3 py-2.5 rounded-xl bg-[#090B12] border border-white/15 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-cyan-400"
            />
            <button
              type="submit"
              disabled={savingFirstRunNick || !firstRunNick.trim()}
              className="w-full py-2.5 rounded-xl bg-gradient-to-r from-cyan-400 to-violet-500 text-slate-950 font-extrabold text-xs disabled:opacity-40 cursor-pointer hover:brightness-110 transition"
            >
              {savingFirstRunNick ? pick('Saving...', 'Kaydediliyor...') : t('welcome.submit')}
            </button>
          </form>
        </div>
      )}

      {toast && (
        <div className="fixed bottom-4 right-4 z-50 px-4 py-2 rounded-xl bg-[#151B2E]/95 border border-cyan-400/40 text-xs font-semibold text-white shadow-xl backdrop-blur-md">
          {toast}
        </div>
      )}
    </div>
  );
}

export default App;
