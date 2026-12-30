// SPDX-License-Identifier: GPL-3.0-or-later
import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react';
import {
  DEFAULT_EXPORT_OPTIONS,
  DEFAULT_STABILIZATION_PARAMS,
  DEFAULT_SYNC_SETTINGS,
  type ExportOptions,
  type ExportProgress,
  type FrameUniformPacket,
  type GyroChartData,
  type GyroEngineApi,
  type LensProfileSummary,
  type O4Diagnostics,
  type OpticalCorrectionInfo,
  type OpticalCorrectionProgress,
  type PlaybackState,
  type PreviewResolution,
  type StabilizationParams,
  type SyncProgress,
  type SyncSettings,
  type VideoSummary,
  type WebGpuSupportReport,
} from './contracts';
import {
  WebGpuStabilizer,
  checkWebGpuSupport,
  listWebGpuRenderingDevices,
  type WebGpuAdapterPreference,
  type WebGpuRenderingDevice,
} from './gpu';
import {
  MediaPlayer,
  WebCodecsExporter,
  generateSyntheticSampleVideo,
  getExportFormatSpec,
  probeVideoFile,
  runBrowserAutoSync,
} from './media';
import { runBrowserOpticalCorrection } from './media/opticalDecoder';
import { WorkerGyroEngine, buildSampleGcsvFile } from './worker';
import { AppShell, EmptyDropState, Header, type InspectorTab } from './components/layout';
import {
  AboutDialog,
  LeftInspector,
  RightInspector,
} from './components/panels';
import { ExportPanel } from './components/panels/ExportPanel';
import { ToastStack, type ToastItem } from './components/controls';
import { VideoViewport } from './components/viewport';
import { TransportBar, type TransportBarHandle } from './components/timeline';
import { GyroTimeline, type GyroTimelineHandle } from './components/charts';

const INITIAL_PLAYBACK: PlaybackState = {
  playing: false,
  currentTimeMs: 0,
  durationMs: 0,
  playbackRate: 1,
  muted: false,
};

const SAMPLE_CAMERA_MODEL = 'Sample FPV Camera';
const MAX_CANVAS_DIMENSION = 2560;
const EXPORT_OPTIONS_STORAGE_KEY = 'gyroflux.exportOptions';

const PREVIEW_MAX_HEIGHT: Record<PreviewResolution, number> = {
  full: 0,
  '2160p': 2160,
  '1080p': 1080,
  '720p': 720,
  '480p': 480,
};

function loadPersistedExportOptions(): ExportOptions {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return { ...DEFAULT_EXPORT_OPTIONS };
    }
    const raw = window.localStorage.getItem(EXPORT_OPTIONS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_EXPORT_OPTIONS };
    const parsed = JSON.parse(raw) as Partial<ExportOptions> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...DEFAULT_EXPORT_OPTIONS };
    }
    return { ...DEFAULT_EXPORT_OPTIONS, ...parsed };
  } catch {
    return { ...DEFAULT_EXPORT_OPTIONS };
  }
}

interface PendingFrame {
  video: HTMLVideoElement;
  timeMs: number;
  frame: VideoFrame | null;
}

function captureVideoFrame(video: HTMLVideoElement): VideoFrame | null {
  if (typeof VideoFrame === 'undefined' || video.readyState < 2 || video.videoWidth <= 0) {
    return null;
  }
  try {
    return new VideoFrame(video);
  } catch {
    return null;
  }
}

function closeVideoFrame(frame: VideoFrame | null | undefined): void {
  if (!frame) return;
  try {
    frame.close();
  } catch {
    /* ignore already-closed frames */
  }
}

function toErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error.trim()) return error;
  return fallback;
}

function evenRound(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 2;
  return Math.max(2, Math.round(value / 2) * 2);
}

function isGyroFile(file: File): boolean {
  const name = file.name.toLowerCase();
  return (
    name.endsWith('.bbl') ||
    name.endsWith('.gcsv') ||
    name.endsWith('.json') ||
    name.endsWith('.txt')
  );
}

function isQuarterTurn(rotationDeg: number): boolean {
  const norm = ((Math.round(rotationDeg) % 360) + 360) % 360;
  return norm === 90 || norm === 270;
}

function resizeCanvasToVideo(
  canvas: HTMLCanvasElement,
  video: HTMLVideoElement,
  resolution: PreviewResolution = 'full',
  rotationDeg = 0
): {
  width: number;
  height: number;
} {
  const dprRaw = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
  const dpr = Math.min(2, Math.max(1, dprRaw));
  const rawW = video.videoWidth > 0 ? video.videoWidth : 1280;
  const rawH = video.videoHeight > 0 ? video.videoHeight : 720;
  const swapped = isQuarterTurn(rotationDeg);
  const videoW = swapped ? rawH : rawW;
  const videoH = swapped ? rawW : rawH;
  const aspect = videoW / videoH;

  let cssW = canvas.clientWidth;
  let cssH = canvas.clientHeight;
  if (!(cssW > 0 && cssH > 0)) {
    if (aspect >= 1) {
      cssW = 1280;
      cssH = 1280 / aspect;
    } else {
      cssH = 1280;
      cssW = 1280 * aspect;
    }
  } else if (Math.abs(cssW / Math.max(1, cssH) - aspect) > 0.02) {
    cssH = cssW / aspect;
  }

  let width = Math.max(2, Math.round(cssW * dpr));
  let height = Math.max(2, Math.round(cssH * dpr));
  const scale = Math.min(1, MAX_CANVAS_DIMENSION / Math.max(width, height));
  if (scale < 1) {
    width = Math.max(2, Math.round(width * scale));
    height = Math.max(2, Math.round(height * scale));
  }
  const maxHeight = PREVIEW_MAX_HEIGHT[resolution] ?? 0;
  if (maxHeight > 0 && height > maxHeight) {
    const capScale = maxHeight / height;
    width = Math.max(2, Math.round(width * capScale));
    height = Math.max(2, Math.round(height * capScale));
  }
  return { width, height };
}

