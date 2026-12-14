import { useEffect, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Circle,
  Download,
  Eraser,
  Highlighter,
  Image as ImageIcon,
  Minus,
  Pen,
  Square,
  Trash2,
  Type,
  Undo2,
  Upload,
  X,
} from 'lucide-react';
import {
  fileRegisterMediaPath,
  fileSaveBytes,
  isTauriEnv,
  pickSaveFilePath,
  subscribeWindowFileDrop,
} from '../bridge/tauri';
import { useI18n } from '../i18n/translations';
import {
  type WhiteboardOp,
  type WhiteboardPoint,
  type WhiteboardTool,
  trysteroEngine,
} from '../net/trysteroEngine';
import { useAppStore } from '../store/useAppStore';
import {
  MAX_WHITEBOARD_DIM,
  type WhiteboardHistoryItem,
  deleteWhiteboardHistoryItem,
  listWhiteboardHistory,
  prepareWhiteboardImageFile,
  saveWhiteboardHistoryItem,
} from '../utils/whiteboardStorage';

const COLORS = [
  '#b09aff', // HYPO Violet
  '#38bdf8', // Sky
  '#ff6d85', // Coral Red
  '#4ad9a0', // Emerald
  '#f9be5f', // Amber
  '#f472b6', // Pink
  '#ffffff', // White
  '#101016', // Ink Dark
];

const SIZES = [2, 4, 8, 14];

const TOOLS: Array<{ id: WhiteboardTool; labelEn: string; labelTr: string; icon: typeof Pen }> = [
  { id: 'pen', labelEn: 'Pen', labelTr: 'Kalem', icon: Pen },
  { id: 'highlighter', labelEn: 'Highlighter', labelTr: 'Fosforlu', icon: Highlighter },
  { id: 'line', labelEn: 'Line', labelTr: 'Çizgi', icon: Minus },
  { id: 'arrow', labelEn: 'Arrow', labelTr: 'Ok', icon: ArrowUpRight },
  { id: 'rect', labelEn: 'Box', labelTr: 'Kutu', icon: Square },
  { id: 'ellipse', labelEn: 'Circle', labelTr: 'Daire', icon: Circle },
  { id: 'text', labelEn: 'Text', labelTr: 'Yazı', icon: Type },
  { id: 'eraser', labelEn: 'Eraser', labelTr: 'Silgi', icon: Eraser },
];

