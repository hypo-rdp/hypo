import {
  fileCancelTransfer,
  fileFinalizeReceive,
  filePrepareReceive,
  filePrepareSend,
  filePrepareSendBytes,
  fileReadChunk,
  fileRegisterMediaPath,
  fileWriteChunk,
  isTauriEnv,
} from '../bridge/tauri';
import type { FileAckPayload, FileChunkMeta, FileMetaPayload, TrysteroEngine } from '../net/trysteroEngine';
import { CHAT_AUTO_ACCEPT_LIMIT_BYTES, guessMimeFromFilename } from '../utils/chatMedia';

export type TransferDirection = 'send' | 'receive';
export type TransferStatus =
  | 'offered'
  | 'transferring'
  | 'paused'
  | 'verifying'
  | 'completed'
  | 'rejected'
  | 'cancelled'
  | 'error';

export interface FileTransferItem {
  transferId: string;
  direction: TransferDirection;
  peerId: string;
  peerName: string;
  filename: string;
  mimeType?: string;
  size: number;
  chunkSize: number;
  totalChunks: number;
  completedChunks: number;
  sha256: string;
  status: TransferStatus;
  speedBps: number;
  savedPath?: string;
  localUrl?: string;
  chatMessageId?: string;
  attachmentId?: string;
  error?: string;
  startedAt: number;
}

export interface OfferFileOptions {
  destHint?: 'desktop' | 'downloads';
  autoAccept?: boolean;
  chatMessageId?: string;
  attachmentId?: string;
  mimeType?: string;
}

const SLIDING_WINDOW = 4;

export interface FileTransferIoAdapter {
  prepareSend: typeof filePrepareSend;
  prepareSendBytes: typeof filePrepareSendBytes;
  readChunk: typeof fileReadChunk;
  prepareReceive: typeof filePrepareReceive;
  writeChunk: typeof fileWriteChunk;
  finalizeReceive: typeof fileFinalizeReceive;
  cancelTransfer: typeof fileCancelTransfer;
  registerMediaPath: typeof fileRegisterMediaPath;
}

const DEFAULT_IO: FileTransferIoAdapter = {
  prepareSend: filePrepareSend,
  prepareSendBytes: filePrepareSendBytes,
  readChunk: fileReadChunk,
  prepareReceive: filePrepareReceive,
  writeChunk: fileWriteChunk,
  finalizeReceive: fileFinalizeReceive,
  cancelTransfer: fileCancelTransfer,
  registerMediaPath: fileRegisterMediaPath,
};

interface SendRuntime {
  nextIndex: number;
  inFlight: Set<number>;
  acked: Set<number>;
  paused: boolean;
  cancelled: boolean;
  lastBytesAt: number;
  lastBytes: number;
  browserBlob?: Blob;
}

interface ReceiveRuntime {
  received: Set<number>;
  browserChunks?: Uint8Array[];
  lastBytesAt: number;
  lastBytes: number;
}

export class FileTransferManager {
  private items = new Map<string, FileTransferItem>();
  private sendRt = new Map<string, SendRuntime>();
  private recvRt = new Map<string, ReceiveRuntime>();
  private listeners = new Set<(items: FileTransferItem[]) => void>();
  private io: FileTransferIoAdapter;

  constructor(
    private engine: TrysteroEngine,
    io?: Partial<FileTransferIoAdapter>,
  ) {
    this.io = { ...DEFAULT_IO, ...io };
  }

  public subscribe(fn: (items: FileTransferItem[]) => void): () => void {
    this.listeners.add(fn);
    fn(this.list());
    return () => this.listeners.delete(fn);
  }

  public list(): FileTransferItem[] {
    return Array.from(this.items.values()).sort((a, b) => b.startedAt - a.startedAt);
  }

  public findByChatMessage(chatMessageId: string): FileTransferItem[] {
    return Array.from(this.items.values()).filter((i) => i.chatMessageId === chatMessageId);
  }

  private emit() {
    const snap = this.list();
    for (const fn of this.listeners) fn(snap);
  }

