import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AppWindow,
  ArrowLeftRight,
  Check,
  ChevronDown,
  ChevronUp,
  Cpu,
  Download,
  Eye,
  EyeOff,
  FileUp,
  Gamepad2,
  Hand,
  Keyboard,
  LayoutGrid,
  Maximize,
  Minimize2,
  Monitor,
  MonitorOff,
  MousePointerClick,
  Pin,
  RefreshCw,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Volume2,
  VolumeX,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  type PreferredVideoCodec,
  type ScreenQualityPreset,
  isTauriEnv,
  rdpClipboardReadLocal,
  rdpGpuForceKeyframe,
  rdpNativeHideAll,
  rdpNativeSyncSurface,
  subscribeWindowFileDrop,
} from '../bridge/tauri';
import { getLocalizedQualityLabel, useI18n } from '../i18n/translations';
import { lowLatencyPlayerRegistry } from '../media/lowLatencyPlayer';
import { listAvailableVideoCodecs, trysteroEngine } from '../net/trysteroEngine';
import {
  MOBILE_ZOOMED_THRESHOLD,
  type MobileRdpViewportState,
  applyMobilePanDelta,
  applyMobilePinchZoom,
  clampMobileZoom,
  computeMobileVideoTransform,
  createInitialMobileRdpState,
  mapMobileCharToRdpKey,
} from '../rdp/mobileTouchController';
import {
  SCREEN_QUALITY_PRESETS,
  createSmoothMoveEmitter,
  mapMouseButton,
  normalizeVideoPointer,
} from '../rdp/rdpController';
import { fileTransferManager, useAppStore } from '../store/useAppStore';
import { HYPO_RELEASES_URL } from './TitleBar';

