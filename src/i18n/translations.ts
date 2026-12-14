import type { AppLanguage, ScreenQualityPreset } from '../bridge/tauri';
import { useAppStore } from '../store/useAppStore';

export type { AppLanguage };

export const TRANSLATIONS = {
  en: {
    // Tabs
    'tab.chat': 'Chat',
    'tab.stage': 'Stage',
    'tab.whiteboard': 'Whiteboard',
    'tab.vnet': 'Virtual LAN',

    // TitleBar
    'title.traffic': 'Traffic',
    'title.downloadWindows': 'Windows App',
    'title.downloadWindowsTitle': 'Download HYPO Desktop for Windows (Host RDP, GPU NVENC, Virtual LAN)',
    'title.sidebar': 'Toggle Sidebar',
    'title.overlay': 'Overlay (Alt+O)',
    'title.settings': 'Settings',
    'title.minimize': 'Minimize',
    'title.maximize': 'Maximize',
    'title.close': 'Hide to Tray',
    'title.rdpStop': 'STOP',

    // Welcome & Modals
    'welcome.title': 'Welcome to HYPO',
    'welcome.subtitle': 'Choose the display name that will be shown to other peers in rooms and chat.',
    'welcome.placeholder': 'Enter your username (e.g. Alex)',
    'welcome.submit': 'Save & Continue',
    'waiting.title': 'Waiting for Room Approval',
    'waiting.subtitle': 'Your room password was verified. An admitted member needs to approve your entry.',
    'waiting.totpPlaceholder': '6-digit Authenticator code',
    'waiting.totpAutoRdp': 'Auto-start screen & RDP after entry',
    'waiting.totpSubmit': 'Enter with 2FA',
    'waiting.leave': 'Cancel & Leave',
    'incoming.screenTitle': 'Screen Share Request',
    'incoming.screenDesc': '{name} is asking to view your screen.',
    'incoming.shareAll': 'Share All Screens',
    'incoming.pickSource': 'Choose Screen / Window',
    'incoming.deny': 'Decline',
    'incoming.rdpTitle': 'Remote Control (RDP) Request',
    'incoming.rdpDesc': '{name} wants to control your computer.',
    'incoming.permMouse': 'Mouse',
    'incoming.permKeyboard': 'Keyboard',
    'incoming.permClipboard': 'Clipboard',
    'incoming.approve': 'Approve',

    // Sidebar
    'sidebar.roomName': 'Room name',
    'sidebar.roomPassword': 'Room password (optional)',
    'sidebar.connect': 'Join Room',
    'sidebar.connecting': 'Connecting...',
    'sidebar.leave': 'Leave',
    'sidebar.copyRoom': 'Copy room name',
    'sidebar.retryP2p': 'Retry P2P',
    'sidebar.peers': 'PARTICIPANTS',
    'sidebar.pendingApproval': 'PENDING APPROVAL',
    'sidebar.you': 'You',
    'sidebar.watch': 'Watch Screen',
    'sidebar.requestScreen': 'Request Screen Share',
    'sidebar.requestRdp': 'Request Remote Control (RDP)',
    'sidebar.totpAccess': 'Unattended 2FA Access',
    'sidebar.mute': 'Mute',
    'sidebar.unmute': 'Unmute',
    'sidebar.deafen': 'Deafen',
    'sidebar.undeafen': 'Undeafen',
    'sidebar.clutch': 'Clutch Mode',
    'sidebar.pttHold': 'Push-to-Talk',
    'sidebar.videoCall': 'Video Call',
    'sidebar.stopCamera': 'Stop Camera',

    // Stage / RDP
    'stage.viewerMode': 'Viewer Mode',
    'stage.broadcasting': 'Live',
    'stage.viewers': '{count} viewers',
    'stage.title': 'Stage',
    'stage.audio': 'Audio',
    'stage.shareAll': 'Share All Screens ({count})',
    'stage.pickSource': 'Select Screen / Window',
    'stage.switchSource': 'Switch Screen / Window',
    'stage.stop': 'Stop',
    'stage.close': 'Close',
    'stage.showPreview': 'Show Preview',
    'stage.hidePreview': 'Hide Preview',
    'stage.gamingMode': 'Gaming Mode',
    'stage.allScreens': 'All',
    'stage.screenN': 'Screen {n}',
    'stage.watchApprove': 'Watch Stream',
    'stage.watchDecline': 'Dismiss',
    'stage.sharingNotice': '{name} is sharing screen',
    'stage.leaveRdp': 'Stop Control',
    'stage.fullscreen': 'Fullscreen',
    'stage.exitFullscreen': 'Exit Fullscreen',
    'stage.hideBar': 'Hide',
    'stage.pinBar': 'Pin',
    'stage.previewCount': 'Preview ({count})',
    'stage.vfrTitle': 'Broadcast Active · VFR Power Saving',
    'stage.vfrDesc': 'While local preview is hidden, static screens drop to 0 FPS with zero wasted GPU or upload.',
    'stage.elevatingTitle': '{name} is restarting as Administrator...',
    'stage.elevatingDesc': 'Room approval, screen share, and full Admin RDP control will resume automatically.',
    'stage.connectingTo': 'Connecting to {name}...',
    'stage.activeStreamHint': 'Active Stream Available',
    'stage.watchHint': 'Tap Watch above or select a peer from the sidebar.',
    'stage.rdpHint': 'Use the hand icon next to a participant to request RDP control.',
    'stage.webHostNotice': 'Hosting screen share or RDP requires the Windows desktop app. Web browsers can watch streams and control remote PCs.',
    'stage.mobileOptions': 'Options',
    'stage.mobileKeyboard': 'Keys',
    'stage.mobileRightClick': 'R-Click',
    'stage.mobileDrag': 'Drag',
    'stage.mobileResetZoom': 'Reset Zoom',
    'stage.mobileTouchHint': 'Pinch to zoom · Drag to aim center cursor · Tap to click · 2-finger tap for right-click',

    // Quality presets
    'preset.text_15': 'Office / Text · Native 1440p (Ultra Crisp)',
    'preset.sharp': 'Sharp · 1080p',
    'preset.smooth': 'Smooth · 1080p60',
    'preset.best_motion': 'Best Quality · 1080p60 (4-5 Mbps)',
    'preset.gaming': 'Gaming Mode · 1080p60 (8-12 Mbps)',
    'preset.ultra': 'Ultra · 1440p60',
    'preset.eco': 'Data Saver · 720p',

    // Settings
    'settings.title': 'Settings',
    'settings.tabGeneral': 'General & Network',
    'settings.tabSecurity': '2FA Security',
    'settings.tabUi': 'Appearance',
    'settings.tabAudio': 'Audio & AI',
    'settings.tabHotkeys': 'Hotkeys',
    'settings.tabRdpFiles': 'RDP & Files',
    'settings.language': 'Language',
    'settings.languageDesc': 'Choose interface language (applies immediately)',
    'settings.reset': 'Reset Defaults',
    'settings.close': 'Done',
  },
  tr: {
    // Tabs
    'tab.chat': 'Sohbet',
    'tab.stage': 'Yayın',
    'tab.whiteboard': 'Çalışma Tahtası',
    'tab.vnet': 'Sanal Ağ',

    // TitleBar
    'title.traffic': 'Ağ Trafiği',
    'title.downloadWindows': 'Windows İndir',
    'title.downloadWindowsTitle': 'Windows için HYPO masaüstü uygulamasını indir (Host RDP, GPU NVENC, Sanal Ağ)',
    'title.sidebar': 'Kenar Çubuğu',
    'title.overlay': 'Overlay (Alt+O)',
    'title.settings': 'Ayarlar',
    'title.minimize': 'Küçült',
    'title.maximize': 'Tam Ekran',
    'title.close': 'Tepsiye Gizle',
    'title.rdpStop': 'KES',

    // Welcome & Modals
    'welcome.title': "HYPO'ya Hoş Geldiniz",
    'welcome.subtitle': 'Odada ve sohbette diğer katılımcılara görünecek kullanıcı adınızı yazın.',
    'welcome.placeholder': 'Kullanıcı adınız (örn. Ahmet)',
    'welcome.submit': 'Kaydet ve Devam Et',
    'waiting.title': 'Oda Onayı Bekleniyor',
    'waiting.subtitle': 'Oda şifresi doğrulandı. Odadaki bir katılımcının sizi onaylaması bekleniyor.',
    'waiting.totpPlaceholder': '6 haneli Authenticator kodu',
    'waiting.totpAutoRdp': 'Girişte ekran ve RDP otomatik başlasın',
    'waiting.totpSubmit': '2FA ile Gir',
    'waiting.leave': 'Vazgeç ve Ayrıl',
    'incoming.screenTitle': 'Ekran Paylaşımı İsteği',
    'incoming.screenDesc': '{name} ekranınızı izlemek istiyor.',
    'incoming.shareAll': 'Tüm Ekranları Paylaş',
    'incoming.pickSource': 'Ekran / Pencere Seç',
    'incoming.deny': 'Reddet',
    'incoming.rdpTitle': 'Uzak Masaüstü (RDP) İsteği',
    'incoming.rdpDesc': '{name} bilgisayarınızı kontrol etmek istiyor.',
    'incoming.permMouse': 'Fare',
    'incoming.permKeyboard': 'Klavye',
    'incoming.permClipboard': 'Pano',
    'incoming.approve': 'Onayla',

    // Sidebar
    'sidebar.roomName': 'Oda adı',
    'sidebar.roomPassword': 'Oda şifresi (isteğe bağlı)',
    'sidebar.connect': 'Odaya Katıl',
    'sidebar.connecting': 'Bağlanıyor...',
    'sidebar.leave': 'Ayrıl',
    'sidebar.copyRoom': 'Oda adını kopyala',
    'sidebar.retryP2p': 'Yeniden Ara',
    'sidebar.peers': 'KATILIMCILAR',
    'sidebar.pendingApproval': 'ONAY BEKLEYENLER',
    'sidebar.you': 'Sen',
    'sidebar.watch': 'Yayını İzle',
    'sidebar.requestScreen': 'Ekran Paylaşımı İste',
    'sidebar.requestRdp': 'Uzak Kontrol (RDP) İste',
    'sidebar.totpAccess': '2FA Gözetimsiz Erişim',
    'sidebar.mute': 'Sustur',
    'sidebar.unmute': 'Sesi Aç',
    'sidebar.deafen': 'Sağırlaştır',
    'sidebar.undeafen': 'Sesi Geri Aç',
    'sidebar.clutch': 'Odak Modu',
    'sidebar.pttHold': 'Bas-Konuş',
    'sidebar.videoCall': 'Görüntülü Görüşme',
    'sidebar.stopCamera': 'Kamerayı Kapat',

    // Stage / RDP
    'stage.viewerMode': 'İzleyici Modu',
    'stage.broadcasting': 'Yayında',
    'stage.viewers': '{count} izleyici',
    'stage.title': 'Yayın',
    'stage.audio': 'Ses',
    'stage.shareAll': 'Tüm Ekranları Paylaş ({count})',
    'stage.pickSource': 'Ekran / Pencere Seç',
    'stage.switchSource': 'Ekran / Pencere Değiştir',
    'stage.stop': 'Durdur',
    'stage.close': 'Kapat',
    'stage.showPreview': 'Önizlemeyi Göster',
    'stage.hidePreview': 'Önizlemeyi Gizle',
    'stage.gamingMode': 'Oyun Modu',
    'stage.allScreens': 'Tümü',
    'stage.screenN': '{n}. Ekran',
    'stage.watchApprove': 'Yayını İzle (Onayla)',
    'stage.watchDecline': 'Reddet',
    'stage.sharingNotice': '{name} yayın yapıyor',
    'stage.leaveRdp': 'Kontrolü Bırak',
    'stage.fullscreen': 'Tam Ekran',
    'stage.exitFullscreen': 'Tam Ekrandan Çık',
    'stage.hideBar': 'Gizle',
    'stage.pinBar': 'Sabitle',
    'stage.previewCount': 'Önizleme ({count})',
    'stage.vfrTitle': 'Yayın Aktif · VFR Tasarruf Modu',
    'stage.vfrDesc': 'Yerel önizleme kapalıyken ekran durağan olduğunda FPS otomatik 0’a düşer ve gereksiz GPU/ağ kullanımı olmaz.',
    'stage.elevatingTitle': '{name} Yönetici olarak yeniden başlatılıyor...',
    'stage.elevatingDesc': 'Host yeniden bağlandığında oda onayı, ekran paylaşımı ve RDP kontrolü otomatik olarak kaldığı yerden devam edecek.',
    'stage.connectingTo': '{name} yayınına bağlanılıyor...',
    'stage.activeStreamHint': 'Aktif Yayın Mevcut',
    'stage.watchHint': 'İzlemek için yukarıdaki kartı veya soldaki katılımcı ikonunu kullanın.',
    'stage.rdpHint': 'RDP isteği için soldaki katılımcıların yanındaki el ikonunu kullanın.',
    'stage.webHostNotice': 'Ekran paylaşmak veya RDP Host olmak için Windows masaüstü uygulaması gerekir. Tarayıcıdan yayın izleyebilir ve uzak PC kontrol edebilirsiniz.',
    'stage.mobileOptions': 'Seçenekler',
    'stage.mobileKeyboard': 'Klavye',
    'stage.mobileRightClick': 'Sağ Tık',
    'stage.mobileDrag': 'Sürükle',
    'stage.mobileResetZoom': 'Sıfırla',
    'stage.mobileTouchHint': '2 parmak yakınlaştır · Sürükleyerek ortadaki fareyi götür · Dokunarak tıkla · 2 parmak sağ tık',

    // Quality presets
    'preset.text_15': 'Metin / Ofis · Doğal 1440p (Ultra Net Yazı)',
    'preset.sharp': 'Keskin · 1080p',
    'preset.smooth': 'Akıcı · 1080p60',
    'preset.best_motion': 'En İyi Kalite · 1080p60 (4-5 Mbps)',
    'preset.gaming': 'Oyun Modu · 1080p60 (8-12 Mbps)',
    'preset.ultra': 'Ultra · 1440p60',
    'preset.eco': 'Tasarruf · 720p',

    // Settings
    'settings.title': 'Ayarlar',
    'settings.tabGeneral': 'Genel ve Ağ',
    'settings.tabSecurity': '2FA Güvenlik',
    'settings.tabUi': 'Görünüm',
    'settings.tabAudio': 'Ses & AI',
    'settings.tabHotkeys': 'Kısayollar',
    'settings.tabRdpFiles': 'RDP & Dosya',
    'settings.language': 'Dil / Language',
    'settings.languageDesc': 'Arayüz dilini seçin (anında uygulanır)',
    'settings.reset': 'Varsayılana Sıfırla',
    'settings.close': 'Tamam',
  },
} as const;

export type TranslationKey = keyof typeof TRANSLATIONS.en;

export function translate(
  lang: AppLanguage | string | undefined,
  key: TranslationKey,
  vars?: Record<string, string | number>,
): string {
  const effective: AppLanguage = lang === 'tr' ? 'tr' : 'en';
  let text: string = TRANSLATIONS[effective][key] ?? TRANSLATIONS.en[key] ?? key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      text = text.replace(`{${k}}`, String(v));
    }
  }
  return text;
}

export function getLocalizedQualityLabel(
  presetId: ScreenQualityPreset,
  lang: AppLanguage | string | undefined,
): string {
  const key = `preset.${presetId}` as TranslationKey;
  return translate(lang, key);
}

export function useI18n() {
  const rawLang = useAppStore((s) => s.settings.ui.language);
  const lang: AppLanguage = rawLang === 'tr' ? 'tr' : 'en';
  const t = (key: TranslationKey, vars?: Record<string, string | number>) =>
    translate(lang, key, vars);
  const pick = <T,>(enVal: T, trVal: T): T => (lang === 'tr' ? trVal : enVal);
  return { lang, t, pick };
}