  public async offerNativeFile(
    path: string,
    targetPeerId: string,
    peerName: string,
    senderName: string,
    options?: OfferFileOptions,
  ): Promise<FileTransferItem> {
    const prep = await this.io.prepareSend(path, 131072);
    const mimeType = options?.mimeType || guessMimeFromFilename(prep.filename);
    const autoAccept =
      options?.autoAccept !== undefined
        ? options.autoAccept
        : Boolean(options?.chatMessageId) && prep.size <= CHAT_AUTO_ACCEPT_LIMIT_BYTES;

    const item: FileTransferItem = {
      transferId: prep.transfer_id,
      direction: 'send',
      peerId: targetPeerId,
      peerName,
      filename: prep.filename,
      mimeType,
      size: prep.size,
      chunkSize: prep.chunk_size,
      totalChunks: prep.total_chunks,
      completedChunks: 0,
      sha256: prep.sha256,
      status: 'offered',
      speedBps: 0,
      savedPath: prep.path,
      chatMessageId: options?.chatMessageId,
      attachmentId: options?.attachmentId,
      startedAt: Date.now(),
    };
    this.items.set(item.transferId, item);
    this.sendRt.set(item.transferId, {
      nextIndex: 0,
      inFlight: new Set(),
      acked: new Set(),
      paused: false,
      cancelled: false,
      lastBytesAt: Date.now(),
      lastBytes: 0,
    });
    this.emit();

    await this.engine.sendFileMeta(
      {
        type: 'offer',
        transferId: item.transferId,
        filename: item.filename,
        size: item.size,
        chunkSize: item.chunkSize,
        totalChunks: item.totalChunks,
        sha256: item.sha256,
        senderName,
        destHint: options?.destHint,
        autoAccept,
        chatMessageId: options?.chatMessageId,
        attachmentId: options?.attachmentId,
        mimeType,
      },
      targetPeerId,
    );
    return item;
  }

  public async offerBrowserFile(
    file: File | Blob,
    targetPeerId: string,
    peerName: string,
    senderName: string,
    options?: OfferFileOptions & { filename?: string },
  ): Promise<FileTransferItem> {
    const filename = options?.filename || (file instanceof File ? file.name : 'dosya.bin');
    const mimeType = options?.mimeType || file.type || guessMimeFromFilename(filename);
    const autoAccept =
      options?.autoAccept !== undefined
        ? options.autoAccept
        : Boolean(options?.chatMessageId) && file.size <= CHAT_AUTO_ACCEPT_LIMIT_BYTES;

    // On Tauri desktop, stage Blobs (voice notes, screenshots, screen videos) cleanly via native Rust cache
    if (isTauriEnv()) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const prep = await this.io.prepareSendBytes(filename, bytes, 131072);
      const item: FileTransferItem = {
        transferId: prep.transfer_id,
        direction: 'send',
        peerId: targetPeerId,
        peerName,
        filename: prep.filename,
        mimeType,
        size: prep.size,
        chunkSize: prep.chunk_size,
        totalChunks: prep.total_chunks,
        completedChunks: 0,
        sha256: prep.sha256,
        status: 'offered',
        speedBps: 0,
        savedPath: prep.path,
        chatMessageId: options?.chatMessageId,
        attachmentId: options?.attachmentId,
        startedAt: Date.now(),
      };
      this.items.set(item.transferId, item);
      this.sendRt.set(item.transferId, {
        nextIndex: 0,
        inFlight: new Set(),
        acked: new Set(),
        paused: false,
        cancelled: false,
        lastBytesAt: Date.now(),
        lastBytes: 0,
      });
      this.emit();

      await this.engine.sendFileMeta(
        {
          type: 'offer',
          transferId: item.transferId,
          filename: item.filename,
          size: item.size,
          chunkSize: item.chunkSize,
          totalChunks: item.totalChunks,
          sha256: item.sha256,
          senderName,
          destHint: options?.destHint,
          autoAccept,
          chatMessageId: options?.chatMessageId,
          attachmentId: options?.attachmentId,
          mimeType,
        },
        targetPeerId,
      );
      return item;
    }

    const chunkSize = 131072;
    const totalChunks = Math.max(1, Math.ceil(file.size / chunkSize));
    const transferId = crypto.randomUUID();
    const item: FileTransferItem = {
      transferId,
      direction: 'send',
      peerId: targetPeerId,
      peerName,
      filename,
      mimeType,
      size: file.size,
      chunkSize,
      totalChunks,
      completedChunks: 0,
      sha256: '',
      status: 'offered',
      speedBps: 0,
      chatMessageId: options?.chatMessageId,
      attachmentId: options?.attachmentId,
      startedAt: Date.now(),
    };
    this.items.set(transferId, item);
    this.sendRt.set(transferId, {
      nextIndex: 0,
      inFlight: new Set(),
      acked: new Set(),
      paused: false,
      cancelled: false,
      lastBytesAt: Date.now(),
      lastBytes: 0,
      browserBlob: file,
    });
    this.emit();