export default function App() {
  // ---------------------------------------------------------------------------
  // Low-frequency React state (never touched at 60 fps)
  // ---------------------------------------------------------------------------
  const [supportReport, setSupportReport] = useState<WebGpuSupportReport | null>(null);
  const [video, setVideo] = useState<VideoSummary | null>(null);
  const [params, setParams] = useState<StabilizationParams>(() => ({
    ...DEFAULT_STABILIZATION_PARAMS,
    interpolation: loadPersistedExportOptions().interpolation,
  }));
  const [chartData, setChartData] = useState<GyroChartData | null>(null);
  const [selectedLens, setSelectedLens] = useState<LensProfileSummary | null>(null);
  const [externalGyroName, setExternalGyroName] = useState<string | null>(null);
  const [o4Diagnostics, setO4Diagnostics] = useState<O4Diagnostics | null>(null);
  const [selectedSpikeMs, setSelectedSpikeMs] = useState<number | null>(null);
  const [showUnscrubbedGhost, setShowUnscrubbedGhost] = useState(true);
  const [activeTab, setActiveTab] = useState<InspectorTab>('properties');
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [mobileSheetOpen, setMobileSheetOpen] = useState(false);
  const [bypass, setBypass] = useState(false);
  const [holdBypass, setHoldBypass] = useState(false);
  const [splitRatio, setSplitRatio] = useState<number | null>(null);
  const [showSafeArea, setShowSafeArea] = useState(false);
  const [fpsReadout, setFpsReadout] = useState<number | undefined>(undefined);
  const [playback, setPlayback] = useState<PlaybackState>(INITIAL_PLAYBACK);
  const [error, setError] = useState<string | null>(null);
  const [sampleLoading, setSampleLoading] = useState(false);
  const [exportingProject, setExportingProject] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [exportOptions, setExportOptions] = useState<ExportOptions>(() =>
    loadPersistedExportOptions()
  );
  const [renderingDevices, setRenderingDevices] = useState<WebGpuRenderingDevice[]>([]);
  const [previewResolution, setPreviewResolution] = useState<PreviewResolution>('full');
  const [exporting, setExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState<ExportProgress | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [syncSettings, setSyncSettings] = useState<SyncSettings>(() => ({
    ...DEFAULT_SYNC_SETTINGS,
  }));
  const [syncing, setSyncing] = useState(false);
  const [syncProgress, setSyncProgress] = useState<SyncProgress | null>(null);
  const [opticalInfo, setOpticalInfo] = useState<OpticalCorrectionInfo | null>(null);
  const [opticalAnalyzing, setOpticalAnalyzing] = useState(false);
  const [opticalProgress, setOpticalProgress] = useState<OpticalCorrectionProgress | null>(null);
  const [opticalStrength, setOpticalStrength] = useState(0.5);
  const [opticalPerFrame, setOpticalPerFrame] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);

  // ---------------------------------------------------------------------------
  // Refs used by imperative 60 fps handlers and async workflows
  // ---------------------------------------------------------------------------
  const playerRef = useRef<MediaPlayer | null>(null);
  const gpuRef = useRef<WebGpuStabilizer | null>(null);
  const engineRef = useRef<WorkerGyroEngine | null>(null);
  const timelineRef = useRef<GyroTimelineHandle | null>(null);
  const transportRef = useRef<TransportBarHandle | null>(null);
  const latestUniformsRef = useRef<FrameUniformPacket | null>(null);
  const bypassRef = useRef(false);
  const holdBypassRef = useRef(false);
  const splitRatioRef = useRef<number | null>(null);
  const showSafeAreaRef = useRef(false);
  const previewResolutionRef = useRef<PreviewResolution>('full');
  const paramsRef = useRef<StabilizationParams>(DEFAULT_STABILIZATION_PARAMS);
  const fpsCounterRef = useRef({ frames: 0, lastTickMs: 0 });
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const ambientCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const lastAmbientMsRef = useRef(0);
  const ambientSeededRef = useRef(false);
  const canvasObserverRef = useRef<ResizeObserver | null>(null);
  const viewportContainerRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const activeFileRef = useRef<File | null>(null);
  const videoRef = useRef<VideoSummary | null>(null);
  const lastTimeMsRef = useRef(0);
  const inFlightRef = useRef(false);
  const pendingFrameRef = useRef<PendingFrame | null>(null);
  const uniformEpochRef = useRef(0);
  const disposedRef = useRef(false);
  const openSeqRef = useRef(0);
  const appliedLensIdRef = useRef<string | null>(null);
  const exportAbortRef = useRef<AbortController | null>(null);
  const syncAbortRef = useRef<AbortController | null>(null);
  const opticalAbortRef = useRef<AbortController | null>(null);
  const opticalRefitTimerRef = useRef<number | null>(null);
  const opticalInfoRef = useRef<OpticalCorrectionInfo | null>(null);
  const opticalStrengthRef = useRef(0.5);
  const opticalPerFrameRef = useRef(false);
  const opticalAnalyzingRef = useRef(false);
  const lastDropRef = useRef<{ key: string; at: number } | null>(null);
  const toastIdRef = useRef(0);
  const sampleLoadingRef = useRef(false);
  const lastO4ParamSigRef = useRef<string>('');
  const schedulePreviewRef = useRef<
    (
      videoEl: HTMLVideoElement,
      timeMs: number,
      countFps: boolean,
      existingFrame?: VideoFrame | null
    ) => void
  >(() => {});

  // Latest-value mirrors for stable callbacks.
  paramsRef.current = params;
  videoRef.current = video;
  bypassRef.current = bypass;
  holdBypassRef.current = holdBypass;
  splitRatioRef.current = splitRatio;
  showSafeAreaRef.current = showSafeArea;
  previewResolutionRef.current = previewResolution;
  opticalInfoRef.current = opticalInfo;
  opticalStrengthRef.current = opticalStrength;
  opticalPerFrameRef.current = opticalPerFrame;
  opticalAnalyzingRef.current = opticalAnalyzing;

  const pushToast = useCallback(
    (message: string, tone: 'default' | 'error' = 'default', durationMs = 4200) => {
      const id = `toast-${++toastIdRef.current}`;
      setToasts((prev) => [...prev.slice(-4), { id, message, tone, durationMs }]);
    },
    []
  );

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((toast) => toast.id !== id));
  }, []);

  const refreshO4Diagnostics = useCallback(async (): Promise<void> => {
    const engine = engineRef.current as GyroEngineApi | null;
    if (!engine?.getO4Diagnostics) return;
    try {
      const diag = await engine.getO4Diagnostics();
      if (!disposedRef.current && engineRef.current === engine) {
        setO4Diagnostics(diag ?? null);
      }
    } catch (diagError) {
      console.warn('[gyroflux] getO4Diagnostics failed:', diagError);
    }
  }, []);

  const refreshOpticalInfo = useCallback(async (): Promise<void> => {
    const engine = engineRef.current as GyroEngineApi | null;
    if (!engine?.getOpticalCorrectionInfo) return;
    try {
      const info = await engine.getOpticalCorrectionInfo();
      if (!disposedRef.current && engineRef.current === engine) {
        setOpticalInfo(info ?? null);
      }
    } catch (opticalError) {
      console.warn('[gyroflux] getOpticalCorrectionInfo failed:', opticalError);
    }
  }, []);

  // Imperative 12 Hz YouTube-style ambient glow sampler (zero React state, silky temporal blend)
  const updateAmbientGlow = useCallback((videoEl: HTMLVideoElement, force = false): void => {
    const ambient = ambientCanvasRef.current;
    if (!ambient || videoEl.videoWidth <= 0 || videoEl.videoHeight <= 0) return;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (!force && ambientSeededRef.current && now - lastAmbientMsRef.current < 80) return;
    const rotDeg = paramsRef.current.videoRotationDeg;
    const swapped = isQuarterTurn(rotDeg);
    const targetW = swapped ? 18 : 32;
    const targetH = swapped ? 32 : 18;
    if (ambient.width !== targetW || ambient.height !== targetH) {
      ambient.width = targetW;
      ambient.height = targetH;
      ambientSeededRef.current = false;
    }
    const ctx = ambient.getContext('2d');
    if (!ctx) return;
    try {
      ctx.save();
      ctx.globalAlpha = !ambientSeededRef.current || force ? 1 : 0.24;
      const rad = (rotDeg * Math.PI) / 180;
      if (Math.abs(rad) > 1e-4) {
        ctx.translate(ambient.width / 2, ambient.height / 2);
        ctx.rotate(rad);
        const drawW = swapped ? ambient.height : ambient.width;
        const drawH = swapped ? ambient.width : ambient.height;
        ctx.drawImage(videoEl, -drawW / 2, -drawH / 2, drawW, drawH);
      } else {
        ctx.drawImage(videoEl, 0, 0, ambient.width, ambient.height);
      }
      ctx.restore();
      ambientSeededRef.current = true;
      lastAmbientMsRef.current = now;
    } catch {
      /* ignore transient video frame read errors */
    }
  }, []);

  // ---------------------------------------------------------------------------
  // Imperative 60 fps preview pipeline (zero React state, coalesced worker RPCs)
  // ---------------------------------------------------------------------------
  const schedulePreviewRender = useCallback(
    (
      videoEl: HTMLVideoElement,
      timeMs: number,
      countFps: boolean,
      existingFrame: VideoFrame | null = null
    ): void => {
      const safeTime = Number.isFinite(timeMs) ? Math.max(0, timeMs) : 0;
      lastTimeMsRef.current = safeTime;
      timelineRef.current?.setPlayheadMs(safeTime);
      transportRef.current?.setTimeMs(safeTime);
      updateAmbientGlow(videoEl, !countFps);

      if (countFps && !videoEl.paused) {
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const counter = fpsCounterRef.current;
        counter.frames += 1;
        if (counter.lastTickMs === 0) counter.lastTickMs = now;
        const elapsed = now - counter.lastTickMs;
        if (elapsed >= 500) {
          const fps = (counter.frames * 1000) / elapsed;
          counter.frames = 0;
          counter.lastTickMs = now;
          setFpsReadout(Math.round(fps * 10) / 10);
        }
      }

      const lockedFrame = existingFrame ?? captureVideoFrame(videoEl);

      if (inFlightRef.current) {
        closeVideoFrame(pendingFrameRef.current?.frame);
        pendingFrameRef.current = { video: videoEl, timeMs: safeTime, frame: lockedFrame };
        return;
      }
      inFlightRef.current = true;

      void (async () => {
        try {
          const gpu = gpuRef.current;
          const engine = engineRef.current;
          const canvas = canvasRef.current;
          if (disposedRef.current || !gpu || !gpu.isInitialized || !engine || !canvas) {
            return;
          }
          if (videoEl.videoWidth <= 0 || videoEl.videoHeight <= 0) return;

          const dims = resizeCanvasToVideo(
            canvas,
            videoEl,
            previewResolutionRef.current,
            paramsRef.current.videoRotationDeg
          );
          gpu.resize(dims.width, dims.height);
          const epoch = uniformEpochRef.current;
          const uniforms = await engine.computeFrameUniforms(safeTime, dims.width, dims.height);
          if (
            disposedRef.current ||
            epoch !== uniformEpochRef.current ||
            engineRef.current !== engine ||
            gpuRef.current !== gpu ||
            !gpu.isInitialized
          ) {
            return;
          }

          const currentVideo = videoRef.current;
          const frameCount = currentVideo?.frameCount ?? 0;
          const fps = currentVideo?.fps ?? 0;
          const frameIdx = Math.min(
            frameCount,
            Math.max(1, Math.round((safeTime / 1000) * fps) + 1)
          );
          transportRef.current?.setFrameInfo(
            safeTime,
            frameIdx,
            frameCount,
            uniforms.zoomPercent ?? latestUniformsRef.current?.zoomPercent
          );

          latestUniformsRef.current = uniforms;
          gpu.renderPreviewFrame(lockedFrame ?? videoEl, uniforms, {
            splitRatio: splitRatioRef.current,
            showSafeArea: showSafeAreaRef.current || paramsRef.current.fovOverview,
            bypass: bypassRef.current || holdBypassRef.current,
          });
        } catch (renderError) {
          if (!disposedRef.current) {
            console.warn('[gyroflux] Preview frame render failed:', renderError);
          }
        } finally {
          closeVideoFrame(lockedFrame);
          inFlightRef.current = false;
          const pending = pendingFrameRef.current;
          pendingFrameRef.current = null;
          if (pending) {
            if (!disposedRef.current) {
              schedulePreviewRef.current(pending.video, pending.timeMs, false, pending.frame);
            } else {
              closeVideoFrame(pending.frame);
            }
          }
        }
      })();
    },
    [updateAmbientGlow]
  );
  schedulePreviewRef.current = schedulePreviewRender;

  const renderOverlayNow = useCallback((): void => {
    const gpu = gpuRef.current;
    const videoEl = playerRef.current?.videoElement;
    const uniforms = latestUniformsRef.current;
    if (!gpu || !gpu.isInitialized || !videoEl || !uniforms || videoEl.videoWidth <= 0) {
      return;
    }
    try {
      gpu.renderPreviewFrame(videoEl, uniforms, {
        splitRatio: splitRatioRef.current,
        showSafeArea: showSafeAreaRef.current || paramsRef.current.fovOverview,
        bypass: bypassRef.current || holdBypassRef.current,
      });
    } catch (renderError) {
      console.warn('[gyroflux] Overlay render failed:', renderError);
    }
  }, []);

  // ---------------------------------------------------------------------------
  // Lifecycle: player, GPU, worker engine
  // ---------------------------------------------------------------------------
  useEffect(() => {
    disposedRef.current = false;
    const gpu = new WebGpuStabilizer();
    gpuRef.current = gpu;
    const engine = new WorkerGyroEngine();
    engineRef.current = engine;

    let cancelled = false;
    const player = new MediaPlayer({
      onFrame: (videoEl, mediaTimeMs) => {
        if (cancelled || disposedRef.current) return;
        schedulePreviewRender(videoEl, mediaTimeMs, true);
      },
      onStateChange: (state) => {
        if (cancelled) return;
        setPlayback((prev) => {
          if (
            prev.playing === state.playing &&
            prev.durationMs === state.durationMs &&
            prev.playbackRate === state.playbackRate &&
            prev.muted === state.muted
          ) {
            return prev;
          }
          return {
            ...prev,
            currentTimeMs: state.currentTimeMs,
            playing: state.playing,
            durationMs: state.durationMs,
            playbackRate: state.playbackRate,
            muted: state.muted,
          };
        });
      },
      onError: (playerError) => {
        if (cancelled) return;
        pushToast(playerError.message, 'error', 6000);
      },
    });
    playerRef.current = player;

    void checkWebGpuSupport()
      .then((report) => {
        if (!cancelled) setSupportReport(report);
      })
      .catch((supportError) => {
        console.warn('[gyroflux] WebGPU capability probe failed:', supportError);
      });

    void listWebGpuRenderingDevices()
      .then((devices) => {
        if (cancelled) return;
        setRenderingDevices(devices);
        if (devices.length > 0) {
          setExportOptions((prev) =>
            prev.renderingDevice ? prev : { ...prev, renderingDevice: devices[0].id }
          );
        }
      })
      .catch((deviceError) => {
        console.warn('[gyroflux] WebGPU adapter enumeration failed:', deviceError);
      });

    void engine.init().catch((initError) => {
      if (cancelled) return;
      console.warn('[gyroflux] Engine initialization failed:', initError);
      pushToast(
        `Gyro engine failed to initialize: ${toErrorMessage(initError, 'unknown error')}`,
        'error',
        6000
      );
    });

    return () => {
      cancelled = true;
      disposedRef.current = true;
      uniformEpochRef.current += 1;
      inFlightRef.current = false;
      closeVideoFrame(pendingFrameRef.current?.frame);
      pendingFrameRef.current = null;
      canvasObserverRef.current?.disconnect();
      canvasObserverRef.current = null;
      exportAbortRef.current?.abort();
      syncAbortRef.current?.abort();
      opticalAbortRef.current?.abort();
      if (opticalRefitTimerRef.current !== null) {
        window.clearTimeout(opticalRefitTimerRef.current);
        opticalRefitTimerRef.current = null;
      }
      if (playerRef.current === player) playerRef.current = null;
      if (gpuRef.current === gpu) gpuRef.current = null;
      if (engineRef.current === engine) engineRef.current = null;
      player.dispose();
      gpu.dispose();
      engine.dispose();
      latestUniformsRef.current = null;
      canvasRef.current = null;
    };
  }, [pushToast, schedulePreviewRender]);

  // Re-render the paused frame instantly for overlay-only changes.
  useEffect(() => {
    bypassRef.current = bypass;
    holdBypassRef.current = holdBypass;
    splitRatioRef.current = splitRatio;
    showSafeAreaRef.current = showSafeArea;
    renderOverlayNow();
  }, [bypass, holdBypass, splitRatio, showSafeArea, renderOverlayNow]);

  // Engine parameter updates + chart refresh + paused frame refresh.
  useEffect(() => {
    paramsRef.current = params;
    const engine = engineRef.current;
    if (!engine || !videoRef.current) return;
    const o4ParamSig = `${params.o4GyroScrubEnabled}|${params.o4ScrubSensitivity}|${params.o4RemoveTail}|${params.o4ExcludedSpikesMs.join(',')}|${params.integrationMethod}`;
    const o4Changed = lastO4ParamSigRef.current !== o4ParamSig;
    lastO4ParamSigRef.current = o4ParamSig;
    let cancelled = false;
    void engine
      .updateParams(params)
      .then((result) => {
        if (cancelled || disposedRef.current) return;
        setChartData(result.chart);
        if (o4Changed) {
          void refreshO4Diagnostics();
        }
        if (opticalInfoRef.current?.hasCorrection) {
          void refreshOpticalInfo();
        }
        const videoEl = playerRef.current?.videoElement;
        if (videoEl && videoEl.videoWidth > 0) {
          schedulePreviewRender(videoEl, lastTimeMsRef.current, false);
        }
      })
      .catch((updateError) => {
        if (cancelled) return;
        console.warn('[gyroflux] updateParams failed:', updateError);
      });
    return () => {
      cancelled = true;
    };
  }, [params, refreshO4Diagnostics, refreshOpticalInfo, schedulePreviewRender]);

  // Lens selection updates + paused frame refresh.
  useEffect(() => {
    if (!selectedLens) return;
    if (appliedLensIdRef.current === selectedLens.identifier) return;
    const engine = engineRef.current;
    if (!engine || !videoRef.current) return;
    const identifier = selectedLens.identifier;
    let cancelled = false;
    void engine
      .selectLensProfile(identifier)
      .then(() => {
        if (cancelled || disposedRef.current) return;
        appliedLensIdRef.current = identifier;
        void refreshO4Diagnostics();
        if (opticalInfoRef.current?.hasCorrection) {
          void refreshOpticalInfo();
        }
        const videoEl = playerRef.current?.videoElement;
        if (videoEl && videoEl.videoWidth > 0) {
          schedulePreviewRender(videoEl, lastTimeMsRef.current, false);
        }
      })
      .catch((lensError) => {
        if (cancelled) return;
        console.warn('[gyroflux] selectLensProfile failed:', lensError);
        pushToast(toErrorMessage(lensError, 'Failed to select lens profile.'), 'error');
      });
    return () => {
      cancelled = true;
    };
  }, [selectedLens, pushToast, refreshO4Diagnostics, refreshOpticalInfo, schedulePreviewRender]);

  // Window resizes invalidate the preview canvas backing size.
  useEffect(() => {
    const handleResize = () => {
      const canvas = canvasRef.current;
      const videoEl = playerRef.current?.videoElement;
      const gpu = gpuRef.current;
      if (!canvas || !videoEl || !gpu?.isInitialized || videoEl.videoWidth <= 0) return;
      const dims = resizeCanvasToVideo(
            canvas,
            videoEl,
            previewResolutionRef.current,
            paramsRef.current.videoRotationDeg
          );
      gpu.resize(dims.width, dims.height);
      schedulePreviewRender(videoEl, lastTimeMsRef.current, false);
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, [schedulePreviewRender]);

  // Preview resolution changes resize the canvas backing store and redraw the paused frame.
  useEffect(() => {
    previewResolutionRef.current = previewResolution;
    const canvas = canvasRef.current;
    const videoEl = playerRef.current?.videoElement;
    const gpu = gpuRef.current;
    if (!canvas || !videoEl || !gpu?.isInitialized || videoEl.videoWidth <= 0) return;
    const dims = resizeCanvasToVideo(
      canvas,
      videoEl,
      previewResolution,
      paramsRef.current.videoRotationDeg
    );
    gpu.resize(dims.width, dims.height);
    schedulePreviewRender(videoEl, lastTimeMsRef.current, false);
  }, [previewResolution, schedulePreviewRender]);

  // Persist export settings when "Preserve export settings" is enabled.
  useEffect(() => {
    try {
      if (typeof window === 'undefined' || !window.localStorage) return;
      if (exportOptions.preserveSettings) {
        window.localStorage.setItem(
          EXPORT_OPTIONS_STORAGE_KEY,
          JSON.stringify(exportOptions)
        );
      } else {
        window.localStorage.removeItem(EXPORT_OPTIONS_STORAGE_KEY);
      }
    } catch (storageError) {
      console.warn('[gyroflux] Failed to persist export settings:', storageError);
    }
  }, [exportOptions]);

  // ---------------------------------------------------------------------------
  const toAdapterPreference = (value: string | undefined): WebGpuAdapterPreference => {
    if (value === 'low-power' || value === 'fallback' || value === 'high-performance') {
      return value;
    }
    return 'high-performance';
  };

  const activeRenderingDeviceRef = useRef<WebGpuAdapterPreference>(
    toAdapterPreference(exportOptions.renderingDevice)
  );
  activeRenderingDeviceRef.current = toAdapterPreference(exportOptions.renderingDevice);

  // Canvas -> WebGPU stabilization hand-off
  // ---------------------------------------------------------------------------
  const handleCanvasReady = useCallback(
    (canvas: HTMLCanvasElement | null): void => {
      canvasRef.current = canvas;
      uniformEpochRef.current += 1;
      latestUniformsRef.current = null;
      canvasObserverRef.current?.disconnect();
      canvasObserverRef.current = null;

      if (!canvas) return;
      const gpu = gpuRef.current;
      if (!gpu) return;

      void gpu
        .init(canvas, activeRenderingDeviceRef.current)
        .then((report) => {
          if (disposedRef.current || canvasRef.current !== canvas) return;
          setSupportReport(report);
          const videoEl = playerRef.current?.videoElement;
          if (videoEl && videoEl.videoWidth > 0) {
            schedulePreviewRender(videoEl, lastTimeMsRef.current, false);
          }
        })
        .catch((initError) => {
          if (disposedRef.current || canvasRef.current !== canvas) return;
          setSupportReport(gpu.supportReport);
          console.warn('[gyroflux] WebGPU preview initialization failed:', initError);
          pushToast(
            `WebGPU preview unavailable: ${toErrorMessage(initError, 'unknown error')}`,
            'error',
            6000
          );
        });

      if (typeof ResizeObserver !== 'undefined') {
        const observer = new ResizeObserver(() => {
          const gpuNow = gpuRef.current;
          const videoEl = playerRef.current?.videoElement;
          if (!gpuNow?.isInitialized || !videoEl || videoEl.videoWidth <= 0) return;
          if (canvasRef.current !== canvas) return;
          const dims = resizeCanvasToVideo(
            canvas,
            videoEl,
            previewResolutionRef.current,
            paramsRef.current.videoRotationDeg
          );
          if (canvas.width === dims.width && canvas.height === dims.height) return;
          gpuNow.resize(dims.width, dims.height);
          schedulePreviewRender(videoEl, lastTimeMsRef.current, false);
        });
        observer.observe(canvas);
        canvasObserverRef.current = observer;
      }
    },
    [pushToast, schedulePreviewRender]
  );

  // ---------------------------------------------------------------------------
  // File workflows
  // ---------------------------------------------------------------------------
  const handleOpenVideoFile = useCallback(
    async (
      file: File,
      options?: { suppressToast?: boolean }
    ): Promise<VideoSummary | null> => {
      const engine = engineRef.current;
      const player = playerRef.current;
      if (!engine || !player) {
        pushToast('Engine is not ready yet.', 'error');
        return null;
      }

      const seq = ++openSeqRef.current;
      setError(null);
      opticalAbortRef.current?.abort();
      opticalAbortRef.current = null;
      if (opticalRefitTimerRef.current !== null) {
        window.clearTimeout(opticalRefitTimerRef.current);
        opticalRefitTimerRef.current = null;
      }
      setOpticalAnalyzing(false);
      setOpticalProgress(null);
      setOpticalInfo(null);
      let playerTouched = false;

      try {
        const probed = await probeVideoFile(file);
        if (seq !== openSeqRef.current) return null;

        playerTouched = true;
        await player.loadFile(file);
        if (seq !== openSeqRef.current) return null;

        const metaHint = {
          width: probed.width,
          height: probed.height,
          fps: probed.fps,
          durationMs: probed.durationMs,
          frameCount: probed.frameCount,
          codec: probed.codec,
        };
        const loadedSummary = await engine.loadTelemetryFromFile(file, metaHint);
        if (seq !== openSeqRef.current) return null;
        const summary: VideoSummary = { ...loadedSummary, hasAudio: probed.hasAudio };

        const syncedParams: StabilizationParams = {
          ...paramsRef.current,
          ...(typeof summary.frameReadoutTimeMs === 'number' &&
          Number.isFinite(summary.frameReadoutTimeMs)
            ? { frameReadoutTimeMs: summary.frameReadoutTimeMs }
            : {}),
          ...(summary.frameReadoutDirection
            ? { frameReadoutDirection: summary.frameReadoutDirection }
            : {}),
          ...(summary.integrationMethod
            ? { integrationMethod: summary.integrationMethod }
            : {}),
        };
        paramsRef.current = syncedParams;
        setParams(syncedParams);

        const update = await engine.updateParams(syncedParams);
        if (seq !== openSeqRef.current) return null;
        setChartData(update.chart);

        let matchedLens: LensProfileSummary | null = summary.activeLensProfile ?? null;
        if (
          !matchedLens &&
          !summary.hasEmbeddedLens &&
          summary.cameraModel &&
          summary.cameraModel.trim().length > 0
        ) {
          try {
            const matches = await engine.searchLensProfiles(summary.cameraModel);
            if (seq !== openSeqRef.current) return null;
            if (matches.length > 0) {
              const candidate = matches[0];
              await engine.selectLensProfile(candidate.identifier);
              if (seq !== openSeqRef.current) return null;
              matchedLens = candidate;
            }
          } catch (lensError) {
            console.warn('[gyroflux] Lens auto-match failed:', lensError);
          }
        }
        if (seq !== openSeqRef.current) return null;

        appliedLensIdRef.current = matchedLens?.identifier ?? null;
        setSelectedLens(matchedLens);
        activeFileRef.current = file;
        setExternalGyroName(null);
        setSelectedSpikeMs(null);
        setVideo(summary);
        void refreshO4Diagnostics();
        void refreshOpticalInfo();
        setExportOptions((prev) => {
          const durationSec = (summary.durationMs || probed.durationMs) / 1000;
          const estimatedMbps =
            durationSec > 0 && file.size > 0
              ? Math.min(400, Math.max(5, Math.round((file.size * 8) / (durationSec * 1_000_000))))
              : prev.bitrateMbps;
          return {
            ...prev,
            width: prev.preserveSettings
              ? prev.width
              : evenRound(probed.width || summary.width),
            height: prev.preserveSettings
              ? prev.height
              : evenRound(probed.height || summary.height),
            bitrateMbps: prev.preserveSettings ? prev.bitrateMbps : estimatedMbps,
            trimStartMs: 0,
            trimEndMs: Math.round(summary.durationMs || probed.durationMs),
          };
        });

        lastTimeMsRef.current = 0;
        ambientSeededRef.current = false;
        lastAmbientMsRef.current = 0;
        uniformEpochRef.current += 1;
        closeVideoFrame(pendingFrameRef.current?.frame);
        pendingFrameRef.current = null;
        latestUniformsRef.current = null;
        timelineRef.current?.setPlayheadMs(0);
        transportRef.current?.setTimeMs(0);
        fpsCounterRef.current = { frames: 0, lastTickMs: 0 };
        setFpsReadout(undefined);

        if (!options?.suppressToast) {
          pushToast(`Loaded ${file.name}`);
        }

        const videoEl = player.videoElement;
        window.requestAnimationFrame(() => {
          if (seq !== openSeqRef.current) return;
          if (videoEl.videoWidth > 0) {
            schedulePreviewRender(videoEl, 0, false);
          }
        });

        return summary;
      } catch (openError) {
        if (seq !== openSeqRef.current) return null;
        const message = toErrorMessage(openError, `Failed to open "${file.name}".`);
        setError(message);
        if (playerTouched) {
          activeFileRef.current = null;
          appliedLensIdRef.current = null;
          setVideo(null);
          setChartData(null);
          setSelectedLens(null);
          setExternalGyroName(null);
          setO4Diagnostics(null);
          setSelectedSpikeMs(null);
          setOpticalInfo(null);
          setOpticalProgress(null);
        }
        pushToast(message, 'error', 6500);
        return null;
      }
    },
    [pushToast, refreshO4Diagnostics, refreshOpticalInfo, schedulePreviewRender]
  );

  const handleLoadExternalGyro = useCallback(
    async (file: File): Promise<void> => {
      const engine = engineRef.current;
      if (!engine) {
        pushToast('Engine is not ready yet.', 'error');
        return;
      }
      if (!videoRef.current) {
        pushToast('Load a video before importing gyro data.', 'error');
        return;
      }

      try {
        await engine.loadExternalGyroFile(file);
        setExternalGyroName(file.name);
        const update = await engine.updateParams(paramsRef.current);
        setChartData(update.chart);
        const spikeCount = update.chart.spikeTimestampsMs.length;
        setVideo((prev) =>
          prev
            ? {
                ...prev,
                hasEmbeddedGyro: true,
                suspectedO4I469d: spikeCount > 0,
                o4SpikesDetected: spikeCount,
              }
            : prev
        );
        setSelectedSpikeMs(null);
        if (opticalRefitTimerRef.current !== null) {
          window.clearTimeout(opticalRefitTimerRef.current);
          opticalRefitTimerRef.current = null;
        }
        void refreshO4Diagnostics();
        void refreshOpticalInfo();
        const videoEl = playerRef.current?.videoElement;
        if (videoEl && videoEl.videoWidth > 0) {
          schedulePreviewRender(videoEl, lastTimeMsRef.current, false);
        }
        pushToast(`Loaded external gyro: ${file.name}`);
      } catch (gyroError) {
        const message = toErrorMessage(gyroError, `Failed to load external gyro "${file.name}".`);
        setError(message);
        pushToast(message, 'error', 6500);
      }
    },
    [pushToast, refreshO4Diagnostics, refreshOpticalInfo, schedulePreviewRender]
  );

  const handleLoadSample = useCallback(async (): Promise<void> => {
    if (sampleLoadingRef.current) return;
    sampleLoadingRef.current = true;
    setSampleLoading(true);
    setError(null);

    try {
      const sampleFile = await generateSyntheticSampleVideo();
      const summary = await handleOpenVideoFile(sampleFile, { suppressToast: true });
      if (!summary) return;
      if (activeFileRef.current !== sampleFile) return;

      const engine = engineRef.current;
      if (!engine) return;
      const gcsvFile = buildSampleGcsvFile(6, 30);
      await engine.loadExternalGyroFile(gcsvFile);
      if (activeFileRef.current !== sampleFile) return;
      setExternalGyroName(gcsvFile.name);

      const update = await engine.updateParams(paramsRef.current);
      if (activeFileRef.current !== sampleFile) return;
      const detectedSpikes = update.chart.spikeTimestampsMs.length;
      if (detectedSpikes === 0) {
        setChartData({
          ...update.chart,
          spikeTimestampsMs: new Float64Array([1200, 3100, 4800]),
        });
      } else {
        setChartData(update.chart);
      }

      setVideo((prev) =>
        prev
          ? {
              ...prev,
              hasEmbeddedGyro: true,
              cameraModel: SAMPLE_CAMERA_MODEL,
              suspectedO4I469d: true,
              o4SpikesDetected: detectedSpikes > 0 ? detectedSpikes : 3,
            }
          : prev
      );
      void refreshO4Diagnostics();

      const videoEl = playerRef.current?.videoElement;
      if (videoEl && videoEl.videoWidth > 0) {
        schedulePreviewRender(videoEl, lastTimeMsRef.current, false);
      }
      pushToast('Loaded sample clip');

      try {
        await playerRef.current?.play();
      } catch (playError) {
        console.warn('[gyroflux] Sample playback did not start automatically:', playError);
      }
    } catch (sampleError) {
      const message = toErrorMessage(sampleError, 'Failed to generate the sample clip.');
      setError(message);
      pushToast(message, 'error', 6500);
    } finally {
      sampleLoadingRef.current = false;
      setSampleLoading(false);
    }
  }, [handleOpenVideoFile, pushToast, refreshO4Diagnostics, schedulePreviewRender]);

  const routeFile = useCallback(
    (file: File): void => {
      if (isGyroFile(file)) {
        void handleLoadExternalGyro(file);
      } else {
        void handleOpenVideoFile(file);
      }
    },
    [handleLoadExternalGyro, handleOpenVideoFile]
  );

  const handleFileDrop = useCallback(
    (file: File): void => {
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const key = `${file.name}:${file.size}:${file.lastModified}`;
      const previous = lastDropRef.current;
      if (previous && previous.key === key && now - previous.at < 400) return;
      lastDropRef.current = { key, at: now };
      routeFile(file);
    },
    [routeFile]
  );

  const handleFileInputChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>): void => {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (file) routeFile(file);
    },
    [routeFile]
  );

  const openFilePicker = useCallback((): void => {
    fileInputRef.current?.click();
  }, []);

  // ---------------------------------------------------------------------------
  // Inspector / parameter handlers
  // ---------------------------------------------------------------------------
  const handleParamsChange = useCallback((patch: Partial<StabilizationParams>): void => {
    setParams((prev) => ({ ...prev, ...patch }));
  }, []);

  const refreshPausedPreview = useCallback((): void => {
    const videoEl = playerRef.current?.videoElement;
    if (videoEl && videoEl.videoWidth > 0) {
      schedulePreviewRender(videoEl, lastTimeMsRef.current, false);
    }
  }, [schedulePreviewRender]);

  const handleSelectLens = useCallback((profile: LensProfileSummary): void => {
    setSelectedLens(profile);
  }, []);

  const handleLoadCustomLensJson = useCallback(
    async (file: File): Promise<void> => {
      const engine = engineRef.current;
      if (!engine) {
        pushToast('Engine is not ready yet.', 'error');
        return;
      }
      try {
        const text = await file.text();
        const summary = await engine.loadCustomLensProfileJson(text);
        if (!summary) {
          throw new Error('The file is not a valid Gyroflow lens profile.');
        }
        appliedLensIdRef.current = summary.identifier;
        setSelectedLens(summary);
        void refreshO4Diagnostics();
        refreshPausedPreview();
        pushToast(`Loaded lens profile: ${summary.displayName || file.name}`);
      } catch (lensError) {
        pushToast(
          toErrorMessage(lensError, `Failed to load lens profile "${file.name}".`),
          'error',
          6000
        );
      }
    },
    [pushToast, refreshO4Diagnostics, refreshPausedPreview]
  );

  const handleClearLensProfile = useCallback(async (): Promise<void> => {
    const engine = engineRef.current;
    if (!engine) return;
    try {
      await engine.clearLensProfile();
      appliedLensIdRef.current = null;
      setSelectedLens(null);
      void refreshO4Diagnostics();
      refreshPausedPreview();
      pushToast('Lens profile cleared');
    } catch (clearError) {
      pushToast(
        toErrorMessage(clearError, 'Failed to clear lens profile.'),
        'error',
        6000
      );
    }
  }, [pushToast, refreshO4Diagnostics, refreshPausedPreview]);

  const handleSearchLens = useCallback(
    async (query: string): Promise<LensProfileSummary[]> => {
      const engine = engineRef.current;
      if (!engine) return [];
      try {
        return await engine.searchLensProfiles(query);
      } catch (searchError) {
        console.warn('[gyroflux] searchLensProfiles failed:', searchError);
        return [];
      }
    },
    []
  );

  const handleExportProjectJson = useCallback(async (): Promise<void> => {
    const engine = engineRef.current;
    if (!engine || !videoRef.current) return;
    setExportingProject(true);
    try {
      const rawJson = await engine.exportGyroflowProjectJson();
      const sourceName = activeFileRef.current?.name ?? videoRef.current.filename ?? 'gyroflux';
      const stem = sourceName.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '') || 'gyroflux';
      const spec = getExportFormatSpec(exportOptions.codec);
      const outputExt =
        spec.extension === '.mp4' &&
        exportOptions.preserveOtherTracks &&
        exportOptions.includeAudio &&
        exportOptions.audioCodec === 'Copy'
          ? '.mov'
          : spec.extension;
      const outputFilename = `${stem}${exportOptions.fileSuffix.trim()}${outputExt}`;

      let finalJson = rawJson;
      try {
        const parsed = JSON.parse(rawJson) as Record<string, unknown>;
        parsed.output = {
          codec: spec.name,
          codec_options: exportOptions.codecOptions,
          output_filename: outputFilename,
          output_width: exportOptions.width,
          output_height: exportOptions.height,
          bitrate: exportOptions.bitrateMbps,
          use_gpu: exportOptions.useGpu,
          audio: exportOptions.includeAudio,
          pixel_format: '',
          encoder_options: exportOptions.encoderOptions,
          metadata: { comment: exportOptions.metadataComment },
          keyframe_distance: exportOptions.keyframeDistanceSec,
          preserve_other_tracks: exportOptions.preserveOtherTracks,
          pad_with_black: exportOptions.padWithBlack,
          export_trims_separately: exportOptions.exportTrimsSeparately,
          audio_codec: exportOptions.audioCodec,
          interpolation: exportOptions.interpolation,
        };
        parsed.synchronization = {
          initial_offset: syncSettings.initialOffsetSec,
          initial_offset_inv: syncSettings.checkNegativeOffset,
          search_size: syncSettings.searchSizeSec,
          calc_initial_fast: syncSettings.calcInitialFast,
          max_sync_points: syncSettings.maxSyncPoints,
          every_nth_frame: syncSettings.everyNthFrame,
          time_per_syncpoint: syncSettings.timePerSyncPointSec,
          of_method: 0,
          offset_method:
            syncSettings.offsetMethod === 'essential_matrix'
              ? 0
              : syncSettings.offsetMethod === 'visual_features'
                ? 1
                : 2,
          pose_method: syncSettings.poseMethod === 'almeida' ? 1 : 2,
          auto_sync_points: syncSettings.autoSyncPoints,
        };
        finalJson = JSON.stringify(parsed, null, 2);
      } catch {
        // Fallback to raw WASM project JSON if parsing fails
      }

      const blob = new Blob([finalJson], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `${stem}.gyroflow`;
      anchor.rel = 'noopener';
      anchor.style.display = 'none';
      (document.body ?? document.documentElement).appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      pushToast('Saved .gyroflow project JSON');
    } catch (projectError) {
      pushToast(
        toErrorMessage(projectError, 'Failed to export project JSON.'),
        'error',
        6000
      );
    } finally {
      setExportingProject(false);
    }
  }, [exportOptions, pushToast, syncSettings]);

  // ---------------------------------------------------------------------------
  // Auto Sync workflow (WebCodecs frame decode -> Rust WASM PoseEstimator / rs-sync)
  // ---------------------------------------------------------------------------
  const handleSyncSettingsChange = useCallback((patch: Partial<SyncSettings>): void => {
    setSyncSettings((prev) => ({ ...prev, ...patch }));
  }, []);

  const handleCancelAutoSync = useCallback((): void => {
    syncAbortRef.current?.abort();
  }, []);

  const handleStartAutoSync = useCallback(async (): Promise<void> => {
    if (syncing) return;
    const file = activeFileRef.current;
    const engine = engineRef.current;
    const currentVideo = videoRef.current;
    if (!file || !engine || !currentVideo) {
      pushToast('Load a video with motion data before running Auto sync.', 'error');
      return;
    }

    const controller = new AbortController();
    syncAbortRef.current = controller;
    setSyncing(true);
    setSyncProgress({
      stage: 'decoding',
      percent: 0,
      framesProcessed: 0,
      totalFrames: 0,
      syncPointIndex: 0,
      totalSyncPoints: syncSettings.maxSyncPoints,
      message: 'Preparing auto sync…',
    });

    try {
      const trimStart = exportOptions.trimStartMs;
      const trimEnd =
        exportOptions.trimEndMs > 0 ? exportOptions.trimEndMs : currentVideo.durationMs;
      const result = await runBrowserAutoSync(
        file,
        syncSettings,
        trimStart,
        trimEnd,
        engine,
        (progress) => {
          if (!disposedRef.current) setSyncProgress(progress);
        },
        controller.signal
      );
      if (disposedRef.current) return;
      setChartData(result.chart);
      if (opticalInfoRef.current?.hasCorrection) {
        void refreshOpticalInfo();
      }
      refreshPausedPreview();
      if (result.points.length > 0) {
        const avgOffset =
          result.points.reduce((sum, pt) => sum + pt.offsetMs, 0) / result.points.length;
        const sign = avgOffset >= 0 ? '+' : '';
        pushToast(
          `Synced ${result.points.length} ${result.points.length === 1 ? 'point' : 'points'} (${sign}${avgOffset.toFixed(1)} ms)`
        );
      } else {
        pushToast('Auto sync finished with no confident sync points found.', 'error', 5000);
      }
    } catch (syncError) {
      const isAbort =
        controller.signal.aborted ||
        (syncError instanceof Error && syncError.name === 'AbortError');
      if (isAbort) {
        setSyncProgress(null);
        pushToast('Auto sync cancelled');
      } else {
        const message = toErrorMessage(syncError, 'Auto sync failed.');
        setSyncProgress({
          stage: 'error',
          percent: 0,
          framesProcessed: 0,
          totalFrames: 0,
          syncPointIndex: 0,
          totalSyncPoints: syncSettings.maxSyncPoints,
          message,
        });
        pushToast(message, 'error', 6500);
      }
    } finally {
      if (syncAbortRef.current === controller) syncAbortRef.current = null;
      setSyncing(false);
    }
  }, [exportOptions.trimEndMs, exportOptions.trimStartMs, pushToast, refreshOpticalInfo, refreshPausedPreview, syncSettings, syncing]);

  // ---------------------------------------------------------------------------
  // Optical correction workflow (WebCodecs + WebGPU tracker -> Rust WASM B-spline)
  // ---------------------------------------------------------------------------
  const handleCancelOpticalCorrection = useCallback((): void => {
    opticalAbortRef.current?.abort();
  }, []);

  const handleStartOpticalCorrection = useCallback(async (): Promise<void> => {
    if (opticalAnalyzingRef.current) return;
    const file = activeFileRef.current;
    const engine = engineRef.current as GyroEngineApi | null;
    const currentVideo = videoRef.current;
    if (!file || !engine || !currentVideo) {
      pushToast('Load a video before running optical correction.', 'error');
      return;
    }

    if (opticalRefitTimerRef.current !== null) {
      window.clearTimeout(opticalRefitTimerRef.current);
      opticalRefitTimerRef.current = null;
    }

    const controller = new AbortController();
    opticalAbortRef.current = controller;
    setOpticalAnalyzing(true);
    setOpticalProgress({
      stage: 'decoding',
      percent: 0,
      framesProcessed: 0,
      totalFrames: currentVideo.frameCount || 0,
      fps: 0,
      message: 'Preparing optical correction…',
    });

    try {
      const trimStart = exportOptions.trimStartMs;
      const trimEnd =
        exportOptions.trimEndMs > 0 ? exportOptions.trimEndMs : currentVideo.durationMs;
      const result = await runBrowserOpticalCorrection(
        file,
        trimStart,
        trimEnd,
        opticalStrengthRef.current,
        opticalPerFrameRef.current,
        engine,
        (progress: OpticalCorrectionProgress) => {
          if (!disposedRef.current) setOpticalProgress(progress);
        },
        controller.signal
      );
      if (disposedRef.current) return;
      setOpticalInfo(result.info);
      setOpticalProgress(null);
      setChartData(result.chart);
      refreshPausedPreview();
      pushToast(`Optical correction applied (${result.info.rmsDeg.toFixed(2)}° RMS)`);
    } catch (opticalError) {
      const isAbort =
        controller.signal.aborted ||
        (opticalError instanceof Error && opticalError.name === 'AbortError');
      if (isAbort) {
        setOpticalProgress(null);
        pushToast('Optical correction cancelled');
      } else {
        const message = toErrorMessage(opticalError, 'Optical correction failed.');
        setOpticalProgress({
          stage: 'error',
          percent: 0,
          framesProcessed: 0,
          totalFrames: 0,
          fps: 0,
          message,
        });
        pushToast(message, 'error', 6500);
      }
    } finally {
      if (opticalAbortRef.current === controller) opticalAbortRef.current = null;
      setOpticalAnalyzing(false);
    }
  }, [exportOptions.trimEndMs, exportOptions.trimStartMs, pushToast, refreshPausedPreview]);

  const handleToggleOpticalEnabled = useCallback(
    async (enabled: boolean): Promise<void> => {
      const engine = engineRef.current as GyroEngineApi | null;
      if (!engine?.updateOpticalCorrection) return;
      if (opticalRefitTimerRef.current !== null) {
        window.clearTimeout(opticalRefitTimerRef.current);
        opticalRefitTimerRef.current = null;
      }
      setOpticalInfo((prev) =>
        prev ? { ...prev, enabled, applied: enabled && prev.hasCorrection } : prev
      );
      try {
        const result = await engine.updateOpticalCorrection(
          enabled,
          opticalStrengthRef.current,
          opticalPerFrameRef.current
        );
        if (disposedRef.current || engineRef.current !== engine) return;
        setOpticalInfo(result.info);
        setChartData(result.chart);
        refreshPausedPreview();
      } catch (toggleError) {
        if (!disposedRef.current) {
          void refreshOpticalInfo();
          pushToast(
            toErrorMessage(toggleError, 'Failed to toggle optical correction.'),
            'error',
            5000
          );
        }
      }
    },
    [pushToast, refreshOpticalInfo, refreshPausedPreview]
  );

  const handleChangeOpticalStrength = useCallback(
    (strength: number): void => {
      const clamped = Math.max(0, Math.min(1, Number.isFinite(strength) ? strength : 0.5));
      opticalStrengthRef.current = clamped;
      setOpticalStrength(clamped);

      if (opticalRefitTimerRef.current !== null) {
        window.clearTimeout(opticalRefitTimerRef.current);
        opticalRefitTimerRef.current = null;
      }
      if (!opticalInfoRef.current?.hasCorrection) return;

      opticalRefitTimerRef.current = window.setTimeout(() => {
        opticalRefitTimerRef.current = null;
        const engine = engineRef.current as GyroEngineApi | null;
        if (!engine?.updateOpticalCorrection || !opticalInfoRef.current?.hasCorrection) return;
        void engine
          .updateOpticalCorrection(true, clamped, opticalPerFrameRef.current)
          .then((result) => {
            if (disposedRef.current || engineRef.current !== engine) return;
            setOpticalInfo(result.info);
            setChartData(result.chart);
            refreshPausedPreview();
          })
          .catch((refitError) => {
            if (!disposedRef.current) {
              console.warn('[gyroflux] updateOpticalCorrection (strength) failed:', refitError);
              pushToast(
                toErrorMessage(refitError, 'Failed to update optical correction strength.'),
                'error',
                5000
              );
            }
          });
      }, 150);
    },
    [pushToast, refreshPausedPreview]
  );

  const handleChangeOpticalPerFrame = useCallback(
    async (perFrame: boolean): Promise<void> => {
      opticalPerFrameRef.current = perFrame;
      setOpticalPerFrame(perFrame);
      if (opticalRefitTimerRef.current !== null) {
        window.clearTimeout(opticalRefitTimerRef.current);
        opticalRefitTimerRef.current = null;
      }
      const engine = engineRef.current as GyroEngineApi | null;
      if (!engine?.updateOpticalCorrection || !opticalInfoRef.current?.hasCorrection) return;
      try {
        const result = await engine.updateOpticalCorrection(
          true,
          opticalStrengthRef.current,
          perFrame
        );
        if (disposedRef.current || engineRef.current !== engine) return;
        setOpticalInfo(result.info);
        setChartData(result.chart);
        refreshPausedPreview();
      } catch (modeError) {
        if (!disposedRef.current) {
          pushToast(
            toErrorMessage(modeError, 'Failed to update optical correction mode.'),
            'error',
            5000
          );
        }
      }
    },
    [pushToast, refreshPausedPreview]
  );

  const handleClearOpticalCorrection = useCallback(async (): Promise<void> => {
    const engine = engineRef.current as GyroEngineApi | null;
    if (!engine?.clearOpticalCorrection) return;
    if (opticalRefitTimerRef.current !== null) {
      window.clearTimeout(opticalRefitTimerRef.current);
      opticalRefitTimerRef.current = null;
    }
    try {
      const result = await engine.clearOpticalCorrection();
      if (disposedRef.current || engineRef.current !== engine) return;
      setOpticalInfo(result.info);
      setOpticalProgress(null);
      setChartData(result.chart);
      refreshPausedPreview();
      pushToast('Optical correction cleared');
    } catch (clearError) {
      pushToast(
        toErrorMessage(clearError, 'Failed to clear optical correction.'),
        'error',
        5000
      );
    }
  }, [pushToast, refreshPausedPreview]);

  const handleClearSyncPoints = useCallback(async (): Promise<void> => {
    const engine = engineRef.current;
    if (!engine) return;
    try {
      const chart = await engine.clearSyncPoints();
      setChartData(chart);
      setSyncProgress(null);
      refreshPausedPreview();
      pushToast('Sync points cleared');
    } catch (clearError) {
      pushToast(toErrorMessage(clearError, 'Failed to clear sync points.'), 'error', 5000);
    }
  }, [pushToast, refreshPausedPreview]);

  const handleDeleteSyncPoint = useCallback(
    async (timestampMs: number): Promise<void> => {
      const engine = engineRef.current;
      if (!engine) return;
      try {
        const chart = await engine.setSyncPointOffset(timestampMs, Number.NaN);
        setChartData(chart);
        refreshPausedPreview();
      } catch (deleteError) {
        pushToast(toErrorMessage(deleteError, 'Failed to remove sync point.'), 'error', 5000);
      }
    },
    [pushToast, refreshPausedPreview]
  );

  // ---------------------------------------------------------------------------
  // Transport / timeline handlers
  // ---------------------------------------------------------------------------
  const durationMs = video
    ? playback.durationMs > 0
      ? playback.durationMs
      : video.durationMs
    : 0;
  const effectiveTrimEndMs =
    exportOptions.trimEndMs > 0 ? exportOptions.trimEndMs : durationMs;

  const handleTogglePlay = useCallback((): void => {
    const player = playerRef.current;
    if (!player) return;
    void player.togglePlay().catch((playError) => {
      pushToast(toErrorMessage(playError, 'Playback failed.'), 'error');
    });
  }, [pushToast]);

  const handleStepFrames = useCallback((delta: number): void => {
    playerRef.current?.stepFrames(delta);
  }, []);

  const handleSetPlaybackRate = useCallback((rate: number): void => {
    playerRef.current?.setPlaybackRate(rate);
  }, []);

  const handleToggleMute = useCallback((): void => {
    const player = playerRef.current;
    if (!player) return;
    player.setMuted(!player.getState().muted);
  }, []);

  const handleToggleSplit = useCallback((): void => {
    setSplitRatio((prev) => (prev === null ? 0.5 : null));
  }, []);

  const handleToggleSafeArea = useCallback((): void => {
    setShowSafeArea((prev) => !prev);
  }, []);

  const handleSetTrimIn = useCallback((): void => {
    const state = playerRef.current?.getState();
    const dur = state && state.durationMs > 0 ? state.durationMs : videoRef.current?.durationMs ?? 0;
    if (dur <= 0) return;
    const t = Math.round(Math.min(Math.max(lastTimeMsRef.current, 0), dur));
    setExportOptions((prev) => {
      const end = prev.trimEndMs > 0 ? Math.min(prev.trimEndMs, dur) : dur;
      const start = Math.min(t, Math.max(0, end - 100));
      return { ...prev, trimStartMs: start, trimEndMs: end };
    });
  }, []);

  const handleSetTrimOut = useCallback((): void => {
    const state = playerRef.current?.getState();
    const dur = state && state.durationMs > 0 ? state.durationMs : videoRef.current?.durationMs ?? 0;
    if (dur <= 0) return;
    const t = Math.round(Math.min(Math.max(lastTimeMsRef.current, 0), dur));
    setExportOptions((prev) => {
      const start = Math.min(Math.max(prev.trimStartMs, 0), dur);
      let end = t;
      if (end < start + 100) end = Math.min(dur, start + 100);
      if (end < start) end = start;
      return { ...prev, trimEndMs: end };
    });
  }, []);

  const handleTimelineSeek = useCallback((timeMs: number): void => {
    const player = playerRef.current;
    if (!player) return;
    const safe = Number.isFinite(timeMs) ? Math.max(0, timeMs) : 0;
    lastTimeMsRef.current = safe;
    transportRef.current?.setTimeMs(safe);
    player.seek(safe);
  }, []);

  const handleSeekToSpike = useCallback(
    (timestampMs: number): void => {
      const safe = Number.isFinite(timestampMs) ? Math.max(0, timestampMs) : 0;
      setSelectedSpikeMs(safe);
      lastTimeMsRef.current = safe;
      timelineRef.current?.setPlayheadMs(safe);
      transportRef.current?.setTimeMs(safe);
      playerRef.current?.seek(safe);
      refreshPausedPreview();
    },
    [refreshPausedPreview]
  );

  const handleTrimChange = useCallback((startMs: number, endMs: number): void => {
    setExportOptions((prev) => ({
      ...prev,
      trimStartMs: startMs,
      trimEndMs: endMs,
    }));
  }, []);

  const handleToggleFullscreen = useCallback((): void => {
    const target = viewportContainerRef.current;
    try {
      if (document.fullscreenElement) {
        if (typeof document.exitFullscreen === 'function') {
          void document.exitFullscreen().catch((fullscreenError) => {
            pushToast(toErrorMessage(fullscreenError, 'Failed to exit fullscreen.'), 'error');
          });
        }
        return;
      }
      if (!target || typeof target.requestFullscreen !== 'function') return;
      void target.requestFullscreen().catch((fullscreenError) => {
        pushToast(toErrorMessage(fullscreenError, 'Fullscreen is unavailable.'), 'error');
      });
    } catch (fullscreenError) {
      pushToast(toErrorMessage(fullscreenError, 'Fullscreen is unavailable.'), 'error');
    }
  }, [pushToast]);

  // ---------------------------------------------------------------------------
  // Export panel workflow
  // ---------------------------------------------------------------------------
  const handleExportOptionsChange = useCallback(
    (patch: Partial<ExportOptions>): void => {
      setExportOptions((prev) => ({ ...prev, ...patch }));
      if (patch.interpolation !== undefined) {
        const interpolation = patch.interpolation;
        setParams((prev) =>
          prev.interpolation === interpolation ? prev : { ...prev, interpolation }
        );
      }
      if (patch.renderingDevice !== undefined) {
        const pref = toAdapterPreference(patch.renderingDevice);
        activeRenderingDeviceRef.current = pref;
        const canvas = canvasRef.current;
        const gpu = gpuRef.current;
        if (canvas && gpu) {
          void gpu
            .init(canvas, pref)
            .then((report) => {
              if (disposedRef.current || canvasRef.current !== canvas) return;
              setSupportReport(report);
              const videoEl = playerRef.current?.videoElement;
              if (videoEl && videoEl.videoWidth > 0) {
                schedulePreviewRender(videoEl, lastTimeMsRef.current, false);
              }
              if (report.adapterName) {
                pushToast(`Rendering device: ${report.adapterName}`);
              }
            })
            .catch((switchError) => {
              if (disposedRef.current) return;
              pushToast(
                `Failed to switch rendering device: ${toErrorMessage(switchError, 'unknown error')}`,
                'error',
                5000
              );
            });
        }
      }
    },
    [pushToast, schedulePreviewRender]
  );

  const handleCancelExport = useCallback((): void => {
    exportAbortRef.current?.abort();
  }, []);

  const handleStartExport = useCallback(async (): Promise<void> => {
    if (exporting) return;
    const file = activeFileRef.current;
    const engine = engineRef.current;
    const gpu = gpuRef.current;
    if (!file || !engine) {
      setExportError('No video is loaded.');
      return;
    }
    if (!gpu || !gpu.isInitialized) {
      const message = 'WebGPU is not initialized; stabilized export is unavailable.';
      setExportError(message);
      pushToast(message, 'error', 6000);
      return;
    }

    const controller = new AbortController();
    exportAbortRef.current = controller;
    setExporting(true);
    setExportError(null);
    setExportProgress({
      frame: 0,
      totalFrames: 0,
      percent: 0,
      fps: 0,
      etaSeconds: 0,
      stage: 'preparing',
    });

    let finalStage: ExportProgress['stage'] | null = null;
    let finalError: string | null = null;

    try {
      const exporter = new WebCodecsExporter();
      await exporter.exportVideo(
        file,
        exportOptions,
        engine,
        gpu,
        (progress) => {
          finalStage = progress.stage;
          if (progress.error) finalError = progress.error;
          setExportProgress(progress);
          if (progress.stage === 'error' && progress.error) {
            setExportError(progress.error);
          }
        },
        controller.signal
      );
      if (finalStage === 'cancelled') {
        pushToast('Export cancelled');
      } else if (finalStage === 'done') {
        pushToast('Export complete');
      }
    } catch (exportFailure) {
      const message = finalError ?? toErrorMessage(exportFailure, 'Export failed.');
      setExportError(message);
      pushToast(message, 'error', 6500);
    } finally {
      if (exportAbortRef.current === controller) exportAbortRef.current = null;
      setExporting(false);
    }
  }, [exportOptions, exporting, pushToast]);

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------
  const handleToggleSidebar = useCallback((): void => {
    setSidebarOpen((prev) => !prev);
  }, []);

  const handleResetSettings = useCallback((): void => {
    const currentVideo = videoRef.current;
    setParams({ ...DEFAULT_STABILIZATION_PARAMS });
    setExportOptions({
      ...DEFAULT_EXPORT_OPTIONS,
      width: currentVideo
        ? evenRound(currentVideo.width || DEFAULT_EXPORT_OPTIONS.width)
        : DEFAULT_EXPORT_OPTIONS.width,
      height: currentVideo
        ? evenRound(currentVideo.height || DEFAULT_EXPORT_OPTIONS.height)
        : DEFAULT_EXPORT_OPTIONS.height,
      trimStartMs: 0,
      trimEndMs: Math.round(currentVideo?.durationMs ?? 0),
    });
    setPreviewResolution('full');
    setBypass(false);
    setHoldBypass(false);
    setSplitRatio(null);
    setShowSafeArea(false);
    pushToast('Settings reset');
  }, [pushToast]);

  const handleResetAll = useCallback((): void => {
    openSeqRef.current += 1;
    uniformEpochRef.current += 1;
    inFlightRef.current = false;
    closeVideoFrame(pendingFrameRef.current?.frame);
    pendingFrameRef.current = null;
    latestUniformsRef.current = null;
    activeFileRef.current = null;
    appliedLensIdRef.current = null;
    lastTimeMsRef.current = 0;
    ambientSeededRef.current = false;
    lastAmbientMsRef.current = 0;
    const ambient = ambientCanvasRef.current;
    if (ambient) {
      ambient.getContext('2d')?.clearRect(0, 0, ambient.width, ambient.height);
    }
    fpsCounterRef.current = { frames: 0, lastTickMs: 0 };

    exportAbortRef.current?.abort();
    exportAbortRef.current = null;
    syncAbortRef.current?.abort();
    syncAbortRef.current = null;
    opticalAbortRef.current?.abort();
    opticalAbortRef.current = null;
    if (opticalRefitTimerRef.current !== null) {
      window.clearTimeout(opticalRefitTimerRef.current);
      opticalRefitTimerRef.current = null;
    }
    playerRef.current?.unload();

    const prevEngine = engineRef.current;
    const nextEngine = new WorkerGyroEngine();
    engineRef.current = nextEngine;
    prevEngine?.dispose();
    void nextEngine.init().catch((initError) => {
      if (!disposedRef.current) {
        console.warn('[gyroflux] Engine re-init after reset failed:', initError);
      }
    });

    setVideo(null);
    setChartData(null);
    setSelectedLens(null);
    setExternalGyroName(null);
    setO4Diagnostics(null);
    setSelectedSpikeMs(null);
    lastO4ParamSigRef.current = '';
    setParams({ ...DEFAULT_STABILIZATION_PARAMS });
    setExportOptions({ ...DEFAULT_EXPORT_OPTIONS });
    setPreviewResolution('full');
    setPlayback(INITIAL_PLAYBACK);
    setBypass(false);
    setHoldBypass(false);
    setSplitRatio(null);
    setShowSafeArea(false);
    setFpsReadout(undefined);
    setError(null);
    setMobileSheetOpen(false);
    setExporting(false);
    setExportProgress(null);
    setExportError(null);
    setSyncSettings({ ...DEFAULT_SYNC_SETTINGS });
    setSyncing(false);
    setSyncProgress(null);
    setOpticalInfo(null);
    setOpticalAnalyzing(false);
    setOpticalProgress(null);
    setOpticalStrength(0.5);
    setOpticalPerFrame(false);
    pushToast('Workspace reset');
  }, [pushToast]);

  const header = (
    <Header
      hasVideo={video !== null}
      onOpenFile={openFilePicker}
      onReset={handleResetAll}
      onOpenAbout={() => setAboutOpen(true)}
      resetDisabled={!video || exporting || syncing || opticalAnalyzing}
    />
  );

  const inputPanel = (
    <LeftInspector
      video={video}
      params={params}
      onParamsChange={handleParamsChange}
      selectedLens={selectedLens}
      onSelectLens={handleSelectLens}
      onSearchLens={handleSearchLens}
      onLoadExternalGyro={(file) => {
        void handleLoadExternalGyro(file);
      }}
      onLoadCustomLensJson={(file) => {
        void handleLoadCustomLensJson(file);
      }}
      onClearLensProfile={() => {
        void handleClearLensProfile();
      }}
      onExportProjectJson={() => {
        void handleExportProjectJson();
      }}
      externalGyroName={externalGyroName}
      exportingProject={exportingProject}
      o4Diagnostics={o4Diagnostics}
      selectedSpikeMs={selectedSpikeMs}
      showUnscrubbedGhost={showUnscrubbedGhost}
      onToggleUnscrubbedGhost={setShowUnscrubbedGhost}
      onSeekToSpike={handleSeekToSpike}
      opticalInfo={opticalInfo}
      opticalAnalyzing={opticalAnalyzing}
      opticalProgress={opticalProgress}
      opticalStrength={opticalStrength}
      opticalPerFrame={opticalPerFrame}
      onStartOpticalCorrection={() => {
        void handleStartOpticalCorrection();
      }}
      onCancelOpticalCorrection={handleCancelOpticalCorrection}
      onToggleOpticalEnabled={(enabled) => {
        void handleToggleOpticalEnabled(enabled);
      }}
      onChangeOpticalStrength={handleChangeOpticalStrength}
      onChangeOpticalPerFrame={(perFrame) => {
        void handleChangeOpticalPerFrame(perFrame);
      }}
      onClearOpticalCorrection={() => {
        void handleClearOpticalCorrection();
      }}
    />
  );

  const propertiesPanel = (
    <RightInspector
      video={video}
      params={params}
      onParamsChange={handleParamsChange}
      stats={chartData?.stats ?? null}
      hasGyro={Boolean(video?.hasEmbeddedGyro || externalGyroName)}
      hasLens={selectedLens !== null}
      syncSettings={syncSettings}
      onSyncSettingsChange={handleSyncSettingsChange}
      syncing={syncing}
      syncProgress={syncProgress}
      syncPoints={chartData?.syncOffsetsMs ?? []}
      onStartAutoSync={() => {
        void handleStartAutoSync();
      }}
      onCancelAutoSync={handleCancelAutoSync}
      onClearSyncPoints={() => {
        void handleClearSyncPoints();
      }}
      onDeleteSyncPoint={(timestampMs) => {
        void handleDeleteSyncPoint(timestampMs);
      }}
      previewResolution={previewResolution}
      onPreviewResolutionChange={setPreviewResolution}
      showSafeArea={showSafeArea}
      onToggleSafeArea={handleToggleSafeArea}
      onExportProjectJson={() => {
        void handleExportProjectJson();
      }}
      onResetSettings={handleResetSettings}
    />
  );

  const exportPanel = (
    <ExportPanel
      active={activeTab === 'export' && (sidebarOpen || mobileSheetOpen)}
      options={exportOptions}
      onOptionsChange={handleExportOptionsChange}
      onExport={() => {
        void handleStartExport();
      }}
      onExportProjectJson={() => {
        void handleExportProjectJson();
      }}
      onCancel={handleCancelExport}
      exporting={exporting}
      progress={exportProgress}
      source={video}
      stats={chartData?.stats ?? null}
      videoSpeed={params.videoSpeed}
      videoRotationDeg={params.videoRotationDeg}
      renderingDevices={renderingDevices}
      error={exportError}
    />
  );

  const rotatedQuarterTurn = isQuarterTurn(params.videoRotationDeg);
  const displayVideoWidth = video
    ? rotatedQuarterTurn
      ? video.height
      : video.width
    : 0;
  const displayVideoHeight = video
    ? rotatedQuarterTurn
      ? video.width
      : video.height
    : 0;

  const viewport = (
    <div ref={viewportContainerRef} className="relative h-full w-full">
      <VideoViewport
        videoWidth={displayVideoWidth}
        videoHeight={displayVideoHeight}
        splitRatio={splitRatio}
        onSplitRatioChange={setSplitRatio}
        showSafeArea={showSafeArea || params.fovOverview}
        bypass={bypass}
        onBypassHoldChange={setHoldBypass}
        fpsReadout={fpsReadout}
        onCanvasReady={handleCanvasReady}
        onFileDrop={handleFileDrop}
      />
    </div>
  );

  const controls = video ? (
    <TransportBar
      ref={transportRef}
      playing={playback.playing}
      durationMs={durationMs}
      playbackRate={playback.playbackRate}
      muted={playback.muted}
      splitEnabled={splitRatio !== null}
      showSafeArea={showSafeArea}
      frameCount={video.frameCount ?? 0}
      fovOverview={params.fovOverview}
      onToggleFovOverview={() =>
        handleParamsChange({ fovOverview: !params.fovOverview })
      }
      stabilizationEnabled={params.enabled && !bypass}
      onToggleStabilization={() => setBypass((prev) => !prev)}
      onTogglePlay={handleTogglePlay}
      onStepFrames={handleStepFrames}
      onSetPlaybackRate={handleSetPlaybackRate}
      onToggleMute={handleToggleMute}
      onToggleSplit={handleToggleSplit}
      onToggleSafeArea={handleToggleSafeArea}
      onSetTrimIn={handleSetTrimIn}
      onSetTrimOut={handleSetTrimOut}
      onToggleFullscreen={handleToggleFullscreen}
    />
  ) : null;

  const timeline = video ? (
    <div className="h-[132px] w-full md:h-[172px]">
      <GyroTimeline
        ref={timelineRef}
        chartData={chartData}
        durationMs={durationMs}
        trimStartMs={exportOptions.trimStartMs}
        trimEndMs={effectiveTrimEndMs}
        onSeek={handleTimelineSeek}
        onTrimChange={handleTrimChange}
        selectedSpikeMs={selectedSpikeMs}
        onSelectSpike={setSelectedSpikeMs}
        showUnscrubbedGhost={showUnscrubbedGhost}
      />
    </div>
  ) : null;

  const emptyState = (
    <EmptyDropState
      onChooseFile={openFilePicker}
      onLoadSample={() => {
        void handleLoadSample();
      }}
      sampleDisabled={sampleLoading}
      supportReport={supportReport}
      error={error}
    />
  );

  return (
    <>
      <input
        ref={fileInputRef}
        type="file"
        accept="video/*,.mp4,.mov,.m4v,.webm,.bbl,.gcsv,.json"
        className="hidden"
        tabIndex={-1}
        aria-hidden="true"
        onChange={handleFileInputChange}
      />

      <AppShell
        header={header}
        inputPanel={inputPanel}
        propertiesPanel={propertiesPanel}
        exportPanel={exportPanel}
        activeTab={activeTab}
        onActiveTabChange={setActiveTab}
        sidebarOpen={sidebarOpen}
        onToggleSidebar={handleToggleSidebar}
        mobileSheetOpen={mobileSheetOpen}
        onMobileSheetOpenChange={setMobileSheetOpen}
        ambientCanvasRef={ambientCanvasRef}
        videoAspectRatio={
          displayVideoWidth > 0 && displayVideoHeight > 0
            ? displayVideoWidth / displayVideoHeight
            : null
        }
        viewport={viewport}
        controls={controls}
        timeline={timeline}
        hasVideo={video !== null}
        emptyState={emptyState}
        onFileDrop={handleFileDrop}
      />

      <AboutDialog open={aboutOpen} onClose={() => setAboutOpen(false)} />

      <ToastStack toasts={toasts} onDismiss={dismissToast} />
    </>
  );
}
