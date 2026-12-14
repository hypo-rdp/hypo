import {
  Activity,
  ArrowDown,
  ArrowUp,
  Download,
  Layers,
  Maximize2,
  Minus,
  PanelLeft,
  Radio,
  Settings,
  ShieldAlert,
  ShieldCheck,
  X,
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

  return (
    <header
      onMouseDown={(e) => {
        if ((e.target as HTMLElement).closest('button, input, select')) return;
        windowStartDragging();
      }}
      className="h-11 shrink-0 select-none flex items-center justify-between gap-2 px-3 bg-[#0D101B] border-b border-white/8"
    >
      <div className="flex items-center gap-2 min-w-0">
        <button
          type="button"
          data-testid="mobile-sidebar-toggle"
          onClick={() => setMobileSidebarOpen(!mobileSidebarOpen)}
          className={`md:hidden p-1.5 rounded-lg transition cursor-pointer ${
            mobileSidebarOpen
              ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40'
              : 'text-slate-300 hover:bg-white/10'
          }`}
          title={t('title.sidebar')}
          aria-label={t('title.sidebar')}
        >
          <PanelLeft className="w-4 h-4" />
        </button>

        <img src="./hypo-icon.png" alt="HYPO" className="w-6 h-6 rounded-md shadow-sm shadow-cyan-500/30 shrink-0" />
        <span className="font-extrabold tracking-[0.16em] text-sm bg-gradient-to-r from-cyan-400 to-violet-400 bg-clip-text text-transparent shrink-0">
          HYPO
        </span>

        {connected && (
          <div className="flex items-center gap-1.5 ml-1 px-2 py-0.5 rounded-full bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-xs shrink-0">
            <Radio className="w-3 h-3" />
            <span className="font-medium max-w-[90px] sm:max-w-[120px] truncate">#{roomId}</span>
            <span className="hidden sm:inline text-[10px] uppercase text-emerald-400/75">{activeStrategy}</span>
          </div>
        )}

        {rdpHostGuard.active && (
          <button
            onClick={() => revokeRdpControl(pick('Ended', 'Sonlandırıldı'))}
            className="flex items-center gap-1.5 ml-1 px-2.5 py-0.5 rounded-full bg-red-500/20 border border-red-500/60 text-red-200 text-xs font-bold hover:bg-red-500/30 transition cursor-pointer shadow-[0_0_10px_rgba(239,68,68,0.45)] shrink-0"
            title={pick('Stop RDP (Ctrl+Alt+Esc)', 'RDP Kes (Ctrl+Alt+Esc)')}
          >
            <ShieldAlert className="w-3.5 h-3.5 text-red-400" />
            RDP: {rdpHostGuard.controller_name} · {t('title.rdpStop')}
          </button>
        )}
      </div>

      <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
        {/* Live Network Traffic HUD — hidden on tiny mobile screens to keep RDP clean */}
        {showTrafficHud && (
          <div
            data-testid="titlebar-traffic-hud"
            className="hidden sm:flex items-center gap-2 px-2.5 py-1 rounded-lg bg-[#0A1020] border border-cyan-500/30 text-[11px] font-mono text-slate-200"
          >
            <span className="text-cyan-300 font-bold flex items-center gap-1">
              <Activity className="w-3 h-3" />
              <span className="hidden md:inline">{t('title.traffic')}</span>
            </span>

            {isBroadcaster ? (
              <>
                <span className="text-emerald-300 flex items-center gap-0.5 font-semibold" title="Toplam Giden Yayın Trafiği">
                  <ArrowUp className="w-3 h-3" /> {formatBitrate(networkStats.uploadKbps)}
                </span>

                {viewerCount === 1 ? (
                  <>
                    {networkStats.fps > 0 && (
                      <span className="text-slate-100">{networkStats.fps} FPS</span>
                    )}
                    {networkStats.resolution && (
                      <span className="text-slate-400 hidden lg:inline">{networkStats.resolution}</span>
                    )}
                    <span className={networkStats.rttMs > 120 ? 'text-amber-300' : 'text-emerald-300'}>
                      Ping: {networkStats.rttMs} ms
                    </span>
                  </>
                ) : (
                  <span className="text-slate-400 text-[10px]">
                    ({viewerCount} izleyici)
                  </span>
                )}
              </>
            ) : (
              <>
                <span className="text-sky-300 flex items-center gap-0.5 font-semibold" title="Gelen Yayın Trafiği">
                  <ArrowDown className="w-3 h-3" /> {formatBitrate(networkStats.downloadKbps)}
                </span>
                {networkStats.fps > 0 && (
                  <span className="text-slate-100">{networkStats.fps} FPS</span>
                )}
                {networkStats.resolution && (
                  <span className="text-slate-400 hidden lg:inline">{networkStats.resolution}</span>
                )}
                <span className={networkStats.rttMs > 120 ? 'text-amber-300' : 'text-emerald-300'}>
                  Ping: {networkStats.rttMs} ms
                </span>
                {networkStats.activeVideoCodec && (
                  <span className="text-violet-300 font-semibold hidden xl:inline">
                    {networkStats.activeVideoCodec}
                  </span>
                )}
              </>
            )}
          </div>
        )}

        <button
          onClick={() => setShowSettings(true, 'security')}
          className={`px-2 py-1 rounded-lg text-[11px] font-semibold flex items-center gap-1 transition cursor-pointer ${
            totpStatus.enabled
              ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/40'
              : 'text-slate-400 hover:bg-white/5 hover:text-white'
          }`}
          title="Google Authenticator (2FA)"
        >
          <ShieldCheck className="w-3.5 h-3.5" />
          <span className="hidden sm:inline">2FA</span>
        </button>

        {!isDesktopApp && (
          <a
            data-testid="web-download-windows-btn"
            href={HYPO_RELEASES_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="px-2 py-1 rounded-lg bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-400/40 text-cyan-200 text-[11px] font-bold flex items-center gap-1 transition"
            title={t('title.downloadWindowsTitle')}
          >
            <Download className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">{t('title.downloadWindows')}</span>
          </a>
        )}

        <button
          onClick={() => patchSettings({ ui: { sidebar_collapsed: !settings.ui.sidebar_collapsed } })}
          className={`hidden md:inline-flex p-1.5 rounded-lg transition cursor-pointer ${
            settings.ui.sidebar_collapsed
              ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40'
              : 'text-slate-400 hover:bg-white/5 hover:text-white'
          }`}
          title={t('title.sidebar')}
        >
          <PanelLeft className="w-3.5 h-3.5" />
        </button>

        {isDesktopApp && (
          <button
            onClick={() => toggleOverlay()}
            className={`p-1.5 rounded-lg text-xs flex items-center gap-1 transition cursor-pointer ${
              overlayVisible
                ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40'
                : 'text-slate-400 hover:bg-white/5 hover:text-white'
            }`}
            title={t('title.overlay')}
          >
            <Layers className="w-3.5 h-3.5" />
          </button>
        )}

        <button
          onClick={() => setShowSettings(true)}
          className="p-1.5 rounded-lg text-slate-400 hover:bg-white/5 hover:text-white transition cursor-pointer"
          title={t('title.settings')}
        >
          <Settings className="w-4 h-4" />
        </button>

        {isDesktopApp && (
          <>
            <div className="w-px h-4 bg-white/10 mx-1" />

            <button
              onClick={() => windowMinimize()}
              className="p-1.5 rounded-lg text-slate-400 hover:bg-white/5 hover:text-white transition cursor-pointer"
              title={t('title.minimize')}
            >
              <Minus className="w-4 h-4" />
            </button>
            <button
              onClick={() => windowToggleMaximize()}
              className="p-1.5 rounded-lg text-slate-400 hover:bg-white/5 hover:text-white transition cursor-pointer"
              title={t('title.maximize')}
            >
              <Maximize2 className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={() => windowClose()}
              className="p-1.5 rounded-lg text-slate-400 hover:bg-red-500/20 hover:text-red-300 transition cursor-pointer"
              title={t('title.close')}
            >
              <X className="w-4 h-4" />
            </button>
          </>
        )}
      </div>
    </header>
  );
}