    await this.engine.sendFileMeta(
      {
        type: 'offer',
        transferId,
        filename: item.filename,
        size: item.size,
        chunkSize,
        totalChunks,
        sha256: '',
        senderName,
        destHint: options?.destHint,
        autoAccept,
        chatMessageId: options?.chatMessageId,
        attachmentId: options?.attachmentId,
        mimeType,
      },
      targetPeerId,
    );
    return item;
  }

  public async handleIncomingMeta(
    meta: FileMetaPayload,
    peerId: string,
    downloadDir?: string,
    allowAutoAccept = false,
  ) {
    if (meta.type === 'offer') {
      const mimeType = meta.mimeType || guessMimeFromFilename(meta.filename);
      const item: FileTransferItem = {
        transferId: meta.transferId,
        direction: 'receive',
        peerId,
        peerName: meta.senderName,
        filename: meta.filename,
        mimeType,
        size: meta.size,
        chunkSize: meta.chunkSize,
        totalChunks: meta.totalChunks,
        completedChunks: 0,
        sha256: meta.sha256,
        status: 'offered',
        speedBps: 0,
        chatMessageId: meta.chatMessageId,
        attachmentId: meta.attachmentId,
        startedAt: Date.now(),
      };
      this.items.set(meta.transferId, item);
      this.emit();

      // Enforce 100 MB chat auto-accept limit strictly on the receiver side as well!
      const isChatOffer = Boolean(meta.chatMessageId);
      const shouldAutoAccept = isChatOffer
        ? meta.size <= CHAT_AUTO_ACCEPT_LIMIT_BYTES && meta.autoAccept !== false
        : Boolean(meta.autoAccept && allowAutoAccept);

      if (shouldAutoAccept) {
        await this.acceptOffer(meta.transferId, meta.destHint === 'desktop' ? 'desktop' : downloadDir);
      }
      return;
    }

    const item = this.items.get(meta.transferId);
    if (!item) return;

    if (meta.type === 'accept' && item.direction === 'send') {
      const rt = this.sendRt.get(meta.transferId);
      if (!rt) return;
      if (meta.resumeFromChunk && meta.resumeFromChunk > 0) {
        rt.nextIndex = meta.resumeFromChunk;
      }
      item.status = 'transferring';
      rt.paused = false;
      this.emit();
      await this.pumpSendWindow(meta.transferId);
    } else if (meta.type === 'reject') {
      item.status = 'rejected';
      await this.io.cancelTransfer(meta.transferId);
      this.sendRt.delete(meta.transferId);
      this.emit();
    } else if (meta.type === 'cancel') {
      item.status = 'cancelled';
      const rt = this.sendRt.get(meta.transferId);
      if (rt) rt.cancelled = true;
      await this.io.cancelTransfer(meta.transferId);
      this.sendRt.delete(meta.transferId);
      this.recvRt.delete(meta.transferId);
      this.emit();
    } else if (meta.type === 'complete' && item.direction === 'send') {
      item.status = 'completed';
      item.completedChunks = item.totalChunks;
      item.speedBps = 0;
      await this.io.cancelTransfer(meta.transferId);
      this.sendRt.delete(meta.transferId);
      this.emit();
    }
  }

  public async acceptOffer(transferId: string, downloadDir?: string) {
    const item = this.items.get(transferId);
    if (!item || item.direction !== 'receive') return;

    if (isTauriEnv()) {
      await this.io.prepareReceive(
        transferId,
        item.filename,
        item.sha256,
        item.chunkSize,
        downloadDir,
      );
      this.recvRt.set(transferId, {
        received: new Set(),
        lastBytesAt: Date.now(),
        lastBytes: 0,
      });
    } else {
      this.recvRt.set(transferId, {
        received: new Set(),
        browserChunks: new Array(item.totalChunks),
        lastBytesAt: Date.now(),
        lastBytes: 0,
      });
    }

    item.status = 'transferring';
    this.emit();
    await this.engine.sendFileMeta({ type: 'accept', transferId, resumeFromChunk: 0 }, item.peerId);
  }

  public async rejectOffer(transferId: string) {
    const item = this.items.get(transferId);
    if (!item) return;
    item.status = 'rejected';
    this.emit();
    await this.engine.sendFileMeta({ type: 'reject', transferId }, item.peerId);
  }

  public async togglePause(transferId: string) {
    const item = this.items.get(transferId);
    const rt = this.sendRt.get(transferId);
    if (!item || !rt) return;
    rt.paused = !rt.paused;
    item.status = rt.paused ? 'paused' : 'transferring';
    this.emit();
    if (!rt.paused) {
      await this.pumpSendWindow(transferId);
    }
  }

  public async cancel(transferId: string) {
    const item = this.items.get(transferId);
    if (!item) return;
    const rt = this.sendRt.get(transferId);
    if (rt) rt.cancelled = true;
    item.status = 'cancelled';
    this.sendRt.delete(transferId);
    this.recvRt.delete(transferId);
    await this.io.cancelTransfer(transferId);
    await this.engine.sendFileMeta({ type: 'cancel', transferId }, item.peerId);
    this.emit();
  }

  public async handleIncomingChunk(bytes: Uint8Array, peerId: string, meta: FileChunkMeta) {
    const item = this.items.get(meta.transferId);
    const rt = this.recvRt.get(meta.transferId);
    if (!item || !rt || item.status !== 'transferring') return;

    try {
      if (isTauriEnv()) {
        await this.io.writeChunk(meta.transferId, meta.chunkIndex, bytes);
      } else if (rt.browserChunks) {
        rt.browserChunks[meta.chunkIndex] = bytes;
      }

      rt.received.add(meta.chunkIndex);
      item.completedChunks = rt.received.size;

      const now = Date.now();
      const dt = (now - rt.lastBytesAt) / 1000;
      const doneBytes = Math.min(item.size, item.completedChunks * item.chunkSize);
      if (dt >= 0.4) {
        item.speedBps = Math.max(0, (doneBytes - rt.lastBytes) / dt);
        rt.lastBytesAt = now;
        rt.lastBytes = doneBytes;
      }

      await this.engine.sendFileAck({ transferId: meta.transferId, chunkIndex: meta.chunkIndex }, peerId);

      if (rt.received.size >= item.totalChunks) {
        item.status = 'verifying';
        this.emit();
        if (isTauriEnv()) {
          const finalPath = await this.io.finalizeReceive(meta.transferId);
          item.savedPath = finalPath;
          try {
            const mediaUrl = await this.io.registerMediaPath(finalPath);
            if (mediaUrl) item.localUrl = mediaUrl;
          } catch {
            // fallback if media protocol unavailable
          }
        } else if (rt.browserChunks) {
          const blob = new Blob(rt.browserChunks as BlobPart[], {
            type: item.mimeType || guessMimeFromFilename(item.filename),
          });
          const url = URL.createObjectURL(blob);
          item.localUrl = url;
          if (!item.chatMessageId) {
            const a = document.createElement('a');
            a.href = url;
            a.download = item.filename;
            a.click();
          }
        }
        item.status = 'completed';
        item.speedBps = 0;
        this.recvRt.delete(meta.transferId);
        await this.engine.sendFileMeta({ type: 'complete', transferId: meta.transferId }, peerId);
      }
      this.emit();
    } catch (err) {
      item.status = 'error';
      item.error = err instanceof Error ? err.message : String(err);
      this.recvRt.delete(meta.transferId);
      await this.io.cancelTransfer(meta.transferId);
      this.emit();
    }
  }

  public async handleIncomingAck(ack: FileAckPayload) {
    const item = this.items.get(ack.transferId);
    const rt = this.sendRt.get(ack.transferId);
    if (!item || !rt || rt.cancelled) return;

    rt.inFlight.delete(ack.chunkIndex);
    rt.acked.add(ack.chunkIndex);
    item.completedChunks = rt.acked.size;

    const now = Date.now();
    const dt = (now - rt.lastBytesAt) / 1000;
    const doneBytes = Math.min(item.size, item.completedChunks * item.chunkSize);
    if (dt >= 0.4) {
      item.speedBps = Math.max(0, (doneBytes - rt.lastBytes) / dt);
      rt.lastBytesAt = now;
      rt.lastBytes = doneBytes;
    }

    this.emit();
    await this.pumpSendWindow(ack.transferId);
  }

  private async pumpSendWindow(transferId: string) {
    const item = this.items.get(transferId);
    const rt = this.sendRt.get(transferId);
    if (!item || !rt || rt.paused || rt.cancelled) return;

    while (rt.inFlight.size < SLIDING_WINDOW && rt.nextIndex < item.totalChunks) {
      const idx = rt.nextIndex++;
      rt.inFlight.add(idx);
      try {
        let bytes: Uint8Array;
        if (rt.browserBlob) {
          const slice = rt.browserBlob.slice(idx * item.chunkSize, (idx + 1) * item.chunkSize);
          bytes = new Uint8Array(await slice.arrayBuffer());
        } else {
          bytes = await this.io.readChunk(transferId, idx);
        }
        await this.engine.sendFileChunk(bytes, item.peerId, {
          transferId,
          chunkIndex: idx,
          totalChunks: item.totalChunks,
        });
      } catch (err) {
        item.status = 'error';
        item.error = err instanceof Error ? err.message : String(err);
        rt.cancelled = true;
        this.emit();
        return;
      }
    }
  }
}
