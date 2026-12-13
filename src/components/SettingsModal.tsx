import { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Copy,
  FolderOpen,
  Globe,
  Headphones,
  KeyRound,
  Keyboard,
  Mic,
  Palette,
  Plus,
  RefreshCw,
  RotateCcw,
  Shield,
  ShieldCheck,
  Sliders,
  Sparkles,
  Trash2,
  Volume2,
  Wifi,
  X,
} from 'lucide-react';
import {
  type AccentTheme,
  type AiDenoiserMode,
  type AppLanguage,
  type HotkeyBinding,
  type HotkeysConfig,
  type IceServerConfig,
  type MultiScreenLayout,
  type ScreenQualityPreset,
  type SignalingStrategy,
  type UiDensity,
  hotkeysCaptureNext,
  isTauriEnv,
  pickDownloadDirectory,
  subscribeNativeEvents,
} from '../bridge/tauri';
import { getLocalizedQualityLabel, useI18n } from '../i18n/translations';
import { DEFAULT_DIRECT_P2P_STUN_SERVERS } from '../net/trysteroEngine';
import { SCREEN_QUALITY_PRESETS } from '../rdp/rdpController';
import { type SettingsTabSection, useAppStore } from '../store/useAppStore';
import { ACCENT_THEMES } from '../utils/uiTheme';

function formatBinding(b: HotkeyBinding): string {
  return [...b.modifiers, b.code].join(' + ');
}

const AI_DENOISERS: Array<{ id: AiDenoiserMode; titleEn: string; titleTr: string }> = [
  { id: 'rnnoise', titleEn: 'RNNoise AI (Recommended)', titleTr: 'RNNoise AI (Önerilen)' },
  { id: 'gtcrn', titleEn: 'GTCRN Deep Learning', titleTr: 'GTCRN Derin Öğrenme' },
  { id: 'speex', titleEn: 'SpeexDSP', titleTr: 'SpeexDSP' },
  { id: 'browser', titleEn: 'Standard', titleTr: 'Standart' },
  { id: 'off', titleEn: 'Off', titleTr: 'Kapalı' },
];