function drawOperation(ctx: CanvasRenderingContext2D, op: WhiteboardOp) {
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (op.tool === 'eraser') {
    ctx.globalCompositeOperation = 'destination-out';
    ctx.strokeStyle = 'rgba(0,0,0,1)';
    ctx.lineWidth = Math.max(10, op.size * 3);
  } else if (op.tool === 'highlighter') {
    ctx.globalAlpha = 0.35;
    ctx.strokeStyle = op.color;
    ctx.lineWidth = Math.max(10, op.size * 3);
  } else {
    ctx.strokeStyle = op.color;
    ctx.fillStyle = op.color;
    ctx.lineWidth = op.size;
  }

  const pts = op.points;
  if (op.tool === 'text' && pts.length > 0 && op.text) {
    const fontSize = Math.max(14, op.size * 4 + 10);
    ctx.font = `700 ${fontSize}px "Inter Variable", Inter, "Segoe UI", sans-serif`;
    ctx.textBaseline = 'top';
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(16,16,22,0.88)';
    ctx.strokeText(op.text, pts[0].x, pts[0].y);
    ctx.fillStyle = op.color;
    ctx.fillText(op.text, pts[0].x, pts[0].y);
    ctx.restore();
    return;
  }

  if (pts.length === 0) {
    ctx.restore();
    return;
  }

  if (op.tool === 'pen' || op.tool === 'highlighter' || op.tool === 'eraser') {
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    if (pts.length === 1) {
      ctx.lineTo(pts[0].x + 0.1, pts[0].y + 0.1);
    } else {
      for (let i = 1; i < pts.length; i++) {
        ctx.lineTo(pts[i].x, pts[i].y);
      }
    }
    ctx.stroke();
  } else if (pts.length >= 2) {
    const start = pts[0];
    const end = pts[pts.length - 1];
    if (op.tool === 'line') {
      ctx.beginPath();
      ctx.moveTo(start.x, start.y);
      ctx.lineTo(end.x, end.y);
      ctx.stroke();
    } else if (op.tool === 'arrow') {
      ctx.beginPath();
      ctx.moveTo(start.x, start.y);
      ctx.lineTo(end.x, end.y);
      ctx.stroke();
      const angle = Math.atan2(end.y - start.y, end.x - start.x);
      const headLen = Math.max(12, op.size * 3.5);
      ctx.beginPath();
      ctx.moveTo(end.x, end.y);
      ctx.lineTo(
        end.x - headLen * Math.cos(angle - Math.PI / 6),
        end.y - headLen * Math.sin(angle - Math.PI / 6),
      );
      ctx.moveTo(end.x, end.y);
      ctx.lineTo(
        end.x - headLen * Math.cos(angle + Math.PI / 6),
        end.y - headLen * Math.sin(angle + Math.PI / 6),
      );
      ctx.stroke();
    } else if (op.tool === 'rect') {
      ctx.strokeRect(start.x, start.y, end.x - start.x, end.y - start.y);
    } else if (op.tool === 'ellipse') {
      const cx = (start.x + end.x) / 2;
      const cy = (start.y + end.y) / 2;
      const rx = Math.abs(end.x - start.x) / 2;
      const ry = Math.abs(end.y - start.y) / 2;
      ctx.beginPath();
      ctx.ellipse(cx, cy, Math.max(1, rx), Math.max(1, ry), 0, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  ctx.restore();
}

export function WhiteboardPanel() {
  const {
    settings,
    whiteboardOps,
    whiteboardImage,
    addWhiteboardOp,
    undoWhiteboardOp,
    clearWhiteboard,
    setWhiteboardImage,
    showToast,
  } = useAppStore();
  const { lang, pick } = useI18n();

  const [tool, setTool] = useState<WhiteboardTool>('pen');
  const [color, setColor] = useState(COLORS[0]);
  const [size, setSize] = useState(4);
  const [history, setHistory] = useState<WhiteboardHistoryItem[]>([]);
  const [canvasDragOver, setCanvasDragOver] = useState(false);
  const [mobileHistoryOpen, setMobileHistoryOpen] = useState(false);

  // Active in-progress stroke before pointerUp commits it to store/peers
  const [draftOp, setDraftOp] = useState<WhiteboardOp | null>(null);
  // Inline text box placed on click when using 'text' tool
  const [textDraft, setTextDraft] = useState<{ x: number; y: number; value: string } | null>(null);

  const bgCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const drawingRef = useRef<WhiteboardOp | null>(null);

  const canvasW = Math.min(MAX_WHITEBOARD_DIM, whiteboardImage?.width || MAX_WHITEBOARD_DIM);
  const canvasH = Math.min(MAX_WHITEBOARD_DIM, whiteboardImage?.height || 700);

  // Load user's saved whiteboard image history from IndexedDB
  useEffect(() => {
    listWhiteboardHistory().then(setHistory).catch(() => {});
  }, []);

  // Native Tauri v2 Windows Explorer image drag-and-drop onto Whiteboard
  useEffect(() => {
    let mounted = true;
    let unlisten: (() => void) | null = null;
    subscribeWindowFileDrop({
      onHover: (hovering) => {
        if (mounted) setCanvasDragOver(hovering);
      },
      onDrop: async (paths) => {
        if (!mounted || !paths.length) return;
        const imgPath = paths.find((p) => /\.(png|jpe?g|webp|gif|bmp)$/i.test(p));
        if (!imgPath) return;
        try {
          const mediaUrl = await fileRegisterMediaPath(imgPath);
          if (!mediaUrl) return;
          const resp = await fetch(mediaUrl);
          const blob = await resp.blob();
          const filename = imgPath.split(/[\\/]/).pop() || 'resim.png';
          await ingestImageFile(blob, filename);
        } catch (err) {
          showToast(`Resim yüklenemedi: ${err instanceof Error ? err.message : String(err)}`);
        }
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

  // Paint background image layer
  useEffect(() => {
    const canvas = bgCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#12121a';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    if (!whiteboardImage?.dataUrl) {
      // Subtle violet dot grid on blank board
      ctx.fillStyle = 'rgba(176, 154, 255, 0.14)';
      for (let x = 25; x < canvas.width; x += 25) {
        for (let y = 25; y < canvas.height; y += 25) {
          ctx.fillRect(x, y, 1.5, 1.5);
        }
      }
      return;
    }

    const img = new Image();
    img.onload = () => {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    };
    img.src = whiteboardImage.dataUrl;
  }, [whiteboardImage, canvasW, canvasH]);

  // Paint annotation layer (committed ops + current draft op)
  useEffect(() => {
    const canvas = drawCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const op of whiteboardOps) {
      drawOperation(ctx, op);
    }
    if (draftOp) {
      drawOperation(ctx, draftOp);
    }
  }, [whiteboardOps, draftOp, canvasW, canvasH]);

  const toCanvasPoint = (e: React.PointerEvent<HTMLCanvasElement>): WhiteboardPoint => {
    const canvas = drawCanvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / Math.max(1, rect.width);
    const scaleY = canvas.height / Math.max(1, rect.height);
    return {
      x: Math.max(0, Math.min(canvas.width, (e.clientX - rect.left) * scaleX)),
      y: Math.max(0, Math.min(canvas.height, (e.clientY - rect.top) * scaleY)),
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (typeof e.button === 'number' && e.button !== 0) return;
    const pt = toCanvasPoint(e);

    if (tool === 'text') {
      setTextDraft({ x: pt.x, y: pt.y, value: '' });
      return;
    }

    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // ignore if capture unsupported
    }
    const op: WhiteboardOp = {
      id: crypto.randomUUID(),
      authorId: trysteroEngine.selfId,
      authorName: settings.nickname,
      tool,
      color,
      size,
      points: [pt],
      ts: Date.now(),
    };
    drawingRef.current = op;
    setDraftOp(op);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const cur = drawingRef.current;
    if (!cur) return;
    const pt = toCanvasPoint(e);

    let nextPoints: WhiteboardPoint[];
    if (cur.tool === 'pen' || cur.tool === 'highlighter' || cur.tool === 'eraser') {
      const last = cur.points[cur.points.length - 1];
      const dist = Math.hypot(pt.x - last.x, pt.y - last.y);
      if (dist < 2) return;
      nextPoints = [...cur.points, pt];
    } else {
      nextPoints = [cur.points[0], pt];
    }

    const updated = { ...cur, points: nextPoints };
    drawingRef.current = updated;
    setDraftOp(updated);
  };

  const handlePointerUp = async (e: React.PointerEvent<HTMLCanvasElement>) => {
    const cur = drawingRef.current;
    if (!cur) return;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    drawingRef.current = null;
    setDraftOp(null);
    await addWhiteboardOp(cur);
  };

  const commitTextDraft = async () => {
    if (!textDraft) return;
    const clean = textDraft.value.trim();
    const pos = { x: textDraft.x, y: textDraft.y };
    setTextDraft(null);
    if (!clean) return;
    await addWhiteboardOp({
      id: crypto.randomUUID(),
      authorId: trysteroEngine.selfId,
      authorName: settings.nickname,
      tool: 'text',
      color,
      size,
      points: [pos],
      text: clean,
      ts: Date.now(),
    });
  };

  const applyHistoryItemToBoard = async (item: WhiteboardHistoryItem) => {
    await setWhiteboardImage({
      imageId: item.imageId,
      name: item.name,
      width: item.width,
      height: item.height,
      dataUrl: item.dataUrl,
      authorName: settings.nickname,
    });
  };

  const ingestImageFile = async (file: File | Blob, filename?: string) => {
    try {
      const name = filename || (file instanceof File ? file.name : `resim-${Date.now()}.jpg`);
      const item = await prepareWhiteboardImageFile(file, name);
      await saveWhiteboardHistoryItem(item);
      setHistory((prev) => [item, ...prev.filter((x) => x.imageId !== item.imageId)]);
      await applyHistoryItemToBoard(item);
      showToast(`Resim tahtaya yüklendi (${item.width}×${item.height} px)`);
    } catch (err) {
      showToast(`Resim yüklenemedi: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleDeleteHistory = async (imageId: string) => {
    await deleteWhiteboardHistoryItem(imageId);
    setHistory((prev) => prev.filter((x) => x.imageId !== imageId));
  };

  const handleCanvasDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setCanvasDragOver(false);

    // 1. Check if dragged from our right-side thumbnail history list
    const histId = e.dataTransfer.getData('application/x-hypo-wb-image');
    if (histId) {
      const found = history.find((h) => h.imageId === histId);
      if (found) {
        await applyHistoryItemToBoard(found);
      }
      return;
    }

    // 2. Check if an image file was dropped from OS
    const files = e.dataTransfer.files;
    if (files && files.length > 0) {
      const imgFile = Array.from(files).find((f) => f.type.startsWith('image/'));
      if (imgFile) {
        await ingestImageFile(imgFile, imgFile.name);
      }
    }
  };

  const handleExportPng = async () => {
    const bg = bgCanvasRef.current;
    const draw = drawCanvasRef.current;
    if (!bg || !draw) return;
    const merged = document.createElement('canvas');
    merged.width = canvasW;
    merged.height = canvasH;
    const ctx = merged.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(bg, 0, 0);
    ctx.drawImage(draw, 0, 0);

    const blob = await new Promise<Blob | null>((resolve) => merged.toBlob(resolve, 'image/png'));
    if (!blob) return;

    const defaultName = `calisma-tahtasi-${Date.now()}.png`;
    if (isTauriEnv()) {
      const dest = await pickSaveFilePath(defaultName);
      if (!dest) return;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      await fileSaveBytes(dest, bytes);
      showToast(`Tahta kaydedildi: ${dest}`);
    } else {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = defaultName;
      a.click();
      URL.revokeObjectURL(url);
    }
  };

  // Paste image directly onto whiteboard with Ctrl+V
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if ((e.target as HTMLElement)?.tagName === 'INPUT') return;
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const it of Array.from(items)) {
        if (it.type.startsWith('image/')) {
          const blob = it.getAsFile();
          if (blob) {
            e.preventDefault();
            void ingestImageFile(blob, `pano-${Date.now()}.png`);
            return;
          }
        }
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  });

  return (
    <div className="h-full flex flex-col gap-2 sm:gap-3 p-2 sm:p-4 overflow-hidden bg-[#101016]">
      {/* Compact HYPO Drawing Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 sm:px-3.5 py-2 sm:py-2.5 rounded-xl bg-[#1d1d28] border border-white/[0.075]">
        <div className="flex flex-wrap items-center gap-1">
          {TOOLS.map(({ id, labelEn, labelTr, icon: Icon }) => {
            const label = lang === 'tr' ? labelTr : labelEn;
            return (
              <button
                key={id}
                type="button"
                onClick={() => setTool(id)}
                className={`px-2.5 py-1.5 rounded-lg text-[11.5px] font-semibold flex items-center gap-1.5 transition border cursor-pointer ${
                  tool === id
                    ? 'bg-[var(--purple-dim)] text-[var(--hypo-accent-text)] border-[var(--accent-border)]'
                    : 'text-[#c2c1d1] hover:bg-[#282835] hover:text-[#f6f5fc] border-transparent'
                }`}
                title={label}
              >
                <Icon className="w-3.5 h-3.5" />
                <span className="hidden lg:inline">{label}</span>
              </button>
            );
          })}

          <div className="w-px h-5 bg-white/10 mx-1.5" />

          {/* Color Swatches */}
          <div className="flex items-center gap-1.5">
            {COLORS.map((c) => (
              <button
                key={c}
                type="button"
                aria-label={`Renk ${c}`}
                onClick={() => setColor(c)}
                className={`w-5 h-5 rounded-full border-2 transition cursor-pointer ${
                  color === c ? 'border-white scale-110 shadow-[0_0_8px_rgba(255,255,255,0.45)]' : 'border-white/20 hover:scale-105'
                }`}
                style={{ backgroundColor: c }}
              />
            ))}
          </div>

          <div className="w-px h-5 bg-white/10 mx-1.5" />

          {/* Stroke Thickness */}
          <div className="flex items-center gap-1">
            {SIZES.map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => setSize(s)}
                className={`w-6 h-6 rounded-md flex items-center justify-center border transition cursor-pointer ${
                  size === s
                    ? 'bg-[var(--purple-dim)] border-[var(--accent-border)]'
                    : 'bg-[#101016] border-white/[0.08] hover:bg-[#282835]'
                }`}
                title={`Kalınlık: ${s}px`}
              >
                <span
                  className="rounded-full bg-[#f6f5fc]"
                  style={{ width: `${Math.min(12, s + 2)}px`, height: `${Math.min(12, s + 2)}px` }}
                />
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          <span className="text-[10.5px] font-mono text-[#9d9cb0] hidden xl:inline mr-1 tabular-nums">
            {canvasW}×{canvasH} (max {MAX_WHITEBOARD_DIM}×{MAX_WHITEBOARD_DIM})
          </span>

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="hypo-btn hypo-btn--sm hypo-btn--outline"
          >
            <Upload className="w-3.5 h-3.5" /> {pick('Add Image', 'Resim Ekle')}
          </button>

          <button
            type="button"
            disabled={whiteboardOps.length === 0}
            onClick={() => undoWhiteboardOp()}
            className="hypo-icon-btn !bg-[#282835] disabled:opacity-35"
            title={pick('Undo', 'Geri Al')}
          >
            <Undo2 className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            onClick={() => clearWhiteboard(false)}
            className="hypo-btn hypo-btn--sm"
            title={pick('Clear strokes only', 'Yalnızca çizimleri temizle')}
          >
            {pick('Clear Strokes', 'Çizimleri Sil')}
          </button>

          <button
            type="button"
            onClick={() => clearWhiteboard(true)}
            className="hypo-icon-btn !bg-[#ff5775]/15 !text-[#ffadb9] hover:!bg-[#ff5775]/30"
            title={pick('Clear entire whiteboard', 'Tahtayı Tamamen Temizle')}
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            onClick={() => setMobileHistoryOpen((v) => !v)}
            className={`sm:hidden hypo-icon-btn ${
              mobileHistoryOpen ? '!bg-[var(--purple-dim)] !text-[var(--hypo-accent-text)]' : '!bg-[#282835]'
            }`}
            title={pick('Toggle History', 'Geçmişi Göster/Gizle')}
          >
            <ImageIcon className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            onClick={handleExportPng}
            className="hypo-icon-btn !bg-[#282835] hover:!text-[#4ad9a0]"
            title={pick('Save as PNG', 'PNG Olarak Kaydet')}
          >
            <Download className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Hidden Image File Picker */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void ingestImageFile(f, f.name);
          e.target.value = '';
        }}
      />

      {/* Main Workspace: Left Canvas + Right Draggable History Thumbnails */}
      <div className="flex-1 min-h-0 flex gap-3 overflow-hidden">
        <div
          data-testid="whiteboard-dropzone"
          onDragOver={(e) => {
            e.preventDefault();
            setCanvasDragOver(true);
          }}
          onDragLeave={() => setCanvasDragOver(false)}
          onDrop={handleCanvasDrop}
          className={`relative flex-1 min-w-0 rounded-2xl bg-[#0c0c12] border overflow-hidden flex items-center justify-center p-3 ${
            canvasDragOver ? 'border-[var(--accent)] ring-2 ring-[var(--accent)]/40' : 'border-white/[0.08]'
          }`}
        >
          <div
            className="relative max-w-full max-h-full shadow-2xl rounded-xl overflow-hidden border border-white/12"
            style={{
              aspectRatio: `${canvasW} / ${canvasH}`,
              width: canvasW >= canvasH ? 'min(100%, 1000px)' : 'auto',
              height: canvasH > canvasW ? 'min(100%, 1000px)' : 'auto',
              maxWidth: '100%',
              maxHeight: '100%',
            }}
          >
            <canvas
              ref={bgCanvasRef}
              width={canvasW}
              height={canvasH}
              className="block w-full h-full pointer-events-none select-none"
            />
            <canvas
              ref={drawCanvasRef}
              data-testid="whiteboard-canvas"
              width={canvasW}
              height={canvasH}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              className={`absolute inset-0 w-full h-full touch-none select-none ${
                tool === 'text' ? 'cursor-text' : 'cursor-crosshair'
              }`}
            />

            {/* Inline Text Tool Input */}
            {textDraft && (
              <div
                style={{
                  left: `${(textDraft.x / canvasW) * 100}%`,
                  top: `${(textDraft.y / canvasH) * 100}%`,
                }}
                className="absolute z-20"
              >
                <input
                  autoFocus
                  value={textDraft.value}
                  onChange={(e) => setTextDraft({ ...textDraft, value: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void commitTextDraft();
                    } else if (e.key === 'Escape') {
                      setTextDraft(null);
                    }
                  }}
                  onBlur={() => void commitTextDraft()}
                  placeholder={pick('Type text and press Enter...', "Yazı yazıp Enter'a basın...")}
                  className="px-2.5 py-1 rounded-lg bg-[#101016]/90 border border-[var(--accent)] text-sm font-bold outline-none shadow-xl min-w-[150px]"
                  style={{ color }}
                />
              </div>
            )}
          </div>

          {canvasDragOver && (
            <div className="absolute inset-0 z-30 bg-[#191529]/85 backdrop-blur-sm flex flex-col items-center justify-center gap-2 pointer-events-none">
              <ImageIcon className="w-10 h-10 text-[var(--accent)]" />
              <div className="text-sm font-bold text-[#f6f5fc]">
                {pick('Drop to place on whiteboard', 'Tahtaya Yerleştirmek İçin Bırakın')}
              </div>
            </div>
          )}
        </div>

        {/* Right Vertical Past Images Thumbnail List (Draggable onto Board) */}
        <aside
          data-testid="whiteboard-history-sidebar"
          className={`${
            mobileHistoryOpen ? 'flex' : 'hidden sm:flex'
          } w-44 sm:w-48 shrink-0 rounded-2xl bg-[#16161f] border border-white/[0.08] flex-col overflow-hidden`}
        >
          <div className="px-3.5 py-2.5 border-b border-white/[0.08] flex items-center justify-between gap-1">
            <span className="text-[11.5px] font-semibold text-[#ecebf5] flex items-center gap-1.5 truncate">
              <ImageIcon className="w-3.5 h-3.5 text-[var(--accent)] shrink-0" />
              {pick('History', 'Geçmiş')} ({history.length})
            </span>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="hypo-icon-btn w-6 h-6"
              title={pick('Upload new image', 'Yeni Resim Yükle')}
            >
              <Upload className="w-3 h-3" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-2.5 space-y-2">
            {history.length === 0 ? (
              <div className="py-10 px-2 text-center text-xs text-[#9d9cb0] space-y-1">
                <div>{pick('No images yet', 'Henüz resim yok')}</div>
                <div className="text-[11px] text-[#7a798f]">
                  {pick('Uploaded images appear here', 'Yüklediğiniz resimler burada listelenir')}
                </div>
              </div>
            ) : (
              history.map((item) => {
                const isActive = whiteboardImage?.imageId === item.imageId;
                return (
                  <div
                    key={item.imageId}
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.setData('application/x-hypo-wb-image', item.imageId);
                      e.dataTransfer.effectAllowed = 'copy';
                    }}
                    onDoubleClick={() => applyHistoryItemToBoard(item)}
                    title={pick(
                      'Drag onto whiteboard (or double-click)',
                      'Tahtaya sürükleyip bırakın (veya çift tıklayın)',
                    )}
                    className={`group relative rounded-xl overflow-hidden border bg-[#1d1d28] cursor-grab active:cursor-grabbing transition ${
                      isActive
                        ? 'border-[var(--accent)] ring-1 ring-[var(--accent)]/50'
                        : 'border-white/[0.08] hover:border-[var(--accent)]/60'
                    }`}
                  >
                    <div className="aspect-video w-full bg-[#101016] flex items-center justify-center overflow-hidden">
                      <img
                        src={item.thumbnailUrl}
                        alt={item.name}
                        draggable={false}
                        className="w-full h-full object-contain group-hover:scale-[1.03] transition"
                      />
                    </div>
                    <div className="px-2 py-1.5 flex items-center justify-between gap-1 text-[10.5px] text-[#c2c1d1]">
                      <span className="truncate">{item.name}</span>
                      <span className="font-mono text-[9.5px] text-[#9d9cb0] shrink-0">
                        {item.width}×{item.height}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleDeleteHistory(item.imageId);
                      }}
                      className="absolute top-1 right-1 p-1 rounded-md bg-black/75 text-[#c2c1d1] hover:bg-[#d73851] hover:text-white opacity-0 group-hover:opacity-100 transition cursor-pointer"
                      title={pick('Remove from history', 'Geçmişten Kaldır')}
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                );
              })
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
