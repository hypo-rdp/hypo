export const MAX_WHITEBOARD_DIM = 1000;

export interface WhiteboardHistoryItem {
  imageId: string;
  name: string;
  width: number;
  height: number;
  dataUrl: string;
  thumbnailUrl: string;
  createdAt: number;
}

const DB_NAME = 'hypo_whiteboard_db';
const STORE_NAME = 'history_images';
const DB_VERSION = 1;

// In-memory fallback for environments without IndexedDB (e.g. unit tests)
let memoryHistory: WhiteboardHistoryItem[] = [];

export function computeMax1000Dimensions(
  srcW: number,
  srcH: number,
  maxDim = MAX_WHITEBOARD_DIM,
): { width: number; height: number } {
  const w = Math.max(1, Math.round(srcW));
  const h = Math.max(1, Math.round(srcH));
  if (w <= maxDim && h <= maxDim) {
    return { width: w, height: h };
  }
  const scale = Math.min(maxDim / w, maxDim / h);
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
  };
}

/**
 * Scales any image File/Blob down proportionally so its dimensions never exceed 1000x1000 px,
 * producing both the canvas dataUrl and a compact thumbnail for the right-side history list.
 */
export async function prepareWhiteboardImageFile(
  file: File | Blob,
  name = 'resim.png',
): Promise<WhiteboardHistoryItem> {
  const objUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Resim okunamadı'));
      el.src = objUrl;
    });

    const { width, height } = computeMax1000Dimensions(img.naturalWidth || 800, img.naturalHeight || 600);

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas oluşturulamadı');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, width, height);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.86);

    const thumbDim = computeMax1000Dimensions(width, height, 220);
    const tCanvas = document.createElement('canvas');
    tCanvas.width = thumbDim.width;
    tCanvas.height = thumbDim.height;
    const tCtx = tCanvas.getContext('2d');
    tCtx?.drawImage(canvas, 0, 0, thumbDim.width, thumbDim.height);
    const thumbnailUrl = tCanvas.toDataURL('image/jpeg', 0.72);

    return {
      imageId: crypto.randomUUID(),
      name,
      width,
      height,
      dataUrl,
      thumbnailUrl,
      createdAt: Date.now(),
    };
  } finally {
    URL.revokeObjectURL(objUrl);
  }
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'imageId' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function listWhiteboardHistory(): Promise<WhiteboardHistoryItem[]> {
  const db = await openDb();
  if (!db) {
    return [...memoryHistory].sort((a, b) => b.createdAt - a.createdAt);
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => {
        const items = (req.result as WhiteboardHistoryItem[]) || [];
        items.sort((a, b) => b.createdAt - a.createdAt);
        resolve(items);
      };
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

export async function saveWhiteboardHistoryItem(item: WhiteboardHistoryItem): Promise<void> {
  const db = await openDb();
  if (!db) {
    memoryHistory = [item, ...memoryHistory.filter((x) => x.imageId !== item.imageId)].slice(0, 40);
    return;
  }
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(item);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function deleteWhiteboardHistoryItem(imageId: string): Promise<void> {
  const db = await openDb();
  if (!db) {
    memoryHistory = memoryHistory.filter((x) => x.imageId !== imageId);
    return;
  }
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(imageId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}
