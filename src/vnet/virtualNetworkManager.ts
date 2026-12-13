import {
  type ExposedPortInfo,
  type LocalForwardInfo,
  vnetClientConfirmOpen,
  vnetCloseConn,
  vnetCloseLocalForward,
  vnetExposePort,
  vnetHostDial,
  vnetOpenLocalForward,
  vnetStatus,
  vnetUnexposePort,
  vnetWriteOrdered,
} from '../bridge/tauri';
import type { TrysteroEngine, VnetCtrlPayload } from '../net/trysteroEngine';

export interface ParsedVnetEvent {
  kind: 1 | 2 | 3; // 1=Open, 2=Data, 3=Close
  connId: number;
  seq: number;
  remotePort: number;
  peerId: string;
  data: Uint8Array;
}

export function parseVnetEventPacket(pkt: Uint8Array): ParsedVnetEvent | null {
  if (pkt.byteLength < 13) return null;
  const view = new DataView(pkt.buffer, pkt.byteOffset, pkt.byteLength);
  const kind = view.getUint8(0) as 1 | 2 | 3;
  const connId = view.getUint32(1, true);
  const seq = view.getUint32(5, true);
  const remotePort = view.getUint16(9, true);
  const peerLen = view.getUint16(11, true);
  if (13 + peerLen > pkt.byteLength) return null;
  const peerId = new TextDecoder().decode(pkt.subarray(13, 13 + peerLen));
  const data = pkt.subarray(13 + peerLen);
  return { kind, connId, seq, remotePort, peerId, data };
}

/** Deterministic private Virtual LAN IP (10.77.x.y) derived from peer ID */
export function computeVirtualIp(peerId: string): string {
  let h = 2166136261;
  for (let i = 0; i < peerId.length; i++) {
    h ^= peerId.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const oct3 = (h >>> 8) & 0xff;
  const oct4 = ((h & 0xff) % 250) + 2;
  return `10.77.${oct3}.${oct4}`;
}

export interface VnetOpenErrorInfo {
  peerId: string;
  connId: number;
  error: string;
}

export class VirtualNetworkManager {
  public txBytes = 0;
  public rxBytes = 0;
  // Serializes outgoing Trystero DataChannel sends per (peerId, connId) to guarantee FIFO order
  private sendChains = new Map<string, Promise<void>>();
  // Buffers host-side Rust read events until `open_ack` is queued first (prevents server-speaks-first races like SSH!)
  private pendingHostAckEvents = new Map<string, Array<() => Promise<void>>>();
  private onOpenErrorCb: ((info: VnetOpenErrorInfo) => void) | null = null;

  constructor(private engine: TrysteroEngine) {}

  public setOnOpenError(cb: ((info: VnetOpenErrorInfo) => void) | null) {
    this.onOpenErrorCb = cb;
  }

  private connKey(peerId: string, connId: number): string {
    return `${peerId}:${connId}`;
  }

  private enqueueSend(key: string, task: () => Promise<void>) {
    const prev = this.sendChains.get(key) ?? Promise.resolve();
    const next = prev
      .then(task)
      .catch(() => {})
      .finally(() => {
        if (this.sendChains.get(key) === next) {
          this.sendChains.delete(key);
        }
      });
    this.sendChains.set(key, next);
  }

  private handleRustEvent = (pkt: Uint8Array) => {
    const ev = parseVnetEventPacket(pkt);
    if (!ev) return;

    const key = this.connKey(ev.peerId, ev.connId);

    if (ev.kind === 1) {
      this.enqueueSend(key, () =>
        this.engine.sendVnetCtrl({ type: 'open', connId: ev.connId, targetPort: ev.remotePort }, ev.peerId),
      );
    } else if (ev.kind === 2) {
      // Copy slice before async send so backing buffer isn't reused
      const payload = ev.data.slice();
      this.txBytes += payload.byteLength;
      const task = () => this.engine.sendVnetData(payload, ev.peerId, ev.connId, ev.seq);
      const pendingBuf = this.pendingHostAckEvents.get(key);
      if (pendingBuf) {
        pendingBuf.push(task);
      } else {
        this.enqueueSend(key, task);
      }
    } else if (ev.kind === 3) {
      const task = () =>
        this.engine.sendVnetCtrl({ type: 'close', connId: ev.connId, finalSeq: ev.seq }, ev.peerId);
      const pendingBuf = this.pendingHostAckEvents.get(key);
      if (pendingBuf) {
        pendingBuf.push(task);
      } else {
        this.enqueueSend(key, task);
      }
    }
  };

  public async exposePort(port: number, label: string, protocol = 'http'): Promise<ExposedPortInfo> {
    return vnetExposePort(port, label, protocol);
  }

  public async unexposePort(port: number): Promise<void> {
    await vnetUnexposePort(port);
  }

  public async openLocalPort(
    localPort: number,
    bindAll: boolean,
    remotePeerId: string,
    remotePort: number,
    protocol: string,
    label: string,
  ): Promise<LocalForwardInfo> {
    return vnetOpenLocalForward(
      localPort,
      bindAll,
      remotePeerId,
      remotePort,
      protocol,
      label,
      this.handleRustEvent,
    );
  }

  public async closeLocalPort(localPort: number): Promise<void> {
    await vnetCloseLocalForward(localPort);
  }

  public async handleRemoteCtrl(ctrl: VnetCtrlPayload, peerId: string) {
    if (ctrl.type === 'open') {
      const key = this.connKey(peerId, ctrl.connId);
      // Park any immediate backend bytes (e.g. SSH-2.0 banner) until `open_ack` is enqueued FIRST
      const parked: Array<() => Promise<void>> = [];
      this.pendingHostAckEvents.set(key, parked);
      try {
        await vnetHostDial(ctrl.connId, ctrl.targetPort, peerId, this.handleRustEvent);
        this.pendingHostAckEvents.delete(key);
        this.enqueueSend(key, () =>
          this.engine.sendVnetCtrl({ type: 'open_ack', connId: ctrl.connId }, peerId),
        );
        for (const task of parked) {
          this.enqueueSend(key, task);
        }
      } catch (err) {
        this.pendingHostAckEvents.delete(key);
        const message = err instanceof Error ? err.message : String(err);
        this.enqueueSend(key, () =>
          this.engine.sendVnetCtrl({ type: 'open_err', connId: ctrl.connId, error: message }, peerId),
        );
      }
    } else if (ctrl.type === 'open_ack') {
      // Client now releases the parked local TCP socket to start reading & sending data!
      await vnetClientConfirmOpen(ctrl.connId, peerId).catch(() => {});
    } else if (ctrl.type === 'open_err') {
      await vnetCloseConn(ctrl.connId, undefined, peerId).catch(() => {});
      this.onOpenErrorCb?.({
        peerId,
        connId: ctrl.connId,
        error: ctrl.error || 'Uzak port bağlantısı reddedildi',
      });
    } else if (ctrl.type === 'close') {
      await vnetCloseConn(ctrl.connId, ctrl.finalSeq, peerId).catch(() => {});
    }
  }

  public async handleRemoteData(bytes: Uint8Array, connId: number, seq: number, peerId?: string) {
    this.rxBytes += bytes.byteLength;
    await vnetWriteOrdered(connId, seq, bytes, peerId).catch(() => {});
  }

  public async getStatus() {
    return vnetStatus();
  }
}
