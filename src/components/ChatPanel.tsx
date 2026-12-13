import { useEffect, useRef, useState } from 'react';
import {
  AppWindow,
  Camera,
  Check,
  Download,
  ExternalLink,
  File as FileIcon,
  FileUp,
  FolderOpen,
  Maximize,
  Mic,
  Monitor,
  Paperclip,
  Pause,
  Play,
  RefreshCw,
  Save,
  Send,
  Smile,
  Square,
  Trash2,
  Video,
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

export function ChatPanel() {
  const {
    connected,
    admissionState,
    peers,
    chatMessages,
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
      className={`relative h-full flex flex-col p-3.5 gap-2.5 overflow-hidden ${
        dragOver ? 'ring-2 ring-inset ring-cyan-400/70 bg-cyan-950/15' : ''
      }`}
    >
      {/* Drag-and-drop overlay */}
      {dragOver && (
        <div className="absolute inset-3 z-30 rounded-2xl bg-cyan-950/80 border-2 border-dashed border-cyan-400 backdrop-blur-sm flex flex-col items-center justify-center gap-2 pointer-events-none">
          <FileUp className="w-10 h-10 text-cyan-300 animate-bounce" />
          <div className="text-sm font-bold text-white">Sohbete Göndermek İçin Bırakın</div>
          <div className="text-[11px] text-cyan-200/80">100 MB altı anında, 100 MB üzeri alıcı onayıyla aktarılır</div>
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

      {/* Messages Feed */}
      <div className="flex-1 overflow-y-auto space-y-2.5 px-1">
        {chatMessages.length === 0 ? (
          <div className="h-full flex flex-col items-center justify-center text-center gap-1.5 text-slate-500">
            <div className="text-xs font-semibold text-slate-400">
              {pick('No messages yet', 'Henüz mesaj yok')}
            </div>
            <div className="text-[11px]">
              {pick(
                'Share messages, images, voice notes, video, files, or YouTube links',
                'Metin, resim, ses, video, dosya veya YouTube linki paylaşabilirsiniz',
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
            const initial = (m.senderName || '?').trim().charAt(0).toUpperCase();
            const segments = parseChatTextSegments(m.text);
            const youtubeCards = extractYoutubeLinks(m.text);

            return (
              <div
                key={m.id}
                className={`flex items-end gap-2 ${isSelf ? 'justify-end' : 'justify-start'}`}
              >
                {!isSelf && (
                  <div
                    className="w-7 h-7 rounded-full shrink-0 flex items-center justify-center text-[11px] font-extrabold border"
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
                  className={`max-w-[78%] px-3.5 py-2.5 shadow-sm border space-y-2 ${
                    isSelf ? 'rounded-2xl rounded-br-sm' : 'rounded-2xl rounded-bl-sm'
                  }`}
                  style={{
                    backgroundColor: theme.bg,
                    borderColor: theme.border,
                  }}
                >
                  <div className="flex items-center justify-between gap-4">
                    <span className="text-[11px] font-bold" style={{ color: theme.text }}>
                      {isSelf ? 'Sen' : m.senderName}
                    </span>
                    <span className="text-[10px] text-slate-400 font-mono">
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
                    <p className="text-sm text-slate-100 whitespace-pre-wrap break-words leading-relaxed">
                      {segments.map((seg, i) =>
                        seg.type === 'link' ? (
                          <button
                            key={i}
                            type="button"
                            onClick={() => openExternalUrl(seg.value)}
                            className="inline text-cyan-300 hover:text-cyan-200 underline underline-offset-2 break-all text-left cursor-pointer"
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
                          className="group relative block w-full max-w-[320px] rounded-xl overflow-hidden border border-white/15 bg-black hover:border-red-400/60 transition cursor-pointer text-left"
                          title="YouTube'da Aç"
                        >
                          <div className="relative aspect-video w-full bg-black">
                            <img
                              src={getYoutubeThumbnailUrl(yt.videoId)}
                              alt="YouTube Kapak Fotoğrafı"
                              className="w-full h-full object-cover group-hover:scale-[1.03] transition"
                            />
                            <div className="absolute inset-0 bg-black/25 group-hover:bg-black/15 flex items-center justify-center transition">
                              <div className="w-12 h-8 rounded-lg bg-red-600/95 flex items-center justify-center shadow-lg">
                                <Play className="w-4 h-4 text-white fill-white ml-0.5" />
                              </div>
                            </div>
                          </div>
                          <div className="px-2.5 py-1.5 bg-[#0A0E1A] flex items-center justify-between gap-2 text-[11px] text-slate-300">
                            <span className="truncate font-semibold text-white">YouTube Video</span>
                            <ExternalLink className="w-3 h-3 text-slate-400 shrink-0" />
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {isSelf && (
                  <div
                    className="w-7 h-7 rounded-full shrink-0 flex items-center justify-center text-[11px] font-extrabold border"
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
          className="px-3.5 py-2.5 rounded-xl bg-red-500/12 border border-red-400/45 flex flex-wrap items-center justify-between gap-2"
        >
          <div className="flex items-center gap-2.5 text-xs font-bold text-white">
            <span
              className={`w-2.5 h-2.5 rounded-full ${
                screenRecState === 'recording' ? 'bg-red-500 animate-pulse' : 'bg-amber-400'
              }`}
            />
            <span>
              {screenRecState === 'recording' ? 'Ekran Kaydediliyor' : 'Kayıt Duraklatıldı'}
            </span>
            <span className="font-mono text-red-200 px-1.5 py-0.5 rounded bg-black/40">
              {formatDuration(recordingSec)}
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={handlePauseResumeScreenRecord}
              className="px-2.5 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/35 border border-amber-400/50 text-amber-200 text-xs font-bold flex items-center gap-1 cursor-pointer"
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
              className="px-3 py-1 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-extrabold flex items-center gap-1 cursor-pointer"
            >
              <Square className="w-3 h-3 fill-slate-950" /> Durdur & Önizle
            </button>
            <button
              type="button"
              onClick={handleCancelScreenRecord}
              className="p-1.5 rounded-lg bg-white/8 hover:bg-red-500/25 text-slate-300 hover:text-red-200 cursor-pointer"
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
          className="px-3.5 py-2.5 rounded-xl bg-rose-500/12 border border-rose-400/45 flex items-center justify-between gap-2"
        >
          <div className="flex items-center gap-2.5 text-xs font-bold text-white">
            <span className="w-2.5 h-2.5 rounded-full bg-rose-500 animate-pulse" />
            <span>Ses Kaydediliyor</span>
            <span className="font-mono text-rose-200 px-1.5 py-0.5 rounded bg-black/40">
              {formatDuration(recordingSec)}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={handleToggleVoiceRecord}
              className="px-3 py-1 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-extrabold flex items-center gap-1 cursor-pointer"
            >
              <Square className="w-3 h-3 fill-slate-950" /> Durdur & Önizle
            </button>
            <button
              type="button"
              onClick={handleCancelVoiceRecord}
              className="p-1.5 rounded-lg bg-white/8 hover:bg-red-500/25 text-slate-300 hover:text-red-200 cursor-pointer"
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
          className="p-3 rounded-xl bg-[#111728] border border-cyan-400/45 space-y-2.5 shadow-lg"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0 text-xs">
              <span className="px-2 py-0.5 rounded-md bg-cyan-500/20 text-cyan-200 font-bold shrink-0">
                Gönderime Hazır
              </span>
              <span className="text-white font-semibold truncate">{pendingMedia.filename}</span>
              <span className="text-slate-400 font-mono shrink-0">
                {formatBytes(pendingMedia.blob.size)}
                {pendingMedia.durationSec ? ` · ${formatDuration(pendingMedia.durationSec)}` : ''}
              </span>
            </div>
            <button
              type="button"
              onClick={clearPendingMedia}
              className="p-1 rounded-lg hover:bg-white/10 text-slate-400 hover:text-white cursor-pointer"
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
                className="flex-1 px-3.5 py-2 rounded-xl bg-gradient-to-r from-emerald-400 to-cyan-400 text-slate-950 font-extrabold text-xs flex items-center justify-center gap-1.5 cursor-pointer hover:brightness-110 disabled:opacity-40"
              >
                <Send className="w-3.5 h-3.5" />
                {sendingMedia ? 'Gönderiliyor...' : 'Sohbete Gönder'}
              </button>
              <button
                type="button"
                onClick={() => handleSaveBlobToPc(pendingMedia.blob, pendingMedia.filename)}
                className="flex-1 px-3.5 py-2 rounded-xl bg-white/8 hover:bg-white/15 border border-white/15 text-slate-100 font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Save className="w-3.5 h-3.5 text-cyan-300" />
                PC&apos;ye Kaydet
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Message Composer Bar with Left Attachment Menu, Emoji Picker, Mic Recorder, and Send */}
      <form onSubmit={handleSubmit} className="relative flex items-center gap-1.5">
        {/* Attachments Popover Menu (Left of Input/Send) */}
        <div className="relative">
          <button
            type="button"
            disabled={!isAdmitted}
            aria-label="Ek Seç"
            onClick={() => {
              setShowAttachMenu((v) => !v);
              setShowEmojiPicker(false);
            }}
            className={`p-2.5 rounded-xl border transition cursor-pointer disabled:opacity-40 ${
              showAttachMenu
                ? 'bg-cyan-500/20 border-cyan-400/60 text-cyan-200'
                : 'bg-[#111625] border-white/10 text-slate-300 hover:bg-white/10 hover:text-white'
            }`}
            title="Ekler (Dosya, Ekran Görüntüsü, Ekran Videosu)"
          >
            <Paperclip className="w-4 h-4" />
          </button>

          {showAttachMenu && (
            <div
              data-testid="chat-attach-menu"
              className="absolute bottom-12 left-0 z-40 w-60 p-1.5 rounded-xl bg-[#121828] border border-cyan-400/35 shadow-2xl space-y-1"
            >
              <button
                type="button"
                onClick={handlePickFiles}
                className="w-full px-3 py-2 rounded-lg hover:bg-white/10 text-left text-xs font-semibold text-slate-100 flex items-center gap-2.5 cursor-pointer"
              >
                <FileUp className="w-4 h-4 text-cyan-400 shrink-0" />
                <div>
                  <div>Dosya / Medya Gönder</div>
                  <div className="text-[10px] text-slate-400">100 MB üzeri alıcı onaylı</div>
                </div>
              </button>

              <button
                type="button"
                onClick={() => openCapturePicker('screenshot')}
                className="w-full px-3 py-2 rounded-lg hover:bg-white/10 text-left text-xs font-semibold text-slate-100 flex items-center gap-2.5 cursor-pointer"
              >
                <Camera className="w-4 h-4 text-emerald-400 shrink-0" />
                <div>
                  <div>Ekran Görüntüsü Al</div>
                  <div className="text-[10px] text-slate-400">Önizle, gönder veya kaydet</div>
                </div>
              </button>

              <button
                type="button"
                disabled={screenRecState !== 'idle'}
                onClick={() => openCapturePicker('video')}
                className="w-full px-3 py-2 rounded-lg hover:bg-white/10 text-left text-xs font-semibold text-slate-100 flex items-center gap-2.5 cursor-pointer disabled:opacity-40"
              >
                <Video className="w-4 h-4 text-violet-400 shrink-0" />
                <div>
                  <div>Ekran Videosu Kaydet</div>
                  <div className="text-[10px] text-slate-400">Duraklat, önizle, gönder/kaydet</div>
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
            className={`p-2.5 rounded-xl border transition cursor-pointer disabled:opacity-40 ${
              showEmojiPicker
                ? 'bg-amber-500/20 border-amber-400/60 text-amber-200'
                : 'bg-[#111625] border-white/10 text-slate-300 hover:bg-white/10 hover:text-white'
            }`}
            title="Emoji Ekle"
          >
            <Smile className="w-4 h-4" />
          </button>

          {showEmojiPicker && (
            <div
              data-testid="chat-emoji-picker"
              className="absolute bottom-12 left-0 z-40 w-72 p-2.5 rounded-xl bg-[#121828] border border-white/15 shadow-2xl space-y-2"
            >
              <div className="flex gap-1 overflow-x-auto pb-1 border-b border-white/10">
                {EMOJI_CATEGORIES.map((cat) => (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={() => setEmojiCategory(cat.id)}
                    className={`px-2 py-1 rounded-md text-[10px] font-bold shrink-0 cursor-pointer ${
                      emojiCategory === cat.id
                        ? 'bg-cyan-500/25 text-cyan-200 border border-cyan-400/40'
                        : 'text-slate-400 hover:bg-white/8 hover:text-white'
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
                      className="h-8 rounded-lg hover:bg-white/12 text-lg flex items-center justify-center cursor-pointer transition hover:scale-110"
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
          className="flex-1 px-4 py-2.5 rounded-xl bg-[#111625] border border-white/10 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-cyan-400/60 disabled:opacity-40"
        />

        {/* Microphone Voice Note Record Button */}
        <button
          type="button"
          disabled={!isAdmitted || screenRecState !== 'idle'}
          aria-label={voiceRecording ? 'Ses Kaydını Durdur' : 'Ses Kaydı Başlat'}
          onClick={handleToggleVoiceRecord}
          className={`p-2.5 rounded-xl border transition cursor-pointer disabled:opacity-40 ${
            voiceRecording
              ? 'bg-rose-500/25 border-rose-400 text-rose-200 animate-pulse'
              : 'bg-[#111625] border-white/10 text-slate-300 hover:bg-white/10 hover:text-emerald-300'
          }`}
          title={voiceRecording ? 'Ses Kaydını Durdur' : 'Mikrofon ile Ses Kaydı'}
        >
          <Mic className="w-4 h-4" />
        </button>

        {/* Send Button */}
        <button
          type="submit"
          disabled={!isAdmitted || (!text.trim() && !pendingMedia) || sendingMedia}
          className="px-4 py-2.5 rounded-xl bg-gradient-to-r from-cyan-400 to-violet-500 text-slate-950 font-bold text-xs flex items-center gap-1.5 disabled:opacity-40 cursor-pointer hover:brightness-110"
        >
          <Send className="w-4 h-4" />
          <span className="hidden sm:inline">{pick('Send', 'Gönder')}</span>
        </button>
      </form>

      {/* Capture Source Picker Modal (for Screenshot / Screen Video Recording) */}
      {capturePickerMode && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-2xl max-h-[80vh] rounded-2xl bg-[#101420] border border-cyan-400/35 shadow-2xl flex flex-col overflow-hidden">
            <div className="px-5 py-3 border-b border-white/10 flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-bold text-white">
                {capturePickerMode === 'screenshot' ? (
                  <>
                    <Camera className="w-4 h-4 text-emerald-400" /> Ekran Görüntüsü Al — Kaynak Seç
                  </>
                ) : (
                  <>
                    <Video className="w-4 h-4 text-violet-400" /> Ekran Videosu Kaydet — Kaynak Seç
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
                  className="p-1.5 rounded-lg bg-white/5 hover:bg-white/15 text-slate-300 cursor-pointer"
                >
                  <RefreshCw className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setCapturePickerMode(null)}
                  className="p-1.5 rounded-lg bg-white/5 hover:bg-white/15 text-slate-300 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="px-5 pt-3 flex items-center justify-between gap-2">
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setCapturePickerTab('screens')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer ${
                    capturePickerTab === 'screens'
                      ? 'bg-cyan-500/20 text-cyan-200 border border-cyan-400/50'
                      : 'bg-white/5 text-slate-400 hover:text-white'
                  }`}
                >
                  Ekranlar ({monitors.length})
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setCapturePickerTab('windows');
                    refreshWindows();
                  }}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer ${
                    capturePickerTab === 'windows'
                      ? 'bg-cyan-500/20 text-cyan-200 border border-cyan-400/50'
                      : 'bg-white/5 text-slate-400 hover:text-white'
                  }`}
                >
                  Pencereler ({capturableWindows.length})
                </button>
              </div>

              {capturePickerMode === 'video' && (
                <label className="flex items-center gap-1.5 text-xs text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={recordIncludeMic}
                    onChange={(e) => setRecordIncludeMic(e.target.checked)}
                    className="accent-violet-400"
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
                      className="p-3.5 rounded-xl bg-[#090B12] border border-white/10 hover:border-cyan-400/60 text-left space-y-1.5 cursor-pointer"
                    >
                      <div className="flex items-center justify-between">
                        <Monitor className="w-5 h-5 text-cyan-400" />
                        {m.is_primary && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-cyan-500/20 text-cyan-300 font-bold">
                            Birincil
                          </span>
                        )}
                      </div>
                      <div className="text-xs font-bold text-white truncate">{m.name}</div>
                      <div className="text-[11px] font-mono text-slate-400">
                        {m.rect.width}×{m.rect.height}
                      </div>
                    </button>
                  ))}
                </div>
              ) : capturableWindows.length === 0 ? (
                <div className="py-12 text-center text-xs text-slate-500">Açık pencere yok</div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {capturableWindows.map((w) => (
                    <button
                      key={w.hwnd}
                      type="button"
                      onClick={() =>
                        handleCaptureSourceChosen({ kind: 'window', hwnd: w.hwnd, label: w.title })
                      }
                      className="p-2 rounded-xl bg-[#090B12] border border-white/10 hover:border-cyan-400/60 text-left space-y-1.5 cursor-pointer"
                    >
                      <div className="aspect-video w-full rounded-lg bg-black overflow-hidden flex items-center justify-center border border-white/8">
                        {w.thumbnail_data_url ? (
                          <img src={w.thumbnail_data_url} alt={w.title} className="w-full h-full object-contain" />
                        ) : (
                          <AppWindow className="w-6 h-6 text-slate-600" />
                        )}
                      </div>
                      <div className="text-xs font-bold text-white truncate">{w.title}</div>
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
          className="fixed inset-0 z-50 bg-black/90 backdrop-blur-md flex flex-col items-center justify-center p-6"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="max-w-[92vw] max-h-[88vh] flex flex-col items-center gap-3"
          >
            <div className="w-full flex items-center justify-between gap-4">
              <span className="text-xs font-bold text-slate-200 truncate">{lightboxImage.filename}</span>
              <button
                type="button"
                onClick={() => setLightboxImage(null)}
                className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white cursor-pointer"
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
            className="block rounded-xl overflow-hidden border border-white/15 bg-black/50 cursor-zoom-in"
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
        className="w-72 max-w-full p-2.5 rounded-xl bg-black/35 border border-white/10 space-y-2"
      >
        <div className="flex items-center gap-2 text-xs">
          <Volume2 className="w-4 h-4 text-emerald-400 shrink-0" />
          <span className="text-slate-100 font-semibold truncate flex-1">{att.filename}</span>
          <span className="text-[10px] font-mono text-slate-400 shrink-0">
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
      <div data-testid={`chat-att-video-${messageId}`} className="w-80 max-w-full space-y-1.5">
        {videoPlaying && canPlayNow ? (
          <div className="relative rounded-xl overflow-hidden border border-cyan-400/40 bg-black">
            <video
              ref={videoRef}
              src={playableUrl}
              poster={att.thumbnailDataUrl}
              controls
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
                className="p-1.5 rounded-lg bg-black/75 hover:bg-red-600 text-white cursor-pointer"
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
            className={`relative aspect-video w-full rounded-xl overflow-hidden border border-white/15 bg-black flex items-center justify-center group ${
              canPlayNow ? 'cursor-pointer hover:border-cyan-400/60' : ''
            }`}
          >
            {att.thumbnailDataUrl ? (
              <img
                src={att.thumbnailDataUrl}
                alt={`${att.filename} kapak`}
                className="w-full h-full object-cover group-hover:scale-[1.02] transition"
              />
            ) : (
              <Video className="w-10 h-10 text-slate-500" />
            )}
            <div className="absolute inset-0 bg-black/35 flex flex-col items-center justify-center gap-1.5">
              {canPlayNow ? (
                <div className="w-12 h-12 rounded-full bg-cyan-500/90 group-hover:bg-cyan-400 text-slate-950 flex items-center justify-center shadow-xl transition">
                  <Play className="w-5 h-5 fill-slate-950 ml-0.5" />
                </div>
              ) : needsReceiverApproval ? (
                <span className="px-2.5 py-1 rounded-full bg-amber-500/90 text-slate-950 text-[11px] font-extrabold">
                  100 MB Üzeri · Onay Gerekli
                </span>
              ) : (
                <span className="px-2.5 py-1 rounded-full bg-black/75 text-cyan-200 text-[11px] font-bold">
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
      className="w-72 max-w-full p-2.5 rounded-xl bg-black/35 border border-white/10 space-y-2"
    >
      <div className="flex items-center gap-2.5 min-w-0">
        <div className="p-2 rounded-lg bg-cyan-500/15 text-cyan-300 shrink-0">
          <FileIcon className="w-4 h-4" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-xs font-bold text-white truncate">{att.filename}</div>
          <div className="text-[10px] text-slate-400 font-mono">{formatBytes(att.size)}</div>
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
        <span className="text-[10px] text-amber-300 font-semibold">
          {formatBytes(att.size)} · Onay bekliyor
        </span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={onAccept}
            className="px-2.5 py-1 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-extrabold text-[11px] flex items-center gap-1 cursor-pointer"
          >
            <Check className="w-3 h-3" /> Kabul Et
          </button>
          <button
            type="button"
            onClick={onReject}
            className="px-2 py-1 rounded-lg bg-red-500/20 hover:bg-red-500/35 text-red-200 font-semibold text-[11px] cursor-pointer"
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
        <div className="flex items-center justify-between text-[10px] text-slate-300 font-mono">
          <span>{isSelf ? 'Gönderiliyor...' : 'İndiriliyor...'} %{att.progressPct ?? 0}</span>
          <button
            type="button"
            onClick={onCancel}
            className="text-red-300 hover:text-red-200 cursor-pointer"
          >
            İptal
          </button>
        </div>
        <div className="w-full h-1.5 rounded-full bg-white/10 overflow-hidden">
          <div
            className="h-full bg-gradient-to-r from-cyan-400 to-violet-500 transition-all"
            style={{ width: `${att.progressPct ?? 0}%` }}
          />
        </div>
      </div>
    );
  }

  if (status === 'pending_accept' && isSelf) {
    return (
      <div className="flex items-center justify-between text-[10px] text-amber-300">
        <span>Alıcı onayı bekleniyor ({formatBytes(att.size)})</span>
        <button type="button" onClick={onCancel} className="text-red-300 hover:underline cursor-pointer">
          İptal
        </button>
      </div>
    );
  }

  if (status === 'rejected' || status === 'cancelled' || status === 'error') {
    return (
      <div className="text-[10px] text-red-300 font-semibold">
        {status === 'rejected' ? 'Reddedildi' : status === 'cancelled' ? 'İptal edildi' : 'Aktarım hatası'}
      </div>
    );
  }

  // Completed / Ready
  if (att.savedPath && isTauriEnv()) {
    return (
      <div className="flex items-center justify-between gap-2 text-[10px] text-slate-400">
        <span className="truncate">{formatBytes(att.size)}</span>
        <button
          type="button"
          onClick={() => fileRevealInExplorer(att.savedPath!).catch(() => {})}
          className="px-2 py-0.5 rounded-md bg-white/8 hover:bg-cyan-500/20 text-cyan-200 font-semibold flex items-center gap-1 cursor-pointer shrink-0"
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
          className="px-2 py-0.5 rounded-md bg-white/8 hover:bg-cyan-500/20 text-cyan-200 text-[10px] font-semibold flex items-center gap-1"
        >
          <Download className="w-3 h-3" /> İndir
        </a>
      </div>
    );
  }

  return null;
}