export function RdpStagePanel() {
  const {
    settings,
    connected,
    activeTab,
    showSettings,
    totpRemoteModal,
    incomingRdpRequest,
    incomingScreenRequest,
    monitors,
    capturableWindows,
    showSourcePicker,
    sharingScreen,
    localScreens,
    broadcasterPreviewEnabled,
    gpuCodecProbe,
    nativePlayerActive,
    udpDirectActive,
    streamViewers,
    networkStats,
    peers,
    approvedWatchPeers,
    dismissedWatchPeers,
    watchingPeerId,
    viewerPreferredCodec,
    viewerPreferredQualityPreset,
    broadcasterActiveQualityPreset,
    h265Supported,
    zoomedScreenTarget,
    screenAudioVolume,
    screenAudioMuted,
    rdpControllingPeerId,
    rdpHostGuard,
    rdpRemoteUipiBlocked,
    rdpRemoteUipiWindowTitle,
    rdpHostReconnectingName,
    refreshMonitors,
    refreshWindows,
    setShowSourcePicker,
    setViewerCodec,
    setViewerQualityPreset,
    switchScreenSource,
    toggleBroadcasterPreview,
    stopOneLocalScreen,
    stopAllScreenShares,
    approveWatchPeer,
    declineWatchPeer,
    stopWatchingPeer,
    leaveRdpControl,
    setZoomedScreenTarget,
    setScreenAudioVolume,
    toggleScreenAudioMute,
    revokeRdpControl,
    relaunchAsAdminForVnic,
    showToast,
  } = useAppStore();
  const { lang, t, pick } = useI18n();
  const isDesktopApp = isTauriEnv();

  const [includeAudio, setIncludeAudio] = useState(true);
  const [rdpFileDragOver, setRdpFileDragOver] = useState(false);
  const [pickerTab, setPickerTab] = useState<'screens' | 'windows'>('screens');
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [pseudoFullscreen, setPseudoFullscreen] = useState(false);
  const [barHidden, setBarHidden] = useState(false);
  const [hoverRevealBar, setHoverRevealBar] = useState(false);
  const [mobileOptionsOpen, setMobileOptionsOpen] = useState(false);
  const [isCompactViewport, setIsCompactViewport] = useState(
    () => typeof window !== 'undefined' && window.innerWidth < 768,
  );
  const [touchModeEngaged, setTouchModeEngaged] = useState(false);
  const [mobileViewport, setMobileViewport] = useState<MobileRdpViewportState>(
    createInitialMobileRdpState,
  );
  const [clickPulse, setClickPulse] = useState(false);
  const [mobileKbdValue, setMobileKbdValue] = useState('');

  const stageContainerRef = useRef<HTMLDivElement | null>(null);
  const mobileKbdInputRef = useRef<HTMLInputElement | null>(null);
  const hideRevealTimerRef = useRef<number | null>(null);
  const clickPulseTimerRef = useRef<number | null>(null);
  const mobileViewportRef = useRef<MobileRdpViewportState>(mobileViewport);
  mobileViewportRef.current = mobileViewport;
  const heldMouseButtonsRef = useRef<Set<string>>(new Set());
  const heldKeysRef = useRef<Set<string>>(new Set());
  const touchGestureRef = useRef<{
    active: boolean;
    fingerCount: number;
    wasMultiTouch: boolean;
    startTime: number;
    lastX: number;
    lastY: number;
    movedDist: number;
    startPinchDist: number;
    startZoom: number;
    maxPinchDelta: number;
    lastMidY: number;
    scrollAccumY: number;
    longPressTimer: number | null;
    longPressDragging: boolean;
    monitorId?: string;
  } | null>(null);
  const viewerCodecOptions = useMemo(
    () => listAvailableVideoCodecs('receive'),
    [h265Supported],
  );

  useEffect(() => {
    const onResize = () => {
      setIsCompactViewport(window.innerWidth < 768);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    const onFsChange = () => {
      const active = Boolean(document.fullscreenElement);
      setIsFullscreen(active);
      setHoverRevealBar(false);
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      if (hideRevealTimerRef.current !== null) {
        window.clearTimeout(hideRevealTimerRef.current);
      }
      if (clickPulseTimerRef.current !== null) {
        window.clearTimeout(clickPulseTimerRef.current);
      }
    };
  }, []);

  // Immediately hide any native Win32 D3D11 child HWNDs if RdpStagePanel unmounts (e.g. tab switch!)
  useEffect(() => {
    return () => {
      if (isTauriEnv()) {
        void rdpNativeHideAll().catch(() => {});
      }
    };
  }, []);

  const allPeers = Object.values(peers);
  const sharingPeers = allPeers.filter((p) => p.sharingScreen);
  const anyRemoteSharing = sharingPeers.length > 0;
  const hideShareControlsForViewer = anyRemoteSharing && !sharingScreen;

  const pendingApprovalPeers = sharingPeers.filter(
    (p) => !approvedWatchPeers[p.id] && !dismissedWatchPeers[p.id],
  );

  const activeRemotePeer =
    watchingPeerId && approvedWatchPeers[watchingPeerId] && peers[watchingPeerId]?.sharingScreen
      ? peers[watchingPeerId]
      : null;

  const remoteWebrtcEntries = activeRemotePeer ? Object.values(activeRemotePeer.screenStreams) : [];

  const activeRemotePeerId = activeRemotePeer?.id ?? null;

  const isControllingActive = Boolean(
    activeRemotePeerId && rdpControllingPeerId === activeRemotePeerId,
  );

  // Reset mobile zoom/drag when switching peers or ending remote viewing
  useEffect(() => {
    setMobileViewport(createInitialMobileRdpState());
    setMobileOptionsOpen(false);
  }, [activeRemotePeerId, zoomedScreenTarget]);

  // On narrow phones (<768px), auto-focus Monitor 1 when Host shares 2+ screens so mobile shows
  // 100% readable full-width desktop (and saves 50% mobile bandwidth via watch_active_streams!)
  const autoSelectedMobilePeerRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeRemotePeerId) {
      autoSelectedMobilePeerRef.current = null;
      return;
    }
    if (
      isCompactViewport &&
      remoteWebrtcEntries.length > 1 &&
      !zoomedScreenTarget &&
      autoSelectedMobilePeerRef.current !== activeRemotePeerId
    ) {
      autoSelectedMobilePeerRef.current = activeRemotePeerId;
      setZoomedScreenTarget(remoteWebrtcEntries[0].streamKey);
    }
  }, [isCompactViewport, activeRemotePeerId, remoteWebrtcEntries, zoomedScreenTarget, setZoomedScreenTarget]);

  const layoutClass =
    settings.ui.multi_screen_layout === 'stacked'
      ? 'grid-cols-1'
      : settings.ui.multi_screen_layout === 'grid'
        ? 'grid-cols-1 md:grid-cols-2 xl:grid-cols-3'
        : 'grid-cols-1 md:grid-cols-2';

  const moveEmitter = useMemo(() => {
    if (!activeRemotePeerId || !isControllingActive) return null;
    const pid = activeRemotePeerId;
    return createSmoothMoveEmitter((ev) => {
      trysteroEngine.sendRdpInput(ev, pid).catch(() => {});
    }, 12);
  }, [activeRemotePeerId, isControllingActive]);

  const releaseAllRemoteInputs = (peerId: string | null) => {
    moveEmitter?.cancel();
    const hadHeld = heldMouseButtonsRef.current.size > 0 || heldKeysRef.current.size > 0;
    heldMouseButtonsRef.current.clear();
    heldKeysRef.current.clear();
    if (peerId && hadHeld) {
      trysteroEngine.sendRdpInput({ kind: 'release_all' }, peerId).catch(() => {});
    }
  };

  useEffect(() => {
    if (!isControllingActive || !activeRemotePeerId) {
      heldMouseButtonsRef.current.clear();
      heldKeysRef.current.clear();
      return;
    }
    const pid = activeRemotePeerId;
    const onBlurOrHide = () => {
      if (heldMouseButtonsRef.current.size > 0 || heldKeysRef.current.size > 0) {
        heldMouseButtonsRef.current.clear();
        heldKeysRef.current.clear();
        trysteroEngine.sendRdpInput({ kind: 'release_all' }, pid).catch(() => {});
      }
    };
    const onVis = () => {
      if (document.hidden) onBlurOrHide();
    };
    window.addEventListener('blur', onBlurOrHide);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.removeEventListener('blur', onBlurOrHide);
      document.removeEventListener('visibilitychange', onVis);
      onBlurOrHide();
    };
  }, [isControllingActive, activeRemotePeerId]);

  useEffect(() => {
    return () => {
      moveEmitter?.cancel();
    };
  }, [moveEmitter]);

  // Native Tauri v2 Windows Explorer Drag-and-Drop onto RDP screen
  useEffect(() => {
    if (!activeRemotePeer) return;
    let mounted = true;
    let unlisten: (() => void) | null = null;
    subscribeWindowFileDrop({
      onHover: (hovering) => {
        if (mounted) setRdpFileDragOver(hovering);
      },
      onDrop: async (paths) => {
        if (!mounted || !paths.length) return;
        const st = useAppStore.getState();
        const peer = st.watchingPeerId ? st.peers[st.watchingPeerId] : null;
        if (!peer) return;
        const controlling = st.rdpControllingPeerId === peer.id;
        for (const p of paths) {
          try {
            await fileTransferManager.offerNativeFile(
              p,
              peer.id,
              peer.nickname,
              st.settings.nickname,
              { destHint: 'desktop', autoAccept: controlling },
            );
          } catch (err) {
            showToast(err instanceof Error ? err.message : String(err));
          }
        }
        showToast(`${paths.length} dosya gönderiliyor`);
      },
    }).then((fn) => {
      if (mounted) unlisten = fn;
      else fn();
    });
    return () => {
      mounted = false;
      unlisten?.();
    };
  }, [activeRemotePeer, showToast]);

  const handleRdpKeyDown = async (e: React.KeyboardEvent<HTMLDivElement>) => {
    // ESC ALWAYS exits fullscreen cleanly (even when control bar is hidden or RDP is active!)
    if (e.code === 'Escape' && (document.fullscreenElement || pseudoFullscreen)) {
      if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
      }
      setPseudoFullscreen(false);
      setIsFullscreen(false);
      return;
    }
    if (!isControllingActive || !activeRemotePeer) return;
    e.preventDefault();
    if (settings.rdp.auto_clipboard_sync && e.ctrlKey && !e.altKey) {
      if (e.code === 'KeyV') {
        try {
          const txt = await rdpClipboardReadLocal();
          if (txt) {
            await trysteroEngine.sendRdpCtrl({ type: 'clipboard', text: txt }, activeRemotePeer.id);
          }
        } catch {
          // ignore
        }
      } else if (e.code === 'KeyC' || e.code === 'KeyX') {
        window.setTimeout(() => {
          trysteroEngine.sendRdpCtrl({ type: 'clipboard_request' }, activeRemotePeer.id).catch(() => {});
        }, 120);
      }
    }
    heldKeysRef.current.add(e.code);
    trysteroEngine.sendRdpInput({ kind: 'key_down', code: e.code }, activeRemotePeer.id).catch(() => {});
  };

  const handleRdpKeyUp = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.code === 'Escape' && document.fullscreenElement) return;
    if (!isControllingActive || !activeRemotePeer) return;
    e.preventDefault();
    heldKeysRef.current.delete(e.code);
    trysteroEngine.sendRdpInput({ kind: 'key_up', code: e.code }, activeRemotePeer.id).catch(() => {});
  };

  const handleRdpFileDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setRdpFileDragOver(false);
    if (!activeRemotePeer || !e.dataTransfer.files?.length) return;
    for (const f of Array.from(e.dataTransfer.files)) {
      await fileTransferManager.offerBrowserFile(
        f,
        activeRemotePeer.id,
        activeRemotePeer.nickname,
        settings.nickname,
        { destHint: 'desktop', autoAccept: isControllingActive },
      );
    }
    showToast(`${e.dataTransfer.files.length} dosya gönderiliyor`);
  };

  const handleFullscreen = () => {
    const el = stageContainerRef.current;
    if (!el) return;
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
      setPseudoFullscreen(false);
      return;
    }
    if (pseudoFullscreen) {
      setPseudoFullscreen(false);
      setIsFullscreen(false);
      return;
    }
    if (typeof el.requestFullscreen === 'function') {
      el.requestFullscreen().catch(() => {
        // Fallback for iOS Safari where div.requestFullscreen is unsupported
        setPseudoFullscreen(true);
        setIsFullscreen(true);
      });
    } else {
      setPseudoFullscreen(true);
      setIsFullscreen(true);
    }
  };

  const handleStageMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!barHidden) return;
    const rect = stageContainerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const relY = e.clientY - rect.top;
    if (relY <= 18) {
      if (hideRevealTimerRef.current !== null) {
        window.clearTimeout(hideRevealTimerRef.current);
        hideRevealTimerRef.current = null;
      }
      if (!hoverRevealBar) setHoverRevealBar(true);
    } else if (hoverRevealBar && relY > 74) {
      if (hideRevealTimerRef.current === null) {
        hideRevealTimerRef.current = window.setTimeout(() => {
          hideRevealTimerRef.current = null;
          setHoverRevealBar(false);
        }, 280);
      }
    }
  };

  const BUTTON_MASK_MAP: Array<[string, number]> = [
    ['left', 1],
    ['right', 2],
    ['middle', 4],
    ['x1', 8],
    ['x2', 16],
  ];

  const makePointerHandlers = (
    getEl: () => HTMLVideoElement | HTMLCanvasElement | null,
    monitorId?: string,
  ) => ({
    onContextMenu: (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
    },
    onPointerMove: (e: React.PointerEvent) => {
      if (e.pointerType === 'touch') return;
      if (!moveEmitter || !isControllingActive || !activeRemotePeer) return;
      const el = getEl();
      if (!el) return;
      const r = el.getBoundingClientRect();
      const mediaW = el instanceof HTMLVideoElement ? el.videoWidth || 1920 : el.width || 1920;
      const mediaH = el instanceof HTMLVideoElement ? el.videoHeight || 1080 : el.height || 1080;
      const pos = normalizeVideoPointer(e.clientX, e.clientY, {
        rectLeft: r.left,
        rectTop: r.top,
        rectWidth: r.width,
        rectHeight: r.height,
        videoWidth: mediaW,
        videoHeight: mediaH,
      });
      // Self-healing button reconciliation: if browser dropped a pointerup (e.g. edge drag/focus blip),
      // `e.buttons` immediately reveals released buttons and unlocks Host mouse state!
      if (heldMouseButtonsRef.current.size > 0 && typeof e.buttons === 'number') {
        for (const [btnName, bit] of BUTTON_MASK_MAP) {
          if (heldMouseButtonsRef.current.has(btnName) && (e.buttons & bit) === 0) {
            heldMouseButtonsRef.current.delete(btnName);
            trysteroEngine
              .sendRdpInput(
                { kind: 'mouse_up', button: btnName, nx: pos.nx, ny: pos.ny, monitor_id: monitorId },
                activeRemotePeer.id,
              )
              .catch(() => {});
          }
        }
      }
      if (pos.inside || heldMouseButtonsRef.current.size > 0) {
        moveEmitter.emit(pos.nx, pos.ny, monitorId);
      }
    },
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
      if (e.pointerType === 'touch') return;
      if (!isControllingActive || !activeRemotePeer) {
        if (e.button === 2) {
          e.preventDefault();
          e.stopPropagation();
        }
        return;
      }
      stageContainerRef.current?.focus({ preventScroll: true });
      const el = getEl();
      if (!el) return;
      const btn = mapMouseButton(e.button);
      const r = el.getBoundingClientRect();
      const mediaW = el instanceof HTMLVideoElement ? el.videoWidth || 1920 : el.width || 1920;
      const mediaH = el instanceof HTMLVideoElement ? el.videoHeight || 1080 : el.height || 1080;
      const pos = normalizeVideoPointer(e.clientX, e.clientY, {
        rectLeft: r.left,
        rectTop: r.top,
        rectWidth: r.width,
        rectHeight: r.height,
        videoWidth: mediaW,
        videoHeight: mediaH,
      });
      if (btn && pos.inside) {
        e.preventDefault();
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // ignore
        }
        moveEmitter?.flush();
        if (heldMouseButtonsRef.current.has(btn)) {
          // Safety self-heal: release any stale state before pressing again
          trysteroEngine
            .sendRdpInput(
              { kind: 'mouse_up', button: btn, nx: pos.nx, ny: pos.ny, monitor_id: monitorId },
              activeRemotePeer.id,
            )
            .catch(() => {});
        }
        heldMouseButtonsRef.current.add(btn);
        trysteroEngine
          .sendRdpInput(
            { kind: 'mouse_down', button: btn, nx: pos.nx, ny: pos.ny, monitor_id: monitorId },
            activeRemotePeer.id,
          )
          .catch(() => {});
      }
    },
    onPointerUp: (e: React.PointerEvent<HTMLElement>) => {
      if (e.pointerType === 'touch') return;
      if (!isControllingActive || !activeRemotePeer) {
        if (e.button === 2) {
          e.preventDefault();
          e.stopPropagation();
        }
        return;
      }
      try {
        if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // ignore
      }
      const el = getEl();
      if (!el) return;
      const btn = mapMouseButton(e.button);
      const r = el.getBoundingClientRect();
      const mediaW = el instanceof HTMLVideoElement ? el.videoWidth || 1920 : el.width || 1920;
      const mediaH = el instanceof HTMLVideoElement ? el.videoHeight || 1080 : el.height || 1080;
      const pos = normalizeVideoPointer(e.clientX, e.clientY, {
        rectLeft: r.left,
        rectTop: r.top,
        rectWidth: r.width,
        rectHeight: r.height,
        videoWidth: mediaW,
        videoHeight: mediaH,
      });
      // CRITICAL: ALWAYS send mouse_up if this button was pressed — EVEN IF released outside video letterbox!
      if (btn && (pos.inside || heldMouseButtonsRef.current.has(btn))) {
        e.preventDefault();
        heldMouseButtonsRef.current.delete(btn);
        moveEmitter?.flush();
        trysteroEngine
          .sendRdpInput(
            { kind: 'mouse_up', button: btn, nx: pos.nx, ny: pos.ny, monitor_id: monitorId },
            activeRemotePeer.id,
          )
          .catch(() => {});
      }
    },
    onPointerCancel: (e: React.PointerEvent<HTMLElement>) => {
      try {
        if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // ignore
      }
      if (isControllingActive && activeRemotePeer && heldMouseButtonsRef.current.size > 0) {
        releaseAllRemoteInputs(activeRemotePeer.id);
      }
    },
    onLostPointerCapture: () => {
      if (isControllingActive && activeRemotePeer && heldMouseButtonsRef.current.size > 0) {
        releaseAllRemoteInputs(activeRemotePeer.id);
      }
    },
    onWheel: (e: React.WheelEvent) => {
      if (!isControllingActive || !activeRemotePeer) return;
      e.preventDefault();
      trysteroEngine
        .sendRdpInput(
          { kind: 'mouse_wheel', dx: Math.sign(e.deltaX), dy: Math.sign(e.deltaY) },
          activeRemotePeer.id,
        )
        .catch(() => {});
    },
  });

  const triggerClickPulse = () => {
    setClickPulse(true);
    if (clickPulseTimerRef.current !== null) {
      window.clearTimeout(clickPulseTimerRef.current);
    }
    clickPulseTimerRef.current = window.setTimeout(() => {
      clickPulseTimerRef.current = null;
      setClickPulse(false);
    }, 220);
  };

  const getActiveRemoteMonitorId = (): string | undefined => {
    if (zoomedScreenTarget && activeRemotePeer) {
      return activeRemotePeer.screenStreams[zoomedScreenTarget]?.monitorId;
    }
    return remoteWebrtcEntries[0]?.monitorId;
  };

  const sendMobileClick = (button: 'left' | 'right', monitorId?: string) => {
    if (!isControllingActive || !activeRemotePeer) return;
    const cur = mobileViewportRef.current;
    const mid = monitorId ?? getActiveRemoteMonitorId();
    triggerClickPulse();
    trysteroEngine
      .sendRdpInput({ kind: 'mouse_move', nx: cur.cursorNx, ny: cur.cursorNy, monitor_id: mid }, activeRemotePeer.id)
      .catch(() => {});
    trysteroEngine
      .sendRdpInput({ kind: 'mouse_down', button, nx: cur.cursorNx, ny: cur.cursorNy, monitor_id: mid }, activeRemotePeer.id)
      .catch(() => {});
    trysteroEngine
      .sendRdpInput({ kind: 'mouse_up', button, nx: cur.cursorNx, ny: cur.cursorNy, monitor_id: mid }, activeRemotePeer.id)
      .catch(() => {});
  };

  const toggleMobileDragLock = () => {
    if (!isControllingActive || !activeRemotePeer) return;
    const cur = mobileViewportRef.current;
    const mid = getActiveRemoteMonitorId();
    const nextLocked = !cur.dragLocked;
    setMobileViewport((prev) => ({ ...prev, dragLocked: nextLocked }));
    if (nextLocked) {
      heldMouseButtonsRef.current.add('left');
      trysteroEngine
        .sendRdpInput({ kind: 'mouse_down', button: 'left', nx: cur.cursorNx, ny: cur.cursorNy, monitor_id: mid }, activeRemotePeer.id)
        .catch(() => {});
    } else {
      heldMouseButtonsRef.current.delete('left');
      trysteroEngine
        .sendRdpInput({ kind: 'mouse_up', button: 'left', nx: cur.cursorNx, ny: cur.cursorNy, monitor_id: mid }, activeRemotePeer.id)
        .catch(() => {});
    }
  };

  const adjustMobileZoom = (delta: number | 'reset' | 'toggle') => {
    setTouchModeEngaged(true);
    setMobileViewport((prev) => {
      let nextZoom = prev.zoom;
      if (delta === 'reset') nextZoom = 1.0;
      else if (delta === 'toggle') nextZoom = prev.zoom >= MOBILE_ZOOMED_THRESHOLD ? 1.0 : 2.2;
      else nextZoom = clampMobileZoom(prev.zoom + delta);
      return { ...prev, zoom: nextZoom };
    });
  };

  const handleMobileSoftKeyboardChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value;
    setMobileKbdValue('');
    if (!val || !isControllingActive || !activeRemotePeer) return;
    const pid = activeRemotePeer.id;
    for (const ch of val) {
      const mapped = mapMobileCharToRdpKey(ch);
      if (mapped.kind === 'keys') {
        if (mapped.shift) {
          await trysteroEngine.sendRdpInput({ kind: 'key_down', code: 'ShiftLeft' }, pid).catch(() => {});
        }
        for (const code of mapped.codes) {
          await trysteroEngine.sendRdpInput({ kind: 'key_down', code }, pid).catch(() => {});
          await trysteroEngine.sendRdpInput({ kind: 'key_up', code }, pid).catch(() => {});
        }
        if (mapped.shift) {
          await trysteroEngine.sendRdpInput({ kind: 'key_up', code: 'ShiftLeft' }, pid).catch(() => {});
        }
      } else {
        await trysteroEngine.sendRdpCtrl({ type: 'clipboard', text: mapped.text }, pid).catch(() => {});
        await trysteroEngine.sendRdpInput({ kind: 'key_down', code: 'ControlLeft' }, pid).catch(() => {});
        await trysteroEngine.sendRdpInput({ kind: 'key_down', code: 'KeyV' }, pid).catch(() => {});
        await trysteroEngine.sendRdpInput({ kind: 'key_up', code: 'KeyV' }, pid).catch(() => {});
        await trysteroEngine.sendRdpInput({ kind: 'key_up', code: 'ControlLeft' }, pid).catch(() => {});
      }
    }
  };

  const handleMobileSoftKeyboardKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!isControllingActive || !activeRemotePeer) return;
    const specialMap: Record<string, string> = {
      Backspace: 'Backspace',
      Enter: 'Enter',
      Tab: 'Tab',
      Escape: 'Escape',
      ArrowUp: 'ArrowUp',
      ArrowDown: 'ArrowDown',
      ArrowLeft: 'ArrowLeft',
      ArrowRight: 'ArrowRight',
    };
    const code = specialMap[e.key];
    if (code) {
      e.preventDefault();
      trysteroEngine.sendRdpInput({ kind: 'key_down', code }, activeRemotePeer.id).catch(() => {});
      trysteroEngine.sendRdpInput({ kind: 'key_up', code }, activeRemotePeer.id).catch(() => {});
    }
  };

  const makeTouchHandlers = (
    getContainer: () => HTMLElement | null,
    getMediaDims: () => { w: number; h: number },
    monitorId?: string,
  ) => {
    const clearLongPress = () => {
      if (touchGestureRef.current?.longPressTimer != null) {
        window.clearTimeout(touchGestureRef.current.longPressTimer);
        touchGestureRef.current.longPressTimer = null;
      }
    };

    return {
      onTouchStart: (e: React.TouchEvent) => {
        if (!activeRemotePeer) return;
        setTouchModeEngaged(true);
        const touches = e.touches;
        if (touches.length === 1) {
          const t0 = touches[0];
          clearLongPress();
          const timer =
            isControllingActive && !mobileViewportRef.current.dragLocked
              ? window.setTimeout(() => {
                  const g = touchGestureRef.current;
                  if (!g || !g.active || g.wasMultiTouch || g.movedDist >= 10) return;
                  g.longPressDragging = true;
                  const cur = mobileViewportRef.current;
                  heldMouseButtonsRef.current.add('left');
                  setMobileViewport((prev) => ({ ...prev, dragLocked: true }));
                  trysteroEngine
                    .sendRdpInput(
                      { kind: 'mouse_down', button: 'left', nx: cur.cursorNx, ny: cur.cursorNy, monitor_id: monitorId },
                      activeRemotePeer.id,
                    )
                    .catch(() => {});
                }, 460)
              : null;

          touchGestureRef.current = {
            active: true,
            fingerCount: 1,
            wasMultiTouch: false,
            startTime: Date.now(),
            lastX: t0.clientX,
            lastY: t0.clientY,
            movedDist: 0,
            startPinchDist: 0,
            startZoom: mobileViewportRef.current.zoom,
            maxPinchDelta: 0,
            lastMidY: t0.clientY,
            scrollAccumY: 0,
            longPressTimer: timer,
            longPressDragging: false,
            monitorId,
          };
        } else if (touches.length === 2) {
          clearLongPress();
          const t0 = touches[0];
          const t1 = touches[1];
          const dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
          const midY = (t0.clientY + t1.clientY) / 2;
          touchGestureRef.current = {
            active: true,
            fingerCount: 2,
            wasMultiTouch: true,
            startTime: Date.now(),
            lastX: (t0.clientX + t1.clientX) / 2,
            lastY: midY,
            movedDist: 0,
            startPinchDist: Math.max(10, dist),
            startZoom: mobileViewportRef.current.zoom,
            maxPinchDelta: 0,
            lastMidY: midY,
            scrollAccumY: 0,
            longPressTimer: null,
            longPressDragging: false,
            monitorId,
          };
        }
      },
      onTouchMove: (e: React.TouchEvent) => {
        const g = touchGestureRef.current;
        if (!g || !g.active || !activeRemotePeer) return;
        const touches = e.touches;
        const container = getContainer();
        const rect = container?.getBoundingClientRect();
        const media = getMediaDims();

        if (touches.length === 1 && !g.wasMultiTouch) {
          const t0 = touches[0];
          const dx = t0.clientX - g.lastX;
          const dy = t0.clientY - g.lastY;
          g.lastX = t0.clientX;
          g.lastY = t0.clientY;
          g.movedDist += Math.hypot(dx, dy);
          if (g.movedDist > 8) clearLongPress();

          const nextState = applyMobilePanDelta(mobileViewportRef.current, dx, dy, {
            containerWidth: rect?.width || window.innerWidth || 390,
            containerHeight: rect?.height || window.innerHeight || 600,
            videoWidth: media.w,
            videoHeight: media.h,
          });
          mobileViewportRef.current = nextState;
          setMobileViewport(nextState);
          if (isControllingActive && moveEmitter) {
            moveEmitter.emit(nextState.cursorNx, nextState.cursorNy, monitorId);
          }
        } else if (touches.length === 2) {
          const t0 = touches[0];
          const t1 = touches[1];
          const dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
          const midY = (t0.clientY + t1.clientY) / 2;
          const midX = (t0.clientX + t1.clientX) / 2;
          const pinchRatio = dist / Math.max(10, g.startPinchDist);
          g.maxPinchDelta = Math.max(g.maxPinchDelta, Math.abs(pinchRatio - 1));
          g.movedDist += Math.hypot(midX - g.lastX, midY - g.lastY);
          g.lastX = midX;

          if (g.maxPinchDelta > 0.06) {
            const nextState = applyMobilePinchZoom(mobileViewportRef.current, g.startZoom, pinchRatio);
            mobileViewportRef.current = nextState;
            setMobileViewport(nextState);
          } else if (isControllingActive) {
            // 2-finger parallel vertical swipe -> smooth remote mouse wheel scroll
            g.scrollAccumY += midY - g.lastMidY;
            if (Math.abs(g.scrollAccumY) >= 18) {
              const dyWheel = g.scrollAccumY > 0 ? -1 : 1;
              g.scrollAccumY = 0;
              trysteroEngine
                .sendRdpInput({ kind: 'mouse_wheel', dx: 0, dy: dyWheel }, activeRemotePeer.id)
                .catch(() => {});
            }
          }
          g.lastMidY = midY;
        }
      },
      onTouchEnd: (e: React.TouchEvent) => {
        const g = touchGestureRef.current;
        if (!g || !g.active) return;
        clearLongPress();

        if (e.touches.length === 0) {
          const elapsed = Date.now() - g.startTime;
          if (g.longPressDragging && activeRemotePeer) {
            const cur = mobileViewportRef.current;
            heldMouseButtonsRef.current.delete('left');
            setMobileViewport((prev) => ({ ...prev, dragLocked: false }));
            trysteroEngine
              .sendRdpInput(
                { kind: 'mouse_up', button: 'left', nx: cur.cursorNx, ny: cur.cursorNy, monitor_id: g.monitorId },
                activeRemotePeer.id,
              )
              .catch(() => {});
          } else if (!g.wasMultiTouch && g.movedDist < 12 && elapsed < 280) {
            // Short 1-finger tap -> left-click at centered/virtual cursor!
            sendMobileClick('left', g.monitorId);
          } else if (g.wasMultiTouch && g.fingerCount === 2 && g.movedDist < 18 && g.maxPinchDelta < 0.09 && elapsed < 300) {
            // Short 2-finger tap -> right-click at centered/virtual cursor!
            sendMobileClick('right', g.monitorId);
          }
          touchGestureRef.current = null;
        }
      },
      onTouchCancel: () => {
        clearLongPress();
        if (touchGestureRef.current?.longPressDragging && activeRemotePeer) {
          releaseAllRemoteInputs(activeRemotePeer.id);
          setMobileViewport((prev) => ({ ...prev, dragLocked: false }));
        }
        touchGestureRef.current = null;
      },
    };
  };

  const activeWebrtcList = activeRemotePeer
    ? remoteWebrtcEntries.map((r, idx) => ({
        key: r.streamKey,
        label: r.label,
        stream: r.stream,
        canvasPlayerKey: r.canvasPlayerKey,
        streamIdx: r.streamIdx ?? idx,
        monitorId: r.monitorId,
        isLocal: false,
      }))
    : localScreens.map((l, idx) => ({
        key: l.key,
        label: l.label,
        stream: l.stream,
        canvasPlayerKey: l.canvasPlayerKey,
        streamIdx: l.streamIdx ?? idx,
        monitorId: l.monitorId,
        isLocal: true,
      }));

  const zoomedWebrtcItem = zoomedScreenTarget
    ? activeWebrtcList.find((x) => x.key === zoomedScreenTarget) ?? null
    : null;

  const showingVfrPausedCard = Boolean(
    sharingScreen && !activeRemotePeer && !broadcasterPreviewEnabled,
  );
  const hasStageContent = activeWebrtcList.length > 0 && !showingVfrPausedCard;
  // Auto-hide Win32 D3D11 child HWND whenever any modal, overlay, drag-drop, or other tab is active!
  const nativeSurfaceVisible = Boolean(
    isTauriEnv() &&
      nativePlayerActive &&
      hasStageContent &&
      activeTab === 'stage' &&
      !showSettings &&
      !showSourcePicker &&
      !totpRemoteModal &&
      !incomingRdpRequest &&
      !incomingScreenRequest &&
      !rdpFileDragOver,
  );
  useEffect(() => {
    if (isTauriEnv() && nativePlayerActive && !nativeSurfaceVisible) {
      void rdpNativeHideAll().catch(() => {});
    }
  }, [nativePlayerActive, nativeSurfaceVisible]);
  const realActiveCodecLabel = networkStats.activeVideoCodec
    ? `${networkStats.activeVideoCodec}${
        networkStats.gpuAccelerated
          ? ' · GPU'
          : networkStats.activeVideoCodec === 'H265'
            ? ' · SIMD'
            : ''
      }`
    : activeRemotePeer
      ? pick('Connecting...', 'Bağlanıyor...')
      : pick('Auto', 'Otomatik');

  const showTopScreenSwitcher = activeWebrtcList.length > 1;
  const controlBarDockedTop = isFullscreen || (barHidden && hoverRevealBar);
  const controlBarVisible = hasStageContent && (!barHidden || hoverRevealBar);
  const isMobileZoomed = mobileViewport.zoom >= MOBILE_ZOOMED_THRESHOLD;
  const showMobileDock = Boolean(activeRemotePeer && hasStageContent && (isCompactViewport || touchModeEngaged || isMobileZoomed));

  const renderScreenSwitcher = (compact = false) =>
    showTopScreenSwitcher ? (
      <div
        data-testid={compact ? 'fullscreen-monitor-switcher' : 'top-monitor-switcher'}
        className="hypo-segmented"
      >
        <button
          type="button"
          onClick={() => setZoomedScreenTarget(null)}
          aria-label={t('stage.allScreens')}
          title={t('stage.allScreens')}
          className={`hypo-segmented__btn flex items-center gap-1 ${!zoomedScreenTarget ? 'is-active' : ''}`}
        >
          <LayoutGrid className="w-3.5 h-3.5" />
          {!compact && <span className="hidden xl:inline">{t('stage.allScreens')}</span>}
        </button>
        {activeWebrtcList.map((item, idx) => {
          const active = zoomedScreenTarget === item.key;
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => setZoomedScreenTarget(item.key)}
              title={item.label}
              className={`hypo-segmented__btn ${active ? 'is-active' : ''}`}
            >
              {compact || isCompactViewport ? `${idx + 1}` : t('stage.screenN', { n: idx + 1 })}
            </button>
          );
        })}
      </div>
    ) : null;

  return (
    <div className="h-full flex flex-col gap-1 sm:gap-2 md:gap-3 p-1 sm:p-2 md:p-4 overflow-hidden bg-[#101016]">
      {/* Minimalist Top Bar: ultra-compact single row on mobile phones, full 3-zone bar on desktop */}
      <div className="relative flex flex-wrap items-center justify-between gap-1.5 sm:gap-2 px-2.5 sm:px-3.5 py-1.5 sm:py-2.5 rounded-xl bg-[#1d1d28] border border-white/[0.075]">
        {hideShareControlsForViewer ? (
          <>
            <div className="flex items-center gap-1.5 sm:gap-2 min-w-0">
              <Eye className="w-3.5 h-3.5 sm:w-4 sm:h-4 text-[var(--accent)] shrink-0" />
              <span className="text-xs font-bold text-[#f6f5fc] truncate max-w-[110px] sm:max-w-[180px]">
                {activeRemotePeer ? activeRemotePeer.nickname : t('stage.viewerMode')}
              </span>
              {activeRemotePeer && (
                <span
                  data-testid="viewer-active-codec"
                  className="hidden md:flex px-2 py-0.5 rounded-md bg-[#101016] border border-white/10 text-[11px] font-mono items-center gap-1 shrink-0"
                  title={pick('Active live video codec', 'Yayında şu an aktif olan gerçek video codec')}
                >
                  <Cpu
                    className={`w-3 h-3 ${
                      networkStats.gpuAccelerated ? 'text-[#4ad9a0]' : 'text-[var(--accent)]'
                    }`}
                  />
                  <span className="text-[#f6f5fc] font-semibold">{realActiveCodecLabel}</span>
                </span>
              )}
            </div>

            {/* Centered Multi-Monitor Switcher */}
            <div className="flex items-center justify-center">{renderScreenSwitcher(false)}</div>

            <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
              {/* Desktop inline quality/codec controls */}
              <div className="hidden md:flex items-center gap-1.5">
                {activeRemotePeer && (
                  <>
                    <button
                      type="button"
                      data-testid="viewer-gaming-mode-toggle"
                      onClick={() => {
                        const isGamingNow = viewerPreferredQualityPreset === 'gaming';
                        void setViewerQualityPreset(isGamingNow ? 'best_motion' : 'gaming');
                      }}
                      className={`px-2.5 py-1.5 rounded-lg border text-[11px] font-bold flex items-center gap-1 cursor-pointer transition ${
                        viewerPreferredQualityPreset === 'gaming'
                          ? 'bg-[var(--purple-dim)] border-[var(--accent-border)] text-[var(--hypo-accent-text)] shadow-[0_0_12px_rgba(149,108,250,0.3)]'
                          : 'bg-[#282835] border-white/[0.08] text-[#c2c1d1] hover:bg-[#313142] hover:text-[#f6f5fc]'
                      }`}
                      title={pick(
                        'Gaming Mode: 8-12 Mbps high bandwidth, ultra-low latency locked 60 FPS',
                        'Oyun Modu: 8-12 Mbps yüksek bant genişliği, minimum gecikme ve 60 FPS kilitli hareket kalitesi',
                      )}
                    >
                      <Gamepad2 className="w-3.5 h-3.5" />
                      <span>{t('stage.gamingMode')}</span>
                    </button>

                    <select
                      data-testid="viewer-quality-preset-select"
                      aria-label={pick('Viewer Quality Profile', 'İzleyici Yayın Kalite Profili')}
                      value={viewerPreferredQualityPreset || 'smooth'}
                      onChange={(e) =>
                        void setViewerQualityPreset(e.target.value as ScreenQualityPreset)
                      }
                      className="hypo-select h-8 text-xs text-[#4ad9a0] font-semibold max-w-[205px]"
                    >
                      {Object.values(SCREEN_QUALITY_PRESETS).map((p) => (
                        <option key={p.id} value={p.id}>
                          {getLocalizedQualityLabel(p.id, lang)}
                        </option>
                      ))}
                    </select>
                  </>
                )}

                <select
                  aria-label={pick('Viewer Video Codec', 'İzleyici Video Codec Seçimi')}
                  value={viewerPreferredCodec}
                  onChange={(e) => setViewerCodec(e.target.value as PreferredVideoCodec)}
                  className="hypo-select h-8 text-xs text-[var(--hypo-accent-text)] font-semibold"
                >
                  {viewerCodecOptions.map((c) => (
                    <option key={c.id} value={c.id} disabled={!c.supported}>
                      {c.supported ? c.label : `${c.label} (${pick('Unsupported', 'Desteklenmiyor')})`}
                    </option>
                  ))}
                </select>
              </div>

              {/* Mobile compact options button (hides codec/quality clutter so screen stays maximally clear!) */}
              {activeRemotePeer && (
                <button
                  type="button"
                  data-testid="mobile-stage-options-btn"
                  onClick={() => setMobileOptionsOpen((o) => !o)}
                  className={`md:hidden p-1.5 rounded-lg border text-xs cursor-pointer transition ${
                    mobileOptionsOpen
                      ? 'bg-[var(--purple-dim)] border-[var(--accent-border)] text-[var(--hypo-accent-text)]'
                      : 'bg-[#282835] border-white/[0.08] text-[#c2c1d1]'
                  }`}
                  title={t('stage.mobileOptions')}
                  aria-label={t('stage.mobileOptions')}
                >
                  <SlidersHorizontal className="w-3.5 h-3.5" />
                </button>
              )}

              {activeRemotePeer && (
                <button
                  type="button"
                  onClick={() => stopWatchingPeer()}
                  className="hypo-btn hypo-btn--sm hypo-btn--danger"
                >
                  <EyeOff className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">{t('stage.close')}</span>
                </button>
              )}
            </div>

            {/* Collapsible Mobile Quality/Codec/Audio Popover */}
            {mobileOptionsOpen && activeRemotePeer && (
              <div
                data-testid="mobile-stage-options-popover"
                className="hypo-rise md:hidden absolute right-2 top-full mt-1.5 z-40 w-[min(16rem,calc(100vw-16px))] p-3 rounded-xl bg-[#16161f]/98 border border-[var(--accent-border)] shadow-[0_16px_48px_rgba(0,0,0,0.65)] space-y-2.5 text-xs backdrop-blur-md"
              >
                <div className="flex items-center justify-between text-[11px] text-[#9d9cb0] font-semibold">
                  <span>{t('stage.mobileOptions')}</span>
                  <span className="font-mono text-[var(--accent)]">{realActiveCodecLabel}</span>
                </div>
                <select
                  value={viewerPreferredQualityPreset || 'smooth'}
                  onChange={(e) => void setViewerQualityPreset(e.target.value as ScreenQualityPreset)}
                  className="hypo-select w-full h-9 text-xs text-[#4ad9a0] font-semibold"
                >
                  {Object.values(SCREEN_QUALITY_PRESETS).map((p) => (
                    <option key={p.id} value={p.id}>
                      {getLocalizedQualityLabel(p.id, lang)}
                    </option>
                  ))}
                </select>
                <select
                  value={viewerPreferredCodec}
                  onChange={(e) => setViewerCodec(e.target.value as PreferredVideoCodec)}
                  className="hypo-select w-full h-9 text-xs text-[var(--hypo-accent-text)] font-semibold"
                >
                  {viewerCodecOptions.map((c) => (
                    <option key={c.id} value={c.id} disabled={!c.supported}>
                      {c.label}
                    </option>
                  ))}
                </select>
                <div className="flex items-center gap-2 pt-1.5 border-t border-white/[0.08]">
                  <button
                    type="button"
                    onClick={() => toggleScreenAudioMute()}
                    className="hypo-icon-btn w-7 h-7 !bg-[#282835] !text-[var(--accent)]"
                  >
                    {screenAudioMuted || screenAudioVolume === 0 ? (
                      <VolumeX className="w-3.5 h-3.5 text-[#ff6d85]" />
                    ) : (
                      <Volume2 className="w-3.5 h-3.5" />
                    )}
                  </button>
                  <input
                    type="range"
                    min={0}
                    max={2}
                    step={0.05}
                    value={screenAudioMuted ? 0 : screenAudioVolume}
                    onChange={(e) => setScreenAudioVolume(parseFloat(e.target.value))}
                    className="flex-1 accent-[#956cfa]"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      setMobileOptionsOpen(false);
                      handleFullscreen();
                    }}
                    className="hypo-icon-btn w-7 h-7 !bg-[#282835] !text-[#f6f5fc]"
                    title={t('stage.fullscreen')}
                  >
                    <Maximize className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            )}
          </>
        ) : (
          <>
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="flex items-center gap-1.5 text-xs font-bold text-[#f6f5fc]">
                {sharingScreen ? (
                  <>
                    <span className="w-2 h-2 rounded-full bg-[#ff6d85]" />
                    <span>{t('stage.broadcasting')}</span>
                    <span className="text-[11px] font-normal text-[#9d9cb0]">
                      ({t('stage.viewers', { count: streamViewers.length })})
                    </span>
                  </>
                ) : (
                  <>
                    <Monitor className="w-4 h-4 text-[var(--accent)]" />
                    <span>{t('stage.title')}</span>
                  </>
                )}
              </div>

              {sharingScreen && (
                <span
                  data-testid="broadcaster-active-quality-badge"
                  className={`px-2 py-0.5 rounded-md border text-[10px] font-semibold flex items-center gap-1 ${
                    broadcasterActiveQualityPreset === 'gaming'
                      ? 'bg-[var(--purple-dim)] border-[var(--accent-border)] text-[var(--hypo-accent-text)]'
                      : 'bg-[#101016] border-white/10 text-[#c2c1d1]'
                  }`}
                >
                  {broadcasterActiveQualityPreset === 'gaming' && <Gamepad2 className="w-3 h-3" />}
                  <span>{getLocalizedQualityLabel(broadcasterActiveQualityPreset, lang)}</span>
                </span>
              )}

              {!sharingScreen && isDesktopApp && (
                <label className="flex items-center gap-1.5 text-xs text-[#c2c1d1] cursor-pointer select-none px-2.5 py-1 rounded-lg bg-[#101016] border border-white/[0.08]">
                  <input
                    type="checkbox"
                    checked={includeAudio}
                    onChange={(e) => setIncludeAudio(e.target.checked)}
                    className="accent-[#956cfa]"
                  />
                  <Volume2 className="w-3.5 h-3.5 text-[var(--accent)]" />
                  {t('stage.audio')}
                </label>
              )}
            </div>

            <div className="flex items-center justify-center">{renderScreenSwitcher(false)}</div>

            <div className="flex items-center gap-2 shrink-0">
              {!isDesktopApp && !sharingScreen ? (
                <a
                  href={HYPO_RELEASES_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="hypo-btn hypo-btn--sm hypo-btn--outline"
                >
                  <Download className="w-3.5 h-3.5" />
                  {t('title.downloadWindows')}
                </a>
              ) : !sharingScreen ? (
                <>
                  <button
                    type="button"
                    disabled={!connected}
                    onClick={() => switchScreenSource({ kind: 'all' }, includeAudio)}
                    className="hypo-btn hypo-btn--sm hypo-btn--outline"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    {t('stage.shareAll', { count: monitors.length })}
                  </button>

                  <button
                    type="button"
                    disabled={!connected}
                    onClick={() => setShowSourcePicker(true)}
                    className="hypo-btn hypo-btn--sm hypo-btn--primary"
                  >
                    <AppWindow className="w-3.5 h-3.5" />
                    {t('stage.pickSource')}
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    data-testid="toggle-broadcaster-preview"
                    onClick={() => toggleBroadcasterPreview()}
                    className={`hypo-btn hypo-btn--sm ${
                      broadcasterPreviewEnabled ? 'hypo-btn--outline' : ''
                    }`}
                  >
                    {broadcasterPreviewEnabled ? (
                      <>
                        <EyeOff className="w-3.5 h-3.5" />
                        {t('stage.hidePreview')}
                      </>
                    ) : (
                      <>
                        <Eye className="w-3.5 h-3.5" />
                        {t('stage.showPreview')}
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={() => setShowSourcePicker(true)}
                    className="hypo-btn hypo-btn--sm hypo-btn--outline"
                  >
                    <ArrowLeftRight className="w-3.5 h-3.5" />
                    {t('stage.switchSource')}
                  </button>

                  <button
                    type="button"
                    onClick={() => stopAllScreenShares()}
                    className="hypo-btn hypo-btn--sm hypo-btn--danger"
                  >
                    <MonitorOff className="w-3.5 h-3.5" />
                    {t('stage.stop')}
                  </button>
                </>
              )}
            </div>
          </>
        )}
      </div>

      {/* Viewer Watch-Approval Cards */}
      {pendingApprovalPeers.length > 0 && (
        <div className="space-y-1.5">
          {pendingApprovalPeers.map((peer) => (
            <div
              key={peer.id}
              className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl bg-[var(--purple-dim)] border border-[var(--accent-border)]"
            >
              <div className="flex items-center gap-2.5 text-xs font-bold text-[#f6f5fc]">
                <Eye className="w-4 h-4 text-[var(--accent)]" />
                {t('stage.sharingNotice', { name: peer.nickname })}
                {peer.screenCount > 1 ? ` (${peer.screenCount})` : ''}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => approveWatchPeer(peer.id)}
                  className="hypo-btn hypo-btn--sm hypo-btn--primary"
                >
                  <Check className="w-3.5 h-3.5" /> {t('stage.watchApprove')}
                </button>
                <button
                  type="button"
                  onClick={() => declineWatchPeer(peer.id)}
                  className="hypo-btn hypo-btn--sm"
                >
                  {t('stage.watchDecline')}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Host Active RDP Safety Banner (with Live UIPI Admin Warning & 1-Click Elevation!) */}
      {rdpHostGuard.active && (
        <div
          className={`flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 rounded-xl border text-xs ${
            rdpHostGuard.uipi_blocked
              ? 'bg-[#f9be5f]/15 border-[#f9be5f]/50 text-[#fde68a]'
              : 'bg-[#ff5775]/15 border-[#ff6d85]/45 text-[#ffccd5]'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            <ShieldAlert
              className={`w-4 h-4 shrink-0 ${
                rdpHostGuard.uipi_blocked ? 'text-[#f9be5f]' : 'text-[#ff6d85]'
              }`}
            />
            <span className="truncate">
              <strong>{rdpHostGuard.controller_name}</strong>{' '}
              {pick('RDP active · Kill-switch:', 'RDP bağlı · Acil kesme:')}{' '}
              <kbd className="hypo-kbd ml-1">Ctrl + Alt + Esc</kbd>
              {rdpHostGuard.uipi_blocked && (
                <span className="ml-2 text-[#f9be5f] font-semibold">
                  · {pick('Admin window blocked', 'Yönetici penceresi engellendi')} ({rdpHostGuard.uipi_window_title || 'Admin'})
                </span>
              )}
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {rdpHostGuard.host_is_admin === false && isTauriEnv() && (
              <button
                type="button"
                data-testid="rdp-host-elevate-btn"
                onClick={() => void relaunchAsAdminForVnic()}
                className="hypo-btn hypo-btn--sm !bg-[#f9be5f]/20 !border-[#f9be5f]/50 !text-[#fde68a]"
                title={pick(
                  'Restart HYPO as Administrator to control elevated windows (RDP auto-resumes)',
                  "Yönetici (Administrator) pencerelerine de tıklayabilmek için HYPO'yu Yönetici olarak yeniden başlat",
                )}
              >
                {pick('Restart as Admin', 'Yönetici Olarak Başlat')}
              </button>
            )}
            <button
              type="button"
              onClick={() => revokeRdpControl(pick('Disconnected', 'Kesildi'))}
              className="hypo-btn hypo-btn--sm hypo-btn--danger"
            >
              {t('title.rdpStop')}
            </button>
          </div>
        </div>
      )}

      {/* Viewer Live UIPI Admin Window Warning Banner */}
      {isControllingActive && rdpRemoteUipiBlocked && (
        <div
          data-testid="rdp-viewer-uipi-banner"
          className="flex items-center justify-between gap-2 px-3 py-1.5 sm:px-3.5 sm:py-2 rounded-xl bg-[#f9be5f]/15 border border-[#f9be5f]/50 text-[#fde68a] text-[11px] sm:text-xs"
        >
          <div className="flex items-center gap-2 min-w-0">
            <ShieldAlert className="w-4 h-4 text-[#f9be5f] shrink-0" />
            <span className="leading-snug">
              {pick(
                <>
                  An <strong>Administrator</strong> window is focused on Host
                  {rdpRemoteUipiWindowTitle ? ` (${rdpRemoteUipiWindowTitle})` : ''} — Windows UIPI blocks input. Click a normal window or click <strong>Restart as Admin</strong> on Host.
                </>,
                <>
                  Host’ta <strong>Yönetici ([Administrator])</strong> penceresi açık
                  {rdpRemoteUipiWindowTitle ? ` (${rdpRemoteUipiWindowTitle})` : ''} — Windows güvenlik (UIPI) nedeniyle bu pencerede tıklama/klavye engelleniyor. Normal pencereye tıklayın veya Host’ta HYPO’yu <strong>Yönetici Olarak Başlatın</strong>.
                </>,
              )}
            </span>
          </div>
        </div>
      )}

      {/* Main Video Stage */}
      <div
        ref={stageContainerRef}
        data-testid="rdp-stage-container"
        tabIndex={0}
        onMouseMove={handleStageMouseMove}
        onContextMenu={(e) => e.preventDefault()}
        onKeyDown={handleRdpKeyDown}
        onKeyUp={handleRdpKeyUp}
        onBlur={() => {
          if (isControllingActive && activeRemotePeerId) {
            releaseAllRemoteInputs(activeRemotePeerId);
          }
        }}
        onDragOver={(e) => {
          if (activeRemotePeer && e.dataTransfer.types.includes('Files')) {
            e.preventDefault();
            setRdpFileDragOver(true);
          }
        }}
        onDragLeave={() => setRdpFileDragOver(false)}
        onDrop={handleRdpFileDrop}
        className={`relative flex-1 min-h-0 rounded-2xl bg-[#0a0a10] border overflow-hidden flex flex-col items-center justify-center outline-none ${
          pseudoFullscreen ? 'hypo-stage-pseudo-fs' : ''
        } ${
          rdpFileDragOver
            ? 'border-[var(--accent)] ring-2 ring-[var(--accent)]/40'
            : isControllingActive
              ? 'border-[var(--accent)] shadow-[0_0_24px_rgba(150,115,255,0.18)]'
              : 'border-white/[0.08]'
        }`}
      >
        {rdpFileDragOver && activeRemotePeer && (
          <div className="absolute inset-0 z-30 bg-[#191529]/85 backdrop-blur-sm flex flex-col items-center justify-center gap-2 pointer-events-none">
            <FileUp className="w-10 h-10 text-[var(--accent)]" />
            <div className="text-sm font-bold text-[#f6f5fc]">{activeRemotePeer.nickname} · Bırak</div>
          </div>
        )}

        {/* Invisible Top-Edge Hotzone: reveals hidden control bar when mouse reaches top edge */}
        {hasStageContent && barHidden && !hoverRevealBar && (
          <div
            data-testid="stage-top-hover-zone"
            onMouseEnter={() => setHoverRevealBar(true)}
            className={
              nativePlayerActive
                ? 'w-full h-3 shrink-0 order-first z-30 flex justify-center items-start bg-[#0a0a10]'
                : 'absolute top-0 left-0 right-0 h-3 z-30 flex justify-center items-start'
            }
          >
            <div className="w-24 h-1 rounded-b-full bg-[var(--accent)]/50" />
          </div>
        )}

        {sharingScreen && !activeRemotePeer && !broadcasterPreviewEnabled ? (
          <div
            data-testid="broadcaster-vfr-paused-card"
            className="text-center space-y-3 max-w-md px-6 py-6 rounded-2xl bg-[#16161f] border border-[var(--accent-border)] shadow-xl"
          >
            <div className="w-12 h-12 mx-auto rounded-2xl bg-[#4ad9a0]/15 border border-[#4ad9a0]/35 flex items-center justify-center">
              <Cpu className="w-6 h-6 text-[#4ad9a0]" />
            </div>
            <div className="text-sm font-bold text-[#f6f5fc]">
              {t('stage.vfrTitle')}
            </div>
            <div className="text-xs text-[#c2c1d1] leading-relaxed">
              {gpuCodecProbe.h264_hw || gpuCodecProbe.h265_hw
                ? `${pick('Hardware GPU Encoding', 'Donanımsal GPU Kodlama')} (${gpuCodecProbe.gpu_adapter_name || 'GPU MFT'})`
                : pick('Auto Best Codec', 'Otomatik En İyi Codec')}
              {' · '}
              {localScreens.map((s) => s.label).join(', ')}
            </div>
            <div className="text-[11px] text-[#9d9cb0]">{t('stage.vfrDesc')}</div>
            <button
              type="button"
              onClick={() => toggleBroadcasterPreview()}
              className="hypo-btn hypo-btn--sm hypo-btn--outline"
            >
              <Eye className="w-3.5 h-3.5" />
              {t('stage.showPreview')}
            </button>
          </div>
        ) : rdpHostReconnectingName && !activeRemotePeer ? (
          <div
            data-testid="rdp-host-reconnecting-banner"
            className="text-center space-y-3 max-w-md px-6 py-6 rounded-2xl bg-[#16161f] border border-[#f9be5f]/45 shadow-xl"
          >
            <div className="w-12 h-12 mx-auto rounded-2xl bg-[#f9be5f]/15 border border-[#f9be5f]/40 flex items-center justify-center">
              <RefreshCw className="w-6 h-6 text-[#f9be5f] animate-spin" />
            </div>
            <div className="text-sm font-bold text-[#f6f5fc]">
              {t('stage.elevatingTitle', { name: rdpHostReconnectingName })}
            </div>
            <div className="text-xs text-[#c2c1d1] leading-relaxed">
              {t('stage.elevatingDesc')}
            </div>
          </div>
        ) : zoomedWebrtcItem ? (
          zoomedWebrtcItem.canvasPlayerKey ? (
            <div className="w-full flex-1 min-h-0 flex">
              <LowLatencyCanvasTile
                label={zoomedWebrtcItem.label}
                playerKey={zoomedWebrtcItem.canvasPlayerKey}
                streamIdx={zoomedWebrtcItem.streamIdx}
                useNativeSurface={nativePlayerActive}
                nativeVisible={nativeSurfaceVisible}
                udpDirect={udpDirectActive}
                monitorId={zoomedWebrtcItem.monitorId}
                hideLocalCursor={!zoomedWebrtcItem.isLocal && isControllingActive}
                hideLabelOverlay={isCompactViewport && !zoomedWebrtcItem.isLocal}
                mobileViewport={!zoomedWebrtcItem.isLocal ? mobileViewport : undefined}
                showTouchReticle={
                  !zoomedWebrtcItem.isLocal &&
                  (isMobileZoomed || (touchModeEngaged && isControllingActive))
                }
                clickPulse={clickPulse}
                makeTouchHandlers={!zoomedWebrtcItem.isLocal ? makeTouchHandlers : undefined}
                onNativeVisible={(sIdx) => {
                  if (zoomedWebrtcItem.isLocal) {
                    void rdpGpuForceKeyframe(sIdx).catch(() => {});
                  } else if (activeRemotePeer) {
                    void trysteroEngine
                      .sendRdpCtrl({ type: 'llv_keyframe_req', streamIdx: sIdx }, activeRemotePeer.id)
                      .catch(() => {});
                  }
                }}
                makePointerHandlers={makePointerHandlers}
              />
            </div>
          ) : zoomedWebrtcItem.stream ? (
            <WebrtcScreenTile
              label={zoomedWebrtcItem.label}
              stream={zoomedWebrtcItem.stream}
              monitorId={zoomedWebrtcItem.monitorId}
              hideLocalCursor={!zoomedWebrtcItem.isLocal && isControllingActive}
              hideLabelOverlay={isCompactViewport && !zoomedWebrtcItem.isLocal}
              mobileViewport={!zoomedWebrtcItem.isLocal ? mobileViewport : undefined}
              showTouchReticle={
                !zoomedWebrtcItem.isLocal &&
                (isMobileZoomed || (touchModeEngaged && isControllingActive))
              }
              clickPulse={clickPulse}
              makeTouchHandlers={!zoomedWebrtcItem.isLocal ? makeTouchHandlers : undefined}
              makePointerHandlers={makePointerHandlers}
            />
          ) : null
        ) : activeWebrtcList.length > 0 ? (
          <div
            className={`w-full flex-1 min-h-0 grid ${
              isCompactViewport ? 'gap-1 p-0.5' : 'gap-2 p-2'
            } overflow-auto ${activeWebrtcList.length > 1 ? layoutClass : 'grid-cols-1'}`}
          >
            {activeWebrtcList.map((item) =>
              item.canvasPlayerKey ? (
                <LowLatencyCanvasTile
                  key={item.key}
                  label={item.label}
                  playerKey={item.canvasPlayerKey}
                  streamIdx={item.streamIdx}
                  useNativeSurface={nativePlayerActive}
                  nativeVisible={nativeSurfaceVisible}
                  udpDirect={udpDirectActive}
                  monitorId={item.monitorId}
                  hideLocalCursor={!item.isLocal && isControllingActive}
                  hideLabelOverlay={isCompactViewport && !item.isLocal}
                  mobileViewport={
                    !item.isLocal && activeWebrtcList.length === 1 ? mobileViewport : undefined
                  }
                  showTouchReticle={
                    !item.isLocal &&
                    activeWebrtcList.length === 1 &&
                    (isMobileZoomed || (touchModeEngaged && isControllingActive))
                  }
                  clickPulse={clickPulse}
                  makeTouchHandlers={
                    !item.isLocal && activeWebrtcList.length === 1 ? makeTouchHandlers : undefined
                  }
                  onStop={item.isLocal ? () => stopOneLocalScreen(item.key) : undefined}
                  onNativeVisible={(sIdx) => {
                    if (item.isLocal) {
                      void rdpGpuForceKeyframe(sIdx).catch(() => {});
                    } else if (activeRemotePeer) {
                      void trysteroEngine
                        .sendRdpCtrl({ type: 'llv_keyframe_req', streamIdx: sIdx }, activeRemotePeer.id)
                        .catch(() => {});
                    }
                  }}
                  makePointerHandlers={makePointerHandlers}
                />
              ) : item.stream ? (
                <WebrtcScreenTile
                  key={item.key}
                  label={item.label}
                  stream={item.stream}
                  monitorId={item.monitorId}
                  hideLocalCursor={!item.isLocal && isControllingActive}
                  hideLabelOverlay={isCompactViewport && !item.isLocal}
                  mobileViewport={
                    !item.isLocal && activeWebrtcList.length === 1 ? mobileViewport : undefined
                  }
                  showTouchReticle={
                    !item.isLocal &&
                    activeWebrtcList.length === 1 &&
                    (isMobileZoomed || (touchModeEngaged && isControllingActive))
                  }
                  clickPulse={clickPulse}
                  makeTouchHandlers={
                    !item.isLocal && activeWebrtcList.length === 1 ? makeTouchHandlers : undefined
                  }
                  onStop={item.isLocal ? () => stopOneLocalScreen(item.key) : undefined}
                  makePointerHandlers={makePointerHandlers}
                />
              ) : null,
            )}
          </div>
        ) : (
          <div className="text-center space-y-2.5 max-w-sm px-6">
            <div className="channel-symbol mx-auto">
              {hideShareControlsForViewer ? (
                <Eye className="w-6 h-6" />
              ) : (
                <Monitor className="w-6 h-6" />
              )}
            </div>
            <div className="text-sm font-bold text-[#f6f5fc]">
              {activeRemotePeer
                ? t('stage.connectingTo', { name: activeRemotePeer.nickname })
                : hideShareControlsForViewer
                  ? t('stage.activeStreamHint')
                  : t('stage.title')}
            </div>
            <div className="text-xs text-[#9d9cb0] leading-relaxed">
              {hideShareControlsForViewer
                ? t('stage.watchHint')
                : !isDesktopApp
                  ? t('stage.webHostNotice')
                  : t('stage.rdpHint')}
            </div>
          </div>
        )}

        {/* Hidden soft keyboard input for Android/iOS mobile RDP typing */}
        <input
          ref={mobileKbdInputRef}
          data-testid="mobile-rdp-keyboard-input"
          type="text"
          value={mobileKbdValue}
          onChange={handleMobileSoftKeyboardChange}
          onKeyDown={handleMobileSoftKeyboardKeyDown}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          aria-label="Mobile Remote Keyboard Input"
          className="fixed -left-[9999px] top-0 w-1 h-1 opacity-0 pointer-events-none"
        />

        {/* Ultra-Compact Mobile Touch Zoom-Pan-Center-Cursor Dock (Chrome Remote Desktop style!) */}
        {showMobileDock && (
          <div
            data-testid="mobile-rdp-dock"
            className="absolute bottom-2 left-1/2 -translate-x-1/2 z-30 flex items-center gap-1 px-2 py-1 rounded-full bg-[#14141c]/95 backdrop-blur-md border border-white/15 shadow-2xl max-w-[96%]"
          >
            <button
              type="button"
              data-testid="mobile-zoom-out-btn"
              onClick={() => adjustMobileZoom(-0.5)}
              disabled={mobileViewport.zoom <= 1.0}
              className="p-1.5 rounded-full hover:bg-[#282835] text-[#f6f5fc] disabled:opacity-35 cursor-pointer"
              aria-label="Zoom Out"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              data-testid="mobile-zoom-level-btn"
              onClick={() => adjustMobileZoom('toggle')}
              className={`px-2 py-0.5 rounded-full text-[11px] font-mono font-bold cursor-pointer transition ${
                isMobileZoomed
                  ? 'bg-[var(--purple-dim)] text-[var(--hypo-accent-text)] border border-[var(--accent-border)]'
                  : 'bg-[#282835] text-[#f6f5fc]'
              }`}
              title={t('stage.mobileTouchHint')}
            >
              {mobileViewport.zoom.toFixed(1)}×
            </button>
            <button
              type="button"
              data-testid="mobile-zoom-in-btn"
              onClick={() => adjustMobileZoom(0.6)}
              disabled={mobileViewport.zoom >= 4.5}
              className="p-1.5 rounded-full hover:bg-[#282835] text-[#f6f5fc] disabled:opacity-35 cursor-pointer"
              aria-label="Zoom In"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>

            {pseudoFullscreen && (
              <button
                type="button"
                onClick={handleFullscreen}
                className="p-1.5 rounded-full bg-[#282835] hover:bg-[#313142] text-[#f6f5fc] cursor-pointer"
                aria-label={t('stage.exitFullscreen')}
                title={t('stage.exitFullscreen')}
              >
                <Minimize2 className="w-3.5 h-3.5" />
              </button>
            )}

            {isControllingActive && (
              <>
                <div className="w-px h-4 bg-white/15 mx-0.5" />
                <button
                  type="button"
                  data-testid="mobile-right-click-btn"
                  onClick={() => sendMobileClick('right')}
                  className="px-2 py-1 rounded-full bg-[#282835] hover:bg-[#313142] text-[#f6f5fc] text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                  title={t('stage.mobileRightClick')}
                >
                  <MousePointerClick className="w-3.5 h-3.5 text-[var(--accent)]" />
                  <span className="hidden xs:inline">{t('stage.mobileRightClick')}</span>
                </button>
                <button
                  type="button"
                  data-testid="mobile-drag-toggle-btn"
                  onClick={toggleMobileDragLock}
                  className={`px-2 py-1 rounded-full text-[11px] font-bold flex items-center gap-1 cursor-pointer transition ${
                    mobileViewport.dragLocked
                      ? 'bg-[#4ad9a0]/25 border border-[#4ad9a0]/55 text-[#6ee7b7]'
                      : 'bg-[#282835] hover:bg-[#313142] text-[#c2c1d1]'
                  }`}
                  title={t('stage.mobileDrag')}
                >
                  <Hand className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  data-testid="mobile-keyboard-btn"
                  onClick={() => mobileKbdInputRef.current?.focus()}
                  className="p-1.5 rounded-full bg-[#282835] hover:bg-[#313142] text-[#f6f5fc] cursor-pointer"
                  title={t('stage.mobileKeyboard')}
                  aria-label={t('stage.mobileKeyboard')}
                >
                  <Keyboard className="w-3.5 h-3.5 text-[var(--accent)]" />
                </button>
                <button
                  type="button"
                  onClick={() => leaveRdpControl()}
                  className="px-2 py-1 rounded-full bg-[#ff5775]/20 border border-[#ff6d85]/45 text-[#ffadb9] text-[11px] font-bold cursor-pointer"
                >
                  {t('title.rdpStop')}
                </button>
              </>
            )}
          </div>
        )}

        {/* Adaptive Desktop Control Bar (Hidden on mobile when Mobile Touch Dock is active!) */}
        {controlBarVisible && !showMobileDock && (
          <div
            data-testid="stage-control-bar"
            data-position={controlBarDockedTop ? 'top' : 'bottom'}
            onMouseEnter={() => {
              if (hideRevealTimerRef.current !== null) {
                window.clearTimeout(hideRevealTimerRef.current);
                hideRevealTimerRef.current = null;
              }
            }}
            onMouseLeave={() => {
              if (barHidden) {
                hideRevealTimerRef.current = window.setTimeout(() => {
                  hideRevealTimerRef.current = null;
                  setHoverRevealBar(false);
                }, 260);
              }
            }}
            className={
              nativePlayerActive
                ? `shrink-0 z-30 flex flex-wrap items-center justify-center gap-2.5 px-3 py-1.5 bg-[#14141c]/95 border border-white/15 max-w-[96%] shadow-2xl transition-all ${
                    controlBarDockedTop
                      ? 'order-first mt-0 mb-1 rounded-b-xl border-t-0'
                      : 'my-1.5 rounded-xl'
                  }`
                : `absolute left-1/2 -translate-x-1/2 z-30 flex flex-wrap items-center justify-center gap-2.5 px-3 py-1.5 bg-[#14141c]/92 backdrop-blur-md border border-white/15 max-w-[96%] shadow-2xl transition-all ${
                    controlBarDockedTop
                      ? 'top-0 rounded-b-xl border-t-0'
                      : 'bottom-3 rounded-xl'
                  }`
            }
          >
            {activeRemotePeer ? (
              <>
                <span className="text-xs font-semibold text-[#f6f5fc] pr-2 border-r border-white/15">
                  {activeRemotePeer.nickname}
                </span>

                {/* In fullscreen, keep centered monitor selector directly inside the top RDP bar! */}
                {isFullscreen && renderScreenSwitcher(true)}

                {/* Viewer Shared Screen Audio Volume Control */}
                <div className="flex items-center gap-1.5 pr-2 border-r border-white/15">
                  <button
                    type="button"
                    onClick={() => toggleScreenAudioMute()}
                    className="p-1 rounded-md hover:bg-[#282835] text-[var(--accent)] cursor-pointer"
                    aria-label="Yayın Sesini Sustur"
                  >
                    {screenAudioMuted || screenAudioVolume === 0 ? (
                      <VolumeX className="w-3.5 h-3.5 text-[#ff6d85]" />
                    ) : (
                      <Volume2 className="w-3.5 h-3.5" />
                    )}
                  </button>
                  <input
                    aria-label="Yayın Sesi Düzeyi"
                    type="range"
                    min={0}
                    max={2}
                    step={0.05}
                    value={screenAudioMuted ? 0 : screenAudioVolume}
                    onChange={(e) => setScreenAudioVolume(parseFloat(e.target.value))}
                    className="w-20 accent-[#956cfa] cursor-pointer"
                  />
                  <span className="text-[10.5px] font-mono text-[#c2c1d1] w-8 text-right tabular-nums">
                    %{Math.round((screenAudioMuted ? 0 : screenAudioVolume) * 100)}
                  </span>
                </div>

                {isControllingActive && (
                  <button
                    type="button"
                    onClick={() => leaveRdpControl()}
                    className="hypo-btn hypo-btn--sm hypo-btn--danger"
                  >
                    {t('stage.leaveRdp')}
                  </button>
                )}
              </>
            ) : (
              <>
                <span className="text-xs font-semibold text-[var(--hypo-accent-text)]">
                  {t('stage.previewCount', { count: localScreens.length })}
                </span>
                {isFullscreen && renderScreenSwitcher(true)}
              </>
            )}

            <button
              type="button"
              onClick={handleFullscreen}
              className="hypo-icon-btn w-7 h-7 !bg-[#282835] !text-[#f6f5fc]"
              aria-label={isFullscreen ? t('stage.exitFullscreen') : t('stage.fullscreen')}
              title={isFullscreen ? `${t('stage.exitFullscreen')} (ESC)` : t('stage.fullscreen')}
            >
              {isFullscreen ? (
                <Minimize2 className="w-3.5 h-3.5" />
              ) : (
                <Maximize className="w-3.5 h-3.5" />
              )}
            </button>

            {barHidden ? (
              <button
                type="button"
                onClick={() => {
                  setBarHidden(false);
                  setHoverRevealBar(false);
                }}
                className="hypo-btn hypo-btn--sm hypo-btn--outline !min-h-[28px]"
                title={t('stage.pinBar')}
              >
                <Pin className="w-3 h-3" />
                {t('stage.pinBar')}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setBarHidden(true);
                  setHoverRevealBar(false);
                }}
                className="hypo-btn hypo-btn--sm !min-h-[28px]"
                title={t('stage.hideBar')}
              >
                {controlBarDockedTop ? (
                  <ChevronUp className="w-3 h-3" />
                ) : (
                  <ChevronDown className="w-3 h-3" />
                )}
                {t('stage.hideBar')}
              </button>
            )}
          </div>
        )}
      </div>

      {/* Built-In Native Screen & Window Picker Modal (Supports Starting AND Live Switching!) */}
      {showSourcePicker && (
        <div className="fixed inset-0 z-50 bg-[#05050a]/80 backdrop-blur-[7px] flex items-center justify-center p-4">
          <div className="hypo-modal-surface w-full max-w-3xl max-h-[80vh] flex flex-col overflow-hidden">
            <div className="px-5 py-3.5 border-b border-white/[0.08] flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-bold text-[#f6f5fc]">
                <AppWindow className="w-4 h-4 text-[var(--accent)]" />
                {sharingScreen ? 'Yayın Kaynağını Değiştir' : 'Kaynak Seç'}
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    refreshMonitors(true);
                    refreshWindows();
                  }}
                  className="hypo-icon-btn"
                  title="Ekran Önizlemelerini Yenile"
                >
                  <RefreshCw className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setShowSourcePicker(false)}
                  className="hypo-icon-btn"
                  title="Kapat"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="px-5 pt-3.5 flex items-center justify-between gap-3">
              <div className="hypo-segmented">
                <button
                  type="button"
                  onClick={() => setPickerTab('screens')}
                  className={`hypo-segmented__btn ${pickerTab === 'screens' ? 'is-active' : ''}`}
                >
                  Ekranlar ({monitors.length})
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setPickerTab('windows');
                    refreshWindows();
                  }}
                  className={`hypo-segmented__btn ${pickerTab === 'windows' ? 'is-active' : ''}`}
                >
                  Pencereler ({capturableWindows.length})
                </button>
              </div>

              <label className="flex items-center gap-2 text-xs text-[#c2c1d1] cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeAudio}
                  onChange={(e) => setIncludeAudio(e.target.checked)}
                  className="accent-[#956cfa]"
                />
                Sistem Sesi
              </label>
            </div>

            <div className="flex-1 overflow-y-auto p-5">
              {pickerTab === 'screens' ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {monitors.length > 1 && (
                    <button
                      type="button"
                      onClick={() => switchScreenSource({ kind: 'all' }, includeAudio)}
                      className="sm:col-span-2 p-3.5 rounded-xl bg-[var(--purple-dim)] border border-[var(--accent-border)] hover:brightness-110 text-left space-y-2.5 cursor-pointer transition"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2.5 text-sm font-bold text-[#f6f5fc]">
                          <Sparkles className="w-5 h-5 text-[var(--accent)]" />
                          Tüm Ekranlar ({monitors.length})
                        </div>
                        <span className="hypo-btn hypo-btn--sm hypo-btn--primary pointer-events-none">
                          {sharingScreen ? 'Geç' : 'Paylaş'}
                        </span>
                      </div>
                      {monitors.some((m) => m.thumbnail_data_url) && (
                        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                          {monitors.map((m) => (
                            <div
                              key={`all-prev-${m.id}`}
                              className="aspect-video rounded-md bg-black/80 border border-white/10 overflow-hidden relative flex items-center justify-center"
                            >
                              {m.thumbnail_data_url ? (
                                <img
                                  src={m.thumbnail_data_url}
                                  alt={m.name}
                                  className="w-full h-full object-contain"
                                />
                              ) : (
                                <Monitor className="w-4 h-4 text-[#9d9cb0]" />
                              )}
                              <span className="absolute bottom-1 left-1 px-1.5 py-0.5 rounded bg-[#101016]/80 text-[9px] font-mono text-[#ecebf5]">
                                {m.is_primary ? 'Birincil' : m.id.replace('mon_', 'Ekran ')}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </button>
                  )}

                  {monitors.map((m, idx) => (
                    <button
                      key={m.id}
                      type="button"
                      data-testid={`monitor-picker-card-${m.id}`}
                      onClick={() => switchScreenSource({ kind: 'monitor', monitorId: m.id }, includeAudio)}
                      className="p-2.5 rounded-xl bg-[#1d1d28] border border-white/[0.08] hover:border-[var(--accent)]/60 text-left space-y-2 cursor-pointer group transition"
                    >
                      <div className="relative aspect-video w-full rounded-lg bg-black overflow-hidden flex items-center justify-center border border-white/8">
                        {m.thumbnail_data_url ? (
                          <img
                            data-testid={`monitor-preview-img-${m.id}`}
                            src={m.thumbnail_data_url}
                            alt={m.name}
                            className="w-full h-full object-contain group-hover:scale-[1.02] transition"
                          />
                        ) : (
                          <div className="flex flex-col items-center gap-1.5 text-[#9d9cb0]">
                            <Monitor className="w-7 h-7 text-[var(--accent)]/80" />
                            <span className="text-[10px]">Ekran {idx + 1}</span>
                          </div>
                        )}
                        <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded bg-[#101016]/85 border border-white/15 text-[10px] font-bold text-[#f6f5fc]">
                          {idx + 1}. Ekran
                        </span>
                        {m.is_primary && (
                          <span className="absolute top-1.5 right-1.5 text-[10px] px-1.5 py-0.5 rounded bg-[var(--accent-btn)] text-white font-bold">
                            Birincil
                          </span>
                        )}
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <div className="text-xs font-bold text-[#f6f5fc] truncate">{m.name}</div>
                        <div className="text-[11px] font-mono text-[#9d9cb0] shrink-0">
                          {m.rect.width}×{m.rect.height}
                        </div>
                      </div>
                    </button>
                  ))}
                </div>
              ) : capturableWindows.length === 0 ? (
                <div className="py-12 text-center text-xs text-[#9d9cb0]">Açık pencere yok</div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                  {capturableWindows.map((w) => (
                    <button
                      key={w.hwnd}
                      type="button"
                      onClick={() => switchScreenSource({ kind: 'window', hwnd: w.hwnd }, includeAudio)}
                      className="p-2.5 rounded-xl bg-[#1d1d28] border border-white/[0.08] hover:border-[var(--accent)]/60 text-left space-y-1.5 cursor-pointer group transition"
                    >
                      <div className="aspect-video w-full rounded-lg bg-black overflow-hidden flex items-center justify-center border border-white/8">
                        {w.thumbnail_data_url ? (
                          <img
                            src={w.thumbnail_data_url}
                            alt={w.title}
                            className="w-full h-full object-contain group-hover:scale-[1.02] transition"
                          />
                        ) : (
                          <AppWindow className="w-7 h-7 text-[#9d9cb0]" />
                        )}
                      </div>
                      <div className="text-xs font-bold text-[#f6f5fc] truncate">{w.title}</div>
                      <div className="text-[10.5px] text-[#9d9cb0] flex justify-between">
                        <span className="truncate">{w.process_name}</span>
                        <span className="font-mono shrink-0">
                          {w.width}×{w.height}
                        </span>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function MobileCenterCursorReticle({
  x,
  y,
  dragLocked,
  clickPulse,
  isZoomed,
}: {
  x: number;
  y: number;
  dragLocked: boolean;
  clickPulse: boolean;
  isZoomed: boolean;
}) {
  return (
    <div
      data-testid="mobile-center-cursor-reticle"
      data-zoomed={isZoomed ? 'true' : 'false'}
      style={{ left: `${x}px`, top: `${y}px` }}
      className="absolute -translate-x-1/2 -translate-y-1/2 pointer-events-none z-20"
    >
      <div
        className={`relative w-7 h-7 rounded-full border-2 flex items-center justify-center transition-transform duration-100 ${
          dragLocked
            ? 'border-[#4ad9a0] bg-[#4ad9a0]/15 scale-110'
            : clickPulse
              ? 'border-[var(--accent)] bg-[var(--accent)]/25 scale-90'
              : 'border-[var(--accent)]/90 bg-black/25'
        } shadow-[0_0_10px_rgba(149,108,250,0.65)]`}
      >
        <span className="absolute -top-2 left-1/2 -translate-x-1/2 w-0.5 h-1.5 bg-[var(--accent)]/90" />
        <span className="absolute -bottom-2 left-1/2 -translate-x-1/2 w-0.5 h-1.5 bg-[var(--accent)]/90" />
        <span className="absolute -left-2 top-1/2 -translate-y-1/2 h-0.5 w-1.5 bg-[var(--accent)]/90" />
        <span className="absolute -right-2 top-1/2 -translate-y-1/2 h-0.5 w-1.5 bg-[var(--accent)]/90" />
        <span
          className={`w-1.5 h-1.5 rounded-full ${
            dragLocked ? 'bg-[#6ee7b7]' : 'bg-white'
          }`}
        />
      </div>
    </div>
  );
}

function LowLatencyCanvasTile({
  label,
  playerKey,
  streamIdx,
  useNativeSurface,
  nativeVisible,
  udpDirect,
  monitorId,
  hideLocalCursor,
  hideLabelOverlay,
  mobileViewport,
  showTouchReticle,
  clickPulse,
  onStop,
  onNativeVisible,
  makePointerHandlers,
  makeTouchHandlers,
}: {
  label: string;
  playerKey: string;
  streamIdx?: number;
  useNativeSurface?: boolean;
  nativeVisible?: boolean;
  udpDirect?: boolean;
  monitorId?: string;
  hideLocalCursor?: boolean;
  hideLabelOverlay?: boolean;
  mobileViewport?: MobileRdpViewportState;
  showTouchReticle?: boolean;
  clickPulse?: boolean;
  onStop?: () => void;
  onNativeVisible?: (streamIdx: number) => void;
  makePointerHandlers: (
    getEl: () => HTMLVideoElement | HTMLCanvasElement | null,
    monitorId?: string,
  ) => Record<string, unknown>;
  makeTouchHandlers?: (
    getContainer: () => HTMLElement | null,
    getMediaDims: () => { w: number; h: number },
    monitorId?: string,
  ) => Record<string, unknown>;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const tileBoxRef = useRef<HTMLDivElement | null>(null);
  const [boxDims, setBoxDims] = useState({ w: 390, h: 600 });
  const onNativeVisibleRef = useRef(onNativeVisible);
  onNativeVisibleRef.current = onNativeVisible;
  const [canvasInstanceKey, setCanvasInstanceKey] = useState(0);

  useEffect(() => {
    const el = tileBoxRef.current;
    if (!el) return;
    const syncDims = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        setBoxDims({ w: r.width, h: r.height });
      }
    };
    syncDims();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncDims) : null;
    ro?.observe(el);
    window.addEventListener('resize', syncDims);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', syncDims);
    };
  }, []);

  useEffect(() => {
    const unsub = lowLatencyPlayerRegistry.subscribe(playerKey, (player) => {
      if (player) {
        player.setCanvasFallbackListener(() => {
          setCanvasInstanceKey((k) => k + 1);
        });
        if (canvasRef.current) {
          player.attachCanvas(canvasRef.current);
        }
      }
    });
    return () => {
      unsub();
      const p = lowLatencyPlayerRegistry.get(playerKey);
      p?.setCanvasFallbackListener(undefined);
      p?.attachCanvas(null);
    };
  }, [playerKey, canvasInstanceKey]);

  // Sync exact physical-pixel bounds of the Hybrid Native Rust D3D11 Flip-Model HWND to `viewportRef`
  useEffect(() => {
    if (!useNativeSurface || !isTauriEnv() || typeof streamIdx !== 'number') return;
    let disposed = false;
    let pendingRaf: number | null = null;
    let wasVisible = false;

    const pushRectNow = () => {
      pendingRaf = null;
      if (disposed) return;
      const el = viewportRef.current;
      if (!el || !nativeVisible) {
        wasVisible = false;
        void rdpNativeSyncSurface(streamIdx, 0, 0, 0, 0, false).catch(() => {});
        return;
      }
      const r = el.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const vis = r.width >= 16 && r.height >= 16;
      const becameVisible = vis && !wasVisible;
      wasVisible = vis;
      void rdpNativeSyncSurface(
        streamIdx,
        r.left * dpr,
        r.top * dpr,
        r.width * dpr,
        r.height * dpr,
        vis,
      ).catch(() => {});
      if (becameVisible) {
        onNativeVisibleRef.current?.(streamIdx);
      }
    };

    const schedulePushRect = () => {
      if (disposed || pendingRaf !== null) return;
      pendingRaf = window.requestAnimationFrame(pushRectNow);
    };

    pushRectNow();
    const initialRaf = window.requestAnimationFrame(pushRectNow);
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedulePushRect) : null;
    if (ro && viewportRef.current) {
      ro.observe(viewportRef.current);
    }
    window.addEventListener('resize', schedulePushRect);
    window.addEventListener('scroll', schedulePushRect, true);
    document.addEventListener('fullscreenchange', schedulePushRect);

    return () => {
      disposed = true;
      window.cancelAnimationFrame(initialRaf);
      if (pendingRaf !== null) {
        window.cancelAnimationFrame(pendingRaf);
        pendingRaf = null;
      }
      ro?.disconnect();
      window.removeEventListener('resize', schedulePushRect);
      window.removeEventListener('scroll', schedulePushRect, true);
      document.removeEventListener('fullscreenchange', schedulePushRect);
      void rdpNativeSyncSurface(streamIdx, 0, 0, 0, 0, false).catch(() => {});
    };
  }, [useNativeSurface, nativeVisible, streamIdx]);

  const handlers = makePointerHandlers(() => canvasRef.current, monitorId);
  const touchHandlers = makeTouchHandlers
    ? makeTouchHandlers(
        () => tileBoxRef.current,
        () => ({ w: canvasRef.current?.width || 1920, h: canvasRef.current?.height || 1080 }),
        monitorId,
      )
    : {};
  const mobileTransform = mobileViewport
    ? computeMobileVideoTransform(mobileViewport, {
        containerWidth: boxDims.w,
        containerHeight: boxDims.h,
        videoWidth: canvasRef.current?.width || 1920,
        videoHeight: canvasRef.current?.height || 1080,
      })
    : null;

  if (useNativeSurface) {
    return (
      <div
        onContextMenu={(e) => e.preventDefault()}
        className="w-full h-full min-h-[200px] rounded-xl bg-[#0a0a10] border border-white/10 overflow-hidden flex flex-col group hover:border-[var(--accent)]/50 transition"
      >
        {/* Non-overlapping top tile header so Win32 D3D11 HWND never covers label or Kapat button! */}
        <div className="h-7 shrink-0 px-2.5 bg-[#14141c] border-b border-white/[0.08] flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-[11px] font-semibold text-[#f6f5fc] truncate">{label}</span>
            <span
              data-testid="native-d3d11-badge"
              className="px-1.5 py-0.5 rounded bg-[#4ad9a0]/15 border border-[#4ad9a0]/35 text-[10px] font-mono font-bold text-[#4ad9a0] shrink-0"
              title="Direct3D11 Flip-Model + MediaFoundation NVDEC/DXVA donanım sunucusu"
            >
              {udpDirect ? 'D3D11 · UDP+FEC' : 'D3D11 Native'}
            </span>
          </div>
          {onStop && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onStop();
              }}
              className="px-2 py-0.5 rounded bg-[#d73851]/90 hover:bg-[#e11d48] text-[10px] font-bold text-white cursor-pointer shrink-0"
            >
              Kapat
            </button>
          )}
        </div>
        <div
          ref={viewportRef}
          className="relative flex-1 min-h-0 w-full bg-[#0a0a10] flex items-center justify-center overflow-hidden"
        >
          <canvas
            key={canvasInstanceKey}
            ref={canvasRef}
            data-testid="low-latency-gpu-canvas"
            width={1920}
            height={1080}
            {...handlers}
            className={`w-full h-full object-contain select-none ${hideLocalCursor ? 'cursor-none' : 'cursor-default'}`}
          />
        </div>
      </div>
    );
  }

  return (
    <div
      ref={tileBoxRef}
      onContextMenu={(e) => e.preventDefault()}
      {...touchHandlers}
      className="relative w-full h-full min-h-[180px] rounded-xl bg-black border border-white/10 overflow-hidden flex items-center justify-center group hover:border-[var(--accent)]/50 transition touch-none"
    >
      <canvas
        key={canvasInstanceKey}
        ref={canvasRef}
        data-testid="low-latency-gpu-canvas"
        width={1920}
        height={1080}
        style={
          mobileTransform
            ? { transform: mobileTransform.cssTransform, transformOrigin: 'center center' }
            : undefined
        }
        {...handlers}
        className={`w-full h-full object-contain select-none will-change-transform ${hideLocalCursor ? 'cursor-none' : 'cursor-default'}`}
      />
      {showTouchReticle && mobileTransform && (
        <MobileCenterCursorReticle
          x={mobileTransform.cursorScreenX}
          y={mobileTransform.cursorScreenY}
          dragLocked={Boolean(mobileViewport?.dragLocked)}
          clickPulse={Boolean(clickPulse)}
          isZoomed={mobileTransform.isZoomed}
        />
      )}
      {!hideLabelOverlay && (
        <div className="absolute top-2 left-2 px-2 py-0.5 rounded-md bg-[#101016]/80 border border-white/12 text-[11px] font-semibold text-[#f6f5fc] max-w-[65%] truncate pointer-events-none">
          {label}
        </div>
      )}
      {onStop && (
        <div className="absolute top-2 right-2 flex items-center gap-1.5">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onStop();
            }}
            className="px-2 py-1 rounded-md bg-[#d73851]/90 hover:bg-[#e11d48] text-[11px] font-bold text-white cursor-pointer"
          >
            ✕
          </button>
        </div>
      )}
    </div>
  );
}

function WebrtcScreenTile({
  label,
  stream,
  monitorId,
  hideLocalCursor,
  hideLabelOverlay,
  mobileViewport,
  showTouchReticle,
  clickPulse,
  onStop,
  makePointerHandlers,
  makeTouchHandlers,
}: {
  label: string;
  stream: MediaStream;
  monitorId?: string;
  hideLocalCursor?: boolean;
  hideLabelOverlay?: boolean;
  mobileViewport?: MobileRdpViewportState;
  showTouchReticle?: boolean;
  clickPulse?: boolean;
  onStop?: () => void;
  makePointerHandlers: (
    getEl: () => HTMLVideoElement | HTMLCanvasElement | null,
    monitorId?: string,
  ) => Record<string, unknown>;
  makeTouchHandlers?: (
    getContainer: () => HTMLElement | null,
    getMediaDims: () => { w: number; h: number },
    monitorId?: string,
  ) => Record<string, unknown>;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const tileBoxRef = useRef<HTMLDivElement | null>(null);
  const [boxDims, setBoxDims] = useState({ w: 390, h: 600 });

  useEffect(() => {
    const el = tileBoxRef.current;
    if (!el) return;
    const syncDims = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) setBoxDims({ w: r.width, h: r.height });
    };
    syncDims();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncDims) : null;
    ro?.observe(el);
    window.addEventListener('resize', syncDims);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', syncDims);
    };
  }, []);

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.srcObject = stream;
      videoRef.current.play().catch(() => {});
    }
  }, [stream]);

  const handlers = makePointerHandlers(() => videoRef.current, monitorId);
  const touchHandlers = makeTouchHandlers
    ? makeTouchHandlers(
        () => tileBoxRef.current,
        () => ({
          w: videoRef.current?.videoWidth || 1920,
          h: videoRef.current?.videoHeight || 1080,
        }),
        monitorId,
      )
    : {};
  const mobileTransform = mobileViewport
    ? computeMobileVideoTransform(mobileViewport, {
        containerWidth: boxDims.w,
        containerHeight: boxDims.h,
        videoWidth: videoRef.current?.videoWidth || 1920,
        videoHeight: videoRef.current?.videoHeight || 1080,
      })
    : null;

  return (
    <div
      ref={tileBoxRef}
      onContextMenu={(e) => e.preventDefault()}
      {...touchHandlers}
      className="relative w-full h-full min-h-[180px] rounded-xl bg-black border border-white/10 overflow-hidden flex items-center justify-center group hover:border-[var(--accent)]/50 transition touch-none"
    >
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted={true}
        style={
          mobileTransform
            ? { transform: mobileTransform.cssTransform, transformOrigin: 'center center' }
            : undefined
        }
        {...handlers}
        className={`w-full h-full object-contain select-none will-change-transform ${hideLocalCursor ? 'cursor-none' : 'cursor-default'}`}
      />
      {showTouchReticle && mobileTransform && (
        <MobileCenterCursorReticle
          x={mobileTransform.cursorScreenX}
          y={mobileTransform.cursorScreenY}
          dragLocked={Boolean(mobileViewport?.dragLocked)}
          clickPulse={Boolean(clickPulse)}
          isZoomed={mobileTransform.isZoomed}
        />
      )}
      {!hideLabelOverlay && (
        <div className="absolute top-2 left-2 px-2 py-0.5 rounded-md bg-[#101016]/80 border border-white/12 text-[11px] font-semibold text-[#f6f5fc] max-w-[65%] truncate pointer-events-none">
          {label}
        </div>
      )}
      {onStop && (
        <div className="absolute top-2 right-2 flex items-center gap-1.5">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onStop();
            }}
            className="px-2 py-1 rounded-md bg-[#d73851]/90 hover:bg-[#e11d48] text-[11px] font-bold text-white cursor-pointer"
          >
            Kapat
          </button>
        </div>
      )}
    </div>
  );
}
