import { useEffect, useRef, useState } from 'react';
import {
  AppWindow,
  Camera,
  Check,
  ChevronDown,
  ChevronUp,
  Download,
  ExternalLink,
  Eye,
  File as FileIcon,
  FileUp,
  FolderOpen,
  LogIn,
  Maximize,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  Monitor,
  Paperclip,
  Pause,
  Play,
  RefreshCw,
  Save,
  Send,
  SlidersHorizontal,
  Smile,
  Square,
  SwitchCamera,
  Trash2,
  Video,
  VideoOff,
  Volume2,
  X,
} from 'lucide-react';
import {
  fileRevealInExplorer,
  fileSaveBytes,
  isTauriEnv,
  openExternalUrl,
  pickFilesToSend,
  pickSaveFilePath,
  subscribeWindowFileDrop,
} from '../bridge/tauri';
import {
  type CapturedMediaResult,
  ScreenVideoRecorder,
  VoiceNoteRecorder,
  captureChatScreenshot,
} from '../media/chatRecorder';
import { isLikelyMobileDevice } from '../media/webcamManager';
import { useI18n } from '../i18n/translations';
import { type ChatAttachmentMeta, trysteroEngine } from '../net/trysteroEngine';
import { useAppStore } from '../store/useAppStore';
import {
  CHAT_AUTO_ACCEPT_LIMIT_BYTES,
  EMOJI_CATEGORIES,
  classifyAttachmentKind,
  extractYoutubeLinks,
  formatBytes,
  formatDuration,
  getYoutubeThumbnailUrl,
  parseChatTextSegments,
} from '../utils/chatMedia';
import { getRoomUserColor } from '../utils/userColor';
import { WebcamFeed } from './WebcamFeed';