export function SettingsModal() {
  const {
    settings,
    showSettings,
    settingsSection,
    setShowSettings,
    setSettingsSection,
    patchSettings,
    resetSettings,
    setViewerQualityPreset,
    audioInputs,
    audioOutputs,
    refreshAudioDevices,
    micTestEnabled,
    toggleMicTest,
    micLevel,
    totpStatus,
    totpSetupPayload,
    totpAuthError,
    totpBusy,
    vnicStatus,
    relaunchAsAdminForVnic,
    refreshTotpStatus,
    beginTotpSetup,
    cancelTotpSetup,
    confirmTotpSetup,
    disableTotp,
    showToast,
  } = useAppStore();
  const { lang, t, pick } = useI18n();

  const [capturingKey, setCapturingKey] = useState<keyof HotkeysConfig | null>(null);
  const [otpVerifyInput, setOtpVerifyInput] = useState('');
  const [newIceUrl, setNewIceUrl] = useState('');
  const [newIceUser, setNewIceUser] = useState('');
  const [newIcePass, setNewIcePass] = useState('');

  const defaultStunUrlSet = new Set(
    DEFAULT_DIRECT_P2P_STUN_SERVERS.map((s) => s.urls.trim().toLowerCase()),
  );
  const customIceServers = (settings.ice_servers || []).filter(
    (s) => s.urls && !defaultStunUrlSet.has(s.urls.trim().toLowerCase()),
  );
  const hasCustomTurn = customIceServers.some((s) => /^turns?:/i.test(s.urls.trim()));

  const handleAddIceServer = async () => {
    const cleanUrl = newIceUrl.trim();
    if (!/^(stuns?|turns?):/i.test(cleanUrl)) {
      showToast('Geçerli bir stun:, turn: veya turns: adresi girin.');
      return;
    }
    const nextEntry: IceServerConfig = { urls: cleanUrl };
    if (newIceUser.trim()) nextEntry.username = newIceUser.trim();
    if (newIcePass.trim()) nextEntry.credential = newIcePass.trim();
    const existing = (settings.ice_servers || []).filter(
      (s) => s.urls.trim().toLowerCase() !== cleanUrl.toLowerCase(),
    );
    await patchSettings({ ice_servers: [...existing, nextEntry] });
    setNewIceUrl('');
    setNewIceUser('');
    setNewIcePass('');
    showToast('Özel ICE/TURN sunucusu eklendi (yeni bağlantılarda aktif olur).');
  };

  const handleRemoveIceServer = async (urlToRemove: string) => {
    const next = (settings.ice_servers || []).filter(
      (s) => s.urls.trim().toLowerCase() !== urlToRemove.trim().toLowerCase(),
    );
    await patchSettings({ ice_servers: next });
    showToast('Özel ICE sunucusu kaldırıldı.');
  };

  useEffect(() => {
    if (showSettings) {
      refreshAudioDevices();
      refreshTotpStatus();
    }
  }, [showSettings, refreshAudioDevices, refreshTotpStatus]);

  useEffect(() => {
    if (!capturingKey) return;
    let active = true;
    let unsub: (() => void) | null = null;
    subscribeNativeEvents({
      onHotkeyCaptured: async (binding) => {
        if (!active) return;
        await patchSettings({ hotkeys: { [capturingKey]: binding } });
        setCapturingKey(null);
        showToast(`Kısayol: ${formatBinding(binding)}`);
      },
    }).then((fn) => {
      unsub = fn;
    });
    return () => {
      active = false;
      unsub?.();
    };
  }, [capturingKey, patchSettings, showToast]);

  if (!showSettings) return null;

  const handlePickDownloadDir = async () => {
    const dir = await pickDownloadDirectory();
    if (dir) {
      await patchSettings({ files: { download_dir: dir } });
    }
  };

  const handleConfirmTotp = async (e: React.FormEvent) => {
    e.preventDefault();
    const ok = await confirmTotpSetup(otpVerifyInput);
    if (ok) setOtpVerifyInput('');
  };

  const meterPct = Math.min(100, Math.round(micLevel * 380));

  const navItems: Array<[SettingsTabSection, string, typeof Wifi]> = [
    ['network', t('settings.tabGeneral'), Wifi],
    ['security', t('settings.tabSecurity'), KeyRound],
    ['audio', t('settings.tabAudio'), Sliders],
    ['ui', t('settings.tabUi'), Palette],
    ['hotkeys', t('settings.tabHotkeys'), Keyboard],
    ['rdp_files', t('settings.tabRdpFiles'), Shield],
  ];

  const renderLanguageSelector = () => (
    <div className="space-y-1.5 pb-3 border-b border-white/8">
      <label className="text-slate-300 font-semibold flex items-center gap-1.5">
        <Globe className="w-3.5 h-3.5 text-cyan-400" />
        {t('settings.language')}
      </label>
      <div className="grid grid-cols-2 gap-2">
        {(
          [
            ['en', 'English (Default)'],
            ['tr', 'Türkçe'],
          ] as Array<[AppLanguage, string]>
        ).map(([code, label]) => {
          const active = lang === code;
          return (
            <button
              key={code}
              type="button"
              data-testid={`settings-lang-${code}`}
              onClick={() => patchSettings({ ui: { language: code } })}
              className={`py-2 px-3 rounded-xl border text-xs font-bold transition cursor-pointer ${
                active
                  ? 'bg-cyan-500/20 border-cyan-400/60 text-cyan-200'
                  : 'bg-[#090B12] border-white/10 text-slate-400 hover:bg-white/5 hover:text-white'
              }`}
            >
              {label}
            </button>
          );
        })}
      </div>
      <div className="text-[10px] text-slate-400">{t('settings.languageDesc')}</div>
    </div>
  );

  return (
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-2 sm:p-4">
      <div className="w-full max-w-3xl h-[88vh] sm:h-[600px] rounded-2xl bg-[#101420] border border-white/12 shadow-2xl flex flex-col sm:flex-row overflow-hidden">
        {/* Left Nav (Desktop) / Top Horizontal Tabs (Mobile) */}
        <div className="w-full sm:w-48 shrink-0 bg-[#0B0E17] border-b sm:border-b-0 sm:border-r border-white/8 p-2.5 sm:p-3 flex flex-col justify-between gap-2">
          <div className="space-y-1">
            <div className="px-2 py-1 sm:px-2.5 sm:py-2 flex items-center justify-between">
              <span className="text-xs font-extrabold tracking-widest text-cyan-400 uppercase">
                {t('settings.title')}
              </span>
              <button
                onClick={() => setShowSettings(false)}
                aria-label={t('settings.close')}
                className="sm:hidden p-1 rounded-lg text-slate-400 hover:bg-white/10 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex sm:flex-col gap-1 overflow-x-auto pb-1 sm:pb-0">
              {navItems.map(([id, label, Icon]) => (
                <button
                  key={id}
                  onClick={() => setSettingsSection(id)}
                  className={`shrink-0 sm:w-full px-2.5 sm:px-3 py-1.5 sm:py-2 rounded-lg text-[11px] sm:text-xs font-semibold flex items-center justify-between gap-2 transition cursor-pointer ${
                    settingsSection === id
                      ? 'bg-cyan-500/15 text-cyan-300 border border-cyan-500/30'
                      : 'text-slate-400 hover:bg-white/5 hover:text-white'
                  }`}
                >
                  <span className="flex items-center gap-1.5 sm:gap-2">
                    <Icon className="w-3.5 h-3.5" />
                    {label}
                  </span>
                  {id === 'security' && totpStatus.enabled && (
                    <span className="w-2 h-2 rounded-full bg-emerald-400" />
                  )}
                </button>
              ))}
            </div>
          </div>

          <button
            onClick={() => resetSettings().then(() => showToast(pick('Settings reset to defaults', 'Ayarlar sıfırlandı')))}
            className="hidden sm:flex w-full px-3 py-2 rounded-lg text-xs text-slate-400 hover:bg-red-500/15 hover:text-red-300 items-center gap-2 cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5" /> {t('settings.reset')}
          </button>
        </div>

        {/* Right Content */}
        <div className="flex-1 flex flex-col min-w-0 min-h-0">
          <div className="hidden sm:flex h-12 px-5 border-b border-white/8 items-center justify-between shrink-0">
            <h3 className="text-sm font-bold text-white">
              {settingsSection === 'network' && t('settings.tabGeneral')}
              {settingsSection === 'security' && 'Google Authenticator (2FA)'}
              {settingsSection === 'ui' && t('settings.tabUi')}
              {settingsSection === 'audio' && t('settings.tabAudio')}
              {settingsSection === 'hotkeys' && t('settings.tabHotkeys')}
              {settingsSection === 'rdp_files' && t('settings.tabRdpFiles')}
            </h3>
            <button
              onClick={() => setShowSettings(false)}
              aria-label={t('settings.close')}
              className="p-1.5 rounded-lg text-slate-400 hover:bg-white/10 hover:text-white cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4 text-xs">
            {/* GENERAL */}
            {settingsSection === 'network' && (
              <>
                {renderLanguageSelector()}

                <div className="space-y-1.5">
                  <label className="block text-slate-300 font-semibold">
                    {pick('Display Name', 'Kullanıcı Adı')}
                  </label>
                  <input
                    value={settings.nickname}
                    onChange={(e) => patchSettings({ nickname: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg bg-[#090B12] border border-white/10 text-white focus:outline-none focus:border-cyan-400"
                  />
                </div>

                {/* Startup, Auto-Join Last Room & Auto-Share Last Ports */}
                <div className="space-y-2.5 pt-3 border-t border-white/8">
                  <label className="block text-slate-300 font-semibold">
                    {pick('Startup & Auto-Connect', 'Başlangıç & Otomatik Bağlantı')}
                  </label>
                  <div className="p-3 rounded-xl bg-[#090B12] border border-white/8 space-y-2.5">
                    <label className="flex items-center justify-between gap-3 text-slate-200 cursor-pointer">
                      <div>
                        <div className="font-semibold">
                          {pick('Start automatically with Windows', 'PC açıldığında otomatik başlat')}
                        </div>
                        <div className="text-[10px] text-slate-400">
                          {pick(
                            'Launches HYPO automatically in the background when Windows signs in',
                            'Windows oturumu açıldığında HYPO arka planda otomatik çalışır',
                          )}
                        </div>
                      </div>
                      <input
                        data-testid="settings-auto-start-toggle"
                        type="checkbox"
                        checked={Boolean(settings.auto_start_with_windows)}
                        onChange={(e) =>
                          patchSettings({ auto_start_with_windows: e.target.checked }).catch((err) =>
                            showToast(
                              `${pick('Failed to save startup setting', 'Başlangıç ayarı kaydedilemedi')}: ${err instanceof Error ? err.message : String(err)}`,
                            ),
                          )
                        }
                        className="accent-cyan-400 shrink-0"
                      />
                    </label>

                    <label className="flex items-center justify-between gap-3 text-slate-200 pt-2 border-t border-white/6 cursor-pointer">
                      <div>
                        <div className="font-semibold">
                          {pick('Auto-join last room on launch', 'Son bağlanılan odaya otomatik gir')}
                        </div>
                        <div className="text-[10px] text-slate-400">
                          {pick(
                            'Automatically requests entry if peers are present, or connects directly when empty',
                            'Odada başkası varsa otomatik katılım isteği gönderir; oda boşsa doğrudan bağlanır',
                          )}
                          {settings.last_room ? ` (#${settings.last_room})` : ''}
                        </div>
                      </div>
                      <input
                        data-testid="settings-auto-join-toggle"
                        type="checkbox"
                        checked={settings.auto_join_last_room !== false}
                        onChange={(e) => patchSettings({ auto_join_last_room: e.target.checked })}
                        className="accent-cyan-400 shrink-0"
                      />
                    </label>

                    <label className="flex items-center justify-between gap-3 text-slate-200 pt-2 border-t border-white/6 cursor-pointer">
                      <div>
                        <div className="font-semibold">
                          {pick('Auto-share saved local ports', 'Son paylaşılan portları otomatik paylaş')}
                        </div>
                        <div className="text-[10px] text-slate-400">
                          {pick(
                            'Automatically re-exposes previously shared local ports once admitted to the room',
                            'Odaya giriş onaylandığında önceki paylaşılan yerel portlar otomatik açılır',
                          )}
                        </div>
                        {(settings.saved_shared_ports?.length ?? 0) > 0 && (
                          <div className="flex flex-wrap gap-1 pt-1">
                            {settings.saved_shared_ports!.map((sp) => (
                              <span
                                key={`saved-port-${sp.port}`}
                                className="px-1.5 py-0.5 rounded bg-cyan-500/15 border border-cyan-400/30 text-[10px] font-mono text-cyan-200"
                              >
                                :{sp.port} {sp.label}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                      <input
                        data-testid="settings-auto-share-ports-toggle"
                        type="checkbox"
                        checked={settings.auto_share_last_ports !== false}
                        onChange={(e) => patchSettings({ auto_share_last_ports: e.target.checked })}
                        className="accent-emerald-400 shrink-0"
                      />
                    </label>
                  </div>
                </div>

                <div className="space-y-2 pt-3 border-t border-white/8">
                  <label className="block text-slate-300 font-semibold">
                    {pick('Signaling Protocol', 'Sinyal Protokolü')}
                  </label>
                  <div className="flex gap-2">
                    {(['nostr', 'mqtt', 'torrent'] as SignalingStrategy[]).map((s) => (
                      <button
                        key={s}
                        onClick={() => patchSettings({ signaling_strategy: s })}
                        className={`flex-1 py-2 rounded-lg uppercase font-bold cursor-pointer ${
                          settings.signaling_strategy === s
                            ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-400/50'
                            : 'bg-white/5 text-slate-400 border border-white/5'
                        }`}
                      >
                        {s}
                      </button>
                    ))}
                  </div>
                  <label className="flex items-center gap-2 text-slate-300 pt-1 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={settings.auto_failover}
                      onChange={(e) => patchSettings({ auto_failover: e.target.checked })}
                      className="accent-cyan-400"
                    />
                    {pick('Automatic signaling failover', 'Otomatik yedek geçiş')}
                  </label>
                </div>

                {/* Direct P2P & Optional Custom STUN/TURN */}
                <div className="space-y-2.5 pt-3 border-t border-white/8">
                  <div className="flex items-center justify-between gap-2">
                    <label className="block text-slate-300 font-semibold">
                      {pick('Direct P2P & Custom TURN (Optional)', 'Doğrudan P2P & Özel TURN (İsteğe Bağlı)')}
                    </label>
                    <span
                      data-testid="p2p-turn-mode-badge"
                      className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                        hasCustomTurn
                          ? 'bg-amber-500/15 text-amber-300 border-amber-400/35'
                          : 'bg-emerald-500/15 text-emerald-300 border-emerald-400/35'
                      }`}
                    >
                      {hasCustomTurn
                        ? pick('P2P + Custom TURN Fallback', 'P2P + Özel TURN Yedek')
                        : pick('100% Direct P2P (TURN Off)', '%100 Doğrudan P2P (TURN Kapalı)')}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-400 leading-relaxed">
                    {pick(
                      'By default, only fast STUN (Cloudflare & Google) is used so traffic flows 100% direct P2P between devices. Behind strict mobile/corporate NAT, you may add your own custom TURN server — TURN is never used when direct P2P succeeds.',
                      'Varsayılan olarak yalnızca hızlı STUN (Cloudflare & Google) kullanılır ve trafik iki cihaz arasında doğrudan P2P akar. Katı mobil/şirket NAT arkasındaysanız kendi özel TURN sunucunuzu ekleyebilirsiniz — doğrudan P2P mümkünken TURN kullanılmaz.',
                    )}
                  </p>

                  {customIceServers.length > 0 && (
                    <div className="space-y-1.5">
                      {customIceServers.map((srv) => (
                        <div
                          key={`${srv.urls}-${srv.username ?? ''}`}
                          className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-[#090B12] border border-white/10"
                        >
                          <div className="min-w-0">
                            <div className="font-mono text-[11px] text-cyan-300 truncate">{srv.urls}</div>
                            {srv.username && (
                              <div className="text-[10px] text-slate-500 truncate">
                                {pick('User', 'Kullanıcı')}: {srv.username}
                              </div>
                            )}
                          </div>
                          <button
                            type="button"
                            onClick={() => handleRemoveIceServer(srv.urls)}
                            className="p-1 rounded hover:bg-red-500/20 text-slate-400 hover:text-red-300 cursor-pointer shrink-0"
                            title={pick('Remove server', 'Sunucuyu Kaldır')}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="p-3 rounded-xl bg-[#090B12] border border-white/8 space-y-2">
                    <input
                      data-testid="custom-ice-url-input"
                      value={newIceUrl}
                      onChange={(e) => setNewIceUrl(e.target.value)}
                      placeholder={pick('turn:yourserver.com:3478 or turns:yourserver.com:443', 'turn:sunucunuz.com:3478 veya turns:sunucunuz.com:443')}
                      className="w-full px-2.5 py-1.5 rounded-lg bg-[#111624] border border-white/10 text-white font-mono text-[11px] focus:outline-none focus:border-cyan-400"
                    />
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        data-testid="custom-ice-user-input"
                        value={newIceUser}
                        onChange={(e) => setNewIceUser(e.target.value)}
                        placeholder={pick('Username (optional)', 'Kullanıcı adı (isteğe bağlı)')}
                        className="px-2.5 py-1.5 rounded-lg bg-[#111624] border border-white/10 text-white text-[11px] focus:outline-none focus:border-cyan-400"
                      />
                      <input
                        data-testid="custom-ice-pass-input"
                        type="password"
                        value={newIcePass}
                        onChange={(e) => setNewIcePass(e.target.value)}
                        placeholder={pick('Password / Credential', 'Şifre / Credential')}
                        className="px-2.5 py-1.5 rounded-lg bg-[#111624] border border-white/10 text-white text-[11px] focus:outline-none focus:border-cyan-400"
                      />
                    </div>
                    <button
                      type="button"
                      data-testid="add-ice-server-btn"
                      onClick={handleAddIceServer}
                      className="px-3 py-1.5 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-400/40 text-cyan-200 font-bold text-[11px] inline-flex items-center gap-1.5 cursor-pointer transition"
                    >
                      <Plus className="w-3.5 h-3.5" /> {pick('Add Custom STUN/TURN', 'Özel STUN/TURN Ekle')}
                    </button>
                  </div>
                </div>
              </>
            )}

            {/* GOOGLE AUTHENTICATOR (2FA) */}
            {settingsSection === 'security' && (
              <div className="space-y-4">
                {totpStatus.enabled ? (
                  <>
                    <div className="p-4 rounded-xl bg-emerald-500/10 border border-emerald-500/40 flex items-center justify-between gap-3">
                      <div className="flex items-center gap-2.5">
                        <CheckCircle2 className="w-5 h-5 text-emerald-400" />
                        <div>
                          <div className="text-sm font-bold text-white">
                            {pick('Google Authenticator Connected', 'Google Authenticator Bağlı')}
                          </div>
                          <div className="text-[11px] text-emerald-300/80">
                            {pick('Unattended remote access is active', 'Gözetimsiz uzaktan erişim aktif')}
                          </div>
                        </div>
                      </div>
                      <button
                        disabled={totpBusy}
                        onClick={() => disableTotp()}
                        className="px-3 py-1.5 rounded-lg bg-red-500/20 hover:bg-red-500/35 border border-red-500/40 text-red-200 font-bold cursor-pointer disabled:opacity-50"
                      >
                        {pick('Unlink', 'Bağlantıyı Kaldır')}
                      </button>
                    </div>

                    <div className="p-4 rounded-xl bg-[#0B0E18] border border-white/8 space-y-3">
                      <label className="flex items-center justify-between text-slate-200 cursor-pointer">
                        <span>{pick('Unattended Screen Share', 'Gözetimsiz Ekran Paylaşımı')}</span>
                        <input
                          type="checkbox"
                          checked={settings.security.allow_unattended_screen}
                          onChange={(e) =>
                            patchSettings({ security: { allow_unattended_screen: e.target.checked } })
                          }
                          className="accent-emerald-400"
                        />
                      </label>
                      <label className="flex items-center justify-between text-slate-200 cursor-pointer">
                        <span>{pick('Unattended RDP Control', 'Gözetimsiz RDP Kontrolü')}</span>
                        <input
                          type="checkbox"
                          checked={settings.security.allow_unattended_rdp}
                          onChange={(e) =>
                            patchSettings({ security: { allow_unattended_rdp: e.target.checked } })
                          }
                          className="accent-emerald-400"
                        />
                      </label>
                      <label className="flex items-center justify-between text-slate-200 cursor-pointer">
                        <span>{pick('Unattended Room Entry (Waiting Room)', 'Gözetimsiz Oda Girişi (Bekleme Odası)')}</span>
                        <input
                          type="checkbox"
                          checked={settings.security.allow_unattended_room_join}
                          onChange={(e) =>
                            patchSettings({ security: { allow_unattended_room_join: e.target.checked } })
                          }
                          className="accent-emerald-400"
                        />
                      </label>
                    </div>
                  </>
                ) : totpSetupPayload ? (
                  <div className="p-4 rounded-xl bg-[#0B0E18] border border-cyan-500/35 space-y-4">
                    <div className="flex flex-col sm:flex-row items-center gap-5">
                      <div
                        className="p-2.5 rounded-xl bg-white shrink-0 shadow-lg"
                        dangerouslySetInnerHTML={{ __html: totpSetupPayload.qr_svg }}
                      />
                      <div className="flex-1 space-y-3 w-full">
                        <div className="text-sm font-bold text-white">
                          {pick('Scan QR with Google Authenticator', 'Google Authenticator ile QR Okutun')}
                        </div>

                        <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-[#131828] border border-white/10">
                          <code className="text-xs font-mono text-cyan-300 flex-1 break-all">
                            {totpSetupPayload.manual_key}
                          </code>
                          <button
                            onClick={() =>
                              navigator.clipboard
                                .writeText(totpSetupPayload.manual_key)
                                .then(() => showToast(pick('Key copied', 'Anahtar kopyalandı')))
                            }
                            className="p-1 rounded hover:bg-white/10 text-slate-300 cursor-pointer"
                            title={pick('Copy Key', 'Anahtarı Kopyala')}
                          >
                            <Copy className="w-3.5 h-3.5" />
                          </button>
                        </div>

                        <form onSubmit={handleConfirmTotp} className="space-y-2">
                          <input
                            value={otpVerifyInput}
                            onChange={(e) => setOtpVerifyInput(e.target.value.replace(/\D/g, '').slice(0, 6))}
                            placeholder={pick('6-digit code', '6 haneli kod')}
                            inputMode="numeric"
                            maxLength={6}
                            className="w-full px-3 py-2 rounded-lg bg-[#090B12] border border-white/15 text-center font-mono text-base tracking-[0.35em] text-white focus:outline-none focus:border-emerald-400"
                          />
                          {totpAuthError && (
                            <div className="text-xs text-red-300 font-semibold">{totpAuthError}</div>
                          )}
                          <div className="flex gap-2">
                            <button
                              type="button"
                              onClick={() => {
                                cancelTotpSetup();
                                setOtpVerifyInput('');
                              }}
                              className="flex-1 py-2 rounded-lg bg-white/5 hover:bg-white/10 text-slate-300 font-semibold cursor-pointer"
                            >
                              {pick('Cancel', 'İptal')}
                            </button>
                            <button
                              type="submit"
                              disabled={totpBusy || otpVerifyInput.length !== 6}
                              className="flex-1 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-extrabold disabled:opacity-40 cursor-pointer"
                            >
                              {pick('Verify & Link', 'Doğrula ve Bağla')}
                            </button>
                          </div>
                        </form>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="p-5 rounded-xl bg-[#0B0E18] border border-white/10 flex flex-col items-center text-center gap-3">
                    <div className="p-3 rounded-2xl bg-cyan-500/15 border border-cyan-400/30">
                      <ShieldCheck className="w-7 h-7 text-cyan-300" />
                    </div>
                    <div className="text-sm font-bold text-white">
                      {pick('Link Google Authenticator', 'Google Authenticator Bağla')}
                    </div>
                    <button
                      disabled={totpBusy}
                      onClick={() => beginTotpSetup()}
                      className="px-5 py-2 rounded-xl bg-gradient-to-r from-emerald-400 to-cyan-400 text-slate-950 font-extrabold text-xs flex items-center gap-1.5 cursor-pointer hover:brightness-110 disabled:opacity-50"
                    >
                      <KeyRound className="w-4 h-4" />
                      {pick('Generate QR Code', 'QR Kodu Oluştur')}
                    </button>
                    {totpAuthError && <div className="text-xs text-red-300">{totpAuthError}</div>}
                  </div>
                )}
              </div>
            )}

            {/* APPEARANCE */}
            {settingsSection === 'ui' && (
              <div className="space-y-4">
                {renderLanguageSelector()}

                <div className="space-y-2">
                  <label className="block text-slate-300 font-semibold">{pick('Theme', 'Tema')}</label>
                  <div className="grid grid-cols-5 gap-2">
                    {(Object.keys(ACCENT_THEMES) as AccentTheme[]).map((key) => {
                      const t = ACCENT_THEMES[key];
                      const active = settings.ui.accent_theme === key;
                      return (
                        <button
                          key={key}
                          onClick={() => patchSettings({ ui: { accent_theme: key } })}
                          className={`p-2 rounded-xl border text-center transition cursor-pointer ${
                            active ? 'bg-white/10' : 'bg-[#090B12] border-white/8 hover:bg-white/5'
                          }`}
                          style={active ? { borderColor: t.primary } : undefined}
                        >
                          <div
                            className="w-5 h-5 mx-auto rounded-full mb-1"
                            style={{ background: `linear-gradient(135deg, ${t.primary}, ${t.secondary})` }}
                          />
                          <div className="text-[11px] font-semibold text-slate-200">{t.name.split(' ')[0]}</div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3 pt-2 border-t border-white/8">
                  <div className="space-y-1.5">
                    <label className="block text-slate-300 font-semibold">{pick('Font Scale', 'Yazı Ölçeği')}</label>
                    <div className="flex gap-1.5">
                      {[85, 100, 115, 125].map((sc) => (
                        <button
                          key={sc}
                          onClick={() => patchSettings({ ui: { font_scale: sc } })}
                          className={`flex-1 py-1.5 rounded-lg font-mono font-bold cursor-pointer ${
                            settings.ui.font_scale === sc
                              ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-400/50'
                              : 'bg-white/5 text-slate-400 border border-white/5'
                          }`}
                        >
                          {sc}%
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <label className="block text-slate-300 font-semibold">{pick('Density', 'Yoğunluk')}</label>
                    <div className="flex gap-1.5">
                      {(
                        [
                          ['compact', pick('Compact', 'Kompakt')],
                          ['comfortable', pick('Balanced', 'Dengeli')],
                          ['spacious', pick('Spacious', 'Geniş')],
                        ] as Array<[UiDensity, string]>
                      ).map(([id, lbl]) => (
                        <button
                          key={id}
                          onClick={() => patchSettings({ ui: { density: id } })}
                          className={`flex-1 py-1.5 rounded-lg font-semibold cursor-pointer ${
                            settings.ui.density === id
                              ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-400/50'
                              : 'bg-white/5 text-slate-400 border border-white/5'
                          }`}
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3 pt-2 border-t border-white/8">
                  <div className="space-y-1.5">
                    <label className="block text-slate-300 font-semibold">{pick('Sidebar Position', 'Kenar Çubuğu')}</label>
                    <div className="flex gap-2">
                      {(
                        [
                          ['left', pick('Left', 'Sol')],
                          ['right', pick('Right', 'Sağ')],
                        ] as const
                      ).map(([pos, lbl]) => (
                        <button
                          key={pos}
                          onClick={() => patchSettings({ ui: { sidebar_position: pos } })}
                          className={`flex-1 py-1.5 rounded-lg font-semibold cursor-pointer ${
                            settings.ui.sidebar_position === pos
                              ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-400/50'
                              : 'bg-white/5 text-slate-400 border border-white/5'
                          }`}
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <label className="block text-slate-300 font-semibold">{pick('Multi-Monitor', 'Çoklu Ekran')}</label>
                    <div className="flex gap-1.5">
                      {(
                        [
                          ['side_by_side', pick('Side by Side', 'Yan Yana')],
                          ['stacked', pick('Stacked', 'Alt Alta')],
                          ['grid', pick('Grid', 'Izgara')],
                        ] as Array<[MultiScreenLayout, string]>
                      ).map(([lay, lbl]) => (
                        <button
                          key={lay}
                          onClick={() => patchSettings({ ui: { multi_screen_layout: lay } })}
                          className={`flex-1 py-1.5 rounded-lg font-semibold cursor-pointer ${
                            settings.ui.multi_screen_layout === lay
                              ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-400/50'
                              : 'bg-white/5 text-slate-400 border border-white/5'
                          }`}
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="space-y-2.5 pt-2 border-t border-white/8">
                  <label className="flex items-center justify-between text-slate-200 cursor-pointer">
                    <span>{pick('Ask before watching remote screen', 'Ekran izleme onayı sor')}</span>
                    <input
                      type="checkbox"
                      checked={settings.ui.require_watch_approval}
                      onChange={(e) => patchSettings({ ui: { require_watch_approval: e.target.checked } })}
                      className="accent-cyan-400"
                    />
                  </label>
                  <label className="flex items-center justify-between text-slate-200 cursor-pointer">
                    <span>{pick('Collapse sidebar', 'Kenar çubuğunu gizle')}</span>
                    <input
                      type="checkbox"
                      checked={settings.ui.sidebar_collapsed}
                      onChange={(e) => patchSettings({ ui: { sidebar_collapsed: e.target.checked } })}
                      className="accent-cyan-400"
                    />
                  </label>
                </div>
              </div>
            )}

            {/* AUDIO */}
            {settingsSection === 'audio' && (
              <>
                <div className="p-3.5 rounded-xl bg-[#0B0E18] border border-white/8 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-white flex items-center gap-1.5">
                      <Headphones className="w-4 h-4 text-cyan-400" /> {pick('Devices', 'Cihazlar')}
                    </span>
                    <button
                      onClick={() => refreshAudioDevices()}
                      className="px-2 py-1 rounded-md bg-white/5 hover:bg-white/10 text-slate-300 flex items-center gap-1 cursor-pointer"
                    >
                      <RefreshCw className="w-3 h-3" /> {pick('Refresh', 'Yenile')}
                    </button>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <label className="space-y-1">
                      <span className="text-slate-300 font-semibold flex items-center gap-1">
                        <Mic className="w-3.5 h-3.5 text-emerald-400" /> {pick('Microphone (Input)', 'Mikrofon (Giriş)')}
                      </span>
                      <select
                        value={settings.audio.input_device_id}
                        onChange={(e) => patchSettings({ audio: { input_device_id: e.target.value } })}
                        className="w-full px-2.5 py-2 rounded-lg bg-[#131828] border border-white/10 text-white"
                      >
                        <option value="default">{pick('Default', 'Varsayılan')}</option>
                        {audioInputs.map((d) => (
                          <option key={d.deviceId} value={d.deviceId}>
                            {d.label}
                          </option>
                        ))}
                      </select>
                    </label>

                    <label className="space-y-1">
                      <span className="text-slate-300 font-semibold flex items-center gap-1">
                        <Volume2 className="w-3.5 h-3.5 text-violet-400" /> {pick('Headphones / Speaker (Output)', 'Kulaklık / Hoparlör (Çıkış)')}
                      </span>
                      <select
                        value={settings.audio.output_device_id}
                        onChange={(e) => patchSettings({ audio: { output_device_id: e.target.value } })}
                        className="w-full px-2.5 py-2 rounded-lg bg-[#131828] border border-white/10 text-white"
                      >
                        <option value="default">{pick('Default', 'Varsayılan')}</option>
                        {audioOutputs.map((d) => (
                          <option key={d.deviceId} value={d.deviceId}>
                            {d.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>

                  <div className="flex items-center gap-3">
                    <button
                      onClick={() => toggleMicTest()}
                      className={`px-3 py-1.5 rounded-lg font-bold transition cursor-pointer shrink-0 ${
                        micTestEnabled
                          ? 'bg-emerald-500/25 border border-emerald-400 text-emerald-200'
                          : 'bg-white/8 hover:bg-white/15 text-slate-200'
                      }`}
                    >
                      {micTestEnabled ? pick('Stop', 'Durdur') : pick('Mic Test', 'Mikrofon Testi')}
                    </button>
                    <div className="flex-1 h-2 rounded-full bg-white/8 overflow-hidden">
                      <div
                        className="h-full bg-gradient-to-r from-emerald-400 via-cyan-400 to-amber-400 transition-all duration-75"
                        style={{ width: `${meterPct}%` }}
                      />
                    </div>
                  </div>
                </div>

                <div className="p-3.5 rounded-xl bg-[#0B0E18] border border-cyan-500/25 space-y-2">
                  <div className="font-bold text-white flex items-center gap-1.5">
                    <Sparkles className="w-3.5 h-3.5 text-cyan-400" /> {pick('Noise Suppression', 'Gürültü Engelleme')}
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5">
                    {AI_DENOISERS.map((opt) => (
                      <button
                        key={opt.id}
                        onClick={() => patchSettings({ audio: { ai_denoiser: opt.id } })}
                        className={`px-2.5 py-2 rounded-lg border text-left font-semibold cursor-pointer transition ${
                          settings.audio.ai_denoiser === opt.id
                            ? 'bg-cyan-500/15 border-cyan-400/60 text-cyan-200'
                            : 'bg-[#121726] border-white/5 text-slate-400 hover:text-white'
                        }`}
                      >
                        {lang === 'tr' ? opt.titleTr : opt.titleEn}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="p-3.5 rounded-xl bg-[#0B0E18] border border-white/8 space-y-3">
                  <div className="flex gap-2">
                    {(['vad', 'ptt'] as const).map((mode) => (
                      <button
                        key={mode}
                        onClick={() => patchSettings({ audio: { input_mode: mode } })}
                        className={`flex-1 py-1.5 rounded-lg font-bold cursor-pointer ${
                          settings.audio.input_mode === mode
                            ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-400/50'
                            : 'bg-white/5 text-slate-400 border border-white/5'
                        }`}
                      >
                        {mode === 'vad' ? pick('Automatic (VAD)', 'Otomatik (VAD)') : pick('Push-to-Talk (PTT)', 'Bas-Konuş (PTT)')}
                      </button>
                    ))}
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <label className="space-y-1">
                      <div className="flex justify-between text-slate-300">
                        <span>{pick('Microphone', 'Mikrofon')}</span>
                        <span>{Math.round(settings.audio.input_gain * 100)}%</span>
                      </div>
                      <input
                        type="range"
                        min={0.2}
                        max={2.5}
                        step={0.05}
                        value={settings.audio.input_gain}
                        onChange={(e) => patchSettings({ audio: { input_gain: parseFloat(e.target.value) } })}
                        className="w-full accent-cyan-400"
                      />
                    </label>
                    <label className="space-y-1">
                      <div className="flex justify-between text-slate-300">
                        <span>{pick('Output', 'Çıkış')}</span>
                        <span>{Math.round(settings.audio.output_volume * 100)}%</span>
                      </div>
                      <input
                        type="range"
                        min={0.1}
                        max={2.0}
                        step={0.05}
                        value={settings.audio.output_volume}
                        onChange={(e) => patchSettings({ audio: { output_volume: parseFloat(e.target.value) } })}
                        className="w-full accent-violet-400"
                      />
                    </label>
                  </div>

                  <div className="grid grid-cols-2 gap-2.5 pt-1 border-t border-white/5">
                    <label className="flex items-center justify-between text-slate-300 cursor-pointer">
                      <span>Noise Gate</span>
                      <input
                        type="checkbox"
                        checked={settings.audio.noise_gate_enabled}
                        onChange={(e) => patchSettings({ audio: { noise_gate_enabled: e.target.checked } })}
                        className="accent-cyan-400"
                      />
                    </label>
                    <label className="flex items-center justify-between text-slate-300 cursor-pointer">
                      <span>High-Pass ({settings.audio.highpass_freq_hz} Hz)</span>
                      <input
                        type="checkbox"
                        checked={settings.audio.highpass_enabled}
                        onChange={(e) => patchSettings({ audio: { highpass_enabled: e.target.checked } })}
                        className="accent-cyan-400"
                      />
                    </label>
                    <label className="flex items-center justify-between text-slate-300 cursor-pointer">
                      <span>{pick('Echo Cancellation', 'Yankı Engelleme')}</span>
                      <input
                        type="checkbox"
                        checked={settings.audio.echo_cancellation}
                        onChange={(e) => patchSettings({ audio: { echo_cancellation: e.target.checked } })}
                        className="accent-cyan-400"
                      />
                    </label>
                    <label className="flex items-center justify-between text-slate-300 cursor-pointer">
                      <span>{pick('Auto Gain (AGC)', 'Otomatik Kazanç')}</span>
                      <input
                        type="checkbox"
                        checked={settings.audio.auto_gain_control}
                        onChange={(e) => patchSettings({ audio: { auto_gain_control: e.target.checked } })}
                        className="accent-cyan-400"
                      />
                    </label>
                    <label className="flex items-center justify-between text-slate-300 cursor-pointer">
                      <span>Limiter</span>
                      <input
                        type="checkbox"
                        checked={settings.audio.limiter_enabled}
                        onChange={(e) => patchSettings({ audio: { limiter_enabled: e.target.checked } })}
                        className="accent-cyan-400"
                      />
                    </label>
                    <label className="flex items-center justify-between text-slate-300 cursor-pointer">
                      <span>Auto-Ducking</span>
                      <input
                        type="checkbox"
                        checked={settings.audio.ducking_enabled}
                        onChange={(e) => patchSettings({ audio: { ducking_enabled: e.target.checked } })}
                        className="accent-cyan-400"
                      />
                    </label>
                  </div>
                </div>
              </>
            )}

            {/* HOTKEYS */}
            {settingsSection === 'hotkeys' && (
              <div className="space-y-2">
                {(
                  [
                    ['ptt', pick('Push-to-Talk (PTT)', 'Bas-Konuş (PTT)')],
                    ['whisper', pick('Whisper', 'Fısıldama')],
                    ['toggle_mute', pick('Mute Microphone', 'Mikrofon')],
                    ['toggle_deafen', pick('Deafen Audio', 'Kulaklık')],
                    ['toggle_clutch', 'Clutch'],
                    ['toggle_overlay', 'Overlay'],
                  ] as const
                ).map(([key, label]) => (
                  <div
                    key={key}
                    className="flex items-center justify-between px-3.5 py-2 rounded-xl bg-[#090B12] border border-white/8"
                  >
                    <span className="text-slate-200 font-medium">{label}</span>
                    <button
                      onClick={() => {
                        setCapturingKey(key);
                        hotkeysCaptureNext();
                      }}
                      className={`px-3 py-1 rounded-lg font-mono text-xs cursor-pointer ${
                        capturingKey === key
                          ? 'bg-amber-500/25 text-amber-300 border border-amber-400/60 animate-pulse'
                          : 'bg-white/8 text-cyan-300 hover:bg-white/15'
                      }`}
                    >
                      {capturingKey === key ? pick('Press any key...', 'Tuşa Basın...') : formatBinding(settings.hotkeys[key])}
                    </button>
                  </div>
                ))}

                <div className="px-3.5 py-2 rounded-xl bg-red-500/10 border border-red-500/30 text-red-200 flex items-center justify-between">
                  <span>{pick('RDP Emergency Kill-Switch', 'RDP Acil Kesme')}</span>
                  <kbd className="font-mono font-bold">Ctrl + Alt + Esc</kbd>
                </div>
              </div>
            )}

            {/* RDP & FILES */}
            {settingsSection === 'rdp_files' && (
              <div className="space-y-3.5">
                <label className="flex items-center justify-between gap-2 text-slate-200">
                  <span>{pick('Default Watch Quality (Client)', 'Varsayılan İzleme Kalitesi (İstemci)')}</span>
                  <select
                    data-testid="settings-quality-preset-select"
                    value={settings.rdp.quality_preset || 'smooth'}
                    onChange={(e) =>
                      void setViewerQualityPreset(e.target.value as ScreenQualityPreset)
                    }
                    className="bg-[#090B12] px-2.5 py-1.5 rounded-lg border border-white/10 text-emerald-300 font-semibold max-w-[230px]"
                  >
                    {Object.values(SCREEN_QUALITY_PRESETS).map((p) => (
                      <option key={p.id} value={p.id}>
                        {getLocalizedQualityLabel(p.id, lang)}
                      </option>
                    ))}
                  </select>
                </label>

                <label
                  className="flex items-center justify-between gap-3 text-slate-200 cursor-pointer"
                  title={pick(
                    'Requests 8-12 Mbps high bandwidth and locked 60 FPS for fast-motion gaming and video',
                    'İzleyici (istemci) olarak yüksek hareketli oyun ve videolar için 8-12 Mbps yüksek bant genişliği ve kilitli 60 FPS talep eder',
                  )}
                >
                  <span>
                    {pick('Gaming Mode (Client)', 'Oyun Modu (İstemci)')}{' '}
                    <span className="text-[10px] text-violet-300/90">
                      {pick('(8-12 Mbps · High Bandwidth · 60 FPS)', '(8-12 Mbps · Yüksek Bant · 60 FPS)')}
                    </span>
                  </span>
                  <input
                    data-testid="settings-gaming-mode-toggle"
                    type="checkbox"
                    checked={settings.rdp.quality_preset === 'gaming'}
                    onChange={(e) =>
                      void setViewerQualityPreset(e.target.checked ? 'gaming' : 'best_motion')
                    }
                    className="accent-violet-400 shrink-0"
                  />
                </label>

                <div className="flex items-center justify-between text-slate-200">
                  <span>{pick('Broadcast Video Codec', 'Yayın Video Codec')}</span>
                  <span className="px-2.5 py-1 rounded-lg bg-[#090B12] border border-cyan-500/30 text-cyan-300 font-semibold">
                    {pick('Auto (Best · Viewer Selectable)', 'Otomatik (En İyi · İzleyici Seçebilir)')}
                  </span>
                </div>

                <label className="flex items-center justify-between text-slate-200 cursor-pointer">
                  <span>{pick('Dynamic network optimization', 'Dinamik ağ optimizasyonu')}</span>
                  <input
                    type="checkbox"
                    checked={settings.rdp.auto_optimize_network}
                    onChange={(e) => patchSettings({ rdp: { auto_optimize_network: e.target.checked } })}
                    className="accent-cyan-400"
                  />
                </label>
                <label
                  className="flex items-center justify-between gap-3 text-slate-200 cursor-pointer"
                  title={pick(
                    'Off by default (uses WebCodecs GPU + WebGL2 — prevents NVIDIA Overlay freeze)',
                    'Varsayılan kapalı (WebCodecs GPU + WebGL2 kullanılır — NVIDIA Overlay kilitlenmesini önler)',
                  )}
                >
                  <span>
                    {pick('Experimental Native D3D11 Window', 'Deneysel D3D11 Native Pencere')}{' '}
                    <span className="text-[10px] text-slate-400">
                      {pick('(keep off if NVIDIA Overlay is active)', '(NVIDIA Overlay varsa kapalı tutun)')}
                    </span>
                  </span>
                  <input
                    type="checkbox"
                    checked={Boolean(settings.rdp.use_native_d3d11_presenter)}
                    onChange={(e) =>
                      patchSettings({ rdp: { use_native_d3d11_presenter: e.target.checked } })
                    }
                    className="accent-cyan-400 shrink-0"
                  />
                </label>
                <label className="flex items-center justify-between text-slate-200 cursor-pointer">
                  <span>{pick('Auto Clipboard Sync', 'Otomatik Pano Senkronu')}</span>
                  <input
                    type="checkbox"
                    checked={settings.rdp.auto_clipboard_sync}
                    onChange={(e) => patchSettings({ rdp: { auto_clipboard_sync: e.target.checked } })}
                    className="accent-cyan-400"
                  />
                </label>
                <label className="flex items-center justify-between text-slate-200 cursor-pointer">
                  <span>{pick('RDP Drag-and-Drop Files', 'RDP Dosya Sürükle-Bırak')}</span>
                  <input
                    type="checkbox"
                    checked={settings.rdp.allow_drag_drop_files}
                    onChange={(e) => patchSettings({ rdp: { allow_drag_drop_files: e.target.checked } })}
                    className="accent-cyan-400"
                  />
                </label>

                {isTauriEnv() && (
                  <div className="flex items-center justify-between gap-3 p-2.5 rounded-xl bg-[#090B12] border border-white/8">
                    <div className="min-w-0">
                      <div className="text-slate-200 font-semibold">
                        {pick('RDP Control in Admin Windows', 'Yönetici (Admin) Pencerelerinde RDP Kontrolü')}
                      </div>
                      <div className="text-[10px] text-slate-400">
                        {vnicStatus.is_admin
                          ? pick(
                              'Administrator privileges active — full control over elevated windows (VS Code Admin, Task Manager, etc.)',
                              'Yönetici yetkisi aktif — VS Code [Admin], Görev Yöneticisi vb. tam kontrol edilir',
                            )
                          : pick(
                              'Standard privileges — clicks on Administrator windows are blocked by Windows UIPI',
                              'Standart yetki — Yönetici ([Administrator]) pencerelerinde tıklama Windows (UIPI) ile engellenir',
                            )}
                      </div>
                    </div>
                    {vnicStatus.is_admin ? (
                      <span className="px-2 py-1 rounded-lg bg-emerald-500/15 border border-emerald-400/40 text-emerald-300 font-bold text-[10px] shrink-0">
                        {pick('Admin Active', 'Yönetici Aktif')}
                      </span>
                    ) : (
                      <button
                        type="button"
                        data-testid="settings-rdp-elevate-btn"
                        onClick={() => void relaunchAsAdminForVnic()}
                        className="px-2.5 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/35 border border-amber-400/50 text-amber-200 font-bold text-[11px] cursor-pointer shrink-0 transition"
                      >
                        {pick('Restart as Admin', 'Yönetici Olarak Başlat')}
                      </button>
                    )}
                  </div>
                )}

                <div className="pt-3 border-t border-white/8 space-y-1.5">
                  <label className="block text-slate-300 font-semibold">
                    {pick('Download Folder', 'İndirme Klasörü')}
                  </label>
                  <div className="flex gap-2">
                    <input
                      readOnly
                      value={settings.files.download_dir}
                      className="flex-1 px-3 py-2 rounded-lg bg-[#090B12] border border-white/10 text-slate-300 font-mono text-[11px]"
                    />
                    <button
                      onClick={handlePickDownloadDir}
                      className="px-3 py-2 rounded-lg bg-white/8 hover:bg-white/15 text-white font-semibold flex items-center gap-1.5 cursor-pointer"
                    >
                      <FolderOpen className="w-3.5 h-3.5" /> {pick('Browse', 'Seç')}
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
