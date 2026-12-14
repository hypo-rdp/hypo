import { type ReactNode, useEffect, useState } from 'react';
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
  Video,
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
  const cleanCode = b.code.replace(/^(Key|Digit)/, '');
  return [...b.modifiers, cleanCode].join(' + ');
}

const AI_DENOISERS: Array<{ id: AiDenoiserMode; titleEn: string; titleTr: string }> = [
  { id: 'rnnoise', titleEn: 'RNNoise AI (Recommended)', titleTr: 'RNNoise AI (Önerilen)' },
  { id: 'gtcrn', titleEn: 'GTCRN Deep Learning', titleTr: 'GTCRN Derin Öğrenme' },
  { id: 'speex', titleEn: 'SpeexDSP', titleTr: 'SpeexDSP' },
  { id: 'browser', titleEn: 'Standard', titleTr: 'Standart' },
  { id: 'off', titleEn: 'Off', titleTr: 'Kapalı' },
];

const HOTKEY_META: Array<{
  key: keyof HotkeysConfig;
  titleEn: string;
  titleTr: string;
  descEn: string;
  descTr: string;
}> = [
  {
    key: 'ptt',
    titleEn: 'Push-to-Talk (PTT)',
    titleTr: 'Bas konuş (PTT)',
    descEn: 'Transmits your microphone to the room while held.',
    descTr: 'Tuşu basılı tuttuğun sürece sesin odaya iletilir.',
  },
  {
    key: 'whisper',
    titleEn: 'Whisper',
    titleTr: 'Fısıltı',
    descEn: 'Sends private voice directly to the selected peer.',
    descTr: 'Yalnızca seçili hedefe doğrudan ses gönderir.',
  },
  {
    key: 'toggle_clutch',
    titleEn: 'Focus Mode (Clutch)',
    titleTr: 'Odak modu (Clutch)',
    descEn: 'Temporarily lowers other participants in the room.',
    descTr: 'Odadaki diğer sesleri geçici olarak kısar.',
  },
  {
    key: 'toggle_mute',
    titleEn: 'Mute Microphone',
    titleTr: 'Mikrofonu aç veya kapat',
    descEn: 'Does not affect incoming room audio.',
    descTr: 'Gelen sesleri etkilemez.',
  },
  {
    key: 'toggle_deafen',
    titleEn: 'Deafen Audio',
    titleTr: 'Tüm sesleri aç veya kapat',
    descEn: 'Mutes both your microphone and incoming audio together.',
    descTr: 'Mikrofonu ve gelen sesleri birlikte kapatır.',
  },
  {
    key: 'toggle_overlay',
    titleEn: 'In-Game Overlay',
    titleTr: 'Oyun içi panel (Overlay)',
    descEn: 'Toggles the floating speakers & RDP status overlay.',
    descTr: 'Konuşanlar ve RDP durum panelini açıp kapatır.',
  },
];

