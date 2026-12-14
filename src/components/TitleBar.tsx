import {
  Activity,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  Download,
  Keyboard,
  Layers,
  PanelLeft,
  Settings,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import {
  isTauriEnv,
  windowClose,
  windowMinimize,
  windowStartDragging,
  windowToggleMaximize,
} from '../bridge/tauri';
import { useI18n } from '../i18n/translations';
import { useAppStore } from '../store/useAppStore';

export const HYPO_RELEASES_URL = 'https://github.com/hypo-rdp/hypo/releases/latest';

function formatBitrate(kbps: number): string {
  if (kbps >= 1000) return `${(kbps / 1000).toFixed(2)} Mbps`;
  return `${Math.max(0, Math.round(kbps))} Kbps`;
}

export function TitleBar() {
  const {
    settings,
    connected,
    admissionState,
    roomId,
    activeStrategy,
    overlayVisible,
    rdpHostGuard,
    totpStatus,
    sharingScreen,
    streamViewers,
    watchingPeerId,
    approvedWatchPeers,
    peers,
    networkStats,
    mobileSidebarOpen,
    toggleOverlay,
    setShowSettings,
    setMobileSidebarOpen,
    patchSettings,
    revokeRdpControl,
  } = useAppStore();
  const { t, pick } = useI18n();
  const isDesktopApp = isTauriEnv();

  const activeRemotePeer =
    watchingPeerId && approvedWatchPeers[watchingPeerId] && peers[watchingPeerId]?.sharingScreen
      ? peers[watchingPeerId]
      : null;

  const isBroadcaster = sharingScreen;
  const isViewer = !sharingScreen && Boolean(activeRemotePeer);
  const showTrafficHud = isBroadcaster || isViewer;
  const viewerCount = streamViewers.length;

  const statusTone = !connected
    ? ''
    : admissionState === 'admitted'
      ? 'hypo-status-pill--connected'
      : 'hypo-status-pill--pending';

  return (
    <header
      onMouseDown={(e) => {
        if (!isDesktopApp || e.button !== 0) return;
        if ((e.target as HTMLElement).closest('button, input, select, a')) return;
        if (e.detail === 2) {
          windowToggleMaximize();
          return;
        }
        windowStartDragging();
      }}
      className="hypo-topbar"
    >
      {/* Left: Mobile Drawer Toggle + Brand + Connection Status Pill + RDP Emergency Kill */}
      <div className="flex items-center gap-2 sm:gap-2.5 min-w-0">
        <button
          type="button"
          data-testid="mobile-sidebar-toggle"
          onClick={() => setMobileSidebarOpen(!mobileSidebarOpen)}
          className={`md:hidden hypo-header-btn !px-2 ${mobileSidebarOpen ? 'is-active' : ''}`}
          title={t('title.sidebar')}
          aria-label={t('title.sidebar')}
        >
          <PanelLeft className="w-4 h-4" />
        </button>

        <div className="hypo-brand">
          <img src="./hypo.svg" alt="HYPO" width={28} height={28} className="w-7 h-7 shrink-0" />
          <span className="hypo-brand__wordmark">HYPO</span>
        </div>

        <button
          type="button"
          onClick={() => setShowSettings(true, 'network')}
          className={`hypo-status-pill min-w-0 ${statusTone}`}
          title={
            connected
              ? `#${roomId} (${activeStrategy.toUpperCase()}) — ${t('settings.tabGeneral')}`
              : pick('Offline — Open connection settings', 'Çevrimdışı — Bağlantı ayarlarını aç')
          }
        >
          <span className="hypo-status-pill__dot" aria-hidden="true" />
          <span className="truncate max-w-[110px] sm:max-w-[180px]">
            {connected
              ? admissionState === 'admitted'
                ? `#${roomId} · ${activeStrategy.toUpperCase()}`
                : `#${roomId} · ${pick('Pending', 'Onay bekliyor')}`
              : pick('Offline', 'Çevrimdışı')}
          </span>
        </button>

        {rdpHostGuard.active && (
          <button
            type="button"
            onClick={() => revokeRdpControl(pick('Ended', 'Sonlandırıldı'))}
            className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-[#ff5775]/20 border border-[#ff6d85]/60 text-[#ffb9c6] text-xs font-bold hover:bg-[#ff5775]/30 transition shrink-0"
            title={pick('Stop RDP (Ctrl+Alt+Esc)', 'RDP Kes (Ctrl+Alt+Esc)')}
          >
            <ShieldAlert className="w-3.5 h-3.5 text-[#ff6d85]" />
            RDP: {rdpHostGuard.controller_name} · {t('title.rdpStop')}
          </button>
        )}
      </div>

      {/* Right: Traffic HUD + Actions + Window Controls */}
      <div className="flex items-center gap-1 sm:gap-1.5 shrink-0 h-full">
        {showTrafficHud && (
          <div
            data-testid="titlebar-traffic-hud"
            className="hidden sm:flex items-center gap-2 px-2.5 py-1.5 rounded-lg bg-[#1d1d28] border border-white/12 text-[11px] font-mono text-[#e2e0f0] tabular-nums"
          >
            <span className="text-[var(--accent)] font-bold flex items-center gap-1">
              <Activity className="w-3 h-3" />
              <span className="hidden md:inline">{t('title.traffic')}</span>
            </span>

            {isBroadcaster ? (
              <>
                <span
                  className="text-[#4ad9a0] flex items-center gap-0.5 font-semibold"
                  title={pick('Total Outgoing Broadcast Traffic', 'Toplam Giden Yayın Trafiği')}
                >
                  <ArrowUp className="w-3 h-3" /> {formatBitrate(networkStats.uploadKbps)}
                </span>

                {viewerCount === 1 ? (
                  <>
                    {networkStats.fps > 0 && (
                      <span className="text-[#f6f5fc]">{networkStats.fps} FPS</span>
                    )}
                    {networkStats.resolution && (
                      <span className="text-[#9d9cb0] hidden lg:inline">{networkStats.resolution}</span>
                    )}
                    <span className={networkStats.rttMs > 120 ? 'text-[#f9be5f]' : 'text-[#4ad9a0]'}>
                      Ping: {networkStats.rttMs} ms
                    </span>
                  </>
                ) : (
                  <span className="text-[#9d9cb0] text-[10px]">
                    ({t('stage.viewers', { count: viewerCount })})
                  </span>
                )}
              </>
            ) : (
              <>
                <span
                  className="text-[#b09aff] flex items-center gap-0.5 font-semibold"
                  title={pick('Incoming Stream Traffic', 'Gelen Yayın Trafiği')}
                >
                  <ArrowDown className="w-3 h-3" /> {formatBitrate(networkStats.downloadKbps)}
                </span>
                {networkStats.fps > 0 && (
                  <span className="text-[#f6f5fc]">{networkStats.fps} FPS</span>
                )}
                {networkStats.resolution && (
                  <span className="text-[#9d9cb0] hidden lg:inline">{networkStats.resolution}</span>
                )}
                <span className={networkStats.rttMs > 120 ? 'text-[#f9be5f]' : 'text-[#4ad9a0]'}>
                  Ping: {networkStats.rttMs} ms
                </span>
                {networkStats.activeVideoCodec && (
                  <span className="text-[var(--hypo-accent-text)] font-semibold hidden xl:inline">
                    {networkStats.activeVideoCodec}
                  </span>
                )}
              </>
            )}
          </div>
        )}

        <button
          type="button"
          onClick={() => setShowSettings(true, 'security')}
          className={`hypo-header-btn ${
            totpStatus.enabled
              ? '!bg-[#4ad9a0]/15 !text-[#6ee7b7] !border-[#4ad9a0]/35'
              : ''
          }`}
          title="Google Authenticator (2FA)"
        >
          <ShieldCheck className="w-4 h-4" />
          <span className="hidden sm:inline">2FA</span>
        </button>

        {!isDesktopApp && (
          <a
            data-testid="web-download-windows-btn"
            href={HYPO_RELEASES_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="hypo-header-btn is-active"
            title={t('title.downloadWindowsTitle')}
          >
            <Download className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">{t('title.downloadWindows')}</span>
          </a>
        )}

        {isDesktopApp && (
          <button
            type="button"
            onClick={() => setShowSettings(true, 'hotkeys')}
            className="hypo-header-btn hidden lg:inline-flex"
            title={t('settings.tabHotkeys')}
          >
            <Keyboard className="w-4 h-4" />
            <span>{t('settings.tabHotkeys')}</span>
          </button>
        )}

        <button
          type="button"
          onClick={() => patchSettings({ ui: { sidebar_collapsed: !settings.ui.sidebar_collapsed } })}
          className={`hidden md:inline-flex hypo-header-btn !px-2 ${settings.ui.sidebar_collapsed ? 'is-active' : ''}`}
          title={t('title.sidebar')}
          aria-label={t('title.sidebar')}
        >
          <PanelLeft className="w-4 h-4" />
        </button>

        {isDesktopApp && (
          <button
            type="button"
            onClick={() => toggleOverlay()}
            className={`hypo-header-btn !px-2 ${overlayVisible ? 'is-active' : ''}`}
            title={t('title.overlay')}
            aria-label={t('title.overlay')}
            aria-pressed={overlayVisible}
          >
            <Layers className="w-4 h-4" />
          </button>
        )}

        <button
          type="button"
          onClick={() => setShowSettings(true)}
          className="hypo-header-btn hypo-header-btn--surface"
          title={t('title.settings')}
          aria-label={t('title.settings')}
        >
          <Settings className="w-3.5 h-3.5" />
          <span className="hidden sm:inline">{t('title.settings')}</span>
          <ChevronDown className="w-3.5 h-3.5 text-[#9d9cb0] hidden sm:inline" />
        </button>

        {isDesktopApp && (
          <div className="hypo-win-controls">
            <button
              type="button"
              onClick={() => windowMinimize()}
              className="hypo-win-btn"
              aria-label={t('title.minimize')}
              title={t('title.minimize')}
            >
              <svg width="11" height="11" viewBox="0 0 11 11" fill="none">
                <path d="M1 5.5H10" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
              </svg>
            </button>
            <button
              type="button"
              onClick={() => windowToggleMaximize()}
              className="hypo-win-btn"
              aria-label={t('title.maximize')}
              title={t('title.maximize')}
            >
              <svg width="11" height="11" viewBox="0 0 11 11" fill="none">
                <rect x="1.5" y="1.5" width="8" height="8" rx="0.9" stroke="currentColor" strokeWidth="1.25" />
              </svg>
            </button>
            <button
              type="button"
              onClick={() => windowClose()}
              className="hypo-win-btn hypo-win-btn--close"
              aria-label={t('title.close')}
              title={t('title.close')}
            >
              <svg width="11" height="11" viewBox="0 0 11 11" fill="none">
                <path
                  d="M2 2L9 9M9 2L2 9"
                  stroke="currentColor"
                  strokeWidth="1.35"
                  strokeLinecap="round"
                />
              </svg>
            </button>
          </div>
        )}
      </div>
    </header>
  );
}