export function ChatPanel() {
  const {
    connected,
    admissionState,
    roomId,
    peers,
    chatMessages,
    muted,
    speaking,
    webcamActive,
    webcamBusy,
    webcamFacingMode,
    localWebcamStream,
    videoInputs,
    hiddenChatWebcams,
    chatVideoCallOpen,
    chatVideoSpotlightId,
    joinRoom,
    toggleMute,
    toggleWebcam,
    switchWebcamCamera,
    toggleChatWebcamHidden,
    showAllHiddenChatWebcams,
    setChatVideoCallOpen,
    setChatVideoSpotlightId,
    setShowSettings,
    sendChatMessage,
    sendChatFilesFromPaths,
    sendChatBlobAttachment,
    acceptChatAttachment,
    rejectChatAttachment,
    cancelChatAttachment,
    monitors,
    capturableWindows,
    refreshMonitors,
    refreshWindows,
    settings,
    showToast,
  } = useAppStore();
  const { pick } = useI18n();

  const [text, setText] = useState('');
  const [showAttachMenu, setShowAttachMenu] = useState(false);
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const [emojiCategory, setEmojiCategory] = useState(EMOJI_CATEGORIES[0].id);
  const [dragOver, setDragOver] = useState(false);

  // Capture source picker modal for Screenshot or Screen Video Recording
  const [capturePickerMode, setCapturePickerMode] = useState<'screenshot' | 'video' | null>(null);
  const [capturePickerTab, setCapturePickerTab] = useState<'screens' | 'windows'>('screens');
  const [recordIncludeMic, setRecordIncludeMic] = useState(true);

  // Active recording states
  const [voiceRecording, setVoiceRecording] = useState(false);
  const [screenRecState, setScreenRecState] = useState<'idle' | 'recording' | 'paused'>('idle');
  const [recordingSec, setRecordingSec] = useState(0);

  // Pending captured media waiting for user approval (send to chat OR save to PC)
  const [pendingMedia, setPendingMedia] = useState<CapturedMediaResult | null>(null);
  const [sendingMedia, setSendingMedia] = useState(false);

  // Lightbox for clicked chat images
  const [lightboxImage, setLightboxImage] = useState<{ url: string; filename: string } | null>(null);

  const bottomRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const browserFileInputRef = useRef<HTMLInputElement | null>(null);
  const voiceRecRef = useRef<VoiceNoteRecorder | null>(null);
  const screenRecRef = useRef<ScreenVideoRecorder | null>(null);

  const isAdmitted = connected && admissionState === 'admitted';
  const selfId = trysteroEngine.selfId;
  const peerList = Object.values(peers);
  const canSwitchCamera = isLikelyMobileDevice() || videoInputs.length > 1;

  const videoParticipants: Array<{
    id: string;
    name: string;
    isSelf: boolean;
    stream?: MediaStream | null;
    speaking: boolean;
    muted: boolean;
    mirror: boolean;
  }> = [];
  if (webcamActive) {
    videoParticipants.push({
      id: selfId,
      name: settings.nickname || pick('You', 'Sen'),
      isSelf: true,
      stream: localWebcamStream,
      speaking,
      muted,
      mirror: webcamFacingMode === 'user',
    });
  }
  for (const peer of peerList) {
    if (peer.sharingWebcam || peer.webcamStream) {
      videoParticipants.push({
        id: peer.id,
        name: peer.nickname,
        isSelf: false,
        stream: peer.webcamStream,
        speaking: peer.speaking,
        muted: peer.muted,
        mirror: false,
      });
    }
  }
  const hasActiveVideoCall = videoParticipants.length > 0;
  const visibleVideoTiles = videoParticipants.filter((vp) => !hiddenChatWebcams[vp.id]);
  const hiddenVideoTiles = videoParticipants.filter((vp) => Boolean(hiddenChatWebcams[vp.id]));
  const spotlightTile = chatVideoSpotlightId
    ? visibleVideoTiles.find((vp) => vp.id === chatVideoSpotlightId) ?? null
    : null;

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [chatMessages.length]);

  // Clean up recorders and preview URLs on unmount
  useEffect(() => {
    return () => {
      voiceRecRef.current?.cancel();
      screenRecRef.current?.cancel().catch(() => {});
    };
  }, []);

  // Recording elapsed timer
  useEffect(() => {
    if (!voiceRecording && screenRecState === 'idle') {
      setRecordingSec(0);
      return;
    }
    const id = window.setInterval(() => {
      if (screenRecState !== 'idle' && screenRecRef.current) {
        setRecordingSec(Math.floor(screenRecRef.current.getElapsedSeconds()));
      } else if (voiceRecording) {
        setRecordingSec((s) => s + 1);
      }
    }, 500);
    return () => window.clearInterval(id);
  }, [voiceRecording, screenRecState]);

  // Native Tauri v2 OS Drag-and-Drop onto ChatPanel
  useEffect(() => {
    let mounted = true;
    let unlisten: (() => void) | null = null;
    subscribeWindowFileDrop({
      onHover: (hovering) => {
        if (mounted) setDragOver(hovering);
      },
      onDrop: async (paths) => {
        if (!mounted || !paths.length) return;
        const st = useAppStore.getState();
        if (!st.connected || st.admissionState !== 'admitted') return;
        await st.sendChatFilesFromPaths(paths);
      },
    }).then((fn) => {
      if (mounted) unlisten = fn;
      else fn();
    });
    return () => {
      mounted = false;
      unlisten?.();
    };
  }, []);

  const clearPendingMedia = () => {
    if (pendingMedia?.previewUrl) {
      URL.revokeObjectURL(pendingMedia.previewUrl);
    }
    setPendingMedia(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAdmitted) return;
    if (pendingMedia) {
      await handleApproveSendPendingMedia();
      return;
    }
    if (!text.trim()) return;
    await sendChatMessage(text);
    setText('');
  };

  const handlePickFiles = async () => {
    setShowAttachMenu(false);
    if (!isAdmitted) return;
    if (isTauriEnv()) {
      const paths = await pickFilesToSend();
      if (paths.length > 0) {
        await sendChatFilesFromPaths(paths);
      }
    } else {
      browserFileInputRef.current?.click();
    }
  };

  const handleBrowserFilesSelected = async (files: FileList | null) => {
    if (!files || files.length === 0 || !isAdmitted) return;
    for (const f of Array.from(files)) {
      await sendChatBlobAttachment(f, f.name, { mimeType: f.type });
    }
    if (browserFileInputRef.current) browserFileInputRef.current.value = '';
  };

  const handlePaste = async (e: React.ClipboardEvent<HTMLInputElement>) => {
    if (!isAdmitted) return;
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of Array.from(items)) {
      if (item.type.startsWith('image/')) {
        const blob = item.getAsFile();
        if (blob) {
          e.preventDefault();
          clearPendingMedia();
          const ext = item.type.split('/')[1] || 'png';
          setPendingMedia({
            blob,
            filename: `pano-resim-${Date.now()}.${ext}`,
            mimeType: item.type,
            previewUrl: URL.createObjectURL(blob),
          });
          return;
        }
      }
    }
  };

  // --- Voice Note Recording ---
  const handleToggleVoiceRecord = async () => {
    if (!isAdmitted) return;
    if (voiceRecording) {
      try {
        const res = await voiceRecRef.current?.stop();
        setVoiceRecording(false);
        if (res && res.blob.size > 0) {
          clearPendingMedia();
          setPendingMedia(res);
        }
      } catch (err) {
        setVoiceRecording(false);
        showToast(`Ses kaydı durdurulamadı: ${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }
    try {
      setShowAttachMenu(false);
      setShowEmojiPicker(false);
      const rec = new VoiceNoteRecorder();
      voiceRecRef.current = rec;
      await rec.start(settings.audio.input_device_id);
      setRecordingSec(0);
      setVoiceRecording(true);
    } catch (err) {
      showToast(`Mikrofon kaydı başlatılamadı: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleCancelVoiceRecord = () => {
    voiceRecRef.current?.cancel();
    voiceRecRef.current = null;
    setVoiceRecording(false);
  };

  // --- Screenshot & Screen Video Recording ---
  const openCapturePicker = (mode: 'screenshot' | 'video') => {
    setShowAttachMenu(false);
    setShowEmojiPicker(false);
    refreshMonitors();
    refreshWindows();
    setCapturePickerTab('screens');
    setCapturePickerMode(mode);
  };

  const handleCaptureSourceChosen = async (
    target: { kind: 'monitor'; monitorId: string; label: string } | { kind: 'window'; hwnd: number; label: string },
  ) => {
    const mode = capturePickerMode;
    setCapturePickerMode(null);
    if (!mode) return;

    if (mode === 'screenshot') {
      try {
        const shot = await captureChatScreenshot(
          target.kind === 'monitor' ? { monitorId: target.monitorId } : { hwnd: target.hwnd },
        );
        clearPendingMedia();
        setPendingMedia(shot);
      } catch (err) {
        showToast(`Ekran görüntüsü alınamadı: ${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }

    // Screen video recording
    try {
      const rec = new ScreenVideoRecorder();
      screenRecRef.current = rec;
      await rec.start(target, {
        includeMic: recordIncludeMic,
        inputDeviceId: settings.audio.input_device_id,
      });
      setRecordingSec(0);
      setScreenRecState('recording');
    } catch (err) {
      showToast(`Ekran video kaydı başlatılamadı: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handlePauseResumeScreenRecord = () => {
    const rec = screenRecRef.current;
    if (!rec) return;
    if (screenRecState === 'recording') {
      rec.pause();
      setScreenRecState('paused');
    } else if (screenRecState === 'paused') {
      rec.resume();
      setScreenRecState('recording');
    }
  };

  const handleStopScreenRecord = async () => {
    const rec = screenRecRef.current;
    if (!rec) return;
    try {
      const result = await rec.stop();
      screenRecRef.current = null;
      setScreenRecState('idle');
      clearPendingMedia();
      setPendingMedia(result);
    } catch (err) {
      setScreenRecState('idle');
      showToast(`Kayıt sonlandırılamadı: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleCancelScreenRecord = async () => {
    await screenRecRef.current?.cancel().catch(() => {});
    screenRecRef.current = null;
    setScreenRecState('idle');
  };

  // --- Approve Send or Save Pending Captured Media ---
  const handleApproveSendPendingMedia = async () => {
    if (!pendingMedia || !isAdmitted || sendingMedia) return;
    setSendingMedia(true);
    try {
      await sendChatBlobAttachment(pendingMedia.blob, pendingMedia.filename, {
        text: text.trim(),
        durationSec: pendingMedia.durationSec,
        thumbnailDataUrl: pendingMedia.posterDataUrl,
        mimeType: pendingMedia.mimeType,
      });
      setText('');
      clearPendingMedia();
    } finally {
      setSendingMedia(false);
    }
  };

  const handleSaveBlobToPc = async (blob: Blob, filename: string) => {
    try {
      if (isTauriEnv()) {
        const dest = await pickSaveFilePath(filename);
        if (!dest) return;
        const bytes = new Uint8Array(await blob.arrayBuffer());
        await fileSaveBytes(dest, bytes);
        showToast(`Kaydedildi: ${dest}`);
      } else {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.click();
        URL.revokeObjectURL(url);
        showToast(`İndirildi: ${filename}`);
      }
    } catch (err) {
      showToast(`Kaydetme hatası: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const insertEmoji = (emoji: string) => {
    setText((prev) => `${prev}${emoji}`);
    inputRef.current?.focus();
  };

  const pendingKind = pendingMedia
    ? classifyAttachmentKind(pendingMedia.filename, pendingMedia.mimeType)
    : null;

  // Iconic HYPO Welcome Hero when disconnected
  if (!connected && chatMessages.length === 0) {
    const defaultRoom = settings.last_room || 'hypo-lobby';
    return (
      <section className="hypo-hero-empty hypo-rise">
        <div className="welcome-content">
          <div className="welcome-orbit" aria-hidden="true">
            <img src="./orbit.png" alt="" width={2021} height={778} />
            <i />
            <i />
            <i />
          </div>
          <h1>{pick('Welcome to HYPO', "HYPO'ya hoş geldin")}</h1>
          <p>
            {pick(
              'Join a room to voice chat, share your screen, control remote desktops, and collaborate with your team.',
              'Ekibinle sesli sohbet etmek, ekranını paylaşmak, uzaktan masaüstü yönetmek ve birlikte çalışmak için bir odaya bağlan.',
            )}
          </p>
          <div className="flex items-center justify-center gap-3 mt-7 px-3 flex-wrap">
            <button
              type="button"
              onClick={() => joinRoom(defaultRoom, settings.room_password || '', settings.signaling_strategy || 'nostr')}
              className="hypo-btn hypo-btn--primary min-h-[44px] px-5 rounded-[11px] text-sm"
            >
              <LogIn className="w-4 h-4" />
              {pick(`Join room (#${defaultRoom})`, `Odaya bağlan (#${defaultRoom})`)}
            </button>
            <button
              type="button"
              onClick={() => setShowSettings(true, 'network')}
              className="hypo-btn min-h-[44px] px-5 rounded-[11px] text-sm"
            >
              <SlidersHorizontal className="w-4 h-4" />
              {pick('Connection settings', 'Bağlantı ayarları')}
            </button>
          </div>
        </div>
      </section>
    );
  }

  return (
    <div
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          setDragOver(true);
        }
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        handleBrowserFilesSelected(e.dataTransfer.files);
      }}
      className={`relative h-full flex flex-col p-2 sm:p-3.5 gap-2 sm:gap-2.5 overflow-hidden bg-[#101016] ${
        dragOver ? 'ring-2 ring-inset ring-[var(--accent)]/70 bg-[#1a1529]/60' : ''
      }`}
    >
      {/* Drag-and-drop overlay */}
      {dragOver && (
        <div className="absolute inset-3 z-30 rounded-2xl bg-[#191529]/90 border-2 border-dashed border-[var(--accent)] backdrop-blur-sm flex flex-col items-center justify-center gap-2 pointer-events-none">
          <FileUp className="w-10 h-10 text-[var(--accent)]" />
          <div className="text-sm font-bold text-[#f6f5fc]">
            {pick('Drop to send in chat', 'Sohbete Göndermek İçin Bırakın')}
          </div>
          <div className="text-xs text-[#c2c1d1]">
            {pick(
              'Under 100 MB sends immediately; over 100 MB asks receiver approval',
              '100 MB altı anında, 100 MB üzeri alıcı onayıyla aktarılır',
            )}
          </div>
        </div>
      )}

      {/* Hidden browser file input fallback */}
      <input
        ref={browserFileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => handleBrowserFilesSelected(e.target.files)}
      />

      {/* In-Chat Video Call Header Bar */}
      {isAdmitted && (
        <div
          data-testid="chat-video-bar"
          className="flex flex-wrap items-center justify-between gap-2 px-2.5 sm:px-3 py-1.5 rounded-xl bg-[#161621] border border-white/[0.08] shrink-0"
        >
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-xs font-bold text-[#f6f5fc] truncate">#{roomId || pick('room', 'oda')}</span>
            {hasActiveVideoCall && (
              <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-[#4ad9a0]/15 border border-[#4ad9a0]/35 text-[#4ad9a0] text-[10.5px] font-bold shrink-0">
                <span className="w-1.5 h-1.5 rounded-full bg-[#4ad9a0] animate-pulse" />
                {pick(`Video Call (${videoParticipants.length})`, `Görüntülü Görüşme (${videoParticipants.length})`)}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {webcamActive && canSwitchCamera && (
              <button
                type="button"
                disabled={webcamBusy}
                onClick={() => void switchWebcamCamera()}
                data-testid="chat-webcam-flip"
                className="hypo-btn hypo-btn--sm"
                title={pick('Switch camera (Front/Rear)', 'Kamerayı Değiştir (Ön/Arka)')}
              >
                <SwitchCamera className="w-3.5 h-3.5 text-[var(--accent)]" />
                <span className="hidden sm:inline">
                  {webcamFacingMode === 'user'
                    ? pick('Rear', 'Arka')
                    : pick('Front', 'Ön')}
                </span>
              </button>
            )}

            <button
              type="button"
              disabled={webcamBusy}
              onClick={() => void toggleWebcam()}
              data-testid="chat-webcam-toggle"
              className={`hypo-btn hypo-btn--sm ${
                webcamActive
                  ? 'hypo-btn--danger'
                  : hasActiveVideoCall
                    ? '!bg-[#4ad9a0]/18 !text-[#6ee7b7] !border-[#4ad9a0]/40 hover:!bg-[#4ad9a0]/28'
                    : 'hypo-btn--outline'
              }`}
              title={
                webcamActive
                  ? pick('Turn off camera', 'Kamerayı Kapat')
                  : pick('Join with webcam / phone camera', 'Webcam veya telefon kamerası ile görüntülü görüşmeye katıl')
              }
            >
              {webcamActive ? (
                <>
                  <VideoOff className="w-3.5 h-3.5" />
                  <span>{pick('Stop Camera', 'Kamerayı Kapat')}</span>
                </>
              ) : (
                <>
                  <Video className="w-3.5 h-3.5" />
                  <span>
                    {hasActiveVideoCall
                      ? pick('Join Video', 'Kamerayla Katıl')
                      : pick('Video Call', 'Görüntülü Görüşme')}
                  </span>
                </>
              )}
            </button>

            {hasActiveVideoCall && (
              <button
                type="button"
                onClick={() => setChatVideoCallOpen(!chatVideoCallOpen)}
                data-testid="chat-video-panel-toggle"
                className="hypo-icon-btn w-8 h-8"
                title={
                  chatVideoCallOpen
                    ? pick('Hide video panel', 'Görüntülü görüşme panelini gizle')
                    : pick('Show video panel', 'Görüntülü görüşme panelini göster')
                }
                aria-label={
                  chatVideoCallOpen
                    ? pick('Hide video panel', 'Görüntülü görüşme panelini gizle')
                    : pick('Show video panel', 'Görüntülü görüşme panelini göster')
                }
              >
                {chatVideoCallOpen ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
              </button>
            )}
          </div>
        </div>
      )}

      {/* In-Chat Active Video Call Stage */}
      {isAdmitted && hasActiveVideoCall && chatVideoCallOpen && (
        <section
          data-testid="chat-video-call-panel"
          aria-label={pick('Video call', 'Görüntülü görüşme')}
          className="rounded-xl bg-[#14141e] border border-[var(--accent-border)]/70 p-2 sm:p-2.5 shrink-0 space-y-2 shadow-[0_8px_28px_rgba(0,0,0,0.35)]"
        >
          {visibleVideoTiles.length === 0 ? (
            <div className="py-3 px-2 flex flex-wrap items-center justify-between gap-2 text-xs text-[#c2c1d1]">
              <span>
                {pick(
                  'All camera tiles are hidden in chat.',
                  'Sohbetteki tüm kamera görüntüleri gizlendi.',
                )}
              </span>
              <button
                type="button"
                onClick={() => showAllHiddenChatWebcams()}
                className="hypo-btn hypo-btn--sm hypo-btn--outline"
              >
                <Eye className="w-3.5 h-3.5" />
                {pick('Show cameras', 'Kameraları Göster')}
              </button>
            </div>
          ) : spotlightTile ? (
            <div className="space-y-2">
              <div
                data-testid={`chat-webcam-tile-${spotlightTile.isSelf ? 'self' : spotlightTile.id}`}
                className={`relative w-full aspect-video max-h-[34dvh] sm:max-h-[40dvh] rounded-lg overflow-hidden bg-black border transition ${
                  spotlightTile.speaking && !spotlightTile.muted
                    ? 'border-[#4ad9a0] shadow-[0_0_0_1px_rgba(74,217,160,0.45)]'
                    : 'border-white/12'
                }`}
              >
                <WebcamFeed
                  stream={spotlightTile.stream}
                  mirror={spotlightTile.mirror}
                  label={spotlightTile.name}
                />
                <div className="absolute bottom-2 left-2 flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-black/65 backdrop-blur-xs text-[11px] font-semibold text-[#f6f5fc]">
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      spotlightTile.speaking && !spotlightTile.muted ? 'bg-[#4ad9a0]' : 'bg-[var(--accent)]'
                    }`}
                  />
                  <span className="truncate max-w-[160px]">
                    {spotlightTile.name}
                    {spotlightTile.isSelf ? ` (${pick('You', 'Sen')})` : ''}
                  </span>
                  {spotlightTile.muted && <MicOff className="w-3 h-3 text-[#ff8b9c] shrink-0" />}
                </div>
                <div className="absolute top-2 right-2 flex items-center gap-1">
                  {spotlightTile.isSelf && canSwitchCamera && (
                    <button
                      type="button"
                      disabled={webcamBusy}
                      onClick={() => void switchWebcamCamera()}
                      className="p-1.5 rounded-md bg-black/65 hover:bg-black/85 text-[#f6f5fc] backdrop-blur-xs transition"
                      title={pick('Switch camera', 'Kamerayı Değiştir')}
                    >
                      <SwitchCamera className="w-3.5 h-3.5" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setChatVideoSpotlightId(null)}
                    className="p-1.5 rounded-md bg-black/65 hover:bg-black/85 text-[#f6f5fc] backdrop-blur-xs transition"
                    title={pick('Grid view', 'Izgara görünümü')}
                  >
                    <Minimize2 className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => toggleChatWebcamHidden(spotlightTile.id)}
                    className="p-1.5 rounded-md bg-black/65 hover:bg-black/85 text-[#f6f5fc] backdrop-blur-xs transition"
                    title={pick('Hide camera', 'Kamerayı gizle')}
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              {visibleVideoTiles.length > 1 && (
                <div className="flex items-center gap-2 overflow-x-auto pb-0.5">
                  {visibleVideoTiles
                    .filter((vp) => vp.id !== spotlightTile.id)
                    .map((vp) => (
                      <button
                        key={vp.id}
                        type="button"
                        onClick={() => setChatVideoSpotlightId(vp.id)}
                        className={`relative shrink-0 w-28 sm:w-32 aspect-video rounded-lg overflow-hidden bg-black border transition ${
                          vp.speaking && !vp.muted
                            ? 'border-[#4ad9a0]'
                            : 'border-white/12 hover:border-[var(--accent)]'
                        }`}
                      >
                        <WebcamFeed stream={vp.stream} mirror={vp.mirror} compact label={vp.name} />
                        <span className="absolute bottom-1 left-1 px-1.5 py-0.5 rounded bg-black/70 text-[10px] font-semibold text-[#f6f5fc] truncate max-w-[90%]">
                          {vp.name}
                        </span>
                      </button>
                    ))}
                </div>
              )}
            </div>
          ) : (
            <div
              className={
                visibleVideoTiles.length === 1
                  ? 'max-w-[380px] mx-auto w-full'
                  : visibleVideoTiles.length === 2
                    ? 'grid grid-cols-2 gap-2'
                    : 'grid grid-cols-2 sm:grid-cols-3 gap-2 max-h-[36dvh] sm:max-h-[40dvh] overflow-y-auto'
              }
            >
              {visibleVideoTiles.map((vp) => (
                <div
                  key={vp.id}
                  data-testid={`chat-webcam-tile-${vp.isSelf ? 'self' : vp.id}`}
                  className={`relative w-full aspect-video ${
                    visibleVideoTiles.length <= 2 ? 'max-h-[28dvh] sm:max-h-[32dvh]' : 'max-h-[22dvh]'
                  } rounded-lg overflow-hidden bg-black border transition group ${
                    vp.speaking && !vp.muted
                      ? 'border-[#4ad9a0] shadow-[0_0_0_1px_rgba(74,217,160,0.45)]'
                      : 'border-white/12'
                  }`}
                >
                  <WebcamFeed stream={vp.stream} mirror={vp.mirror} compact={visibleVideoTiles.length > 2} label={vp.name} />
                  <div className="absolute bottom-1.5 left-1.5 flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-black/65 backdrop-blur-xs text-[10.5px] font-semibold text-[#f6f5fc] max-w-[calc(100%-12px)]">
                    <span
                      className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                        vp.speaking && !vp.muted ? 'bg-[#4ad9a0]' : 'bg-[var(--accent)]'
                      }`}
                    />
                    <span className="truncate">
                      {vp.name}
                      {vp.isSelf ? ` (${pick('You', 'Sen')})` : ''}
                    </span>
                    {vp.muted && <MicOff className="w-3 h-3 text-[#ff8b9c] shrink-0" />}
                  </div>
                  <div className="absolute top-1.5 right-1.5 flex items-center gap-1">
                    {vp.isSelf && canSwitchCamera && (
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
                      onClick={() => setChatVideoSpotlightId(vp.id)}
                      className="p-1 rounded-md bg-black/65 hover:bg-black/85 text-[#f6f5fc] backdrop-blur-xs transition"
                      title={pick('Focus camera', 'Kamerayı büyüt')}
                      aria-label={pick('Focus camera', 'Kamerayı büyüt')}
                    >
                      <Maximize2 className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => toggleChatWebcamHidden(vp.id)}
                      data-testid={`chat-webcam-close-${vp.isSelf ? 'self' : vp.id}`}
                      className="p-1 rounded-md bg-black/65 hover:bg-black/85 text-[#f6f5fc] backdrop-blur-xs transition"
                      title={pick('Hide camera', 'Kamerayı kapat')}
                      aria-label={pick('Hide camera', 'Kamerayı kapat')}
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Call quick actions & hidden camera restore */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[11px]">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => toggleMute()}
                className={`px-2 py-1 rounded-lg border text-[11px] font-semibold flex items-center gap-1 transition ${
                  muted
                    ? 'bg-[#ff5775]/18 border-[#ff6d85]/40 text-[#ffadb9]'
                    : 'bg-[#1d1d28] border-white/10 text-[#c2c1d1] hover:text-[#f6f5fc]'
                }`}
              >
                {muted ? <MicOff className="w-3 h-3" /> : <Mic className="w-3 h-3 text-[#4ad9a0]" />}
                <span>{muted ? pick('Muted', 'Mikrofon Kapalı') : pick('Mic On', 'Mikrofon Açık')}</span>
              </button>
            </div>

            {hiddenVideoTiles.length > 0 && (
              <button
                type="button"
                onClick={() => showAllHiddenChatWebcams()}
                className="px-2 py-1 rounded-lg bg-[var(--purple-dim)] border border-[var(--accent-border)] text-[var(--hypo-accent-text)] font-semibold flex items-center gap-1 hover:brightness-110 transition"
              >
                <Eye className="w-3 h-3" />
                {pick(
                  `Show hidden (${hiddenVideoTiles.length})`,
                  `Gizlenenleri göster (${hiddenVideoTiles.length})`,
                )}
              </button>
            )}
          </div>
        </section>
      )}

      {/* Messages Feed */}
      <div className="flex-1 overflow-y-auto space-y-2.5 px-1">
        {chatMessages.length === 0 ? (
          <div className="h-full flex flex-col items-center justify-center text-center gap-2 px-4">
            <img
              src="./orbit.png"
              alt=""
              className="w-64 max-w-full opacity-80 pointer-events-none select-none"
              style={{ maskImage: 'radial-gradient(ellipse, #000 35%, transparent 72%)' }}
            />
            <h2 className="text-xl font-bold text-[#f6f5fc] m-0">#{roomId || pick('room', 'oda')}</h2>
            <div className="text-xs text-[#9d9cb0] max-w-xs leading-relaxed">
              {pick(
                'No messages yet. Share text, images, voice notes, video, files, or YouTube links.',
                'İlk mesajı sen yaz. Metin, resim, ses, video, dosya veya YouTube bağlantısı paylaşabilirsin.',
              )}
            </div>
          </div>
        ) : (
          chatMessages.map((m) => {
            const roomMemberIds = [trysteroEngine.selfId, ...Object.keys(peers)];
            const isSelf =
              m.senderId === trysteroEngine.selfId ||
              (!m.senderId && m.senderName === settings.nickname);
            const theme = getRoomUserColor(
              m.senderId || (isSelf ? trysteroEngine.selfId : m.senderName || 'user'),
              roomMemberIds,
            );
            const initial = (m.senderName || '?').trim().slice(0, 2).toUpperCase();
            const segments = parseChatTextSegments(m.text);
            const youtubeCards = extractYoutubeLinks(m.text);

            return (
              <div
                key={m.id}
                className={`flex items-end gap-2.5 ${isSelf ? 'justify-end' : 'justify-start'}`}
              >
                {!isSelf && (
                  <div
                    className="w-7 h-7 rounded-full shrink-0 flex items-center justify-center text-[10.5px] font-bold border"
                    style={{
                      backgroundColor: theme.badgeBg,
                      borderColor: theme.border,
                      color: theme.text,
                    }}
                  >
                    {initial}
                  </div>
                )}

                <div
                  className={`max-w-[88%] sm:max-w-[78%] px-3 sm:px-3.5 py-2.5 border space-y-2 ${
                    isSelf
                      ? 'rounded-[12px] rounded-br-[4px] bg-[#2a2142]'
                      : 'rounded-[12px] rounded-bl-[4px] bg-[#1d1d28]'
                  }`}
                  style={{
                    borderColor: isSelf ? 'var(--accent-border)' : theme.border,
                  }}
                >
                  <div className="flex items-center justify-between gap-4">
                    <span className="text-[11.5px] font-bold" style={{ color: theme.text }}>
                      {isSelf ? pick('You', 'Sen') : m.senderName}
                    </span>
                    <span className="text-[10.5px] text-[#9d9cb0] tabular-nums">
                      {new Date(m.ts).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' })}
                    </span>
                  </div>

                  {/* Attachment Bubble Content */}
                  {m.attachment && (
                    <ChatAttachmentCard
                      messageId={m.id}
                      isSelf={isSelf}
                      att={m.attachment}
                      onAccept={() => acceptChatAttachment(m.id)}
                      onReject={() => rejectChatAttachment(m.id)}
                      onCancel={() => cancelChatAttachment(m.id)}
                      onOpenImage={(url, filename) => setLightboxImage({ url, filename })}
                    />
                  )}

                  {/* Rich Text with Clickable External Links */}
                  {m.text && (
                    <p className="text-[13.5px] text-[#f6f5fc] whitespace-pre-wrap break-words leading-relaxed select-text">
                      {segments.map((seg, i) =>
                        seg.type === 'link' ? (
                          <button
                            key={i}
                            type="button"
                            onClick={() => openExternalUrl(seg.value)}
                            className="inline text-[var(--accent)] hover:underline underline-offset-2 break-all text-left cursor-pointer"
                            title="Tarayıcıda Aç"
                          >
                            {seg.value}
                          </button>
                        ) : (
                          <span key={i}>{seg.value}</span>
                        ),
                      )}
                    </p>
                  )}

                  {/* YouTube Cover Photo Cards */}
                  {youtubeCards.length > 0 && (
                    <div className="space-y-1.5 pt-0.5">
                      {youtubeCards.map((yt) => (
                        <button
                          key={yt.videoId}
                          type="button"
                          onClick={() => openExternalUrl(yt.url)}
                          data-testid={`youtube-preview-${yt.videoId}`}
                          className="group relative block w-full max-w-[320px] rounded-xl overflow-hidden border border-white/12 bg-black hover:border-[#ff6d85]/60 transition cursor-pointer text-left"
                          title="YouTube'da Aç"
                        >
                          <div className="relative aspect-video w-full bg-black">
                            <img
                              src={getYoutubeThumbnailUrl(yt.videoId)}
                              alt="YouTube Kapak Fotoğrafı"
                              className="w-full h-full object-cover group-hover:scale-[1.03] transition"
                            />
                            <div className="absolute inset-0 bg-black/25 group-hover:bg-black/15 flex items-center justify-center transition">
                              <div className="w-12 h-8 rounded-lg bg-[#e11d48]/95 flex items-center justify-center shadow-lg">
                                <Play className="w-4 h-4 text-white fill-white ml-0.5" />
                              </div>
                            </div>
                          </div>
                          <div className="px-2.5 py-1.5 bg-[#14141c] flex items-center justify-between gap-2 text-[11px] text-[#c2c1d1]">
                            <span className="truncate font-semibold text-[#f6f5fc]">YouTube Video</span>
                            <ExternalLink className="w-3 h-3 text-[#9d9cb0] shrink-0" />
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {isSelf && (
                  <div
                    className="w-7 h-7 rounded-full shrink-0 flex items-center justify-center text-[10.5px] font-bold border"
                    style={{
                      backgroundColor: theme.badgeBg,
                      borderColor: theme.border,
                      color: theme.text,
                    }}
                  >
                    {initial}
                  </div>
                )}
              </div>
            );
          })
        )}
        <div ref={bottomRef} />
      </div>

      {/* Active Screen Video Recording Controls Bar (Start / Pause / Resume / Stop) */}
      {screenRecState !== 'idle' && (
        <div
          data-testid="screen-recording-bar"
          className="px-3.5 py-2.5 rounded-xl bg-[#ff5775]/12 border border-[#ff6d85]/40 flex flex-wrap items-center justify-between gap-2"
        >
          <div className="flex items-center gap-2.5 text-xs font-bold text-[#f6f5fc]">
            <span
              className={`w-2.5 h-2.5 rounded-full ${
                screenRecState === 'recording' ? 'bg-[#ff6d85]' : 'bg-[#f9be5f]'
              }`}
            />
            <span>
              {screenRecState === 'recording' ? 'Ekran Kaydediliyor' : 'Kayıt Duraklatıldı'}
            </span>
            <span className="font-mono text-[#ffadb9] px-1.5 py-0.5 rounded bg-black/40 tabular-nums">
              {formatDuration(recordingSec)}
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={handlePauseResumeScreenRecord}
              className="hypo-btn hypo-btn--sm"
            >
              {screenRecState === 'recording' ? (
                <>
                  <Pause className="w-3.5 h-3.5" /> Duraklat
                </>
              ) : (
                <>
                  <Play className="w-3.5 h-3.5" /> Devam Et
                </>
              )}
            </button>
            <button
              type="button"
              onClick={handleStopScreenRecord}
              className="hypo-btn hypo-btn--sm hypo-btn--primary"
            >
              <Square className="w-3 h-3 fill-white" /> Durdur & Önizle
            </button>
            <button
              type="button"
              onClick={handleCancelScreenRecord}
              className="hypo-icon-btn !text-[#ff8b9c] hover:!bg-[#ff5775]/20"
              title="Kaydı İptal Et"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Active Voice Note Recording Bar */}
      {voiceRecording && (
        <div
          data-testid="voice-recording-bar"
          className="px-3.5 py-2.5 rounded-xl bg-[#ff5775]/12 border border-[#ff6d85]/40 flex items-center justify-between gap-2"
        >
          <div className="flex items-center gap-2.5 text-xs font-bold text-[#f6f5fc]">
            <span className="w-2.5 h-2.5 rounded-full bg-[#ff6d85]" />
            <span>Ses Kaydediliyor</span>
            <span className="font-mono text-[#ffadb9] px-1.5 py-0.5 rounded bg-black/40 tabular-nums">
              {formatDuration(recordingSec)}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={handleToggleVoiceRecord}
              className="hypo-btn hypo-btn--sm hypo-btn--primary"
            >
              <Square className="w-3 h-3 fill-white" /> Durdur & Önizle
            </button>
            <button
              type="button"
              onClick={handleCancelVoiceRecord}
              className="hypo-icon-btn !text-[#ff8b9c] hover:!bg-[#ff5775]/20"
              title="İptal"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Pending Captured Media Preview Tray (Ready to Send to Chat OR Save to PC) */}
      {pendingMedia && (
        <div
          data-testid="pending-media-preview"
          className="p-3.5 rounded-xl bg-[#1d1d28] border border-[var(--accent-border)] space-y-2.5 shadow-lg"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0 text-xs">
              <span className="px-2 py-0.5 rounded-md bg-[var(--purple-dim)] text-[var(--hypo-accent-text)] font-bold shrink-0">
                Gönderime Hazır
              </span>
              <span className="text-[#f6f5fc] font-semibold truncate">{pendingMedia.filename}</span>
              <span className="text-[#9d9cb0] font-mono shrink-0">
                {formatBytes(pendingMedia.blob.size)}
                {pendingMedia.durationSec ? ` · ${formatDuration(pendingMedia.durationSec)}` : ''}
              </span>
            </div>
            <button
              type="button"
              onClick={clearPendingMedia}
              className="hypo-icon-btn"
              title="Vazgeç"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="flex flex-col sm:flex-row items-center gap-3">
            <div className="flex-1 w-full max-w-md">
              {pendingKind === 'image' && (
                <img
                  src={pendingMedia.previewUrl}
                  alt={pendingMedia.filename}
                  className="max-h-44 rounded-lg border border-white/10 object-contain bg-black"
                />
              )}
              {pendingKind === 'video' && (
                <video
                  src={pendingMedia.previewUrl}
                  poster={pendingMedia.posterDataUrl}
                  controls
                  className="max-h-48 w-full rounded-lg border border-white/10 bg-black"
                />
              )}
              {pendingKind === 'audio' && (
                <audio src={pendingMedia.previewUrl} controls className="w-full h-10" />
              )}
            </div>

            <div className="flex sm:flex-col gap-2 shrink-0 w-full sm:w-auto">
              <button
                type="button"
                disabled={sendingMedia || !isAdmitted}
                onClick={handleApproveSendPendingMedia}
                className="hypo-btn hypo-btn--primary flex-1"
              >
                <Send className="w-3.5 h-3.5" />
                {sendingMedia ? 'Gönderiliyor...' : 'Sohbete Gönder'}
              </button>
              <button
                type="button"
                onClick={() => handleSaveBlobToPc(pendingMedia.blob, pendingMedia.filename)}
                className="hypo-btn flex-1"
              >
                <Save className="w-3.5 h-3.5 text-[var(--accent)]" />
                PC&apos;ye Kaydet
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Message Composer Bar */}
      <form
        onSubmit={handleSubmit}
        className="relative flex items-center gap-1.5 p-1.5 rounded-xl bg-[#1d1d28] border border-white/[0.08] focus-within:border-[var(--accent)]/60 focus-within:shadow-[0_0_0_3px_rgba(152,104,247,0.14)] transition"
      >
        {/* Attachments Popover Menu */}
        <div className="relative">
          <button
            type="button"
            disabled={!isAdmitted}
            aria-label="Ek Seç"
            onClick={() => {
              setShowAttachMenu((v) => !v);
              setShowEmojiPicker(false);
            }}
            className={`p-2 rounded-lg transition cursor-pointer disabled:opacity-40 ${
              showAttachMenu
                ? 'bg-[var(--purple-dim)] text-[var(--hypo-accent-text)]'
                : 'text-[#c2c1d1] hover:bg-[#282835] hover:text-[#f6f5fc]'
            }`}
            title="Ekler (Dosya, Ekran Görüntüsü, Ekran Videosu)"
          >
            <Paperclip className="w-4 h-4" />
          </button>

          {showAttachMenu && (
            <div
              data-testid="chat-attach-menu"
              className="hypo-rise absolute bottom-12 left-0 z-40 w-[min(16rem,calc(100vw-24px))] p-1.5 rounded-xl bg-[#16161f] border border-white/15 shadow-[0_16px_48px_rgba(0,0,0,0.6)] space-y-1"
            >
              <button
                type="button"
                onClick={handlePickFiles}
                className="w-full px-3 py-2 rounded-lg hover:bg-[#282835] text-left text-xs font-semibold text-[#f6f5fc] flex items-center gap-2.5 transition cursor-pointer"
              >
                <FileUp className="w-4 h-4 text-[var(--accent)] shrink-0" />
                <div>
                  <div>Dosya / Medya Gönder</div>
                  <div className="text-[10.5px] text-[#9d9cb0]">100 MB üzeri alıcı onaylı</div>
                </div>
              </button>

              <button
                type="button"
                onClick={() => openCapturePicker('screenshot')}
                className="w-full px-3 py-2 rounded-lg hover:bg-[#282835] text-left text-xs font-semibold text-[#f6f5fc] flex items-center gap-2.5 transition cursor-pointer"
              >
                <Camera className="w-4 h-4 text-[#4ad9a0] shrink-0" />
                <div>
                  <div>Ekran Görüntüsü Al</div>
                  <div className="text-[10.5px] text-[#9d9cb0]">Önizle, gönder veya kaydet</div>
                </div>
              </button>

              <button
                type="button"
                disabled={screenRecState !== 'idle'}
                onClick={() => openCapturePicker('video')}
                className="w-full px-3 py-2 rounded-lg hover:bg-[#282835] text-left text-xs font-semibold text-[#f6f5fc] flex items-center gap-2.5 disabled:opacity-40 transition cursor-pointer"
              >
                <Video className="w-4 h-4 text-[#b09aff] shrink-0" />
                <div>
                  <div>Ekran Videosu Kaydet</div>
                  <div className="text-[10.5px] text-[#9d9cb0]">Duraklat, önizle, gönder/kaydet</div>
                </div>
              </button>
            </div>
          )}
        </div>

        {/* Emoji Picker Button */}
        <div className="relative">
          <button
            type="button"
            disabled={!isAdmitted}
            aria-label="Emoji Seç"
            onClick={() => {
              setShowEmojiPicker((v) => !v);
              setShowAttachMenu(false);
            }}
            className={`p-2 rounded-lg transition cursor-pointer disabled:opacity-40 ${
              showEmojiPicker
                ? 'bg-[#f9be5f]/20 text-[#f9be5f]'
                : 'text-[#c2c1d1] hover:bg-[#282835] hover:text-[#f6f5fc]'
            }`}
            title="Emoji Ekle"
          >
            <Smile className="w-4 h-4" />
          </button>

          {showEmojiPicker && (
            <div
              data-testid="chat-emoji-picker"
              className="hypo-rise absolute bottom-12 left-0 z-40 w-[min(18rem,calc(100vw-24px))] p-2.5 rounded-xl bg-[#16161f] border border-white/15 shadow-[0_16px_48px_rgba(0,0,0,0.6)] space-y-2"
            >
              <div className="flex gap-1 overflow-x-auto pb-1.5 border-b border-white/10">
                {EMOJI_CATEGORIES.map((cat) => (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={() => setEmojiCategory(cat.id)}
                    className={`px-2 py-1 rounded-md text-[10.5px] font-semibold shrink-0 transition cursor-pointer ${
                      emojiCategory === cat.id
                        ? 'bg-[var(--purple-dim)] text-[var(--hypo-accent-text)] border border-[var(--accent-border)]'
                        : 'text-[#9d9cb0] hover:bg-[#282835] hover:text-[#f6f5fc]'
                    }`}
                  >
                    {cat.label}
                  </button>
                ))}
              </div>
              <div className="grid grid-cols-7 gap-1 max-h-40 overflow-y-auto">
                {(EMOJI_CATEGORIES.find((c) => c.id === emojiCategory) ?? EMOJI_CATEGORIES[0]).emojis.map(
                  (em) => (
                    <button
                      key={em}
                      type="button"
                      onClick={() => insertEmoji(em)}
                      className="h-8 rounded-lg hover:bg-[#282835] text-lg flex items-center justify-center cursor-pointer transition hover:scale-110"
                    >
                      {em}
                    </button>
                  ),
                )}
              </div>
            </div>
          )}
        </div>

        {/* Message Input */}
        <input
          ref={inputRef}
          disabled={!isAdmitted}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onPaste={handlePaste}
          placeholder={
            isAdmitted
              ? pendingMedia
                ? pick('Add a caption and click Send...', 'İsterseniz açıklama ekleyin ve Gönder deyin...')
                : pick('Type a message... (drop file or paste image)', 'Mesaj yaz... (dosya bırak veya resim yapıştır)')
              : pick('Join a room to chat', 'Odaya bağlanın')
          }
          className="flex-1 min-w-0 px-2 py-1.5 bg-transparent text-[16px] sm:text-[13.5px] text-[#f6f5fc] placeholder-[#9d9cb0] focus:outline-none disabled:opacity-40"
        />

        {/* Voice Note Record Button */}
        <button
          type="button"
          disabled={!isAdmitted || screenRecState !== 'idle'}
          aria-label={voiceRecording ? 'Ses Kaydını Durdur' : 'Ses Kaydı Başlat'}
          onClick={handleToggleVoiceRecord}
          className={`p-2 rounded-lg transition cursor-pointer disabled:opacity-40 ${
            voiceRecording
              ? 'bg-[#ff5775]/25 text-[#ff8b9c]'
              : 'text-[#c2c1d1] hover:bg-[#282835] hover:text-[#4ad9a0]'
          }`}
          title={voiceRecording ? 'Ses Kaydını Durdur' : 'Mikrofon ile Ses Kaydı'}
        >
          <Mic className="w-4 h-4" />
        </button>

        {/* Send Button */}
        <button
          type="submit"
          disabled={!isAdmitted || (!text.trim() && !pendingMedia) || sendingMedia}
          className="hypo-btn hypo-btn--primary min-h-[34px] px-3.5 text-xs"
        >
          <Send className="w-3.5 h-3.5" />
          <span className="hidden sm:inline">{pick('Send', 'Gönder')}</span>
        </button>
      </form>

      {/* Capture Source Picker Modal */}
      {capturePickerMode && (
        <div className="fixed inset-0 z-50 bg-[#05050a]/80 backdrop-blur-[7px] flex items-center justify-center p-4">
          <div className="hypo-modal-surface w-full max-w-2xl max-h-[80vh] flex flex-col overflow-hidden">
            <div className="px-5 py-3.5 border-b border-white/[0.08] flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-bold text-[#f6f5fc]">
                {capturePickerMode === 'screenshot' ? (
                  <>
                    <Camera className="w-4 h-4 text-[#4ad9a0]" /> Ekran Görüntüsü Al — Kaynak Seç
                  </>
                ) : (
                  <>
                    <Video className="w-4 h-4 text-[var(--accent)]" /> Ekran Videosu Kaydet — Kaynak Seç
                  </>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    refreshMonitors();
                    refreshWindows();
                  }}
                  className="hypo-icon-btn"
                  title="Yenile"
                >
                  <RefreshCw className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setCapturePickerMode(null)}
                  className="hypo-icon-btn"
                  title="Kapat"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="px-5 pt-3.5 flex items-center justify-between gap-2">
              <div className="hypo-segmented">
                <button
                  type="button"
                  onClick={() => setCapturePickerTab('screens')}
                  className={`hypo-segmented__btn ${capturePickerTab === 'screens' ? 'is-active' : ''}`}
                >
                  Ekranlar ({monitors.length})
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setCapturePickerTab('windows');
                    refreshWindows();
                  }}
                  className={`hypo-segmented__btn ${capturePickerTab === 'windows' ? 'is-active' : ''}`}
                >
                  Pencereler ({capturableWindows.length})
                </button>
              </div>

              {capturePickerMode === 'video' && (
                <label className="flex items-center gap-2 text-xs text-[#c2c1d1] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={recordIncludeMic}
                    onChange={(e) => setRecordIncludeMic(e.target.checked)}
                    className="accent-[#956cfa]"
                  />
                  Mikrofon Sesi Ekle
                </label>
              )}
            </div>

            <div className="flex-1 overflow-y-auto p-5">
              {capturePickerTab === 'screens' ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {monitors.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() =>
                        handleCaptureSourceChosen({ kind: 'monitor', monitorId: m.id, label: m.name })
                      }
                      className="p-3.5 rounded-xl bg-[#1d1d28] border border-white/[0.08] hover:border-[var(--accent)]/60 text-left space-y-1.5 transition cursor-pointer"
                    >
                      <div className="flex items-center justify-between">
                        <Monitor className="w-5 h-5 text-[var(--accent)]" />
                        {m.is_primary && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--purple-dim)] text-[var(--hypo-accent-text)] font-bold">
                            Birincil
                          </span>
                        )}
                      </div>
                      <div className="text-xs font-bold text-[#f6f5fc] truncate">{m.name}</div>
                      <div className="text-[11px] font-mono text-[#9d9cb0]">
                        {m.rect.width}×{m.rect.height}
                      </div>
                    </button>
                  ))}
                </div>
              ) : capturableWindows.length === 0 ? (
                <div className="py-12 text-center text-xs text-[#9d9cb0]">Açık pencere yok</div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {capturableWindows.map((w) => (
                    <button
                      key={w.hwnd}
                      type="button"
                      onClick={() =>
                        handleCaptureSourceChosen({ kind: 'window', hwnd: w.hwnd, label: w.title })
                      }
                      className="p-2.5 rounded-xl bg-[#1d1d28] border border-white/[0.08] hover:border-[var(--accent)]/60 text-left space-y-1.5 transition cursor-pointer"
                    >
                      <div className="aspect-video w-full rounded-lg bg-black overflow-hidden flex items-center justify-center border border-white/8">
                        {w.thumbnail_data_url ? (
                          <img src={w.thumbnail_data_url} alt={w.title} className="w-full h-full object-contain" />
                        ) : (
                          <AppWindow className="w-6 h-6 text-[#9d9cb0]" />
                        )}
                      </div>
                      <div className="text-xs font-bold text-[#f6f5fc] truncate">{w.title}</div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Fullscreen Image Lightbox */}
      {lightboxImage && (
        <div
          onClick={() => setLightboxImage(null)}
          className="fixed inset-0 z-50 bg-[#05050a]/90 backdrop-blur-md flex flex-col items-center justify-center p-6"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="max-w-[92vw] max-h-[88vh] flex flex-col items-center gap-3"
          >
            <div className="w-full flex items-center justify-between gap-4">
              <span className="text-xs font-bold text-[#f6f5fc] truncate">{lightboxImage.filename}</span>
              <button
                type="button"
                onClick={() => setLightboxImage(null)}
                className="hypo-icon-btn !bg-[#282835] !text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <img
              src={lightboxImage.url}
              alt={lightboxImage.filename}
              className="max-w-full max-h-[80vh] rounded-xl object-contain border border-white/15 shadow-2xl"
            />
          </div>
        </div>
      )}
    </div>
  );
}

function ChatAttachmentCard({
  messageId,
  isSelf,
  att,
  onAccept,
  onReject,
  onCancel,
  onOpenImage,
}: {
  messageId: string;
  isSelf: boolean;
  att: ChatAttachmentMeta;
  onAccept: () => void;
  onReject: () => void;
  onCancel: () => void;
  onOpenImage: (url: string, filename: string) => void;
}) {
  const [videoPlaying, setVideoPlaying] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const isOver100Mb = att.size > CHAT_AUTO_ACCEPT_LIMIT_BYTES || att.requiresAccept;
  const status = att.transferStatus ?? (isSelf ? 'ready' : isOver100Mb ? 'pending_accept' : 'transferring');
  const playableUrl = att.localUrl;
  const imageSrc = playableUrl || att.thumbnailDataUrl;

  const handleVideoFullscreen = () => {
    const v = videoRef.current;
    if (!v) return;
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else {
      v.requestFullscreen?.().catch(() => {});
    }
  };

  // Receiver >100 MB acceptance gate
  const needsReceiverApproval = !isSelf && status === 'pending_accept';

  if (att.kind === 'image') {
    return (
      <div className="space-y-1.5" data-testid={`chat-att-image-${messageId}`}>
        {imageSrc && !needsReceiverApproval ? (
          <button
            type="button"
            onClick={() => onOpenImage(imageSrc, att.filename)}
            className="block rounded-xl overflow-hidden border border-white/12 bg-black/50 cursor-zoom-in"
          >
            <img
              src={imageSrc}
              alt={att.filename}
              className="max-h-72 max-w-full object-contain hover:brightness-105 transition"
            />
          </button>
        ) : null}

        <TransferFooterBar
          att={att}
          status={status}
          isSelf={isSelf}
          needsReceiverApproval={needsReceiverApproval}
          onAccept={onAccept}
          onReject={onReject}
          onCancel={onCancel}
        />
      </div>
    );
  }

  if (att.kind === 'audio') {
    return (
      <div
        data-testid={`chat-att-audio-${messageId}`}
        className="w-full max-w-[265px] sm:w-72 p-2.5 rounded-xl bg-[#101016]/75 border border-white/10 space-y-2"
      >
        <div className="flex items-center gap-2 text-xs">
          <Volume2 className="w-4 h-4 text-[#4ad9a0] shrink-0" />
          <span className="text-[#f6f5fc] font-semibold truncate flex-1">{att.filename}</span>
          <span className="text-[10.5px] font-mono text-[#9d9cb0] shrink-0">
            {att.durationSec ? formatDuration(att.durationSec) : formatBytes(att.size)}
          </span>
        </div>

        {playableUrl && !needsReceiverApproval && (
          <audio src={playableUrl} controls preload="metadata" className="w-full h-9" />
        )}

        <TransferFooterBar
          att={att}
          status={status}
          isSelf={isSelf}
          needsReceiverApproval={needsReceiverApproval}
          onAccept={onAccept}
          onReject={onReject}
          onCancel={onCancel}
        />
      </div>
    );
  }

  if (att.kind === 'video') {
    const canPlayNow = Boolean(playableUrl) && (isSelf || status === 'ready');
    return (
      <div data-testid={`chat-att-video-${messageId}`} className="w-full max-w-[285px] sm:w-80 space-y-1.5">
        {videoPlaying && canPlayNow ? (
          <div className="relative rounded-xl overflow-hidden border border-[var(--accent-border)] bg-black">
            <video
              ref={videoRef}
              src={playableUrl}
              poster={att.thumbnailDataUrl}
              controls
              playsInline
              autoPlay
              className="w-full max-h-72 bg-black"
            />
            <div className="absolute top-2 right-2 flex items-center gap-1">
              <button
                type="button"
                onClick={handleVideoFullscreen}
                aria-label="Videoyu Tam Ekran Yap"
                className="p-1.5 rounded-lg bg-black/75 hover:bg-black text-white cursor-pointer"
                title="Tam Ekran"
              >
                <Maximize className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => {
                  if (document.fullscreenElement) {
                    document.exitFullscreen().catch(() => {});
                  }
                  setVideoPlaying(false);
                }}
                aria-label="Videoyu Kapat"
                className="p-1.5 rounded-lg bg-black/75 hover:bg-[#d73851] text-white cursor-pointer"
                title="Videoyu Kapat"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        ) : (
          <div
            onClick={() => {
              if (canPlayNow) setVideoPlaying(true);
            }}
            className={`relative aspect-video w-full rounded-xl overflow-hidden border border-white/12 bg-black flex items-center justify-center group ${
              canPlayNow ? 'cursor-pointer hover:border-[var(--accent)]/60' : ''
            }`}
          >
            {att.thumbnailDataUrl ? (
              <img
                src={att.thumbnailDataUrl}
                alt={`${att.filename} kapak`}
                className="w-full h-full object-cover group-hover:scale-[1.02] transition"
              />
            ) : (
              <Video className="w-10 h-10 text-[#9d9cb0]" />
            )}
            <div className="absolute inset-0 bg-black/35 flex flex-col items-center justify-center gap-1.5">
              {canPlayNow ? (
                <div className="w-12 h-12 rounded-full bg-[var(--accent-btn)] group-hover:bg-[var(--accent-btn-hover)] text-white flex items-center justify-center shadow-xl transition">
                  <Play className="w-5 h-5 fill-white ml-0.5" />
                </div>
              ) : needsReceiverApproval ? (
                <span className="px-2.5 py-1 rounded-full bg-[#f9be5f] text-[#101016] text-[11px] font-extrabold">
                  100 MB Üzeri · Onay Gerekli
                </span>
              ) : (
                <span className="px-2.5 py-1 rounded-full bg-black/75 text-[var(--hypo-accent-text)] text-[11px] font-bold">
                  Aktarılıyor %{att.progressPct ?? 0}
                </span>
              )}
            </div>
            <div className="absolute bottom-1.5 left-2 right-2 flex items-center justify-between text-[10px] font-mono text-white">
              <span className="px-1.5 py-0.5 rounded bg-black/70 truncate max-w-[65%]">{att.filename}</span>
              <span className="px-1.5 py-0.5 rounded bg-black/70 shrink-0">
                {att.durationSec ? `${formatDuration(att.durationSec)} · ` : ''}
                {formatBytes(att.size)}
              </span>
            </div>
          </div>
        )}

        <TransferFooterBar
          att={att}
          status={status}
          isSelf={isSelf}
          needsReceiverApproval={needsReceiverApproval}
          onAccept={onAccept}
          onReject={onReject}
          onCancel={onCancel}
        />
      </div>
    );
  }

  // Generic File Card
  return (
    <div
      data-testid={`chat-att-file-${messageId}`}
      className="w-full max-w-[265px] sm:w-72 p-2.5 rounded-xl bg-[#101016]/75 border border-white/10 space-y-2"
    >
      <div className="flex items-center gap-2.5 min-w-0">
        <div className="p-2 rounded-lg bg-[var(--purple-dim)] text-[var(--accent)] shrink-0">
          <FileIcon className="w-4 h-4" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-xs font-bold text-[#f6f5fc] truncate">{att.filename}</div>
          <div className="text-[10.5px] text-[#9d9cb0] font-mono">{formatBytes(att.size)}</div>
        </div>
      </div>

      <TransferFooterBar
        att={att}
        status={status}
        isSelf={isSelf}
        needsReceiverApproval={needsReceiverApproval}
        onAccept={onAccept}
        onReject={onReject}
        onCancel={onCancel}
      />
    </div>
  );
}

function TransferFooterBar({
  att,
  status,
  isSelf,
  needsReceiverApproval,
  onAccept,
  onReject,
  onCancel,
}: {
  att: ChatAttachmentMeta;
  status: NonNullable<ChatAttachmentMeta['transferStatus']>;
  isSelf: boolean;
  needsReceiverApproval: boolean;
  onAccept: () => void;
  onReject: () => void;
  onCancel: () => void;
}) {
  if (needsReceiverApproval) {
    return (
      <div className="flex items-center justify-between gap-2 pt-1">
        <span className="text-[10.5px] text-[#f9be5f] font-semibold">
          {formatBytes(att.size)} · Onay bekliyor
        </span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={onAccept}
            className="px-2.5 py-1 rounded-lg bg-[#4ad9a0] hover:bg-[#6ee7b7] text-[#0c1210] font-bold text-[11px] flex items-center gap-1 cursor-pointer"
          >
            <Check className="w-3 h-3" /> Kabul Et
          </button>
          <button
            type="button"
            onClick={onReject}
            className="px-2 py-1 rounded-lg bg-[#ff5775]/20 hover:bg-[#ff5775]/35 text-[#ffadb9] font-semibold text-[11px] cursor-pointer"
          >
            Reddet
          </button>
        </div>
      </div>
    );
  }

  if (status === 'transferring') {
    return (
      <div className="space-y-1">
        <div className="flex items-center justify-between text-[10.5px] text-[#c2c1d1] font-mono">
          <span>
            {isSelf ? 'Gönderiliyor...' : 'İndiriliyor...'} %{att.progressPct ?? 0}
          </span>
          <button type="button" onClick={onCancel} className="text-[#ff8b9c] hover:underline cursor-pointer">
            İptal
          </button>
        </div>
        <div className="w-full h-1.5 rounded-full bg-white/10 overflow-hidden">
          <div
            className="h-full bg-gradient-to-r from-[#7956fd] to-[#b599ff] transition-all"
            style={{ width: `${att.progressPct ?? 0}%` }}
          />
        </div>
      </div>
    );
  }

  if (status === 'pending_accept' && isSelf) {
    return (
      <div className="flex items-center justify-between text-[10.5px] text-[#f9be5f]">
        <span>Alıcı onayı bekleniyor ({formatBytes(att.size)})</span>
        <button type="button" onClick={onCancel} className="text-[#ff8b9c] hover:underline cursor-pointer">
          İptal
        </button>
      </div>
    );
  }

  if (status === 'rejected' || status === 'cancelled' || status === 'error') {
    return (
      <div className="text-[10.5px] text-[#ff8b9c] font-semibold">
        {status === 'rejected' ? 'Reddedildi' : status === 'cancelled' ? 'İptal edildi' : 'Aktarım hatası'}
      </div>
    );
  }

  // Completed / Ready
  if (att.savedPath && isTauriEnv()) {
    return (
      <div className="flex items-center justify-between gap-2 text-[10.5px] text-[#9d9cb0]">
        <span className="truncate">{formatBytes(att.size)}</span>
        <button
          type="button"
          onClick={() => fileRevealInExplorer(att.savedPath!).catch(() => {})}
          className="px-2 py-0.5 rounded-md bg-[#282835] hover:bg-[var(--purple-dim)] text-[var(--hypo-accent-text)] font-semibold flex items-center gap-1 cursor-pointer shrink-0"
        >
          <FolderOpen className="w-3 h-3" /> Klasörü Aç
        </button>
      </div>
    );
  }

  if (att.localUrl && att.kind === 'file') {
    return (
      <div className="flex items-center justify-end">
        <a
          href={att.localUrl}
          download={att.filename}
          className="px-2 py-0.5 rounded-md bg-[#282835] hover:bg-[var(--purple-dim)] text-[var(--hypo-accent-text)] text-[10.5px] font-semibold flex items-center gap-1"
        >
          <Download className="w-3 h-3" /> İndir
        </a>
      </div>
    );
  }

  return null;
}