function HypoToggleRow({
  label,
  description,
  checked,
  onChange,
  testId,
  title,
  extraContent,
}: {
  label: string;
  description?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  testId?: string;
  title?: string;
  extraContent?: ReactNode;
}) {
  return (
    <label title={title} className="flex items-center justify-between gap-3 cursor-pointer select-none">
      <span className="flex flex-col gap-0.5 min-w-0">
        <span className="text-[13px] font-medium text-[#f6f5fc]">{label}</span>
        {description && <span className="text-[11.5px] text-[#9d9cb0] leading-snug">{description}</span>}
        {extraContent}
      </span>
      <span className="relative shrink-0">
        <input
          data-testid={testId}
          type="checkbox"
          checked={checked}
          onChange={(e) => onChange(e.target.checked)}
          className="sr-only"
        />
        <span className={`hypo-switch ${checked ? 'is-checked' : ''}`} aria-hidden="true">
          <span className="hypo-switch__thumb" />
        </span>
      </span>
    </label>
  );
}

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
    videoInputs,
    selectedWebcamDeviceId,
    refreshVideoDevices,
    setSelectedWebcamDevice,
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
      refreshVideoDevices();
      refreshTotpStatus();
    } else {
      setCapturingKey(null);
    }
  }, [showSettings, refreshAudioDevices, refreshVideoDevices, refreshTotpStatus]);

  useEffect(() => {
    if (!showSettings) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (capturingKey) {
          setCapturingKey(null);
        } else {
          setShowSettings(false);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showSettings, capturingKey, setShowSettings]);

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

  const themeKeys = Object.keys(ACCENT_THEMES) as AccentTheme[];

  const renderLanguageCard = () => (
    <section className="hypo-card space-y-3">
      <div className="flex items-center gap-2">
        <Globe className="w-4 h-4 text-[var(--accent)] shrink-0" />
        <h3 className="text-[15px] font-bold text-[#f6f5fc] m-0">{t('settings.language')}</h3>
      </div>
      <div className="hypo-segmented w-full">
        {(
          [
            ['en', 'English (Default)'],
            ['tr', 'Türkçe'],
          ] as Array<[AppLanguage, string]>
        ).map(([code, label]) => (
          <button
            key={code}
            type="button"
            data-testid={`settings-lang-${code}`}
            onClick={() => patchSettings({ ui: { language: code } })}
            className={`hypo-segmented__btn flex-1 py-2 ${lang === code ? 'is-active' : ''}`}
          >
            {label}
          </button>
        ))}
      </div>
      <p className="text-[11.5px] text-[#9d9cb0] m-0">{t('settings.languageDesc')}</p>
    </section>
  );

  return (
    <div
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          setCapturingKey(null);
          setShowSettings(false);
        }
      }}
      className="fixed inset-0 z-50 bg-[#05050a]/80 backdrop-blur-[7px] flex items-center justify-center p-2 sm:p-4"
    >
      <div className="hypo-modal-surface w-full max-w-[860px] h-[min(680px,92dvh)] flex flex-col overflow-hidden">
        {/* Top Modal Header (HYPO signature) */}
        <header className="flex-none flex items-center justify-between gap-3 px-5 sm:px-6 py-4 sm:py-5 border-b border-white/[0.075]">
          <div>
            <h2 className="text-[18px] sm:text-[20px] font-bold text-[#f6f5fc] m-0 leading-tight">
              {t('settings.title')}
            </h2>
            <p className="text-[12.5px] sm:text-[13px] text-[#9d9cb0] mt-1 mb-0">
              {pick(
                'Manage your connection, security, audio, and hotkeys.',
                'Bağlantını, güvenliğini, sesini ve kısayollarını yönet.',
              )}
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              setCapturingKey(null);
              setShowSettings(false);
            }}
            className="hypo-icon-btn w-9 h-9"
            aria-label={t('settings.close')}
            title={`${t('settings.close')} (ESC)`}
          >
            <X className="w-[18px] h-[18px]" />
          </button>
        </header>

        {/* Responsive Two-Column Settings Shell */}
        <div className="flex-1 min-h-0 flex flex-col sm:flex-row overflow-hidden">
          {/* Left Navigation Rail (Horizontal strip on mobile, 196px rail on desktop) */}
          <nav
            aria-label={pick('Settings categories', 'Ayar kategorileri')}
            className="w-full sm:w-[196px] shrink-0 bg-[#101016] border-b sm:border-b-0 sm:border-r border-white/[0.075] p-2.5 sm:p-3 flex flex-row sm:flex-col justify-between gap-2 overflow-x-auto sm:overflow-y-auto"
          >
            <div className="flex sm:flex-col gap-1 min-w-max sm:min-w-0">
              {navItems.map(([id, label, Icon]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setSettingsSection(id)}
                  aria-current={settingsSection === id ? 'page' : undefined}
                  className={`hypo-settings-nav__btn !w-auto sm:!w-full shrink-0 ${
                    settingsSection === id ? 'is-active' : ''
                  }`}
                >
                  <span className="flex items-center gap-2 truncate">
                    <Icon className="w-4 h-4 shrink-0" />
                    <span className="truncate">{label}</span>
                  </span>
                  {id === 'security' && totpStatus.enabled && (
                    <span className="w-2 h-2 rounded-full bg-[#4ad9a0] shrink-0" />
                  )}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() =>
                resetSettings().then(() =>
                  showToast(pick('Settings reset to defaults', 'Ayarlar sıfırlandı')),
                )
              }
              className="hidden sm:flex w-full px-3 h-9 rounded-lg text-xs font-medium text-[#9d9cb0] hover:bg-[#ff5775]/15 hover:text-[#ffadb9] items-center gap-2 transition mt-3 cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" /> {t('settings.reset')}
            </button>
          </nav>

          {/* Right Scrollable Content */}
          <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-3.5 bg-[#16161f] text-xs">
            {/* GENERAL / NETWORK */}
            {settingsSection === 'network' && (
              <div className="space-y-3.5 hypo-rise">
                {renderLanguageCard()}

                <section className="hypo-card space-y-4">
                  <h3 className="text-[15px] font-bold text-[#f6f5fc] m-0">
                    {pick('Profile & Room', 'Profil ve oda')}
                  </h3>
                  <label className="flex flex-col gap-1.5">
                    <span className="text-[12.5px] font-medium text-[#c2c1d1]">
                      {pick('Display Name', 'Görünen ad')}
                    </span>
                    <input
                      value={settings.nickname}
                      onChange={(e) => patchSettings({ nickname: e.target.value })}
                      className="hypo-input w-full"
                    />
                  </label>
                </section>

                {/* Startup, Auto-Join Last Room & Auto-Share Last Ports */}
                <section className="hypo-card space-y-3.5">
                  <h3 className="text-[15px] font-bold text-[#f6f5fc] m-0">
                    {pick('Startup & Auto-Connect', 'Başlangıç & Otomatik Bağlantı')}
                  </h3>
                  <div className="space-y-3.5">
                    <HypoToggleRow
                      testId="settings-auto-start-toggle"
                      label={pick('Start automatically with Windows', 'PC açıldığında otomatik başlat')}
                      description={pick(
                        'Launches HYPO automatically in the background when Windows signs in',
                        'Windows oturumu açıldığında HYPO arka planda otomatik çalışır',
                      )}
                      checked={Boolean(settings.auto_start_with_windows)}
                      onChange={(checked) =>
                        patchSettings({ auto_start_with_windows: checked }).catch((err) =>
                          showToast(
                            `${pick('Failed to save startup setting', 'Başlangıç ayarı kaydedilemedi')}: ${err instanceof Error ? err.message : String(err)}`,
                          ),
                        )
                      }
                    />
                    <div className="border-t border-white/[0.06] pt-3">
                      <HypoToggleRow
                        testId="settings-auto-join-toggle"
                        label={pick('Auto-join last room on launch', 'Son bağlanılan odaya otomatik gir')}
                        description={`${pick(
                          'Automatically requests entry if peers are present, or connects directly when empty',
                          'Odada başkası varsa otomatik katılım isteği gönderir; oda boşsa doğrudan bağlanır',
                        )}${settings.last_room ? ` (#${settings.last_room})` : ''}`}
                        checked={settings.auto_join_last_room !== false}
                        onChange={(checked) => patchSettings({ auto_join_last_room: checked })}
                      />
                    </div>
                    <div className="border-t border-white/[0.06] pt-3">
                      <HypoToggleRow
                        testId="settings-auto-share-ports-toggle"
                        label={pick('Auto-share saved local ports', 'Son paylaşılan portları otomatik paylaş')}
                        description={pick(
                          'Automatically re-exposes previously shared local ports once admitted to the room',
                          'Odaya giriş onaylandığında önceki paylaşılan yerel portlar otomatik açılır',
                        )}
                        checked={settings.auto_share_last_ports !== false}
                        onChange={(checked) => patchSettings({ auto_share_last_ports: checked })}
                        extraContent={
                          (settings.saved_shared_ports?.length ?? 0) > 0 ? (
                            <div className="flex flex-wrap gap-1 pt-1.5">
                              {settings.saved_shared_ports!.map((sp) => (
                                <span
                                  key={`saved-port-${sp.port}`}
                                  className="px-2 py-0.5 rounded-md bg-[var(--purple-dim)] border border-[var(--accent-border)] text-[10.5px] font-mono text-[var(--hypo-accent-text)]"
                                >
                                  :{sp.port} {sp.label}
                                </span>
                              ))}
                            </div>
                          ) : null
                        }
                      />
                    </div>
                  </div>
                </section>

                {/* Signaling Protocol */}
                <section className="hypo-card space-y-4">
                  <div>
                    <h3 className="text-[15px] font-bold text-[#f6f5fc] m-0">
                      {pick('P2P Signaling Protocol', 'P2P sinyal protokolü')}
                    </h3>
                    <p className="text-xs text-[#9d9cb0] mt-1 mb-0">
                      {pick(
                        'Select the zero-knowledge peer discovery network for rooms.',
                        'Odalar arasındaki sıfır-bilgi eş bulma ağını seç.',
                      )}
                    </p>
                  </div>
                  <div className="hypo-segmented w-full">
                    {(['nostr', 'mqtt', 'torrent'] as SignalingStrategy[]).map((s) => (
                      <button
                        key={s}
                        type="button"
                        onClick={() => patchSettings({ signaling_strategy: s })}
                        className={`hypo-segmented__btn flex-1 uppercase py-2 ${
                          settings.signaling_strategy === s ? 'is-active' : ''
                        }`}
                      >
                        {s}
                      </button>
                    ))}
                  </div>

                  <HypoToggleRow
                    label={pick('Automatic signaling failover', 'Otomatik yedek geçiş')}
                    description={pick(
                      'Automatically switches to fallback P2P signaling if the primary network does not respond.',
                      'Birincil ağ yanıt vermezse diğer P2P protokollerine otomatik geçer.',
                    )}
                    checked={settings.auto_failover}
                    onChange={(checked) => patchSettings({ auto_failover: checked })}
                  />
                </section>

                {/* Direct P2P & Optional Custom STUN/TURN */}
                <section className="hypo-card space-y-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-[15px] font-bold text-[#f6f5fc] m-0">
                      {pick('Direct P2P & Custom TURN (Optional)', 'Doğrudan P2P & Özel TURN (İsteğe Bağlı)')}
                    </h3>
                    <span
                      data-testid="p2p-turn-mode-badge"
                      className={`px-2.5 py-0.5 rounded-full text-[10.5px] font-bold border ${
                        hasCustomTurn
                          ? 'bg-[#f9be5f]/15 text-[#f9be5f] border-[#f9be5f]/40'
                          : 'bg-[#4ad9a0]/15 text-[#4ad9a0] border-[#4ad9a0]/40'
                      }`}
                    >
                      {hasCustomTurn
                        ? pick('P2P + Custom TURN Fallback', 'P2P + Özel TURN Yedek')
                        : pick('100% Direct P2P (TURN Off)', '%100 Doğrudan P2P (TURN Kapalı)')}
                    </span>
                  </div>
                  <p className="text-[11.5px] text-[#9d9cb0] leading-relaxed m-0">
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
                          className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-[#101016] border border-white/[0.08]"
                        >
                          <div className="min-w-0">
                            <div className="font-mono text-[11.5px] text-[var(--accent)] truncate">{srv.urls}</div>
                            {srv.username && (
                              <div className="text-[10.5px] text-[#9d9cb0] truncate">
                                {pick('User', 'Kullanıcı')}: {srv.username}
                              </div>
                            )}
                          </div>
                          <button
                            type="button"
                            onClick={() => handleRemoveIceServer(srv.urls)}
                            className="hypo-icon-btn w-7 h-7 !text-[#ff8b9c] hover:!bg-[#ff5775]/20 shrink-0"
                            title={pick('Remove server', 'Sunucuyu Kaldır')}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="p-3 rounded-xl bg-[#101016] border border-white/[0.075] space-y-2">
                    <input
                      data-testid="custom-ice-url-input"
                      value={newIceUrl}
                      onChange={(e) => setNewIceUrl(e.target.value)}
                      placeholder={pick(
                        'turn:yourserver.com:3478 or turns:yourserver.com:443',
                        'turn:sunucunuz.com:3478 veya turns:sunucunuz.com:443',
                      )}
                      className="hypo-input w-full h-9 font-mono text-xs"
                    />
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <input
                        data-testid="custom-ice-user-input"
                        value={newIceUser}
                        onChange={(e) => setNewIceUser(e.target.value)}
                        placeholder={pick('Username (optional)', 'Kullanıcı adı (isteğe bağlı)')}
                        className="hypo-input h-9 text-xs"
                      />
                      <input
                        data-testid="custom-ice-pass-input"
                        type="password"
                        value={newIcePass}
                        onChange={(e) => setNewIcePass(e.target.value)}
                        placeholder={pick('Password / Credential', 'Şifre / Credential')}
                        className="hypo-input h-9 text-xs"
                      />
                    </div>
                    <button
                      type="button"
                      data-testid="add-ice-server-btn"
                      onClick={handleAddIceServer}
                      className="hypo-btn hypo-btn--sm hypo-btn--outline"
                    >
                      <Plus className="w-3.5 h-3.5" /> {pick('Add Custom STUN/TURN', 'Özel STUN/TURN Ekle')}
                    </button>
                  </div>
                </section>
              </div>
            )}

            {/* GOOGLE AUTHENTICATOR (2FA) */}
            {settingsSection === 'security' && (
              <div className="space-y-3.5 hypo-rise">
                {totpStatus.enabled ? (
                  <>
                    <section className="hypo-card !border-[#4ad9a0]/35 flex flex-wrap items-center justify-between gap-3">
                      <div className="flex items-center gap-3">
                        <div className="p-2.5 rounded-xl bg-[#4ad9a0]/15 border border-[#4ad9a0]/35">
                          <CheckCircle2 className="w-5 h-5 text-[#4ad9a0]" />
                        </div>
                        <div>
                          <div className="text-sm font-bold text-[#f6f5fc]">
                            {pick('Google Authenticator Connected', 'Google Authenticator Bağlı')}
                          </div>
                          <div className="text-xs text-[#6ee7b7]">
                            {pick('Unattended remote access is active', 'Gözetimsiz uzaktan erişim aktif')}
                          </div>
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={totpBusy}
                        onClick={() => disableTotp()}
                        className="hypo-btn hypo-btn--sm hypo-btn--danger"
                      >
                        {pick('Unlink', 'Bağlantıyı Kaldır')}
                      </button>
                    </section>

                    <section className="hypo-card space-y-3.5">
                      <h3 className="text-[15px] font-bold text-[#f6f5fc] m-0">
                        {pick('Unattended Access Permissions', 'Gözetimsiz erişim izinleri')}
                      </h3>
                      <HypoToggleRow
                        label={pick('Unattended Screen Share', 'Gözetimsiz Ekran Paylaşımı')}
                        description={pick(
                          'Starts screen sharing directly with a valid 2FA code.',
                          'Geçerli 2FA koduyla ekran paylaşımını doğrudan başlatır.',
                        )}
                        checked={settings.security.allow_unattended_screen}
                        onChange={(checked) => patchSettings({ security: { allow_unattended_screen: checked } })}
                      />
                      <HypoToggleRow
                        label={pick('Unattended RDP Control', 'Gözetimsiz RDP Kontrolü')}
                        description={pick(
                          'Allows mouse and keyboard control after 2FA verification.',
                          '2FA doğrulaması sonrası fare ve klavye kontrolüne izin verir.',
                        )}
                        checked={settings.security.allow_unattended_rdp}
                        onChange={(checked) => patchSettings({ security: { allow_unattended_rdp: checked } })}
                      />
                      <HypoToggleRow
                        label={pick('Unattended Room Entry (Waiting Room)', 'Gözetimsiz Oda Girişi (Bekleme Odası)')}
                        description={pick(
                          'Allows direct entry from the waiting room with a 6-digit code.',
                          'Bekleme odasından 6 haneli kod ile doğrudan giriş sağlar.',
                        )}
                        checked={settings.security.allow_unattended_room_join}
                        onChange={(checked) => patchSettings({ security: { allow_unattended_room_join: checked } })}
                      />
                    </section>
                  </>
                ) : totpSetupPayload ? (
                  <section className="hypo-card !border-[var(--accent-border)] space-y-4">
                    <div className="flex flex-col sm:flex-row items-center gap-5">
                      <div
                        className="p-2.5 rounded-xl bg-white shrink-0 shadow-lg"
                        dangerouslySetInnerHTML={{ __html: totpSetupPayload.qr_svg }}
                      />
                      <div className="flex-1 space-y-3 w-full">
                        <div className="text-sm font-bold text-[#f6f5fc]">
                          {pick('Scan QR with Google Authenticator', 'Google Authenticator ile QR Okutun')}
                        </div>

                        <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-[#101016] border border-white/10">
                          <code className="text-xs font-mono text-[var(--accent)] flex-1 break-all select-text">
                            {totpSetupPayload.manual_key}
                          </code>
                          <button
                            type="button"
                            onClick={() =>
                              navigator.clipboard
                                .writeText(totpSetupPayload.manual_key)
                                .then(() => showToast(pick('Key copied', 'Anahtar kopyalandı')))
                            }
                            className="hypo-icon-btn w-7 h-7"
                            title={pick('Copy Key', 'Anahtarı Kopyala')}
                          >
                            <Copy className="w-3.5 h-3.5" />
                          </button>
                        </div>

                        <form onSubmit={handleConfirmTotp} className="space-y-2.5">
                          <input
                            value={otpVerifyInput}
                            onChange={(e) => setOtpVerifyInput(e.target.value.replace(/\D/g, '').slice(0, 6))}
                            placeholder={pick('6-digit code', '6 haneli kod')}
                            inputMode="numeric"
                            maxLength={6}
                            className="hypo-input w-full h-10 text-center font-mono text-base tracking-[0.35em]"
                          />
                          {totpAuthError && (
                            <div className="text-xs text-[#ff8b9c] font-semibold">{totpAuthError}</div>
                          )}
                          <div className="flex gap-2">
                            <button
                              type="button"
                              onClick={() => {
                                cancelTotpSetup();
                                setOtpVerifyInput('');
                              }}
                              className="hypo-btn flex-1"
                            >
                              {pick('Cancel', 'İptal')}
                            </button>
                            <button
                              type="submit"
                              disabled={totpBusy || otpVerifyInput.length !== 6}
                              className="hypo-btn hypo-btn--primary flex-1"
                            >
                              {pick('Verify & Link', 'Doğrula ve Bağla')}
                            </button>
                          </div>
                        </form>
                      </div>
                    </div>
                  </section>
                ) : (
                  <section className="hypo-card flex flex-col items-center text-center gap-3.5 py-7">
                    <div className="channel-symbol">
                      <ShieldCheck className="w-6 h-6" />
                    </div>
                    <div>
                      <div className="text-sm font-bold text-[#f6f5fc]">
                        {pick('Link Google Authenticator', 'Google Authenticator Bağla')}
                      </div>
                      <p className="text-xs text-[#9d9cb0] mt-1 mb-0 max-w-sm">
                        {pick(
                          'Connect securely to your own screen with a one-time TOTP code even when away from your desk.',
                          'Bilgisayarının başında değilken bile tek kullanımlık TOTP koduyla kendi ekranına güvenle bağlanabilirsin.',
                        )}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={totpBusy}
                      onClick={() => beginTotpSetup()}
                      className="hypo-btn hypo-btn--primary"
                    >
                      <KeyRound className="w-4 h-4" />
                      {pick('Generate QR Code', 'QR Kodu Oluştur')}
                    </button>
                    {totpAuthError && <div className="text-xs text-[#ff8b9c]">{totpAuthError}</div>}
                  </section>
                )}
              </div>
            )}

            {/* APPEARANCE */}
            {settingsSection === 'ui' && (
              <div className="space-y-3.5 hypo-rise">
                {renderLanguageCard()}

                <section className="hypo-card space-y-4">
                  <h3 className="text-[15px] font-bold text-[#f6f5fc] m-0">
                    {pick('Accent Theme', 'Vurgu teması')}
                  </h3>
                  <div className="grid grid-cols-3 sm:grid-cols-5 gap-2">
                    {themeKeys.map((key) => {
                      const theme = ACCENT_THEMES[key];
                      const active = settings.ui.accent_theme === key;
                      const displayName = (lang === 'tr' ? theme.nameTr : theme.name).split(' ')[0];
                      return (
                        <button
                          key={key}
                          type="button"
                          onClick={() => patchSettings({ ui: { accent_theme: key } })}
                          className={`p-2.5 rounded-xl border text-center transition cursor-pointer ${
                            active
                              ? 'bg-[#282835]'
                              : 'bg-[#101016] border-white/[0.08] hover:bg-[#242432]'
                          }`}
                          style={active ? { borderColor: theme.primary } : undefined}
                        >
                          <div
                            className="w-5 h-5 mx-auto rounded-full mb-1.5"
                            style={{ background: `linear-gradient(135deg, ${theme.primary}, ${theme.secondary})` }}
                          />
                          <div className="text-[11px] font-semibold text-[#f6f5fc]">{displayName}</div>
                        </button>
                      );
                    })}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5 pt-2 border-t border-white/[0.075]">
                    <div className="space-y-1.5">
                      <span className="block text-[#c2c1d1] font-medium">
                        {pick('Font Scale', 'Yazı Ölçeği')}
                      </span>
                      <div className="hypo-segmented w-full">
                        {[85, 100, 115, 125].map((sc) => (
                          <button
                            key={sc}
                            type="button"
                            onClick={() => patchSettings({ ui: { font_scale: sc } })}
                            className={`hypo-segmented__btn flex-1 font-mono ${
                              settings.ui.font_scale === sc ? 'is-active' : ''
                            }`}
                          >
                            {sc}%
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <span className="block text-[#c2c1d1] font-medium">
                        {pick('Density', 'Yoğunluk')}
                      </span>
                      <div className="hypo-segmented w-full">
                        {(
                          [
                            ['compact', pick('Compact', 'Kompakt')],
                            ['comfortable', pick('Balanced', 'Dengeli')],
                            ['spacious', pick('Spacious', 'Geniş')],
                          ] as Array<[UiDensity, string]>
                        ).map(([id, lbl]) => (
                          <button
                            key={id}
                            type="button"
                            onClick={() => patchSettings({ ui: { density: id } })}
                            className={`hypo-segmented__btn flex-1 ${
                              settings.ui.density === id ? 'is-active' : ''
                            }`}
                          >
                            {lbl}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                </section>

                <section className="hypo-card space-y-4">
                  <h3 className="text-[15px] font-bold text-[#f6f5fc] m-0">{pick('Layout', 'Yerleşim')}</h3>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                    <div className="space-y-1.5">
                      <span className="block text-[#c2c1d1] font-medium">
                        {pick('Sidebar Position', 'Kenar Çubuğu')}
                      </span>
                      <div className="hypo-segmented w-full">
                        {(
                          [
                            ['left', pick('Left', 'Sol')],
                            ['right', pick('Right', 'Sağ')],
                          ] as const
                        ).map(([pos, lbl]) => (
                          <button
                            key={pos}
                            type="button"
                            onClick={() => patchSettings({ ui: { sidebar_position: pos } })}
                            className={`hypo-segmented__btn flex-1 ${
                              settings.ui.sidebar_position === pos ? 'is-active' : ''
                            }`}
                          >
                            {lbl}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <span className="block text-[#c2c1d1] font-medium">
                        {pick('Multi-Monitor', 'Çoklu Ekran')}
                      </span>
                      <div className="hypo-segmented w-full">
                        {(
                          [
                            ['side_by_side', pick('Side by Side', 'Yan Yana')],
                            ['stacked', pick('Stacked', 'Alt Alta')],
                            ['grid', pick('Grid', 'Izgara')],
                          ] as Array<[MultiScreenLayout, string]>
                        ).map(([lay, lbl]) => (
                          <button
                            key={lay}
                            type="button"
                            onClick={() => patchSettings({ ui: { multi_screen_layout: lay } })}
                            className={`hypo-segmented__btn flex-1 ${
                              settings.ui.multi_screen_layout === lay ? 'is-active' : ''
                            }`}
                          >
                            {lbl}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>

                  <div className="space-y-3 pt-2 border-t border-white/[0.075]">
                    <HypoToggleRow
                      label={pick('Ask before watching remote screen', 'Ekran izleme onayı sor')}
                      checked={settings.ui.require_watch_approval}
                      onChange={(checked) => patchSettings({ ui: { require_watch_approval: checked } })}
                    />
                    <HypoToggleRow
                      label={pick('Collapse sidebar', 'Kenar çubuğunu gizle')}
                      checked={settings.ui.sidebar_collapsed}
                      onChange={(checked) => patchSettings({ ui: { sidebar_collapsed: checked } })}
                    />
                  </div>
                </section>
              </div>
            )}

            {/* AUDIO */}
            {settingsSection === 'audio' && (
              <div className="space-y-3.5 hypo-rise">
                <section className="hypo-card space-y-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-[15px] font-bold text-[#f6f5fc] flex items-center gap-2 m-0">
                      <Headphones className="w-4 h-4 text-[var(--accent)]" /> {pick('Audio Devices', 'Ses cihazları')}
                    </h3>
                    <button
                      type="button"
                      onClick={() => {
                        void refreshAudioDevices();
                        void refreshVideoDevices();
                      }}
                      className="hypo-btn hypo-btn--sm"
                    >
                      <RefreshCw className="w-3.5 h-3.5" /> {pick('Refresh', 'Yenile')}
                    </button>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <label className="space-y-1.5">
                      <span className="text-[#c2c1d1] font-medium flex items-center gap-1.5">
                        <Mic className="w-3.5 h-3.5 text-[#4ad9a0]" /> {pick('Microphone (Input)', 'Mikrofon (Giriş)')}
                      </span>
                      <select
                        value={settings.audio.input_device_id}
                        onChange={(e) => patchSettings({ audio: { input_device_id: e.target.value } })}
                        className="hypo-select w-full"
                      >
                        <option value="default">{pick('Default', 'Varsayılan')}</option>
                        {audioInputs.map((d) => (
                          <option key={d.deviceId} value={d.deviceId}>
                            {d.label}
                          </option>
                        ))}
                      </select>
                    </label>

                    <label className="space-y-1.5">
                      <span className="text-[#c2c1d1] font-medium flex items-center gap-1.5">
                        <Volume2 className="w-3.5 h-3.5 text-[var(--accent)]" />{' '}
                        {pick('Headphones / Speaker (Output)', 'Kulaklık / Hoparlör (Çıkış)')}
                      </span>
                      <select
                        value={settings.audio.output_device_id}
                        onChange={(e) => patchSettings({ audio: { output_device_id: e.target.value } })}
                        className="hypo-select w-full"
                      >
                        <option value="default">{pick('Default', 'Varsayılan')}</option>
                        {audioOutputs.map((d) => (
                          <option key={d.deviceId} value={d.deviceId}>
                            {d.label}
                          </option>
                        ))}
                      </select>
                    </label>

                    <label className="space-y-1.5 sm:col-span-2">
                      <span className="text-[#c2c1d1] font-medium flex items-center gap-1.5">
                        <Video className="w-3.5 h-3.5 text-[#4ad9a0]" />{' '}
                        {pick('Camera / Webcam (Video Call)', 'Kamera / Webcam (Görüntülü Görüşme)')}
                      </span>
                      <select
                        value={selectedWebcamDeviceId ?? ''}
                        onChange={(e) => void setSelectedWebcamDevice(e.target.value || null)}
                        className="hypo-select w-full"
                      >
                        <option value="">{pick('Default / Auto (Phone Front Camera)', 'Varsayılan / Otomatik (Telefon Ön Kamera)')}</option>
                        {videoInputs.map((d) => (
                          <option key={d.deviceId} value={d.deviceId}>
                            {d.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>

                  <div className="flex items-center gap-3 pt-1">
                    <button
                      type="button"
                      onClick={() => toggleMicTest()}
                      className={`hypo-btn hypo-btn--sm shrink-0 ${
                        micTestEnabled ? 'hypo-btn--primary' : 'hypo-btn--outline'
                      }`}
                    >
                      {micTestEnabled ? pick('Stop', 'Durdur') : pick('Mic Test', 'Mikrofon Testi')}
                    </button>
                    <div className="hypo-vumeter flex-1">
                      <div className="hypo-vumeter__fill" style={{ width: `${meterPct}%` }} />
                    </div>
                  </div>
                </section>

                <section className="hypo-card space-y-3">
                  <h3 className="text-[15px] font-bold text-[#f6f5fc] flex items-center gap-2 m-0">
                    <Sparkles className="w-4 h-4 text-[var(--accent)]" /> {pick('Noise Suppression', 'Gürültü Engelleme')}
                  </h3>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                    {AI_DENOISERS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => patchSettings({ audio: { ai_denoiser: opt.id } })}
                        className={`px-3 py-2.5 rounded-xl border text-left text-xs font-semibold transition cursor-pointer ${
                          settings.audio.ai_denoiser === opt.id
                            ? 'bg-[var(--purple-dim)] border-[var(--accent-border)] text-[var(--hypo-accent-text)]'
                            : 'bg-[#101016] border-white/[0.08] text-[#c2c1d1] hover:text-[#f6f5fc] hover:bg-[#242432]'
                        }`}
                      >
                        {lang === 'tr' ? opt.titleTr : opt.titleEn}
                      </button>
                    ))}
                  </div>
                </section>

                <section className="hypo-card space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-[15px] font-bold text-[#f6f5fc] m-0">
                      {pick('Voice Transmission & Processing', 'Ses iletimi ve işleme')}
                    </h3>
                    <div className="hypo-segmented">
                      {(['vad', 'ptt'] as const).map((mode) => (
                        <button
                          key={mode}
                          type="button"
                          onClick={() => patchSettings({ audio: { input_mode: mode } })}
                          className={`hypo-segmented__btn ${
                            settings.audio.input_mode === mode ? 'is-active' : ''
                          }`}
                        >
                          {mode === 'vad'
                            ? pick('Automatic (VAD)', 'Otomatik (VAD)')
                            : pick('Push-to-Talk (PTT)', 'Bas-Konuş (PTT)')}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <label className="space-y-1.5">
                      <div className="flex justify-between text-[#c2c1d1]">
                        <span>{pick('Microphone Gain', 'Mikrofon kazancı')}</span>
                        <span className="font-semibold text-[#f6f5fc] tabular-nums">
                          {Math.round(settings.audio.input_gain * 100)}%
                        </span>
                      </div>
                      <input
                        type="range"
                        min={0.2}
                        max={2.5}
                        step={0.05}
                        value={settings.audio.input_gain}
                        onChange={(e) => patchSettings({ audio: { input_gain: parseFloat(e.target.value) } })}
                        className="w-full accent-[#956cfa]"
                      />
                    </label>
                    <label className="space-y-1.5">
                      <div className="flex justify-between text-[#c2c1d1]">
                        <span>{pick('Output Level', 'Çıkış düzeyi')}</span>
                        <span className="font-semibold text-[#f6f5fc] tabular-nums">
                          {Math.round(settings.audio.output_volume * 100)}%
                        </span>
                      </div>
                      <input
                        type="range"
                        min={0.1}
                        max={2.0}
                        step={0.05}
                        value={settings.audio.output_volume}
                        onChange={(e) => patchSettings({ audio: { output_volume: parseFloat(e.target.value) } })}
                        className="w-full accent-[#b09aff]"
                      />
                    </label>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t border-white/[0.075]">
                    <HypoToggleRow
                      label="Noise Gate"
                      checked={settings.audio.noise_gate_enabled}
                      onChange={(checked) => patchSettings({ audio: { noise_gate_enabled: checked } })}
                    />
                    <HypoToggleRow
                      label={`High-Pass (${settings.audio.highpass_freq_hz} Hz)`}
                      checked={settings.audio.highpass_enabled}
                      onChange={(checked) => patchSettings({ audio: { highpass_enabled: checked } })}
                    />
                    <HypoToggleRow
                      label={pick('Echo Cancellation', 'Yankı Engelleme')}
                      checked={settings.audio.echo_cancellation}
                      onChange={(checked) => patchSettings({ audio: { echo_cancellation: checked } })}
                    />
                    <HypoToggleRow
                      label={pick('Auto Gain (AGC)', 'Otomatik Kazanç')}
                      checked={settings.audio.auto_gain_control}
                      onChange={(checked) => patchSettings({ audio: { auto_gain_control: checked } })}
                    />
                    <HypoToggleRow
                      label="Limiter"
                      checked={settings.audio.limiter_enabled}
                      onChange={(checked) => patchSettings({ audio: { limiter_enabled: checked } })}
                    />
                    <HypoToggleRow
                      label="Auto-Ducking"
                      checked={settings.audio.ducking_enabled}
                      onChange={(checked) => patchSettings({ audio: { ducking_enabled: checked } })}
                    />
                  </div>
                </section>
              </div>
            )}

            {/* HOTKEYS */}
            {settingsSection === 'hotkeys' && (
              <div className="space-y-3.5 hypo-rise">
                <section className="hypo-card space-y-3">
                  <div>
                    <h3 className="text-[15px] font-bold text-[#f6f5fc] m-0">
                      {pick('Global Hotkeys', 'Oyun içi kısayollar')}
                    </h3>
                    <p className="text-xs text-[#9d9cb0] mt-1 mb-0">
                      {pick(
                        'Assign a shortcut to rebind. Press Esc to cancel.',
                        'Kısayolu değiştirmek için bir tuş ata. Vazgeçmek için Esc tuşuna bas.',
                      )}
                    </p>
                  </div>

                  <div className="space-y-2">
                    {HOTKEY_META.map(({ key, titleEn, titleTr, descEn, descTr }) => {
                      const isCapturing = capturingKey === key;
                      return (
                        <div
                          key={key}
                          className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 rounded-lg bg-[#101016] border border-white/[0.075]"
                        >
                          <div className="min-w-0">
                            <div className="text-[13px] font-semibold text-[#f6f5fc]">
                              {lang === 'tr' ? titleTr : titleEn}
                            </div>
                            <div className="text-[11.5px] text-[#9d9cb0]">
                              {lang === 'tr' ? descTr : descEn}
                            </div>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <kbd className="hypo-kbd">{formatBinding(settings.hotkeys[key])}</kbd>
                            <button
                              type="button"
                              onClick={() => {
                                setCapturingKey(key);
                                hotkeysCaptureNext();
                              }}
                              className={`hypo-btn hypo-btn--sm ${isCapturing ? 'hypo-btn--primary' : ''}`}
                            >
                              {isCapturing ? pick('Press any key...', 'Tuşa Basın...') : pick('Bind', 'Tuş ata')}
                            </button>
                          </div>
                        </div>
                      );
                    })}

                    <div className="px-3.5 py-2.5 rounded-lg bg-[#ff5775]/12 border border-[#ff6d85]/35 text-[#ffccd5] flex items-center justify-between gap-2">
                      <div>
                        <div className="text-[13px] font-semibold text-[#ffb9c6]">
                          {pick('RDP Emergency Kill-Switch', 'RDP Acil Kesme')}
                        </div>
                        <div className="text-[11.5px] text-[#ffadb9]/80">
                          {pick(
                            'Immediately terminates an active remote control session.',
                            'Aktif uzaktan kontrol oturumunu anında sonlandırır.',
                          )}
                        </div>
                      </div>
                      <kbd className="hypo-kbd !text-[#ffb9c6] !border-[#ff6d85]/40">Ctrl + Alt + Esc</kbd>
                    </div>
                  </div>
                </section>
              </div>
            )}

            {/* RDP & FILES */}
            {settingsSection === 'rdp_files' && (
              <div className="space-y-3.5 hypo-rise">
                <section className="hypo-card space-y-4">
                  <h3 className="text-[15px] font-bold text-[#f6f5fc] m-0">
                    {pick('Streaming & RDP', 'Yayın ve RDP')}
                  </h3>

                  <label className="flex flex-wrap items-center justify-between gap-3 text-[#f6f5fc]">
                    <span className="text-[13px] font-medium">
                      {pick('Default Watch Quality (Client)', 'Varsayılan İzleme Kalitesi (İstemci)')}
                    </span>
                    <select
                      data-testid="settings-quality-preset-select"
                      value={settings.rdp.quality_preset || 'smooth'}
                      onChange={(e) =>
                        void setViewerQualityPreset(e.target.value as ScreenQualityPreset)
                      }
                      className="hypo-select text-[#4ad9a0] font-semibold max-w-[240px]"
                    >
                      {Object.values(SCREEN_QUALITY_PRESETS).map((p) => (
                        <option key={p.id} value={p.id}>
                          {getLocalizedQualityLabel(p.id, lang)}
                        </option>
                      ))}
                    </select>
                  </label>

                  <HypoToggleRow
                    testId="settings-gaming-mode-toggle"
                    label={pick('Gaming Mode (Client)', 'Oyun Modu (İstemci)')}
                    description={pick(
                      '8-12 Mbps high bandwidth and locked 60 FPS for fast-motion gaming and video.',
                      'Yüksek hareketli oyun ve videolar için 8-12 Mbps yüksek bant genişliği ve kilitli 60 FPS talep eder.',
                    )}
                    title={pick(
                      'Requests 8-12 Mbps high bandwidth and locked 60 FPS for fast-motion gaming and video',
                      'İzleyici (istemci) olarak yüksek hareketli oyun ve videolar için 8-12 Mbps yüksek bant genişliği ve kilitli 60 FPS talep eder',
                    )}
                    checked={settings.rdp.quality_preset === 'gaming'}
                    onChange={(checked) =>
                      void setViewerQualityPreset(checked ? 'gaming' : 'best_motion')
                    }
                  />

                  <div className="flex flex-wrap items-center justify-between gap-2 text-[#f6f5fc]">
                    <span className="text-[13px] font-medium">
                      {pick('Broadcast Video Codec', 'Yayın Video Codec')}
                    </span>
                    <span className="px-3 py-1.5 rounded-lg bg-[#101016] border border-[var(--accent-border)] text-[var(--hypo-accent-text)] font-semibold text-xs">
                      {pick('Auto (Best · Viewer Selectable)', 'Otomatik (En İyi · İzleyici Seçebilir)')}
                    </span>
                  </div>

                  <div className="space-y-3 pt-2 border-t border-white/[0.075]">
                    <HypoToggleRow
                      label={pick('Dynamic network optimization', 'Dinamik ağ optimizasyonu')}
                      description={pick(
                        'Automatically tunes bitrate and smoothness based on ping and bandwidth.',
                        'Ping ve bant genişliğine göre bitrate ve akıcılığı otomatik ayarlar.',
                      )}
                      checked={settings.rdp.auto_optimize_network}
                      onChange={(checked) => patchSettings({ rdp: { auto_optimize_network: checked } })}
                    />
                    <HypoToggleRow
                      label={pick('Experimental Native D3D11 Window', 'Deneysel D3D11 Native Pencere')}
                      description={pick(
                        'Keep off if NVIDIA Overlay is active (default uses WebCodecs GPU + WebGL2).',
                        'NVIDIA Overlay varsa kapalı tutun (varsayılan WebCodecs GPU + WebGL2 kullanır).',
                      )}
                      checked={Boolean(settings.rdp.use_native_d3d11_presenter)}
                      onChange={(checked) =>
                        patchSettings({ rdp: { use_native_d3d11_presenter: checked } })
                      }
                    />
                    <HypoToggleRow
                      label={pick('Auto Clipboard Sync', 'Otomatik Pano Senkronu')}
                      description={pick(
                        'Syncs copied text between computers during an active RDP session.',
                        'RDP sırasında kopyalanan metinleri iki bilgisayar arasında senkronize eder.',
                      )}
                      checked={settings.rdp.auto_clipboard_sync}
                      onChange={(checked) => patchSettings({ rdp: { auto_clipboard_sync: checked } })}
                    />
                    <HypoToggleRow
                      label={pick('RDP Drag-and-Drop Files', 'RDP Dosya Sürükle-Bırak')}
                      description={pick(
                        'Transfers files dropped onto the remote screen directly to the host.',
                        'Uzak ekran penceresine sürüklenen dosyaları doğrudan karşı tarafa aktarır.',
                      )}
                      checked={settings.rdp.allow_drag_drop_files}
                      onChange={(checked) => patchSettings({ rdp: { allow_drag_drop_files: checked } })}
                    />
                  </div>

                  {isTauriEnv() && (
                    <div className="flex flex-wrap items-center justify-between gap-3 p-3 rounded-xl bg-[#101016] border border-white/[0.08]">
                      <div className="min-w-0 flex-1">
                        <div className="text-[13px] text-[#f6f5fc] font-semibold">
                          {pick('RDP Control in Admin Windows', 'Yönetici (Admin) Pencerelerinde RDP Kontrolü')}
                        </div>
                        <div className="text-[11px] text-[#9d9cb0] mt-0.5 leading-snug">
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
                        <span className="px-2.5 py-1 rounded-lg bg-[#4ad9a0]/15 border border-[#4ad9a0]/40 text-[#4ad9a0] font-bold text-[11px] shrink-0">
                          {pick('Admin Active', 'Yönetici Aktif')}
                        </span>
                      ) : (
                        <button
                          type="button"
                          data-testid="settings-rdp-elevate-btn"
                          onClick={() => void relaunchAsAdminForVnic()}
                          className="hypo-btn hypo-btn--sm !bg-[#f9be5f]/15 !border-[#f9be5f]/45 !text-[#f9be5f] shrink-0"
                        >
                          {pick('Restart as Admin', 'Yönetici Olarak Başlat')}
                        </button>
                      )}
                    </div>
                  )}
                </section>

                <section className="hypo-card space-y-2.5">
                  <h3 className="text-[15px] font-bold text-[#f6f5fc] m-0">
                    {pick('Download Folder', 'İndirme Klasörü')}
                  </h3>
                  <div className="flex gap-2">
                    <input
                      readOnly
                      value={settings.files.download_dir}
                      className="hypo-input flex-1 text-[#c2c1d1] font-mono text-xs"
                    />
                    <button
                      type="button"
                      onClick={handlePickDownloadDir}
                      className="hypo-btn"
                    >
                      <FolderOpen className="w-4 h-4 text-[var(--accent)]" /> {pick('Browse', 'Seç')}
                    </button>
                  </div>
                </section>
              </div>
            )}
            {/* Mobile Reset Action */}
            <div className="sm:hidden pt-3 border-t border-white/[0.075]">
              <button
                type="button"
                onClick={() =>
                  resetSettings().then(() =>
                    showToast(pick('Settings reset to defaults', 'Ayarlar sıfırlandı')),
                  )
                }
                className="hypo-btn hypo-btn--danger w-full"
              >
                <RotateCcw className="w-3.5 h-3.5" /> {t('settings.reset')}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
